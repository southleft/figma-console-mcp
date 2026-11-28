/**
 * FigJam route model (spec §13.2 part 1).
 *
 * FigJam routes every connector itself from its two endpoints; ConnectorNode
 * has no waypoints, so dagre's edge routes can't be imposed. Instead this
 * module predicts the route FigJam will draw for a given magnet pair, so
 * magnets.ts can pick pairs whose routes and labels stay clear of shapes.
 *
 * Every tunable number lives in ROUTE_PARAMS: calibration #5 (§21.6) compares
 * real exported connector paths with these predictions and edits only that
 * object.
 */

import type { LineType, Side } from "../model.js";
import {
	centerOf,
	inflate,
	polylineLength,
	segmentBounds,
	segmentHitsRect,
	segmentsCross,
	segmentsOverlap,
	simplifyPolyline,
	type Magnet,
	type Point,
	type Rect,
} from "./types.js";

export const ROUTE_PARAMS = {
	/** Perpendicular stub FigJam draws out of a side magnet before turning. */
	stub: 20,
	/** Where FigJam centers a connector label: the arc-length midpoint, or the middle segment's midpoint. */
	labelAt: "arc-midpoint" as "arc-midpoint" | "middle-segment",
	/** Clearance added around a label box. */
	labelInflate: 4,
	/** Clearance added around shapes when testing crossings. */
	nodeInflate: 6,
	/** Uniform-grid cell size for the spatial index. */
	gridCell: 200,
	/**
	 * How an exported connector SVG maps to the page. "box": solved per export
	 * from absoluteBoundingBox (svg-path.ts axisOffset), because FigJam connectors
	 * have no absoluteRenderBounds and the SVG overhangs the box by the caps
	 * (live probe 2026-11-27: SVG 268×41 for a 263.5×41 box).
	 */
	svgOrigin: "box" as "render" | "box",
	/** Score weights (lower total is better). */
	weights: {
		nodeHit: 1000,
		sectionHit: 300,
		labelHit: 400,
		crossing: 60,
		bend: 8,
		lengthDivisor: 50,
		preference: 2,
	},
};

export type RouteParams = typeof ROUTE_PARAMS;

export interface RouteEnd {
	rect: Rect;
	magnet: Magnet;
}

// ---------------------------------------------------------------------------
// Magnet points
// ---------------------------------------------------------------------------

export function sideNormal(side: Side): Point {
	switch (side) {
		case "TOP":
			return { x: 0, y: -1 };
		case "BOTTOM":
			return { x: 0, y: 1 };
		case "LEFT":
			return { x: -1, y: 0 };
		case "RIGHT":
			return { x: 1, y: 0 };
	}
}

export function magnetPoint(r: Rect, side: Side): Point {
	switch (side) {
		case "TOP":
			return { x: r.x + r.w / 2, y: r.y };
		case "BOTTOM":
			return { x: r.x + r.w / 2, y: r.y + r.h };
		case "LEFT":
			return { x: r.x, y: r.y + r.h / 2 };
		case "RIGHT":
			return { x: r.x + r.w, y: r.y + r.h / 2 };
	}
}

/** Where the ray from the rect's center toward `toward` leaves the rect. */
export function clipToBorder(r: Rect, toward: Point): Point {
	const c = centerOf(r);
	const dx = toward.x - c.x;
	const dy = toward.y - c.y;
	if (Math.abs(dx) < 1e-9 && Math.abs(dy) < 1e-9) return c;
	const tx = Math.abs(dx) < 1e-9 ? Infinity : r.w / 2 / Math.abs(dx);
	const ty = Math.abs(dy) < 1e-9 ? Infinity : r.h / 2 / Math.abs(dy);
	const t = Math.min(tx, ty);
	return { x: c.x + dx * t, y: c.y + dy * t };
}

/** The side FigJam's AUTO magnet is most likely to pick: the one facing the other end. */
export function facingSide(from: Rect, to: Rect): Side {
	const a = centerOf(from);
	const b = centerOf(to);
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	// Normalize by size so wide shapes side by side still face horizontally.
	const nx = dx / Math.max(1, (from.w + to.w) / 2);
	const ny = dy / Math.max(1, (from.h + to.h) / 2);
	if (Math.abs(nx) > Math.abs(ny)) return dx >= 0 ? "RIGHT" : "LEFT";
	return dy >= 0 ? "BOTTOM" : "TOP";
}

// ---------------------------------------------------------------------------
// Frames: rotate so the source side becomes BOTTOM, route there, rotate back.
// ---------------------------------------------------------------------------

interface Frame {
	pt(p: Point): Point;
	inv(p: Point): Point;
	side(s: Side): Side;
}

const ROTATE_SIDE_CW: Record<Side, Side> = { TOP: "RIGHT", RIGHT: "BOTTOM", BOTTOM: "LEFT", LEFT: "TOP" };
const ROTATE_SIDE_CCW: Record<Side, Side> = { TOP: "LEFT", LEFT: "BOTTOM", BOTTOM: "RIGHT", RIGHT: "TOP" };
const FLIP_SIDE: Record<Side, Side> = { TOP: "BOTTOM", BOTTOM: "TOP", LEFT: "RIGHT", RIGHT: "LEFT" };

function frameFor(source: Side): Frame {
	switch (source) {
		case "BOTTOM":
			return { pt: (p) => ({ x: p.x, y: p.y }), inv: (p) => ({ x: p.x, y: p.y }), side: (s) => s };
		case "TOP":
			return { pt: (p) => ({ x: -p.x, y: -p.y }), inv: (p) => ({ x: -p.x, y: -p.y }), side: (s) => FLIP_SIDE[s] };
		case "RIGHT":
			// (x, y) → (−y, x) turns +x into +y (screen coordinates, y down).
			return { pt: (p) => ({ x: -p.y, y: p.x }), inv: (p) => ({ x: p.y, y: -p.x }), side: (s) => ROTATE_SIDE_CW[s] };
		case "LEFT":
			return { pt: (p) => ({ x: p.y, y: -p.x }), inv: (p) => ({ x: -p.y, y: p.x }), side: (s) => ROTATE_SIDE_CCW[s] };
	}
}

function frameRect(f: Frame, r: Rect): Rect {
	const a = f.pt({ x: r.x, y: r.y });
	const b = f.pt({ x: r.x + r.w, y: r.y + r.h });
	return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
}

/**
 * Orthogonal route between side magnets, in a frame where the source exits
 * BOTTOM (+y). Shapes follow the spec: Z for facing sides, U for the same side,
 * L or a detour for perpendicular sides, S when the target is behind.
 */
function elbowCanonical(a: Rect, b: Rect, sb: Side, stub: number): Point[] {
	const pa = { x: a.x + a.w / 2, y: a.y + a.h };
	const pa1 = { x: pa.x, y: pa.y + stub };
	switch (sb) {
		case "TOP": {
			const pb = { x: b.x + b.w / 2, y: b.y };
			if (pb.y > pa.y) {
				const mid = (pa.y + pb.y) / 2;
				return [pa, { x: pa.x, y: mid }, { x: pb.x, y: mid }, pb];
			}
			const pb1 = { x: pb.x, y: pb.y - stub };
			const x = crossMidline(a, b, pa.x, pb.x, stub);
			return [pa, pa1, { x, y: pa1.y }, { x, y: pb1.y }, pb1, pb];
		}
		case "BOTTOM": {
			const pb = { x: b.x + b.w / 2, y: b.y + b.h };
			const y = Math.max(pa1.y, pb.y + stub);
			return [pa, { x: pa.x, y }, { x: pb.x, y }, pb];
		}
		case "RIGHT": {
			const pb = { x: b.x + b.w, y: b.y + b.h / 2 };
			const pb1x = pb.x + stub;
			if (pb.y >= pa1.y && pa.x >= pb1x) return [pa, { x: pa.x, y: pb.y }, pb];
			// The vertical leg must clear the source when it rises past the source's bottom.
			const xLine = pb.y < a.y + a.h ? Math.max(pb1x, a.x + a.w + stub) : pb1x;
			return [pa, pa1, { x: xLine, y: pa1.y }, { x: xLine, y: pb.y }, pb];
		}
		case "LEFT": {
			const pb = { x: b.x, y: b.y + b.h / 2 };
			const pb1x = pb.x - stub;
			if (pb.y >= pa1.y && pa.x <= pb1x) return [pa, { x: pa.x, y: pb.y }, pb];
			const xLine = pb.y < a.y + a.h ? Math.min(pb1x, a.x - stub) : pb1x;
			return [pa, pa1, { x: xLine, y: pa1.y }, { x: xLine, y: pb.y }, pb];
		}
	}
}

/** Cross-axis line for an S route: the gap between the rects, or around the outside when they overlap. */
function crossMidline(a: Rect, b: Rect, pax: number, pbx: number, stub: number): number {
	if (a.x + a.w <= b.x) return (a.x + a.w + b.x) / 2;
	if (b.x + b.w <= a.x) return (b.x + b.w + a.x) / 2;
	const xr = Math.max(a.x + a.w, b.x + b.w) + stub;
	const xl = Math.min(a.x, b.x) - stub;
	const costR = Math.abs(xr - pax) + Math.abs(xr - pbx);
	const costL = Math.abs(xl - pax) + Math.abs(xl - pbx);
	return costL < costR ? xl : xr;
}

export function elbowRoute(a: Rect, sa: Side, b: Rect, sb: Side, stub = ROUTE_PARAMS.stub): Point[] {
	const f = frameFor(sa);
	const pts = elbowCanonical(frameRect(f, a), frameRect(f, b), f.side(sb), stub);
	// `+ 0` turns the -0 a 180° rotation produces into 0, so routes compare cleanly.
	return simplifyPolyline(
		pts.map((p) => {
			const q = f.inv(p);
			return { x: q.x + 0, y: q.y + 0 };
		}),
	);
}

export function straightRoute(a: Rect, b: Rect): Point[] {
	const ca = centerOf(a);
	const cb = centerOf(b);
	return [clipToBorder(a, cb), clipToBorder(b, ca)];
}

function resolveSide(m: Magnet, self: Rect, other: Rect): Side | "CENTER" {
	if (m === "CENTER") return "CENTER";
	if (m === "AUTO") return facingSide(self, other);
	return m;
}

/**
 * Predicted polyline for a connector. CURVED uses the elbowed control polyline
 * (crossing tests and the label position only need its shape); STRAIGHT and
 * CENTER magnets go center to center, clipped at both borders.
 */
export function predictRoute(lineType: LineType, a: RouteEnd, b: RouteEnd, P: RouteParams = ROUTE_PARAMS): Point[] {
	if (lineType === "straight" || a.magnet === "CENTER" || b.magnet === "CENTER") return straightRoute(a.rect, b.rect);
	const sa = resolveSide(a.magnet, a.rect, b.rect);
	const sb = resolveSide(b.magnet, b.rect, a.rect);
	if (sa === "CENTER" || sb === "CENTER") return straightRoute(a.rect, b.rect);
	return elbowRoute(a.rect, sa, b.rect, sb, P.stub);
}

/** Self-loop RIGHT → TOP on one rect: out of the right side, up and over into the top. */
export function selfLoopRoute(r: Rect, P: RouteParams = ROUTE_PARAMS): Point[] {
	const pa = magnetPoint(r, "RIGHT");
	const pb = magnetPoint(r, "TOP");
	const x = pa.x + P.stub;
	const y = pb.y - P.stub;
	return [pa, { x, y: pa.y }, { x, y }, { x: pb.x, y }, pb];
}

// ---------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------

export function labelAnchor(pts: readonly Point[], P: RouteParams = ROUTE_PARAMS): Point {
	if (pts.length === 0) return { x: 0, y: 0 };
	if (pts.length === 1) return { ...pts[0] };
	if (P.labelAt === "middle-segment") {
		const segs = pts.length - 1;
		const i = Math.floor((segs - 1) / 2);
		return { x: (pts[i].x + pts[i + 1].x) / 2, y: (pts[i].y + pts[i + 1].y) / 2 };
	}
	const half = polylineLength(pts) / 2;
	let acc = 0;
	for (let i = 0; i + 1 < pts.length; i++) {
		const len = Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
		if (acc + len >= half && len > 0) {
			const t = (half - acc) / len;
			return { x: pts[i].x + (pts[i + 1].x - pts[i].x) * t, y: pts[i].y + (pts[i + 1].y - pts[i].y) * t };
		}
		acc += len;
	}
	return { ...pts[pts.length - 1] };
}

/** The label's box, centered where FigJam draws it, inflated by `P.labelInflate`. */
export function labelBox(pts: readonly Point[], w: number, h: number, P: RouteParams = ROUTE_PARAMS): Rect {
	const c = labelAnchor(pts, P);
	return inflate({ x: c.x - w / 2, y: c.y - h / 2, w, h }, P.labelInflate);
}

// ---------------------------------------------------------------------------
// Uniform-grid spatial index
// ---------------------------------------------------------------------------

/**
 * Buckets items by the grid cells their bounds cover, so scoring a route
 * only tests the items near it. Query results are deduplicated and returned
 * in insertion order, so callers stay deterministic.
 */
export class GridIndex<T> {
	private readonly cells = new Map<number, number[]>();
	private readonly items: Array<{ rect: Rect; value: T }> = [];
	/** Per-item stamp of the last visit, so a visit dedupes without allocating a Set. */
	private readonly seen: number[] = [];
	private stamp = 0;

	constructor(readonly cell: number = ROUTE_PARAMS.gridCell) {}

	get size(): number {
		return this.items.length;
	}

	/** Numeric cell key; coordinates are capped at ±1,000,000 px, far inside the 16-bit cell range. */
	private key(cx: number, cy: number): number {
		return (cx + 32768) * 65536 + (cy + 32768);
	}

	private range(r: Rect): [number, number, number, number] {
		return [Math.floor(r.x / this.cell), Math.floor(r.y / this.cell), Math.floor((r.x + r.w) / this.cell), Math.floor((r.y + r.h) / this.cell)];
	}

	insert(r: Rect, value: T): void {
		const id = this.items.length;
		this.items.push({ rect: r, value });
		this.seen.push(0);
		const [x0, y0, x1, y1] = this.range(r);
		for (let cx = x0; cx <= x1; cx++) {
			for (let cy = y0; cy <= y1; cy++) {
				const k = this.key(cx, cy);
				const list = this.cells.get(k);
				if (list) list.push(id);
				else this.cells.set(k, [id]);
			}
		}
	}

	/** Calls `fn` once per item whose cells meet `r` (no order guarantee; callers only count). */
	visit(r: Rect, fn: (rect: Rect, value: T) => void): void {
		const n = this.collect(r);
		for (let i = 0; i < n; i++) {
			const it = this.items[this.buf[i]];
			fn(it.rect, it.value);
		}
	}

	/** Fills the shared id buffer with every item whose cells meet `r`; returns the count. */
	collect(r: Rect): number {
		const x0 = Math.floor(r.x / this.cell);
		const y0 = Math.floor(r.y / this.cell);
		const x1 = Math.floor((r.x + r.w) / this.cell);
		const y1 = Math.floor((r.y + r.h) / this.cell);
		const stamp = ++this.stamp;
		let n = 0;
		for (let cx = x0; cx <= x1; cx++) {
			for (let cy = y0; cy <= y1; cy++) {
				const list = this.cells.get((cx + 32768) * 65536 + (cy + 32768));
				if (!list) continue;
				for (let k = 0; k < list.length; k++) {
					const id = list[k];
					if (this.seen[id] === stamp) continue;
					this.seen[id] = stamp;
					this.buf[n++] = id;
				}
			}
		}
		return n;
	}

	/** The id buffer `collect` fills (valid until the next collect). */
	readonly buf: number[] = [];

	rectAt(id: number): Rect {
		return this.items[id].rect;
	}

	valueAt(id: number): T {
		return this.items[id].value;
	}

	/** Items whose cells meet `r`, in insertion order. */
	query(r: Rect): Array<{ rect: Rect; value: T }> {
		const ids: number[] = [];
		const [x0, y0, x1, y1] = this.range(r);
		const stamp = ++this.stamp;
		for (let cx = x0; cx <= x1; cx++) {
			for (let cy = y0; cy <= y1; cy++) {
				const list = this.cells.get(this.key(cx, cy));
				if (!list) continue;
				for (const id of list) {
					if (this.seen[id] === stamp) continue;
					this.seen[id] = stamp;
					ids.push(id);
				}
			}
		}
		return ids.sort((a, b) => a - b).map((id) => this.items[id]);
	}
}

function boundsMeet(a: Rect, b: Rect): boolean {
	return a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;
}

/** Values of rects in `index` whose (already inflated) area the polyline passes through. */
export function polylineRectHits<T>(pts: readonly Point[], index: GridIndex<T>, skip?: (v: T) => boolean): T[] {
	const hits: T[] = [];
	for (let i = 0; i + 1 < pts.length; i++) {
		const p = pts[i];
		const q = pts[i + 1];
		const sb = segmentBounds(p, q);
		const n = index.collect(sb);
		for (let k = 0; k < n; k++) {
			const id = index.buf[k];
			const rect = index.rectAt(id);
			if (!boundsMeet(sb, rect)) continue;
			const value = index.valueAt(id);
			if (hits.includes(value) || (skip && skip(value))) continue;
			if (segmentHitsRect(p, q, rect)) hits.push(value);
		}
	}
	return hits;
}

/**
 * Conflicts with indexed segments of other routes: proper crossings, plus
 * collinear overlaps (a back edge drawn straight over its forward edge would
 * otherwise look free).
 */
export function polylineCrossings(pts: readonly Point[], segments: GridIndex<{ a: Point; b: Point; owner: string }>, owner: string, stopAt = Infinity): number {
	let n = 0;
	for (let i = 0; i + 1 < pts.length && n < stopAt; i++) {
		const p = pts[i];
		const q = pts[i + 1];
		const sb = segmentBounds(p, q);
		const count = segments.collect(sb);
		for (let k = 0; k < count; k++) {
			const id = segments.buf[k];
			if (!boundsMeet(sb, segments.rectAt(id))) continue;
			const v = segments.valueAt(id);
			if (v.owner === owner) continue;
			if (segmentsCross(p, q, v.a, v.b) || segmentsOverlap(p, q, v.a, v.b)) n++;
		}
	}
	return n;
}
