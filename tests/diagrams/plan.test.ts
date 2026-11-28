/**
 * DiagramPlan construction (spec §14.1, §21.2 plan.test.ts).
 */

import { utf8Bytes } from "../../src/core/diagrams/ids";
import { LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import {
	buildBudgetMs,
	buildMeta,
	checkCodeBytes,
	contentBox,
	type ConnectorElement,
	type PlanElement,
	type SectionElement,
	type ShapeElement,
	type TextElement,
} from "../../src/core/diagrams/plan";
import { buildScript } from "../../src/core/diagrams/plugin-scripts";
import type { GraphInput } from "../../src/core/diagrams/schemas";
import { fixtureModel, GRAPH_FIXTURES, modelFor, planFor } from "./script-helpers";

const LAYER: Record<PlanElement["t"], number> = { section: 1, rect: 2, line: 3, shape: 5, table: 5, sticky: 5, connector: 6, text: 7, group: 8 };

function hasXY(el: PlanElement): el is Extract<PlanElement, { x: number; y: number }> {
	return "x" in el && "y" in el;
}

describe("element order", () => {
	it.each(GRAPH_FIXTURES)("puts parents before children and keeps z-order layers within each parent (%s)", (name) => {
		const { plan } = planFor(fixtureModel(name));
		const seen = new Set<string>(["root"]);
		const lastLayer = new Map<string | null, number>();
		for (const el of plan.elements) {
			if (el.parent !== null) expect(seen.has(el.parent)).toBe(true);
			seen.add(el.key);
			const prev = lastLayer.get(el.parent) ?? 0;
			expect(LAYER[el.t]).toBeGreaterThanOrEqual(prev);
			lastLayer.set(el.parent, LAYER[el.t]);
		}
		// Groups are built last from existing children.
		for (const g of plan.elements.filter((e) => e.t === "group")) {
			for (const k of (g as { children: string[] }).children) expect(plan.elements.findIndex((e) => e.key === k)).toBeLessThan(plan.elements.indexOf(g));
		}
	});
});

describe("coordinates", () => {
	it("are relative to the parent section; connector ends stay in diagram space", () => {
		const { plan, info, layout } = planFor(fixtureModel("graph-groups.json"));
		for (const el of plan.elements) {
			if (!hasXY(el)) continue;
			const p = info.placed.get(el.key);
			if (!p) continue;
			const parentRect = el.parent ? info.placed.get(el.parent)?.rect : { x: 0, y: 0, w: 0, h: 0 };
			expect(el.x).toBe(Math.round(p.rect.x - (parentRect as { x: number }).x));
			expect(el.y).toBe(Math.round(p.rect.y - (parentRect as { y: number }).y));
		}
		for (const c of plan.elements.filter((e): e is ConnectorElement => e.t === "connector")) {
			const edge = layout.edges.find((e) => e.key === c.key);
			if (!edge || !("key" in c.from) || !("key" in c.to)) continue;
			expect(c.from.at).toEqual([Math.round(edge.route[0].x), Math.round(edge.route[0].y)]);
			const last = edge.route[edge.route.length - 1];
			expect(c.to.at).toEqual([Math.round(last.x), Math.round(last.y)]);
		}
	});

	it("puts each connector in the lowest common ancestor section of its ends", () => {
		const graph: GraphInput = {
			nodes: [{ id: "a", group: "inner" }, { id: "b", group: "outer" }, { id: "c" }, { id: "d", group: "inner" }],
			edges: [{ from: "a", to: "b" }, { from: "a", to: "c" }, { from: "a", to: "d" }, { from: "b", to: "inner" }],
			groups: [{ id: "outer" }, { id: "inner", parent: "outer" }],
		};
		const { plan } = planFor(modelFor(graph));
		const parentOf = (k: string) => (plan.elements.find((e) => e.key === k) as ConnectorElement).parent;
		expect(parentOf("e:0")).toBe("g:outer");
		expect(parentOf("e:1")).toBeNull();
		expect(parentOf("e:2")).toBe("g:inner");
		// An end on a section counts the section's own parent, not the section.
		expect(parentOf("e:3")).toBe("g:outer");
	});

	it("container none: no root, a title TEXT, and the content's top-left at (0, 0)", () => {
		const model = fixtureModel("graph-groups.json");
		model.title = "Services";
		const { plan, layout, info } = planFor(model, { container: "none" });
		expect(plan.root).toBeNull();
		const title = plan.elements.find((e): e is TextElement => e.t === "text") as TextElement;
		expect(title).toMatchObject({ text: "Services", font: "bold", fontSize: 24, parent: null });
		const box = contentBox(layout, "Services");
		expect(info.shift).toEqual({ x: box.x, y: box.y });
		const tops = plan.elements.filter((e) => e.parent === null && hasXY(e)) as Array<{ x: number; y: number }>;
		expect(Math.min(...tops.map((e) => e.x))).toBe(0);
		expect(Math.min(...tops.map((e) => e.y))).toBe(0);
		expect(plan.origin).toEqual({ x: 1000, y: 2000 });
	});
});

describe("labels and keys", () => {
	it("lists every key; logical labels only where they differ from the drawn text", () => {
		const { plan, info, model } = planFor(fixtureModel("flowchart-long-labels.mmd"));
		expect(info.keys).toEqual(["root", ...plan.elements.map((e) => e.key)]);
		expect(new Set(info.keys).size).toBe(info.keys.length);
		expect(JSON.parse(plan.meta).keys).toEqual(info.keys);
		for (const c of plan.elements.filter((e): e is ConnectorElement => e.t === "connector")) {
			const edge = model.graph.edges.find((e) => e.key === c.key);
			if (!c.label) continue;
			if (c.label.includes("\n")) {
				expect(c.logicalLabel).toBe(edge?.label?.text);
				expect(c.label.length).toBe(c.logicalLabel?.length);
			} else {
				expect(c.logicalLabel).toBeUndefined();
			}
		}
		for (const s of plan.elements.filter((e): e is ShapeElement => e.t === "shape")) expect(s.label).toBeUndefined();
	});
});

describe("meta and size checks", () => {
	const metaInput = (text: string | undefined, keys: string[] = ["root"]) => ({
		diagramId: "dgm_abcdefghij",
		kind: "flowchart" as const,
		revision: 1,
		createdAt: "2026-11-27T00:00:00.000Z",
		updatedAt: "2026-11-27T00:00:00.000Z",
		tool: "figjam_generate_diagram",
		serverVersion: "test",
		source: { format: "mermaid" as const, hash: "h", ...(text !== undefined ? { text } : {}) },
		options: { container: "section" as const },
		keys,
	});

	it("stores the source up to 60,000 bytes (bytes, not characters)", () => {
		const small = buildMeta(metaInput("flowchart LR\n a --> b"), LOCAL_LIMITS);
		expect(small.sourceStored).toBe(true);
		expect(JSON.parse(small.json).source).toMatchObject({ stored: true, text: "flowchart LR\n a --> b" });
		const cjk = "流".repeat(30_000);
		expect(cjk.length).toBeLessThan(60_000);
		expect(utf8Bytes(cjk)).toBeGreaterThan(60_000);
		const big = buildMeta(metaInput(cjk), LOCAL_LIMITS);
		expect(big.sourceStored).toBe(false);
		expect(JSON.parse(big.json).source).toEqual({ format: "mermaid", hash: "h", stored: false });
	});

	it("keeps dgmMeta under 94,800 bytes: drops the source first, then the key list", () => {
		const keys = Array.from({ length: 3_000 }, (_, i) => `n:node_with_a_long_identifier_${i}`);
		const r = buildMeta(metaInput("x".repeat(59_000), keys), LOCAL_LIMITS);
		expect(utf8Bytes(r.json)).toBeLessThanOrEqual(LOCAL_LIMITS.META_PLAN_MAX_BYTES);
		expect(r.sourceStored).toBe(false);
		expect(r.keysStored).toBe(false);
		// Source + 1,000 keys is over the cap; the keys alone fit once the source is dropped.
		const fits = buildMeta(metaInput("x".repeat(59_000), keys.slice(0, 1_000)), LOCAL_LIMITS);
		expect(fits.sourceStored).toBe(false);
		expect(fits.keysStored).toBe(true);
		expect(utf8Bytes(fits.json)).toBeLessThanOrEqual(LOCAL_LIMITS.META_PLAN_MAX_BYTES);
		const both = buildMeta(metaInput("x".repeat(59_000), keys.slice(0, 500)), LOCAL_LIMITS);
		expect([both.sourceStored, both.keysStored]).toEqual([true, true]);
	});

	it("measures PLAN_TOO_LARGE on the generated code's UTF-8 bytes", () => {
		const code = "流".repeat(300_001);
		expect(code.length).toBeLessThan(LOCAL_LIMITS.MAX_BUILD_SCRIPT_BYTES);
		expect(() => checkCodeBytes(code, LOCAL_LIMITS)).toThrow(expect.objectContaining({ code: "PLAN_TOO_LARGE" }));
		const { plan } = planFor(fixtureModel("graph-basic.json"));
		const real = buildScript(plan);
		expect(checkCodeBytes(real, LOCAL_LIMITS)).toBe(utf8Bytes(real));
		expect(() => checkCodeBytes(real, { ...LOCAL_LIMITS, MAX_BUILD_SCRIPT_BYTES: utf8Bytes(real) - 1 })).toThrow(expect.objectContaining({ code: "PLAN_TOO_LARGE" }));
	});

	it("caps planned FigJam nodes", () => {
		expect(() => planFor(fixtureModel("graph-basic.json"), { limits: { ...LOCAL_LIMITS, MAX_PLANNED_NODES: 5 } })).toThrow(expect.objectContaining({ code: "LIMIT_EXCEEDED" }));
	});

	it("budgets table cells, route checks and the replace reserve", () => {
		expect(buildBudgetMs(10, 0, 0)).toBe(15_300);
		expect(buildBudgetMs(10, 100, 5, 2_000)).toBe(15_000 + 300 + 400 + 100 + 2_000);
		expect(buildBudgetMs(100_000, 0, 0)).toBe(180_000);
		const { plan, info } = planFor(fixtureModel("er-full.mmd"));
		expect(info.tableCells).toBeGreaterThan(0);
		expect(plan.budgetMs).toBe(buildBudgetMs(info.plannedNodes, info.tableCells, plan.routeCheck.length));
	});
});

describe("route checks", () => {
	it("lists only risky attached connectors, riskiest first, at most 150", () => {
		const { plan, layout } = planFor(fixtureModel("large-400.json"));
		const byKey = new Map(layout.edges.map((e) => [e.key, e]));
		expect(plan.routeCheck.length).toBeGreaterThan(0);
		expect(plan.routeCheck.length).toBeLessThanOrEqual(150);
		let prev = Infinity;
		for (const k of plan.routeCheck) {
			const e = byKey.get(k);
			expect(e?.risky).toBe(true);
			expect(e?.lineType).not.toBe("straight");
			expect(e?.score).toBeLessThanOrEqual(prev);
			prev = e?.score ?? prev;
		}
		const risky = layout.edges.filter((e) => e.risky && !e.skipped && !e.invisible).length;
		expect(plan.routeCheck.length).toBe(Math.min(150, risky));
	});
});

describe("styling", () => {
	it("uses theme colors, picks readable text, and snaps explicit colors in palette mode", () => {
		const { plan, warnings } = planFor(modelFor('flowchart LR\n a[Plain] --> b{Choice}\n style a fill:#f9f\n c["Low"]\n style c fill:#ffffff,color:#eeeeee'));
		const a = plan.elements.find((e) => e.key === "n:a") as ShapeElement;
		const b = plan.elements.find((e) => e.key === "n:b") as ShapeElement;
		const c = plan.elements.find((e) => e.key === "n:c") as ShapeElement;
		expect(a.fill).toBe("#FFC2EC");
		expect(a.stroke).toBe("#F849C1");
		expect(b.fill).toBe("#FFECBD");
		expect(b.textColor).toBe("#1E1E1E");
		expect(c.textColor).toBe("#EEEEEE");
		const codes = warnings.toArray().map((w) => w.code);
		expect(codes).toContain("COLOR_SNAPPED");
		expect(codes).toContain("LOW_CONTRAST");
		const exact = planFor(modelFor("flowchart LR\n a\n style a fill:#f9f8"), { style: { colorMode: "exact" } }).plan.elements.find((e) => e.key === "n:a") as ShapeElement;
		expect(exact.fill).toBe("#FF99FF");
		expect(exact.fillOpacity).toBeCloseTo(0x88 / 255, 2);
	});

	it("draws state pseudo-states as fixed shapes, the end bullseye as a group", () => {
		const { plan } = planFor(fixtureModel("state-full.mmd"));
		const start = plan.elements.find((e) => e.key === "n:__start_root") as ShapeElement;
		expect(start).toMatchObject({ shapeType: "ELLIPSE", text: "", stroke: null });
		const end = plan.elements.find((e) => e.key === "n:__end_root") as ShapeElement;
		expect(end).toMatchObject({ shapeType: "ELLIPSE", text: "" });
		expect(plan.elements.find((e) => e.key === "x:bullseye:__end_root")).toMatchObject({ t: "shape", shapeType: "ELLIPSE", w: 18, h: 18 });
		expect(plan.elements.find((e) => e.key === "x:endgroup:__end_root")).toMatchObject({ t: "group", children: ["n:__end_root", "x:bullseye:__end_root"] });
		// When FigJam refuses connectors to group children, the ellipses stay ungrouped.
		const flat = planFor(fixtureModel("state-full.mmd"), { caps: { floatingSpace: "absolute", defaultConnectorWeight: 2, connectToGroupChild: false } }).plan;
		expect(flat.elements.some((e) => e.t === "group")).toBe(false);
	});

	it("tints sections by depth and sibling, and honors JSON group colors", () => {
		const { plan } = planFor(fixtureModel("graph-groups.json"));
		const sec = (k: string) => plan.elements.find((e) => e.key === k) as SectionElement;
		expect(sec("g:frontend").fill).toBe("#F5FBFF");
		expect(sec("g:backend").fill).toBe("#EBFFEE");
		expect(sec("g:jobs").fill).not.toBe(sec("g:backend").fill);
	});
});
