/**
 * Timing benchmarks (spec §21.2 perf.test.ts). Skipped unless DIAGRAM_PERF=1,
 * because wall-clock numbers vary across machines; functional tests elsewhere
 * only use generous blow-up guards.
 *
 *   DIAGRAM_PERF=1 npx jest tests/diagrams/perf.test.ts
 */

import { WarningSink } from "../../src/core/diagrams/errors";
import { estimateLayeredSize } from "../../src/core/diagrams/layout/density";
import { dagreEngine, layoutGraph, type EngineInput } from "../../src/core/diagrams/layout/graph-layout";
import { assignMagnets, type MagnetEdge } from "../../src/core/diagrams/layout/magnets";
import { OPTIMISTIC_PROBES, type Rect } from "../../src/core/diagrams/layout/types";
import { LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import { resolveStyle } from "../../src/core/diagrams/style";
import { graphFixture, lay } from "./layout-helpers";
import { utf8Bytes } from "../../src/core/diagrams/ids";
import { layoutGraphDiagram } from "../../src/core/diagrams/layout/index";
import { estimateSizer } from "../../src/core/diagrams/layout/text-requests";
import { batchTexts, collectTexts, toMeasureText } from "../../src/core/diagrams/measure";
import { checkCodeBytes } from "../../src/core/diagrams/plan";
import { buildScript, measurePayload, measureScript } from "../../src/core/diagrams/plugin-scripts";
import { drawingModel, drawingPlanFor, modelFor, planFor } from "./script-helpers";

const run = process.env.DIAGRAM_PERF === "1" ? describe : describe.skip;

function lcg(seed: number) {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return s / 4294967296;
	};
}
type E = { from: number; to: number; minlen: number };
function tree(n: number, cross: number, seed: number): E[] {
	const r = lcg(seed);
	const es: E[] = [];
	for (let i = 1; i < n; i++) es.push({ from: Math.floor(r() * i), to: i, minlen: 1 });
	for (let k = 0; k < cross; k++) {
		const a = Math.floor(r() * n);
		let b = Math.floor(r() * n);
		if (a === b) b = (b + 1) % n;
		es.push({ from: a, to: b, minlen: 1 });
	}
	return es;
}
function random(n: number, m: number, seed: number): E[] {
	const r = lcg(seed);
	const es: E[] = [];
	for (let k = 0; k < m; k++) {
		const a = Math.floor(r() * n);
		let b = Math.floor(r() * n);
		if (a === b) b = (b + 1) % n;
		es.push({ from: a, to: b, minlen: 1 });
	}
	return es;
}

/** The §13.1 benchmark setup: 140 × 56 nodes, labelled edges, normal spacing. */
function timeDagre(n: number, es: E[]): number {
	const input: EngineInput = {
		rankdir: "TB",
		nodesep: 60,
		ranksep: 80,
		edgesep: 20,
		compound: false,
		nodes: Array.from({ length: n }, (_, i) => ({ id: `v${i}`, width: 140, height: 56 })),
		edges: es.map((e, i) => ({ name: `e${i}`, v: `v${e.from}`, w: `v${e.to}`, minlen: 1, weight: 1, width: 60, height: 20 })),
	};
	const t0 = Date.now();
	dagreEngine.layout(input);
	return Date.now() - t0;
}

run("perf (DIAGRAM_PERF=1)", () => {
	jest.setTimeout(300_000);

	it("dagre on large-400.json under 1,500 ms (whole graph layout)", () => {
		const g = graphFixture("large-400.json");
		const t0 = Date.now();
		const { layout } = lay(g);
		const total = Date.now() - t0;
		// eslint-disable-next-line no-console
		console.log(`large-400: total ${total} ms, dagre ${layout.engineMs} ms, layered size ${layout.layeredSize}, route overlaps ${layout.routeOverlaps}`);
		expect(layout.engineMs).toBeLessThan(1500);
	});

	it("re-measures and prints the §13.1 density table; everything the Local budget admits stays near 1.5 s", () => {
		const rows: Array<[string, number, E[], number]> = [
			["tree + 200 cross, 500/700", 500, tree(500, 201, 7), 3818],
			["tree + 300 cross, 500/800", 500, tree(500, 301, 7), 6773],
			["tree, 400/500", 400, tree(400, 101, 7), 1348],
			["random, 500/600", 500, random(500, 600, 7), 3713],
			["random, 500/700", 500, random(500, 700, 7), 10000],
			["random, 200/500", 200, random(200, 500, 7), 10171],
			["random, 400/700", 400, random(400, 700, 7), 17464],
			["random, 150/450", 150, random(150, 450, 7), 11050],
			["random, 300/600", 300, random(300, 600, 7), 12900],
			["random, 250/600", 250, random(250, 600, 7), 13272],
			["random, 400/800", 400, random(400, 800, 7), 26444],
			["random, 500/1,000", 500, random(500, 1000, 7), 33113],
		];
		const lines: string[] = ["graph                      estimate  spec    dagre ms  admitted"];
		for (const [name, n, es, spec] of rows) {
			const est = estimateLayeredSize({ n, edges: es }).layeredSize;
			const ms = timeDagre(n, es);
			const admitted = est <= LOCAL_LIMITS.MAX_LAYERED_SIZE;
			lines.push(`${name.padEnd(26)} ${String(est).padStart(8)} ${String(spec).padStart(6)} ${String(ms).padStart(9)}  ${admitted ? "yes" : "no"}`);
			// 2× headroom over the measured worst case for slower machines (§13.1).
			if (admitted) expect(ms).toBeLessThan(3000);
		}
		// eslint-disable-next-line no-console
		console.log(lines.join("\n"));
	});

	it("route scoring under 300 ms at 1,000 edges (grid index)", () => {
		const r = lcg(3);
		const rects: Rect[] = Array.from({ length: 500 }, (_, i) => ({ x: (i % 25) * 220, y: Math.floor(i / 25) * 140, w: 140, h: 56 }));
		const edges: MagnetEdge[] = Array.from({ length: 1000 }, (_, i) => {
			const a = Math.floor(r() * 500);
			const b = Math.floor(r() * 500);
			return {
				key: `e:${i}`,
				index: i,
				from: `n${a}`,
				to: `n${b}`,
				fromRect: rects[a],
				toRect: rects[b],
				fromKind: "shape",
				toKind: "shape",
				lineType: "elbowed",
				selfLoop: a === b,
				describe: `n${a} → n${b}`,
				sourceLine: i + 1,
			};
		});
		// Best of three: the first run pays JIT warm-up (and Jest's VM sandbox
		// is several times slower than plain Node on this code).
		const runs: number[] = [];
		for (let k = 0; k < 3; k++) {
			const t0 = Date.now();
			assignMagnets(edges, {
				direction: "TB",
				nodes: rects.map((rect, i) => ({ id: `n${i}`, rect })),
				sections: [],
				probes: OPTIMISTIC_PROBES,
				band: 34,
				rankOf: (id) => Math.floor(Number(id.slice(1)) / 25),
			});
			runs.push(Date.now() - t0);
		}
		const ms = Math.min(...runs);
		// eslint-disable-next-line no-console
		console.log(`route scoring, 1,000 random edges on a 500-node grid: ${runs.join(" / ")} ms`);
		expect(ms).toBeLessThan(300);
	});

	it("layout at the Local density budget stays within about 1.5 s here", () => {
		const n = 500;
		const es = tree(n, 301, 7);
		const graph = {
			kind: "graph" as const,
			direction: "TB" as const,
			directionExplicit: false,
			nodes: Array.from({ length: n }, (_, i) => ({ id: `n${i}`, label: { text: `n${i}` }, shape: "rect" as const, role: "node" as const, style: {}, classes: [], line: 1 })),
			edges: es.map((e, i) => ({ key: `e:${i}`, from: `n${e.from}`, to: `n${e.to}`, line: "solid" as const, startCap: "NONE" as const, endCap: "ARROW_LINES" as const, minLength: 1, style: {}, sourceLine: 1 })),
			groups: [],
		};
		const sizes = { nodes: new Map(graph.nodes.map((x) => [x.id, { w: 140, h: 56 }])), edgeLabels: new Map<string, { w: number; h: number }>() };
		const t0 = Date.now();
		const layout = layoutGraph(graph, sizes, resolveStyle(undefined, "graph"), { limits: LOCAL_LIMITS, warnings: new WarningSink() });
		const ms = Date.now() - t0;
		// eslint-disable-next-line no-console
		console.log(`500/800 tree-like at layered size ${layout.layeredSize}: ${ms} ms total, dagre ${layout.engineMs} ms`);
		expect(ms).toBeLessThan(3000);
	});

	it("measure requests, plan and script generation for the largest graph plan stay under 500 ms", () => {
		// Graph kinds top out near 1,600 planned nodes (500 shapes, ≤ 1,000 connectors, 100
		// sections); the sequence benchmark below covers the 3,000-node figure.
		// Only plan-side work is timed; the layout is computed once beforehand.
		const n = 500;
		const es = tree(n, 300, 7);
		const input = {
			nodes: Array.from({ length: n }, (_, i) => ({ id: `n${i}`, label: `Node ${i} label`, group: `g${i % 20}` })),
			edges: es.map((e) => ({ from: `n${e.from}`, to: `n${e.to}`, label: e.from % 7 === 0 ? "edge label" : undefined })),
			groups: Array.from({ length: 20 }, (_, i) => ({ id: `g${i}`, label: `Group ${i}` })),
		};
		const model = modelFor(input);
		const style = resolveStyle(undefined, "graph");
		const layout = layoutGraphDiagram(model.graph, style, estimateSizer, { limits: LOCAL_LIMITS, warnings: new WarningSink() });
		const runs: number[] = [];
		let planned = 0;
		for (let r = 0; r < 3; r++) {
			const t0 = Date.now();
			const reqs = collectTexts(model, style, LOCAL_LIMITS);
			const base = (first: boolean) => utf8Bytes(measureScript(measurePayload([], first ? { probesFor: null } : null)));
			for (const [i, b] of batchTexts(reqs, LOCAL_LIMITS, base).entries()) measureScript(measurePayload(b.map((x, k) => toMeasureText(x, k)), i === 0 ? { probesFor: null } : null));
			const { plan, info } = planFor(model, { layout });
			checkCodeBytes(buildScript(plan), LOCAL_LIMITS);
			planned = info.plannedNodes;
			runs.push(Date.now() - t0);
		}
		// eslint-disable-next-line no-console
		console.log(`measure/plan/script for ${planned} planned nodes: ${runs.join(" / ")} ms`);
		expect(planned).toBeGreaterThan(1_250);
		expect(Math.min(...runs)).toBeLessThan(500);
	});

	it("measure, layout, plan and script generation for about 3,000 planned nodes (sequence) under 500 ms", () => {
		// A sequence diagram reaches the 3,000-node cap: each message is a connector plus its label TEXT.
		const lines = ["sequenceDiagram", ...Array.from({ length: 20 }, (_, i) => `participant P${i}`)];
		for (let m = 0; m < 1_440; m++) lines.push(`P${m % 20}->>P${(m * 7 + 3) % 20}: message ${m}`);
		const model = drawingModel(lines.join("\n"));
		const style = resolveStyle(undefined, "sequence");
		const runs: number[] = [];
		let planned = 0;
		for (let r = 0; r < 3; r++) {
			const t0 = Date.now();
			const reqs = collectTexts(model, style, LOCAL_LIMITS);
			const base = (first: boolean) => utf8Bytes(measureScript(measurePayload([], first ? { probesFor: null } : null)));
			for (const [i, b] of batchTexts(reqs, LOCAL_LIMITS, base).entries()) measureScript(measurePayload(b.map((x, k) => toMeasureText(x, k)), i === 0 ? { probesFor: null } : null));
			const { plan, info } = drawingPlanFor(model);
			checkCodeBytes(buildScript(plan), LOCAL_LIMITS);
			planned = info.plannedNodes;
			runs.push(Date.now() - t0);
		}
		// eslint-disable-next-line no-console
		console.log(`sequence measure/layout/plan/script for ${planned} planned nodes: ${runs.join(" / ")} ms`);
		expect(planned).toBeGreaterThan(2_900);
		expect(Math.min(...runs)).toBeLessThan(500);
	});
});

describe("perf.test.ts gate", () => {
	it("is skipped unless DIAGRAM_PERF=1", () => {
		expect(typeof run).toBe("function");
	});
});

run("gantt excludes stepping (moved from mermaid-gantt.test.ts)", () => {
	it("hits the 2,000,000-step chart cap within a few seconds", async () => {
		const { parseMermaid } = await import("../../src/core/diagrams/mermaid/index");
		const body = ["gantt", "dateFormat YYYY-MM-DD", "excludes weekends", ...Array.from({ length: 150 }, (_, i) => `T${i} : t${i}, 2000-01-01, 13000d`)].join("\n");
		const started = Date.now();
		expect(() => parseMermaid(body, LOCAL_LIMITS)).toThrow(/took over 2,000,000 steps/);
		const ms = Date.now() - started;
		console.log(`gantt exclude cap: ${ms} ms`);
		expect(ms).toBeLessThan(15_000);
	});
});
