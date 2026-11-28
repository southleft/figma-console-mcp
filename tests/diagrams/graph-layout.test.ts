import { DiagramError, WarningSink } from "../../src/core/diagrams/errors";
import {
	dagreEngine,
	layoutGraph,
	resolveOverlaps,
	spacingFor,
	type EngineInput,
	type EngineOutput,
	type GraphSizes,
	type LayoutEngine,
} from "../../src/core/diagrams/layout/graph-layout";
import { OPTIMISTIC_PROBES, type Rect } from "../../src/core/diagrams/layout/types";
import { CLOUD_LIMITS, LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import type { DEdge, DNode, GraphModel } from "../../src/core/diagrams/model";
import { resolveStyle } from "../../src/core/diagrams/style";
import { center, fromMermaid, graphFixture, lay, paddingViolations, siblingOverlaps } from "./layout-helpers";

function err(fn: () => unknown): DiagramError {
	try {
		fn();
	} catch (e) {
		if (e instanceof DiagramError) return e;
		throw e;
	}
	throw new Error("expected a DiagramError");
}

function spy(inner: LayoutEngine = dagreEngine): LayoutEngine & { calls: EngineInput[] } {
	const calls: EngineInput[] = [];
	return {
		name: "spy",
		calls,
		layout(input: EngineInput): EngineOutput {
			calls.push(JSON.parse(JSON.stringify(input)));
			return inner.layout(input);
		},
	};
}

const CURATED = [
	"flowchart-shapes.mmd",
	"flowchart-edges.mmd",
	"flowchart-subgraphs.mmd",
	"flowchart-styles.mmd",
	"flowchart-long-labels.mmd",
	"flowchart-proto-ids.mmd",
	"state-full.mmd",
	"er-full.mmd",
	"graph-basic.json",
	"graph-groups.json",
];

function lcg(seed: number) {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return s / 4294967296;
	};
}

const mkNode = (id: string, group?: string): DNode => ({ id, label: { text: id }, shape: "rect", role: "node", style: {}, classes: [], line: 1, ...(group ? { group } : {}) });
const mkEdge = (i: number, from: string, to: string, extra: Partial<DEdge> = {}): DEdge => ({
	key: `e:${i}`,
	from,
	to,
	line: "solid",
	startCap: "NONE",
	endCap: "ARROW_LINES",
	minLength: 1,
	style: {},
	sourceLine: i + 1,
	...extra,
});

describe("layoutGraph: directions and structure", () => {
	it.each(["TB", "BT", "LR", "RL"] as const)("every forward edge goes the right way along the rank axis (%s)", (dir) => {
		const g = fromMermaid(`flowchart ${dir}\n  a --> b --> c --> d\n  b --> e --> d\n  a --> f`);
		const { layout } = lay(g);
		for (const e of g.edges) {
			const a = center(layout.nodes.get(e.from) as Rect);
			const b = center(layout.nodes.get(e.to) as Rect);
			if (dir === "TB") expect(b.y).toBeGreaterThan(a.y);
			if (dir === "BT") expect(b.y).toBeLessThan(a.y);
			if (dir === "LR") expect(b.x).toBeGreaterThan(a.x);
			if (dir === "RL") expect(b.x).toBeLessThan(a.x);
		}
	});

	it.each(CURATED)("no sibling overlap (gap ≥ 16) and padding holds: %s", (name) => {
		const g = graphFixture(name);
		const { layout } = lay(g);
		expect(siblingOverlaps(g, layout)).toEqual([]);
		expect(paddingViolations(g, layout)).toEqual([]);
		// Every node is positioned.
		for (const n of g.nodes) expect(layout.nodes.get(n.id)).toBeDefined();
	});

	it("an isolated subgraph uses its own direction", () => {
		const g = fromMermaid("flowchart TB\n  subgraph S\n    direction LR\n    a --> b --> c\n  end\n  x --> y");
		const { layout, warnings } = lay(g);
		const a = center(layout.nodes.get("a") as Rect);
		const b = center(layout.nodes.get("b") as Rect);
		const c = center(layout.nodes.get("c") as Rect);
		expect(b.x).toBeGreaterThan(a.x);
		expect(c.x).toBeGreaterThan(b.x);
		expect(a.y).toBeCloseTo(b.y, 0);
		expect(warnings.has("SUBGRAPH_DIRECTION_IGNORED")).toBe(false);
	});

	it("a non-isolated subgraph ignores its direction and warns", () => {
		const g = fromMermaid("flowchart TB\n  subgraph S\n    direction LR\n    a --> b\n  end\n  x --> a");
		const { layout, warnings } = lay(g);
		expect(warnings.get("SUBGRAPH_DIRECTION_IGNORED")?.examples).toEqual(["S (line 2)"]);
		const a = center(layout.nodes.get("a") as Rect);
		const b = center(layout.nodes.get("b") as Rect);
		expect(b.y).toBeGreaterThan(a.y);
	});

	it("edges to subgraphs don't crash, isolated or not", () => {
		const isolated = fromMermaid("flowchart TB\n  a --> S\n  subgraph S\n    s1 --> s2\n  end\n  S --> b");
		const r1 = lay(isolated);
		const byPair = new Map(r1.layout.edges.map((e) => [`${e.from}>${e.to}`, e]));
		expect(byPair.get("a>S")?.attachTo).toEqual({ id: "S", kind: "group" });
		expect(byPair.get("S>b")?.attachFrom).toEqual({ id: "S", kind: "group" });
		for (const e of r1.layout.edges) expect(e.route.length).toBeGreaterThan(1);
		// The section sits between a and b on the rank axis.
		const s = r1.layout.groups.get("S") as Rect;
		expect(s.y).toBeGreaterThan((r1.layout.nodes.get("a") as Rect).y);
		expect((r1.layout.nodes.get("b") as Rect).y).toBeGreaterThan(s.y + s.h - 1);
		const crossing = fromMermaid("flowchart TB\n  a --> S\n  subgraph S\n    s1 --> s2\n  end\n  s2 --> b\n  S --> T\n  subgraph T\n    t1\n  end");
		const r2 = lay(crossing);
		expect(siblingOverlaps(crossing, r2.layout)).toEqual([]);
		expect(r2.layout.edges.every((e) => e.skipped === undefined)).toBe(true);
	});

	it("attaches to the anchor node with CONNECT_TO_SECTION_FALLBACK when FigJam refuses sections", () => {
		const g = fromMermaid("flowchart TB\n  a --> S\n  subgraph S\n    s1 --> s2\n  end");
		const probes = { ...OPTIMISTIC_PROBES, connectToSection: { auto: false, side: false } };
		const { layout, warnings } = lay(g, { probes });
		expect(layout.edges[0].attachTo).toEqual({ id: "s1", kind: "node" });
		expect(warnings.has("CONNECT_TO_SECTION_FALLBACK")).toBe(true);
	});

	it("an empty subgraph still gets a section box", () => {
		const g = fromMermaid("flowchart TB\n  subgraph Empty\n  end\n  a --> Empty");
		const { layout } = lay(g);
		const r = layout.groups.get("Empty") as Rect;
		expect(r.w).toBeGreaterThanOrEqual(120);
		expect(r.h).toBeGreaterThanOrEqual(88);
	});
});

describe("layoutGraph: fallback, determinism, engine contract", () => {
	const crashOnCompound = (): LayoutEngine & { compoundCalls: number } => {
		const e = {
			name: "dagre-compound-crash",
			compoundCalls: 0,
			layout(input: EngineInput): EngineOutput {
				if (input.compound) {
					e.compoundCalls++;
					throw new Error("Not possible to find intersection inside of the rectangle");
				}
				return dagreEngine.layout(input);
			},
		};
		return e;
	};

	it("compound-crash.json falls back to nested boxes with LAYOUT_FALLBACK and no overlaps", () => {
		const g = graphFixture("compound-crash.json");
		expect(g.nodes).toHaveLength(200);
		expect(g.groups).toHaveLength(10);
		const engine = crashOnCompound();
		const { layout, warnings } = lay(g, { engine });
		expect(engine.compoundCalls).toBe(1);
		expect(layout.fallback).toBe("nested-boxes");
		expect(warnings.has("LAYOUT_FALLBACK")).toBe(true);
		expect(siblingOverlaps(g, layout)).toEqual([]);
		expect(paddingViolations(g, layout)).toEqual([]);
	});

	it("compound-crash.json lays out cleanly with the real engine too", () => {
		const g = graphFixture("compound-crash.json");
		const { layout } = lay(g);
		expect(siblingOverlaps(g, layout)).toEqual([]);
		expect(paddingViolations(g, layout)).toEqual([]);
	});

	it("returns LAYOUT_FAILED when the flat layout throws as well", () => {
		const g = fromMermaid("flowchart TB\n  a --> b");
		const broken: LayoutEngine = {
			name: "broken",
			layout() {
				throw new Error("boom");
			},
		};
		const e = err(() => lay(g, { engine: broken }));
		expect(e.code).toBe("LAYOUT_FAILED");
		expect(e.message).toContain("boom");
	});

	it("is deterministic", () => {
		const g1 = graphFixture("flowchart-subgraphs.mmd");
		const g2 = graphFixture("flowchart-subgraphs.mmd");
		const a = lay(g1).layout;
		const b = lay(g2).layout;
		expect([...a.nodes]).toEqual([...b.nodes]);
		expect([...a.groups]).toEqual([...b.groups]);
		expect(a.edges.map((e) => [e.key, e.fromMagnet, e.toMagnet, e.route])).toEqual(b.edges.map((e) => [e.key, e.fromMagnet, e.toMagnet, e.route]));
		expect(a.size).toEqual(b.size);
	});

	it("respects minLength", () => {
		const g = fromMermaid("flowchart TB\n  a --> b\n  a ----> c");
		expect(g.edges[1].minLength).toBe(3);
		const s = spy();
		const { layout } = lay(g, { engine: s });
		expect(s.calls[0].edges.map((e) => e.minlen)).toEqual([1, 3]);
		const a = layout.nodes.get("a") as Rect;
		const c = layout.nodes.get("c") as Rect;
		const ranksep = spacingFor("normal", "TB").ranksep;
		expect(c.y - (a.y + a.h)).toBeGreaterThan(2 * ranksep);
	});

	it("invisible edges shape the layout but produce no connector", () => {
		const g = fromMermaid("flowchart LR\n  a ~~~ b");
		const s = spy();
		const { layout } = lay(g, { engine: s });
		expect(s.calls[0].edges).toHaveLength(1);
		expect(center(layout.nodes.get("b") as Rect).x).toBeGreaterThan(center(layout.nodes.get("a") as Rect).x);
		expect(layout.edges[0]).toMatchObject({ invisible: true, skipped: "invisible", route: [] });
		expect(layout.magnetEdges).toHaveLength(0);
	});

	it("dagre receives only v<n>/c<n> node ids and e<n> edge names", () => {
		const g = graphFixture("flowchart-proto-ids.mmd");
		const s = spy();
		lay(g, { engine: s });
		const g2 = graphFixture("flowchart-subgraphs.mmd");
		lay(g2, { engine: s });
		expect(s.calls.length).toBeGreaterThan(2);
		for (const call of s.calls) {
			for (const n of call.nodes) {
				expect(n.id).toMatch(n.cluster ? /^c\d+$/ : /^v\d+$/);
				if (n.parent !== undefined) expect(n.parent).toMatch(/^c\d+$/);
			}
			for (const e of call.edges) {
				expect(e.name).toMatch(/^e\d+$/);
				expect(e.v).toMatch(/^v\d+$/);
				expect(e.w).toMatch(/^v\d+$/);
			}
		}
	});

	it("prototype-named ids lay out with every node present and positioned", () => {
		const g = graphFixture("flowchart-proto-ids.mmd");
		const ids = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf", "x"];
		const { layout } = lay(g);
		for (const id of ids) {
			const r = layout.nodes.get(id);
			expect(r).toBeDefined();
			expect(Number.isFinite((r as Rect).x)).toBe(true);
		}
		expect(layout.groups.get("prototype")).toBeDefined();
		expect(siblingOverlaps(g, layout)).toEqual([]);
	});

	it("keeps parallel edges (multigraph) and routes both", () => {
		const g = fromMermaid("flowchart TB\n  a --> b\n  a --> b");
		const s = spy();
		const { layout } = lay(g, { engine: s });
		expect(s.calls[0].edges).toHaveLength(2);
		expect(new Set(s.calls[0].edges.map((e) => e.name)).size).toBe(2);
		expect(layout.edges).toHaveLength(2);
		for (const e of layout.edges) expect(e.route.length).toBeGreaterThan(1);
	});
});

describe("layoutGraph: density budget", () => {
	it("dense-500x1000.json is rejected (layeredSize) without calling the engine", () => {
		const g = graphFixture("dense-500x1000.json");
		const s = spy();
		const e = err(() => lay(g, { engine: s }));
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.details).toMatchObject({ limit: "layeredSize" });
		expect(s.calls).toHaveLength(0);
	});

	it("Cloud rejects at a lower size; a 250-node tree-like graph passes Cloud", () => {
		const r = lcg(5);
		const nodes = Array.from({ length: 300 }, (_, i) => mkNode(`n${i}`));
		const edges: DEdge[] = [];
		for (let k = 0; k < 500; k++) {
			const a = Math.floor(r() * 300);
			let b = Math.floor(r() * 300);
			if (a === b) b = (b + 1) % 300;
			edges.push(mkEdge(k, `n${a}`, `n${b}`));
		}
		const mid: GraphModel = { kind: "graph", direction: "TB", directionExplicit: false, nodes, edges, groups: [] };
		const s = spy();
		const e = err(() => lay(mid, { engine: s, limits: CLOUD_LIMITS }));
		expect(e.details).toMatchObject({ limit: "layeredSize", max: 5000 });
		expect(s.calls).toHaveLength(0);

		const t = lcg(9);
		const tn = Array.from({ length: 250 }, (_, i) => mkNode(`t${i}`));
		const te: DEdge[] = [];
		for (let i = 1; i < 250; i++) te.push(mkEdge(i - 1, `t${Math.floor(t() * i)}`, `t${i}`));
		for (let k = 0; k < 40; k++) te.push(mkEdge(249 + k, `t${Math.floor(t() * 250)}`, `t${Math.floor(t() * 250)}`));
		const tree: GraphModel = { kind: "graph", direction: "TB", directionExplicit: false, nodes: tn, edges: te, groups: [] };
		const ok = lay(tree, { limits: CLOUD_LIMITS }).layout;
		expect(ok.layeredSize).toBeLessThanOrEqual(5000);
		expect(ok.nodes.size).toBe(250);
	});
});

describe("layoutGraph: refinement", () => {
	/** Places engine nodes on a fixed grid (index → column, two ranks), ignoring minlen, so collisions are certain. */
	const gridEngine = (): LayoutEngine & { calls: EngineInput[] } => {
		const calls: EngineInput[] = [];
		return {
			name: "grid",
			calls,
			layout(input) {
				calls.push(JSON.parse(JSON.stringify(input)));
				const centers = new Map<string, { x: number; y: number }>();
				input.nodes.forEach((n, i) => {
					if (!n.cluster) centers.set(n.id, { x: Math.floor(i / 2) * 400, y: (i % 2) * 200 });
				});
				return { centers };
			},
		};
	};
	const twoEdges = (): GraphModel => ({
		kind: "graph",
		direction: "TB",
		directionExplicit: false,
		nodes: [mkNode("a"), mkNode("b"), mkNode("c"), mkNode("d")],
		edges: [mkEdge(0, "a", "b", { label: { text: "first" } }), mkEdge(1, "c", "d", { label: { text: "second" } })],
		groups: [],
	});
	// Labels far wider than the gap between columns overlap a node on every candidate route.
	const sizes = (): GraphSizes => ({
		nodes: new Map(["a", "b", "c", "d"].map((id) => [id, { w: 120, h: 56 }])),
		edgeLabels: new Map([
			["e:0", { w: 900, h: 300 }],
			["e:1", { w: 900, h: 300 }],
		]),
	});

	it("re-runs layout at most once, with minlen 2 on the colliding single-rank edges", () => {
		const engine = gridEngine();
		const layout = layoutGraph(twoEdges(), sizes(), resolveStyle(undefined, "graph"), { limits: LOCAL_LIMITS, engine, warnings: new WarningSink() });
		expect(engine.calls).toHaveLength(2);
		expect(layout.refined).toBe(true);
		expect(engine.calls[0].edges.map((e) => e.minlen)).toEqual([1, 1]);
		expect(engine.calls[1].edges.map((e) => e.minlen)).toEqual([2, 2]);
		expect(layout.engineCalls).toBe(2);
	});

	it("doesn't re-run above half the density budget", () => {
		const engine = gridEngine();
		const limits = { ...LOCAL_LIMITS, MAX_LAYERED_SIZE: 7 };
		const warnings = new WarningSink();
		const layout = layoutGraph(twoEdges(), sizes(), resolveStyle(undefined, "graph"), { limits, engine, warnings });
		expect(engine.calls).toHaveLength(1);
		expect(layout.refined).toBe(false);
		expect(layout.routeOverlaps).toBeGreaterThan(0);
		expect(warnings.get("ROUTE_OVERLAPS")?.count).toBe(layout.routeOverlaps);
	});
});

describe("layoutGraph: padding and output", () => {
	it("title padding only for container none", () => {
		const g = fromMermaid("flowchart TB\n  a --> b");
		const sectioned = lay(g, { container: "section", hasTitle: true }).layout;
		const none = lay(g, { container: "none", hasTitle: true }).layout;
		const untitled = lay(g, { container: "none", hasTitle: false }).layout;
		const minY = (l: typeof none) => Math.min(...[...l.nodes.values()].map((r) => r.y));
		expect(minY(sectioned)).toBe(64);
		expect(minY(none)).toBe(112);
		expect(minY(untitled)).toBe(64);
		expect(none.size.h - sectioned.size.h).toBe(48);
		const minX = Math.min(...[...sectioned.nodes.values()].map((r) => r.x));
		expect(minX).toBe(64);
	});

	it("rects are whole pixels and the size encloses everything with 64 px padding", () => {
		const g = graphFixture("flowchart-subgraphs.mmd");
		const { layout } = lay(g);
		const all = [...layout.nodes.values(), ...layout.groups.values()];
		for (const r of all) for (const v of [r.x, r.y, r.w, r.h]) expect(Number.isInteger(v)).toBe(true);
		expect(Math.max(...all.map((r) => r.x + r.w))).toBe(layout.size.w - 64);
		expect(Math.max(...all.map((r) => r.y + r.h))).toBe(layout.size.h - 64);
	});
});

describe("resolveOverlaps", () => {
	it("pushes items in a different rank band along the rank axis, and same-band items across", () => {
		const rects: Rect[] = [
			{ x: 0, y: 0, w: 100, h: 100 },
			{ x: 50, y: 90, w: 100, h: 50 }, // overlaps the first from below (different band)
			{ x: 90, y: 0, w: 100, h: 100 }, // overlaps the first side by side (same band)
		];
		const items = rects.map((r, i) => ({ i, r: { ...r } }));
		const shifts = resolveOverlaps(
			items,
			(it) => it.r,
			(it, dx, dy) => {
				it.r = { ...it.r, x: it.r.x + dx, y: it.r.y + dy };
			},
			"TB",
		);
		expect(shifts).toBeGreaterThan(0);
		for (let a = 0; a < items.length; a++) {
			for (let b = a + 1; b < items.length; b++) {
				const A = items[a].r;
				const B = items[b].r;
				const clear = Math.max(B.x - (A.x + A.w), A.x - (B.x + B.w)) >= 24 || Math.max(B.y - (A.y + A.h), A.y - (B.y + B.h)) >= 24;
				expect(clear).toBe(true);
			}
		}
	});
});
