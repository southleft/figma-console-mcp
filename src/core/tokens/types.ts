/**
 * Canonical internal token model for figma-console-mcp's token sync engine.
 *
 * Every parser (DTCG, Tokens Studio, CSS vars, Tailwind, etc.) produces this
 * shape. Every formatter (DTCG, CSS vars, Tailwind v4, SCSS, TS, etc.) consumes
 * this shape. Keeps the engine fan-out clean: N parsers + M formatters means
 * N + M modules, not N * M conversion pairs.
 *
 * Aligned with the DTCG (Design Tokens Community Group) W3C spec where
 * possible — see https://tr.designtokens.org/format/ — but the internal model
 * is richer because it carries Figma metadata, multi-mode values per-token,
 * and our $extensions for round-trip ID preservation.
 */

/**
 * The DTCG-aligned set of token types. Maps directly to `$type` in DTCG output.
 * Composite types (typography, shadow, gradient, etc.) have structured `$value`
 * objects; primitive types have scalar values.
 */
export type TokenType =
  // Primitives
  | "color"
  | "dimension"
  | "fontFamily"
  | "fontWeight"
  | "duration"
  | "cubicBezier"
  | "number"
  | "string"
  | "boolean"
  // Composites
  | "shadow"
  | "typography"
  | "gradient"
  | "border"
  | "transition"
  | "strokeStyle";

/**
 * The DTCG composite token value shapes. Used inside TokenValue.literal when
 * the token type is composite.
 */
export interface TypographyValue {
  fontFamily: string | string[];
  fontSize: string | number;
  fontWeight: string | number;
  lineHeight?: string | number;
  letterSpacing?: string | number;
}

export interface ShadowValue {
  color: string;
  offsetX: string | number;
  offsetY: string | number;
  blur: string | number;
  spread?: string | number;
  inset?: boolean;
}

export interface GradientStop {
  color: string;
  position: number;
}

export interface GradientValue {
  type: "linear" | "radial" | "conic";
  angle?: number;
  stops: GradientStop[];
}

export interface BorderValue {
  color: string;
  width: string | number;
  style: string;
}

export interface TransitionValue {
  duration: string | number;
  timingFunction: string | number[];
  delay?: string | number;
}

/**
 * A single token value. Either a literal (primitive scalar or composite object)
 * or an alias reference to another token by its dot-path.
 *
 * Examples:
 *   { literal: "#4085F2" }                       // primitive color
 *   { reference: "color.primitive.blue.500" }    // alias
 *   { literal: { fontFamily: "Inter", ... } }    // composite typography
 */
export interface TokenValue {
  literal?:
    | string
    | number
    | boolean
    | number[] // cubicBezier: [p1x, p1y, p2x, p2y]
    | TypographyValue
    | ShadowValue
    | ShadowValue[]
    | GradientValue
    | BorderValue
    | TransitionValue
    | Record<string, unknown>;
  reference?: string;
  /**
   * TRANSIENT — full-precision Figma rgba floats (0–1) carried alongside the
   * hex-string literal for COLOR tokens. The DTCG 2025.10 dialect emits
   * `components` from these floats instead of round-tripping through the
   * 8-bit-quantized hex. Set only by the Figma converter; never serialized
   * into output (formatters read it at render time, and lastSyncedValue /
   * diff samples strip it via stripRawColorFromValues).
   */
  rawColor?: { r: number; g: number; b: number; a: number };
  /**
   * A Figma "composed color" (Figma's VariableComposedColor): a color plus a
   * separate opacity, where the color, the opacity, or both are variable
   * aliases — "grey/900 at 50%". `literal` / `rawColor` alongside it hold the
   * RESOLVED color (what Figma renders), so formats that can't express the
   * composition still emit the right color; formats that can (CSS
   * color-mix, SCSS rgba, LESS fade, Tokens Studio alpha modifier, DTCG
   * $extensions) keep the link to the primitive.
   */
  composed?: ComposedColor;
}

/**
 * Color + opacity composition. `opacity` is a PERCENT (0–100), matching
 * Figma's own unit (an opacity of 50 renders at alpha 0.5), including when it
 * is bound to a number variable whose value is the percentage.
 */
export interface ComposedColor {
  color: { reference: string } | { literal: string };
  opacity: { reference: string } | { literal: number };
  /**
   * True when the color part resolves to a fully opaque color in this mode.
   * Figma applies the opacity only then; a semi-transparent primitive keeps
   * its own alpha and the opacity is ignored (observed in Figma, 2026-10).
   * Expression outputs (color-mix, rgba(), fade()) are only equivalent when
   * this is true, so formatters fall back to the resolved literal otherwise.
   */
  colorOpaque?: boolean;
}

/**
 * Our vendor namespace inside DTCG $extensions. Survives round-trip through
 * any DTCG-compliant tool that preserves $extensions verbatim (Style
 * Dictionary v4, Tokens Studio, Figma's announced 2026 native export, etc).
 *
 * The presence of `variableId` is what makes diff-aware merge non-destructive:
 * renames on either side don't create duplicates because the ID is the
 * primary match key.
 */
export interface FigmaMcpExtensions {
  /** Figma variable ID (`VariableID:1234:5678`). Survives renames. */
  variableId?: string;
  /**
   * Per-mode color + opacity for a Figma composed color ("grey/900 at 50%").
   * `color` is a DTCG reference or a hex literal; `opacity` is a percent or a
   * reference to a number token. The token's `$value` is the resolved color.
   */
  composedColor?: Record<string, { color: string; opacity: number | string }>;
  /** Figma collection ID. Used to route the variable to the right collection. */
  collectionId?: string;
  /**
   * Figma's native resolvedType for the source variable (COLOR / FLOAT /
   * STRING / BOOLEAN / TIMING / EASING). Import uses this to know the true
   * write type — critically, TIMING and EASING variables are read-only via
   * the Plugin API and must never be sent to setValueForMode.
   */
  figmaResolvedType?: string;
  /**
   * The original Figma variable name when it differs from the token path
   * (e.g. TIMING/EASING variables carry a trailing "/Timing" or "/Easing"
   * segment that we strip from the token path). Preserved for round-trip.
   */
  figmaName?: string;
  /**
   * Spring easing parameters per mode (mass/stiffness/damping) for EASING
   * variables whose value can't be represented as a DTCG cubicBezier.
   */
  spring?: Record<string, unknown>;
  /**
   * Figma variable scopes (e.g. ["FILL_COLOR", "STROKE_COLOR"]). OMITTED
   * when the variable has the default scoping (["ALL_SCOPES"] or empty) so
   * legacy output stays byte-identical. Import semantics: an absent field
   * means "no opinion" (never resets Figma-side scopes); an explicit
   * ["ALL_SCOPES"] resets to the default.
   */
  scopes?: string[];
  /**
   * Figma per-platform code syntax (e.g. { WEB: "var(--color-primary)" }).
   * OMITTED when empty. Import semantics: an absent field means "no
   * opinion"; a present object is authoritative — platforms missing from it
   * are removed via removeVariableCodeSyntax on apply.
   */
  codeSyntax?: Record<string, string>;
  /**
   * Formatter/parser round-trip markers (transient — written into DTCG
   * output by the formatter, absorbed and stripped by the parser):
   * `primaryMode` records which mode name the token's `$value` represents;
   * `leafRemap` marks a leaf emitted under the reserved "@" key because its
   * name collided with a group of the same name.
   */
  primaryMode?: string;
  leafRemap?: boolean;
  /**
   * The value(s) that were synced to/from Figma the last time this tool ran.
   * Used to detect true two-sided conflicts: if BOTH the current Figma value
   * and the current code value differ from this, we don't have a clean winner.
   */
  lastSyncedValue?: Record<string, TokenValue>;
  /** ISO timestamp of the last successful sync for this token. */
  lastSyncedAt?: string;
}

/**
 * A single design token in our internal model. Carries enough information to
 * round-trip through Figma without losing identity, name, type, value, modes,
 * description, or vendor extensions.
 */
export interface Token {
  /**
   * Hierarchical path, e.g. ["color", "primary"] or
   * ["typography", "heading", "1"]. Joined with "/" for display and most
   * output formats. Joined with "." for DTCG alias references.
   */
  path: string[];
  /** DTCG-aligned token type. */
  type: TokenType;
  /** Optional human-readable description (DTCG `$description`). */
  description?: string;
  /**
   * Map of mode name → value. Single-mode tokens have one entry. Multi-mode
   * tokens (typically theme tokens) have one entry per mode.
   *
   * Mode names match the corresponding Figma collection's mode names by
   * default; can be remapped via tokens.config.json's modes.map.
   */
  values: Record<string, TokenValue>;
  /**
   * Vendor extensions. Our own metadata lives under
   * `extensions["figma-console-mcp"]`. We preserve other vendors' extensions
   * verbatim during round-trip (e.g. `studio.tokens` from Tokens Studio).
   */
  extensions?: Record<string, unknown> & {
    "figma-console-mcp"?: FigmaMcpExtensions;
  };
}

/**
 * A grouping of related tokens. Maps 1:1 to a Figma variable collection.
 *
 * Examples: a "Primitives" set with raw color/spacing primitives; a "Semantic"
 * set with aliases to primitives; a "Theme" set with light/dark mode values.
 */
export interface TokenSet {
  /** Display name. Maps to the Figma collection name. */
  name: string;
  description?: string;
  /**
   * Mode names in this set. Single-mode sets use a single mode (typically
   * "Default" or "Value"). Multi-mode sets list each mode (e.g.
   * ["Light", "Dark"]).
   */
  modes: string[];
  tokens: Token[];
  /** Set-level metadata. */
  meta?: {
    /** Figma collection ID. Set on first sync, used as primary match key. */
    figmaCollectionId?: string;
    /**
     * Source files that contributed tokens to this set. Used by formatters
     * that emit one-file-per-set to derive output filenames, and by parsers
     * to track provenance for conflict reporting.
     */
    sourceFiles?: string[];
    /**
     * Set when the set is a collection from ANOTHER library that this file's
     * variables alias into (included so references resolve). Import never
     * creates or changes it; references into it map back to the library
     * variables' own IDs.
     */
    library?: { collectionKey?: string };
  };
}

/**
 * The top-level container that export produces and import consumes. Holds
 * one or more TokenSets plus file-level metadata.
 */
export interface TokenDocument {
  /**
   * Format identifier. Helps consumers detect our extended DTCG output
   * (where we stash Figma IDs in $extensions) vs vanilla DTCG.
   */
  $schema?:
    | "https://tr.designtokens.org/format/"
    | "https://figma-console-mcp.southleft.com/schemas/dtcg-extended-v1.json";
  sets: TokenSet[];
  meta?: {
    /** Figma file key the document was exported from. */
    figmaFileKey?: string;
    /** ISO timestamp the document was generated/parsed. */
    exportedAt?: string;
    /** MCP version that produced/parsed the document. */
    mcpVersion?: string;
  };
}

/**
 * The strategies both tools accept. Mirrored on export and import sides for
 * predictability — same name, same semantic, opposite direction.
 */
export type SyncStrategy = "merge" | "replace" | "dry-run";

/**
 * How to resolve true two-sided conflicts (both Figma and code changed the
 * same token since last sync).
 */
export type ConflictResolution =
  /** Surface the conflict to the AI/user, write nothing. */
  | "ask"
  /** Figma's value wins, code gets overwritten. */
  | "figma-wins"
  /** Code's value wins, Figma gets overwritten. */
  | "code-wins"
  /** Skip the conflicted token, continue with the rest. */
  | "skip";

/**
 * Diff result for a single token. Produced by the matcher, consumed by the
 * applier and the dry-run reporter.
 */
export interface TokenDiff {
  path: string[];
  /** How the match was made — used for diagnostics and conflict explanation. */
  matchedBy: "id" | "path" | "none";
  /** What action the merge engine recommends. */
  action:
    | "create"
    | "update"
    | "rename"
    | "delete"
    | "no-op"
    | "conflict"
    | "preserve-other-side";
  /** The token from the "left" side of the diff (typically Figma on export). */
  before?: Token;
  /** The token from the "right" side of the diff (typically code on export). */
  after?: Token;
  /** For conflicts: the last-synced value that diverged. */
  lastSynced?: Record<string, TokenValue>;
  /** Human-readable reason for the action, used in dry-run output. */
  reason?: string;
}

/**
 * Output formats supported by figma_export_tokens. Listed in priority order
 * — earlier formats are the canonical/primary outputs.
 */
export type ExportFormat =
  // Canonical
  | "dtcg"
  | "tokens-studio"
  // Turnkey CSS family
  | "css-vars"
  | "tailwind-v4"
  | "tailwind-v3"
  | "scss"
  | "less"
  // Code modules
  | "ts-module"
  | "json-flat"
  | "json-nested"
  // Back-compat
  | "style-dictionary-v3";

/**
 * Input formats supported by figma_import_tokens. `auto` triggers detection
 * from payload structure or file extension.
 */
export type ImportFormat =
  | "auto"
  | "dtcg"
  | "tokens-studio"
  | "css-vars"
  | "tailwind-v4"
  | "tailwind-v3-config"
  | "scss"
  | "style-dictionary-v3"
  | "json-flat"
  | "json-nested";

/**
 * Identifier returned in MCP-tagged responses so callers know which vendor
 * extensions namespace to read.
 */
export const FIGMA_MCP_EXTENSION_KEY = "figma-console-mcp" as const;
