/**
 * The one font table (spec §12.1). The measure script, the build script and
 * the plan all read FONT_SET, and the measure pass returns the effective map
 * (after fallbacks) that the build then assigns, so measured text and built
 * text always use the same font.
 */

export const FONT_SET = {
	medium: { family: "Inter", style: "Medium" },
	bold: { family: "Inter", style: "Bold" },
	italic: { family: "Inter", style: "Medium Italic" },
	boldItalic: { family: "Inter", style: "Bold Italic" },
	regular: { family: "Inter", style: "Regular" },
} as const;

export type FontKey = keyof typeof FONT_SET;

export interface FontName {
	family: string;
	style: string;
}

export type EffectiveFonts = Record<FontKey, FontName>;

export const FONT_KEYS = Object.keys(FONT_SET) as FontKey[];

/**
 * Fallback chain per key, tried in order. `medium` is the base every chain
 * ends on; if even that fails, the caller's default font (the node's own,
 * probed in the plugin) is used.
 */
export const FONT_FALLBACKS: Readonly<Record<FontKey, readonly FontKey[]>> = {
	medium: ["medium", "regular"],
	bold: ["bold", "medium", "regular"],
	italic: ["italic", "medium", "regular"],
	boldItalic: ["boldItalic", "bold", "medium", "regular"],
	regular: ["regular", "medium"],
};

export interface FontResolution {
	fonts: EffectiveFonts;
	/** Keys whose own font didn't load. */
	fallbacks: FontKey[];
}

/**
 * Effective fonts from the set of keys that loaded. Pure, so the plugin-side
 * copy (generated from FONT_FALLBACKS) and this function agree by construction.
 */
export function resolveEffectiveFonts(loaded: ReadonlySet<FontKey> | Partial<Record<FontKey, boolean>>, defaultFont?: FontName): FontResolution {
	const ok = (k: FontKey): boolean => (loaded instanceof Set ? loaded.has(k) : (loaded as Partial<Record<FontKey, boolean>>)[k] === true);
	const fonts = {} as EffectiveFonts;
	const fallbacks: FontKey[] = [];
	for (const key of FONT_KEYS) {
		const hit = FONT_FALLBACKS[key].find(ok);
		if (hit !== key) fallbacks.push(key);
		if (hit) fonts[key] = { ...FONT_SET[hit] };
		else if (defaultFont) fonts[key] = { ...defaultFont };
		else fonts[key] = { ...FONT_SET.medium };
	}
	return { fonts, fallbacks };
}

/** Font key for a run's emphasis: bold and italic together use boldItalic. */
export function fontKeyFor(bold: boolean | undefined, italic: boolean | undefined, base: FontKey = "medium"): FontKey {
	if (bold && italic) return "boldItalic";
	if (bold) return "bold";
	if (italic) return base === "bold" ? "boldItalic" : "italic";
	return base;
}

/** Stable string key for dedupe tables ("Inter/Medium"). */
export function fontId(f: FontName): string {
	return `${f.family}/${f.style}`;
}
