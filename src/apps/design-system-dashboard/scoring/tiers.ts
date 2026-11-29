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
		.split(/[^A-Za-z]+/)
		.map((w) => w.toLowerCase())
		.filter(Boolean);
}

/**
 * Whether a segment is a scale step: a number (500, 9), a Material accent
 * step (A100), a suffixed step (500A, 50-alpha), or a t-shirt size.
 */
export function isScaleStep(segment: string): boolean {
	return /^\d/.test(segment) || /^[A-Za-z]\d+$/.test(segment) || /^(\d*x{0,3}[sl]|sm|md|lg|xs|xl)$/i.test(segment);
}

/**
 * Whether a name's leaf is appearance-based: after skipping trailing scale
 * steps, a word of the leaf is a color word (color/blue/500, lightBlue/500,
 * blueA/9, accent-blue). A color word earlier in the path, as in
 * label/coral/fgColor/active, names a scheme and is left alone.
 */
export function isVisualColorName(name: string): boolean {
	const parts = nameSegments(name);
	while (parts.length > 1 && isScaleStep(parts[parts.length - 1])) parts.pop();
	// Radix alpha scales: blueA → blue
	const leaf = (parts[parts.length - 1] ?? "").replace(/([a-z])A$/, "$1");
	return words(leaf).some((w) => VISUAL_COLOR_WORDS.includes(w));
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
const TIER_WORDS = new Set(["primitive", "primitives", "palette", "palettes", "foundation", "foundations", "core", "base", "global", "ref", "reference"]);
function isTierName(name: string): boolean {
	return words(name).some((w) => TIER_WORDS.has(w));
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
}

const cache = new WeakMap<DesignSystemRawData, PrimitiveTiers>();

/**
 * A collection is a primitive tier when at least 80% of its values are raw
 * AND it's structured like one:
 *   - most of its names end in a scale step (blue/500, primary/100, A100,
 *     size/4, radius/sm) — a palette or scale, whatever its hue words, even
 *     in its own library file that nothing here aliases into; or
 *   - it's named as a tier (Primitives, _Primitives, Core, Base, Global, …); or
 *   - it has no colors and other collections alias into it.
 *
 * Not by appearance names: that's circular (a hard-coded theme named
 * text/gray, bg/white would excuse itself from the naming check). Not by raw
 * share alone: a hard-coded semantic layer with component tokens on top is
 * bad layering, not a palette. And deliberately NOT "the collection with the
 * most raw values": a large multi-mode theme collection can hold the most
 * raw values in a file while being mostly aliases into a primitive library,
 * and treating it as the primitive tier hid every color token.
 */
export function detectPrimitiveTiers(data: DesignSystemRawData): PrimitiveTiers {
	const hit = cache.get(data);
	if (hit) return hit;
	const stats = new Map<string, CollectionTierStats>();
	const collectionOf = new Map<string, string>();
	const statFor = (key: string): CollectionTierStats => {
		let s = stats.get(key);
		if (!s) {
			s = { raw: 0, alias: 0, referencedBy: 0, colors: 0, variables: 0, scaleNamed: 0 };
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
	for (const c of data.collections ?? []) if (c.id) names.set(c.id, c.name ?? "");

	const ids = new Set<string>();
	const sources = new Set<string>();
	for (const [key, s] of stats) {
		const total = s.raw + s.alias;
		if (total === 0) continue;
		if (s.alias === 0 && s.colors === 0) sources.add(key);
		if (s.raw / total < PRIMITIVE_RAW_SHARE) continue;
		const scale = s.scaleNamed / s.variables >= SCALE_NAME_SHARE;
		const named = isTierName(names.get(key) ?? "");
		// Colors need a scale or a tier name; being aliased into isn't enough,
		// since a hard-coded semantic layer can have component tokens on top.
		const looksLikeTier = scale || named || (s.colors === 0 && s.referencedBy > 0);
		if (looksLikeTier) ids.add(key);
	}
	const result = { ids, sources, stats };
	cache.set(data, result);
	return result;
}
