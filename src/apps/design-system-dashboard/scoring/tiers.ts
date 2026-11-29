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

/**
 * Whether a name's leaf is a visual color word. Trailing scale steps (500,
 * 500A, 50-alpha) are skipped first, so color/blue/500 reads as "blue"; a
 * color word earlier in the path, as in label/coral/fgColor/active, names a
 * scheme and is left alone.
 */
export function isVisualColorName(name: string): boolean {
	const parts = nameSegments(name);
	while (parts.length > 1 && /^\d/.test(parts[parts.length - 1])) parts.pop();
	const leaf = (parts[parts.length - 1] ?? "").toLowerCase();
	return VISUAL_COLOR_WORDS.some((word) => leaf === word || leaf.startsWith(`${word}-`) || leaf.startsWith(`${word} `));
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

/** Collection names that declare a primitive tier, matched as whole words. */
const TIER_WORD_RE = /\b(primitives?|palettes?|foundations?|core|base|global|ref|reference)\b/i;

/** Share of a collection's values that must be raw for it to be a primitive tier. */
const PRIMITIVE_RAW_SHARE = 0.8;
/** Share of a collection's colors that must have appearance names for it to read as a palette. */
const PALETTE_VISUAL_SHARE = 0.5;

export interface CollectionTierStats {
	raw: number;
	alias: number;
	/** Aliases from OTHER collections that point at this collection's variables. */
	referencedBy: number;
	colors: number;
	visualColors: number;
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
 * AND it looks like one:
 *   - with colors: at least half of them have appearance names (blue/500) —
 *     a palette, whether or not this file aliases into it (primitives often
 *     live in their own library file);
 *   - without colors: it's named as a tier (Primitives, Core, Base, …, as a
 *     whole word) or other collections alias into it (a size scale).
 *
 * Raw share alone isn't enough: a semantic collection of hard-coded values
 * that component tokens alias into is bad layering, not a palette, and its
 * intent names (bg/accent) say so. A name alone isn't enough either: a
 * "Brand" or "Base theme" collection can be a semantic layer.
 *
 * Deliberately NOT "the collection with the most raw values": in a large
 * multi-mode system the semantic theme collection can hold the most raw
 * values in absolute terms (nine modes of a few hundred colors) while being
 * mostly aliases into a primitive library, and treating it as the primitive
 * tier hid every color token from the naming and layering checks.
 */
export function detectPrimitiveTiers(data: DesignSystemRawData): PrimitiveTiers {
	const hit = cache.get(data);
	if (hit) return hit;
	const stats = new Map<string, CollectionTierStats>();
	const collectionOf = new Map<string, string>();
	const statFor = (key: string): CollectionTierStats => {
		let s = stats.get(key);
		if (!s) {
			s = { raw: 0, alias: 0, referencedBy: 0, colors: 0, visualColors: 0 };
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
		if (v.resolvedType === "COLOR") {
			s.colors++;
			if (isVisualColorName(v.name ?? "")) s.visualColors++;
		}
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
		const looksLikeTier =
			s.colors > 0
				? s.visualColors / s.colors >= PALETTE_VISUAL_SHARE
				: TIER_WORD_RE.test(names.get(key) ?? "") || s.referencedBy > 0;
		if (looksLikeTier) ids.add(key);
	}
	const result = { ids, sources, stats };
	cache.set(data, result);
	return result;
}
