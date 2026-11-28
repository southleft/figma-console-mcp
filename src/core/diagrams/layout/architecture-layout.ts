/**
 * Architecture-beta grid layout (spec §13.5).
 *
 * dagre can't honor mixed horizontal and vertical side constraints, so each
 * scope (a group, or the root) is laid out on a grid, innermost first: every
 * edge between two items of the scope says where the target sits relative to
 * the source (`R→L` = right, `B→T` = below, corner sides = diagonal), a BFS
 * from the first declared item puts each neighbor at its cell plus that
 * vector (stepping on along the vector, then down, when the cell is taken),
 * and `align` pins members to one row or column. A child group's box takes
 * one cell of its parent. Columns are as wide as their widest item and rows
 * as tall as their tallest, so items never overlap.
 *
 * Magnets are always the declared sides; the predicted routes are scored only
 * to report ROUTE_OVERLAPS and to pick connectors for the post-build check.
 */

import { WarningSink } from "../errors.js";
import type { DEdge, GraphModel, Side } from "../model.js";
import { FIXED_SIZES } from "../shape-metrics.js";
import type { ResolvedStyle, Spacing } from "../style.js";
import { GROUP_PADDING, ROOT_PADDING, type EdgeEnd, type EdgeLayout, type GraphLayout, type GraphLayoutOptions, type GraphSizes } from "./graph-layout.js";
import { assignMagnets, reportRouteOverlaps, type EndpointKind, type MagnetEdge, type Obstacle, type SectionObstacle } from "./magnets.js";
import { ROUTE_PARAMS } from "./routes.js";
import { GraphStructure } from "./structure.js";
import { OPTIMISTIC_PROBES, type Magnet, type Point, type Rect, type Size } from "./types.js";

/** Gap between grid cells by spacing. */
export const ARCH_GAP: Readonly<Record<Spacing, number>> = { compact: 56, normal: 80, roomy: 120 };
const EMPTY_GROUP: Size = { w: 120, h: 88 };
/** Steps along a vector before falling back to stepping down. */
const MAX_VECTOR_STEPS = 64;

type Vec = [number, number];
type Cell = [number, number];

const HORIZONTAL: ReadonlySet<Side> = new Set(["LEFT", "RIGHT"]);

/**
 * Where an edge's target sits relative to its source, from the declared
 * sides: x from the horizontal side, y from the vertical side. Same-side
 * pairs (R→R) stack the target below; T→T / B→B put it to the right.
 */
export function sideVector(from: Side, to: Side): Vec {
	const fh = HORIZONTAL.has(from);
	const th = HORIZONTAL.has(to);
	if (fh && th) {
		if (from === to) return [0, 1];
		return [from === "RIGHT" ? 1 : -1, 0];
	}
	if (!fh && !th) {
		if (from === to) return [1, 0];
		return [0, from === "BOTTOM" ? 1 : -1];
	}
	const h = fh ? from : to;
	const v = fh ? to : from;
	const x = fh ? (h === "RIGHT" ? 1 : -1) : h === "LEFT" ? 1 : -1;
	const y = fh ? (v === "TOP" ? 1 : -1) : v === "BOTTOM" ? 1 : -1;
	return [x, y];
}

interface ScopeGrid {
	/** Item rects relative to the scope's content origin. */
	rects: Map<string, Rect>;
	size: Size;
}

const cellKey = (c: Cell) => `${c[0]},${c[1]}`;

function placeScope(
	items: readonly string[],
	sizeOf: (id: string) => Size,
	adjacency: ReadonlyMap<string, Array<{ other: string; vec: Vec }>>,
	aligns: ReadonlyArray<{ axis: "row" | "column"; ids: string[] }>,
	gap: number,
): ScopeGrid {
	const pos = new Map<string, Cell>();
	const taken = new Map<string, string>();
	const alignOf = new Map<string, { axis: "row" | "column"; ids: string[] }>();
	for (const a of aligns) for (const id of a.ids) if (!alignOf.has(id)) alignOf.set(id, a);

	/** Cells a placement of `id` at `c` needs (its whole align set when it has one). */
	const footprint = (id: string, c: Cell): Array<[string, Cell]> => {
		const a = alignOf.get(id);
		if (!a) return [[id, c]];
		const at = a.ids.indexOf(id);
		const out: Array<[string, Cell]> = [];
		a.ids.forEach((m, j) => {
			if (m !== id && pos.has(m)) return;
			const d = j - at;
			out.push([m, a.axis === "row" ? [c[0] + d, c[1]] : [c[0], c[1] + d]]);
		});
		return out;
	};
	const fits = (fp: Array<[string, Cell]>) => fp.every(([, c]) => !taken.has(cellKey(c)));
	const commit = (fp: Array<[string, Cell]>) => {
		for (const [m, c] of fp) {
			pos.set(m, c);
			taken.set(cellKey(c), m);
		}
	};
	const place = (id: string, desired: Cell, dir: Vec): void => {
		let cand: Cell = desired;
		if (dir[0] !== 0 || dir[1] !== 0) {
			for (let k = 0; k < MAX_VECTOR_STEPS; k++) {
				const fp = footprint(id, cand);
				if (fits(fp)) return commit(fp);
				cand = [cand[0] + dir[0], cand[1] + dir[1]];
			}
		}
		cand = desired;
		// Finite: every step down eventually clears the finite set of taken cells.
		for (;;) {
			const fp = footprint(id, cand);
			if (fits(fp)) return commit(fp);
			cand = [cand[0], cand[1] + 1];
		}
	};

	for (const start of items) {
		if (pos.has(start)) continue;
		let maxCol = -Infinity;
		for (const c of pos.values()) maxCol = Math.max(maxCol, c[0]);
		place(start, [maxCol === -Infinity ? 0 : maxCol + 1, 0], [0, 0]);
		const queue: string[] = [start];
		// Align partners placed with `start` join the BFS too.
		for (const m of alignOf.get(start)?.ids ?? []) if (m !== start && pos.has(m)) queue.push(m);
		while (queue.length) {
			const a = queue.shift() as string;
			const pa = pos.get(a) as Cell;
			for (const { other, vec } of adjacency.get(a) ?? []) {
				if (pos.has(other)) continue;
				place(other, [pa[0] + vec[0], pa[1] + vec[1]], vec);
				queue.push(other);
				for (const m of alignOf.get(other)?.ids ?? []) if (m !== other && pos.has(m) && !queue.includes(m)) queue.push(m);
			}
		}
	}

	let minC = Infinity;
	let minR = Infinity;
	let maxC = -Infinity;
	let maxR = -Infinity;
	for (const [c, r] of pos.values()) {
		minC = Math.min(minC, c);
		minR = Math.min(minR, r);
		maxC = Math.max(maxC, c);
		maxR = Math.max(maxR, r);
	}
	const rects = new Map<string, Rect>();
	if (minC === Infinity) return { rects, size: { w: 0, h: 0 } };
	const colW = new Array<number>(maxC - minC + 1).fill(0);
	const rowH = new Array<number>(maxR - minR + 1).fill(0);
	for (const [id, [c, r]] of pos) {
		const s = sizeOf(id);
		colW[c - minC] = Math.max(colW[c - minC], s.w);
		rowH[r - minR] = Math.max(rowH[r - minR], s.h);
	}
	// Empty columns or rows (left by stepping) collapse instead of leaving holes.
	const colX: number[] = [];
	let x = 0;
	for (let i = 0; i < colW.length; i++) {
		colX.push(x);
		if (colW[i] > 0) x += colW[i] + gap;
	}
	const rowY: number[] = [];
	let y = 0;
	for (let i = 0; i < rowH.length; i++) {
		rowY.push(y);
		if (rowH[i] > 0) y += rowH[i] + gap;
	}
	for (const [id, [c, r]] of pos) {
		const s = sizeOf(id);
		const ci = c - minC;
		const ri = r - minR;
		rects.set(id, { x: colX[ci] + (colW[ci] - s.w) / 2, y: rowY[ri] + (rowH[ri] - s.h) / 2, w: s.w, h: s.h });
	}
	return { rects, size: { w: Math.max(0, x - gap), h: Math.max(0, y - gap) } };
}

/** The item of scope `scope` that is `id` or contains it; undefined when `id` is outside the scope. */
function liftTo(st: GraphStructure, scope: string | null, id: string): string | undefined {
	const chain = st.chain(id);
	const container = chain.length ? chain[0] : null;
	if (container === scope) return id;
	if (scope !== null && !chain.includes(scope)) return undefined;
	for (let i = 0; i < chain.length; i++) {
		const parent = i + 1 < chain.length ? chain[i + 1] : null;
		if (parent === scope) return chain[i];
	}
	return undefined;
}

export function layoutArchitecture(graph: GraphModel, sizes: GraphSizes, style: ResolvedStyle, opts: GraphLayoutOptions): GraphLayout {
	const st = new GraphStructure(graph);
	const probes = opts.probes ?? OPTIMISTIC_PROBES;
	const gap = ARCH_GAP[style.spacing];
	const nodeSize = (id: string): Size => {
		const n = st.nodesById.get(id);
		if (n && n.role === "junction") return { ...FIXED_SIZES.junction };
		return sizes.nodes.get(id) ?? { w: 120, h: 56 };
	};
	const boxSize = new Map<string, Size>();
	const grids = new Map<string | null, ScopeGrid>();
	const lineOf = (id: string) => st.nodesById.get(id)?.line ?? st.groupsById.get(id)?.line ?? 0;

	const scopes: Array<string | null> = [...graph.groups].sort((a, b) => st.depth(b.id) - st.depth(a.id)).map((g) => g.id);
	scopes.push(null);
	const sides = graph.edges.filter((e) => e.sides && e.sides.from && e.sides.to);
	for (const scope of scopes) {
		const items = [...(st.childGroups.get(scope) ?? []), ...(st.childNodes.get(scope) ?? [])]
			.map((id, i) => ({ id, i, line: lineOf(id) }))
			.sort((a, b) => a.line - b.line || a.i - b.i)
			.map((x) => x.id);
		const adjacency = new Map<string, Array<{ other: string; vec: Vec }>>();
		for (const e of sides) {
			const a = liftTo(st, scope, e.from);
			const b = liftTo(st, scope, e.to);
			if (a === undefined || b === undefined || a === b) continue;
			const v = sideVector((e.sides as { from: Side }).from, (e.sides as { to: Side }).to);
			(adjacency.get(a) ?? adjacency.set(a, []).get(a))?.push({ other: b, vec: v });
			(adjacency.get(b) ?? adjacency.set(b, []).get(b))?.push({ other: a, vec: [-v[0], -v[1]] });
		}
		const itemSet = new Set(items);
		const aligns = (graph.align ?? []).filter((a) => a.ids.every((id) => itemSet.has(id)));
		const sizeOf = (id: string) => (st.isGroup(id) ? (boxSize.get(id) as Size) : nodeSize(id));
		const grid = placeScope(items, sizeOf, adjacency, aligns, gap);
		grids.set(scope, grid);
		if (scope !== null) {
			const w = Math.max(EMPTY_GROUP.w, grid.size.w + 2 * GROUP_PADDING.side);
			const h = Math.max(EMPTY_GROUP.h, grid.size.h + GROUP_PADDING.top + GROUP_PADDING.bottom);
			boxSize.set(scope, { w, h });
		}
	}

	// Compose top-down: each group's content origin is its box's top-left plus padding.
	const top = opts.container === "none" && opts.hasTitle ? ROOT_PADDING.titledTop : ROOT_PADDING.top;
	const side = ROOT_PADDING.side;
	const nodes = new Map<string, Rect>();
	const groups = new Map<string, Rect>();
	const compose = (scope: string | null, ox: number, oy: number) => {
		const grid = grids.get(scope) as ScopeGrid;
		for (const [id, r] of grid.rects) {
			const abs: Rect = { x: Math.round(ox + r.x), y: Math.round(oy + r.y), w: Math.round(r.w), h: Math.round(r.h) };
			if (st.isGroup(id)) {
				groups.set(id, abs);
				const inner = grids.get(id) as ScopeGrid;
				// Center the content when the box is wider than it (empty-group minimum).
				const cx = abs.x + Math.max(GROUP_PADDING.side, (abs.w - inner.size.w) / 2);
				compose(id, cx, abs.y + GROUP_PADDING.top);
			} else nodes.set(id, abs);
		}
	};
	compose(null, side, top);
	const rootGrid = grids.get(null) as ScopeGrid;
	const size = { w: Math.round(rootGrid.size.w + 2 * side), h: Math.round(rootGrid.size.h + top + ROOT_PADDING.top) };

	// Connectors: declared sides only.
	const warnings = new WarningSink();
	const sectionsOk = probes.connectToSection.auto || probes.connectToSection.side;
	const attach = (e: DEdge, which: "from" | "to"): { end: EdgeEnd; rect: Rect; kind: EndpointKind } | null => {
		const id = which === "from" ? e.from : e.to;
		if (st.isNode(id)) {
			const r = nodes.get(id);
			return r ? { end: { id, kind: "node" }, rect: r, kind: "shape" } : null;
		}
		const gr = groups.get(id);
		if (!gr) return null;
		if (sectionsOk) return { end: { id, kind: "group" }, rect: gr, kind: "section" };
		const via = which === "from" ? e.via?.from : e.via?.to;
		const fallback = via !== undefined && nodes.has(via) ? via : st.anchor(id);
		const fr = fallback !== null ? nodes.get(fallback) : undefined;
		if (fallback === null || !fr) return { end: { id, kind: "group" }, rect: gr, kind: "section" };
		warnings.add("CONNECT_TO_SECTION_FALLBACK", { example: id, line: e.sourceLine });
		return { end: { id: fallback, kind: "node" }, rect: fr, kind: "shape" };
	};
	const magnetEdges: MagnetEdge[] = [];
	const ends = new Map<string, { from: EdgeEnd; to: EdgeEnd } | null>();
	const rowBand = (gap + 56) / 2;
	const rankOf = (r: Rect) => Math.round((r.y + r.h / 2) / Math.max(1, rowBand * 2));
	const rectOfEnd = new Map<string, Rect>();
	graph.edges.forEach((e, index) => {
		const a = attach(e, "from");
		const b = attach(e, "to");
		ends.set(e.key, a && b ? { from: a.end, to: b.end } : null);
		if (!a || !b) return;
		rectOfEnd.set(a.end.id, a.rect);
		rectOfEnd.set(b.end.id, b.rect);
		const me: MagnetEdge = {
			key: e.key,
			index,
			from: a.end.id,
			to: b.end.id,
			fromRect: a.rect,
			toRect: b.rect,
			fromKind: a.kind,
			toKind: b.kind,
			lineType: "elbowed",
			labelSize: e.label && e.label.text ? sizes.edgeLabels.get(e.key) : undefined,
			selfLoop: a.end.id === b.end.id,
			describe: `${e.from} → ${e.to}`,
			sourceLine: e.sourceLine,
		};
		if (e.sides) me.sides = { ...e.sides };
		magnetEdges.push(me);
	});
	const obstacles: Obstacle[] = graph.nodes.filter((n) => nodes.has(n.id)).map((n) => ({ id: n.id, rect: nodes.get(n.id) as Rect }));
	const sections: SectionObstacle[] = graph.groups
		.filter((g) => groups.has(g.id))
		.map((g) => ({ id: g.id, rect: groups.get(g.id) as Rect, contains: (id: string) => id === g.id || st.isInside(g.id, id) }));
	const magnets = assignMagnets(magnetEdges, {
		direction: "TB",
		nodes: obstacles,
		sections,
		probes,
		band: rowBand,
		rankOf: (id: string) => {
			const r = rectOfEnd.get(id) ?? nodes.get(id) ?? groups.get(id);
			return r ? rankOf(r) : 0;
		},
		P: opts.routeParams ?? ROUTE_PARAMS,
		warnings,
	});

	const edges: EdgeLayout[] = graph.edges.map((e, index) => {
		const en = ends.get(e.key);
		const base = {
			key: e.key,
			index,
			from: e.from,
			to: e.to,
			attachFrom: en?.from ?? { id: e.from, kind: st.isGroup(e.from) ? ("group" as const) : ("node" as const) },
			attachTo: en?.to ?? { id: e.to, kind: st.isGroup(e.to) ? ("group" as const) : ("node" as const) },
			invisible: false,
			lineType: "elbowed" as const,
		};
		const c = magnets.choices.get(e.key);
		if (!c) {
			return { ...base, fromMagnet: "AUTO" as Magnet, toMagnet: "AUTO" as Magnet, route: [] as Point[], score: 0, hitScore: 0, rankSpan: 0, back: false, risky: false, skipped: "unresolved" as const };
		}
		const out: EdgeLayout = {
			...base,
			fromMagnet: c.from,
			toMagnet: c.to,
			route: c.route,
			score: c.score,
			hitScore: c.hitScore,
			rankSpan: c.rankSpan,
			back: c.back,
			risky: c.risky,
		};
		if (c.labelBox) out.labelBox = c.labelBox;
		if (c.skipped) out.skipped = c.skipped;
		return out;
	});

	if (opts.warnings) {
		opts.warnings.merge(warnings.toArray());
		reportRouteOverlaps(magnets, opts.warnings);
	}

	return {
		kind: "architecture",
		direction: "TB",
		nodes,
		groups,
		edges,
		size,
		padding: { side, top },
		layeredSize: 0,
		fallback: null,
		refined: false,
		routeOverlaps: magnets.routeOverlaps,
		overlapShifts: 0,
		engineMs: 0,
		engineCalls: 0,
		magnetEdges,
		choices: magnets.choices,
		probes,
	};
}
