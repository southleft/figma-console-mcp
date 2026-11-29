/**
 * Token tiers: which variable collections are the primitive tier (the
 * palette and scales other tokens alias into). Shared by the checks that
 * judge only the tokens OUTSIDE that tier — primitives are supposed to
 * describe appearance and hold raw values.
 */
import type { DesignSystemRawData } from "./types.js";

/** Color words that indicate visual (non-semantic) naming. */
export const VISUAL_COLOR_WORDS = [
	"red",
	"blue",
	"green",
	"yellow",
	"orange",
	"purple",
	"pink",
	"black",
	"white",
	"gray",
	"grey",
	"cyan",
	"magenta",
	"teal",
	"indigo",
	"violet",
	"brown",
	"lime",
	"amber",
	"emerald",
	"rose",
	"sky",
	"slate",
	"zinc",
	"stone",
	"neutral",
];

/** A variable name's path segments ("Color / Blue / 500" → ["Color", "Blue", "500"]). */
export function nameSegments(name: string): string[] {
	return name.split(/[/.]/).map((s) => s.trim()).filter(Boolean);
}

/** Words in a name segment: "lightBlue" → ["light", "blue"], "cyan-bright" → ["cyan", "bright"]. */
function words(segment: string): string[] {
	return segment
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.split(/[^A-Za-z]+/)
		.map((w) => w.toLowerCase())
		.filter(Boolean);
}

/**
 * Whether a segment is a scale step: a number (500, 9), a Material accent
 * step (A100), a suffixed step (500A, 50-alpha), or a t-shirt size.
 */
export function isScaleStep(segment: string): boolean {
	return /^\d/.test(segment) || /^A\d+$/i.test(segment) || /^(\d*x{0,3}[sl]|[sml]|sm|md|lg|xs|xl)$/i.test(segment);
}

const SHADE_WORDS = ["light", "dark", "deep", "pale", "bright"];

/**
 * Whether a name's leaf is appearance-based: after skipping trailing scale
 * steps, the leaf starts with a hue (blue, cyan-bright, blueA) or is a shade
 * plus a hue (lightBlue, darkgray). Intent names that mention a color stay
 * semantic (text/onWhite, bg/neutralSubtle), as does a color word earlier in
 * the path (label/coral/fgColor/active, a scheme name).
 */
export function isVisualColorName(name: string): boolean {
	const parts = nameSegments(name);
	while (parts.length > 1 && isScaleStep(parts[parts.length - 1])) parts.pop();
	// Radix alpha scales: blueA → blue
	const leaf = (parts[parts.length - 1] ?? "").replace(/([a-z])A$/, "$1");
	const w = words(leaf);
	if (w.length === 0) return false;
	// "neutral" is also an intent word (bg/neutralSubtle); only a bare "neutral" leaf is a palette name.
	if (w[0] === "neutral") return w.length === 1;
	if (VISUAL_COLOR_WORDS.includes(w[0])) return true;
	if (w.length === 2 && SHADE_WORDS.includes(w[0]) && VISUAL_COLOR_WORDS.includes(w[1])) return true;
	const lower = leaf.toLowerCase();
	return SHADE_WORDS.some((shade) => VISUAL_COLOR_WORDS.some((hue) => lower === shade + hue));
}

/**
 * The variable a value points at: a plain alias's target, or for a composed
 * color ({ color, opacity } — "grey/900 at 50%") the color's target, else the
 * opacity's. A composed color that references a primitive IS alias usage.
 */
export function aliasTargetId(value: unknown): string | null {
	if (typeof value !== "object" || value === null) return null;
	const v = value as Record<string, any>;
	if (v.type === "VARIABLE_ALIAS" && typeof v.id === "string") return v.id;
	if ("color" in v && "opacity" in v) {
		for (const part of [v.color, v.opacity]) {
			if (part && part.type === "VARIABLE_ALIAS" && typeof part.id === "string") return part.id;
		}
	}
	return null;
}

/** Check if a value entry is a variable alias reference. */
export function isAlias(value: unknown): boolean {
	return aliasTargetId(value) !== null;
}

/** Words in a collection name that declare a primitive tier (matched in _Primitives, baseTokens, core_tokens). */
const TIER_WORDS = new Set([
	"primitive", "primitives", "palette", "palettes", "foundation", "foundations",
	"core", "base", "global", "globals", "ref", "refs", "reference", "references",
]);

/** Words that mark a token's role (bg/accent, text/primary): a semantic layer, not a palette. */
const ROLE_WORDS = new Set([
	"bg", "background", "text", "fg", "foreground", "border", "surface", "icon", "link", "button",
	"shadow", "focus", "outline", "overlay", "fill", "stroke", "on", "interactive", "disabled", "hover",
]);
function isTierName(name: string): boolean {
	// "Tier 1" / "Tier-1" is the primitive tier by a common convention (Tier 1 | Primitive, Core – Tier 1).
	return words(name).some((w) => TIER_WORDS.has(w)) || /\btier\s*[-_]?\s*1\b/i.test(name);
}

/** A variable whose path starts with a tier word (primitive/color/…, core/…) is a primitive wherever it lives. */
function isTierPath(name: string): boolean {
	const first = nameSegments(name)[0];
	return !!first && words(first).some((w) => TIER_WORDS.has(w));
}

/** Share of a collection's values that must be raw for it to be a primitive tier. */
const PRIMITIVE_RAW_SHARE = 0.8;
/** Share of a collection's variables whose names must end in a scale step for it to read as a scale. */
const SCALE_NAME_SHARE = 0.5;

export interface CollectionTierStats {
	raw: number;
	alias: number;
	/** Aliases from OTHER collections that point at this collection's variables. */
	referencedBy: number;
	colors: number;
	variables: number;
	/** Variables whose name ends in a scale step (blue/500, primary/100, size/4). */
	scaleNamed: number;
	/** Variables whose name contains a role word (bg/accent, text/primary). */
	roleNamed: number;
	modes: number;
}

export interface PrimitiveTiers {
	/** Collection ids that are the primitive tier: palettes and scales, where appearance names are expected. */
	ids: Set<string>;
	/**
	 * Collections with no aliases and no colors (a motion-timing set, a flat
	 * size scale). They have nothing to alias into, so alias usage leaves
	 * their raw values out.
	 */
	sources: Set<string>;
	stats: Map<string, CollectionTierStats>;
	/** Whether a variable is a primitive: in a primitive-tier collection, or named under a tier path (primitive/…). */
	isPrimitive(variable: { name?: string; variableCollectionId?: string }): boolean;
}

/**
 * Which collections are the primitive tier (palettes and scales):
 *   - Named as a tier (Primitives, _Primitives, DSPrimitives, Core, Base,
 *     Globals, Tier 1, …): yes, unless it's mostly aliases across several modes. A
 *     Primitives collection may alias a brand root and still be primitives.
 *   - Otherwise, only if at least 80% of its values are raw, it has ONE mode
 *     (themes have modes; palettes don't), and either most names end in a
 *     scale step (blue/500, primary/100, A100, size/m) or other collections
 *     alias into it and its names aren't role names (blue/light, white — not
 *     bg/accent, which is a hard-coded semantic layer).
 *
 * Variables named under a tier path (primitive/color/…, core/…) are
 * primitives too, wherever they live: some systems keep primitives in a
 * multi-mode collection alongside other tokens.
 *
 * Not by size: a large multi-mode theme collection can hold the most raw
 * values in a file while being mostly aliases into a primitive library;
 * treating it as the primitive tier hid every color token. Not by
 * appearance names: a hard-coded theme named text/gray would excuse itself.
 */
export function detectPrimitiveTiers(data: DesignSystemRawData): PrimitiveTiers {
	const stats = new Map<string, CollectionTierStats>();
	const collectionOf = new Map<string, string>();
	const statFor = (key: string): CollectionTierStats => {
		let s = stats.get(key);
		if (!s) {
			s = { raw: 0, alias: 0, referencedBy: 0, colors: 0, variables: 0, scaleNamed: 0, roleNamed: 0, modes: 0 };
			stats.set(key, s);
		}
		return s;
	};
	for (const v of data.variables ?? []) {
		if (v.id) collectionOf.set(v.id, v.variableCollectionId ?? "?");
	}
	for (const v of data.variables ?? []) {
		const key = v.variableCollectionId ?? "?";
		const s = statFor(key);
		s.variables++;
		if (v.resolvedType === "COLOR") s.colors++;
		const segs = nameSegments(v.name ?? "");
		if (segs.length > 1 && isScaleStep(segs[segs.length - 1])) s.scaleNamed++;
		if (segs.some((seg) => words(seg).some((w) => ROLE_WORDS.has(w)))) s.roleNamed++;
		for (const value of Object.values(v.valuesByMode ?? {})) {
			const target = aliasTargetId(value);
			if (target === null) {
				s.raw++;
				continue;
			}
			s.alias++;
			const targetCollection = collectionOf.get(target);
			if (targetCollection && targetCollection !== key) statFor(targetCollection).referencedBy++;
		}
	}
	const names = new Map<string, string>();
	for (const c of data.collections ?? []) {
		if (!c.id) continue;
		names.set(c.id, c.name ?? "");
		statFor(c.id).modes = Array.isArray(c.modes) ? c.modes.length : 0;
	}

	const ids = new Set<string>();
	const sources = new Set<string>();
	for (const [key, s] of stats) {
		const total = s.raw + s.alias;
		if (total === 0) continue;
		if (s.alias === 0 && s.colors === 0) sources.add(key);
		const rawShare = s.raw / total;
		const singleMode = s.modes <= 1;
		// The author named it a tier: trust that unless it's mostly aliases
		// across several modes (a theme). It may alias a brand root.
		if (isTierName(names.get(key) ?? "") && (rawShare >= 0.5 || singleMode)) {
			ids.add(key);
			continue;
		}
		// Unnamed: a palette or scale is raw, single-mode (themes have modes),
		// and either stepped (blue/500, primary/100) or aliased into without
		// role names (blue/light; but not bg/accent — a hard-coded semantic layer).
		if (rawShare < PRIMITIVE_RAW_SHARE || !singleMode) continue;
		const scale = s.scaleNamed / s.variables >= SCALE_NAME_SHARE;
		const roleLike = s.roleNamed / s.variables >= 0.5;
		if (scale || (s.referencedBy > 0 && !roleLike)) ids.add(key);
	}
	return {
		ids,
		sources,
		stats,
		isPrimitive: (v) => ids.has(v.variableCollectionId ?? "?") || isTierPath(v.name ?? ""),
	};
}
