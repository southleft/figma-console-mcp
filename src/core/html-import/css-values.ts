/**
 * Parsers for computed CSS values (spec §3.1 css-values.ts).
 *
 * The collector sends getComputedStyle() strings verbatim, so these parsers target Chrome's
 * computed serialization first (`rgba(0, 0, 0, 0.1) 0px 1px 3px 0px`, `matrix(…)`, resolved px
 * grid tracks) and accept common authored forms where tests or SVG attributes need them. Every
 * parser returns null (or an empty list) instead of throwing: page-derived strings are untrusted
 * and one odd value must never fail an import.
 */

import {
	a98ToSrgb,
	clamp01,
	cssLabToSrgb,
	cssLchToSrgb,
	displayP3ToSrgb,
	hslToSrgb,
	hwbToSrgb,
	linearSrgbToSrgb,
	oklabToSrgb,
	oklchToSrgb,
	rec2020ToSrgb,
	type Vec3,
	xyzD50ToSrgb,
	xyzD65ToSrgb,
} from "./color.js";
import type { RGBA } from "./types.js";

/** Longest value any parser looks at; computed values past this are page-generated noise. */
const VALUE_MAX_CHARS = 20_000;

/** Splits on `sep` outside parentheses and quotes (`a(b, c), d` → [`a(b, c)`, `d`]). */
export function splitTopLevel(value: string, sep = ","): string[] {
	const v =
		value.length > VALUE_MAX_CHARS ? value.slice(0, VALUE_MAX_CHARS) : value;
	const out: string[] = [];
	let depth = 0;
	let quote = "";
	let start = 0;
	for (let i = 0; i < v.length; i++) {
		const ch = v[i] as string;
		if (quote) {
			if (ch === "\\") i++;
			else if (ch === quote) quote = "";
			continue;
		}
		if (ch === '"' || ch === "'") quote = ch;
		else if (ch === "(") depth++;
		else if (ch === ")") depth = Math.max(0, depth - 1);
		else if (depth === 0 && ch === sep) {
			out.push(v.slice(start, i).trim());
			start = i + 1;
		}
	}
	out.push(v.slice(start).trim());
	return out.filter((s) => s !== "");
}

/** Splits on white space outside parentheses and quotes. */
export function splitSpaces(value: string): string[] {
	const v =
		value.length > VALUE_MAX_CHARS ? value.slice(0, VALUE_MAX_CHARS) : value;
	const out: string[] = [];
	let depth = 0;
	let quote = "";
	let cur = "";
	for (let i = 0; i < v.length; i++) {
		const ch = v[i] as string;
		if (quote) {
			cur += ch;
			if (ch === "\\" && i + 1 < v.length) cur += v[++i];
			else if (ch === quote) quote = "";
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			cur += ch;
		} else if (ch === "(") {
			depth++;
			cur += ch;
		} else if (ch === ")") {
			depth = Math.max(0, depth - 1);
			cur += ch;
		} else if (depth === 0 && /\s/.test(ch)) {
			if (cur) out.push(cur);
			cur = "";
		} else cur += ch;
	}
	if (cur) out.push(cur);
	return out;
}

/** `name(args)` → { name, args } with args split at top-level commas or spaces. */
function fnCall(v: string): { name: string; inner: string } | null {
	const m = /^([a-zA-Z][a-zA-Z0-9-]*)\(([\s\S]*)\)$/.exec(v.trim());
	if (!m) return null;
	return { name: (m[1] as string).toLowerCase(), inner: m[2] as string };
}

/** Number with optional unit; "none" (CSS Color 4 missing component) is 0. */
function num(tok: string | undefined): { n: number; unit: string } | null {
	if (tok === undefined) return null;
	const t = tok.trim().toLowerCase();
	if (t === "none") return { n: 0, unit: "" };
	const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-z%]*)$/.exec(t);
	if (!m) return null;
	const n = Number(m[1]);
	return Number.isFinite(n) ? { n, unit: m[2] as string } : null;
}

/** Angle token → degrees (deg, turn, rad, grad, or a bare number as degrees). */
export function parseAngle(tok: string | undefined): number | null {
	const v = num(tok);
	if (!v) return null;
	switch (v.unit) {
		case "":
		case "deg":
			return v.n;
		case "turn":
			return v.n * 360;
		case "rad":
			return (v.n * 180) / Math.PI;
		case "grad":
			return v.n * 0.9;
		default:
			return null;
	}
}

const NAMED_COLORS: Readonly<Record<string, string>> = {
	black: "000000",
	white: "ffffff",
	red: "ff0000",
	green: "008000",
	lime: "00ff00",
	blue: "0000ff",
	yellow: "ffff00",
	cyan: "00ffff",
	aqua: "00ffff",
	magenta: "ff00ff",
	fuchsia: "ff00ff",
	gray: "808080",
	grey: "808080",
	silver: "c0c0c0",
	maroon: "800000",
	olive: "808000",
	teal: "008080",
	navy: "000080",
	purple: "800080",
	orange: "ffa500",
	pink: "ffc0cb",
	brown: "a52a2a",
	gold: "ffd700",
	indigo: "4b0082",
	violet: "ee82ee",
	coral: "ff7f50",
	salmon: "fa8072",
	tomato: "ff6347",
	crimson: "dc143c",
	whitesmoke: "f5f5f5",
	gainsboro: "dcdcdc",
	lightgray: "d3d3d3",
	lightgrey: "d3d3d3",
	darkgray: "a9a9a9",
	darkgrey: "a9a9a9",
	dimgray: "696969",
	dimgrey: "696969",
	rebeccapurple: "663399",
};

function rgbaFrom(rgb: Vec3, alpha: number, css?: string, p3?: Vec3): RGBA {
	const out: RGBA = {
		r: clamp01(rgb[0]),
		g: clamp01(rgb[1]),
		b: clamp01(rgb[2]),
		a: clamp01(alpha),
	};
	if (css) out.css = css;
	if (p3) out.p3 = { r: p3[0], g: p3[1], b: p3[2] };
	return out;
}

function hexColor(hex: string): RGBA | null {
	const h = hex.toLowerCase();
	if (!/^[0-9a-f]+$/.test(h)) return null;
	const full =
		h.length === 3 || h.length === 4
			? h
					.split("")
					.map((c) => c + c)
					.join("")
			: h;
	if (full.length !== 6 && full.length !== 8) return null;
	const ch = (i: number) => Number.parseInt(full.slice(i, i + 2), 16) / 255;
	return rgbaFrom([ch(0), ch(2), ch(4)], full.length === 8 ? ch(6) : 1);
}

/** Splits color-function arguments into channel tokens and an optional alpha token. */
function channels(inner: string): { parts: string[]; alpha?: string } {
	const slash = inner.split("/");
	const legacy = (slash[0] as string).includes(",");
	const main = (slash[0] as string).replace(/,/g, " ");
	const parts = main.trim().split(/\s+/).filter(Boolean);
	let alpha = slash.length > 1 ? (slash[1] as string).trim() : undefined;
	// Legacy comma syntax carries alpha as a fourth argument.
	if (alpha === undefined && legacy && parts.length === 4) alpha = parts.pop();
	return alpha === undefined ? { parts } : { parts, alpha };
}

function alphaOf(tok: string | undefined): number | null {
	if (tok === undefined) return 1;
	const v = num(tok);
	if (!v) return null;
	return v.unit === "%" ? v.n / 100 : v.n;
}

/** A channel that is a plain number, or a percentage of `pctOf`. */
function chan(tok: string | undefined, pctOf: number): number | null {
	const v = num(tok);
	if (!v || (v.unit !== "" && v.unit !== "%")) return null;
	return v.unit === "%" ? (v.n / 100) * pctOf : v.n;
}

/**
 * Parses a CSS color to clamped sRGB. Keeps the original string in `css` for every form that isn't
 * plain sRGB (so the builder can hand it to figma.util.solidPaint), and the unclamped channels in
 * `p3` for color(display-p3 …). `currentcolor`, `inherit` and unknown forms → null.
 */
export function parseColor(value: string | undefined | null): RGBA | null {
	if (!value) return null;
	const v = value.trim();
	if (!v || v.length > 300) return null;
	const lower = v.toLowerCase();
	if (lower === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
	if (lower.startsWith("#")) return hexColor(lower.slice(1));
	const named = NAMED_COLORS[lower];
	if (named) return hexColor(named);
	const call = fnCall(v);
	if (!call) return null;
	const { parts, alpha } = channels(call.inner);
	const a = alphaOf(alpha);
	if (a === null) return null;
	switch (call.name) {
		case "rgb":
		case "rgba": {
			if (parts.length < 3) return null;
			const r = chan(parts[0], 255);
			const g = chan(parts[1], 255);
			const b = chan(parts[2], 255);
			if (r === null || g === null || b === null) return null;
			return rgbaFrom([r / 255, g / 255, b / 255], a);
		}
		case "hsl":
		case "hsla": {
			const h = parseAngle(parts[0]);
			const s = chan(parts[1], 100);
			const l = chan(parts[2], 100);
			if (h === null || s === null || l === null) return null;
			return rgbaFrom(hslToSrgb(h, s / 100, l / 100), a, v);
		}
		case "hwb": {
			const h = parseAngle(parts[0]);
			const w = chan(parts[1], 100);
			const bl = chan(parts[2], 100);
			if (h === null || w === null || bl === null) return null;
			return rgbaFrom(hwbToSrgb(h, w / 100, bl / 100), a, v);
		}
		case "lab": {
			const L = chan(parts[0], 100);
			const A = chan(parts[1], 125);
			const B = chan(parts[2], 125);
			if (L === null || A === null || B === null) return null;
			return rgbaFrom(cssLabToSrgb([L, A, B]), a, v);
		}
		case "lch": {
			const L = chan(parts[0], 100);
			const C = chan(parts[1], 150);
			const H = parseAngle(parts[2]);
			if (L === null || C === null || H === null) return null;
			return rgbaFrom(cssLchToSrgb([L, C, H]), a, v);
		}
		case "oklab": {
			const L = chan(parts[0], 1);
			const A = chan(parts[1], 0.4);
			const B = chan(parts[2], 0.4);
			if (L === null || A === null || B === null) return null;
			return rgbaFrom(oklabToSrgb([L, A, B]), a, v);
		}
		case "oklch": {
			const L = chan(parts[0], 1);
			const C = chan(parts[1], 0.4);
			const H = parseAngle(parts[2]);
			if (L === null || C === null || H === null) return null;
			return rgbaFrom(oklchToSrgb([L, C, H]), a, v);
		}
		case "color": {
			const space = (parts[0] ?? "").toLowerCase();
			const c = [parts[1], parts[2], parts[3]].map((t) => chan(t, 1));
			if (c.some((x) => x === null)) return null;
			const rgb = c as unknown as Vec3;
			switch (space) {
				case "srgb": {
					const out = rgbaFrom(rgb, a);
					// Out-of-gamut sRGB values only survive through the original string.
					if (rgb.some((x) => x < 0 || x > 1)) out.css = v;
					return out;
				}
				case "srgb-linear":
					return rgbaFrom(linearSrgbToSrgb(rgb), a, v);
				case "display-p3":
					return rgbaFrom(displayP3ToSrgb(rgb), a, v, rgb);
				case "a98-rgb":
					return rgbaFrom(a98ToSrgb(rgb), a, v);
				case "rec2020":
					return rgbaFrom(rec2020ToSrgb(rgb), a, v);
				case "xyz":
				case "xyz-d65":
					return rgbaFrom(xyzD65ToSrgb(rgb), a, v);
				case "xyz-d50":
					return rgbaFrom(xyzD50ToSrgb(rgb), a, v);
				default:
					return null;
			}
		}
		default:
			return null;
	}
}

/** True for a parsed color that paints nothing. */
export function isTransparent(c: RGBA | null): boolean {
	return !c || c.a <= 0.001;
}

/**
 * `12px` → 12, `0` → 0, `50%` → half of `ref` (null without one); `normal`, `auto`, `none` and
 * other units → null (computed lengths are px).
 */
export function parseLength(
	value: string | undefined | null,
	ref?: number,
): number | null {
	if (value === undefined || value === null) return null;
	const v = num(value);
	if (!v) return null;
	if (v.unit === "px" || (v.unit === "" && v.n === 0)) return v.n;
	if (v.unit === "%") return ref === undefined ? null : (v.n / 100) * ref;
	return null;
}

/** parseLength with a default (0) for absent or non-length values. */
export function px(value: string | undefined | null, fallback = 0): number {
	const n = parseLength(value);
	return n === null ? fallback : n;
}

export interface ShadowValue {
	inset: boolean;
	x: number;
	y: number;
	blur: number;
	spread: number;
	color: RGBA;
}

/**
 * box-shadow / text-shadow lists, in either order of color and lengths (Chrome computes
 * color-first: `rgba(0, 0, 0, 0.1) 0px 1px 3px 0px inset`). A shadow without a color uses
 * `currentColor`, which the caller passes in (default opaque black).
 */
export function parseBoxShadow(
	value: string | undefined | null,
	currentColor?: RGBA,
): ShadowValue[] {
	if (!value || value === "none") return [];
	const out: ShadowValue[] = [];
	for (const part of splitTopLevel(value).slice(0, 32)) {
		let inset = false;
		let color: RGBA | null = null;
		const lengths: number[] = [];
		let ok = true;
		for (const tok of splitSpaces(part)) {
			if (tok.toLowerCase() === "inset") {
				inset = true;
				continue;
			}
			const len = parseLength(tok);
			if (len !== null) {
				lengths.push(len);
				continue;
			}
			const c = parseColor(tok);
			if (c) {
				color = c;
				continue;
			}
			if (tok.toLowerCase() === "currentcolor") continue;
			ok = false;
		}
		if (!ok || lengths.length < 2) continue;
		out.push({
			inset,
			x: lengths[0] as number,
			y: lengths[1] as number,
			blur: Math.max(0, lengths[2] ?? 0),
			spread: lengths[3] ?? 0,
			color: color ?? currentColor ?? { r: 0, g: 0, b: 0, a: 1 },
		});
	}
	return out;
}

/**
 * One corner radius (`10px`, elliptical `10px 20px` → the smaller, `%` of the box), clamped to
 * min(w, h) / 2 (spec §6.2).
 */
export function parseRadius(
	value: string | undefined | null,
	w: number,
	h: number,
): number {
	if (!value) return 0;
	const parts = splitSpaces(value);
	const rx = parseLength(parts[0], w);
	const ry =
		parts.length > 1 ? parseLength(parts[1], h) : parseLength(parts[0], h);
	if (rx === null || ry === null) return 0;
	const r = Math.max(0, Math.min(rx, ry));
	return Math.min(r, Math.max(0, Math.min(w, h) / 2));
}

/** 2D affine matrix: x' = a·x + c·y + e, y' = b·x + d·y + f (CSS matrix() order). */
export interface Affine {
	a: number;
	b: number;
	c: number;
	d: number;
	e: number;
	f: number;
}

export const IDENTITY: Readonly<Affine> = Object.freeze({
	a: 1,
	b: 0,
	c: 0,
	d: 1,
	e: 0,
	f: 0,
});

export function multiplyAffine(m: Affine, n: Affine): Affine {
	return {
		a: m.a * n.a + m.c * n.b,
		b: m.b * n.a + m.d * n.b,
		c: m.a * n.c + m.c * n.d,
		d: m.b * n.c + m.d * n.d,
		e: m.a * n.e + m.c * n.f + m.e,
		f: m.b * n.e + m.d * n.f + m.f,
	};
}

function nums(inner: string): number[] | null {
	const out: number[] = [];
	for (const t of inner.split(/[\s,]+/).filter(Boolean)) {
		const n = Number(t);
		if (!Number.isFinite(n)) return null;
		out.push(n);
	}
	return out;
}

function transformFn(name: string, inner: string): Affine | null | "3d" {
	const args = splitTopLevel(inner);
	const len = (i: number) => parseLength(args[i]);
	const ang = (i: number) => {
		const a = parseAngle(args[i]);
		return a === null ? null : (a * Math.PI) / 180;
	};
	switch (name) {
		case "matrix": {
			const n = nums(inner);
			if (!n || n.length !== 6) return null;
			return {
				a: n[0] as number,
				b: n[1] as number,
				c: n[2] as number,
				d: n[3] as number,
				e: n[4] as number,
				f: n[5] as number,
			};
		}
		case "matrix3d": {
			const n = nums(inner);
			if (!n || n.length !== 16) return null;
			const affine2d =
				n[2] === 0 &&
				n[3] === 0 &&
				n[6] === 0 &&
				n[7] === 0 &&
				n[8] === 0 &&
				n[9] === 0 &&
				n[10] === 1 &&
				n[11] === 0 &&
				n[14] === 0 &&
				n[15] === 1;
			if (!affine2d) return "3d";
			return {
				a: n[0] as number,
				b: n[1] as number,
				c: n[4] as number,
				d: n[5] as number,
				e: n[12] as number,
				f: n[13] as number,
			};
		}
		case "translate": {
			const x = len(0);
			const y = args.length > 1 ? len(1) : 0;
			if (x === null || y === null) return null;
			return { ...IDENTITY, e: x, f: y };
		}
		case "translatex": {
			const x = len(0);
			return x === null ? null : { ...IDENTITY, e: x };
		}
		case "translatey": {
			const y = len(0);
			return y === null ? null : { ...IDENTITY, f: y };
		}
		case "rotate":
		case "rotatez": {
			const t = ang(0);
			if (t === null) return null;
			return {
				a: Math.cos(t),
				b: Math.sin(t),
				c: -Math.sin(t),
				d: Math.cos(t),
				e: 0,
				f: 0,
			};
		}
		case "scale": {
			const sx = Number(args[0]);
			const sy = args.length > 1 ? Number(args[1]) : sx;
			if (!Number.isFinite(sx) || !Number.isFinite(sy)) return null;
			return { a: sx, b: 0, c: 0, d: sy, e: 0, f: 0 };
		}
		case "scalex": {
			const sx = Number(args[0]);
			return Number.isFinite(sx) ? { ...IDENTITY, a: sx } : null;
		}
		case "scaley": {
			const sy = Number(args[0]);
			return Number.isFinite(sy) ? { ...IDENTITY, d: sy } : null;
		}
		case "skew": {
			const ax = ang(0);
			const ay = args.length > 1 ? ang(1) : 0;
			if (ax === null || ay === null) return null;
			return { a: 1, b: Math.tan(ay), c: Math.tan(ax), d: 1, e: 0, f: 0 };
		}
		case "skewx": {
			const ax = ang(0);
			return ax === null ? null : { ...IDENTITY, c: Math.tan(ax) };
		}
		case "skewy": {
			const ay = ang(0);
			return ay === null ? null : { ...IDENTITY, b: Math.tan(ay) };
		}
		default:
			return name.endsWith("3d") || name === "perspective" ? "3d" : null;
	}
}

/**
 * `matrix(…)`, an affine `matrix3d(…)`, or a 2D function list (`rotate(30deg) scale(2)`) →
 * Affine. `none` → null; 3D or unparsable → null.
 */
export function parseTransformMatrix(
	value: string | undefined | null,
): Affine | null {
	if (!value || value === "none") return null;
	let m: Affine = { ...IDENTITY };
	const fns = splitSpaces(value);
	if (!fns.length || fns.length > 32) return null;
	for (const tok of fns) {
		const call = fnCall(tok);
		if (!call) return null;
		const t = transformFn(call.name, call.inner);
		if (!t || t === "3d") return null;
		m = multiplyAffine(m, t);
	}
	return m;
}

export interface DecomposedTransform {
	translateX: number;
	translateY: number;
	/** Degrees, clockwise in screen space (y down). */
	rotation: number;
	scaleX: number;
	scaleY: number;
	/** Degrees. */
	skew: number;
}

/** Spec §6.6: translate (e, f), rotation atan2(b, a), scaleX √(a²+b²), scaleY det/scaleX, skew. */
export function decomposeMatrix(m: Affine): DecomposedTransform {
	const scaleX = Math.hypot(m.a, m.b);
	const det = m.a * m.d - m.b * m.c;
	const deg = 180 / Math.PI;
	return {
		translateX: m.e,
		translateY: m.f,
		rotation: Math.atan2(m.b, m.a) * deg,
		scaleX,
		scaleY: scaleX === 0 ? 0 : det / scaleX,
		skew: Math.atan2(m.a * m.c + m.b * m.d, det) * deg,
	};
}

export interface FilterValue {
	/** blur() radii (CSS σ, px), in order. */
	blur: number[];
	dropShadows: ShadowValue[];
	/** Function names with no Figma equivalent (brightness, grayscale, url…). */
	unsupported: string[];
}

export function parseFilter(value: string | undefined | null): FilterValue {
	const out: FilterValue = { blur: [], dropShadows: [], unsupported: [] };
	if (!value || value === "none") return out;
	for (const tok of splitSpaces(value).slice(0, 32)) {
		const call = fnCall(tok);
		if (!call) {
			out.unsupported.push(tok.slice(0, 40));
			continue;
		}
		if (call.name === "blur") {
			const r = parseLength(call.inner.trim() || "0px");
			if (r === null) out.unsupported.push("blur");
			else out.blur.push(Math.max(0, r));
		} else if (call.name === "drop-shadow") {
			const s = parseBoxShadow(call.inner);
			if (s.length) out.dropShadows.push(s[0] as ShadowValue);
			else out.unsupported.push("drop-shadow");
		} else out.unsupported.push(call.name);
	}
	return out;
}

/** Decodes CSS escapes (`\31 ` → "1", `\"` → `"`). */
export function decodeCssEscapes(s: string): string {
	return s.replace(
		/\\([0-9a-fA-F]{1,6})\s?|\\([^\n0-9a-fA-F])/g,
		(_m, hex, ch) => {
			if (hex) {
				const cp = Number.parseInt(hex, 16);
				if (!cp || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "�";
				return String.fromCodePoint(cp);
			}
			return ch as string;
		},
	);
}

/** `"Inter Var", Inter, system-ui, sans-serif` → ["Inter Var", "Inter", "system-ui", "sans-serif"]. */
export function parseFontFamilyList(
	value: string | undefined | null,
): string[] {
	if (!value) return [];
	const out: string[] = [];
	for (const raw of splitTopLevel(value).slice(0, 20)) {
		let f = raw.trim();
		if (
			f.length >= 2 &&
			(f[0] === '"' || f[0] === "'") &&
			f[f.length - 1] === f[0]
		)
			f = f.slice(1, -1);
		f = decodeCssEscapes(f).replace(/\s+/g, " ").trim();
		if (f) out.push(f.slice(0, 100));
	}
	return out;
}

/**
 * Resolved grid-template-columns/rows (`200px 200px`, line names `[a]` stripped) → px sizes.
 * `none` → []; subgrid, masonry, repeat() or any non-px track → null (UNSUPPORTED_GRID).
 */
export function parseGridTrackList(
	value: string | undefined | null,
): number[] | null {
	if (!value || value === "none") return [];
	const stripped = value.replace(/\[[^\]]*\]/g, " ").trim();
	if (!stripped) return [];
	const out: number[] = [];
	for (const tok of stripped.split(/\s+/)) {
		const n = parseLength(tok);
		if (n === null || n < 0) return null;
		out.push(n);
		if (out.length > 1000) return null;
	}
	return out;
}

/** font-weight computed value → 1–1000 (keywords approximated). */
export function parseFontWeight(value: string | undefined | null): number {
	if (!value) return 400;
	const v = value.trim().toLowerCase();
	if (v === "normal") return 400;
	if (v === "bold" || v === "bolder") return 700;
	if (v === "lighter") return 300;
	const n = Number(v);
	return Number.isFinite(n) ? Math.max(1, Math.min(1000, n)) : 400;
}

/** One axis of a CSS position: a fraction of the free space plus a px offset. */
export interface PositionComponent {
	frac: number;
	px: number;
}

function positionComponent(tok: string): PositionComponent | null {
	const t = tok.trim().toLowerCase();
	if (t === "left" || t === "top") return { frac: 0, px: 0 };
	if (t === "center") return { frac: 0.5, px: 0 };
	if (t === "right" || t === "bottom") return { frac: 1, px: 0 };
	const v = num(t);
	if (v) {
		if (v.unit === "%") return { frac: v.n / 100, px: 0 };
		if (v.unit === "px" || (v.unit === "" && v.n === 0))
			return { frac: 0, px: v.n };
		return null;
	}
	// calc(P% ± Npx), the form Chrome uses for edge offsets such as `right 10px`.
	const m = /^calc\(\s*([+-]?[\d.]+)%\s*([+-])\s*([\d.]+)px\s*\)$/.exec(t);
	if (m) {
		const sign = m[2] === "-" ? -1 : 1;
		return { frac: Number(m[1]) / 100, px: sign * Number(m[3]) };
	}
	return null;
}

/**
 * A two-axis position (`background-position`, `object-position`, gradient `at …`). Accepts the
 * computed two-value form and the authored edge-offset forms (`right 10px bottom 20px`).
 */
export function parsePosition(
	value: string | undefined | null,
): { x: PositionComponent; y: PositionComponent } | null {
	const center = { frac: 0.5, px: 0 };
	if (!value) return { x: center, y: center };
	const toks = splitSpaces(value.trim());
	if (toks.length === 1) {
		const t = (toks[0] as string).toLowerCase();
		if (t === "top" || t === "bottom") {
			const y = positionComponent(t);
			return y ? { x: center, y } : null;
		}
		const x = positionComponent(t);
		return x ? { x, y: center } : null;
	}
	if (toks.length === 2) {
		let [a, b] = toks as [string, string];
		// `top left` is valid authored syntax; computed values are always x then y.
		if (/^(top|bottom)$/i.test(a) || /^(left|right)$/i.test(b)) [a, b] = [b, a];
		const x = positionComponent(a);
		const y = positionComponent(b);
		return x && y ? { x, y } : null;
	}
	if (toks.length === 4 || toks.length === 3) {
		const res: { x: PositionComponent; y: PositionComponent } = {
			x: center,
			y: center,
		};
		for (let i = 0; i < toks.length; i++) {
			const kw = (toks[i] as string).toLowerCase();
			const next = toks[i + 1];
			const off = next !== undefined ? parseLength(next) : null;
			const offPct =
				next !== undefined && /%$/.test(next)
					? Number.parseFloat(next) / 100
					: null;
			const consume = off !== null || offPct !== null;
			const apply = (edge: number): PositionComponent => {
				if (offPct !== null)
					return { frac: edge === 1 ? 1 - offPct : offPct, px: 0 };
				const o = off ?? 0;
				return { frac: edge, px: edge === 1 ? -o : o };
			};
			if (kw === "left") res.x = apply(0);
			else if (kw === "right") res.x = apply(1);
			else if (kw === "top") res.y = apply(0);
			else if (kw === "bottom") res.y = apply(1);
			else if (kw === "center") continue;
			else return null;
			if (consume) i++;
		}
		return res;
	}
	return null;
}

/** Offset of an object of size `obj` inside an area of size `area` for one position component. */
export function positionOffset(
	c: PositionComponent,
	area: number,
	obj: number,
): number {
	return c.frac * (area - obj) + c.px;
}
