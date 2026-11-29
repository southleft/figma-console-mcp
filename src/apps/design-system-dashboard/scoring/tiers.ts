/**
 * Token tiers: which variable collections are the primitive tier (the
 * palette and scales other tokens alias into). Shared by the checks that
 * judge only the tokens OUTSIDE that tier — primitives are supposed to
 * describe appearance and hold raw values.
 */
import type { DesignSystemRawData } from "./types.js";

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

export const PRIMITIVE_NAME_RE = /primitive|core|base|palette|brand|foundation/i;

/** Share of a collection's values that must be raw for it to count as a primitive tier by shape. */
const PRIMITIVE_RAW_SHARE = 0.8;

export interface CollectionTierStats {
	raw: number;
	alias: number;
	/** Aliases from OTHER collections that point at this collection's variables. */
	referencedBy: number;
}

export interface PrimitiveTiers {
	/** Collection ids that are the primitive tier: palettes and scales, where appearance names are expected. */
	ids: Set<string>;
	/**
	 * Collections with no aliases at all. They can't alias into anything (a
	 * motion-timing set, or a flat token set), so layering checks leave their
	 * raw values out; that alone doesn't make them a palette.
	 */
	sources: Set<string>;
	stats: Map<string, CollectionTierStats>;
}

/**
 * A collection is a primitive tier when it:
 *   - is named as one (primitive, core, base, palette, brand, foundation), or
 *   - is mostly raw values AND other collections alias into it.
 * A collection with no aliases is a source (see PrimitiveTiers.sources), and
 * a primitive tier too only if one of the rules above also holds: a flat
 * set of intent-named tokens (icon/default) isn't a palette.
 *
 * Deliberately NOT "the collection with the most raw values": in a large
 * multi-mode system the semantic theme collection can hold the most raw
 * values in absolute terms (nine modes of a few hundred colors) while being
 * mostly aliases into a primitive library, and treating it as the primitive
 * tier hid every color token from the naming and layering checks.
 */
export function detectPrimitiveTiers(data: DesignSystemRawData): PrimitiveTiers {
	const stats = new Map<string, CollectionTierStats>();
	const collectionOf = new Map<string, string>();
	const statFor = (key: string): CollectionTierStats => {
		let s = stats.get(key);
		if (!s) {
			s = { raw: 0, alias: 0, referencedBy: 0 };
			stats.set(key, s);
		}
		return s;
	};
	for (const v of data.variables ?? []) {
		if (v.id) collectionOf.set(v.id, v.variableCollectionId ?? "?");
	}
	for (const v of data.variables ?? []) {
		const key = v.variableCollectionId ?? "?";
		for (const value of Object.values(v.valuesByMode ?? {})) {
			const target = aliasTargetId(value);
			if (target === null) {
				statFor(key).raw++;
				continue;
			}
			statFor(key).alias++;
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
		if (s.alias === 0 && s.raw > 0) sources.add(key);
		const named = PRIMITIVE_NAME_RE.test(names.get(key) ?? "");
		const shapedLikePrimitive = total > 0 && s.raw / total >= PRIMITIVE_RAW_SHARE && s.referencedBy > 0;
		if (named || shapedLikePrimitive) ids.add(key);
	}
	return { ids, sources, stats };
}
