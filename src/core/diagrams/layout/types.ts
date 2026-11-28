/**
 * Shared layout types and geometry helpers (spec §13).
 *
 * Every layout works in "diagram space": the origin is the root section's
 * top-left, rects are `{x, y, w, h}` with x/y at the top-left corner. Nothing
 * here keys a plain object by a source id; callers use Maps.
 */

import type { Side } from "../model.js";

export interface Point {
	x: number;
	y: number;
}

export interface Rect {
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface Size {
	w: number;
	h: number;
}

/** Connector endpoint magnet, as FigJam's ConnectorEndpoint names it. */
export type Magnet = "AUTO" | "TOP" | "BOTTOM" | "LEFT" | "RIGHT" | "CENTER";

export const SIDES: readonly Side[] = ["TOP", "BOTTOM", "LEFT", "RIGHT"];

/**
 * Capability probe results the layout depends on (spec §14.2). The measure
 * pass produces these per file; dryRun uses OPTIMISTIC_PROBES because nothing
 * has been asked of FigJam yet.
 */
export interface LayoutProbes {
	connectToSection: { auto: boolean; side: boolean };
	connectToTable: { auto: boolean; side: boolean };
	connectToGroupChild: boolean;
	curvedSideMagnets: boolean;
	selfLoop: boolean;
	/** Single-line row height and line height inside a FigJam table, measured with `medium` at 14 px. */
	tableMetrics: { rowHeight: number; lineHeight: number } | null;
}

export const OPTIMISTIC_PROBES: LayoutProbes = Object.freeze({
	connectToSection: Object.freeze({ auto: true, side: true }),
	connectToTable: Object.freeze({ auto: true, side: true }),
	connectToGroupChild: true,
	curvedSideMagnets: true,
	selfLoop: true,
	tableMetrics: null,
}) as LayoutProbes;

// ---------------------------------------------------------------------------
// Rect helpers
// ---------------------------------------------------------------------------

export function rect(x: number, y: number, w: number, h: number): Rect {
	return { x, y, w, h };
}

export function right(r: Rect): number {
	return r.x + r.w;
}

export function bottom(r: Rect): number {
	return r.y + r.h;
}

export function centerOf(r: Rect): Point {
	return { x: r.x + r.w / 2, y: r.y + r.h / 2 };
}

export function inflate(r: Rect, by: number): Rect {
	return { x: r.x - by, y: r.y - by, w: r.w + 2 * by, h: r.h + 2 * by };
}

export function translate(r: Rect, dx: number, dy: number): Rect {
	return { x: r.x + dx, y: r.y + dy, w: r.w, h: r.h };
}

/** Bounding box of rects, or null for none. */
export function unionRects(rects: Iterable<Rect>): Rect | null {
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const r of rects) {
		if (r.x < minX) minX = r.x;
		if (r.y < minY) minY = r.y;
		if (r.x + r.w > maxX) maxX = r.x + r.w;
		if (r.y + r.h > maxY) maxY = r.y + r.h;
	}
	if (minX === Infinity) return null;
	return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
}

/** Strict interior overlap (touching edges don't count). */
export function rectsOverlap(a: Rect, b: Rect): boolean {
	return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** True when the two rects are closer than `gap` on both axes. */
export function rectsTooClose(a: Rect, b: Rect, gap: number): boolean {
	return gapX(a, b) < gap && gapY(a, b) < gap;
}

/** Horizontal clearance between two rects (negative when they overlap on x). */
export function gapX(a: Rect, b: Rect): number {
	return Math.max(b.x - (a.x + a.w), a.x - (b.x + b.w));
}

/** Vertical clearance between two rects (negative when they overlap on y). */
export function gapY(a: Rect, b: Rect): number {
	return Math.max(b.y - (a.y + a.h), a.y - (b.y + b.h));
}

export function containsRect(outer: Rect, inner: Rect): boolean {
	return inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.w <= outer.x + outer.w && inner.y + inner.h <= outer.y + outer.h;
}

export function roundRect(r: Rect): Rect {
	return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) };
}

// ---------------------------------------------------------------------------
// Segment helpers
// ---------------------------------------------------------------------------

/**
 * Whether segment p→q passes through the interior of `r` (Liang–Barsky).
 * Grazing a border is not a hit, so a route running along a shape's edge
 * doesn't count as crossing it.
 */
export function segmentHitsRect(p: Point, q: Point, r: Rect): boolean {
	const eps = 1e-9;
	const dx = q.x - p.x;
	const dy = q.y - p.y;
	let t0 = 0;
	let t1 = 1;
	// Clip against the four boundaries in turn (unrolled: this runs millions of times).
	const clip = (pk: number, qk: number): boolean => {
		if (pk < eps && pk > -eps) return qk > eps; // parallel: inside strictly, or no interior hit
		const t = qk / pk;
		if (pk < 0) {
			if (t > t1) return false;
			if (t > t0) t0 = t;
		} else {
			if (t < t0) return false;
			if (t < t1) t1 = t;
		}
		return true;
	};
	if (!clip(-dx, p.x - r.x) || !clip(dx, r.x + r.w - p.x) || !clip(-dy, p.y - r.y) || !clip(dy, r.y + r.h - p.y)) return false;
	if (t1 - t0 <= eps) return false;
	// The clipped piece must actually be inside, not on the border.
	const mx = p.x + dx * ((t0 + t1) / 2);
	const my = p.y + dy * ((t0 + t1) / 2);
	return mx > r.x + eps && mx < r.x + r.w - eps && my > r.y + eps && my < r.y + r.h - eps;
}

export function polylineHitsRect(pts: readonly Point[], r: Rect, skipFirst = false, skipLast = false): boolean {
	for (let i = 0; i + 1 < pts.length; i++) {
		if (skipFirst && i === 0) continue;
		if (skipLast && i === pts.length - 2) continue;
		if (segmentHitsRect(pts[i], pts[i + 1], r)) return true;
	}
	return false;
}

// Hot path of route scoring: plain comparisons, no global lookups (Math is a
// slow global inside Jest's sandbox and costs real time at 10^7 calls).
function orient(a: Point, b: Point, c: Point): number {
	const v = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
	return v > 1e-9 ? 1 : v < -1e-9 ? -1 : 0;
}

/** Proper crossing: the segments intersect at a single point interior to both. */
export function segmentsCross(p1: Point, p2: Point, q1: Point, q2: Point): boolean {
	const o1 = orient(p1, p2, q1);
	const o2 = orient(p1, p2, q2);
	const o3 = orient(q1, q2, p1);
	const o4 = orient(q1, q2, p2);
	return o1 !== 0 && o2 !== 0 && o3 !== 0 && o4 !== 0 && o1 !== o2 && o3 !== o4;
}

/**
 * Collinear segments sharing more than `minOverlap` px: two connectors drawn
 * on top of each other, which reads worse than a crossing.
 */
export function segmentsOverlap(p1: Point, p2: Point, q1: Point, q2: Point, minOverlap = 1): boolean {
	if (orient(p1, p2, q1) !== 0 || orient(p1, p2, q2) !== 0) return false;
	const dx = p2.x - p1.x;
	const dy = p2.y - p1.y;
	const len = Math.hypot(dx, dy);
	if (len < 1e-9) return false;
	const t = (p: Point) => ((p.x - p1.x) * dx + (p.y - p1.y) * dy) / len;
	const a0 = 0;
	const a1 = len;
	const b0 = Math.min(t(q1), t(q2));
	const b1 = Math.max(t(q1), t(q2));
	return Math.min(a1, b1) - Math.max(a0, b0) > minOverlap;
}

export function segmentBounds(p: Point, q: Point): Rect {
	const x = p.x < q.x ? p.x : q.x;
	const y = p.y < q.y ? p.y : q.y;
	return { x, y, w: (p.x < q.x ? q.x : p.x) - x, h: (p.y < q.y ? q.y : p.y) - y };
}

export function polylineLength(pts: readonly Point[]): number {
	let len = 0;
	for (let i = 0; i + 1 < pts.length; i++) len += Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
	return len;
}

/** Drops repeated points and middle points of straight runs. */
export function simplifyPolyline(pts: readonly Point[]): Point[] {
	const out: Point[] = [];
	for (const p of pts) {
		const last = out[out.length - 1];
		if (last && Math.abs(last.x - p.x) < 1e-6 && Math.abs(last.y - p.y) < 1e-6) continue;
		out.push({ x: p.x, y: p.y });
	}
	for (let i = 1; i + 1 < out.length; ) {
		if (orient(out[i - 1], out[i], out[i + 1]) === 0) {
			// Collinear: keep the middle point only if the path doubles back through it.
			const a = out[i - 1];
			const b = out[i];
			const c = out[i + 1];
			const dot = (b.x - a.x) * (c.x - b.x) + (b.y - a.y) * (c.y - b.y);
			if (dot >= 0) {
				out.splice(i, 1);
				continue;
			}
		}
		i++;
	}
	return out;
}
