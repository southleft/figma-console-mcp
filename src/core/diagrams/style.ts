/**
 * Colors and styling (spec §11): color parsing, FigJam palettes and snapping,
 * WCAG text contrast, themes, Mermaid CSS → StyleSpec, and resolved style
 * options.
 *
 * Palette snapping uses CIEDE2000 rather than the spec's ΔE76: ΔE76 snaps
 * `#f9f` to pink and Mermaid's `#FFFFDE` cluster color to the green tint,
 * contradicting the spec's own examples; CIEDE2000 gives the documented
 * results (`#f9f → lightPink`, `#FFFFDE → #FFFBF0`) because it weights hue
 * and chroma the way people see them.
 */

import type { WarningSink } from "./errors.js";
import type { DiagramKind, DNode, LineType, Rgba, StyleSpec } from "./model.js";
import { shapeInfo } from "./shapes.js";

// ---------------------------------------------------------------------------
// Basic color utilities
// ---------------------------------------------------------------------------

export function rgba(r: number, g: number, b: number, a = 1): Rgba {
	return { r, g, b, a };
}

const HEX_RE = /^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function parseHex(input: string): Rgba | null {
	const m = HEX_RE.exec(input.trim());
	if (!m) return null;
	let h = m[1];
	if (h.length <= 4) h = h.split("").map((c) => c + c).join("");
	const n = (i: number): number => parseInt(h.slice(i, i + 2), 16) / 255;
	return { r: n(0), g: n(2), b: n(4), a: h.length === 8 ? n(6) : 1 };
}

/** `#RRGGBB`, uppercase; alpha is carried separately as paint opacity. */
export function toHex(c: Rgba): string {
	const h = (v: number): string =>
		Math.round(Math.min(1, Math.max(0, v)) * 255)
			.toString(16)
			.padStart(2, "0")
			.toUpperCase();
	return `#${h(c.r)}${h(c.g)}${h(c.b)}`;
}

export function isNone(c: Rgba | null | undefined): boolean {
	return !c || c.a === 0;
}

export const DARK_TEXT: Rgba = parseHex("#1E1E1E") as Rgba;
export const LIGHT_TEXT: Rgba = parseHex("#FFFFFF") as Rgba;
export const TRANSPARENT: Rgba = { r: 0, g: 0, b: 0, a: 0 };

/** The 148 CSS named colors. */
export const CSS_COLORS: ReadonlyMap<string, string> = new Map([
	["aliceblue", "#f0f8ff"], ["antiquewhite", "#faebd7"], ["aqua", "#00ffff"], ["aquamarine", "#7fffd4"],
	["azure", "#f0ffff"], ["beige", "#f5f5dc"], ["bisque", "#ffe4c4"], ["black", "#000000"],
	["blanchedalmond", "#ffebcd"], ["blue", "#0000ff"], ["blueviolet", "#8a2be2"], ["brown", "#a52a2a"],
	["burlywood", "#deb887"], ["cadetblue", "#5f9ea0"], ["chartreuse", "#7fff00"], ["chocolate", "#d2691e"],
	["coral", "#ff7f50"], ["cornflowerblue", "#6495ed"], ["cornsilk", "#fff8dc"], ["crimson", "#dc143c"],
	["cyan", "#00ffff"], ["darkblue", "#00008b"], ["darkcyan", "#008b8b"], ["darkgoldenrod", "#b8860b"],
	["darkgray", "#a9a9a9"], ["darkgreen", "#006400"], ["darkgrey", "#a9a9a9"], ["darkkhaki", "#bdb76b"],
	["darkmagenta", "#8b008b"], ["darkolivegreen", "#556b2f"], ["darkorange", "#ff8c00"], ["darkorchid", "#9932cc"],
	["darkred", "#8b0000"], ["darksalmon", "#e9967a"], ["darkseagreen", "#8fbc8f"], ["darkslateblue", "#483d8b"],
	["darkslategray", "#2f4f4f"], ["darkslategrey", "#2f4f4f"], ["darkturquoise", "#00ced1"], ["darkviolet", "#9400d3"],
	["deeppink", "#ff1493"], ["deepskyblue", "#00bfff"], ["dimgray", "#696969"], ["dimgrey", "#696969"],
	["dodgerblue", "#1e90ff"], ["firebrick", "#b22222"], ["floralwhite", "#fffaf0"], ["forestgreen", "#228b22"],
	["fuchsia", "#ff00ff"], ["gainsboro", "#dcdcdc"], ["ghostwhite", "#f8f8ff"], ["gold", "#ffd700"],
	["goldenrod", "#daa520"], ["gray", "#808080"], ["green", "#008000"], ["greenyellow", "#adff2f"],
	["grey", "#808080"], ["honeydew", "#f0fff0"], ["hotpink", "#ff69b4"], ["indianred", "#cd5c5c"],
	["indigo", "#4b0082"], ["ivory", "#fffff0"], ["khaki", "#f0e68c"], ["lavender", "#e6e6fa"],
	["lavenderblush", "#fff0f5"], ["lawngreen", "#7cfc00"], ["lemonchiffon", "#fffacd"], ["lightblue", "#add8e6"],
	["lightcoral", "#f08080"], ["lightcyan", "#e0ffff"], ["lightgoldenrodyellow", "#fafad2"], ["lightgray", "#d3d3d3"],
	["lightgreen", "#90ee90"], ["lightgrey", "#d3d3d3"], ["lightpink", "#ffb6c1"], ["lightsalmon", "#ffa07a"],
	["lightseagreen", "#20b2aa"], ["lightskyblue", "#87cefa"], ["lightslategray", "#778899"], ["lightslategrey", "#778899"],
	["lightsteelblue", "#b0c4de"], ["lightyellow", "#ffffe0"], ["lime", "#00ff00"], ["limegreen", "#32cd32"],
	["linen", "#faf0e6"], ["magenta", "#ff00ff"], ["maroon", "#800000"], ["mediumaquamarine", "#66cdaa"],
	["mediumblue", "#0000cd"], ["mediumorchid", "#ba55d3"], ["mediumpurple", "#9370db"], ["mediumseagreen", "#3cb371"],
	["mediumslateblue", "#7b68ee"], ["mediumspringgreen", "#00fa9a"], ["mediumturquoise", "#48d1cc"], ["mediumvioletred", "#c71585"],
	["midnightblue", "#191970"], ["mintcream", "#f5fffa"], ["mistyrose", "#ffe4e1"], ["moccasin", "#ffe4b5"],
	["navajowhite", "#ffdead"], ["navy", "#000080"], ["oldlace", "#fdf5e6"], ["olive", "#808000"],
	["olivedrab", "#6b8e23"], ["orange", "#ffa500"], ["orangered", "#ff4500"], ["orchid", "#da70d6"],
	["palegoldenrod", "#eee8aa"], ["palegreen", "#98fb98"], ["paleturquoise", "#afeeee"], ["palevioletred", "#db7093"],
	["papayawhip", "#ffefd5"], ["peachpuff", "#ffdab9"], ["peru", "#cd853f"], ["pink", "#ffc0cb"],
	["plum", "#dda0dd"], ["powderblue", "#b0e0e6"], ["purple", "#800080"], ["rebeccapurple", "#663399"],
	["red", "#ff0000"], ["rosybrown", "#bc8f8f"], ["royalblue", "#4169e1"], ["saddlebrown", "#8b4513"],
	["salmon", "#fa8072"], ["sandybrown", "#f4a460"], ["seagreen", "#2e8b57"], ["seashell", "#fff5ee"],
	["sienna", "#a0522d"], ["silver", "#c0c0c0"], ["skyblue", "#87ceeb"], ["slateblue", "#6a5acd"],
	["slategray", "#708090"], ["slategrey", "#708090"], ["snow", "#fffafa"], ["springgreen", "#00ff7f"],
	["steelblue", "#4682b4"], ["tan", "#d2b48c"], ["teal", "#008080"], ["thistle", "#d8bfd8"],
	["tomato", "#ff6347"], ["turquoise", "#40e0d0"], ["violet", "#ee82ee"], ["wheat", "#f5deb3"],
	["white", "#ffffff"], ["whitesmoke", "#f5f5f5"], ["yellow", "#ffff00"], ["yellowgreen", "#9acd32"],
]);

// ---------------------------------------------------------------------------
// FigJam palettes (§11.2). Hex values FigJam's UI applies; calibration #6
// verifies them live and replaces any that differ.
// ---------------------------------------------------------------------------

export interface ShapePreset {
	name: string;
	fill: string;
	stroke: string;
}

export const SHAPE_PALETTE: readonly ShapePreset[] = [
	{ name: "black", fill: "#1E1E1E", stroke: "#B3B3B3" },
	{ name: "darkGray", fill: "#757575", stroke: "#5E5E5E" },
	{ name: "gray", fill: "#B3B3B3", stroke: "#8F8F8F" },
	{ name: "lightGray", fill: "#D9D9D9", stroke: "#B3B3B3" },
	{ name: "green", fill: "#66D575", stroke: "#3E9B4B" },
	{ name: "lightGreen", fill: "#CDF4D3", stroke: "#66D575" },
	{ name: "teal", fill: "#5AD8CC", stroke: "#369E94" },
	{ name: "lightTeal", fill: "#C6FAF6", stroke: "#5AD8CC" },
	{ name: "blue", fill: "#3DADFF", stroke: "#007AD2" },
	{ name: "lightBlue", fill: "#C2E5FF", stroke: "#3DADFF" },
	{ name: "violet", fill: "#874FFF", stroke: "#5427B4" },
	{ name: "lightViolet", fill: "#DCCCFF", stroke: "#874FFF" },
	{ name: "pink", fill: "#F849C1", stroke: "#B42487" },
	{ name: "lightPink", fill: "#FFC2EC", stroke: "#F849C1" },
	{ name: "red", fill: "#FF7556", stroke: "#DC3009" },
	{ name: "lightRed", fill: "#FFCDC2", stroke: "#FF7556" },
	{ name: "orange", fill: "#FF9E42", stroke: "#EB7500" },
	{ name: "lightOrange", fill: "#FFE0C2", stroke: "#FF9E42" },
	{ name: "yellow", fill: "#FFC943", stroke: "#E8A302" },
	{ name: "lightYellow", fill: "#FFECBD", stroke: "#FFC943" },
	{ name: "white", fill: "#FFFFFF", stroke: "#B3B3B3" },
];

const CONNECTOR_NAMES = ["black", "darkGray", "gray", "lightGray", "green", "teal", "blue", "violet", "pink", "red", "orange", "yellow", "white"];

export const CONNECTOR_PALETTE: ReadonlyArray<{ name: string; hex: string }> = CONNECTOR_NAMES.map((name) => {
	const p = SHAPE_PALETTE.find((s) => s.name === name) as ShapePreset;
	return { name, hex: p.fill };
});

export const SECTION_TINTS: ReadonlyArray<{ name: string; hex: string }> = [
	{ name: "white", hex: "#FFFFFF" },
	{ name: "gray", hex: "#F9F9F9" },
	{ name: "green", hex: "#EBFFEE" },
	{ name: "teal", hex: "#F1FEFD" },
	{ name: "blue", hex: "#F5FBFF" },
	{ name: "violet", hex: "#F8F5FF" },
	{ name: "pink", hex: "#FFF0FA" },
	{ name: "red", hex: "#FFF5F5" },
	{ name: "orange", hex: "#FFF7F0" },
	{ name: "yellow", hex: "#FFFBF0" },
];

/** The Desktop Bridge's own sticky colors (code.js `__stickyColors`). */
export const STICKY_COLORS: ReadonlyArray<{ name: string; rgba: Rgba }> = [
	{ name: "YELLOW", rgba: rgba(1, 0.85, 0.4) },
	{ name: "BLUE", rgba: rgba(0.53, 0.78, 1) },
	{ name: "GREEN", rgba: rgba(0.55, 0.87, 0.53) },
	{ name: "PINK", rgba: rgba(1, 0.6, 0.78) },
	{ name: "ORANGE", rgba: rgba(1, 0.71, 0.42) },
	{ name: "PURPLE", rgba: rgba(0.78, 0.65, 1) },
	{ name: "RED", rgba: rgba(1, 0.55, 0.55) },
	{ name: "LIGHT_GRAY", rgba: rgba(0.9, 0.9, 0.9) },
	{ name: "GRAY", rgba: rgba(0.7, 0.7, 0.7) },
];

export function normalizeColorName(name: string): string {
	return name.trim().toLowerCase().replace(/[-_\s]/g, "");
}

export function shapePreset(name: string): ShapePreset | undefined {
	const n = normalizeColorName(name);
	return SHAPE_PALETTE.find((p) => normalizeColorName(p.name) === n);
}

/** Shape preset family → section tint / sticky name, so `lightBlue` works on groups and stickies too. */
const FAMILY_OF: ReadonlyMap<string, string> = new Map([
	["black", "gray"], ["darkgray", "gray"], ["gray", "gray"], ["lightgray", "gray"],
	["green", "green"], ["lightgreen", "green"], ["teal", "teal"], ["lightteal", "teal"],
	["blue", "blue"], ["lightblue", "blue"], ["violet", "violet"], ["lightviolet", "violet"],
	["pink", "pink"], ["lightpink", "pink"], ["red", "red"], ["lightred", "red"],
	["orange", "orange"], ["lightorange", "orange"], ["yellow", "yellow"], ["lightyellow", "yellow"],
	["white", "white"],
]);

const STICKY_ALIASES: ReadonlyMap<string, string> = new Map([
	["yellow", "YELLOW"], ["lightyellow", "YELLOW"], ["blue", "BLUE"], ["lightblue", "BLUE"], ["teal", "BLUE"],
	["lightteal", "BLUE"], ["green", "GREEN"], ["lightgreen", "GREEN"], ["pink", "PINK"], ["lightpink", "PINK"],
	["orange", "ORANGE"], ["lightorange", "ORANGE"], ["purple", "PURPLE"], ["violet", "PURPLE"],
	["lightviolet", "PURPLE"], ["red", "RED"], ["lightred", "RED"], ["lightgray", "LIGHT_GRAY"], ["white", "LIGHT_GRAY"],
	["gray", "GRAY"], ["darkgray", "GRAY"], ["black", "GRAY"],
]);

export type ColorRole = "shape" | "text" | "connector" | "section" | "sticky";

/** FigJam names accepted for a role, as error messages list them. */
export function figjamColorNames(role: ColorRole): string[] {
	switch (role) {
		case "shape":
		case "text":
			return SHAPE_PALETTE.map((p) => p.name);
		case "connector":
			return CONNECTOR_PALETTE.map((p) => p.name);
		case "section":
			return [...SECTION_TINTS.map((t) => t.name), ...SHAPE_PALETTE.map((p) => p.name).filter((n) => !SECTION_TINTS.some((t) => t.name === n))];
		case "sticky":
			return ["yellow", "blue", "green", "pink", "orange", "purple", "violet", "red", "lightGray", "gray"];
	}
}

function figjamLookup(n: string, role: ColorRole): Rgba | null {
	switch (role) {
		case "shape":
		case "text": {
			const p = SHAPE_PALETTE.find((s) => normalizeColorName(s.name) === n);
			return p ? parseHex(p.fill) : null;
		}
		case "connector": {
			const p = CONNECTOR_PALETTE.find((s) => normalizeColorName(s.name) === n);
			return p ? parseHex(p.hex) : null;
		}
		case "section": {
			const t = SECTION_TINTS.find((s) => s.name === n) ?? SECTION_TINTS.find((s) => s.name === FAMILY_OF.get(n));
			return t ? parseHex(t.hex) : null;
		}
		case "sticky": {
			const s = STICKY_ALIASES.get(n);
			const c = s ? STICKY_COLORS.find((x) => x.name === s) : undefined;
			return c ? { ...c.rgba } : null;
		}
	}
}

/**
 * One resolution order (§11.1). JSON: the FigJam palette for the role first,
 * then CSS names — JSON callers write FigJam names, so `lightBlue` is FigJam's
 * #C2E5FF, not CSS #ADD8E6. Mermaid CSS: CSS names only, because that is what
 * Mermaid means; palette snapping maps them to FigJam afterwards.
 */
export function resolveColorName(name: string, role: ColorRole, source: "json" | "mermaid"): Rgba | null {
	const n = normalizeColorName(name);
	if (!n) return null;
	if (source === "json") {
		const fj = figjamLookup(n, role);
		if (fj) return fj;
	}
	if (n === "transparent") return { ...TRANSPARENT };
	const css = CSS_COLORS.get(n);
	return css ? parseHex(css) : null;
}

/** A JSON `color` value: hex (with optional alpha) or a name. */
export function resolveJsonColor(value: string, role: ColorRole): Rgba | null {
	const v = value.trim();
	if (v.startsWith("#")) return parseHex(v);
	return resolveColorName(v, role, "json");
}

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

function parseChannel(s: string, max: number): number | null {
	const t = s.trim();
	if (/^[+-]?(\d+\.?\d*|\.\d+)%$/.test(t)) return clamp01(parseFloat(t) / 100);
	if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(t)) return clamp01(parseFloat(t) / max);
	return null;
}

function parseAlpha(s: string | undefined): number | null {
	if (s === undefined) return 1;
	return parseChannel(s, 1);
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
	const hh = (((h % 360) + 360) % 360) / 360;
	if (s === 0) return [l, l, l];
	const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
	const p = 2 * l - q;
	const f = (t: number): number => {
		let x = t;
		if (x < 0) x += 1;
		if (x > 1) x -= 1;
		if (x < 1 / 6) return p + (q - p) * 6 * x;
		if (x < 1 / 2) return q;
		if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
		return p;
	};
	return [f(hh + 1 / 3), f(hh), f(hh - 1 / 3)];
}

const FUNC_RE = /^(rgba?|hsla?)\(\s*([^()]{1,80})\)$/i;

/**
 * Parses hex, rgb()/rgba() (numbers or %), hsl()/hsla(), and names. Names use
 * the given source's resolution order (default: CSS names only).
 */
export function parseColor(
	input: string,
	opts: { source?: "json" | "mermaid"; role?: ColorRole } = {},
): Rgba | null {
	const s = input.trim();
	if (!s) return null;
	if (s.startsWith("#")) return parseHex(s);
	const fm = FUNC_RE.exec(s);
	if (fm) {
		const fn = fm[1].toLowerCase();
		const parts = fm[2].split(/\s*[,/]\s*|\s+/).filter((p) => p.length > 0);
		if (parts.length !== 3 && parts.length !== 4) return null;
		const a = parseAlpha(parts[3]);
		if (a === null) return null;
		if (fn.startsWith("rgb")) {
			const r = parseChannel(parts[0], 255);
			const g = parseChannel(parts[1], 255);
			const b = parseChannel(parts[2], 255);
			if (r === null || g === null || b === null) return null;
			return { r, g, b, a };
		}
		const hm = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg)?$/i.exec(parts[0]);
		const sat = /%$/.test(parts[1]) ? parseChannel(parts[1], 1) : null;
		const lig = /%$/.test(parts[2]) ? parseChannel(parts[2], 1) : null;
		if (!hm || sat === null || lig === null) return null;
		const [r, g, b] = hslToRgb(parseFloat(hm[1]), sat, lig);
		return { r, g, b, a };
	}
	if (!/^[A-Za-z][A-Za-z _-]{0,40}$/.test(s)) return null;
	return resolveColorName(s, opts.role ?? "shape", opts.source ?? "mermaid");
}

// ---------------------------------------------------------------------------
// CIELAB and CIEDE2000
// ---------------------------------------------------------------------------

function srgbToLinear(c: number): number {
	return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function toLab(c: Rgba): [number, number, number] {
	const r = srgbToLinear(c.r);
	const g = srgbToLinear(c.g);
	const b = srgbToLinear(c.b);
	const x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047;
	const y = r * 0.2126729 + g * 0.7151522 + b * 0.072175;
	const z = (r * 0.0193339 + g * 0.119192 + b * 0.9503041) / 1.08883;
	const f = (t: number): number => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116);
	const fx = f(x);
	const fy = f(y);
	const fz = f(z);
	return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function deltaE2000(c1: Rgba, c2: Rgba): number {
	const [L1, a1, b1] = toLab(c1);
	const [L2, a2, b2] = toLab(c2);
	const rad = Math.PI / 180;
	const C1 = Math.hypot(a1, b1);
	const C2 = Math.hypot(a2, b2);
	const Cb = (C1 + C2) / 2;
	const Cb7 = Math.pow(Cb, 7);
	const G = 0.5 * (1 - Math.sqrt(Cb7 / (Cb7 + Math.pow(25, 7))));
	const a1p = (1 + G) * a1;
	const a2p = (1 + G) * a2;
	const C1p = Math.hypot(a1p, b1);
	const C2p = Math.hypot(a2p, b2);
	const hue = (x: number, y: number): number => {
		if (x === 0 && y === 0) return 0;
		const t = Math.atan2(y, x) / rad;
		return t < 0 ? t + 360 : t;
	};
	const h1p = hue(a1p, b1);
	const h2p = hue(a2p, b2);
	const dLp = L2 - L1;
	const dCp = C2p - C1p;
	let dhp = 0;
	if (C1p * C2p !== 0) {
		dhp = h2p - h1p;
		if (dhp > 180) dhp -= 360;
		else if (dhp < -180) dhp += 360;
	}
	const dHp = 2 * Math.sqrt(C1p * C2p) * Math.sin((dhp * rad) / 2);
	const Lbp = (L1 + L2) / 2;
	const Cbp = (C1p + C2p) / 2;
	let hbp = h1p + h2p;
	if (C1p * C2p !== 0) {
		hbp = Math.abs(h1p - h2p) > 180 ? (h1p + h2p + (h1p + h2p < 360 ? 360 : -360)) / 2 : (h1p + h2p) / 2;
	}
	const T =
		1 -
		0.17 * Math.cos((hbp - 30) * rad) +
		0.24 * Math.cos(2 * hbp * rad) +
		0.32 * Math.cos((3 * hbp + 6) * rad) -
		0.2 * Math.cos((4 * hbp - 63) * rad);
	const dTheta = 30 * Math.exp(-Math.pow((hbp - 275) / 25, 2));
	const Cbp7 = Math.pow(Cbp, 7);
	const RC = 2 * Math.sqrt(Cbp7 / (Cbp7 + Math.pow(25, 7)));
	const SL = 1 + (0.015 * Math.pow(Lbp - 50, 2)) / Math.sqrt(20 + Math.pow(Lbp - 50, 2));
	const SC = 1 + 0.045 * Cbp;
	const SH = 1 + 0.015 * Cbp * T;
	const RT = -Math.sin(2 * dTheta * rad) * RC;
	return Math.sqrt(
		Math.pow(dLp / SL, 2) + Math.pow(dCp / SC, 2) + Math.pow(dHp / SH, 2) + RT * (dCp / SC) * (dHp / SH),
	);
}

// ---------------------------------------------------------------------------
// Snapping (§11.3)
// ---------------------------------------------------------------------------

export type PaletteRole = "fill" | "stroke" | "connector" | "section" | "sticky";
export type ColorMode = "palette" | "exact";

interface PaletteEntry {
	name: string;
	hex: string;
	rgba: Rgba;
	strokeHex?: string;
}

function entries(list: ReadonlyArray<{ name: string; hex: string; strokeHex?: string }>): PaletteEntry[] {
	return list.map((e) => ({ ...e, rgba: parseHex(e.hex) as Rgba }));
}

const PALETTES: Record<PaletteRole, PaletteEntry[]> = {
	fill: entries(SHAPE_PALETTE.map((p) => ({ name: p.name, hex: p.fill, strokeHex: p.stroke }))),
	stroke: entries(
		SHAPE_PALETTE.filter((p, i) => SHAPE_PALETTE.findIndex((q) => q.stroke === p.stroke) === i).map((p) => ({
			name: `${p.name} stroke`,
			hex: p.stroke,
		})),
	),
	connector: entries(CONNECTOR_PALETTE),
	section: entries(SECTION_TINTS),
	sticky: STICKY_COLORS.map((s) => ({ name: s.name, hex: toHex(s.rgba), rgba: s.rgba })),
};

export interface SnapResult {
	name: string;
	hex: string;
	/** Coordinated stroke for shape fills. */
	strokeHex?: string;
	distance: number;
}

export function snapColor(c: Rgba, role: PaletteRole): SnapResult {
	let best: PaletteEntry = PALETTES[role][0];
	let bestD = Infinity;
	for (const e of PALETTES[role]) {
		const d = deltaE2000(c, e.rgba);
		if (d < bestD) {
			bestD = d;
			best = e;
		}
	}
	return { name: best.name, hex: best.hex, strokeHex: best.strokeHex, distance: bestD };
}

export interface FinalColor {
	hex: string;
	/** Paint opacity (exact mode with alpha). */
	opacity?: number;
	/** Palette entry name (palette mode). */
	name?: string;
	/** Coordinated stroke a snapped shape fill brings along. */
	strokeHex?: string;
}

/**
 * The color a FigJam paint gets. `null` means no paint (alpha 0). Stickies
 * always snap to the sticky colors; other roles snap only in palette mode.
 */
export function finalizeColor(
	c: Rgba,
	role: PaletteRole,
	mode: ColorMode,
	sink?: WarningSink,
	label?: string,
): FinalColor | null {
	if (c.a === 0) return null;
	if (mode === "exact" && role !== "sticky") {
		const out: FinalColor = { hex: toHex(c) };
		if (c.a < 1) out.opacity = Math.round(c.a * 1000) / 1000;
		return out;
	}
	const snap = snapColor(c, role);
	// Below ~0.5 the input already is the palette color; nothing worth reporting.
	if (snap.distance > 0.5) sink?.add("COLOR_SNAPPED", { example: `${label ?? toHex(c)} → ${snap.name}` });
	const out: FinalColor = { hex: snap.hex, name: snap.name };
	if (snap.strokeHex) out.strokeHex = snap.strokeHex;
	return out;
}

// ---------------------------------------------------------------------------
// Contrast (§11.4)
// ---------------------------------------------------------------------------

export function relativeLuminance(c: Rgba): number {
	return 0.2126 * srgbToLinear(c.r) + 0.7152 * srgbToLinear(c.g) + 0.0722 * srgbToLinear(c.b);
}

export function contrastRatio(a: Rgba, b: Rgba): number {
	const la = relativeLuminance(a);
	const lb = relativeLuminance(b);
	return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/**
 * Default text color: whichever of #1E1E1E and #FFFFFF contrasts more with
 * the fill. Departs from FigJam's white-on-saturated presets on purpose: white
 * on blue #3DADFF is 2.44:1, #1E1E1E on it is 6.84:1. No fill → dark text.
 */
export function pickTextColor(fill: Rgba | null | undefined): Rgba {
	if (!fill || fill.a === 0) return { ...DARK_TEXT };
	return contrastRatio(fill, DARK_TEXT) >= contrastRatio(fill, LIGHT_TEXT) ? { ...DARK_TEXT } : { ...LIGHT_TEXT };
}

export const LOW_CONTRAST_RATIO = 3;

/** Keeps the user's explicit text color but warns when it is under 3:1 against its fill. */
export function checkTextContrast(
	text: Rgba,
	fill: Rgba | null | undefined,
	sink: WarningSink | undefined,
	example?: string,
): number {
	const against = fill && fill.a > 0 ? fill : LIGHT_TEXT;
	const ratio = contrastRatio(text, against);
	if (ratio < LOW_CONTRAST_RATIO) {
		sink?.add("LOW_CONTRAST", { example: `${example ? `${example}: ` : ""}${toHex(text)} on ${toHex(against)} (${ratio.toFixed(2)}:1)` });
	}
	return ratio;
}

// ---------------------------------------------------------------------------
// Mermaid CSS → StyleSpec (§11.6)
// ---------------------------------------------------------------------------

export const DOTTED_DASH: readonly number[] = [8, 6];
export const MAX_STROKE_WIDTH = 12;

export interface CssContext {
	warnings?: WarningSink;
	line?: number;
	example?: string;
}

/** Splits on `,` or `;` outside parentheses; `\,` is a literal comma (Mermaid's escape). */
export function splitCssDeclarations(css: string): string[] {
	const out: string[] = [];
	let cur = "";
	let depth = 0;
	for (let i = 0; i < css.length; i++) {
		const c = css[i];
		if (c === "\\" && css[i + 1] === ",") {
			cur += ",";
			i++;
			continue;
		}
		if (c === "(") depth++;
		else if (c === ")") depth = Math.max(0, depth - 1);
		if ((c === "," || c === ";") && depth === 0) {
			if (cur.trim()) out.push(cur.trim());
			cur = "";
			continue;
		}
		cur += c;
	}
	if (cur.trim()) out.push(cur.trim());
	return out;
}

function cssLength(v: string): number | null {
	const m = /^([+-]?(?:\d+\.?\d*|\.\d+))\s*(px|pt)?$/i.exec(v.trim());
	if (!m) return null;
	const n = parseFloat(m[1]);
	return m[2] && m[2].toLowerCase() === "pt" ? n * (4 / 3) : n;
}

export function parseMermaidCss(css: string, ctx: CssContext = {}): StyleSpec {
	const out: StyleSpec = {};
	const ignore = (what: string): void => {
		ctx.warnings?.add("STYLE_IGNORED", { example: ctx.example ? `${ctx.example}: ${what}` : what, line: ctx.line });
	};
	for (const decl of splitCssDeclarations(css)) {
		const colon = decl.indexOf(":");
		if (colon <= 0) {
			ignore(decl);
			continue;
		}
		const prop = decl.slice(0, colon).trim().toLowerCase();
		const value = decl
			.slice(colon + 1)
			.replace(/!important\s*$/i, "")
			.trim();
		switch (prop) {
			case "fill":
			case "stroke":
			case "color": {
				const lower = value.toLowerCase();
				const c = lower === "none" ? { ...TRANSPARENT } : parseColor(value, { source: "mermaid" });
				if (!c) {
					ignore(`${prop}:${value}`);
					break;
				}
				if (prop === "fill") out.fill = c;
				else if (prop === "stroke") out.stroke = c;
				else out.textColor = c;
				break;
			}
			case "stroke-width": {
				const n = cssLength(value);
				if (n === null) ignore(`${prop}:${value}`);
				else out.strokeWidth = Math.min(MAX_STROKE_WIDTH, Math.max(0, n));
				break;
			}
			case "stroke-dasharray": {
				if (value.toLowerCase() === "none") {
					out.dash = [];
					break;
				}
				const nums = value.split(/[\s,]+/).filter(Boolean).map((p) => cssLength(p));
				if (nums.length === 0 || nums.length > 8 || nums.some((n) => n === null || n < 0)) ignore(`${prop}:${value}`);
				else out.dash = (nums as number[]).map((n) => Math.min(100, n));
				break;
			}
			case "font-weight": {
				const v = value.toLowerCase();
				if (v === "bold" || v === "bolder") out.bold = true;
				else if (v === "normal" || v === "lighter") out.bold = false;
				else if (/^\d{3}$/.test(v)) out.bold = Number(v) >= 600;
				else ignore(`${prop}:${value}`);
				break;
			}
			case "font-style": {
				const v = value.toLowerCase();
				if (v === "italic" || v === "oblique") out.italic = true;
				else if (v === "normal") out.italic = false;
				else ignore(`${prop}:${value}`);
				break;
			}
			case "font-size": {
				const n = cssLength(value);
				if (n === null) ignore(`${prop}:${value}`);
				else out.fontSize = Math.round(Math.min(48, Math.max(10, n)));
				break;
			}
			case "opacity": {
				const t = value.trim();
				const n = /%$/.test(t) ? parseFloat(t) / 100 : parseFloat(t);
				if (!Number.isFinite(n)) ignore(`${prop}:${value}`);
				else out.opacity = clamp01(n);
				break;
			}
			default:
				ignore(prop);
		}
	}
	return out;
}

/** Later specs win property by property (theme → classDef default → classes → style → JSON). */
export function mergeStyles(...specs: Array<StyleSpec | undefined>): StyleSpec {
	const out: StyleSpec = {};
	for (const s of specs) {
		if (!s) continue;
		for (const k of Object.keys(s) as Array<keyof StyleSpec>) {
			const v = s[k];
			if (v === undefined) continue;
			(out as Record<string, unknown>)[k] = Array.isArray(v) ? [...v] : typeof v === "object" ? { ...v } : v;
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// Themes (§11.5)
// ---------------------------------------------------------------------------

export type ThemeName = "figjam" | "mono" | "mermaid";

export type ThemeRole =
	| "process"
	| "decision"
	| "terminal"
	| "datastore"
	| "text"
	| "note"
	| "pseudo"
	| "erHeader"
	| "erBody"
	| "participant"
	| "activation"
	| "ganttTask"
	| "ganttActive"
	| "ganttDone"
	| "ganttCrit"
	| "ganttCritDone"
	| "ganttMilestone";

/**
 * preset: a FigJam shape preset (fill + coordinated stroke) in both modes.
 * fill/stroke: fixed values. With `snap`, palette mode snaps them (Mermaid's
 * own colors), unless `pin` names the preset the spec states they snap to.
 * Without it (mono), they are FigJam-native choices and used as given.
 */
interface ThemeEntry {
	preset?: string;
	fill?: string | null;
	stroke?: string | null;
	pin?: string;
	snap?: boolean;
}

const MONO_STROKE = "#1E1E1E";
const MONO_WHITE: ThemeEntry = { fill: "#FFFFFF", stroke: MONO_STROKE };
const MERMAID_NODE: ThemeEntry = { fill: "#ECECFF", stroke: "#9370DB", pin: "lightViolet", snap: true };

const THEMES: Record<ThemeName, Record<ThemeRole, ThemeEntry>> = {
	figjam: {
		process: { preset: "lightBlue" },
		decision: { preset: "lightYellow" },
		terminal: { preset: "lightGreen" },
		datastore: { preset: "lightTeal" },
		text: { fill: null, stroke: null },
		note: { preset: "lightYellow" },
		pseudo: { preset: "black" },
		erHeader: { preset: "lightViolet" },
		erBody: { preset: "white" },
		participant: { preset: "lightBlue" },
		activation: { fill: "#FFFFFF", stroke: "#B3B3B3" },
		ganttTask: { preset: "lightBlue" },
		ganttActive: { preset: "blue" },
		ganttDone: { preset: "lightGray" },
		ganttCrit: { preset: "red" },
		ganttCritDone: { preset: "lightRed" },
		ganttMilestone: { preset: "violet" },
	},
	mono: {
		process: MONO_WHITE,
		decision: MONO_WHITE,
		terminal: MONO_WHITE,
		datastore: MONO_WHITE,
		text: { fill: null, stroke: null },
		note: { preset: "lightYellow" },
		pseudo: { preset: "black" },
		erHeader: { preset: "lightGray" },
		erBody: { preset: "white" },
		participant: MONO_WHITE,
		activation: MONO_WHITE,
		ganttTask: { fill: "#D9D9D9", stroke: MONO_STROKE },
		ganttActive: { fill: "#B3B3B3", stroke: MONO_STROKE },
		ganttDone: { fill: "#FFFFFF", stroke: MONO_STROKE },
		ganttCrit: { fill: "#757575", stroke: MONO_STROKE },
		ganttCritDone: { fill: "#B3B3B3", stroke: MONO_STROKE },
		ganttMilestone: { fill: "#1E1E1E", stroke: MONO_STROKE },
	},
	mermaid: {
		process: MERMAID_NODE,
		decision: MERMAID_NODE,
		terminal: MERMAID_NODE,
		datastore: MERMAID_NODE,
		text: { fill: null, stroke: null },
		note: { fill: "#FFF5AD", stroke: "#AAAA33", pin: "lightYellow", snap: true },
		pseudo: { preset: "black" },
		erHeader: { fill: "#ECECFF", stroke: "#9370DB", pin: "lightViolet", snap: true },
		erBody: { preset: "white" },
		participant: MERMAID_NODE,
		activation: { fill: "#F4F4F4", stroke: "#666666", snap: true },
		ganttTask: { fill: "#8A90DD", stroke: "#534FBC", snap: true },
		ganttActive: { fill: "#BFC7FF", stroke: "#534FBC", snap: true },
		ganttDone: { fill: "#D3D3D3", stroke: "#808080", snap: true },
		ganttCrit: { fill: "#FF8888", stroke: "#FF0000", snap: true },
		// Mermaid's doneCrit: the done fill with the crit border.
		ganttCritDone: { fill: "#D3D3D3", stroke: "#FF8888", snap: true },
		ganttMilestone: { fill: "#874FFF", stroke: "#5427B4", snap: true },
	},
};

export interface ThemePaint {
	fill: Rgba | null;
	stroke: Rgba | null;
}

function paintFromEntry(e: ThemeEntry, mode: ColorMode): ThemePaint {
	const preset = e.preset ?? (mode === "palette" ? e.pin : undefined);
	if (preset) {
		const p = shapePreset(preset) as ShapePreset;
		return { fill: parseHex(p.fill), stroke: parseHex(p.stroke) };
	}
	const fill = e.fill ? parseHex(e.fill) : null;
	const stroke = e.stroke ? parseHex(e.stroke) : null;
	if (mode === "exact" || !e.snap || !fill) return { fill, stroke };
	const snap = snapColor(fill, "fill");
	return {
		fill: parseHex(snap.hex),
		stroke: stroke ? parseHex(snapColor(stroke, "stroke").hex) : snap.strokeHex ? parseHex(snap.strokeHex) : null,
	};
}

export function themePaint(theme: ThemeName, role: ThemeRole, mode: ColorMode): ThemePaint {
	return paintFromEntry(THEMES[theme][role], mode);
}

const CONNECTOR_DEFAULT: Record<ThemeName, string> = { figjam: "#1E1E1E", mono: "#1E1E1E", mermaid: "#333333" };

export function themeConnectorColor(theme: ThemeName, mode: ColorMode): Rgba {
	const c = parseHex(CONNECTOR_DEFAULT[theme]) as Rgba;
	return mode === "palette" ? (parseHex(snapColor(c, "connector").hex) as Rgba) : c;
}

const FIGJAM_TINT_CYCLE = ["#F5FBFF", "#F8F5FF", "#EBFFEE", "#FFF7F0", "#F1FEFD", "#FFF0FA", "#FFFBF0", "#FFF5F5"];

/**
 * Subgraph section tint. FigJam theme cycles by depth, then sibling index,
 * so nested sections and adjacent siblings never share a tint.
 */
export function themeSectionTint(theme: ThemeName, depth: number, siblingIndex: number, mode: ColorMode): Rgba {
	if (theme === "mono") return parseHex("#F9F9F9") as Rgba;
	if (theme === "mermaid") {
		const c = parseHex("#FFFFDE") as Rgba;
		return mode === "palette" ? (parseHex(snapColor(c, "section").hex) as Rgba) : c;
	}
	const i = (Math.max(0, depth) + Math.max(0, siblingIndex)) % FIGJAM_TINT_CYCLE.length;
	return parseHex(FIGJAM_TINT_CYCLE[i]) as Rgba;
}

export function themeRootFill(_theme: ThemeName): Rgba {
	return { ...LIGHT_TEXT };
}

/** Which theme role a graph node takes its default colors from. */
export function themeRoleForNode(node: Pick<DNode, "shape" | "role">): ThemeRole {
	switch (node.role) {
		case "start":
		case "end":
		case "fork":
		case "join":
		case "junction":
			return "pseudo";
		case "choice":
			return "decision";
		case "note":
			return "note";
		case "text":
			return "text";
		case "entity":
			return "erBody";
		default:
			break;
	}
	const info = shapeInfo(node.shape);
	if (info.render === "text-like") return "text";
	if (info.render === "filled-circle" || info.render === "small-circle" || info.render === "bar") return "pseudo";
	if (info.figjam === "DIAMOND") return "decision";
	if (
		info.shape === "stadium" ||
		info.render === "circle" ||
		info.render === "double-circle" ||
		info.render === "bullseye"
	) {
		return "terminal";
	}
	if (info.figjam === "ENG_DATABASE" || info.figjam === "ENG_QUEUE") return "datastore";
	return "process";
}

// ---------------------------------------------------------------------------
// Resolved style options
// ---------------------------------------------------------------------------

export type Spacing = "compact" | "normal" | "roomy";

export interface StyleInput {
	theme?: ThemeName;
	colorMode?: ColorMode;
	fontSize?: number;
	spacing?: Spacing;
	lineType?: LineType;
	arrowhead?: "open" | "filled";
	maxNodeWidth?: number;
}

export interface ResolvedStyle {
	theme: ThemeName;
	colorMode: ColorMode;
	fontSize: number;
	spacing: Spacing;
	lineType: LineType;
	arrowhead: "open" | "filled";
	maxNodeWidth: number;
}

export const DEFAULT_FONT_SIZE = 16;
export const DEFAULT_MAX_NODE_WIDTH = 260;

export function resolveStyle(input: StyleInput | undefined, kind: DiagramKind): ResolvedStyle {
	const s = input ?? {};
	return {
		theme: s.theme ?? "figjam",
		colorMode: s.colorMode ?? "palette",
		fontSize: s.fontSize ?? DEFAULT_FONT_SIZE,
		spacing: s.spacing ?? "normal",
		lineType: s.lineType ?? (kind === "state" ? "curved" : "elbowed"),
		arrowhead: s.arrowhead ?? "open",
		maxNodeWidth: s.maxNodeWidth ?? DEFAULT_MAX_NODE_WIDTH,
	};
}

/** Stroke weight for a `thick` line given FigJam's default connector weight (probed). */
export function thickWeight(defaultWeight: number): number {
	return Math.max(defaultWeight * 2, 6);
}
