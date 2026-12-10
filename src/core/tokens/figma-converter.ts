/**
 * Convert Figma's variables API response into our canonical TokenDocument.
 *
 * Input: the shape produced by `formatVariables()` in src/core/figma-api.ts
 * (an object with `collections` and `variables` arrays, matching either the
 * REST API's response or the Desktop Bridge plugin's `getLocalVariablesAsync`
 * normalized payload).
 *
 * Output: a TokenDocument with one TokenSet per collection, paths derived
 * from Figma variable names (slash-separated → path arrays), values
 * normalized to our TokenValue shape, and Figma IDs preserved in
 * $extensions["figma-console-mcp"] for round-trip non-destructiveness.
 */

import type {
  Token,
  TokenDocument,
  TokenSet,
  TokenType,
  TokenValue,
  ComposedColor,
} from "./types.js";
import { pickAliasMode, slugifySetName } from "./alias-resolver.js";
import { composedAlpha, isComposedColor, isVariableAlias } from "./composed-value.js";
import { stripRawColorFromValues } from "./dialect.js";

/**
 * Shape of Figma's variable collection as returned by formatVariables(). We
 * use a narrow structural type rather than importing the existing `any`
 * shape from figma-api.ts.
 */
interface FigmaCollection {
  id: string;
  name: string;
  key?: string;
  /** Set on a collection from another library (see library-variables.ts). */
  library?: { collectionKey?: string };
  modes: Array<{ modeId: string; name: string }>;
  variableIds: string[];
}

interface FigmaVariable {
  id: string;
  name: string; // Slash-separated, e.g. "color/primary"
  key?: string;
  resolvedType: "COLOR" | "FLOAT" | "STRING" | "BOOLEAN" | "TIMING" | "EASING";
  variableCollectionId: string;
  description?: string;
  scopes?: string[];
  /** Per-platform code syntax (WEB / ANDROID / iOS → string). */
  codeSyntax?: Record<string, string>;
  /**
   * Per-mode values. Each value is either a literal or a `{ type: "VARIABLE_ALIAS", id }`
   * pointing at another variable.
   */
  valuesByMode: Record<string, FigmaValue>;
}

/**
 * EASING variable value. Current Figma (Plugin API Update 133+) returns
 * MotionEasing: `{ type, easingFunctionCubicBezier: {x1,y1,x2,y2} }` for
 * bezier types (named ones like EASE_OUT included), `{ type,
 * easingFunctionSpring: {bounce} }` for springs (GENTLE, QUICK, BOUNCY, SLOW,
 * CUSTOM_SPRING), and `{ type: "HOLD" }`. Builds from mid-2026 returned
 * `{ easingType, bezierValues | springValues }`; both are read.
 */
interface FigmaEasingValue {
  type?: string;
  easingFunctionCubicBezier?: { x1: number; y1: number; x2: number; y2: number };
  easingFunctionSpring?: { bounce: number };
  easingType?: string;
  bezierValues?: { p1x: number; p1y: number; p2x: number; p2y: number };
  springValues?: { mass?: number; stiffness?: number; damping?: number };
}

/**
 * Figma stores motion numbers as 32-bit floats (0.2 reads back as
 * 0.20000000298). Round so an exported value equals what the token file
 * wrote, or every import would see a change and rewrite it.
 */
const roundMotion = (n: number): number => Math.round(n * 10000) / 10000;

type FigmaValue =
  | { r: number; g: number; b: number; a?: number } // COLOR
  | number // FLOAT, TIMING (seconds)
  | string // STRING
  | boolean // BOOLEAN
  | FigmaEasingValue // EASING
  | VariableAlias
  // COLOR composed of a color and an opacity percent, at least one an alias
  | { color: { r: number; g: number; b: number; a?: number } | VariableAlias; opacity: number | VariableAlias };

interface VariableAlias {
  type: "VARIABLE_ALIAS";
  id: string;
}

export interface FigmaVariablesPayload {
  collections: FigmaCollection[];
  variables: FigmaVariable[];
}

export interface ConvertOptions {
  /** Figma file key. Stored in document metadata. */
  figmaFileKey?: string;
  /** ISO timestamp to stamp the exportedAt field. Defaults to now. */
  exportedAt?: string;
  /** MCP version string. */
  mcpVersion?: string;
  /** Filter to specific collection IDs. Undefined or empty means all. */
  collectionIds?: string[];
  /** Filter to specific mode names. Undefined means all. */
  modes?: string[] | "all";
  /** Optional prefix that gets stripped from variable names on conversion. */
  stripPrefix?: string;
}

export interface ConvertResult {
  document: TokenDocument;
  warnings: string[];
  /**
   * Notes about values that point outside the file, as data (also in
   * `warnings`): alias targets not in the payload (one per value, by ID), and
   * composed colors left without a resolved color.
   */
  outside: { aliases: Array<{ id: string; note: string }>; composed: string[] };
}

// Per conversion (keyed by its warnings array): the `outside` notes, recorded
// where they're written.
const outsideRegistry = new WeakMap<string[], ConvertResult["outside"]>();

/**
 * Convert a Figma variables payload to our canonical TokenDocument.
 */
export function convertFigmaVariablesToDocument(
  payload: FigmaVariablesPayload,
  opts: ConvertOptions = {},
): ConvertResult {
  const warnings: string[] = [];
  const outside: ConvertResult["outside"] = { aliases: [], composed: [] };
  outsideRegistry.set(warnings, outside);

  // Build a variable index for alias resolution: variableId → variable
  const variableById = new Map<string, FigmaVariable>();
  for (const v of payload.variables) variableById.set(v.id, v);

  // Collection name lookup — alias references must carry the owning set so
  // same-path tokens across collections don't misresolve (and so emitted
  // DTCG references point at the actual set group in the output tree).
  // Built over ALL collections (not just the filtered ones) because an
  // alias can target a variable in a collection outside the export scope.
  const collectionNameById = new Map<string, string>();
  for (const c of payload.collections) collectionNameById.set(c.id, c.name);
  // Default mode per collection, for resolving aliases that cross into a
  // collection with different modes (composed colors need a resolved value).
  const defaultModes = new Map<string, string>();
  for (const c of payload.collections) if (c.modes?.[0]) defaultModes.set(c.id, c.modes[0].modeId);
  defaultModeRegistry.set(variableById, defaultModes);
  // Mode names per collection, so a cross-collection alias resolves to the
  // target mode of the SAME NAME (as formatters resolve aliases), falling
  // back to the target collection's default mode.
  const modeNames = new Map<string, Map<string, string>>();
  for (const c of payload.collections) {
    modeNames.set(c.id, new Map((c.modes ?? []).map((m) => [m.modeId, m.name])));
  }
  modeNameRegistry.set(variableById, modeNames);
  // Per collection, its mode names in order and the first mode ID of each
  // name, for pickAliasMode (built once, not per alias hop).
  const modeLookups = new Map<string, { names: string[]; idByName: Map<string, string> }>();
  for (const c of payload.collections) {
    const names: string[] = [];
    const idByName = new Map<string, string>();
    for (const m of c.modes ?? []) {
      names.push(m.name);
      if (!idByName.has(m.name)) idByName.set(m.name, m.modeId);
    }
    modeLookups.set(c.id, { names, idByName });
  }
  modeLookupRegistry.set(variableById, modeLookups);
  libraryCollectionRegistry.set(variableById, new Set(payload.collections.filter((c) => c.library).map((c) => c.id)));
  // Number variables used as a composed color's opacity are percents, never
  // dimensions — typing them "dimension" emitted "50px" and broke the
  // color-mix/rgba expressions that reference them.
  const opacityVarIds = new Set<string>();
  for (const v of payload.variables) {
    for (const val of Object.values(v.valuesByMode ?? {})) {
      if (isComposedColor(val) && isVariableAlias(val.opacity)) opacityVarIds.add(val.opacity.id);
    }
  }
  opacityVarRegistry.set(variableById, opacityVarIds);

  // Filter collections per scope.
  // Library collections are dependencies of the requested ones, so they stay
  // in whatever the scope is (references into them must resolve).
  const wantedCollections = opts.collectionIds?.length
    ? payload.collections.filter((c) => opts.collectionIds!.includes(c.id) || c.library)
    : payload.collections;

  // Variables per collection in one pass (library reads add thousands of
  // variables across many collections).
  const variablesByCollection = new Map<string, FigmaVariable[]>();
  for (const v of payload.variables) {
    const list = variablesByCollection.get(v.variableCollectionId);
    if (list) list.push(v);
    else variablesByCollection.set(v.variableCollectionId, [v]);
  }
  const sets: TokenSet[] = wantedCollections.map((collection) =>
    convertCollection(
      collection,
      variablesByCollection.get(collection.id) ?? [],
      variableById,
      collectionNameById,
      opts,
      warnings,
    ),
  );

  return {
    outside,
    document: {
      $schema:
        "https://figma-console-mcp.southleft.com/schemas/dtcg-extended-v1.json",
      sets,
      meta: {
        figmaFileKey: opts.figmaFileKey,
        exportedAt: opts.exportedAt ?? new Date().toISOString(),
        mcpVersion: opts.mcpVersion,
      },
    },
    warnings,
  };
}

function convertCollection(
  collection: FigmaCollection,
  collectionVars: FigmaVariable[],
  variableById: Map<string, FigmaVariable>,
  collectionNameById: Map<string, string>,
  opts: ConvertOptions,
  warnings: string[],
): TokenSet {
  // Mode filter: keep only modes the caller wants, intersected with what
  // the collection actually has.
  // A library collection keeps all its modes: its modes ("default") aren't
  // the export's ("Light"), and references into it must still resolve.
  const wantedModes =
    !opts.modes || opts.modes === "all" || collection.library
      ? collection.modes
      : collection.modes.filter((m) => (opts.modes as string[]).includes(m.name));

  const tokens: Token[] = collectionVars.map((variable) =>
    convertVariable(
      variable,
      wantedModes,
      variableById,
      collectionNameById,
      opts,
      warnings,
    ),
  );

  return {
    name: collection.name,
    modes: wantedModes.map((m) => m.name),
    tokens,
    meta: {
      figmaCollectionId: collection.id,
      ...(collection.library ? { library: { collectionKey: collection.library.collectionKey } } : {}),
    },
  };
}

/**
 * Derive a variable's token path from its Figma name. Strips the configured
 * prefix, splits on "/", and for TIMING/EASING variables drops the trailing
 * type segment Figma appends to Config-2026 motion variables (e.g.
 * "motion/duration/quick/Timing" → ["motion", "duration", "quick"]).
 */
function variableTokenPath(
  variable: FigmaVariable,
  opts: ConvertOptions,
): { path: string[]; strippedTypeSuffix: boolean } {
  let name = variable.name;
  if (opts.stripPrefix && name.startsWith(opts.stripPrefix)) {
    name = name.slice(opts.stripPrefix.length);
  }
  const segments = name.split("/").filter(Boolean);
  let strippedTypeSuffix = false;
  if (
    (variable.resolvedType === "TIMING" || variable.resolvedType === "EASING") &&
    segments.length > 1 &&
    /^(timing|easing)$/i.test(segments[segments.length - 1])
  ) {
    segments.pop();
    strippedTypeSuffix = true;
  }
  return { path: segments, strippedTypeSuffix };
}

function convertVariable(
  variable: FigmaVariable,
  wantedModes: Array<{ modeId: string; name: string }>,
  variableById: Map<string, FigmaVariable>,
  collectionNameById: Map<string, string>,
  opts: ConvertOptions,
  warnings: string[],
): Token {
  // Derive the hierarchical path from the Figma variable name. Figma uses
  // slashes to indicate grouping: "color/brand/primary" → ["color", "brand", "primary"].
  const { path, strippedTypeSuffix } = variableTokenPath(variable, opts);

  // Map resolvedType to TokenType.
  const isOpacity =
    variable.resolvedType === "FLOAT" &&
    // Scoped only to opacity (layer OPACITY and/or COLOR_OPACITY, the alpha of a color) → a 0–1 number.
    ((!!variable.scopes?.length && variable.scopes.every((sc) => sc === "OPACITY" || sc === "COLOR_OPACITY")) ||
      !!opacityVarRegistry.get(variableById)?.has(variable.id));
  const type = isOpacity ? "number" : mapResolvedType(variable.resolvedType, variable.name, warnings);

  // Convert each (mode → value) pair to our TokenValue shape, filtered by
  // the wanted modes. Spring easings can't be expressed in DTCG — their
  // parameters get stashed per-mode in the token's extensions.
  const values: Record<string, TokenValue> = {};
  const springByMode: Record<string, unknown> = {};
  for (const mode of wantedModes) {
    const rawValue = variable.valuesByMode[mode.modeId];
    if (rawValue === undefined) {
      warnings.push(
        `Variable "${variable.name}" has no value for mode "${mode.name}" (${mode.modeId}); skipping that mode.`,
      );
      continue;
    }
    values[mode.name] = convertValue(
      rawValue,
      variable,
      mode.name,
      mode.modeId,
      variableById,
      collectionNameById,
      opts,
      warnings,
      (spring) => {
        springByMode[mode.name] = spring;
      },
    );
  }

  // Composed colors: record each mode's color + opacity so DTCG consumers and
  // figma_import_tokens can rebuild the link ($value holds the resolved color).
  const composedByMode: Record<string, { color: string; opacity: number | string }> = {};
  for (const [modeName, v] of Object.entries(values)) {
    if (!v.composed) continue;
    composedByMode[modeName] = {
      color: "reference" in v.composed.color ? v.composed.color.reference : v.composed.color.literal,
      opacity: "reference" in v.composed.opacity ? v.composed.opacity.reference : v.composed.opacity.literal,
    };
  }

  return {
    path,
    type,
    description: variable.description || undefined,
    values,
    extensions: {
      "figma-console-mcp": {
        ...(Object.keys(composedByMode).length > 0 ? { composedColor: composedByMode } : {}),
        variableId: variable.id,
        collectionId: variable.variableCollectionId,
        // The Figma-native type tells import how to write the value back:
        // a TIMING variable takes seconds, and a FLOAT variable whose token
        // type is "duration" (name-inferred) must NOT be mistaken for TIMING.
        figmaResolvedType: variable.resolvedType,
        // Preserve the original variable name when the token path dropped
        // the trailing "Timing"/"Easing" segment, so round-trip can
        // reconstruct it.
        ...(strippedTypeSuffix ? { figmaName: variable.name } : {}),
        ...(Object.keys(springByMode).length > 0 ? { spring: springByMode } : {}),
        // Scopes: stash only when NON-default. ["ALL_SCOPES"] (Figma's
        // default) and empty/absent arrays are omitted so pre-existing
        // exports stay byte-identical. codeSyntax: stash only when
        // non-empty, same reasoning.
        ...(hasNonDefaultScopes(variable.scopes)
          ? { scopes: [...variable.scopes!] }
          : {}),
        ...(variable.codeSyntax && Object.keys(variable.codeSyntax).length > 0
          ? { codeSyntax: { ...variable.codeSyntax } }
          : {}),
        lastSyncedAt: new Date().toISOString(),
        // We snapshot the synced value so future merge calls can detect
        // two-sided conflicts. rawColor is transient render-time data and
        // must not leak into serialized extensions (legacy output stays
        // byte-identical).
        lastSyncedValue: stripRawColorFromValues({ ...values }),
      },
    },
  };
}

/**
 * True when a variable's scopes array is meaningfully restrictive — i.e.
 * present, non-empty, and not just the default ["ALL_SCOPES"].
 */
function hasNonDefaultScopes(scopes: string[] | undefined): boolean {
  if (!Array.isArray(scopes) || scopes.length === 0) return false;
  return !(scopes.length === 1 && scopes[0] === "ALL_SCOPES");
}

function mapResolvedType(
  resolvedType: FigmaVariable["resolvedType"],
  variableName: string,
  warnings: string[],
): TokenType {
  switch (resolvedType) {
    case "COLOR":
      return "color";
    case "FLOAT":
      // Figma FLOAT covers both pure numbers and dimensions. We default to
      // "dimension" because the typical FLOAT variable represents spacing,
      // sizing, or radius — all dimensions. A future enhancement could
      // sniff the variable name (e.g. "opacity/*" → "number") for better
      // type fidelity.
      return inferFloatType(variableName);
    case "STRING":
      return inferStringType(variableName);
    case "BOOLEAN":
      return "boolean";
    case "TIMING":
      // Config-2026 motion duration variables — plain numbers in SECONDS.
      return "duration";
    case "EASING":
      // Config-2026 easing variables — bezier (or spring) curve objects.
      return "cubicBezier";
    default: {
      const _exhaustive: never = resolvedType;
      warnings.push(
        `Unknown resolvedType "${_exhaustive}" for variable "${variableName}"; treating as string.`,
      );
      return "string";
    }
  }
}

function inferFloatType(variableName: string): TokenType {
  const lower = variableName.toLowerCase();
  if (lower.includes("opacity") || lower.includes("alpha")) return "number";
  if (lower.includes("font-weight") || lower.includes("weight"))
    return "fontWeight";
  if (lower.includes("duration") || lower.includes("delay"))
    return "duration";
  // Default: treat numeric variables as dimensions (px values).
  return "dimension";
}

function inferStringType(variableName: string): TokenType {
  const lower = variableName.toLowerCase();
  if (lower.includes("font-family") || lower.includes("font/family"))
    return "fontFamily";
  return "string";
}

function convertValue(
  rawValue: FigmaValue,
  variable: FigmaVariable,
  modeName: string,
  modeId: string,
  variableById: Map<string, FigmaVariable>,
  collectionNameById: Map<string, string>,
  opts: ConvertOptions,
  warnings: string[],
  onSpring: (spring: Record<string, unknown>) => void,
): TokenValue {
  const resolvedType = variable.resolvedType;

  // Composed color: a color and an opacity, at least one of them an alias
  // ("grey/900 at 50%"). Keep both parts and carry the resolved color as the
  // literal so every format has a correct fallback.
  if (resolvedType === "COLOR" && isComposedColor(rawValue)) {
    const ref = (alias: VariableAlias) =>
      convertValue(alias, variable, modeName, modeId, variableById, collectionNameById, opts, warnings, onSpring).reference;
    const colorPart: ComposedColor["color"] = isVariableAlias(rawValue.color)
      ? { reference: ref(rawValue.color) ?? "{unknown}" }
      : { literal: rgbaToHex(rawValue.color as { r: number; g: number; b: number; a?: number }) };
    const opacityPart: ComposedColor["opacity"] = isVariableAlias(rawValue.opacity)
      ? { reference: ref(rawValue.opacity) ?? "{unknown}" }
      : { literal: Number(rawValue.opacity) };
    const colorResolved = resolveFigmaValue(rawValue.color, variable, modeId, variableById);
    const resolved = resolveFigmaValue(rawValue, variable, modeId, variableById);
    const composed: ComposedColor = { color: colorPart, opacity: opacityPart };
    if (isRgb(colorResolved)) composed.colorOpaque = (colorResolved.a ?? 1) >= 1;
    if (isRgb(resolved)) {
      return {
        literal: rgbaToHex(resolved),
        rawColor: { r: resolved.r, g: resolved.g, b: resolved.b, a: resolved.a ?? 1 },
        composed,
      };
    }
    if (pointsOutside(rawValue, variable, modeId, variableById)) {
      const composedNote = `Color "${variable.name}" (mode "${modeName}") combines a color and an opacity, but one part points at a variable outside this file (likely a library) — exported without a resolved fallback color.`;
      warnings.push(composedNote);
      outsideRegistry.get(warnings)?.composed.push(composedNote);
    } else {
      // Everything it points at is in this file (an alias loop, or a part
      // that isn't a color): not a library matter.
      warnings.push(
        `Color "${variable.name}" (mode "${modeName}") combines a color and an opacity that couldn't be resolved in this file — exported without a resolved fallback color.`,
      );
    }
    // No resolved color: keep the color part as an alias so formats that
    // can't express the composition emit a reference (or their usual
    // cross-library skip) instead of an empty value.
    return "reference" in colorPart ? { reference: colorPart.reference, composed } : { composed };
  }

  // Alias references: convert variable ID → path-based reference for DTCG.
  if (isVariableAlias(rawValue)) {
    const target = variableById.get(rawValue.id);
    if (!target) {
      // Cross-library alias — target is in a published library this file
      // consumes, not in the local variable set. Preserve the original
      // Figma variable ID in the reference syntax so round-trip can
      // recover it AND formatters can detect this is unresolvable (vs a
      // genuine local-path alias).
      const aliasNote = `Alias to unknown variable ID ${rawValue.id} (likely a cross-library reference). Original ID preserved in reference for round-trip.`;
      warnings.push(aliasNote);
      outsideRegistry.get(warnings)?.aliases.push({ id: rawValue.id, note: aliasNote });
      return { reference: `{__library:${rawValue.id}}` };
    }
    // The DTCG alias path uses dots, QUALIFIED by the target's set group
    // (`{<set-slug>.color.brand.primary}`). The set qualifier does two
    // jobs: (1) same-path tokens in different collections resolve to the
    // right target instead of "whichever set was indexed last", and
    // (2) the emitted DTCG reference points at the actual location in the
    // output tree (tokens nest under the slugified set group), so
    // external DTCG tools like Style Dictionary v4 can resolve it.
    const targetPath = variableTokenPath(target, opts).path;
    const dotPath = targetPath.join(".");
    const targetCollectionName = collectionNameById.get(
      target.variableCollectionId,
    );
    if (!targetCollectionName) {
      warnings.push(
        `Alias target "${target.name}" belongs to unknown collection ${target.variableCollectionId} — emitting an unqualified reference.`,
      );
      return { reference: `{${dotPath}}` };
    }
    return { reference: `{${slugifySetName(targetCollectionName)}.${dotPath}}` };
  }

  // Literal values per type.
  if (resolvedType === "COLOR") {
    if (typeof rawValue === "object" && rawValue !== null && "r" in rawValue) {
      // The hex string stays the literal (legacy dialect + back-compat), but
      // we also carry the raw full-precision floats so the 2025.10 dialect
      // can emit `components` without round-tripping through 8-bit hex.
      // `rawColor` is transient — see TokenValue.rawColor in types.ts.
      return {
        literal: rgbaToHex(rawValue),
        rawColor: {
          r: rawValue.r,
          g: rawValue.g,
          b: rawValue.b,
          a: rawValue.a ?? 1,
        },
      };
    }
    warnings.push(`COLOR value isn't an RGB object: ${JSON.stringify(rawValue)}`);
    return { literal: String(rawValue) };
  }
  if (resolvedType === "FLOAT") {
    return { literal: typeof rawValue === "number" ? rawValue : Number(rawValue) };
  }
  if (resolvedType === "BOOLEAN") {
    return { literal: Boolean(rawValue) };
  }
  if (resolvedType === "TIMING") {
    // Figma TIMING values are plain numbers in SECONDS. DTCG duration uses
    // the structured `{ value, unit }` form — emit milliseconds.
    if (typeof rawValue === "number") {
      return { literal: { value: Math.round(rawValue * 1000 * 1000) / 1000, unit: "ms" } };
    }
    warnings.push(
      `TIMING value for "${variable.name}" (mode "${modeName}") isn't a number: ${JSON.stringify(rawValue)} — emitting as string.`,
    );
    return { literal: String(rawValue) };
  }
  if (resolvedType === "EASING") {
    const easing = rawValue as FigmaEasingValue;
    const cb = easing?.easingFunctionCubicBezier;
    if (cb && [cb.x1, cb.y1, cb.x2, cb.y2].every((n) => typeof n === "number")) {
      // DTCG cubicBezier: [x1, y1, x2, y2]. Named bezier types (EASE_OUT…)
      // carry their curve too, so they export exactly.
      return { literal: [cb.x1, cb.y1, cb.x2, cb.y2].map(roundMotion) };
    }
    if (easing && typeof easing === "object" && (easing.easingFunctionSpring || easing.type === "HOLD")) {
      // Springs and HOLD have no cubic-bezier form. Emit a standard "ease"
      // curve as a usable approximation and keep the exact easing in
      // $extensions so figma_import_tokens restores it.
      const kind = easing.type === "HOLD" ? "a hold (step)" : `a spring (${easing.type})`;
      warnings.push(
        `EASING variable "${variable.name}" (mode "${modeName}") is ${kind} — DTCG cubicBezier cannot represent it. Emitted a fallback cubicBezier; the exact easing is preserved in $extensions["figma-console-mcp"].spring.`,
      );
      onSpring({
        easingType: easing.type,
        ...(easing.easingFunctionSpring ? { bounce: roundMotion(easing.easingFunctionSpring.bounce) } : {}),
      });
      return { literal: easing.type === "HOLD" ? [0, 0, 1, 1] : [0.25, 0.1, 0.25, 1.0] };
    }
    const b = easing?.bezierValues;
    if (
      b &&
      typeof b.p1x === "number" &&
      typeof b.p1y === "number" &&
      typeof b.p2x === "number" &&
      typeof b.p2y === "number"
    ) {
      // DTCG cubicBezier: [p1x, p1y, p2x, p2y].
      return { literal: [b.p1x, b.p1y, b.p2x, b.p2y] };
    }
    if (easing && typeof easing === "object" && easing.springValues) {
      // Spring easings have no bezier representation — DTCG cannot express
      // springs. Emit a standard "ease" bezier as a usable approximation
      // and preserve the spring parameters in the token's
      // figma-console-mcp extensions for round-trip.
      warnings.push(
        `EASING variable "${variable.name}" (mode "${modeName}") is a spring (${easing.easingType ?? "unknown type"}) — DTCG cannot represent springs. Emitted a fallback cubicBezier; spring parameters preserved in $extensions["figma-console-mcp"].spring.`,
      );
      onSpring({
        easingType: easing.easingType,
        springValues: easing.springValues,
      });
      return { literal: [0.25, 0.1, 0.25, 1.0] };
    }
    warnings.push(
      `EASING value for "${variable.name}" (mode "${modeName}") has no usable bezierValues or springValues: ${JSON.stringify(rawValue)} — emitting as string.`,
    );
    return { literal: String(rawValue) };
  }
  // STRING and fallthrough.
  return { literal: typeof rawValue === "string" ? rawValue : String(rawValue) };
}

/**
 * Default mode per collection, keyed by the variableById map of one
 * conversion run (avoids threading another parameter through every helper).
 */
const defaultModeRegistry = new WeakMap<Map<string, FigmaVariable>, Map<string, string>>();
/** collectionId → (modeId → mode name), per conversion run. */
const modeNameRegistry = new WeakMap<Map<string, FigmaVariable>, Map<string, Map<string, string>>>();
const modeLookupRegistry = new WeakMap<Map<string, FigmaVariable>, Map<string, { names: string[]; idByName: Map<string, string> }>>();
/** Collections read from other libraries, whose modes are matched ignoring case (as library-variables.ts does). */
const libraryCollectionRegistry = new WeakMap<Map<string, FigmaVariable>, Set<string>>();
/** Ids of FLOAT variables some composed color uses as its opacity. */
const opacityVarRegistry = new WeakMap<Map<string, FigmaVariable>, Set<string>>();

type Rgba = { r: number; g: number; b: number; a?: number };

function isRgb(value: unknown): value is Rgba {
  return typeof value === "object" && value !== null && "r" in value && "g" in value && "b" in value;
}

/**
 * The mode each collection is read in along one alias chain, seeded with the
 * collection and mode whose value is being resolved. A collection the chain
 * has been through keeps its mode. Without it a chain that left a collection
 * and came back ("Color Scheme" in Dark, through "Contrast", to "Color
 * Scheme" again) returned in the mode picked from the hop before, the
 * collection's first: a composed color's Dark value was resolved from Light.
 */
type ChainModes = Map<string, string>;
const chainFrom = (owner: FigmaVariable, modeId: string): ChainModes => new Map([[owner.variableCollectionId, modeId]]);

/**
 * Resolve a raw Figma value to what Figma renders, following aliases.
 * An alias into the SAME collection keeps the mode; into another collection
 * it uses that collection's default mode. A composed color applies its
 * opacity (a percent) only when the color is fully opaque — a
 * semi-transparent color keeps its own alpha, which is what Figma does.
 * Returns undefined when a hop leaves the file (library variable) or loops.
 */
/**
 * The mode of `target` an alias from `owner`'s `modeId` resolves to: the mode
 * its collection already has in this chain; else the same mode within a
 * collection; across collections (or with no value there), the same mode name
 * (ignoring case for a library collection) via pickAliasMode, else the target
 * collection's default mode. One rule with library-variables.ts.
 */
function aliasTargetMode(target: FigmaVariable, owner: FigmaVariable, modeId: string, variableById: Map<string, FigmaVariable>, chain: ChainModes): string {
  const mode = pickTargetMode(target, owner, modeId, variableById, chain);
  if (!chain.has(target.variableCollectionId)) chain.set(target.variableCollectionId, mode);
  return mode;
}

function pickTargetMode(target: FigmaVariable, owner: FigmaVariable, modeId: string, variableById: Map<string, FigmaVariable>, chain: ChainModes): string {
  const kept = chain.get(target.variableCollectionId);
  if (kept !== undefined && target.valuesByMode[kept] !== undefined) return kept;
  if (target.variableCollectionId === owner.variableCollectionId && target.valuesByMode[modeId] !== undefined) return modeId;
  const ownerModeName = modeNameRegistry.get(variableById)?.get(owner.variableCollectionId)?.get(modeId);
  const lookup = modeLookupRegistry.get(variableById)?.get(target.variableCollectionId);
  const idByName = lookup?.idByName ?? new Map<string, string>();
  const ignoreCase = !!libraryCollectionRegistry.get(variableById)?.has(target.variableCollectionId);
  const picked = pickAliasMode(
    lookup?.names ?? [],
    ownerModeName,
    ignoreCase,
    (name) => target.valuesByMode[idByName.get(name)!] !== undefined,
  );
  return (
    (picked !== undefined ? idByName.get(picked) : undefined) ??
    defaultModeRegistry.get(variableById)?.get(target.variableCollectionId) ??
    Object.keys(target.valuesByMode)[0]
  );
}

function resolveFigmaValue(
  raw: unknown,
  owner: FigmaVariable,
  modeId: string,
  variableById: Map<string, FigmaVariable>,
  depth = 0,
  chain: ChainModes = chainFrom(owner, modeId),
): unknown {
  if (depth > 20) return undefined;
  if (isVariableAlias(raw)) {
    const target = variableById.get(raw.id);
    if (!target) return undefined;
    const targetMode = aliasTargetMode(target, owner, modeId, variableById, chain);
    return resolveFigmaValue(target.valuesByMode[targetMode], target, targetMode, variableById, depth + 1, chain);
  }
  if (isComposedColor(raw)) {
    const color = resolveFigmaValue(raw.color, owner, modeId, variableById, depth + 1, chain);
    const opacity = resolveFigmaValue(raw.opacity, owner, modeId, variableById, depth + 1, chain);
    if (!isRgb(color) || typeof opacity !== "number") return undefined;
    return { r: color.r, g: color.g, b: color.b, a: composedAlpha(color.a, opacity) };
  }
  return raw;
}

/**
 * Whether an alias (or a composed color's parts), followed through the file in
 * the modes the conversion uses (aliasTargetMode), reaches a variable that
 * isn't in it.
 */
function pointsOutside(
  raw: unknown,
  owner: FigmaVariable,
  modeId: string,
  variableById: Map<string, FigmaVariable>,
  seen = new Set<string>(),
  chain: ChainModes = chainFrom(owner, modeId),
): boolean {
  if (isComposedColor(raw)) {
    return pointsOutside(raw.color, owner, modeId, variableById, seen, chain) || pointsOutside(raw.opacity, owner, modeId, variableById, seen, chain);
  }
  if (!isVariableAlias(raw)) return false;
  const target = variableById.get(raw.id);
  if (!target) return true;
  const targetMode = aliasTargetMode(target, owner, modeId, variableById, chain);
  const key = `${raw.id}|${targetMode}`;
  if (seen.has(key)) return false;
  seen.add(key);
  return pointsOutside(target.valuesByMode[targetMode], target, targetMode, variableById, seen, chain);
}

/**
 * Convert Figma's `{r, g, b, a}` floats (0–1 range) to a hex string. Returns
 * `#RRGGBB` when alpha is 1 (or absent), `#RRGGBBAA` when alpha < 1.
 */
export function rgbaToHex(rgba: { r: number; g: number; b: number; a?: number }): string {
  const r = clampByte(rgba.r);
  const g = clampByte(rgba.g);
  const b = clampByte(rgba.b);
  const a = rgba.a ?? 1;

  const hex = `#${byteToHex(r)}${byteToHex(g)}${byteToHex(b)}`;
  if (a >= 1) return hex;
  return `${hex}${byteToHex(clampByte(a))}`;
}

function clampByte(f: number): number {
  return Math.max(0, Math.min(255, Math.round(f * 255)));
}

function byteToHex(byte: number): string {
  return byte.toString(16).padStart(2, "0").toUpperCase();
}
