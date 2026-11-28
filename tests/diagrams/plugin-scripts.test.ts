/**
 * Generated plugin scripts run against FakeFigJam (spec §21.2
 * plugin-scripts.test.ts): measure, build and finalize. Replace and read
 * scripts arrive with figjam_replace_diagram / figjam_read_diagram.
 */

import { CLOUD_LIMITS, LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import { batchTexts, collectTexts, toMeasureText } from "../../src/core/diagrams/measure";
import { FONT_SET } from "../../src/core/diagrams/fonts";
import { utf8Bytes } from "../../src/core/diagrams/ids";
import type { ConnectorElement, ShapeElement } from "../../src/core/diagrams/plan";
import {
	buildScript,
	COMMON,
	finalizeScript,
	measurePayload,
	measureScript,
	scriptLiteral,
	type FinalizePayload,
	type MeasurePayload,
} from "../../src/core/diagrams/plugin-scripts";
import { resolveStyle } from "../../src/core/diagrams/style";
import type { GraphInput } from "../../src/core/diagrams/schemas";
import { FakeFigJam, paintHex, tagOf, type FakeNode } from "./fake-figjam";
import {
	buildOn,
	DRAWING_FIXTURES,
	drawingFixture,
	drawingPlanFor,
	editsOn,
	fixtureModel,
	GRAPH_FIXTURES,
	idsOf,
	modelFor,
	planFor,
	TEST_DIAGRAM_ID,
} from "./script-helpers";
import { assertScriptSyntax, scriptSyntaxProblems } from "./script-syntax";

const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);

function measureFirst(texts: MeasurePayload["texts"], first: { probesFor?: string | null; near?: string; inside?: string } = {}): string {
	return measureScript(measurePayload(texts, { probesFor: first.probesFor ?? null, near: first.near, inside: first.inside }));
}

async function measure(fake: FakeFigJam, code: string): Promise<Record<string, any>> {
	return (await fake.run(code)) as Record<string, any>;
}

function textsFor(source: string | GraphInput) {
	const model = modelFor(source);
	const reqs = collectTexts(model, resolveStyle(undefined, model.kind), LOCAL_LIMITS);
	return { model, reqs, texts: reqs.map((r, i) => toMeasureText(r, i)) };
}

const shapes = (fake: FakeFigJam) => fake.byType("SHAPE_WITH_TEXT");

// ---------------------------------------------------------------------------
// Measure
// ---------------------------------------------------------------------------

describe("measure script", () => {
	it.each(["figma", "slides", "dev"])("returns NOT_FIGJAM in the %s editor and creates nothing", async (editorType) => {
		const fake = new FakeFigJam({ editorType, fileName: "Design System" });
		const out = await measure(fake, measureFirst(textsFor("flowchart LR\n a --> b").texts));
		expect(out).toEqual({ ok: false, code: "NOT_FIGJAM", editorType, fileName: "Design System" });
		expect(fake.events.filter((e) => e.startsWith("create:"))).toEqual([]);
	});

	it("dedupes, wraps and measures each text in its effective font (runs included)", async () => {
		const long = "this label is long enough that it has to wrap inside the shape it sits in";
		const { reqs, texts } = textsFor(`flowchart LR\n a[Same] --> b[Same]\n c["\`**Bold** tail\`"]\n d["${long}"]`);
		expect(reqs.filter((r) => r.text === "Same")).toHaveLength(1);
		const bold = texts.find((t) => t.t === "Bold tail") as (typeof texts)[number];
		expect(bold.r).toEqual([[0, 4, "bold"]]);

		const normal = await measure(new FakeFigJam(), measureFirst(texts));
		const noBold = await measure(new FakeFigJam({ fontFailures: ["Inter/Bold"] }), measureFirst(texts));
		const iBold = texts.indexOf(bold);
		// With Bold missing, the bold run falls back to Medium and measures narrower.
		expect(noBold.fonts.bold).toEqual(FONT_SET.medium);
		expect(noBold.fontFallbacks).toContain("bold");
		expect(noBold.metrics[iBold][0]).toBeLessThan(normal.metrics[iBold][0]);

		const iLong = texts.findIndex((t) => t.t === long);
		const wrap = texts[iLong].w;
		expect(wrap).toBeGreaterThan(0);
		expect(normal.metrics[iLong][0]).toBe(wrap);
		expect(normal.metrics[iLong][1]).toBeGreaterThan(2 * 16 * 1.2);
	});

	it("removes the measurer and probes even when a measurement throws", async () => {
		const { texts } = textsFor('flowchart LR\n a["`**x** y`"] --> b');
		const fake = new FakeFigJam({ failOn: [{ method: "setRangeFontName" }] });
		const out = await measure(fake, measureFirst(texts));
		expect(out.ok).toBe(true);
		expect(out.measureFailures).toBe(1);
		expect(out.metrics.filter((m: unknown) => m === null)).toHaveLength(1);
		expect(fake.pageNodes()).toEqual([]);

		// A failure that escapes the script still runs the finally block.
		const fake2 = new FakeFigJam({ failOn: [{ method: "resizeWithoutConstraints", type: "SECTION" }] });
		await expect(fake2.run(measureFirst(texts))).rejects.toThrow(/Injected failure/);
		expect(fake2.pageNodes()).toEqual([]);
		expect([...fake2.byId.values()].some((n) => n.type === "TEXT" && n.removed)).toBe(true);
	});

	it("batches by count and by bytes; later batches carry no probes or survey", () => {
		const { reqs } = textsFor({ nodes: Array.from({ length: 450 }, (_, i) => ({ id: `n${i}`, label: `label number ${i} ${"x".repeat(i % 40)}` })) });
		// A small byte cap, a few batches above the bare script's own size.
		const small = { ...LOCAL_LIMITS, MEASURE_BATCH_TEXTS: 200, MEASURE_BATCH_BYTES: 40_000 };
		const first = { probesFor: null };
		const base = (isFirst: boolean) => utf8Bytes(measureScript(measurePayload([], isFirst ? first : null)));
		const batches = batchTexts(reqs, small, base);
		expect(batches.length).toBeGreaterThan(2);
		expect(batches.flat()).toHaveLength(reqs.length);
		batches.forEach((b, i) => {
			const payload = measurePayload(
				b.map((r, k) => toMeasureText(r, k)),
				i === 0 ? first : null,
			);
			expect(payload.probes).toBe(i === 0);
			expect(payload.survey === null).toBe(i > 0);
			expect(b.length).toBeLessThanOrEqual(200);
			// The running byte count is exact, so the real script never exceeds the cap.
			expect(utf8Bytes(measureScript(payload))).toBeLessThanOrEqual(40_000);
		});
		// The real caps: 2,000 texts per batch.
		const many = Array.from({ length: 2_100 }, (_, i) => ({ ...reqs[0], key: `k${i}`, text: `t${i}` }));
		const real = batchTexts(many, CLOUD_LIMITS, base);
		expect(real.map((b) => b.length)).toEqual([2_000, 100]);
	});

	it("reports probe outcomes", async () => {
		const ok = await measure(new FakeFigJam(), measureFirst([]));
		expect(ok.probes).toMatchObject({
			connectToSection: { auto: true, side: true },
			connectToTable: { auto: true, side: true },
			connectToText: { shape: true, text: true },
			connectToGroupChild: true,
			curvedSideMagnets: true,
			selfLoop: true,
			createRectangle: true,
			createLine: true,
			floatingSpace: "absolute",
			// FigJam's defaults (live probe 2026-11-27): strokeWeight 4; a one-line row is the text plus 22.32 px each side.
			defaultConnectorWeight: 4,
		});
		// Cells use the shape text style: 150 % line height, 20 px padding above and below.
		expect(ok.probes.tableMetrics.rowHeight).toBeCloseTo(14 * 1.5 + 2 * ((64 - 16 * 1.5) / 2), 5);
		expect(ok.probes.tableMetrics.lineHeight).toBeCloseTo(14 * 1.5, 5);

		const fake = new FakeFigJam({
			reject: [{ type: "SECTION", magnet: "SIDE" }, { type: "TABLE" }, { type: "TEXT" }, { type: "GROUP_CHILD" }],
			rejectCurvedSideMagnets: true,
			rejectSelfLoops: true,
			noRectangle: true,
			noLine: true,
			floatingSpace: "parent",
			defaultConnectorWeight: 3,
		});
		const no = await measure(fake, measureFirst([]));
		expect(no.probes).toMatchObject({
			connectToSection: { auto: true, side: false },
			connectToTable: { auto: false, side: false },
			connectToText: { shape: true, text: false },
			connectToGroupChild: false,
			curvedSideMagnets: false,
			selfLoop: false,
			createRectangle: false,
			createLine: false,
			floatingSpace: "parent",
			defaultConnectorWeight: 3,
		});
		// Table metrics are measured with the effective medium font on the probe cell.
		const probeTable = [...fake.byId.values()].find((n) => n.type === "TABLE") as FakeNode;
		expect(probeTable.cellAt(1, 0).text.fontName).toEqual(FONT_SET.medium);
		expect(fake.pageNodes()).toEqual([]);
	});

	it("skips the probes only when the open file is the one they were cached for", async () => {
		const hit = await measure(new FakeFigJam({ fileKey: "abc" }), measureFirst([], { probesFor: "abc" }));
		expect(hit.probes).toBeNull();
		expect(hit.fileKey).toBe("abc");
		const miss = await measure(new FakeFigJam({ fileKey: "other" }), measureFirst([], { probesFor: "abc" }));
		expect(miss.probes).not.toBeNull();
		const unknown = await measure(new FakeFigJam(), measureFirst([], { probesFor: "abc" }));
		expect(unknown.fileKey).toBeNull();
		expect(unknown.probes).not.toBeNull();
	});

	it("surveys the viewport, top-level items (capped) and near/inside targets", async () => {
		const fake = new FakeFigJam({ viewport: { x: 10, y: 20, width: 800, height: 600 } });
		fake.make("SHAPE_WITH_TEXT", { x: 100, y: 100, w: 50, h: 40 });
		const sec = fake.make("SECTION", { x: 500, y: 0, w: 300, h: 200 });
		fake.make("SHAPE_WITH_TEXT", { x: 20, y: 30, w: 10, h: 10, parent: sec });
		const other = fake.addPage("Archive");
		const away = fake.make("SHAPE_WITH_TEXT", { parent: other });
		const out = await measure(fake, measureFirst([], { near: away.id, inside: sec.id }));
		expect(out.survey.viewport).toEqual([10, 20, 800, 600]);
		expect(out.survey.items).toEqual([
			[100, 100, 50, 40],
			[500, 0, 300, 200],
		]);
		expect(out.survey.truncated).toBe(false);
		expect(out.survey.near).toMatchObject({ id: away.id, found: true, onPage: false, pageName: "Archive" });
		expect(out.survey.inside).toMatchObject({ id: sec.id, found: true, onPage: true, type: "SECTION", rect: [500, 0, 300, 200], children: [[520, 30, 10, 10]] });

		const payload = measurePayload([], { probesFor: null });
		(payload.survey as { maxItems: number }).maxItems = 1;
		const capped = await measure(fake, measureScript(payload));
		expect(capped.survey.items).toHaveLength(1);
		expect(capped.survey.truncated).toBe(true);

		const missing = await measure(fake, measureFirst([], { near: "99:99" }));
		expect(missing.survey.near).toEqual({ id: "99:99", found: false });
	});
});

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

describe("build script", () => {
	it.each(GRAPH_FIXTURES)("creates the planned node types and tags every node (%s)", async (name) => {
		const fake = new FakeFigJam();
		const { plan } = planFor(fixtureModel(name));
		const r = await buildOn(fake, plan);
		expect(r.ok).toBe(true);
		const want = { SHAPE_WITH_TEXT: 0, CONNECTOR: 0, SECTION: plan.root ? 1 : 0, TABLE: 0, TEXT: 0, STICKY: 0, GROUP: 0 } as Record<string, number>;
		const byT: Record<string, string> = { shape: "SHAPE_WITH_TEXT", connector: "CONNECTOR", section: "SECTION", table: "TABLE", text: "TEXT", sticky: "STICKY", group: "GROUP" };
		for (const el of plan.elements) want[byT[el.t]]++;
		for (const [type, n] of Object.entries(want)) expect(fake.byType(type)).toHaveLength(n);
		expect(r.counts.total).toBe(plan.elements.length + (plan.root ? 1 : 0));

		const ids = idsOf(r);
		for (const node of fake.pageNodes()) {
			expect(node.getSharedPluginData("figmaconsole", "dgm")).toBe(TEST_DIAGRAM_ID);
			const tag = tagOf(node) as Record<string, any>;
			expect(tag.i).toBe(node.id);
			expect(tag.r).toBe(1);
			expect(ids.get(tag.k)).toBe(node.id);
			expect(typeof tag.pk).toBe("string");
			expect(typeof tag.s).toBe("string");
			if (node.type === "CONNECTOR") expect(tag.p).toBeUndefined();
			else expect(tag.p).toEqual([Math.round(node.x), Math.round(node.y), Math.round(node.width), Math.round(node.height)]);
			if (node.type === "SHAPE_WITH_TEXT" && node.text?.characters) expect(node.getSharedPluginData("figmaconsole", "dgmText")).toBe(node.text.characters);
		}
		const root = plan.root ? fake.byType("SECTION").find((s) => tagOf(s)?.k === "root") : undefined;
		const meta = JSON.parse((root ?? fake.pageNodes()[0]).getSharedPluginData("figmaconsole", "dgmMeta"));
		expect(meta.rootId).toBe(root ? root.id : null);
		expect(meta.keys).toEqual(expect.arrayContaining([...ids.keys()]));
	});

	it.each(GRAPH_FIXTURES)("a re-measure right after the build reports no edits (%s)", async (name) => {
		for (const container of ["section", "none"] as const) {
			const fake = new FakeFigJam();
			const { plan } = planFor(fixtureModel(name), { container });
			const r = await buildOn(fake, plan);
			expect(r.ok).toBe(true);
			const e = await editsOn(fake, plan.diagramId, 1, r.rootId);
			expect(e.edits).toMatchObject({ textChanged: [], moved: [], resized: [], restyled: [], reconnected: [], deleted: [], added: [], foreignConnectors: 0, staleNodes: 0 });
			// Every created node (root, elements, groups) is in the genuine set.
			expect(e.genuine).toBe(plan.elements.length + (plan.root ? 1 : 0) - r.warnings.filter((w: { code: string }) => w.code === "GROUP_SKIPPED").length);
		}
	});

	it("stores the logical label only where the drawn text differs (pre-wrapped connector labels)", async () => {
		const fake = new FakeFigJam();
		const { plan, model } = planFor(fixtureModel("flowchart-long-labels.mmd"));
		await buildOn(fake, plan);
		const connectors = fake.byType("CONNECTOR").filter((c) => c.text?.characters);
		expect(connectors.length).toBeGreaterThan(0);
		for (const c of connectors) {
			const text = c.getSharedPluginData("figmaconsole", "dgmText");
			const label = c.getSharedPluginData("figmaconsole", "dgmLabel");
			const edge = model.graph.edges.find((e) => e.key === tagOf(c)?.k);
			expect(text).toBe(c.text?.characters);
			if (text.includes("\n")) {
				expect(label).toBe(edge?.label?.text);
				expect(text.replace(/\n/g, " ")).toBe(label);
			} else {
				expect(label).toBe("");
			}
		}
		for (const s of shapes(fake)) expect(s.getSharedPluginData("figmaconsole", "dgmLabel")).toBe("");
	});

	it("attaches connectors with magnets, caps, dash and an explicitly set label font", async () => {
		const fake = new FakeFigJam();
		const { plan } = planFor(fixtureModel("graph-basic.json"));
		const r = await buildOn(fake, plan);
		const ids = idsOf(r);
		for (const el of plan.elements.filter((e): e is ConnectorElement => e.t === "connector")) {
			const c = fake.byId.get(ids.get(el.key) as string) as FakeNode;
			const { start, end } = c.endpoints();
			expect(start).toEqual({ endpointNodeId: ids.get((el.from as { key: string }).key), magnet: (el.from as { magnet: string }).magnet });
			expect(end).toEqual({ endpointNodeId: ids.get((el.to as { key: string }).key), magnet: (el.to as { magnet: string }).magnet });
			expect(c.connectorStartStrokeCap).toBe(el.startCap);
			expect(c.connectorEndStrokeCap).toBe(el.endCap);
			expect(c.connectorLineType).toBe(el.lineType);
			expect(c.dashPattern).toEqual(el.dash ?? []);
			if (el.label) {
				expect(c.text?.characters).toBe(el.label);
				expect(c.text?.fontName).toEqual(FONT_SET.medium);
			}
		}
		// thick: max(default × 2, 6) with FigJam's default weight 4; dotted: the [8, 6] pattern.
		const thick = plan.elements.find((e): e is ConnectorElement => e.t === "connector" && e.weight === "thick") as ConnectorElement;
		expect(fake.byId.get(ids.get(thick.key) as string)?.strokeWeight).toBe(8);
		expect(plan.elements.some((e) => e.t === "connector" && JSON.stringify(e.dash) === "[8,6]")).toBe(true);
		// A new connector's own font ({ family: "", style: "" }) is never loaded; labels get a loaded font first.
		expect(fake.loadCalls.some((f) => f.family === "")).toBe(false);
	});

	describe("endpoint fallback chain", () => {
		const graph: GraphInput = {
			nodes: [{ id: "a" }, { id: "b", group: "g" }, { id: "c", group: "g" }],
			edges: [{ from: "a", to: "g" }, { from: "b", to: "c" }],
			groups: [{ id: "g" }],
		};
		const run = async (opts: ConstructorParameters<typeof FakeFigJam>[0]) => {
			const fake = new FakeFigJam(opts);
			const { plan } = planFor(modelFor(graph));
			const r = await buildOn(fake, plan);
			const ids = idsOf(r);
			const conn = fake.byId.get(ids.get("e:0") as string) as FakeNode;
			return { fake, plan, r, ids, end: conn.endpoints().end };
		};

		it("falls back from a refused side magnet to AUTO", async () => {
			const { r, ids, end } = await run({ reject: [{ type: "SECTION", magnet: "SIDE" }] });
			expect(r.ok).toBe(true);
			expect(end).toEqual({ endpointNodeId: ids.get("g:g"), magnet: "AUTO" });
			expect(r.warnings.find((w: { code: string }) => w.code === "ENDPOINT_FALLBACK")).toMatchObject({ count: 1, details: { auto: 1 } });
		});

		it("falls back from a refused section to its anchor node", async () => {
			const { r, ids, end } = await run({ reject: [{ type: "SECTION" }] });
			expect(r.ok).toBe(true);
			expect(end).toMatchObject({ endpointNodeId: ids.get("n:b") });
			expect(r.warnings.find((w: { code: string }) => w.code === "ENDPOINT_FALLBACK").details).toEqual({ node: 1 });
		});

		it("floats at the planned point when every attachment is refused", async () => {
			const { r, plan, end } = await run({ reject: [{ type: "SECTION" }, { type: "SHAPE_WITH_TEXT" }] });
			expect(r.ok).toBe(true);
			const el = plan.elements.find((e) => e.key === "e:0") as ConnectorElement;
			const at = (el.to as { at: [number, number] }).at;
			expect(end).toEqual({ position: { x: plan.origin.x + at[0], y: plan.origin.y + at[1] } });
			const w = r.warnings.find((x: { code: string }) => x.code === "ENDPOINT_FALLBACK");
			expect(w.details.floating).toBeGreaterThanOrEqual(1);
		});
	});

	it("aborts and rolls back on a non-endpoint error", async () => {
		const fake = new FakeFigJam({ failOn: [{ method: "createShapeWithText", nth: 3 }] });
		const r = await buildOn(fake, planFor(fixtureModel("graph-basic.json")).plan);
		expect(r).toMatchObject({ ok: false, code: "BUILD_FAILED", stage: "elements", rolledBack: true });
		expect(r.message).toMatch(/Injected failure/);
		expect(fake.pageNodes()).toEqual([]);
	});

	it("rolls back everything when the Nth connector's appendChild throws", async () => {
		const fake = new FakeFigJam({ failOn: [{ method: "appendChild", type: "CONNECTOR", nth: 2 }] });
		const r = await buildOn(fake, planFor(fixtureModel("flowchart-edges.mmd")).plan);
		expect(r).toMatchObject({ ok: false, code: "BUILD_FAILED", rolledBack: true });
		expect(r.createdBeforeFailure).toBeGreaterThan(3);
		expect(fake.pageNodes()).toEqual([]);
	});

	it("maps edit refusals to READ_ONLY", async () => {
		const fake = new FakeFigJam({ failOn: [{ method: "createSection", message: "Cannot edit: this file is read-only" }] });
		const r = await buildOn(fake, planFor(fixtureModel("graph-basic.json")).plan);
		expect(r).toMatchObject({ ok: false, code: "READ_ONLY", rolledBack: true });
	});

	it("gives table cells the measured fonts explicitly", async () => {
		const fake = new FakeFigJam();
		const { plan } = planFor(fixtureModel("er-full.mmd"));
		await buildOn(fake, plan);
		const tables = fake.byType("TABLE");
		expect(tables.length).toBeGreaterThan(0);
		for (const t of tables) {
			const el = plan.elements.find((e) => e.key === tagOf(t)?.k) as { headerFill?: string };
			for (let r = 0; r < t.numRows; r++) {
				for (let c = 0; c < t.numColumns; c++) {
					expect(t.cellAt(r, c).text.fontName).toEqual(r === 0 ? FONT_SET.bold : FONT_SET.medium);
					expect(t.cellAt(r, c).text.fontSize).toBe(14);
				}
			}
			expect(paintHex(t.cellAt(0, 0).fills)).toBe(el.headerFill);
		}
		// The theme's ER header color, unless a classDef recolored the entity.
		expect(plan.elements.some((e) => e.t === "table" && e.headerFill === "#DCCCFF")).toBe(true);
	});

	it("draws text-like shapes without fill or stroke and connects to them", async () => {
		const fake = new FakeFigJam();
		const r = await buildOn(fake, planFor(modelFor('flowchart LR\n t@{ shape: text, label: "plain note" } --> b')).plan);
		const ids = idsOf(r);
		const t = fake.byId.get(ids.get("n:t") as string) as FakeNode;
		expect(t.fills).toEqual([]);
		expect(t.strokes).toEqual([]);
		const c = fake.byType("CONNECTOR")[0];
		expect(c.endpoints().start).toMatchObject({ endpointNodeId: t.id });
	});

	it("skips groups FigJam refuses with GROUP_SKIPPED and keeps building", async () => {
		const fake = new FakeFigJam({ groupFails: true });
		const { plan } = planFor(fixtureModel("state-full.mmd"));
		expect(plan.elements.some((e) => e.t === "group")).toBe(true);
		const r = await buildOn(fake, plan);
		expect(r.ok).toBe(true);
		expect(r.warnings.map((w: { code: string }) => w.code)).toContain("GROUP_SKIPPED");
		expect(fake.byType("GROUP")).toEqual([]);
	});

	describe("deadline", () => {
		it("rolls back with TIMEOUT when the budget runs out", async () => {
			let now = 0;
			const fake = new FakeFigJam({ clock: () => (now += 50) });
			const { plan } = planFor(fixtureModel("flowchart-edges.mmd"));
			const r = await buildOn(fake, { ...plan, budgetMs: 400 });
			expect(r).toMatchObject({ ok: false, code: "TIMEOUT", rolledBack: true });
			expect(fake.pageNodes()).toEqual([]);
		});

		it("ticks inside the table-cell loop", async () => {
			let now = 0;
			const fake = new FakeFigJam({ clock: () => now, onCall: (m) => (m === "cellAt" ? (now += 100) : undefined) });
			const { plan } = planFor(fixtureModel("er-full.mmd"));
			const r = await buildOn(fake, { ...plan, budgetMs: 1_000 });
			expect(r).toMatchObject({ ok: false, code: "TIMEOUT", stage: "elements" });
			expect(String(r.key)).toMatch(/^n:/);
		});

		it("ticks inside the read-back loop", async () => {
			let now = 0;
			const fake = new FakeFigJam({ clock: () => now, onCall: (m) => (m === "setSharedPluginData" ? (now += 100) : undefined) });
			const { plan } = planFor(fixtureModel("graph-basic.json"));
			const r = await buildOn(fake, { ...plan, budgetMs: 1_000 });
			expect(r).toMatchObject({ ok: false, code: "TIMEOUT", stage: "readback", rolledBack: true });
			expect(fake.pageNodes()).toEqual([]);
		});
	});

	it("yields to the editor every 100 elements", async () => {
		const n = 250;
		const graph: GraphInput = { nodes: Array.from({ length: n }, (_, i) => ({ id: `n${i}` })), edges: Array.from({ length: n - 1 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` })) };
		const fake = new FakeFigJam();
		const { plan } = planFor(modelFor(graph));
		const r = await buildOn(fake, plan);
		expect(r.ok).toBe(true);
		// Element loop and read-back loop each yield once per 100 items.
		expect(fake.timeoutCalls).toBeGreaterThanOrEqual(2 * Math.floor(plan.elements.length / 100));
	});

	describe("undo and view", () => {
		it("a finalized build commits undo before the first create and after the last write, and zooms", async () => {
			const fake = new FakeFigJam();
			const { plan } = planFor(fixtureModel("graph-basic.json"), { view: { zoom: true, select: true } });
			const r = await buildOn(fake, { ...plan, routeCheck: [] });
			expect(r.finalized).toBe(true);
			const ev = fake.events;
			expect(fake.commitUndoCalls).toBe(2);
			expect(ev.indexOf("commitUndo")).toBeLessThan(ev.findIndex((e) => e.startsWith("create:")));
			expect(ev.lastIndexOf("commitUndo")).toBeGreaterThan(ev.map((e) => e.startsWith("create:")).lastIndexOf(true));
			expect(fake.zoomCalls).toHaveLength(1);
			expect(fake.zoomCalls[0].map((n) => n.id)).toEqual([r.rootId]);
			expect(fake.currentPage.selection.map((n) => n.id)).toEqual([r.rootId]);
		});

		it("a build with route checks leaves the trailing undo and the view to finalize", async () => {
			const fake = new FakeFigJam();
			const { plan } = planFor(fixtureModel("flowchart-edges.mmd"), { view: { zoom: true, select: true } });
			expect(plan.routeCheck.length).toBeGreaterThan(0);
			const r = await buildOn(fake, plan);
			expect(r.finalized).toBe(false);
			expect(fake.commitUndoCalls).toBe(1);
			expect(fake.zoomCalls).toHaveLength(0);
			expect(fake.currentPage.selection).toEqual([]);
			const fin = await fake.run(finalizeScript({ diagramId: plan.diagramId, expectFileKey: null, moves: [], resizes: [], reattach: [], view: { zoom: true, select: true }, viewIds: [r.rootId] }));
			expect(fin).toEqual({ ok: true, moved: 0, resized: 0, reattached: 0, failed: 0 });
			expect(fake.commitUndoCalls).toBe(2);
			expect(fake.events[fake.events.length - 1]).toBe("zoom");
			expect(fake.currentPage.selection.map((n) => n.id)).toEqual([r.rootId]);
		});
	});

	it("shapes keep their planned size: FigJam never grows them to fit text, so there is no shape drift", async () => {
		const fake = new FakeFigJam();
		const long = "a label long enough that it wraps onto several lines inside the shape it sits in, and then some more";
		const { plan } = planFor(modelFor(`flowchart LR\n  a["${long}"] --> b[short]`));
		const r = await buildOn(fake, { ...plan, routeCheck: [] });
		expect(r.ok).toBe(true);
		expect(r.drift).toEqual([]);
		for (const [key, w, h] of plan.driftCheck) {
			const n = fake.byId.get(idsOf(r).get(key) as string) as FakeNode;
			expect([Math.round(n.width), Math.round(n.height)]).toEqual([w, h]);
		}
	});

	it("reads back sizes and reports drift when FigJam makes a table taller than planned", async () => {
		const fake = new FakeFigJam({ tableCellInsetX: 220 });
		const { plan } = planFor(modelFor('erDiagram\n  A ||--o{ B : has\n  A { string name "the full legal name printed on every invoice" }\n  B { int id PK "the order number people see" }'));
		const r = await buildOn(fake, { ...plan, routeCheck: [] });
		expect(r.ok).toBe(true);
		expect(r.finalized).toBe(false);
		expect(r.drift.length).toBeGreaterThan(0);
		const sizes = new Map(r.sizes.map((s: [string, number, number]) => [s[0], [s[1], s[2]]]));
		for (const key of r.drift) {
			const planned = plan.driftCheck.find((d) => d[0] === key) as [string, number, number];
			const actual = sizes.get(key) as number[];
			expect(Math.abs(actual[1] - planned[2])).toBeGreaterThan(4);
		}
		expect(idsOf(r).size).toBe(plan.elements.length + 1);
		// The tags hold what FigJam reports, so the grown tables aren't "edits".
		const e = await editsOn(fake, plan.diagramId, 1, r.rootId);
		expect(e.edits.resized).toEqual([]);
	});

	it("exports only risky connectors; a failed export warns ROUTE_CHECK_SKIPPED", async () => {
		const exported: string[] = [];
		const fake = new FakeFigJam({ onCall: (m) => (m === "exportAsync" ? exported.push(m) : undefined) });
		const { plan, layout } = planFor(fixtureModel("flowchart-edges.mmd"));
		const risky = layout.edges.filter((e) => e.risky && !e.skipped && !e.invisible).map((e) => e.key);
		expect(plan.routeCheck.length).toBeGreaterThan(0);
		expect(plan.routeCheck.every((k) => risky.includes(k))).toBe(true);
		expect(plan.routeCheck.length).toBeLessThan(plan.elements.filter((e) => e.t === "connector").length);
		const r = await buildOn(fake, plan);
		expect(r.routes.map((x: { key: string }) => x.key)).toEqual(plan.routeCheck);
		expect(exported).toHaveLength(plan.routeCheck.length);
		for (const x of r.routes) {
			expect(x.svg).toMatch(/^<svg/);
			expect(x.box).toHaveLength(4);
			// FigJam connectors have no absoluteRenderBounds; the weight and color go along for the outline reconstruction.
			expect(x.render).toBeNull();
			expect(x.weight).toBe((fake.byId.get(idsOf(r).get(x.key) as string) as FakeNode).strokeWeight);
			expect(x.color).toMatch(/^#[0-9A-F]{6}$/);
			expect(x.svg).not.toMatch(/stroke=/);
		}

		const failing = new FakeFigJam({ exportFails: () => true });
		const r2 = await buildOn(failing, plan);
		expect(r2.ok).toBe(true);
		expect(r2.routes).toEqual([]);
		expect(r2.warnings.find((w: { code: string }) => w.code === "ROUTE_CHECK_SKIPPED").count).toBe(plan.routeCheck.length);
		// With nothing to correct and no drift, this build finalized itself.
		expect(r2.finalized).toBe(true);
	});

	it("keeps hostile labels as data: backticks, ${}, </script>, quotes, line separators, NUL, emoji", async () => {
		const hostile = ["`backtick`", "${process.exit()}", "</script><script>alert(1)</script>", `"double" 'single'`, `a${LS}b${PS}c`, "nul\u0000byte", "emoji 🚀👩‍💻", "'); figma.closePlugin(); ('"];
		const graph: GraphInput = { nodes: hostile.map((label, i) => ({ id: `n${i}`, label })), edges: [{ from: "n0", to: "n1", label: hostile[2] }] };
		const { plan } = planFor(modelFor(graph));
		const code = buildScript(plan);
		expect(code.includes(LS) || code.includes(PS)).toBe(false);
		assertScriptSyntax(code, "hostile build");
		const fake = new FakeFigJam();
		const r = await buildOn(fake, plan);
		expect(r.ok).toBe(true);
		const ids = idsOf(r);
		const model = modelFor(graph);
		model.graph.nodes.forEach((n) => {
			const shape = fake.byId.get(ids.get(`n:${n.id}`) as string) as FakeNode;
			expect(shape.text?.characters).toBe(n.label.text);
		});
	});
});

// ---------------------------------------------------------------------------
// Finalize
// ---------------------------------------------------------------------------

describe("finalize script", () => {
	it("applies resizes, moves and re-attachments, re-tags p and s, tolerates missing nodes, then commits undo", async () => {
		const fake = new FakeFigJam();
		const { plan } = planFor(fixtureModel("graph-groups.json"));
		const r = await buildOn(fake, plan);
		const ids = idsOf(r);
		const api = ids.get("n:api") as string;
		const section = ids.get("g:frontend") as string;
		const conn = ids.get("e:0") as string;
		const web = ids.get("n:web") as string;
		const undoBefore = fake.commitUndoCalls;
		const payload: FinalizePayload = {
			diagramId: plan.diagramId,
			expectFileKey: null,
			resizes: [{ id: section, w: 900, h: 700 }],
			moves: [
				{ id: api, x: 77, y: 88 },
				{ id: "99:999", x: 0, y: 0 },
			],
			reattach: [
				{ id: conn, start: { nodeId: web, magnet: "RIGHT" }, end: { nodeId: api, magnet: "LEFT" } },
				{ id: conn, start: { nodeId: "99:998", magnet: "TOP" }, end: { nodeId: api, magnet: "TOP" } },
			],
			view: { zoom: false, select: false },
			viewIds: [],
		};
		const out = await fake.run(finalizeScript(payload));
		expect(out).toEqual({ ok: true, moved: 1, resized: 1, reattached: 1, failed: 2 });
		const apiNode = fake.byId.get(api) as FakeNode;
		expect([apiNode.x, apiNode.y]).toEqual([77, 88]);
		expect((tagOf(apiNode) as { p: number[] }).p.slice(0, 2)).toEqual([77, 88]);
		expect((tagOf(fake.byId.get(section) as FakeNode) as { p: number[] }).p.slice(2)).toEqual([900, 700]);
		const c = fake.byId.get(conn) as FakeNode;
		// The refused second re-attachment kept the first one's endpoints.
		expect(c.endpoints().start).toEqual({ endpointNodeId: web, magnet: "RIGHT" });
		expect(c.endpoints().end).toEqual({ endpointNodeId: api, magnet: "LEFT" });
		expect(fake.commitUndoCalls).toBe(undoBefore + 1);
		const e = await editsOn(fake, plan.diagramId, 1, r.rootId);
		expect(e.edits.moved).toEqual([]);
		expect(e.edits.resized).toEqual([]);
		// Finalize's own re-attachment is the build's, not people's: it re-tags what the connector joins.
		expect(e.edits.restyled).toEqual([]);
		expect(e.edits.reconnected).toEqual([]);
	});

	it("re-attaching a connector to another node is the build's adjustment, not an edit, once finalize re-tags it", async () => {
		const fake = new FakeFigJam();
		const { plan } = planFor(fixtureModel("graph-groups.json"));
		const r = await buildOn(fake, plan);
		const ids = idsOf(r);
		// e:0 joins web → api; finalize moves its end to pg (a fallback the plan might pick).
		const payload: FinalizePayload = {
			diagramId: plan.diagramId,
			expectFileKey: null,
			resizes: [],
			moves: [],
			reattach: [{ id: ids.get("e:0") as string, start: { nodeId: ids.get("n:web") as string, magnet: "AUTO" }, end: { nodeId: ids.get("n:pg") as string, magnet: "AUTO" } }],
			view: { zoom: false, select: false },
			viewIds: [],
		};
		expect(await fake.run(finalizeScript(payload))).toMatchObject({ ok: true, reattached: 1 });
		const e = await editsOn(fake, plan.diagramId, 1, r.rootId);
		expect(e.edits.reconnected).toEqual([]);
		expect(JSON.parse((fake.byId.get(ids.get("e:0") as string) as FakeNode).getSharedPluginData("figmaconsole", "dgmEnds"))).toEqual(["n:web", "n:pg"]);
	});
});

// ---------------------------------------------------------------------------
// COMMON and the syntax guard
// ---------------------------------------------------------------------------

describe("COMMON", () => {
	it("hash32 matches the server's FNV-1a", async () => {
		const { hash32 } = await import("../../src/core/diagrams/ids");
		const samples = ["", "a", "foobar", "ü€😀", "{\"k\":[1,2]}"];
		const code = "const P = JSON.parse(" + scriptLiteral(samples) + ");\nconst NS = 'figmaconsole';\n" + COMMON + "\nreturn P.map(hash32);";
		expect(await new FakeFigJam().run(code)).toEqual(samples.map(hash32));
	});

	it("edit detection sees text, moves, reparenting, section shrink (not growth), restyles and additions", async () => {
		const fake = new FakeFigJam();
		const { plan } = planFor(fixtureModel("graph-groups.json"));
		const r = await buildOn(fake, plan);
		const ids = idsOf(r);
		const get = (k: string) => fake.byId.get(ids.get(k) as string) as FakeNode;
		await fake.run("const NS='figmaconsole';\n" + COMMON + "\nawait figma.loadFontAsync({ family: 'Inter', style: 'Medium' });");
		get("n:web").text!.characters = "Web app v2";
		get("n:api").x += 30;
		get("g:jobs").resizeWithoutConstraints(get("g:jobs").width + 200, get("g:jobs").height);
		get("g:frontend").resizeWithoutConstraints(get("g:frontend").width - 50, get("g:frontend").height);
		get("n:pg").fills = [{ type: "SOLID", color: { r: 1, g: 0, b: 0 } }];
		(fake.byId.get(r.rootId) as FakeNode).appendChild(get("n:mobile"));
		const sticky = fake.make("STICKY", { parent: fake.byId.get(r.rootId) as FakeNode });
		const e = await editsOn(fake, plan.diagramId, 1, r.rootId);
		expect(e.edits.textChanged).toEqual([{ key: "n:web", from: "Web app", to: "Web app v2" }]);
		expect(e.edits.moved.sort()).toEqual(["n:api", "n:mobile"]);
		expect(e.edits.resized).toEqual(["g:frontend"]);
		expect(e.edits.restyled).toEqual(["n:pg"]);
		expect(e.edits.added).toEqual([{ id: sticky.id, type: "STICKY", text: "" }]);
		expect(e.hash).toMatch(/^[0-9a-f]{8}$/);
	});

	it("sees renamed sections (subgraph and root), changed shape and line types, and re-attached or detached connectors", async () => {
		const fake = new FakeFigJam();
		const model = fixtureModel("graph-groups.json");
		model.title = "Platform";
		const { plan } = planFor(model);
		const r = await buildOn(fake, plan);
		const ids = idsOf(r);
		const get = (k: string) => fake.byId.get(ids.get(k) as string) as FakeNode;
		const root = fake.byId.get(r.rootId) as FakeNode;
		expect(root.name).toBe("Platform");
		expect(root.getSharedPluginData("figmaconsole", "dgmName")).toBe(root.name);
		expect(get("g:frontend").getSharedPluginData("figmaconsole", "dgmName")).toBe("Frontend");
		// Each connector records what it joins, with the diagram's element keys ('' for a floating end).
		expect(JSON.parse(get("e:0").getSharedPluginData("figmaconsole", "dgmEnds"))).toEqual(["n:web", "n:api"]);
		expect(JSON.parse(get("e:3").getSharedPluginData("figmaconsole", "dgmEnds"))).toEqual(["n:api", "g:jobs"]);
		const before = await editsOn(fake, plan.diagramId, 1, r.rootId);

		get("g:frontend").name = "Clients";
		root.name = "Platform v2";
		get("n:api").shapeType = "DIAMOND";
		get("e:1").connectorLineType = "STRAIGHT";
		get("e:0").connectorEnd = { endpointNodeId: get("n:worker").id, magnet: "AUTO" };
		get("e:2").connectorStart = { position: { x: 5, y: 5 } };
		const e = await editsOn(fake, plan.diagramId, 1, r.rootId);
		expect(e.edits.textChanged).toEqual(
			expect.arrayContaining([
				{ key: "g:frontend", from: "Frontend", to: "Clients" },
				{ key: "root", from: "Platform", to: "Platform v2" },
			]),
		);
		expect(e.edits.textChanged).toHaveLength(2);
		expect(e.edits.restyled.sort()).toEqual(["e:1", "n:api"]);
		expect(e.edits.reconnected.sort()).toEqual(["e:0", "e:2"]);
		expect(e.edits.moved).toEqual([]);
		expect(e.hash).not.toBe(before.hash);

		// Putting everything back is no edit at all.
		get("g:frontend").name = "Frontend";
		root.name = "Platform";
		get("n:api").shapeType = (tagOf(get("n:api")) as { st: string }).st;
		get("e:1").connectorLineType = "ELBOWED";
		get("e:0").connectorEnd = { endpointNodeId: get("n:api").id, magnet: "AUTO" };
		get("e:2").connectorStart = { endpointNodeId: get("n:api").id, magnet: "AUTO" };
		const back = await editsOn(fake, plan.diagramId, 1, r.rootId);
		expect(back.edits).toMatchObject({ textChanged: [], restyled: [], reconnected: [] });

		// Tags from before these fields existed compare what they have: no dgmName, dgmEnds or line type is no edit.
		for (const n of fake.pageNodes()) {
			n.setSharedPluginData("figmaconsole", "dgmName", "");
			n.setSharedPluginData("figmaconsole", "dgmEnds", "");
			const t = tagOf(n) as Record<string, any>;
			if (typeof t.s === "string") n.setSharedPluginData("figmaconsole", "dgmTag", JSON.stringify({ ...t, s: t.s.replace(/\|l[A-Z]+$/, "") }));
		}
		get("e:1").connectorLineType = "CURVED";
		const old = await editsOn(fake, plan.diagramId, 1, r.rootId);
		expect(old.edits).toMatchObject({ textChanged: [], restyled: [], reconnected: [] });
		get("e:1").strokeWeight = 9;
		expect((await editsOn(fake, plan.diagramId, 1, r.rootId)).edits.restyled).toEqual(["e:1"]);
	});

	it("a connector end left loose because people deleted its node is the deletion, not a re-attachment", async () => {
		const fake = new FakeFigJam();
		const { plan } = planFor(fixtureModel("graph-groups.json"));
		const r = await buildOn(fake, plan);
		const ids = idsOf(r);
		const get = (k: string) => fake.byId.get(ids.get(k) as string) as FakeNode;
		// pg goes; e:2 (api → pg) keeps an end on a node that no longer exists (FigJam may also leave it floating).
		get("n:pg").remove();
		const e = await editsOn(fake, plan.diagramId, 1, r.rootId);
		expect(e.edits.deleted).toEqual(["n:pg"]);
		expect(e.edits.reconnected).toEqual([]);
		get("e:2").connectorEnd = { position: { x: 1, y: 1 } };
		expect((await editsOn(fake, plan.diagramId, 1, r.rootId)).edits.reconnected).toEqual([]);
		// Re-attached to another of the diagram's nodes, it is a re-attachment again.
		get("e:2").connectorEnd = { endpointNodeId: get("n:worker").id, magnet: "AUTO" };
		expect((await editsOn(fake, plan.diagramId, 1, r.rootId)).edits.reconnected).toEqual(["e:2"]);
	});

	it("text over the dgmText cap (a large ER table) is compared by hash", async () => {
		const fake = new FakeFigJam();
		const attrs = Array.from({ length: 30 }, (_, i) => `    varchar customer_field_${i} UK "a longer comment describing field ${i}"`).join("\n");
		const { plan } = planFor(modelFor(`erDiagram\n  CUSTOMER {\n${attrs}\n  }\n  CUSTOMER ||--o{ ORDER : places`));
		const r = await buildOn(fake, plan);
		const table = fake.byType("TABLE").find((t) => tagOf(t)?.k === "n:CUSTOMER") as FakeNode;
		expect(table.getSharedPluginData("figmaconsole", "dgmText")).toBe("");
		expect(table.getSharedPluginData("figmaconsole", "dgmTextHash")).toMatch(/^[0-9a-f]{8}$/);
		expect((await editsOn(fake, plan.diagramId, 1, r.rootId)).edits.textChanged).toEqual([]);
		await fake.run("await figma.loadFontAsync({ family: 'Inter', style: 'Medium' });");
		table.cellAt(1, 0).text.characters = "text";
		const e = await editsOn(fake, plan.diagramId, 1, r.rootId);
		expect(e.edits.textChanged).toEqual([{ key: "n:CUSTOMER", from: "", to: expect.stringContaining('"text"') }]);
	});

	it("treats a duplicated node as a copy (same tags, new id): added inside the diagram, never genuine", async () => {
		const fake = new FakeFigJam();
		const { plan } = planFor(fixtureModel("graph-groups.json"));
		const r = await buildOn(fake, plan);
		const before = await editsOn(fake, plan.diagramId, 1, r.rootId);
		const original = fake.byId.get(idsOf(r).get("n:api") as string) as FakeNode;
		const copy = original.clone();
		expect(copy.id).not.toBe(original.id);
		expect(tagOf(copy)).toEqual(tagOf(original));
		const after = await editsOn(fake, plan.diagramId, 1, r.rootId);
		expect(after.genuine).toBe(before.genuine);
		expect(after.copies).toBe(1);
		expect(after.edits.added).toEqual([{ id: copy.id, type: "SHAPE_WITH_TEXT", text: "API" }]);
		expect(after.hash).not.toBe(before.hash);
		// Copying the whole root makes every copied node a copy, and leaves the original unedited.
		(fake.byId.get(r.rootId) as FakeNode).clone();
		const both = await editsOn(fake, plan.diagramId, 1, r.rootId);
		expect(both.genuine).toBe(before.genuine);
		expect(both.copies).toBeGreaterThan(before.genuine);
		expect(both.edits.moved).toEqual([]);
	});
});

describe("syntax guard", () => {
	it("rejects syntax newer than ES2017", () => {
		const bad = ["a?.b", "a ?? b", "a ||= b", "try {} catch {}", "const o = { ...x };", "const { a, ...rest } = o;", "10n", "1_000", "class A { x = 1 }", "class B { #p() {} }", "for await (const x of y) {}", "/a/s"];
		for (const code of bad) expect(scriptSyntaxProblems(code).length).toBeGreaterThan(0);
		expect(scriptSyntaxProblems("const a = [...b]; try { f(); } catch (e) {} return a;")).toEqual([]);
		expect(scriptSyntaxProblems("return (")).not.toEqual([]);
	});

	it.each(GRAPH_FIXTURES)("every generated script is ES2017-safe (%s)", (name) => {
		const { plan } = planFor(fixtureModel(name));
		const model = fixtureModel(name);
		const reqs = collectTexts(model, resolveStyle(undefined, model.kind), LOCAL_LIMITS, { container: "none", title: "T" });
		const texts = reqs.map((r, i) => toMeasureText(r, i));
		assertScriptSyntax(measureFirst(texts, { near: "1:2", inside: "3:4" }), "measure (first batch)");
		assertScriptSyntax(measureScript(measurePayload(texts, null)), "measure (later batch)");
		assertScriptSyntax(buildScript(plan), "build");
		assertScriptSyntax(buildScript(planFor(fixtureModel(name), { container: "none" }).plan), "build (container none)");
		assertScriptSyntax(
			finalizeScript({ diagramId: TEST_DIAGRAM_ID, expectFileKey: null, moves: [{ id: "1:2", x: 1, y: 2 }], resizes: [{ id: "1:3", w: 1, h: 2 }], reattach: [], view: { zoom: true, select: true }, viewIds: ["1:2"] }),
			"finalize",
		);
	});

	it("never interpolates outside the literal and uses figma.editorType", () => {
		const { plan } = planFor(fixtureModel("graph-basic.json"));
		for (const code of [buildScript(plan), measureFirst([]), finalizeScript({ diagramId: TEST_DIAGRAM_ID, expectFileKey: null, moves: [], resizes: [], reattach: [], view: { zoom: false, select: false }, viewIds: [] })]) {
			expect(code.startsWith("const P = JSON.parse(")).toBe(true);
			expect(code).toContain("figma.editorType");
			expect(code).not.toContain("__editorType");
			expect(code.split("JSON.parse(").length).toBeGreaterThan(1);
		}
		// The plan reaches the script only as a JSON literal.
		const labelled = planFor(modelFor({ nodes: [{ id: "x", label: "MARKER_LABEL_42" }] })).plan;
		const code = buildScript(labelled);
		const literalEnd = code.indexOf(");\n");
		expect(code.indexOf("MARKER_LABEL_42")).toBeLessThan(literalEnd);
		expect(code.lastIndexOf("MARKER_LABEL_42")).toBeLessThan(literalEnd);
	});
});

it("shapes carry their planned shapeType, fill and text color", async () => {
	const fake = new FakeFigJam();
	const { plan } = planFor(fixtureModel("graph-basic.json"));
	const r = await buildOn(fake, plan);
	const ids = idsOf(r);
	for (const el of plan.elements.filter((e): e is ShapeElement => e.t === "shape")) {
		const s = fake.byId.get(ids.get(el.key) as string) as FakeNode;
		expect(s.shapeType).toBe(el.shapeType);
		if (el.fill) expect(paintHex(s.fills)).toBe(el.fill);
		if (el.fill === null) expect(s.fills).toEqual([]);
		if (el.text && el.textColor) expect(paintHex(s.text?.fills)).toBe(el.textColor);
	}
	const plannedSticky = plan.elements.find((e) => e.t === "sticky");
	expect(plannedSticky).toBeDefined();
	expect(fake.byType("STICKY")).toHaveLength(1);
});

// ---------------------------------------------------------------------------
// Sequence and gantt drawings
// ---------------------------------------------------------------------------

describe("drawing builds (sequence, gantt)", () => {
	const TYPE_OF: Record<string, string> = {
		shape: "SHAPE_WITH_TEXT",
		connector: "CONNECTOR",
		section: "SECTION",
		text: "TEXT",
		rect: "RECTANGLE",
		line: "LINE",
		group: "GROUP",
	};

	it.each(DRAWING_FIXTURES)("creates the planned node types, attaches lifelines and tags every node (%s)", async (name) => {
		const fake = new FakeFigJam();
		const { plan } = drawingPlanFor(drawingFixture(name));
		const r = await buildOn(fake, plan);
		expect(r.ok).toBe(true);
		expect(r.finalized).toBe(true);
		const want: Record<string, number> = { SECTION: plan.root ? 1 : 0 };
		for (const el of plan.elements) want[TYPE_OF[el.t]] = (want[TYPE_OF[el.t]] ?? 0) + 1;
		for (const [type, n] of Object.entries(want)) expect(fake.byType(type)).toHaveLength(n);
		expect(r.warnings.filter((w: { code: string }) => w.code === "ENDPOINT_FALLBACK")).toEqual([]);
		const ids = idsOf(r);
		for (const node of fake.pageNodes()) {
			const tag = tagOf(node) as Record<string, any>;
			expect(tag.i).toBe(node.id);
			expect(ids.get(tag.k)).toBe(node.id);
		}
		// Lifelines attach to their boxes (created below them in z-order, attached after).
		for (const c of fake.byType("CONNECTOR").filter((n) => String(tagOf(n)?.k).startsWith("x:lifeline:"))) {
			expect((c.connectorStart as { endpointNodeId?: string }).endpointNodeId).toBeDefined();
		}
		// Grid, bands and excluded-day shading are locked.
		for (const el of plan.elements) if ((el.t === "rect" || el.t === "shape") && el.locked) expect((fake.byId.get(ids.get(el.key) as string) as FakeNode).locked).toBe(true);
	});

	it.each(DRAWING_FIXTURES)("a re-measure right after the build reports no edits (%s)", async (name) => {
		for (const container of ["section", "none"] as const) {
			const fake = new FakeFigJam();
			const { plan } = drawingPlanFor(drawingFixture(name), { container });
			const r = await buildOn(fake, plan);
			expect(r.ok).toBe(true);
			const e = await editsOn(fake, plan.diagramId, 1, r.rootId);
			expect(e.edits).toMatchObject({ textChanged: [], moved: [], resized: [], restyled: [], reconnected: [], deleted: [], added: [], foreignConnectors: 0, staleNodes: 0 });
			expect(e.genuine).toBe(plan.elements.length + (plan.root ? 1 : 0) - r.warnings.filter((w: { code: string }) => w.code === "GROUP_SKIPPED").length);
		}
	});

	it("autonumber labels keep the logical label in dgmLabel", async () => {
		const fake = new FakeFigJam();
		const { plan } = drawingPlanFor(drawingFixture("sequence-autonumber.mmd"));
		await buildOn(fake, plan);
		const labels = fake.byType("TEXT").filter((t) => String(tagOf(t)?.k).startsWith("x:msglabel:"));
		const first = labels.find((t) => t.characters === "1. Hello John, how are you?") as FakeNode;
		expect(first.getSharedPluginData("figmaconsole", "dgmLabel")).toBe("Hello John, how are you?");
		const plain = labels.find((t) => t.characters === "unnumbered") as FakeNode;
		expect(plain.getSharedPluginData("figmaconsole", "dgmLabel")).toBe("");
	});

	it.each(DRAWING_FIXTURES)("builds with rect and line substitutes when FigJam refuses them (%s)", async (name) => {
		const fake = new FakeFigJam({ noRectangle: true, noLine: true });
		const { plan } = drawingPlanFor(drawingFixture(name), { caps: { floatingSpace: "absolute", defaultConnectorWeight: 2, connectToGroupChild: true, createRectangle: false, createLine: false } });
		expect(plan.elements.some((e) => e.t === "rect" || e.t === "line")).toBe(false);
		const r = await buildOn(fake, plan);
		expect(r.ok).toBe(true);
		expect(fake.byType("RECTANGLE")).toHaveLength(0);
		expect(fake.byType("LINE")).toHaveLength(0);
	});

	it.each(DRAWING_FIXTURES)("every generated script is ES2017-safe (%s)", (name) => {
		const model = drawingFixture(name);
		const reqs = collectTexts(model, resolveStyle(undefined, model.kind), LOCAL_LIMITS, { container: "none", title: "T" });
		const texts = reqs.map((r, i) => toMeasureText(r, i));
		assertScriptSyntax(measureFirst(texts), "measure");
		assertScriptSyntax(buildScript(drawingPlanFor(model).plan), "build");
		assertScriptSyntax(buildScript(drawingPlanFor(model, { container: "none" }).plan), "build (container none)");
	});
});
