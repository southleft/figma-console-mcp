/**
 * STYLE_KEYS: the computed-style properties the collector reads and the normalizer interprets
 * (spec §5.4). One table for both sides, so a key can't mean one thing in the page and another on
 * the server. The collector receives it as JSON data (collector.ts can't import at runtime from
 * its shipped functions), and the normalizer imports it directly.
 *
 * Element keys are omitted from a captured style when the computed value equals the default given
 * here, which is what keeps tens of thousands of nodes' styles small after dedupe. A null default
 * means "always emitted when relevant". The collector also leaves out values that can't paint:
 * a side's border color when that side has no visible border, and every outline key when
 * outline-style is none.
 */

/** [short key, CSS property, default or null]. */
export type ElementStyleKey = readonly [string, string, string | null];
/** [short key, CSS property]. Always emitted. */
export type RunStyleKey = readonly [string, string];

export interface StyleKeyTable {
	readonly element: readonly ElementStyleKey[];
	readonly run: readonly RunStyleKey[];
	/** Paragraph-level keys, read once per text leaf (RawText.ta/ti/ws, trunc, clamp). */
	readonly leaf: readonly RunStyleKey[];
}

export const STYLE_KEYS: StyleKeyTable = {
	element: [
		["d", "display", "inline"],
		["po", "position", "static"],
		["zi", "z-index", "auto"],
		["fl", "float", "none"],
		["t", "top", "auto"],
		["r", "right", "auto"],
		["b", "bottom", "auto"],
		["l", "left", "auto"],
		["pt", "padding-top", "0px"],
		["pr", "padding-right", "0px"],
		["pb", "padding-bottom", "0px"],
		["pl", "padding-left", "0px"],
		["btw", "border-top-width", "0px"],
		["brw", "border-right-width", "0px"],
		["bbw", "border-bottom-width", "0px"],
		["blw", "border-left-width", "0px"],
		["bts", "border-top-style", "none"],
		["brs", "border-right-style", "none"],
		["bbs", "border-bottom-style", "none"],
		["bls", "border-left-style", "none"],
		["btc", "border-top-color", null],
		["brc", "border-right-color", null],
		["bbc", "border-bottom-color", null],
		["blc", "border-left-color", null],
		["rtl", "border-top-left-radius", "0px"],
		["rtr", "border-top-right-radius", "0px"],
		["rbr", "border-bottom-right-radius", "0px"],
		["rbl", "border-bottom-left-radius", "0px"],
		["bg", "background-color", "rgba(0, 0, 0, 0)"],
		["bgi", "background-image", "none"],
		["bgs", "background-size", "auto"],
		["bgp", "background-position", "0% 0%"],
		["bgr", "background-repeat", "repeat"],
		["bgc", "background-clip", "border-box"],
		["wbgc", "-webkit-background-clip", "border-box"],
		["bgo", "background-origin", "padding-box"],
		["bgbm", "background-blend-mode", "normal"],
		["sh", "box-shadow", "none"],
		["op", "opacity", "1"],
		["mbm", "mix-blend-mode", "normal"],
		["fi", "filter", "none"],
		["bf", "backdrop-filter", "none"],
		["ox", "overflow-x", "visible"],
		["oy", "overflow-y", "visible"],
		["cp", "clip-path", "none"],
		["mk", "mask-image", "none"],
		["vi", "visibility", "visible"],
		["cv", "content-visibility", "visible"],
		["fd", "flex-direction", "row"],
		["fw", "flex-wrap", "nowrap"],
		["jc", "justify-content", "normal"],
		["ai", "align-items", "normal"],
		["ac", "align-content", "normal"],
		["as", "align-self", "auto"],
		["fg", "flex-grow", "0"],
		["fsh", "flex-shrink", "1"],
		["fb", "flex-basis", "auto"],
		["or", "order", "0"],
		["rg", "row-gap", "normal"],
		["cg", "column-gap", "normal"],
		["gtc", "grid-template-columns", "none"],
		["gtr", "grid-template-rows", "none"],
		["gcs", "grid-column-start", "auto"],
		["gce", "grid-column-end", "auto"],
		["grs", "grid-row-start", "auto"],
		["gre", "grid-row-end", "auto"],
		["ji", "justify-items", "normal"],
		["js", "justify-self", "auto"],
		["ols", "outline-style", "none"],
		["olw", "outline-width", "0px"],
		["olc", "outline-color", null],
		["olo", "outline-offset", "0px"],
		["of", "object-fit", "fill"],
		["opp", "object-position", "50% 50%"],
		["lst", "list-style-type", "disc"],
		["lsp", "list-style-position", "outside"],
		// Controls compute `auto`; everything else `none`, so controls always carry the key.
		["ap", "appearance", "none"],
		["dir", "direction", "ltr"],
		["wm", "writing-mode", "horizontal-tb"],
	],
	run: [
		["ff", "font-family"],
		["fz", "font-size"],
		["fwt", "font-weight"],
		["fst", "font-style"],
		["lh", "line-height"],
		["ls", "letter-spacing"],
		["c", "color"],
		["tfc", "-webkit-text-fill-color"],
		["tt", "text-transform"],
		["tdl", "text-decoration-line"],
		["tds", "text-decoration-style"],
		["tdc", "text-decoration-color"],
		["tdt", "text-decoration-thickness"],
		["tuo", "text-underline-offset"],
		["tdsi", "text-decoration-skip-ink"],
		["fvc", "font-variant-caps"],
		["tsh", "text-shadow"],
		["tsw", "-webkit-text-stroke-width"],
		["tsc", "-webkit-text-stroke-color"],
		["va", "vertical-align"],
	],
	leaf: [
		["ta", "text-align"],
		["ti", "text-indent"],
		["ws", "white-space"],
		["to", "text-overflow"],
		["lc", "-webkit-line-clamp"],
	],
};

/** Short key → CSS property, for the normalizer. */
export const STYLE_PROPERTY_BY_KEY: Readonly<Record<string, string>> =
	Object.freeze(
		Object.fromEntries(
			[...STYLE_KEYS.element, ...STYLE_KEYS.run, ...STYLE_KEYS.leaf].map(
				(k) => [k[0], k[1]],
			),
		),
	);

/** Element key → default (keys absent from a captured style have this value). */
export const ELEMENT_STYLE_DEFAULTS: Readonly<Record<string, string | null>> =
	Object.freeze(
		Object.fromEntries(STYLE_KEYS.element.map((k) => [k[0], k[2]])),
	);
