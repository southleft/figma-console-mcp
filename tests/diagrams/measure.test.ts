/**
 * Measure requests (spec §12.1): the keys collectTexts produces are exactly
 * the ones layout asks a sizer for, so measured results replace every estimate.
 */

import { layoutGraphDiagram } from "../../src/core/diagrams/layout/index";
import type { TextRequest } from "../../src/core/diagrams/layout/text-requests";
import { estimateSizer } from "../../src/core/diagrams/layout/text-requests";
import { OPTIMISTIC_PROBES } from "../../src/core/diagrams/layout/types";
import { CLOUD_LIMITS, LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import { collectTexts, measureTimeoutMs, titleRequest, toMeasureText, toMetrics } from "../../src/core/diagrams/measure";
import { measurePayload, measureScript } from "../../src/core/diagrams/plugin-scripts";
import { FakeFigJam } from "./fake-figjam";
import { resolveStyle } from "../../src/core/diagrams/style";
import { layoutGantt } from "../../src/core/diagrams/layout/gantt-layout";
import { layoutSequence } from "../../src/core/diagrams/layout/sequence-layout";
import { DRAWING_FIXTURES, drawingFixture, fixtureModel, GRAPH_FIXTURES, modelFor } from "./script-helpers";

/** Every request the layout makes, through a recording sizer. */
function asked(name: string, probes = OPTIMISTIC_PROBES, entityStyle?: "table" | "shape"): Set<string> {
	const model = fixtureModel(name);
	const keys = new Set<string>();
	const sizer = (r: TextRequest) => {
		if (r.text) keys.add(r.key);
		return estimateSizer(r);
	};
	layoutGraphDiagram(model.graph, resolveStyle(undefined, model.kind), sizer, { limits: LOCAL_LIMITS, probes, entityStyle });
	return keys;
}

describe("collectTexts", () => {
	it.each(DRAWING_FIXTURES)("covers exactly the texts the sequence / gantt layout sizes (%s)", (name) => {
		const model = drawingFixture(name);
		const style = resolveStyle(undefined, model.kind);
		const reqs = collectTexts(model, style, LOCAL_LIMITS, { pixelsPerDay: 30 });
		const keys = new Set(reqs.map((r) => r.key));
		expect(keys.size).toBe(reqs.length);
		const seen = new Set<string>();
		const sizer = (r: TextRequest) => {
			if (r.text) seen.add(r.key);
			return estimateSizer(r);
		};
		if (model.kind === "sequence") layoutSequence(model.seq, style, sizer, {});
		else layoutGantt(model.gantt, style, sizer, { limits: LOCAL_LIMITS, pixelsPerDay: 30, todayMs: 0, showDependencies: true });
		expect([...seen].filter((k) => !keys.has(k))).toEqual([]);
		expect(seen.size).toBeGreaterThan(0);
	});

	it.each(GRAPH_FIXTURES)("covers exactly the texts the layout sizes (%s)", (name) => {
		const model = fixtureModel(name);
		const reqs = collectTexts(model, resolveStyle(undefined, model.kind), LOCAL_LIMITS);
		const keys = new Set(reqs.map((r) => r.key));
		expect(keys.size).toBe(reqs.length);
		expect([...asked(name)].filter((k) => !keys.has(k))).toEqual([]);
		expect(reqs.every((r) => r.text.length > 0)).toBe(true);
	});

	it("follows the probes for ER entities: table cells, or shape labels when tables are refused", () => {
		const model = fixtureModel("er-full.mmd");
		const style = resolveStyle(undefined, "er");
		const tables = collectTexts(model, style, LOCAL_LIMITS);
		const refused = { ...OPTIMISTIC_PROBES, connectToTable: { auto: false, side: false } };
		const shapes = collectTexts(model, style, LOCAL_LIMITS, { probes: refused });
		expect(tables.some((r) => r.text === "customer_id" && r.fontSize === 14)).toBe(true);
		expect(shapes.some((r) => r.text.startsWith("CUSTOMER\n"))).toBe(true);
		expect([...asked("er-full.mmd", refused)].filter((k) => !shapes.some((r) => r.key === k))).toEqual([]);
		const asShapes = collectTexts(model, style, LOCAL_LIMITS, { entityStyle: "shape" });
		expect(asShapes.some((r) => r.text.startsWith("CUSTOMER\n"))).toBe(true);
	});

	it("measures the title only when it becomes a TEXT (container none)", () => {
		const model = modelFor("flowchart LR\n a --> b");
		const style = resolveStyle(undefined, "flowchart");
		const key = titleRequest("Checkout").key;
		expect(collectTexts(model, style, LOCAL_LIMITS, { title: "Checkout" }).some((r) => r.key === key)).toBe(false);
		const none = collectTexts(model, style, LOCAL_LIMITS, { title: "Checkout", container: "none" });
		expect(none.find((r) => r.key === key)).toMatchObject({ font: "bold", fontSize: 24, wrapWidth: 1_200 });
	});

	it("dedupes identical labels and pre-wraps connector labels without changing their length", () => {
		const model = fixtureModel("flowchart-long-labels.mmd");
		const reqs = collectTexts(model, resolveStyle(undefined, "flowchart"), LOCAL_LIMITS);
		const edgeLabels = model.graph.edges.filter((e) => e.label).map((e) => e.label?.text ?? "");
		for (const label of edgeLabels) {
			const r = reqs.find((x) => x.text.replace(/\n/g, " ") === label && x.fontSize === 14);
			expect(r).toBeDefined();
			expect(r?.text.length).toBe(label.length);
			expect(r?.wrapWidth).toBe(0);
		}
		const dup = collectTexts(modelFor("flowchart LR\n a[Same] --> b[Same] --> c[Same]"), resolveStyle(undefined, "flowchart"), LOCAL_LIMITS);
		expect(dup).toHaveLength(1);
	});

	it("caps distinct texts at MAX_MEASURE_TEXTS", () => {
		const model = modelFor({ nodes: Array.from({ length: 20 }, (_, i) => ({ id: `n${i}`, label: `L${i}` })) });
		expect(() => collectTexts(model, resolveStyle(undefined, "graph"), { ...CLOUD_LIMITS, MAX_MEASURE_TEXTS: 10 })).toThrow(expect.objectContaining({ code: "LIMIT_EXCEEDED" }));
	});
});

describe("wire format and results", () => {
	it("sends index keys, runs as triples, and maps results back by position", () => {
		const model = modelFor('flowchart LR\n a["`**B** c`"] --> b[Other]');
		const reqs = collectTexts(model, resolveStyle(undefined, "flowchart"), LOCAL_LIMITS);
		const wire = reqs.map((r, i) => toMeasureText(r, i));
		expect(wire.map((w) => w.k)).toEqual(reqs.map((_, i) => String(i)));
		expect(wire.find((w) => w.t === "B c")?.r).toEqual([[0, 1, "bold"]]);
		const metrics = toMetrics(reqs, [[10, 20], null]);
		expect(metrics.get(reqs[0].key)).toEqual({ w: 10, h: 20 });
		expect(metrics.has(reqs[1].key)).toBe(false);
		expect(toMetrics(reqs, [[Number.NaN, 1], [-1, 2]]).size).toBe(0);
	});

	it("flags shape labels so they are measured in the shape text's line height and letter spacing", () => {
		const model = modelFor("flowchart LR\n a[Shape label] -->|edge label| b((Circle))");
		const reqs = collectTexts(model, resolveStyle(undefined, "flowchart"), LOCAL_LIMITS);
		const wire = reqs.map((r, i) => toMeasureText(r, i));
		expect(wire.find((w) => w.t === "Shape label")?.b).toBe(1);
		expect(wire.find((w) => w.t === "Circle")?.b).toBe(1);
		// Connector labels use the same text style as shapes.
		expect(wire.find((w) => w.t === "edge label")?.b).toBe(1);
		// The estimate uses the shape line height too: one 16 px line is 24 px, not 1.21 em.
		expect(estimateSizer(reqs.find((r) => r.text === "Shape label") as TextRequest).h).toBe(24);
	});

	it("the measure script copies the probe shape's line height for flagged texts only", async () => {
		const fake = new FakeFigJam({ editorType: "figjam", fileKey: "k" });
		const texts = [
			{ k: "0", t: "one\ntwo", f: "medium" as const, s: 16, w: 0, b: 1 as const },
			{ k: "1", t: "one\ntwo", f: "medium" as const, s: 16, w: 0 },
		];
		const out = (await fake.run(measureScript(measurePayload(texts, null)))) as { metrics: Array<[number, number]> };
		expect(out.metrics[0][1]).toBe(48); // 2 lines × 150 % × 16
		expect(out.metrics[1][1]).toBe(Math.ceil(2 * 1.21 * 16)); // TEXT default: auto
	});

	it("times out each batch at min(60 000, 10 000 + 4 × texts)", () => {
		expect(measureTimeoutMs(0)).toBe(10_000);
		expect(measureTimeoutMs(2_000)).toBe(18_000);
		expect(measureTimeoutMs(100_000)).toBe(60_000);
	});
});
