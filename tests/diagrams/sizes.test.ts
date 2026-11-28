import { graphFromJson } from "../../src/core/diagrams/json-graph";
import { computeGraphSizes, EDGE_LABEL_WRAP, edgeLabelRequest, graphTextRequests, nodeTextRequest } from "../../src/core/diagrams/layout/sizes";
import { estimateSizer, fontRuns, makeRequest, metricsSizer, textRequestKey } from "../../src/core/diagrams/layout/text-requests";
import { OPTIMISTIC_PROBES } from "../../src/core/diagrams/layout/types";
import { LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import type { DNode } from "../../src/core/diagrams/model";
import { textAreaWidth } from "../../src/core/diagrams/shape-metrics";
import { resolveStyle } from "../../src/core/diagrams/style";
import { fromMermaid, graphOf } from "./layout-helpers";

const style = resolveStyle(undefined, "flowchart");
const opts = { probes: OPTIMISTIC_PROBES, limits: LOCAL_LIMITS };

describe("graph sizes", () => {
	it("node labels wrap at the shape's text-area width in the node font", () => {
		const g = fromMermaid("flowchart TB\n  a[Plain]\n  b{Decide}\n  c((Round))\n  d[\"<b>bold</b> text\"]");
		const byId = (id: string) => g.nodes.find((n) => n.id === id) as DNode;
		expect(nodeTextRequest(byId("a"), style)).toMatchObject({ text: "Plain", font: "medium", fontSize: 16, wrapWidth: textAreaWidth("SQUARE", 260) });
		expect(nodeTextRequest(byId("b"), style)?.wrapWidth).toBe(156);
		expect(nodeTextRequest(byId("c"), style)?.wrapWidth).toBe(182);
		expect(nodeTextRequest(byId("d"), style)?.runs).toEqual([{ start: 0, end: 4, font: "bold" }]);
	});

	it("connector labels are pre-wrapped at 220 px by replacing spaces, then measured unwrapped", () => {
		const g = fromMermaid("flowchart TB\n  a -->|a fairly long connector label that needs two lines at least| b");
		const req = edgeLabelRequest(g.edges[0]);
		expect(req?.wrapWidth).toBe(0);
		expect(req?.fontSize).toBe(14);
		expect(req?.text.length).toBe(g.edges[0].label?.text.length);
		expect(req?.text).toContain("\n");
		expect(estimateSizer(req as NonNullable<typeof req>).w).toBeLessThanOrEqual(EDGE_LABEL_WRAP + 20);
	});

	it("request keys cover text, font, size, runs and wrap width; identical labels dedupe", () => {
		const a = makeRequest("x", "medium", 16, 100);
		expect(a.key).toBe(textRequestKey("x", "medium", 16, 100));
		expect(makeRequest("x", "medium", 16, 120).key).not.toBe(a.key);
		expect(makeRequest("x", "bold", 16, 100).key).not.toBe(a.key);
		expect(makeRequest("x", "medium", 16, 100, [{ start: 0, end: 1, italic: true }]).key).not.toBe(a.key);
		const g = fromMermaid("flowchart TB\n  a[Same] --> b[Same]\n  c[Same]");
		expect(graphTextRequests(g, style).map((r) => r.text)).toEqual(["Same"]);
	});

	it("emphasis runs pick the right font keys", () => {
		expect(fontRuns([{ start: 0, end: 2, bold: true, italic: true }], "medium")).toEqual([{ start: 0, end: 2, font: "boldItalic" }]);
		expect(fontRuns([{ start: 0, end: 2, italic: true }], "bold")).toEqual([{ start: 0, end: 2, font: "boldItalic" }]);
		expect(fontRuns([{ start: 0, end: 2, bold: true }], "bold")).toBeUndefined();
	});

	it("a measured sizer answers by key and falls back to the estimate", () => {
		const req = makeRequest("Hello", "medium", 16, 0);
		const sizer = metricsSizer(new Map([[req.key, { w: 77, h: 20 }]]));
		expect(sizer(req)).toEqual({ w: 77, h: 20 });
		expect(sizer(makeRequest("Other", "medium", 16, 0)).w).toBeGreaterThan(0);
	});

	it("JSON stickies are 240 × 240, or 480 × 240 for long text; text nodes hug their text", () => {
		const m = graphFromJson(
			{
				nodes: [
					{ id: "s", label: "Short note", kind: "sticky" },
					{ id: "w", label: "word ".repeat(120), kind: "sticky" },
					{ id: "t", label: "Just text", kind: "text" },
				],
			},
			LOCAL_LIMITS,
		);
		const g = graphOf(m);
		const { sizes } = computeGraphSizes(g, style, estimateSizer, opts);
		expect(sizes.nodes.get("s")).toEqual({ w: 240, h: 240 });
		expect(sizes.nodes.get("w")).toEqual({ w: 480, h: 240 });
		const t = sizes.nodes.get("t") as { w: number; h: number };
		expect(t.w).toBeLessThan(120);
		expect(t.h).toBeLessThan(56);
	});

	it("shapes meet their minimum sizes and fixed renders ignore text", () => {
		const g = fromMermaid("flowchart TB\n  a[x]\n  b@{ shape: f-circ }\n  c@{ shape: sm-circ }\n  d@{ shape: fork }");
		const { sizes } = computeGraphSizes(g, style, estimateSizer, opts);
		expect(sizes.nodes.get("a")).toEqual({ w: 120, h: 56 });
		expect(sizes.nodes.get("b")).toEqual({ w: 14, h: 14 });
		expect(sizes.nodes.get("c")).toEqual({ w: 24, h: 24 });
		expect(sizes.nodes.get("d")).toEqual({ w: 80, h: 8 });
	});
});
