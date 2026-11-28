/**
 * CSS gradients → Figma gradient paints (spec §6.4).
 *
 * Figma describes a gradient by `gradientTransform`, which maps the node's unit square to
 * gradient space (identity = left → right). We build M, the map from gradient space to the
 * node's unit square, from the CSS geometry in px, and invert it. Linear gradients follow the CSS
 * gradient-line rules (angle, magic corners, line length); radial ones the size keywords; conic
 * ones become angular gradients rotated to start at 12 o'clock.
 */

import { clamp01 } from "./color.js";
import {
	parseAngle,
	parseColor,
	parseLength,
	parsePosition,
	positionOffset,
	splitSpaces,
	splitTopLevel,
} from "./css-values.js";
import { warnSpec } from "./spec-warnings.js";
import type { GradientStop, Matrix2x3, PaintSpec, RGBA } from "./types.js";
import type { WarningCollector } from "./warnings.js";

/** Figma has no stop cap we know of, but repeating gradients must stay bounded (spec §6.4). */
export const MAX_GRADIENT_STOPS = 64;

export function invertMatrix(m: Matrix2x3): Matrix2x3 | null {
	const [[a, c, e], [b, d, f]] = m;
	const det = a * d - b * c;
	if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
	return [
		[d / det, -c / det, (c * f - d * e) / det],
		[-b / det, a / det, (b * e - a * f) / det],
	];
}

export function multiplyMatrix(m: Matrix2x3, n: Matrix2x3): Matrix2x3 {
	const [[a, c, e], [b, d, f]] = m;
	const [[a2, c2, e2], [b2, d2, f2]] = n;
	return [
		[a * a2 + c * b2, a * c2 + c * d2, a * e2 + c * f2 + e],
		[b * a2 + d * b2, b * c2 + d * d2, b * e2 + d * f2 + f],
	];
}

function round(m: Matrix2x3): Matrix2x3 {
	const r = (v: number) => {
		const x = Math.round(v * 1e9) / 1e9;
		return Object.is(x, -0) ? 0 : x;
	};
	return [
		[r(m[0][0]), r(m[0][1]), r(m[0][2])],
		[r(m[1][0]), r(m[1][1]), r(m[1][2])],
	];
}

const SAFE_IDENTITY: Matrix2x3 = [
	[1, 0, 0],
	[0, 1, 0],
];

function safeInvert(m: Matrix2x3): Matrix2x3 {
	const inv = invertMatrix(m);
	return round(inv ?? SAFE_IDENTITY);
}

/** Gradient line length for a CSS angle (0 = up, clockwise) on a w×h box. */
export function linearLineLength(
	angleDeg: number,
	w: number,
	h: number,
): number {
	const t = (angleDeg * Math.PI) / 180;
	return Math.abs(w * Math.sin(t)) + Math.abs(h * Math.cos(t));
}

/** Spec §6.4 linear construction: M from the gradient line, then gradientTransform = invert(M). */
export function linearTransform(
	angleDeg: number,
	w: number,
	h: number,
): Matrix2x3 {
	const W = Math.max(w, 1e-6);
	const H = Math.max(h, 1e-6);
	const t = (angleDeg * Math.PI) / 180;
	const L = linearLineLength(angleDeg, W, H);
	const dirX = Math.sin(t);
	const dirY = -Math.cos(t);
	const sx = W / 2 - (dirX * L) / 2;
	const sy = H / 2 - (dirY * L) / 2;
	const ex = W / 2 + (dirX * L) / 2;
	const ey = H / 2 + (dirY * L) / 2;
	const dx = ex - sx;
	const dy = ey - sy;
	const s = { x: sx / W, y: sy / H };
	const e = { x: ex / W, y: ey / H };
	// Perpendicular of the same px length as the line, expressed in unit space.
	const pu = { x: -dy / W, y: dx / H };
	const M: Matrix2x3 = [
		[e.x - s.x, pu.x, s.x - pu.x / 2],
		[e.y - s.y, pu.y, s.y - pu.y / 2],
	];
	return safeInvert(M);
}

/** Spec §6.4 radial: M = [[2rx/w, 0, (cx−rx)/w], [0, 2ry/h, (cy−ry)/h]]. */
export function radialTransform(
	cx: number,
	cy: number,
	rx: number,
	ry: number,
	w: number,
	h: number,
): Matrix2x3 {
	const W = Math.max(w, 1e-6);
	const H = Math.max(h, 1e-6);
	const RX = Math.max(rx, 1e-6);
	const RY = Math.max(ry, 1e-6);
	const M: Matrix2x3 = [
		[(2 * RX) / W, 0, (cx - RX) / W],
		[0, (2 * RY) / H, (cy - RY) / H],
	];
	return safeInvert(M);
}

/**
 * Conic → angular: Figma's angular gradient starts at 3 o'clock, CSS conic at 12 o'clock, so the
 * rotation is `from − 90°` (VERIFY live). The map is built in px with a uniform radius so angles
 * stay true on non-square boxes, then expressed in unit space.
 */
export function angularTransform(
	cx: number,
	cy: number,
	fromDeg: number,
	w: number,
	h: number,
): Matrix2x3 {
	const W = Math.max(w, 1e-6);
	const H = Math.max(h, 1e-6);
	const r = Math.max(1, Math.hypot(Math.max(cx, W - cx), Math.max(cy, H - cy)));
	const phi = ((fromDeg - 90) * Math.PI) / 180;
	const cos = Math.cos(phi);
	const sin = Math.sin(phi);
	// px(g) = c + R(phi)·(2r)·(g − 0.5)
	const a = cos * 2 * r;
	const b = sin * 2 * r;
	const c = -sin * 2 * r;
	const d = cos * 2 * r;
	const e = cx - (a + c) / 2;
	const f = cy - (b + d) / 2;
	const M: Matrix2x3 = [
		[a / W, c / W, e / W],
		[b / H, d / H, f / H],
	];
	return safeInvert(M);
}

interface RawStop {
	color: RGBA;
	/** Fraction of the gradient line, null when unspecified. */
	pos: number | null;
}

function lerp(a: number, b: number, t: number): number {
	return a + (b - a) * t;
}

function mix(c1: RGBA, c2: RGBA, t: number): RGBA {
	return {
		r: lerp(c1.r, c2.r, t),
		g: lerp(c1.g, c2.g, t),
		b: lerp(c1.b, c2.b, t),
		a: lerp(c1.a, c2.a, t),
	};
}

/** CSS Images 4 §3.5.3: first 0, last 1, clamp to the previous, spread the missing evenly. */
export function resolveStopPositions(stops: RawStop[]): GradientStop[] {
	if (!stops.length) return [];
	const pos = stops.map((s) => s.pos);
	if (pos[0] === null) pos[0] = 0;
	if (pos[pos.length - 1] === null) pos[pos.length - 1] = 1;
	let max = Number.NEGATIVE_INFINITY;
	for (let i = 0; i < pos.length; i++) {
		const p = pos[i];
		if (p === null || p === undefined) continue;
		if (p < max) pos[i] = max;
		else max = p;
	}
	let i = 0;
	while (i < pos.length) {
		if (pos[i] !== null) {
			i++;
			continue;
		}
		const start = i - 1;
		let end = i;
		while (pos[end] === null) end++;
		const p0 = pos[start] as number;
		const p1 = pos[end] as number;
		const n = end - start;
		for (let k = start + 1; k < end; k++)
			pos[k] = p0 + ((p1 - p0) * (k - start)) / n;
		i = end;
	}
	return stops.map((s, k) => ({ position: pos[k] as number, color: s.color }));
}

function colorAt(stops: GradientStop[], t: number): RGBA {
	const first = stops[0] as GradientStop;
	if (t <= first.position) return { ...first.color };
	for (let i = 1; i < stops.length; i++) {
		const a = stops[i - 1] as GradientStop;
		const b = stops[i] as GradientStop;
		if (t <= b.position) {
			const span = b.position - a.position;
			return span <= 1e-9
				? { ...b.color }
				: mix(a.color, b.color, (t - a.position) / span);
		}
	}
	return { ...(stops[stops.length - 1] as GradientStop).color };
}

/** Repeats the stop pattern across [0, 1], at most MAX_GRADIENT_STOPS stops. */
export function expandRepeating(stops: GradientStop[]): GradientStop[] {
	if (stops.length < 2) return stops;
	const first = (stops[0] as GradientStop).position;
	const last = (stops[stops.length - 1] as GradientStop).position;
	const period = last - first;
	if (period <= 1e-6) return stops;
	const out: GradientStop[] = [];
	const kStart = Math.floor((0 - first) / period);
	for (let k = kStart; out.length < MAX_GRADIENT_STOPS; k++) {
		const shift = k * period;
		if (first + shift > 1) break;
		for (const s of stops) {
			if (out.length >= MAX_GRADIENT_STOPS) break;
			out.push({ position: s.position + shift, color: s.color });
		}
	}
	return out;
}

/** Clips stops to [0, 1], interpolating the colors at the edges. */
export function clipStops(stops: GradientStop[]): GradientStop[] {
	if (!stops.length) return stops;
	const inside = stops.filter((s) => s.position >= 0 && s.position <= 1);
	const needStart = !inside.length || (inside[0] as GradientStop).position > 0;
	const needEnd =
		!inside.length || (inside[inside.length - 1] as GradientStop).position < 1;
	const out: GradientStop[] = [];
	if (needStart) out.push({ position: 0, color: colorAt(stops, 0) });
	out.push(...inside.map((s) => ({ position: s.position, color: s.color })));
	if (needEnd) out.push({ position: 1, color: colorAt(stops, 1) });
	return out.slice(0, MAX_GRADIENT_STOPS).map((s) => ({
		position: Math.round(clamp01(s.position) * 1e6) / 1e6,
		color: s.color,
	}));
}

type PosUnit = (tok: string) => number | null;

/** Parses the color-stop list (parts after the configuration). */
function parseStops(
	parts: string[],
	toFrac: PosUnit,
	warn: () => void,
): RawStop[] | null {
	const out: RawStop[] = [];
	for (const part of parts) {
		const toks = splitSpaces(part);
		if (!toks.length) continue;
		const color = parseColor(toks[0]);
		if (!color) {
			// A lone position between two stops is a midpoint hint.
			if (
				toks.length === 1 &&
				toFrac(toks[0] as string) !== null &&
				out.length
			) {
				warn();
				continue;
			}
			return null;
		}
		const positions = toks.slice(1, 3).map((t) => toFrac(t));
		if (positions.some((p) => p === null)) return null;
		if (!positions.length) out.push({ color, pos: null });
		for (const p of positions) out.push({ color, pos: p as number });
	}
	return out.length >= 1 ? out : null;
}

function stripInterpolation(toks: string[]): string[] {
	const i = toks.findIndex((t) => t.toLowerCase() === "in");
	return i < 0 ? toks : toks.slice(0, i);
}

function finishStops(raw: RawStop[], repeating: boolean): GradientStop[] {
	let stops = resolveStopPositions(
		raw.length === 1
			? [raw[0] as RawStop, { ...(raw[0] as RawStop), pos: null }]
			: raw,
	);
	if (repeating) stops = expandRepeating(stops);
	return clipStops(stops);
}

const SIDE_ANGLES: Record<string, number> = {
	top: 0,
	right: 90,
	bottom: 180,
	left: 270,
};

/** `to right`, `to top left`… → CSS angle (magic corners use the box diagonal, spec §6.4). */
export function sideOrCornerAngle(
	words: string[],
	w: number,
	h: number,
): number | null {
	const ws = words.map((x) => x.toLowerCase());
	if (ws.length === 1) return SIDE_ANGLES[ws[0] as string] ?? null;
	if (ws.length !== 2) return null;
	const vert = ws.find((x) => x === "top" || x === "bottom");
	const horiz = ws.find((x) => x === "left" || x === "right");
	if (!vert || !horiz) return null;
	const corner =
		(Math.atan2(Math.max(h, 1e-6), Math.max(w, 1e-6)) * 180) / Math.PI;
	if (vert === "top" && horiz === "right") return corner;
	if (vert === "bottom" && horiz === "right") return 180 - corner;
	if (vert === "bottom" && horiz === "left") return 180 + corner;
	return 360 - corner;
}

function parseLinear(
	args: string[],
	w: number,
	h: number,
	repeating: boolean,
	warn: () => void,
): PaintSpec | null {
	let angle = 180;
	let rest = args;
	const head = stripInterpolation(splitSpaces(args[0] ?? ""));
	const firstIsColor = head.length > 0 && parseColor(head[0]) !== null;
	if (!firstIsColor) {
		rest = args.slice(1);
		if (head.length) {
			if ((head[0] as string).toLowerCase() === "to") {
				const a = sideOrCornerAngle(head.slice(1), w, h);
				if (a === null) return null;
				angle = a;
			} else {
				const a = parseAngle(head[0]);
				if (a === null) return null;
				angle = a;
			}
		}
	}
	const L = Math.max(linearLineLength(angle, w, h), 1e-6);
	const toFrac: PosUnit = (tok) => {
		if (/%$/.test(tok)) {
			const n = Number.parseFloat(tok);
			return Number.isFinite(n) ? n / 100 : null;
		}
		const p = parseLength(tok);
		return p === null ? null : p / L;
	};
	const raw = parseStops(rest, toFrac, warn);
	if (!raw) return null;
	return {
		type: "GRADIENT_LINEAR",
		stops: finishStops(raw, repeating),
		transform: linearTransform(angle, w, h),
	};
}

function centerOf(
	posToks: string[],
	w: number,
	h: number,
): { cx: number; cy: number } | null {
	if (!posToks.length) return { cx: w / 2, cy: h / 2 };
	const p = parsePosition(posToks.join(" "));
	if (!p) return null;
	return { cx: positionOffset(p.x, w, 0), cy: positionOffset(p.y, h, 0) };
}

function parseRadial(
	args: string[],
	w: number,
	h: number,
	repeating: boolean,
	warn: () => void,
): PaintSpec | null {
	let rest = args;
	let shape: "circle" | "ellipse" = "ellipse";
	let size = "farthest-corner";
	const explicit: number[] = [];
	let posToks: string[] = [];
	const head = stripInterpolation(splitSpaces(args[0] ?? ""));
	const firstIsColor = head.length > 0 && parseColor(head[0]) !== null;
	if (!firstIsColor && head.length) {
		rest = args.slice(1);
		const at = head.findIndex((t) => t.toLowerCase() === "at");
		const conf = at < 0 ? head : head.slice(0, at);
		if (at >= 0) posToks = head.slice(at + 1);
		let sawCircle = false;
		for (const tok of conf) {
			const t = tok.toLowerCase();
			if (t === "circle") {
				shape = "circle";
				sawCircle = true;
			} else if (t === "ellipse") shape = "ellipse";
			else if (/^(closest|farthest)-(side|corner)$/.test(t)) size = t;
			else {
				const ref = explicit.length === 0 ? w : h;
				const n = parseLength(tok, ref);
				if (n === null) return null;
				explicit.push(n);
			}
		}
		if (!sawCircle && explicit.length === 1) shape = "circle";
	}
	const c = centerOf(posToks, w, h);
	if (!c) return null;
	const { cx, cy } = c;
	const sideX = [Math.abs(cx), Math.abs(w - cx)];
	const sideY = [Math.abs(cy), Math.abs(h - cy)];
	let rx: number;
	let ry: number;
	if (explicit.length) {
		rx = explicit[0] as number;
		ry = shape === "circle" ? rx : (explicit[1] ?? rx);
	} else if (shape === "circle") {
		const corners = [
			Math.hypot(cx, cy),
			Math.hypot(w - cx, cy),
			Math.hypot(cx, h - cy),
			Math.hypot(w - cx, h - cy),
		];
		const sides = [...sideX, ...sideY];
		const r =
			size === "closest-side"
				? Math.min(...sides)
				: size === "farthest-side"
					? Math.max(...sides)
					: size === "closest-corner"
						? Math.min(...corners)
						: Math.max(...corners);
		rx = r;
		ry = r;
	} else {
		const near = size.startsWith("closest");
		rx = near ? Math.min(...sideX) : Math.max(...sideX);
		ry = near ? Math.min(...sideY) : Math.max(...sideY);
		// Corner sizes keep the side ratio, scaled so the ellipse passes through the corner.
		if (size.endsWith("corner")) {
			rx *= Math.SQRT2;
			ry *= Math.SQRT2;
		}
	}
	const ray = Math.max(rx, 1e-6);
	const toFrac: PosUnit = (tok) => {
		if (/%$/.test(tok)) {
			const n = Number.parseFloat(tok);
			return Number.isFinite(n) ? n / 100 : null;
		}
		const p = parseLength(tok);
		return p === null ? null : p / ray;
	};
	const raw = parseStops(rest, toFrac, warn);
	if (!raw) return null;
	return {
		type: "GRADIENT_RADIAL",
		stops: finishStops(raw, repeating),
		transform: radialTransform(cx, cy, rx, ry, w, h),
	};
}

function parseConic(
	args: string[],
	w: number,
	h: number,
	repeating: boolean,
	warn: () => void,
): PaintSpec | null {
	let rest = args;
	let from = 0;
	let posToks: string[] = [];
	const head = stripInterpolation(splitSpaces(args[0] ?? ""));
	const firstIsColor = head.length > 0 && parseColor(head[0]) !== null;
	if (!firstIsColor && head.length) {
		rest = args.slice(1);
		for (let i = 0; i < head.length; i++) {
			const t = (head[i] as string).toLowerCase();
			if (t === "from") {
				const a = parseAngle(head[i + 1]);
				if (a === null) return null;
				from = a;
				i++;
			} else if (t === "at") {
				posToks = head.slice(i + 1);
				break;
			} else return null;
		}
	}
	const c = centerOf(posToks, w, h);
	if (!c) return null;
	const toFrac: PosUnit = (tok) => {
		if (/%$/.test(tok)) {
			const n = Number.parseFloat(tok);
			return Number.isFinite(n) ? n / 100 : null;
		}
		const a = /[a-z]$/i.test(tok) ? parseAngle(tok) : tok === "0" ? 0 : null;
		return a === null ? null : a / 360;
	};
	const raw = parseStops(rest, toFrac, warn);
	if (!raw) return null;
	return {
		type: "GRADIENT_ANGULAR",
		stops: finishStops(raw, repeating),
		transform: angularTransform(c.cx, c.cy, from, w, h),
	};
}

/**
 * One background-image layer (`linear-gradient(…)` etc.) on a w×h box → a gradient paint, or null
 * when it isn't a gradient or can't be parsed (GRADIENT_UNSUPPORTED is the caller's to report).
 */
export function parseGradient(
	value: string,
	w: number,
	h: number,
	warnings?: WarningCollector,
): PaintSpec | null {
	const m =
		/^\s*(repeating-)?(linear|radial|conic)-gradient\(([\s\S]*)\)\s*$/i.exec(
			value,
		);
	if (!m) return null;
	const repeating = !!m[1];
	const kind = (m[2] as string).toLowerCase();
	const args = splitTopLevel(m[3] as string);
	if (!args.length) return null;
	let hinted = false;
	const warn = () => {
		if (!hinted) warnSpec(warnings, "GRADIENT_HINT_DROPPED");
		hinted = true;
	};
	if (kind === "linear") return parseLinear(args, w, h, repeating, warn);
	if (kind === "radial") return parseRadial(args, w, h, repeating, warn);
	return parseConic(args, w, h, repeating, warn);
}

/** Applies a 2×3 matrix to a point (tests and the image-fit math). */
export function applyMatrix(
	m: Matrix2x3,
	x: number,
	y: number,
): [number, number] {
	return [
		m[0][0] * x + m[0][1] * y + m[0][2],
		m[1][0] * x + m[1][1] * y + m[1][2],
	];
}
