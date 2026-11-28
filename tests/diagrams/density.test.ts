import { readFileSync } from "fs";
import { join } from "path";
import { DiagramError } from "../../src/core/diagrams/errors";
import { graphFromJson } from "../../src/core/diagrams/json-graph";
import { checkDensity, edgeBackstop, estimateLayeredSize, flattenForDensity, layeredSizeEstimate } from "../../src/core/diagrams/layout/density";
import { CLOUD_LIMITS, LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import type { DEdge, DNode, GraphModel } from "../../src/core/diagrams/model";

const FIX = join(__dirname, "..", "fixtures", "diagrams");

function err(fn: () => unknown): DiagramError {
	try {
		fn();
	} catch (e) {
		if (e instanceof DiagramError) return e;
		throw e;
	}
	throw new Error("expected a DiagramError");
}

const node = (id: string, group?: string): DNode => ({ id, label: { text: id }, shape: "rect", role: "node", style: {}, classes: [], line: 1, ...(group ? { group } : {}) });
const edge = (i: number, from: string, to: string, minLength = 1): DEdge => ({
	key: `e:${i}`,
	from,
	to,
	line: "solid",
	startCap: "NONE",
	endCap: "ARROW_LINES",
	minLength,
	style: {},
	sourceLine: 1,
});
function graph(nodes: string[], pairs: Array<[string, string, number?]>, groups: GraphModel["groups"] = []): GraphModel {
	return { kind: "graph", direction: "TB", directionExplicit: false, nodes: nodes.map((n) => node(n)), edges: pairs.map(([a, b, m], i) => edge(i, a, b, m)), groups };
}

/** The LCG the spec's benchmark fixtures were generated with (verified: tree rows reproduce the §13.1 numbers exactly). */
function lcg(seed: number) {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return s / 4294967296;
	};
}
function treeEdges(n: number, cross: number, seed: number) {
	const r = lcg(seed);
	const edges: Array<{ from: number; to: number; minlen: number }> = [];
	for (let i = 1; i < n; i++) edges.push({ from: Math.floor(r() * i), to: i, minlen: 1 });
	for (let k = 0; k < cross; k++) {
		const a = Math.floor(r() * n);
		let b = Math.floor(r() * n);
		if (a === b) b = (b + 1) % n;
		edges.push({ from: a, to: b, minlen: 1 });
	}
	return edges;
}
function randomEdges(n: number, m: number, seed: number) {
	const r = lcg(seed);
	const edges: Array<{ from: number; to: number; minlen: number }> = [];
	for (let k = 0; k < m; k++) {
		const a = Math.floor(r() * n);
		let b = Math.floor(r() * n);
		if (a === b) b = (b + 1) % n;
		edges.push({ from: a, to: b, minlen: 1 });
	}
	return edges;
}

describe("layeredSizeEstimate", () => {
	it("equals the node count for a chain", () => {
		const g = graph(["a", "b", "c", "d"], [
			["a", "b"],
			["b", "c"],
			["c", "d"],
		]);
		const est = layeredSizeEstimate(g);
		expect(est.layeredSize).toBe(4);
		expect(est.dummies).toBe(0);
		expect(est.ranks).toBe(4);
	});

	it("counts one dummy per skipped rank for long edges", () => {
		const g = graph(["a", "b", "c", "d"], [
			["a", "b"],
			["b", "c"],
			["c", "d"],
			["a", "d"],
		]);
		expect(layeredSizeEstimate(g).dummies).toBe(2);
		expect(layeredSizeEstimate(g).layeredSize).toBe(6);
	});

	it("honors minLength when ranking", () => {
		const g = graph(["a", "b"], [["a", "b", 4]]);
		const est = layeredSizeEstimate(g);
		expect(est.ranks).toBe(5);
		expect(est.dummies).toBe(3);
	});

	it("orients cycles instead of looping, and ignores self-loops", () => {
		const g = graph(["a", "b", "c"], [
			["a", "b"],
			["b", "c"],
			["c", "a"],
			["b", "b"],
		]);
		const est = layeredSizeEstimate(g);
		// c → a is reversed to a → c (span 2, one dummy).
		expect(est.layeredSize).toBe(4);
		expect(est.edges).toBe(4);
	});

	it("counts parallel edges separately", () => {
		const g = graph(["a", "b", "c"], [
			["a", "b"],
			["b", "c"],
			["a", "c"],
			["a", "c"],
		]);
		expect(layeredSizeEstimate(g).dummies).toBe(2);
	});

	it("redirects edges to groups to their anchors and excludes notes", () => {
		const g = graph(["a", "b", "c"], [["a", "G"]], [{ id: "G", label: { text: "G" }, style: {}, role: "subgraph", line: 1 }]);
		g.nodes[1].group = "G";
		g.nodes[2].group = "G";
		g.nodes.push({ ...node("n"), role: "note", noteFor: { target: "a", side: "left" } });
		g.edges.push({ ...edge(1, "n", "a"), isNoteLink: true });
		const flat = flattenForDensity(g);
		expect(flat.n).toBe(3);
		expect(flat.edges).toEqual([{ from: 0, to: 1, minlen: 1 }]);
	});

	it("treats prototype-named ids as ordinary ids", () => {
		const ids = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"];
		const g = graph(ids, [
			["__proto__", "constructor"],
			["constructor", "toString"],
			["toString", "hasOwnProperty"],
			["hasOwnProperty", "valueOf"],
		]);
		expect(layeredSizeEstimate(g).layeredSize).toBe(5);
	});

	it("runs linearly: a 10,000-edge input finishes under 1,000 ms", () => {
		const n = 5000;
		const edges = randomEdges(n, 10_000, 3);
		const t0 = Date.now();
		const est = estimateLayeredSize({ n, edges });
		expect(Date.now() - t0).toBeLessThan(1000);
		expect(est.edges).toBe(10_000);
	});

	it("handles a 20,000-node chain without recursion", () => {
		const n = 20_000;
		const edges = Array.from({ length: n - 1 }, (_, i) => ({ from: i, to: i + 1, minlen: 1 }));
		expect(estimateLayeredSize({ n, edges }).ranks).toBe(n);
	});

	/**
	 * §13.1 calibration table. The fixtures are regenerated with the spec's LCG:
	 * tree rows reproduce the recorded values exactly; random rows used other
	 * seeds in the spec's runs, so they are compared within ±25% (this guards
	 * accidental algorithm changes, not dagre timings, which perf.test.ts covers).
	 */
	it.each([
		["tree + 200 cross, 500/700", 500, () => treeEdges(500, 201, 7), 3818],
		["tree + 300 cross, 500/800", 500, () => treeEdges(500, 301, 7), 6773],
		["tree, 400/500", 400, () => treeEdges(400, 101, 7), 1348],
		["random, 500/600", 500, () => randomEdges(500, 600, 7), 3713],
		["random, 200/500", 200, () => randomEdges(200, 500, 7), 10171],
		["random, 400/700", 400, () => randomEdges(400, 700, 7), 17464],
		["random, 350/650", 350, () => randomEdges(350, 650, 7), 16085],
		["random, 150/450", 150, () => randomEdges(150, 450, 7), 11050],
		["random, 250/600", 250, () => randomEdges(250, 600, 7), 13272],
		["random, 400/800", 400, () => randomEdges(400, 800, 7), 26444],
		["random, 500/1,000", 500, () => randomEdges(500, 1000, 7), 33113],
	])("calibration: %s estimate is within ±25%% of the recorded %#", (_name, n, mk, recorded) => {
		const est = estimateLayeredSize({ n, edges: mk() });
		expect(est.layeredSize).toBeGreaterThanOrEqual(recorded * 0.75);
		expect(est.layeredSize).toBeLessThanOrEqual(recorded * 1.25);
	});

	it("reproduces the spec's tree rows exactly", () => {
		expect(estimateLayeredSize({ n: 500, edges: treeEdges(500, 201, 7) }).layeredSize).toBe(3818);
		expect(estimateLayeredSize({ n: 500, edges: treeEdges(500, 301, 7) }).layeredSize).toBe(6773);
		expect(estimateLayeredSize({ n: 400, edges: treeEdges(400, 101, 7) }).layeredSize).toBe(1348);
	});
});

describe("checkDensity", () => {
	const dense = (): GraphModel => {
		const m = graphFromJson(JSON.parse(readFileSync(join(FIX, "dense-500x1000.json"), "utf8")), LOCAL_LIMITS);
		if (m.kind === "sequence" || m.kind === "gantt") throw new Error("not a graph");
		return m.graph;
	};

	it("rejects dense-500x1000.json on layered size with the density hint", () => {
		const e = err(() => checkDensity(dense(), LOCAL_LIMITS));
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.details).toMatchObject({ limit: "layeredSize", max: 10_000 });
		expect((e.details as { value: number }).value).toBeGreaterThan(10_000);
		expect(e.message).toMatch(/too dense for automatic layout \(layered size [\d,]+; the limit is 10,000\)/);
		expect(e.hint).toBe("This graph is too dense for automatic layout. Split it into smaller diagrams or remove cross-links.");
	});

	it("uses the lower Cloud budget", () => {
		const g = graph(
			Array.from({ length: 300 }, (_, i) => `n${i}`),
			randomEdges(300, 500, 11).map((e) => [`n${e.from}`, `n${e.to}`] as [string, string]),
		);
		const est = layeredSizeEstimate(g);
		expect(est.layeredSize).toBeGreaterThan(CLOUD_LIMITS.MAX_LAYERED_SIZE);
		expect(est.layeredSize).toBeLessThanOrEqual(LOCAL_LIMITS.MAX_LAYERED_SIZE);
		expect(() => checkDensity(g, LOCAL_LIMITS)).not.toThrow();
		expect(err(() => checkDensity(g, CLOUD_LIMITS)).details).toMatchObject({ limit: "layeredSize", max: 5000, mode: "cloud" });
	});

	it("applies the edge backstop (edges ≤ 2.5 × nodes + 100)", () => {
		expect(edgeBackstop(10, LOCAL_LIMITS)).toBe(125);
		const nodes = Array.from({ length: 10 }, (_, i) => `n${i}`);
		const pairs: Array<[string, string]> = [];
		for (let k = 0; k < 126; k++) pairs.push([`n${k % 10}`, `n${(k + 1) % 10}`]);
		const e = err(() => checkDensity(graph(nodes, pairs), LOCAL_LIMITS));
		expect(e.details).toMatchObject({ limit: "edgeDensity", value: 126, max: 125 });
	});
});
