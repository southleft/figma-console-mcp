/**
 * Graph engine for flowchart, state, ER and JSON graphs (spec §13.1).
 *
 * dagre (multigraph) does ranking and ordering; everything around it is ours:
 * - dagre only ever sees index ids (`v<n>`, `c<n>`, edge names `e<n>`), so a
 *   source id like `__proto__` or `constructor` can't hit graphlib's plain
 *   objects (it silently drops the first and throws on the others);
 * - groups no edge crosses are laid out recursively as fixed-size boxes in
 *   their own direction (Mermaid's rule for subgraph `direction`);
 * - when compound mode throws (it does on larger clustered graphs), the whole
 *   layout re-runs with every group as a nested box;
 * - group bounds come from their children plus padding (dagre's cluster sizes
 *   are tight and ignore padding), then sibling overlaps are swept apart;
 * - magnets and predicted FigJam routes are chosen on the final rects, with
 *   at most one refinement relayout for label collisions.
 *
 * Pure and deterministic: nodes and edges go in in source order, nothing is
 * random, and the engine and clock are injectable for tests.
 */

import { Graph, layout as dagreLayout, type EdgeLabel, type GraphLabel, type NodeLabel } from "@dagrejs/dagre";
import { DiagramError, WarningSink } from "../errors.js";
import type { DiagramLimits } from "../limits.js";
import type { DEdge, Direction, GraphKind, GraphModel, LineType } from "../model.js";
import type { ResolvedStyle, Spacing } from "../style.js";
import { checkDensity } from "./density.js";
import {
	assignMagnets,
	correctRoutes,
	reportRouteOverlaps,
	toTB,
	type EndpointKind,
	type MagnetChoice,
	type MagnetEdge,
	type Obstacle,
	type RealRoute,
	type Reattachment,
	type SectionObstacle,
} from "./magnets.js";
import { ER_MIN_RANKSEP } from "../shape-metrics.js";
import { ROUTE_PARAMS, type RouteParams } from "./routes.js";
import { GraphStructure } from "./structure.js";
import {
	centerOf,
	OPTIMISTIC_PROBES,
	rectsTooClose,
	unionRects,
	type LayoutProbes,
	type Magnet,
	type Point,
	type Rect,
	type Size,
} from "./types.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Section padding around a group's content: sides, top (room for the section title), bottom. */
export const GROUP_PADDING = { side: 32, top: 56, bottom: 32 } as const;
/** Root padding on every side; the top grows to 112 when a title TEXT is drawn (container none). */
export const ROOT_PADDING = { side: 64, top: 64, titledTop: 112 } as const;
/** Minimum clearance the overlap sweep leaves between siblings. */
export const SIBLING_GAP = 24;
export const MAX_OVERLAP_PASSES = 4;
const EMPTY_GROUP_MIN = { w: 120, h: 88 } as const;
const DEFAULT_NODE_SIZE: Size = { w: 120, h: 56 };

const SPACING: Record<Spacing, { nodesep: number; ranksep: number }> = {
	compact: { nodesep: 40, ranksep: 60 },
	normal: { nodesep: 60, ranksep: 80 },
	roomy: { nodesep: 90, ranksep: 120 },
};
export const EDGESEP = 20;
/** LR and RL get more room between ranks, since labels run along the rank axis there. */
const HORIZONTAL_RANKSEP_FACTOR = 1.25;

export function spacingFor(spacing: Spacing, direction: Direction, kind?: GraphKind): { nodesep: number; ranksep: number; edgesep: number } {
	const s = SPACING[spacing];
	const horizontal = direction === "LR" || direction === "RL";
	let ranksep = horizontal ? s.ranksep * HORIZONTAL_RANKSEP_FACTOR : s.ranksep;
	// ERD caps need straight stubs at both ends or FigJam drops the line (shape-metrics ER_MIN_RANKSEP).
	if (kind === "er") ranksep = Math.max(ranksep, ER_MIN_RANKSEP);
	return { nodesep: s.nodesep, ranksep, edgesep: EDGESEP };
}

// ---------------------------------------------------------------------------
// Engine abstraction
// ---------------------------------------------------------------------------

export interface EngineNode {
	id: string;
	width: number;
	height: number;
	/** Cluster id (`c<n>`) this node belongs to, in compound mode. */
	parent?: string;
	cluster?: boolean;
}

export interface EngineEdge {
	name: string;
	v: string;
	w: string;
	minlen: number;
	weight: number;
	width: number;
	height: number;
}

export interface EngineInput {
	rankdir: Direction;
	nodesep: number;
	ranksep: number;
	edgesep: number;
	compound: boolean;
	nodes: EngineNode[];
	edges: EngineEdge[];
}

export interface EngineOutput {
	/** Centers of every non-cluster node. */
	centers: Map<string, Point>;
}

export interface LayoutEngine {
	readonly name: string;
	layout(input: EngineInput): EngineOutput;
}

/** dagre 3.1.4, multigraph, network-simplex ranking. */
export const dagreEngine: LayoutEngine = {
	name: "dagre",
	layout(input: EngineInput): EngineOutput {
		const g = new Graph<GraphLabel, NodeLabel, EdgeLabel>({ multigraph: true, compound: input.compound });
		g.setGraph({
			rankdir: input.rankdir,
			nodesep: input.nodesep,
			ranksep: input.ranksep,
			edgesep: input.edgesep,
			ranker: "network-simplex",
			marginx: 0,
			marginy: 0,
		});
		g.setDefaultEdgeLabel(() => ({}));
		for (const n of input.nodes) g.setNode(n.id, n.cluster ? { width: 0, height: 0 } : { width: n.width, height: n.height });
		if (input.compound) {
			for (const n of input.nodes) if (n.parent !== undefined) g.setParent(n.id, n.parent);
		}
		for (const e of input.edges) {
			g.setEdge({ v: e.v, w: e.w, name: e.name }, { minlen: e.minlen, weight: e.weight, width: e.width, height: e.height, labelpos: "c" });
		}
		dagreLayout(g);
		const centers = new Map<string, Point>();
		for (const n of input.nodes) {
			if (n.cluster) continue;
			const l = g.node(n.id);
			centers.set(n.id, { x: Number(l.x ?? 0), y: Number(l.y ?? 0) });
		}
		return { centers };
	},
};

// ---------------------------------------------------------------------------
// Inputs and outputs
// ---------------------------------------------------------------------------

export interface GraphSizes {
	/** Outer size of every node (shape, table, sticky, pseudo-state). */
	nodes: ReadonlyMap<string, Size>;
	/** Measured connector label size by edge key; absent for unlabeled edges. */
	edgeLabels: ReadonlyMap<string, Size>;
}

export interface DetachedContext {
	st: GraphStructure;
	direction: Direction;
	/** Detached node ids whose container is laid out in this scope. */
	ids: readonly string[];
	sizes: ReadonlyMap<string, Size>;
	/** Scope-local rects of laid-out nodes; detached rects are added here. */
	nodeRects: Map<string, Rect>;
	/** Scope-local rects of isolated-group boxes in this scope. */
	groupRects: ReadonlyMap<string, Rect>;
}

export interface LayoutHooks {
	/** Nodes kept out of the engine and placed afterwards (state notes). Default: nodes with `noteFor`. */
	isDetached?(nodeId: string): boolean;
	/** Places detached nodes; without it they go right of the scope's content. */
	placeDetached?(ctx: DetachedContext): void;
	/** Scopes whose children are set in one row on the cross axis instead of by the engine (state regions). */
	isRowScope?(groupId: string): boolean;
}

export interface GraphLayoutOptions {
	limits: DiagramLimits;
	probes?: LayoutProbes;
	container?: "section" | "none";
	/** A title TEXT is drawn above the diagram (container none only). */
	hasTitle?: boolean;
	engine?: LayoutEngine;
	clock?: () => number;
	warnings?: WarningSink;
	hooks?: LayoutHooks;
	/** What each node is drawn as, for magnet rules and obstacle tests. Default: shape. */
	endpointKind?(nodeId: string): EndpointKind;
	routeParams?: RouteParams;
}

export interface EdgeEnd {
	id: string;
	kind: "node" | "group";
}

export interface EdgeLayout {
	key: string;
	index: number;
	from: string;
	to: string;
	/** What the connector attaches to: the group's section, or its anchor node when FigJam refuses sections. */
	attachFrom: EdgeEnd;
	attachTo: EdgeEnd;
	invisible: boolean;
	lineType: LineType;
	fromMagnet: Magnet;
	toMagnet: Magnet;
	route: Point[];
	labelBox?: Rect;
	score: number;
	hitScore: number;
	rankSpan: number;
	back: boolean;
	risky: boolean;
	skipped?: "self-loop" | "invisible" | "unresolved";
}

export interface GraphLayout {
	kind: GraphKind;
	direction: Direction;
	/** Node rects in diagram space (whole pixels). */
	nodes: Map<string, Rect>;
	/** Group (section) rects in diagram space. */
	groups: Map<string, Rect>;
	edges: EdgeLayout[];
	size: Size;
	padding: { side: number; top: number };
	layeredSize: number;
	fallback: null | "nested-boxes";
	refined: boolean;
	routeOverlaps: number;
	overlapShifts: number;
	engineMs: number;
	engineCalls: number;
	/** Inputs and choices the magnet pass used; correctLayoutRoutes() re-uses them after the build. */
	magnetEdges: MagnetEdge[];
	choices: Map<string, MagnetChoice>;
	probes: LayoutProbes;
}

// ---------------------------------------------------------------------------
// Isolation and edge scopes
// ---------------------------------------------------------------------------

/**
 * A group is isolated when no edge connects one of its descendants with
 * something outside it; edges to the group itself don't count.
 */
export function classifyIsolated(st: GraphStructure, edges: readonly DEdge[]): Set<string> {
	const nonIsolated = new Set<string>();
	for (const e of edges) {
		const ca = st.chain(e.from);
		const cb = st.chain(e.to);
		for (const x of new Set([...ca, ...cb])) {
			if (e.from === x || e.to === x) continue;
			if (ca.includes(x) !== cb.includes(x)) nonIsolated.add(x);
		}
	}
	const isolated = new Set<string>();
	for (const g of st.graph.groups) if (!nonIsolated.has(g.id)) isolated.add(g.id);
	return isolated;
}

class EngineFailure extends Error {
	constructor(
		readonly compound: boolean,
		readonly causeMessage: string,
	) {
		super(causeMessage);
	}
}

interface ScopeLayout {
	nodes: Map<string, Rect>;
	groups: Map<string, Rect>;
	w: number;
	h: number;
}

interface PassResult {
	nodes: Map<string, Rect>;
	groups: Map<string, Rect>;
	engineMs: number;
	engineCalls: number;
	overlapShifts: number;
	warnings: WarningSink;
}

const translateInto = (src: ReadonlyMap<string, Rect>, dst: Map<string, Rect>, dx: number, dy: number) => {
	for (const [k, r] of src) dst.set(k, { x: r.x + dx, y: r.y + dy, w: r.w, h: r.h });
};

/** One full layout pass (all scopes), with or without forced nested boxes. */
class LayoutPass {
	private vCounter = 0;
	private cCounter = 0;
	private eCounter = 0;
	engineMs = 0;
	engineCalls = 0;
	overlapShifts = 0;
	readonly warnings = new WarningSink();
	private readonly scopeOf = new Map<string, string | null>();
	private readonly edges: DEdge[];
	private readonly directionWarned = new Set<string>();

	constructor(
		private readonly st: GraphStructure,
		private readonly isolated: ReadonlySet<string>,
		/** The isolation the graph has on its own (differs from `isolated` in fallback mode). */
		private readonly naturallyIsolated: ReadonlySet<string>,
		private readonly sizes: GraphSizes,
		private readonly style: ResolvedStyle,
		private readonly direction: Direction,
		private readonly refinements: ReadonlyMap<string, number>,
		private readonly engine: LayoutEngine,
		private readonly clock: () => number,
		private readonly hooks: LayoutHooks,
		private readonly detached: ReadonlySet<string>,
	) {
		this.edges = st.layoutEdges();
		for (const e of this.edges) this.scopeOf.set(e.key, this.edgeScope(e));
	}

	/** Deepest scope (root or isolated group) strictly containing both ends. */
	private edgeScope(e: DEdge): string | null {
		const sa = this.st.chain(e.from).filter((g) => this.isolated.has(g));
		const sb = new Set(this.st.chain(e.to).filter((g) => this.isolated.has(g)));
		for (const g of sa) if (sb.has(g)) return g;
		return null;
	}

	private dirFor(groupId: string, parentDir: Direction): Direction {
		const g = this.st.groupsById.get(groupId);
		if (!g || !g.direction) return parentDir;
		return this.naturallyIsolated.has(groupId) ? g.direction : parentDir;
	}

	run(): PassResult {
		const root = this.layoutScope(null, this.direction);
		return {
			nodes: root.nodes,
			groups: root.groups,
			engineMs: this.engineMs,
			engineCalls: this.engineCalls,
			overlapShifts: this.overlapShifts,
			warnings: this.warnings,
		};
	}

	private nodeSize(id: string): Size {
		return this.sizes.nodes.get(id) ?? DEFAULT_NODE_SIZE;
	}

	private layoutScope(scope: string | null, dir: Direction): ScopeLayout {
		const st = this.st;
		const nodes = new Map<string, Rect>();
		const groups = new Map<string, Rect>();
		const engineNodes: EngineNode[] = [];
		const itemEid = new Map<string, string>();
		const eidItem = new Map<string, { id: string; box: boolean; size: Size }>();
		const boxLayouts = new Map<string, ScopeLayout>();
		const clusters: string[] = [];
		const detachedHere: string[] = [];

		const visit = (container: string | null, parentEid: string | undefined) => {
			for (const nid of st.childNodes.get(container) ?? []) {
				if (this.detached.has(nid)) {
					detachedHere.push(nid);
					continue;
				}
				const eid = `v${this.vCounter++}`;
				const size = this.nodeSize(nid);
				itemEid.set(nid, eid);
				eidItem.set(eid, { id: nid, box: false, size });
				engineNodes.push({ id: eid, width: size.w, height: size.h, parent: parentEid });
			}
			for (const gid of st.childGroups.get(container) ?? []) {
				if (this.isolated.has(gid)) {
					const box = this.layoutScope(gid, this.dirFor(gid, dir));
					boxLayouts.set(gid, box);
					const eid = `v${this.vCounter++}`;
					const size = { w: box.w, h: box.h };
					itemEid.set(gid, eid);
					eidItem.set(eid, { id: gid, box: true, size });
					engineNodes.push({ id: eid, width: size.w, height: size.h, parent: parentEid });
				} else {
					const g = st.groupsById.get(gid);
					if (g?.direction && !this.directionWarned.has(gid)) {
						this.directionWarned.add(gid);
						this.warnings.add("SUBGRAPH_DIRECTION_IGNORED", { example: gid, line: g.line });
					}
					const ceid = `c${this.cCounter++}`;
					clusters.push(gid);
					engineNodes.push({ id: ceid, width: 0, height: 0, parent: parentEid, cluster: true });
					visit(gid, ceid);
				}
			}
		};
		visit(scope, undefined);

		const rep = (x: string): string | undefined => {
			const chain = st.chain(x);
			const idx = scope === null ? chain.length : chain.indexOf(scope);
			const below = chain.slice(0, idx < 0 ? chain.length : idx);
			for (let i = below.length - 1; i >= 0; i--) {
				if (this.isolated.has(below[i])) return itemEid.get(below[i]);
			}
			if (st.isNode(x)) return itemEid.get(x);
			if (this.isolated.has(x)) return itemEid.get(x);
			const anchor = st.anchor(x);
			if (anchor !== null) return rep(anchor);
			// A non-isolated group whose only content is empty isolated subgroups.
			for (const g of st.graph.groups) {
				if (this.isolated.has(g.id) && st.isInside(x, g.id)) {
					const r = itemEid.get(g.id);
					if (r) return r;
				}
			}
			return undefined;
		};

		const engineEdges: EngineEdge[] = [];
		for (const e of this.edges) {
			if (this.scopeOf.get(e.key) !== scope) continue;
			const v = rep(e.from);
			const w = rep(e.to);
			if (v === undefined || w === undefined) continue;
			// Collapsed onto one item by redirection (not a real self-loop): no layout meaning.
			if (v === w && e.from !== e.to) continue;
			const sameGroup = this.containerOf(e.from) !== null && this.containerOf(e.from) === this.containerOf(e.to);
			const label = e.line !== "invisible" ? this.sizes.edgeLabels.get(e.key) : undefined;
			engineEdges.push({
				name: `e${this.eCounter++}`,
				v,
				w,
				minlen: Math.max(1, Math.trunc(e.minLength) || 1, this.refinements.get(e.key) ?? 0),
				weight: sameGroup ? 2 : 1,
				width: label?.w ?? 0,
				height: label?.h ?? 0,
			});
		}

		// Place items: a row for region-only scopes, the engine otherwise.
		const centers = new Map<string, Point>();
		const sp = spacingFor(this.style.spacing, dir, this.st.graph.kind);
		if (scope !== null && engineEdges.length === 0 && clusters.length === 0 && this.hooks.isRowScope?.(scope)) {
			const horizontal = dir === "TB" || dir === "BT";
			let cursor = 0;
			for (const n of engineNodes) {
				const half = horizontal ? n.width / 2 : n.height / 2;
				const c = cursor + half;
				centers.set(n.id, horizontal ? { x: c, y: n.height / 2 } : { x: n.width / 2, y: c });
				cursor = c + half + sp.nodesep;
			}
		} else if (engineNodes.length) {
			const input: EngineInput = {
				rankdir: dir,
				nodesep: sp.nodesep,
				ranksep: sp.ranksep,
				edgesep: sp.edgesep,
				compound: clusters.length > 0,
				nodes: engineNodes,
				edges: engineEdges,
			};
			const t0 = this.clock();
			let out: EngineOutput;
			try {
				this.engineCalls++;
				out = this.engine.layout(input);
			} catch (err) {
				throw new EngineFailure(input.compound, err instanceof Error ? err.message : String(err));
			} finally {
				this.engineMs += Math.max(0, this.clock() - t0);
			}
			for (const [k, p] of out.centers) centers.set(k, p);
		}

		for (const [eid, item] of eidItem) {
			const c = centers.get(eid) ?? { x: item.size.w / 2, y: item.size.h / 2 };
			const x = c.x - item.size.w / 2;
			const y = c.y - item.size.h / 2;
			if (!item.box) {
				nodes.set(item.id, { x, y, w: item.size.w, h: item.size.h });
			} else {
				const box = boxLayouts.get(item.id) as ScopeLayout;
				translateInto(box.nodes, nodes, x, y);
				translateInto(box.groups, groups, x, y);
			}
		}

		if (detachedHere.length) {
			const ctx: DetachedContext = { st, direction: dir, ids: detachedHere, sizes: this.sizes.nodes, nodeRects: nodes, groupRects: groups };
			if (this.hooks.placeDetached) this.hooks.placeDetached(ctx);
			for (const id of detachedHere) {
				if (nodes.has(id)) continue;
				const u = unionRects([...nodes.values(), ...groups.values()]);
				const size = this.nodeSize(id);
				nodes.set(id, { x: u ? u.x + u.w + 40 : 0, y: u ? u.y : 0, ...size });
			}
		}

		// Cluster bounds bottom-up, sweeping sibling overlaps apart in each container.
		const depthOf = (g: string) => st.depth(g);
		const ordered = [...clusters].sort((a, b) => depthOf(b) - depthOf(a));
		for (const c of ordered) {
			this.resolveContainer(c, dir, nodes, groups);
			const r = this.boundsOf(c, nodes, groups);
			if (r) groups.set(c, r);
		}
		this.resolveContainer(scope, dir, nodes, groups);

		// Normalize the scope's content to its own origin (inside its padding for a box).
		const content = unionRects([...nodes.values(), ...groups.values()]);
		if (scope === null) {
			if (content) {
				for (const [k, r] of nodes) nodes.set(k, { ...r, x: r.x - content.x, y: r.y - content.y });
				for (const [k, r] of groups) groups.set(k, { ...r, x: r.x - content.x, y: r.y - content.y });
			}
			return { nodes, groups, w: content?.w ?? 0, h: content?.h ?? 0 };
		}
		const dx = content ? GROUP_PADDING.side - content.x : 0;
		const dy = content ? GROUP_PADDING.top - content.y : 0;
		for (const [k, r] of nodes) nodes.set(k, { ...r, x: r.x + dx, y: r.y + dy });
		for (const [k, r] of groups) groups.set(k, { ...r, x: r.x + dx, y: r.y + dy });
		const w = content ? Math.max(EMPTY_GROUP_MIN.w, content.w + 2 * GROUP_PADDING.side) : EMPTY_GROUP_MIN.w;
		const h = content ? content.h + GROUP_PADDING.top + GROUP_PADDING.bottom : EMPTY_GROUP_MIN.h;
		groups.set(scope, { x: 0, y: 0, w, h });
		return { nodes, groups, w, h };
	}

	private containerOf(id: string): string | null {
		const n = this.st.nodesById.get(id);
		if (n) return this.st.containerOfNode(n);
		return this.st.isGroup(id) ? this.st.parentOfGroup(id) : null;
	}

	private boundsOf(groupId: string, nodes: Map<string, Rect>, groups: Map<string, Rect>): Rect | null {
		const rects: Rect[] = [];
		for (const nid of this.st.childNodes.get(groupId) ?? []) {
			const r = nodes.get(nid);
			if (r) rects.push(r);
		}
		for (const gid of this.st.childGroups.get(groupId) ?? []) {
			const r = groups.get(gid);
			if (r) rects.push(r);
		}
		const u = unionRects(rects);
		if (!u) return null;
		return {
			x: u.x - GROUP_PADDING.side,
			y: u.y - GROUP_PADDING.top,
			w: u.w + 2 * GROUP_PADDING.side,
			h: u.h + GROUP_PADDING.top + GROUP_PADDING.bottom,
		};
	}

	/** Moves a group and everything inside it. */
	private moveGroup(gid: string, dx: number, dy: number, nodes: Map<string, Rect>, groups: Map<string, Rect>): void {
		const shift = (m: Map<string, Rect>, k: string) => {
			const r = m.get(k);
			if (r) m.set(k, { ...r, x: r.x + dx, y: r.y + dy });
		};
		shift(groups, gid);
		for (const k of [...nodes.keys()]) if (this.st.isInside(gid, k)) shift(nodes, k);
		for (const k of [...groups.keys()]) if (k !== gid && this.st.isInside(gid, k)) shift(groups, k);
	}

	private resolveContainer(container: string | null, dir: Direction, nodes: Map<string, Rect>, groups: Map<string, Rect>): void {
		const items: Array<{ id: string; group: boolean }> = [];
		for (const nid of this.st.childNodes.get(container) ?? []) if (nodes.has(nid)) items.push({ id: nid, group: false });
		for (const gid of this.st.childGroups.get(container) ?? []) if (groups.has(gid)) items.push({ id: gid, group: true });
		if (items.length < 2) return;
		const get = (it: { id: string; group: boolean }) => (it.group ? groups.get(it.id) : nodes.get(it.id)) as Rect;
		const move = (it: { id: string; group: boolean }, dx: number, dy: number) => {
			if (it.group) this.moveGroup(it.id, dx, dy, nodes, groups);
			else {
				const r = nodes.get(it.id) as Rect;
				nodes.set(it.id, { ...r, x: r.x + dx, y: r.y + dy });
			}
		};
		this.overlapShifts += resolveOverlaps(items, get, move, dir);
	}
}

/**
 * Sibling overlap sweep (spec §13.1 step 8). Rank axis first: an item too
 * close to an earlier one in a different rank band is pushed (with every
 * later item) along the rank axis; then within rank bands along the cross
 * axis. Repeats until stable, at most MAX_OVERLAP_PASSES times. Returns the
 * number of shifts made.
 */
export function resolveOverlaps<T>(
	items: readonly T[],
	get: (it: T) => Rect,
	move: (it: T, dx: number, dy: number) => void,
	dir: Direction,
	gap = SIBLING_GAP,
): number {
	const rankY = dir === "TB" || dir === "BT";
	const r0 = (r: Rect) => (rankY ? r.y : r.x);
	const rLen = (r: Rect) => (rankY ? r.h : r.w);
	const c0 = (r: Rect) => (rankY ? r.x : r.y);
	const cLen = (r: Rect) => (rankY ? r.w : r.h);
	const sameBand = (a: Rect, b: Rect) => {
		const ov = Math.min(r0(a) + rLen(a), r0(b) + rLen(b)) - Math.max(r0(a), r0(b));
		return ov > 0.5 * Math.min(rLen(a), rLen(b));
	};
	const shiftRank = (it: T, d: number) => move(it, rankY ? 0 : d, rankY ? d : 0);
	const shiftCross = (it: T, d: number) => move(it, rankY ? d : 0, rankY ? 0 : d);
	let shifts = 0;
	for (let pass = 0; pass < MAX_OVERLAP_PASSES; pass++) {
		let changed = false;
		const byRank = items.map((it, i) => ({ it, i })).sort((a, b) => r0(get(a.it)) - r0(get(b.it)) || c0(get(a.it)) - c0(get(b.it)) || a.i - b.i);
		for (let i = 1; i < byRank.length; i++) {
			let need = 0;
			const ri = get(byRank[i].it);
			for (let j = 0; j < i; j++) {
				const rj = get(byRank[j].it);
				if (!rectsTooClose(ri, rj, gap) || sameBand(ri, rj)) continue;
				need = Math.max(need, r0(rj) + rLen(rj) + gap - r0(ri));
			}
			if (need > 0) {
				for (let k = i; k < byRank.length; k++) shiftRank(byRank[k].it, need);
				shifts++;
				changed = true;
			}
		}
		const byCross = items.map((it, i) => ({ it, i })).sort((a, b) => c0(get(a.it)) - c0(get(b.it)) || r0(get(a.it)) - r0(get(b.it)) || a.i - b.i);
		for (let j = 1; j < byCross.length; j++) {
			let need = 0;
			const rj = get(byCross[j].it);
			for (let i = 0; i < j; i++) {
				const ri = get(byCross[i].it);
				if (!rectsTooClose(ri, rj, gap) || !sameBand(ri, rj)) continue;
				need = Math.max(need, c0(ri) + cLen(ri) + gap - c0(rj));
			}
			if (need > 0) {
				for (let k = j; k < byCross.length; k++) shiftCross(byCross[k].it, need);
				shifts++;
				changed = true;
			}
		}
		if (!changed) break;
	}
	return shifts;
}

// ---------------------------------------------------------------------------
// Rank bands (for spans, greedy order and refinement)
// ---------------------------------------------------------------------------

function rankIndexer(rects: Iterable<Rect>, direction: Direction, tolerance: number): (r: Rect) => number {
	const centers = [...rects].map((r) => toTB(direction, centerOf(r)).y).sort((a, b) => a - b);
	const starts: number[] = [];
	for (const c of centers) {
		if (!starts.length || c - starts[starts.length - 1] > tolerance) starts.push(c);
	}
	return (r: Rect) => {
		const c = toTB(direction, centerOf(r)).y;
		let lo = 0;
		let hi = starts.length - 1;
		let ans = 0;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			if (starts[mid] <= c + tolerance) {
				ans = mid;
				lo = mid + 1;
			} else hi = mid - 1;
		}
		return ans;
	};
}

// ---------------------------------------------------------------------------
// layoutGraph
// ---------------------------------------------------------------------------

function runPasses(
	st: GraphStructure,
	natural: Set<string>,
	sizes: GraphSizes,
	style: ResolvedStyle,
	direction: Direction,
	refinements: ReadonlyMap<string, number>,
	engine: LayoutEngine,
	clock: () => number,
	hooks: LayoutHooks,
	detached: ReadonlySet<string>,
	forceBoxes: boolean,
): { pass: PassResult; fallback: boolean; failedEngineMs: number; failedCalls: number } {
	const allIsolated = new Set(st.graph.groups.map((g) => g.id));
	const make = (iso: Set<string>) => new LayoutPass(st, iso, natural, sizes, style, direction, refinements, engine, clock, hooks, detached);
	if (!forceBoxes) {
		const first = make(natural);
		try {
			return { pass: first.run(), fallback: false, failedEngineMs: 0, failedCalls: 0 };
		} catch (err) {
			if (!(err instanceof EngineFailure)) throw err;
			if (!err.compound) {
				throw new DiagramError({ code: "LAYOUT_FAILED", message: `Automatic layout failed: ${err.causeMessage}`, details: { engine: engine.name, stage: "flat" } });
			}
			const second = make(allIsolated);
			try {
				return { pass: second.run(), fallback: true, failedEngineMs: first.engineMs, failedCalls: first.engineCalls };
			} catch (err2) {
				const msg = err2 instanceof EngineFailure ? err2.causeMessage : err2 instanceof Error ? err2.message : String(err2);
				throw new DiagramError({ code: "LAYOUT_FAILED", message: `Automatic layout failed: ${msg}`, details: { engine: engine.name, stage: "nested-boxes" } });
			}
		}
	}
	const p = make(allIsolated);
	try {
		return { pass: p.run(), fallback: true, failedEngineMs: 0, failedCalls: 0 };
	} catch (err) {
		const msg = err instanceof EngineFailure ? err.causeMessage : err instanceof Error ? err.message : String(err);
		throw new DiagramError({ code: "LAYOUT_FAILED", message: `Automatic layout failed: ${msg}`, details: { engine: engine.name, stage: "nested-boxes" } });
	}
}

export function layoutGraph(graph: GraphModel, sizes: GraphSizes, style: ResolvedStyle, opts: GraphLayoutOptions): GraphLayout {
	const density = checkDensity(graph, opts.limits);
	const engine = opts.engine ?? dagreEngine;
	const clock = opts.clock ?? (() => Date.now());
	const probes = opts.probes ?? OPTIMISTIC_PROBES;
	const hooks = opts.hooks ?? {};
	const P = opts.routeParams ?? ROUTE_PARAMS;
	const detached = new Set(graph.nodes.filter((n) => (hooks.isDetached ? hooks.isDetached(n.id) : n.noteFor !== undefined)).map((n) => n.id));
	const st = new GraphStructure(graph, detached);
	const natural = classifyIsolated(st, st.layoutEdges());
	const direction = graph.direction;

	let engineMs = 0;
	let engineCalls = 0;
	let refinements = new Map<string, number>();
	let refined = false;
	let forceBoxes = false;
	let finalRun: ReturnType<typeof finishPass> | null = null;
	let fallback = false;
	for (let attempt = 0; attempt < 2; attempt++) {
		const r = runPasses(st, natural, sizes, style, direction, refinements, engine, clock, hooks, detached, forceBoxes);
		engineMs += r.pass.engineMs + r.failedEngineMs;
		engineCalls += r.pass.engineCalls + r.failedCalls;
		if (r.fallback) {
			fallback = true;
			// A refinement relayout must not retry compound mode that already failed.
			forceBoxes = true;
		}
		finalRun = finishPass(graph, st, r.pass, sizes, style, opts, probes, P, detached);
		const canRefine = !refined && density.layeredSize <= opts.limits.MAX_LAYERED_SIZE / 2 && finalRun.magnets.refinements.size > 0;
		if (!canRefine) break;
		refined = true;
		refinements = new Map([...finalRun.magnets.refinements].map((k) => [k, 2]));
	}
	const fin = finalRun as ReturnType<typeof finishPass>;

	// Warnings from the final pass only, so a relayout never double-counts.
	if (opts.warnings) {
		opts.warnings.merge(fin.pass.warnings.toArray());
		if (fallback) opts.warnings.add("LAYOUT_FALLBACK");
		opts.warnings.merge(fin.extraWarnings.toArray());
		reportRouteOverlaps(fin.magnets, opts.warnings);
	}

	return {
		kind: graph.kind,
		direction,
		nodes: fin.nodes,
		groups: fin.groups,
		edges: fin.edges,
		size: fin.size,
		padding: fin.padding,
		layeredSize: density.layeredSize,
		fallback: fallback ? "nested-boxes" : null,
		refined,
		routeOverlaps: fin.magnets.routeOverlaps,
		overlapShifts: fin.pass.overlapShifts,
		engineMs,
		engineCalls,
		magnetEdges: fin.magnetEdges,
		choices: fin.magnets.choices,
		probes,
	};
}

/** Normalizes a pass to diagram space, then picks magnets and routes on the final rects. */
function finishPass(
	graph: GraphModel,
	st: GraphStructure,
	pass: PassResult,
	sizes: GraphSizes,
	style: ResolvedStyle,
	opts: GraphLayoutOptions,
	probes: LayoutProbes,
	P: RouteParams,
	detached: ReadonlySet<string>,
) {
	const top = opts.container === "none" && opts.hasTitle ? ROOT_PADDING.titledTop : ROOT_PADDING.top;
	const side = ROOT_PADDING.side;
	const nodes = new Map<string, Rect>();
	const groups = new Map<string, Rect>();
	const content = unionRects([...pass.nodes.values(), ...pass.groups.values()]);
	const dx = side - (content?.x ?? 0);
	const dy = top - (content?.y ?? 0);
	for (const n of graph.nodes) {
		const r = pass.nodes.get(n.id);
		if (r) nodes.set(n.id, { x: Math.round(r.x + dx), y: Math.round(r.y + dy), w: Math.round(r.w), h: Math.round(r.h) });
	}
	for (const g of graph.groups) {
		const r = pass.groups.get(g.id);
		if (r) groups.set(g.id, { x: Math.round(r.x + dx), y: Math.round(r.y + dy), w: Math.round(r.w), h: Math.round(r.h) });
	}
	const size = { w: Math.round((content?.w ?? 0) + 2 * side), h: Math.round((content?.h ?? 0) + top + ROOT_PADDING.top) };

	const extraWarnings = new WarningSink();
	const sectionsOk = probes.connectToSection.auto || probes.connectToSection.side;
	const kindOf = (id: string): EndpointKind => (opts.endpointKind ? opts.endpointKind(id) : "shape");
	const attach = (id: string, line: number): { end: EdgeEnd; rect: Rect; kind: EndpointKind } | null => {
		if (st.isNode(id)) {
			const r = nodes.get(id);
			return r ? { end: { id, kind: "node" }, rect: r, kind: kindOf(id) } : null;
		}
		if (st.isGroup(id)) {
			const gr = groups.get(id);
			if (sectionsOk && gr) return { end: { id, kind: "group" }, rect: gr, kind: "section" };
			const anchor = st.anchor(id);
			const ar = anchor !== null ? nodes.get(anchor) : undefined;
			if (anchor !== null && ar) {
				extraWarnings.add("CONNECT_TO_SECTION_FALLBACK", { example: id, line });
				return { end: { id: anchor, kind: "node" }, rect: ar, kind: kindOf(anchor) };
			}
			return gr ? { end: { id, kind: "group" }, rect: gr, kind: "section" } : null;
		}
		return null;
	};

	const sp = spacingFor(style.spacing, graph.direction, graph.kind);
	const laidOut = graph.nodes.filter((n) => !detached.has(n.id) && nodes.has(n.id));
	const avgRank =
		laidOut.reduce((s, n) => {
			const r = nodes.get(n.id) as Rect;
			return s + (graph.direction === "TB" || graph.direction === "BT" ? r.h : r.w);
		}, 0) / Math.max(1, laidOut.length);
	const band = 0.25 * (avgRank + sp.ranksep);
	const rankOfRect = rankIndexer(
		laidOut.map((n) => nodes.get(n.id) as Rect),
		graph.direction,
		band,
	);

	const magnetEdges: MagnetEdge[] = [];
	const endsByKey = new Map<string, { from: EdgeEnd; to: EdgeEnd } | null>();
	const rectOfEnd = new Map<string, Rect>();
	graph.edges.forEach((e, index) => {
		const a = attach(e.from, e.sourceLine);
		const b = attach(e.to, e.sourceLine);
		endsByKey.set(e.key, a && b ? { from: a.end, to: b.end } : null);
		if (!a || !b || e.line === "invisible") return;
		rectOfEnd.set(a.end.id, a.rect);
		rectOfEnd.set(b.end.id, b.rect);
		magnetEdges.push({
			key: e.key,
			index,
			from: a.end.id,
			to: b.end.id,
			fromRect: a.rect,
			toRect: b.rect,
			fromKind: a.kind,
			toKind: b.kind,
			lineType: e.lineType ?? style.lineType,
			labelSize: e.label && e.label.text ? sizes.edgeLabels.get(e.key) : undefined,
			isNoteLink: e.isNoteLink,
			selfLoop: a.end.id === b.end.id,
			sides: e.sides,
			describe: `${e.from} → ${e.to}`,
			sourceLine: e.sourceLine,
		});
	});

	const obstacles: Obstacle[] = graph.nodes.filter((n) => nodes.has(n.id)).map((n) => ({ id: n.id, rect: nodes.get(n.id) as Rect }));
	const sections: SectionObstacle[] = graph.groups
		.filter((g) => groups.has(g.id))
		.map((g) => ({ id: g.id, rect: groups.get(g.id) as Rect, contains: (id: string) => id === g.id || st.isInside(g.id, id) }));
	const magnets = assignMagnets(magnetEdges, {
		direction: graph.direction,
		nodes: obstacles,
		sections,
		probes,
		band,
		rankOf: (id: string) => {
			const r = rectOfEnd.get(id) ?? nodes.get(id) ?? groups.get(id);
			return r ? rankOfRect(r) : 0;
		},
		P,
		warnings: extraWarnings,
	});

	const edges: EdgeLayout[] = graph.edges.map((e, index) => {
		const ends = endsByKey.get(e.key);
		const lineType = e.lineType ?? style.lineType;
		const base = {
			key: e.key,
			index,
			from: e.from,
			to: e.to,
			attachFrom: ends?.from ?? { id: e.from, kind: st.isGroup(e.from) ? ("group" as const) : ("node" as const) },
			attachTo: ends?.to ?? { id: e.to, kind: st.isGroup(e.to) ? ("group" as const) : ("node" as const) },
			invisible: e.line === "invisible",
			lineType,
		};
		const c = magnets.choices.get(e.key);
		if (!c) {
			return {
				...base,
				fromMagnet: "AUTO" as Magnet,
				toMagnet: "AUTO" as Magnet,
				route: [],
				score: 0,
				hitScore: 0,
				rankSpan: 0,
				back: false,
				risky: false,
				skipped: e.line === "invisible" ? ("invisible" as const) : ("unresolved" as const),
			};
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

	return { pass, nodes, groups, edges, size, padding: { side, top }, magnets, magnetEdges, extraWarnings };
}

/**
 * After the build: re-scores FigJam's real routes for the checked connectors
 * and returns the re-attachments the finalize pass should apply (one round).
 */
export function correctLayoutRoutes(layout: GraphLayout, real: readonly RealRoute[], routeParams?: RouteParams): Reattachment[] {
	const nodes: Obstacle[] = [...layout.nodes].map(([id, rect]) => ({ id, rect }));
	const groupIds = [...layout.groups.keys()];
	const sections: SectionObstacle[] = groupIds.map((id) => {
		const rect = layout.groups.get(id) as Rect;
		return {
			id,
			rect,
			// Containment by geometry: the read-back rects are all that's known here.
			contains: (x: string) => {
				if (x === id) return true;
				const r = layout.nodes.get(x) ?? layout.groups.get(x);
				return !!r && r.x >= rect.x && r.y >= rect.y && r.x + r.w <= rect.x + rect.w && r.y + r.h <= rect.y + rect.h;
			},
		};
	});
	return correctRoutes(layout.magnetEdges, layout.choices, real, { nodes, sections, P: routeParams });
}
