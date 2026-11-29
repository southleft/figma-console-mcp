/**
 * figjam_generate_diagram handler tests (spec §21.2 diagram-tools.test.ts):
 * a mock server for the handler, a real v2 McpServer for tools/list, and
 * FakeFigJam behind the connector. The replace and read cases are in
 * diagram-tools-replace.test.ts.
 */

import { readFileSync } from "fs";
import { join } from "path";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { buildGenerateInputSchema, DIAGRAM_TASK_TOOLS, generateDescription, registerDiagramTools } from "../../src/core/diagram-tools";
import { collectResultIds, defaultProbeCache, ProbeCache, type DiagramConnector } from "../../src/core/diagrams/pipeline";
import { withToolIdentity } from "../../src/core/identity";
import { enableTasksForTools, TASKS_EXTENSION_ID, TaskStore } from "../../src/core/tasks";
import { containsAnyTypeSchema, zodToJsonSchema } from "../helpers/schema";
import type { Rect } from "../../src/core/diagrams/layout/types";
import { FakeFigJam } from "./fake-figjam";
import { fixture } from "./layout-helpers";
import { modelFor } from "./script-helpers";

type Handler = (args: unknown, ctx?: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;

function createMockServer() {
	const tools = new Map<string, { config: Record<string, unknown>; handler: Handler }>();
	return {
		registerTool: jest.fn((name: string, config: Record<string, unknown>, handler: Handler) => {
			tools.set(name, { config, handler });
		}),
		tools,
	};
}

interface Setup {
	call: (args: Record<string, unknown>) => Promise<{ data: Record<string, any>; isError: boolean; text: string }>;
	connector: DiagramConnector & { executeCodeViaUI: jest.Mock };
	results: unknown[];
	log: { info: jest.Mock; warn: jest.Mock };
	server: ReturnType<typeof createMockServer>;
}

/** A tool wired to a FakeFigJam (or to a custom connector), recording what the scripts returned. */
function setup(opts: { fake?: FakeFigJam; connector?: DiagramConnector; getConnector?: () => Promise<DiagramConnector>; isRemoteMode?: boolean; probeCache?: ProbeCache } = {}): Setup {
	const server = createMockServer();
	const fake = opts.fake ?? new FakeFigJam({ fileKey: "file-a" });
	const inner = opts.connector ?? fake.connector();
	const results: unknown[] = [];
	const connector = {
		executeCodeViaUI: jest.fn(async (code: string, timeoutMs?: number, fileKey?: string) => {
			const env = await inner.executeCodeViaUI(code, timeoutMs, fileKey);
			results.push(env);
			return env;
		}),
	};
	const log = { info: jest.fn(), warn: jest.fn() };
	registerDiagramTools(server as never, opts.getConnector ?? (async () => connector), {
		isRemoteMode: opts.isRemoteMode,
		probeCache: opts.probeCache ?? new ProbeCache(),
		logger: log,
		getServerVersion: () => "9.9.9",
		clock: () => 1_764_200_000_000,
	});
	const handler = server.tools.get("figjam_generate_diagram")?.handler as Handler;
	return {
		server,
		connector,
		results,
		log,
		call: async (args) => {
			const r = await handler(args);
			return { data: JSON.parse(r.content[0].text), isError: r.isError === true, text: r.content[0].text };
		},
	};
}

/** The payload a generated script carries (its one JSON literal). */
function payloadOf(code: string): Record<string, any> {
	const start = "const P = JSON.parse(".length;
	const end = code.indexOf(");\nconst NS");
	return JSON.parse(JSON.parse(code.slice(start, end))) as Record<string, any>;
}

const CHAIN = "flowchart TB\n  a[Start] --> b[Middle] --> c[End]";

/**
 * Shapes never grow to fit their text in FigJam (live probe 2026-11-27), so
 * real drift comes from tables, whose rows grow with their text. This ER board
 * drifts on a FakeFigJam that wraps table cells narrower than planned.
 */
const ER_DRIFT = [
	"erDiagram",
	"  CUSTOMER ||--o{ ORDER : places",
	"  ORDER ||--|{ LINE_ITEM : contains",
	"  CUSTOMER {",
	'    string name "the full legal name printed on every invoice"',
	'    string email "where receipts go"',
	"  }",
	"  ORDER {",
	'    int id PK "the order number people see"',
	'    date placed "when it was placed"',
	"  }",
	"  LINE_ITEM {",
	'    int qty "how many were ordered"',
	"  }",
].join("\n");
const driftingTables = () => new FakeFigJam({ fileKey: "file-a", tableCellInsetX: 220 });

describe("registration and schemas", () => {
	it("registers 3 tools by literal name; generate and replace are task tools", () => {
		const { server } = setup();
		for (const name of ["figjam_generate_diagram", "figjam_replace_diagram", "figjam_read_diagram"]) {
			expect(server.registerTool).toHaveBeenCalledWith(name, expect.any(Object), expect.any(Function));
		}
		expect(server.registerTool).toHaveBeenCalledTimes(3);
		const src = readFileSync(join(__dirname, "..", "..", "src", "core", "diagram-tools.ts"), "utf8");
		for (const name of ["figjam_generate_diagram", "figjam_replace_diagram", "figjam_read_diagram"]) expect(src).toMatch(new RegExp(`registerTool\\(\\s*"${name}"`));
		expect(DIAGRAM_TASK_TOOLS).toEqual(["figjam_generate_diagram", "figjam_replace_diagram"]);
	});

	it("schemas are Gemini-safe (no empty schemas, no $ref, no propertyNames)", () => {
		for (const remote of [false, true]) {
			const json = zodToJsonSchema(buildGenerateInputSchema({ isRemoteMode: remote }));
			expect(containsAnyTypeSchema(json)).toEqual([]);
			const text = JSON.stringify(json);
			expect(text).not.toContain("$ref");
			expect(text).not.toContain("propertyNames");
		}
	});

	it("has no propertyNames after withToolIdentity, and no fileKey in Cloud Mode", async () => {
		for (const isRemoteMode of [false, true]) {
			const server = new (withToolIdentity(McpServer))({ name: "t", version: "0" });
			registerDiagramTools(server, async () => ({ executeCodeViaUI: jest.fn() }), { isRemoteMode, logger: { info: jest.fn(), warn: jest.fn() } });
			const [ct, st] = InMemoryTransport.createLinkedPair();
			await server.connect(st);
			const client = new Client({ name: "c", version: "0" });
			await client.connect(ct);
			const { tools } = await client.listTools();
			const tool = tools.find((t) => t.name === "figjam_generate_diagram");
			expect(tool).toBeDefined();
			expect(JSON.stringify(tools)).not.toContain("propertyNames");
			const props = Object.keys((tool?.inputSchema.properties ?? {}) as Record<string, unknown>);
			expect(props).toEqual(expect.arrayContaining(["mermaid", "graph", "title", "direction", "container", "style", "dryRun", "placement"]));
			expect(props.includes("fileKey")).toBe(!isRemoteMode);
			expect(tool?.description).toBe(generateDescription(isRemoteMode));
			await client.close();
			await server.close();
		}
		expect(Object.keys(buildGenerateInputSchema({ isRemoteMode: true }).shape)).not.toContain("fileKey");
	});

	it("descriptions stay under about 1,150 characters; only Local mentions calling replace by name", () => {
		expect(generateDescription(false).length).toBeLessThan(1_200);
		expect(generateDescription(false)).toContain("figjam_replace_diagram by name");
		expect(generateDescription(true)).not.toContain("by name");
		expect(generateDescription(true)).toContain("paired Desktop Bridge plugin");
	});
});

describe("validation", () => {
	it("requires exactly one of mermaid or graph", async () => {
		const { call } = setup();
		const both = await call({ mermaid: CHAIN, graph: { nodes: [{ id: "a" }] } });
		expect(both.isError).toBe(true);
		expect(both.data).toMatchObject({ code: "INVALID_INPUT", error: "Pass either mermaid or graph, not both." });
		const none = await call({});
		expect(none.data).toMatchObject({ code: "INVALID_INPUT", error: "Pass mermaid or graph." });
	});

	// Direct handler calls only (callers that skip the SDK): a real client gets the SDK's own validation text
	// before the handler runs (diagram-tools-hardening.test.ts, "schema violations through a real MCP client").
	it("a direct handler call re-checks the schema, as INVALID_INPUT JSON, without echoing values", async () => {
		const { call } = setup();
		const r = await call({ mermaid: CHAIN, style: { fontSize: 400 } });
		expect(r.isError).toBe(true);
		expect(r.data.code).toBe("INVALID_INPUT");
		expect(r.data.error).toContain("style.fontSize");
	});

	it("validates placement", async () => {
		const { call } = setup();
		expect((await call({ mermaid: CHAIN, placement: { x: 10 } })).data).toMatchObject({ code: "INVALID_INPUT", error: "placement needs both x and y, or neither." });
		expect((await call({ mermaid: CHAIN, placement: { x: 1, y: 2, nearNodeId: "1:2" } })).data).toMatchObject({ code: "INVALID_INPUT" });
		expect((await call({ mermaid: CHAIN, placement: { nearNodeId: "1:2", insideSectionId: "3:4" } })).data).toMatchObject({ code: "INVALID_INPUT" });
	});

	it("rejects a nearNodeId on another page with INVALID_INPUT", async () => {
		const fake = new FakeFigJam();
		const away = fake.make("SHAPE_WITH_TEXT", { parent: fake.addPage("Archive") });
		const { call } = setup({ fake });
		const r = await call({ mermaid: CHAIN, placement: { nearNodeId: away.id.replace(":", "-") } });
		expect(r.data.code).toBe("INVALID_INPUT");
		expect(r.data.error).toContain(`isn't on the current page (it's on "Archive")`);
		expect(fake.byType("SHAPE_WITH_TEXT").filter((n) => n.getSharedPluginData("figmaconsole", "dgm"))).toEqual([]);
	});

	it("places inside a section and grows it; a non-section target is INVALID_INPUT", async () => {
		const fake = new FakeFigJam();
		const sec = fake.make("SECTION", { x: 1000, y: 0, w: 300, h: 200 });
		fake.make("SHAPE_WITH_TEXT", { x: 20, y: 20, w: 100, h: 50, parent: sec });
		const { call } = setup({ fake });
		const r = await call({ mermaid: CHAIN, placement: { insideSectionId: sec.id } });
		expect(r.isError).toBe(false);
		expect(r.data.placement.mode).toBe("inside-section");
		const root = fake.byId.get(r.data.rootNodeId);
		expect(root?.parent).toBe(sec);
		expect([root?.x, root?.y]).toEqual([64, 70 + 64]);
		expect(sec.width).toBeGreaterThanOrEqual((root?.x ?? 0) + (root?.width ?? 0) + 64);
		expect(sec.height).toBeGreaterThanOrEqual((root?.y ?? 0) + (root?.height ?? 0) + 64);

		const shape = fake.make("SHAPE_WITH_TEXT", { x: 0, y: 900 });
		const bad = await call({ mermaid: CHAIN, placement: { insideSectionId: shape.id } });
		expect(bad.data).toMatchObject({ code: "INVALID_INPUT" });
		expect(bad.data.error).toContain("is not a section");
	});

	it("rejects unknown JSON color and shape names with the names to use", async () => {
		const { call } = setup();
		const r = await call({ graph: { nodes: [{ id: "a", color: "blurple" }] } });
		expect(r.data.code).toBe("INVALID_INPUT");
		expect(r.data.error).toContain('"blurple"');
		expect(r.data.error).toContain("lightBlue");
		const s = await call({ graph: { nodes: [{ id: "a", shape: "blob" }] } });
		expect(s.data.code).toBe("INVALID_INPUT");
		expect(s.data.error).toContain("rounded");
	});

	it("reports parse errors with line, column and snippet", async () => {
		const { call, connector } = setup();
		const r = await call({ mermaid: "flowchart LR\n  a[Unclosed --> b" });
		expect(r.isError).toBe(true);
		expect(r.data.code).toBe("MERMAID_PARSE_ERROR");
		expect(r.data.line).toBe(2);
		expect(typeof r.data.column).toBe("number");
		expect(r.data.snippet).toContain("^");
		expect(connector.executeCodeViaUI).not.toHaveBeenCalled();
	});
});

describe("dryRun", () => {
	it("works without a connection and reports layeredSize", async () => {
		const getConnector = jest.fn(async () => {
			throw new Error("No WebSocket client connected");
		});
		const { call } = setup({ getConnector });
		const r = await call({ mermaid: fixture("flowchart-subgraphs.mmd"), dryRun: true, fileKey: "ignored" });
		expect(r.isError).toBe(false);
		expect(r.data).toMatchObject({ success: true, dryRun: true, kind: "flowchart" });
		expect(r.data.layout.layeredSize).toBeGreaterThan(0);
		expect(r.data.layout.densityBudget).toMatchObject({ mode: "local", limit: 10_000, fitsLocal: true, fitsCloud: true });
		expect(r.data.counts.plannedFigJamNodes).toBeGreaterThan(r.data.counts.nodes);
		expect(r.data.estimatedSize.width).toBeGreaterThan(0);
		expect(r.data.summary.nodes[0]).toHaveProperty("id");
		expect(getConnector).not.toHaveBeenCalled();
	});

	it("rejects an over-dense graph before any layout", async () => {
		const dense = readFileSync(join(__dirname, "..", "fixtures", "diagrams", "dense-500x1000.json"), "utf8");
		const r = await setup().call({ graph: JSON.parse(dense), dryRun: true });
		expect(r.data.code).toBe("LIMIT_EXCEEDED");
	});
});

describe("generate", () => {
	it("measures then builds (two calls), passes fileKey through and unwraps .result", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const { call, connector } = setup({ fake });
		const r = await call({ mermaid: CHAIN, fileKey: "file-a", title: "Checkout" });
		expect(r.isError).toBe(false);
		expect(connector.executeCodeViaUI).toHaveBeenCalledTimes(2);
		for (const c of connector.executeCodeViaUI.mock.calls) {
			expect(c[2]).toBe("file-a");
			expect(typeof c[1]).toBe("number");
		}
		expect(r.data).toMatchObject({
			success: true,
			kind: "flowchart",
			title: "Checkout",
			counts: { shapes: 3, connectors: 2, sections: 1, total: 6 },
			layout: { engine: "dagre", passes: 2, sizes: "measured", routeCorrections: 0 },
			placement: { mode: "auto-viewport" },
		});
		expect(r.data.diagramId).toMatch(/^dgm_[a-z0-9]{10}$/);
		const root = fake.byId.get(r.data.rootNodeId);
		expect(root?.type).toBe("SECTION");
		expect(root?.name).toBe("Checkout");
		expect(Object.keys(r.data.nodeIds)).toEqual(["a", "b", "c"]);
		expect(fake.byId.get(r.data.nodeIds.a)?.text?.characters).toBe("Start");
		expect(r.data.edgeIds).toEqual([
			{ from: "a", to: "b", index: 0, id: expect.any(String) },
			{ from: "b", to: "c", index: 1, id: expect.any(String) },
		]);
		expect(r.data.bounds).toEqual({ x: expect.any(Number), y: expect.any(Number), width: root?.width, height: root?.height });
		const meta = JSON.parse(root?.getSharedPluginData("figmaconsole", "dgmMeta") ?? "{}");
		expect(meta).toMatchObject({ v: 2, diagramId: r.data.diagramId, rootId: root?.id, kind: "flowchart", revision: 1, serverVersion: "9.9.9", options: { container: "section", title: "Checkout" } });
		expect(meta.source).toMatchObject({ format: "mermaid", stored: true, text: CHAIN });
		expect(fake.commitUndoCalls).toBe(2);
		expect(fake.zoomCalls).toHaveLength(1);
	});

	it("parallel calls draw one at a time, so each lands beside the previous instead of on top of it", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const { call } = setup({ fake });
		// Found live: six diagrams generated at once landed at two x positions, overlapping.
		const rs = await Promise.all([1, 2, 3].map((i) => call({ mermaid: CHAIN, title: `D${i}` })));
		for (const r of rs) expect(r.isError).toBe(false);
		const boxes = rs.map((r) => r.data.bounds as { x: number; y: number; width: number; height: number });
		for (let i = 0; i < boxes.length; i++)
			for (let j = i + 1; j < boxes.length; j++) {
				const a = boxes[i], b = boxes[j];
				const overlap = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
				expect(overlap).toBe(false);
			}
		// A dry run doesn't wait for drawing calls.
		const dry = await call({ mermaid: CHAIN, dryRun: true });
		expect(dry.isError).toBe(false);
	});

	it("shapes come out exactly as planned (FigJam doesn't grow them), so a plain build takes two passes", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const { call, connector } = setup({ fake });
		const r = await call({ mermaid: "flowchart TB\n  a[A label long enough to wrap onto a second line inside its shape] --> b[Middle] --> c[End]" });
		expect(r.isError).toBe(false);
		expect(connector.executeCodeViaUI).toHaveBeenCalledTimes(2);
		expect(r.data.layout.passes).toBe(2);
		expect(r.data.warnings.map((w: { code: string }) => w.code)).not.toContain("SIZE_DRIFT");
	});

	it("takes a third (finalize) pass when FigJam made a table taller than planned", async () => {
		const fake = driftingTables();
		const { call, connector } = setup({ fake });
		const r = await call({ mermaid: ER_DRIFT });
		expect(r.isError).toBe(false);
		expect(connector.executeCodeViaUI).toHaveBeenCalledTimes(3);
		expect(r.data.layout.passes).toBe(3);
		expect(r.data.warnings.map((w: { code: string }) => w.code)).toContain("SIZE_DRIFT");
		// One undo step: the build's leading commit, then finalize's trailing one.
		expect(fake.commitUndoCalls).toBe(2);
		expect(fake.zoomCalls).toHaveLength(1);
		// Tables no longer overlap each other after the relayout with their real sizes.
		const tables = Object.values(r.data.nodeIds as Record<string, string>).map((id) => fake.byId.get(id)?.absRect() as Rect);
		for (let i = 0; i < tables.length; i++) {
			for (let j = i + 1; j < tables.length; j++) {
				const a = tables[i];
				const b = tables[j];
				expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y).toBe(true);
			}
		}
	});

	it("takes a third pass to check and correct risky routes", async () => {
		// The fake routes every connector straight through the middle, which hits shapes.
		const fake: FakeFigJam = new FakeFigJam({
			routeOverride: (c): Array<{ x: number; y: number }> | null => {
				const { start, end } = c.endpoints();
				if (!("endpointNodeId" in start) || !("endpointNodeId" in end)) return null;
				const a: Rect | undefined = fake.byId.get(start.endpointNodeId)?.absRect();
				const b: Rect | undefined = fake.byId.get(end.endpointNodeId)?.absRect();
				return a && b ? [{ x: a.x + a.w / 2, y: a.y + a.h / 2 }, { x: b.x + b.w / 2, y: b.y + b.h / 2 }] : null;
			},
		});
		const { call, connector } = setup({ fake });
		const r = await call({ mermaid: "flowchart TB\n  a --> b --> c\n  a --> c" });
		expect(r.isError).toBe(false);
		expect(connector.executeCodeViaUI).toHaveBeenCalledTimes(3);
		expect(r.data.layout.passes).toBe(3);
		expect(r.data.layout.routeCorrections).toBeGreaterThanOrEqual(1);
		const fin = payloadOf(connector.executeCodeViaUI.mock.calls[2][0]);
		expect(fin.reattach.length).toBe(r.data.layout.routeCorrections);
		expect(fake.commitUndoCalls).toBe(2);
	});

	it("caches probes per file key: a second call skips them, a different board runs them", async () => {
		const cache = new ProbeCache();
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const s = setup({ fake, probeCache: cache });
		await s.call({ mermaid: CHAIN, fileKey: "file-a" });
		expect(payloadOf(s.connector.executeCodeViaUI.mock.calls[0][0]).probesFor).toBeNull();
		expect((s.results[0] as { result: { probes: unknown } }).result.probes).not.toBeNull();
		expect(cache.get("file-a")).toBeDefined();

		await s.call({ mermaid: CHAIN, fileKey: "file-a" });
		const second = s.connector.executeCodeViaUI.mock.calls[2][0];
		expect(payloadOf(second).probesFor).toBe("file-a");
		expect((s.results[2] as { result: { probes: unknown } }).result.probes).toBeNull();

		// Same cache, but the call lands on another board: the script probes anyway.
		const other = setup({ fake: new FakeFigJam({ fileKey: "file-b" }), probeCache: cache });
		await other.call({ mermaid: CHAIN, fileKey: "file-a" });
		expect(payloadOf(other.connector.executeCodeViaUI.mock.calls[0][0]).probesFor).toBe("file-a");
		expect((other.results[0] as { result: { probes: unknown } }).result.probes).not.toBeNull();
		expect(cache.get("file-b")).toBeDefined();
	});

	it("without an injected cache, each Cloud registration caches probes on its own; Local uses the process cache", async () => {
		/** A registration with no probeCache option, as src/index.ts and src/local.ts make them. */
		const bare = (fileKey: string, isRemoteMode: boolean) => {
			const server = createMockServer();
			const inner = new FakeFigJam({ fileKey }).connector();
			const codes: string[] = [];
			const connector = { executeCodeViaUI: async (code: string, t?: number, k?: string) => (codes.push(code), inner.executeCodeViaUI(code, t, k)) };
			registerDiagramTools(server as never, async () => connector, { isRemoteMode, logger: { info: jest.fn(), warn: jest.fn() }, getServerVersion: () => "9.9.9" });
			const handler = server.tools.get("figjam_generate_diagram")?.handler as Handler;
			return {
				codes,
				generate: async () => expect((await handler({ mermaid: CHAIN })).isError).not.toBe(true),
			};
		};
		defaultProbeCache.delete("file-cloud");
		defaultProbeCache.delete("file-local");
		try {
			// Cloud session A: the second call reuses A's own probes.
			const a = bare("file-cloud", true);
			await a.generate();
			await a.generate();
			const aMeasures = a.codes.filter((c) => "probesFor" in payloadOf(c) && payloadOf(c).probes === true).map((c) => payloadOf(c).probesFor);
			expect(aMeasures).toEqual([null, "file-cloud"]);
			// Nothing a Cloud session's plugin reported reached the module-wide cache another tenant would read.
			expect(defaultProbeCache.get("file-cloud")).toBeUndefined();
			// Local Mode (one user per process) still caches in the module-wide cache.
			await bare("file-local", false).generate();
			expect(defaultProbeCache.get("file-local")).toBeDefined();
		} finally {
			defaultProbeCache.delete("file-cloud");
			defaultProbeCache.delete("file-local");
		}
	});

	it("draws in the probed floating space and builds an ER diagram as tables", async () => {
		const fake = new FakeFigJam({ floatingSpace: "parent" });
		const { call } = setup({ fake });
		const r = await call({ mermaid: fixture("er-full.mmd") });
		expect(r.isError).toBe(false);
		expect(r.data.counts.tables).toBeGreaterThan(0);
		expect(fake.byId.get(r.data.nodeIds.CUSTOMER)?.type).toBe("TABLE");
	});

	it("draws ER entities as shapes when FigJam refuses table connectors", async () => {
		const fake = new FakeFigJam({ reject: [{ type: "TABLE" }] });
		const { call } = setup({ fake });
		const r = await call({ mermaid: fixture("er-full.mmd") });
		expect(r.isError).toBe(false);
		expect(r.data.counts.tables).toBe(0);
		expect(r.data.warnings.map((w: { code: string }) => w.code)).toContain("ER_TABLES_UNAVAILABLE");
		const customer = fake.byId.get(r.data.nodeIds.CUSTOMER);
		expect(customer?.type).toBe("SHAPE_WITH_TEXT");
		expect(customer?.text?.characters.split("\n")[0]).toBe("CUSTOMER");
	});

	it("generates JSON graphs and container none", async () => {
		const fake = new FakeFigJam();
		const { call } = setup({ fake });
		const r = await call({ graph: JSON.parse(fixture("graph-groups.json")), container: "none", title: "Services", placement: { x: 100, y: 200 } });
		expect(r.isError).toBe(false);
		expect(r.data.rootNodeId).toBeNull();
		expect(r.data.placement.mode).toBe("explicit");
		const title = fake.byType("TEXT").find((t) => t.characters === "Services");
		expect(title).toBeDefined();
		// Content starts at the requested point: the title is the top-left-most element.
		expect(r.data.bounds.x).toBe(100);
		expect(r.data.bounds.y).toBe(200);
		expect(r.data.next).toContain("graph })");
	});

	it("keeps __proto__ and constructor as own keys in the output maps", async () => {
		const { call } = setup();
		const r = await call({ mermaid: fixture("flowchart-proto-ids.mmd") });
		expect(r.isError).toBe(false);
		expect(r.text).toContain('"__proto__":"');
		for (const id of ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"]) {
			expect(Object.prototype.hasOwnProperty.call(r.data.nodeIds, id)).toBe(true);
		}
	});

	it("caps nodeIds and edgeIds and says so", async () => {
		const model = modelFor({ nodes: [{ id: "a" }, { id: "b" }, { id: "c" }], edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "a", to: "c" }], groups: [{ id: "g" }] });
		const ids = new Map([
			["n:a", "1:1"],
			["n:b", "1:2"],
			["n:c", "1:3"],
			["e:0", "1:4"],
			["e:1", "1:5"],
			["e:2", "1:6"],
			["g:g", "1:7"],
		]);
		const r = collectResultIds(model.graph, ids, 2);
		expect(Object.keys(r.nodeIds)).toEqual(["a", "b"]);
		expect(r.nodeIdsTruncated).toBe(true);
		expect(r.edgeIds.map((e) => e.index)).toEqual([0, 1]);
		expect(r.edgeIdsTruncated).toBe(true);
		expect(r.groupIds).toEqual(Object.assign(Object.create(null), { g: "1:7" }));
	});

	it("truncates edgeIds past 500 in a real build", async () => {
		const n = 260;
		const nodes = Array.from({ length: n }, (_, i) => ({ id: `n${i}` }));
		const edges = Array.from({ length: n - 1 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` }));
		// 518 edges: a chain plus a parallel twin of every link (multigraph; cheap to lay out).
		const graph = { direction: "LR" as const, nodes, edges: [...edges, ...edges] };
		const r = await setup().call({ graph });
		expect(r.isError).toBe(false);
		expect(r.data.edgeIds).toHaveLength(500);
		expect(r.data.edgeIdsTruncated).toBe(true);
		expect(r.data.nodeIdsTruncated).toBeUndefined();
	}, 30_000);

	it("next: Local says to call replace by name and mentions FIGMA_TOOLSETS; Cloud doesn't", async () => {
		const local = await setup().call({ mermaid: CHAIN });
		expect(local.data.next).toContain("by name");
		expect(local.data.next).toContain("FIGMA_TOOLSETS");
		expect(local.data.next).toContain(`figjam_replace_diagram({ diagramId: "${local.data.diagramId}", mermaid })`);
		const remote = await setup({ isRemoteMode: true }).call({ mermaid: CHAIN });
		expect(remote.isError).toBe(false);
		expect(remote.data.next).not.toContain("FIGMA_TOOLSETS");
		expect(remote.data.next).not.toContain("by name");
	});

	it("Cloud Mode never passes a fileKey and applies Cloud caps", async () => {
		const s = setup({ isRemoteMode: true });
		const r = await s.call({ mermaid: CHAIN, fileKey: "file-a" });
		expect(r.isError).toBe(false);
		for (const c of s.connector.executeCodeViaUI.mock.calls) expect(c.length).toBe(2);
		const big = { nodes: Array.from({ length: 301 }, (_, i) => ({ id: `n${i}` })) };
		const over = await s.call({ graph: big, dryRun: true });
		expect(over.data).toMatchObject({ code: "LIMIT_EXCEEDED" });
		expect(over.data.details).toMatchObject({ max: 300, mode: "cloud" });
	});
});

describe("bridge failures", () => {
	const failing = (env: unknown | Error) => ({
		executeCodeViaUI: jest.fn(async () => {
			if (env instanceof Error) throw env;
			return env;
		}),
	});

	it("getDesktopConnector throwing → NOT_CONNECTED", async () => {
		const { call } = setup({
			getConnector: async () => {
				throw new Error("Desktop Bridge isn't running");
			},
		});
		const r = await call({ mermaid: CHAIN });
		expect(r.data).toMatchObject({ code: "NOT_CONNECTED", details: { bridgeMessage: "Desktop Bridge isn't running" } });
	});

	it.each([
		[new Error("The plugin is still busy with an earlier EXECUTE_CODE command (12s)."), "BRIDGE_BUSY", undefined],
		[new Error("WebSocket command EXECUTE_CODE timed out after 15000ms"), "TIMEOUT", "unknown"],
		[{ success: false, error: "Error: Execution timed out after 15000ms" }, "TIMEOUT", "unknown"],
		[{ success: false, error: "Syntax error: Unexpected token '?'" }, "SCRIPT_ERROR", undefined],
		[{ success: false, error: "TypeError: something odd" }, "BRIDGE_ERROR", undefined],
		[undefined, "BRIDGE_ERROR", undefined],
	])("maps %p to %s", async (env, code, rolledBack) => {
		const { call } = setup({ connector: failing(env) });
		const r = await call({ mermaid: CHAIN });
		expect(r.isError).toBe(true);
		expect(r.data.code).toBe(code);
		expect(r.data.rolledBack).toBe(rolledBack);
		if (env instanceof Error) expect(r.data.details.bridgeMessage).toBe(env.message);
		if (env && !(env instanceof Error)) expect(r.data.details.bridgeMessage).toBe((env as { error: string }).error);
		if (code === "TIMEOUT") expect(r.data.hint).not.toContain("Nothing was left");
	});

	it("NOT_FIGJAM names the editor type and the file", async () => {
		const { call } = setup({ fake: new FakeFigJam({ editorType: "figma", fileName: "Design System" }) });
		const r = await call({ mermaid: CHAIN });
		expect(r.data.code).toBe("NOT_FIGJAM");
		expect(r.data.error).toContain('"Design System"');
		expect(r.data.error).toContain("Figma Design");
		expect(r.data.error).toContain("figma");
		expect(r.data.hint).toContain("fileKey");
	});

	it("a build failure is reported as rolled back, with the stage", async () => {
		const fake = new FakeFigJam();
		const inner = fake.connector();
		let calls = 0;
		// Fail the build's first connector (the measure probes create connectors too).
		const connector = {
			executeCodeViaUI: async (code: string, t?: number, k?: string) => {
				if (++calls === 2) fake.opts.failOn = [{ method: "createConnector", nth: 1 }];
				return inner.executeCodeViaUI(code, t, k);
			},
		};
		const { call } = setup({ fake, connector });
		const r = await call({ mermaid: CHAIN });
		expect(r.data).toMatchObject({ code: "BUILD_FAILED", rolledBack: true, details: { stage: "elements" } });
		expect(fake.pageNodes()).toEqual([]);
	});

	it("an unexpected script result is a BRIDGE_ERROR, not a crash", async () => {
		const { call } = setup({ connector: failing({ success: true, result: { ok: true, nonsense: 1 } }) });
		const r = await call({ mermaid: CHAIN });
		expect(r.data.code).toBe("BRIDGE_ERROR");
	});

	it("a failed finalize still succeeds, with FINALIZE_FAILED", async () => {
		const fake = driftingTables();
		const inner = fake.connector();
		let calls = 0;
		const connector = {
			executeCodeViaUI: async (code: string, t?: number, k?: string) => (++calls === 3 ? { success: false, error: "WebSocket command EXECUTE_CODE timed out" } : inner.executeCodeViaUI(code, t, k)),
		};
		const r = await setup({ connector }).call({ mermaid: ER_DRIFT });
		expect(r.isError).toBe(false);
		expect(r.data.success).toBe(true);
		expect(r.data.warnings.map((w: { code: string }) => w.code)).toContain("FINALIZE_FAILED");
	});
});

describe("logging", () => {
	it("never logs source text, labels, plugin data or bridge messages", async () => {
		const secret = "SECRET_LABEL_7781";
		const fake = new FakeFigJam();
		const s = setup({ fake });
		await s.call({ mermaid: `flowchart LR\n  a[${secret}] -->|${secret}| b` });
		await s.call({ mermaid: `flowchart LR\n  a[${secret} --> b` });
		const bad = setup({ connector: { executeCodeViaUI: async () => ({ success: false, error: `Error: ${secret}` }) } });
		await bad.call({ mermaid: `flowchart LR\n  a[${secret}] --> b` });
		const logged = JSON.stringify([...s.log.info.mock.calls, ...s.log.warn.mock.calls, ...bad.log.info.mock.calls, ...bad.log.warn.mock.calls]);
		expect(logged).not.toContain(secret);
		expect(logged).not.toContain("flowchart LR");
		expect(logged).not.toContain("dgmTag");
		expect(s.log.info).toHaveBeenCalledWith(expect.objectContaining({ kind: "flowchart", nodes: 2 }), "diagram generated");
		expect(bad.log.warn).toHaveBeenCalledWith(expect.objectContaining({ code: "BRIDGE_ERROR" }), "diagram tool failed");
	});
});

describe("MCP Tasks", () => {
	it("generate runs as a task when the request supports the extension", async () => {
		const store = new TaskStore();
		const fake = new FakeFigJam();
		const server = new (withToolIdentity(McpServer))({ name: "t", version: "0" });
		registerDiagramTools(server, async () => fake.connector(), { logger: { info: jest.fn(), warn: jest.fn() }, probeCache: new ProbeCache() });
		expect(enableTasksForTools(server, DIAGRAM_TASK_TOOLS, { store })).toEqual(["figjam_generate_diagram", "figjam_replace_diagram"]);
		const tool = (server as unknown as { _registeredTools: Record<string, { handler: Handler }> })._registeredTools.figjam_generate_diagram;
		const ctx = { mcpReq: { envelope: { "io.modelcontextprotocol/clientCapabilities": { extensions: { [TASKS_EXTENSION_ID]: {} } } } } };
		const handle = (await tool.handler({ mermaid: CHAIN }, ctx)) as unknown as { resultType: string; taskId: string };
		expect(handle.resultType).toBe("task");
		let view = store.get(handle.taskId);
		for (let i = 0; i < 200 && view?.status === "working"; i++) {
			await new Promise((r) => setTimeout(r, 5));
			view = store.get(handle.taskId);
		}
		expect(view?.status).toBe("completed");
		const content = (view?.result as { content: Array<{ text: string }> }).content;
		expect(JSON.parse(content[0].text)).toMatchObject({ success: true, kind: "flowchart" });
		// Without the extension the same tool answers synchronously.
		const sync = await tool.handler({ mermaid: CHAIN, dryRun: true }, {});
		expect(JSON.parse(sync.content[0].text)).toMatchObject({ success: true, dryRun: true });
	});

	it("replace runs as a task too, and its confirmation travels as input_required", async () => {
		const store = new TaskStore();
		const fake = new FakeFigJam();
		const server = new (withToolIdentity(McpServer))({ name: "t", version: "0" });
		registerDiagramTools(server, async () => fake.connector(), { logger: { info: jest.fn(), warn: jest.fn() }, probeCache: new ProbeCache() });
		enableTasksForTools(server, DIAGRAM_TASK_TOOLS, { store });
		const tools = (server as unknown as { _registeredTools: Record<string, { handler: Handler }> })._registeredTools;
		const plain = { mcpReq: { envelope: {} } };
		const g = JSON.parse((await tools.figjam_generate_diagram.handler({ mermaid: CHAIN }, plain)).content[0].text);
		(fake.byId.get(g.nodeIds.b) as { text: { characters: string } }).text.characters = "edited";
		const caps = { extensions: { [TASKS_EXTENSION_ID]: {} }, elicitation: { form: {} } };
		const ctx = { mcpReq: { envelope: { "io.modelcontextprotocol/clientCapabilities": caps } } };
		const handle = (await tools.figjam_replace_diagram.handler({ diagramId: g.diagramId, mermaid: CHAIN }, ctx)) as unknown as { resultType: string; taskId: string };
		expect(handle.resultType).toBe("task");
		let view = store.get(handle.taskId);
		for (let i = 0; i < 200 && view?.status === "working"; i++) {
			await new Promise((r) => setTimeout(r, 5));
			view = store.get(handle.taskId);
		}
		expect(view?.status).toBe("input_required");
		expect(fake.byId.get(g.rootNodeId)).toBeDefined();
		expect((fake.byId.get(g.rootNodeId) as { removed: boolean }).removed).toBe(false);
	});
});

describe("sequence, gantt and architecture", () => {
	it("draws a sequence diagram in two calls; nodeIds map participants to their top boxes and edgeIds list messages", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const { call, connector } = setup({ fake });
		const r = await call({ mermaid: fixture("sequence-full.mmd") });
		expect(r.isError).toBe(false);
		expect(connector.executeCodeViaUI).toHaveBeenCalledTimes(2);
		expect(r.data).toMatchObject({ success: true, kind: "sequence", title: "Checkout", layout: { engine: "sequence", passes: 2, sizes: "measured" } });
		expect(Object.keys(r.data.nodeIds)).toEqual(["U", "W", "API", "DB", "Q", "M"]);
		for (const id of Object.values(r.data.nodeIds) as string[]) expect(fake.byId.get(id)?.type).toBe("SHAPE_WITH_TEXT");
		expect(r.data.edgeIds).toHaveLength(19);
		expect(r.data.edgeIds[0]).toMatchObject({ from: "U", to: "W", index: 0 });
		expect(r.data.edgeIds.every((e: { id: string }) => fake.byId.get(e.id)?.type === "CONNECTOR")).toBe(true);
		expect(r.data.warnings.map((w: { code: string }) => w.code)).not.toContain("ENDPOINT_FALLBACK");
	});

	it("draws a gantt chart: nodeIds map tasks to bars, dependencies when asked, today from gantt.today", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const { call } = setup({ fake });
		const r = await call({ mermaid: fixture("gantt-full.mmd"), gantt: { showDependencies: true, today: "2024-01-20" } });
		expect(r.isError).toBe(false);
		expect(r.data).toMatchObject({ kind: "gantt", layout: { engine: "gantt", tickInterval: expect.any(String) } });
		expect(Object.keys(r.data.nodeIds)).toEqual(["des1", "des2", "des3", "dev1", "dev2", "dev3", "frz", "rel", "task1"]);
		expect(r.data.edgeIds.map((e: { from: string; to: string }) => `${e.from}>${e.to}`)).toEqual(["des1>des2", "des2>des3", "des2>dev1", "des2>dev2", "dev1>dev3", "dev2>dev3"]);
		expect(fake.pageNodes().some((n) => (n.getSharedPluginData("figmaconsole", "dgmTag") || "").includes('"k":"x:today:0"'))).toBe(true);
		const none = await setup({ fake: new FakeFigJam() }).call({ mermaid: fixture("gantt-full.mmd") });
		expect(none.data.edgeIds).toEqual([]);
	});

	it("draws an architecture diagram on the grid with declared sides", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const { call } = setup({ fake });
		const r = await call({ mermaid: fixture("architecture.mmd") });
		expect(r.isError).toBe(false);
		expect(r.data).toMatchObject({ kind: "architecture", layout: { engine: "grid", layeredSize: 0 } });
		expect(Object.keys(r.data.groupIds)).toEqual(["cloud_net", "api"]);
		const c = fake.byId.get(r.data.edgeIds[0].id) as unknown as { connectorStart: { magnet: string }; connectorEnd: { magnet: string } };
		expect([c.connectorStart.magnet, c.connectorEnd.magnet]).toEqual(["RIGHT", "LEFT"]);
	});

	it("substitutes rects and lines when the probes say FigJam refuses them", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a", noRectangle: true, noLine: true });
		const r = await setup({ fake }).call({ mermaid: fixture("sequence-full.mmd") });
		expect(r.isError).toBe(false);
		expect(fake.byType("RECTANGLE")).toHaveLength(0);
		expect(fake.byType("LINE")).toHaveLength(0);
	});

	it("dryRun reports sequence and gantt counts and summaries without a connection", async () => {
		const { call } = setup({
			getConnector: async () => {
				throw new Error("not connected");
			},
		});
		const s = await call({ mermaid: fixture("sequence-full.mmd"), dryRun: true });
		expect(s.data).toMatchObject({ success: true, dryRun: true, kind: "sequence", counts: { participants: 6, messages: 19, notes: 2, blocks: 7 } });
		expect(s.data.counts.plannedFigJamNodes).toBeGreaterThan(50);
		expect(s.data.summary.participants[0]).toEqual({ id: "U", label: "User", type: "actor" });
		const g = await call({ mermaid: fixture("gantt-full.mmd"), dryRun: true });
		expect(g.data).toMatchObject({ kind: "gantt", counts: { sections: 3, tasks: 9, milestones: 1 } });
		expect(g.data.summary.tasks[0]).toMatchObject({ id: "des1", name: "Research", section: "Design", start: "2024-01-01T00:00:00.000Z", tags: ["done"] });
		expect(g.data.estimatedSize.width).toBeGreaterThan(600);
	});

	it("parse errors in the new types carry line and snippet", async () => {
		const r = await setup().call({ mermaid: "gantt\n  A : a, after b, 1d\n  B : b, after a, 1d" });
		expect(r.isError).toBe(true);
		expect(r.data).toMatchObject({ code: "MERMAID_PARSE_ERROR", line: 2 });
		expect(r.data.error).toMatch(/a → b → a/);
	});
});
