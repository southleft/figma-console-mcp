/**
 * figjam_replace_diagram and figjam_read_diagram (spec §21.2: the replace and
 * read cases of diagram-tools.test.ts and plugin-scripts.test.ts). Handlers run
 * on a mock server with FakeFigJam behind the connector, so every case checks
 * what is actually left on the board.
 */

import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { buildReadInputSchema, buildReplaceInputSchema, readDescription, registerDiagramTools, replaceDescription } from "../../src/core/diagram-tools";
import { ProbeCache, replaceSummary, type DiagramConnector, type SurveyEdits } from "../../src/core/diagrams/pipeline";
import { buildScript, measureScript, readScript, replaceSurveyPayload, scriptLiteral } from "../../src/core/diagrams/plugin-scripts";
import { withToolIdentity } from "../../src/core/identity";
import { containsAnyTypeSchema, zodToJsonSchema } from "../helpers/schema";
import { FakeFigJam, tagOf, type FakeNode } from "./fake-figjam";
import { fixture } from "./layout-helpers";
import { fixtureModel, planFor } from "./script-helpers";
import { assertScriptSyntax } from "./script-syntax";

type ToolResult = { content?: Array<{ type: string; text: string }>; isError?: boolean; resultType?: string; inputRequests?: Record<string, unknown> };
type Handler = (args: unknown, ctx?: unknown) => Promise<ToolResult>;

interface Called {
	data: Record<string, any>;
	isError: boolean;
	raw: ToolResult;
}

const NS = "figmaconsole";
const CHAIN = "flowchart LR\n  a[Start] --> b[Pay] --> c[Done]";
const CHAIN2 = "flowchart LR\n  a[Start] --> b[Pay] --> c[Done] --> d[Archive]";

/** A client that can show forms (elicitation), optionally answering earlier requests. */
function formCtx(inputResponses?: Record<string, unknown>) {
	return { mcpReq: { inputResponses, envelope: { "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } } } };
}
/** A v2 client without form support. */
const NO_FORM_CTX = { mcpReq: { envelope: { "io.modelcontextprotocol/clientCapabilities": {} } } };

function setup(opts: { fake?: FakeFigJam; wrap?: (inner: DiagramConnector, fake: FakeFigJam) => DiagramConnector; isRemoteMode?: boolean } = {}) {
	const fake = opts.fake ?? new FakeFigJam({ fileKey: "file-a" });
	const tools = new Map<string, Handler>();
	const server = {
		registerTool: jest.fn((name: string, _config: unknown, handler: Handler) => {
			tools.set(name, handler);
		}),
	};
	const inner = fake.connector();
	const connector = opts.wrap ? opts.wrap(inner, fake) : inner;
	const log = { info: jest.fn(), warn: jest.fn() };
	registerDiagramTools(server as never, async () => connector, { probeCache: new ProbeCache(), logger: log, getServerVersion: () => "9.9.9", isRemoteMode: opts.isRemoteMode });
	const call = async (name: string, args: Record<string, unknown>, ctx?: unknown): Promise<Called> => {
		const r = await (tools.get(name) as Handler)(args, ctx);
		const data = r.content ? (JSON.parse(r.content[0].text) as Record<string, any>) : {};
		return { data, isError: r.isError === true, raw: r };
	};
	return { fake, call, log, server, tools };
}

/** Replaces the build script's payload (the one JSON literal) with a modified copy. */
function rewritePayload(code: string, edit: (p: Record<string, any>) => void): string {
	const start = "const P = JSON.parse(".length;
	const end = code.indexOf(");\nconst NS");
	const p = JSON.parse(JSON.parse(code.slice(start, end))) as Record<string, any>;
	edit(p);
	return "const P = JSON.parse(" + scriptLiteral(p) + code.slice(end);
}

function payloadOf(code: string): Record<string, any> {
	const start = "const P = JSON.parse(".length;
	const end = code.indexOf(");\nconst NS");
	return JSON.parse(JSON.parse(code.slice(start, end))) as Record<string, any>;
}

const isBuild = (code: string) => code.includes("stage = 'edits-recheck'");
const isReplaceBuild = (code: string) => isBuild(code) && payloadOf(code).replace !== undefined;

function ofDiagram(fake: FakeFigJam, diagramId: string): FakeNode[] {
	return fake.pageNodes().filter((n) => n.getSharedPluginData(NS, "dgm") === diagramId);
}

function genuineOf(fake: FakeFigJam, diagramId: string): FakeNode[] {
	return ofDiagram(fake, diagramId).filter((n) => tagOf(n)?.i === n.id);
}

function metaOf(n: FakeNode): Record<string, any> {
	return JSON.parse(n.getSharedPluginData(NS, "dgmMeta"));
}

async function generate(s: ReturnType<typeof setup>, args: Record<string, unknown> = { mermaid: CHAIN }) {
	const g = await s.call("figjam_generate_diagram", args);
	expect(g.isError).toBe(false);
	return g.data;
}

/** People edit a label (the build already loaded Inter Medium). */
function editLabel(fake: FakeFigJam, id: string, text: string): void {
	(fake.byId.get(id) as FakeNode).text!.characters = text;
}

// ---------------------------------------------------------------------------
// Registration and schemas
// ---------------------------------------------------------------------------

describe("registration and schemas", () => {
	it("replace and read schemas are Gemini-safe; Cloud schemas have no fileKey", async () => {
		for (const isRemoteMode of [false, true]) {
			for (const schema of [buildReplaceInputSchema({ isRemoteMode }), buildReadInputSchema({ isRemoteMode })]) {
				const json = zodToJsonSchema(schema);
				expect(containsAnyTypeSchema(json)).toEqual([]);
				const text = JSON.stringify(json);
				expect(text).not.toContain("$ref");
				expect(text).not.toContain("propertyNames");
				expect(Object.keys(schema.shape).includes("fileKey")).toBe(!isRemoteMode);
			}
			expect(Object.keys(buildReplaceInputSchema({ isRemoteMode }).shape)).not.toContain("placement");
			const server = new (withToolIdentity(McpServer))({ name: "t", version: "0" });
			registerDiagramTools(server, async () => ({ executeCodeViaUI: jest.fn() }), { isRemoteMode, logger: { info: jest.fn(), warn: jest.fn() } });
			const [ct, st] = InMemoryTransport.createLinkedPair();
			await server.connect(st);
			const client = new Client({ name: "c", version: "0" });
			await client.connect(ct);
			const { tools } = await client.listTools();
			expect(tools.map((t) => t.name).filter((n) => n.startsWith("figjam_")).sort()).toEqual(["figjam_generate_diagram", "figjam_read_diagram", "figjam_replace_diagram"]);
			expect(JSON.stringify(tools)).not.toContain("propertyNames");
			expect(tools.find((t) => t.name === "figjam_replace_diagram")?.description).toBe(replaceDescription(isRemoteMode));
			expect(tools.find((t) => t.name === "figjam_read_diagram")?.description).toBe(readDescription());
			await client.close();
			await server.close();
		}
	});
});

// ---------------------------------------------------------------------------
// Replace: resolving the target (§6.2)
// ---------------------------------------------------------------------------

describe("replace: resolving the diagram", () => {
	it("DIAGRAM_NOT_FOUND for an unknown diagramId or node; INVALID_INPUT for a malformed id", async () => {
		const s = setup();
		expect((await s.call("figjam_replace_diagram", { diagramId: "dgm_zzzzzzzzzz", mermaid: CHAIN })).data).toMatchObject({ code: "DIAGRAM_NOT_FOUND" });
		expect((await s.call("figjam_replace_diagram", { diagramId: "99:99", mermaid: CHAIN })).data).toMatchObject({ code: "DIAGRAM_NOT_FOUND" });
		expect((await s.call("figjam_replace_diagram", { diagramId: "not-an-id", mermaid: CHAIN })).data).toMatchObject({ code: "INVALID_INPUT" });
		expect((await s.call("figjam_replace_diagram", { diagramId: "99:99", mermaid: CHAIN, graph: { nodes: [{ id: "a" }] } })).data).toMatchObject({ code: "INVALID_INPUT" });
	});

	it("only copies left → DIAGRAM_NOT_FOUND with the copy hint", async () => {
		const s = setup();
		const g = await generate(s);
		const root = s.fake.byId.get(g.rootNodeId) as FakeNode;
		const copy = root.clone();
		root.remove();
		const r = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN });
		expect(r.data.code).toBe("DIAGRAM_NOT_FOUND");
		expect(r.data.hint).toContain(`Only copies of that diagram are on this page (sections ${copy.id})`);
	});

	it("a copied node outside any diagram is INVALID_INPUT; a node on another page too", async () => {
		const s = setup();
		const g = await generate(s);
		const stray = (s.fake.byId.get(g.nodeIds.a) as FakeNode).clone();
		s.fake.currentPage.appendChild(stray);
		const r = await s.call("figjam_replace_diagram", { diagramId: stray.id, mermaid: CHAIN });
		expect(r.data.code).toBe("INVALID_INPUT");
		expect(r.data.error).toContain(`is a copy of a node from diagram ${g.diagramId}`);
		const away = s.fake.make("SECTION", { parent: s.fake.addPage("Archive") });
		const off = await s.call("figjam_replace_diagram", { diagramId: away.id, mermaid: CHAIN });
		expect(off.data.code).toBe("INVALID_INPUT");
		expect(off.data.error).toContain(`it's on "Archive"`);
	});

	it("resolves by the root section's id, and by the id of a shape inside it", async () => {
		const s = setup();
		const g = await generate(s);
		const byRoot = await s.call("figjam_replace_diagram", { diagramId: g.rootNodeId.replace(":", "-"), mermaid: CHAIN2 });
		expect(byRoot.isError).toBe(false);
		expect(byRoot.data.diagramId).toBe(g.diagramId);
		const byShape = await s.call("figjam_replace_diagram", { diagramId: byRoot.data.nodeIds.b, mermaid: CHAIN });
		expect(byShape.isError).toBe(false);
		expect(byShape.data.replaced.revision).toBe(3);
	});
});

// ---------------------------------------------------------------------------
// Replace: the edit gate (§15.2)
// ---------------------------------------------------------------------------

describe("replace: the edit gate", () => {
	const saved = process.env.FIGMA_CONSOLE_CONFIRM_DESTRUCTIVE;
	afterEach(() => {
		if (saved === undefined) delete process.env.FIGMA_CONSOLE_CONFIRM_DESTRUCTIVE;
		else process.env.FIGMA_CONSOLE_CONFIRM_DESTRUCTIVE = saved;
	});

	it("an unedited diagram is replaced with no prompt", async () => {
		const s = setup();
		const g = await generate(s);
		const r = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2 }, formCtx());
		expect(r.isError).toBe(false);
		expect(r.data).toMatchObject({ success: true, diagramId: g.diagramId, replaced: { revision: 2, previousRootNodeId: g.rootNodeId } });
		expect(r.data.replaced.editsDiscarded).toBeUndefined();
	});

	it("an edited diagram asks first (input_required), even with discardEdits: true, and changes nothing", async () => {
		const s = setup();
		const g = await generate(s);
		editLabel(s.fake, g.nodeIds.b, "Pay now");
		const before = s.fake.pageNodes().length;
		const r = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2, discardEdits: true }, formCtx());
		expect(r.raw.resultType).toBe("input_required");
		const [key, req] = Object.entries(r.raw.inputRequests ?? {})[0] as [string, { params: { message: string; requestedSchema: Record<string, any> } }];
		expect(key).toMatch(/^confirm_replace_/);
		expect(req.params.message).toContain('1 label edited ("Pay now")');
		expect(req.params.requestedSchema.properties.replace).toMatchObject({ type: "boolean", default: false });
		expect(s.fake.pageNodes()).toHaveLength(before);
	});

	it("accepted with replace: true builds; accepted with replace: false, declined or cancelled change nothing", async () => {
		const s = setup();
		const g = await generate(s);
		editLabel(s.fake, g.nodeIds.b, "Pay now");
		const ask = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2 }, formCtx());
		const key = Object.keys(ask.raw.inputRequests ?? {})[0];
		for (const answer of [{ action: "accept", content: { replace: false } }, { action: "decline" }, { action: "cancel" }]) {
			const r = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2 }, formCtx({ [key]: answer }));
			expect(r.data).toMatchObject({ success: false, confirmed: false });
			expect(s.fake.byId.get(g.rootNodeId)?.removed).toBe(false);
		}
		const ok = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2 }, formCtx({ [key]: { action: "accept", content: { replace: true } } }));
		expect(ok.isError).toBe(false);
		expect(ok.data.replaced).toMatchObject({ revision: 2, editsDiscarded: true });
		expect(s.fake.byId.get(g.rootNodeId)?.removed).toBe(true);
	});

	it("an answer given for other edits doesn't apply: changed edits mean a new question", async () => {
		const s = setup();
		const g = await generate(s);
		editLabel(s.fake, g.nodeIds.b, "Pay now");
		const ask = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2 }, formCtx());
		const key = Object.keys(ask.raw.inputRequests ?? {})[0];
		editLabel(s.fake, g.nodeIds.c, "Finished");
		const again = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2 }, formCtx({ [key]: { action: "accept", content: { replace: true } } }));
		expect(again.raw.resultType).toBe("input_required");
		expect(Object.keys(again.raw.inputRequests ?? {})[0]).not.toBe(key);
	});

	it("FIGMA_CONSOLE_CONFIRM_DESTRUCTIVE=off proceeds without discardEdits, with EDITS_DISCARDED", async () => {
		process.env.FIGMA_CONSOLE_CONFIRM_DESTRUCTIVE = "off";
		const s = setup();
		const g = await generate(s);
		editLabel(s.fake, g.nodeIds.b, "Pay now");
		const r = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2 }, formCtx());
		expect(r.isError).toBe(false);
		expect(r.data.warnings.map((w: { code: string }) => w.code)).toContain("EDITS_DISCARDED");
		expect(r.data.replaced.editsDiscarded).toBe(true);
	});

	it.each([
		["a client without forms", NO_FORM_CTX],
		["the v1 SDK (no request context)", undefined],
	])("%s: EDITS_WOULD_BE_LOST without discardEdits; with it, builds with EDITS_DISCARDED", async (_label, ctx) => {
		const s = setup();
		const g = await generate(s);
		editLabel(s.fake, g.nodeIds.b, "Pay now");
		(s.fake.byId.get(g.nodeIds.c) as FakeNode).x += 40;
		const lost = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2 }, ctx);
		expect(lost.isError).toBe(true);
		expect(lost.data.code).toBe("EDITS_WOULD_BE_LOST");
		expect(lost.data.hint).toContain("discardEdits: true");
		expect(lost.data.details.textChanged).toEqual([{ key: "n:b", from: "Pay", to: "Pay now" }]);
		expect(lost.data.details.moved).toEqual(["n:c"]);
		expect(s.fake.byId.get(g.rootNodeId)?.removed).toBe(false);
		const ok = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2, discardEdits: true }, ctx);
		expect(ok.isError).toBe(false);
		expect(ok.data.warnings.map((w: { code: string }) => w.code)).toContain("EDITS_DISCARDED");
	});

	it("summarizes edits as the dialog shows them", () => {
		const edits = {
			textChanged: [
				{ key: "n:a", from: "A", to: "Pay now" },
				{ key: "n:b", from: "B", to: "Retry" },
				{ key: "n:c", from: "C", to: "x".repeat(60) },
				{ key: "n:d", from: "D", to: "fourth" },
			],
			moved: ["n:a", "n:b", "n:c"],
			resized: [],
			restyled: ["n:d"],
			reconnected: [],
			deleted: [],
			added: [],
			foreignConnectors: 0,
			staleNodes: 0,
			deletedUnknown: false,
			counts: { textChanged: 4, moved: 3, resized: 0, restyled: 1, reconnected: 0, deleted: 0, added: 0 },
		} as SurveyEdits;
		// "restyled": colors, a shape's type and a connector's line type all count.
		expect(replaceSummary(edits)).toBe(`4 labels edited ("Pay now", "Retry", "${"x".repeat(39)}…"), 3 shapes moved, 1 restyled`);
		const one = { ...edits, reconnected: ["e:0"], counts: { ...edits.counts, reconnected: 1 } };
		expect(replaceSummary(one)).toMatch(/, 1 restyled, 1 connector re-attached$/);
		expect(replaceSummary({ ...one, counts: { ...one.counts, reconnected: 2 } })).toMatch(/2 connectors re-attached$/);
	});
});

// ---------------------------------------------------------------------------
// Replace: options and source (§6.3)
// ---------------------------------------------------------------------------

describe("replace: options and the stored source", () => {
	it("inherits stored options field by field; args win", async () => {
		const s = setup();
		const g = await generate(s, { mermaid: CHAIN, style: { theme: "mono", fontSize: 20 }, er: { entityStyle: "shape" } });
		const r = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2, style: { fontSize: 12 } });
		expect(r.isError).toBe(false);
		const meta = metaOf(s.fake.byId.get(r.data.rootNodeId) as FakeNode);
		expect(meta.options).toMatchObject({ container: "section", style: { theme: "mono", fontSize: 12 }, er: { entityStyle: "shape" } });
		expect(meta.revision).toBe(2);
		expect(meta.createdAt).toBe(metaOf(s.fake.byId.get(g.rootNodeId) as FakeNode).createdAt);
	});

	it("direction: args beat a direction declared in the new source, which beats the stored direction argument", async () => {
		const s = setup();
		const g = await generate(s, { mermaid: "flowchart TB\n  a --> b", direction: "LR" });
		expect(g.layout.direction).toBe("LR");
		const declared = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: "flowchart BT\n  a --> b" });
		expect(declared.data.layout.direction).toBe("BT");
		const undeclared = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: "flowchart\n  a --> b" });
		expect(undeclared.data.layout.direction).toBe("LR");
		const arg = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: "flowchart BT\n  a --> b", direction: "RL" });
		expect(arg.data.layout.direction).toBe("RL");
	});

	it("title: args, then the new source's, then the stored title argument", async () => {
		const s = setup();
		const g = await generate(s, { mermaid: CHAIN, title: "Checkout" });
		const kept = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2 });
		expect(kept.data.title).toBe("Checkout");
		expect(s.fake.byId.get(kept.data.rootNodeId)?.name).toBe("Checkout");
		const fromSource = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: `---\ntitle: Payments\n---\n${CHAIN2}` });
		expect(fromSource.data.title).toBe("Payments");
		const arg = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2, title: "New name" });
		expect(arg.data.title).toBe("New name");
	});

	it("neither mermaid nor graph redraws from the stored source (Mermaid and JSON)", async () => {
		const s = setup();
		const g = await generate(s);
		const r = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, style: { theme: "mermaid" } });
		expect(r.isError).toBe(false);
		expect(Object.keys(r.data.nodeIds)).toEqual(["a", "b", "c"]);
		const j = await generate(s, { graph: JSON.parse(fixture("graph-groups.json")) });
		const rj = await s.call("figjam_replace_diagram", { diagramId: j.diagramId });
		expect(rj.isError).toBe(false);
		expect(Object.keys(rj.data.groupIds).sort()).toEqual(["backend", "frontend", "jobs"]);
		expect(rj.data.next).toContain("graph })");
	});

	it("a source that wasn't stored is INVALID_INPUT for a restyle", async () => {
		const s = setup();
		const g = await generate(s);
		const root = s.fake.byId.get(g.rootNodeId) as FakeNode;
		const meta = metaOf(root);
		meta.source = { format: "mermaid", hash: meta.source.hash, stored: false };
		root.setSharedPluginData(NS, "dgmMeta", JSON.stringify(meta));
		const r = await s.call("figjam_replace_diagram", { diagramId: g.diagramId });
		expect(r.data).toMatchObject({ code: "INVALID_INPUT" });
		expect(r.data.error).toContain("wasn't stored");
	});

	it("invalid stored options are dropped with META_INVALID; the rest still apply", async () => {
		const s = setup();
		const g = await generate(s, { mermaid: CHAIN, style: { theme: "mono" } });
		const root = s.fake.byId.get(g.rootNodeId) as FakeNode;
		const meta = metaOf(root);
		meta.options.style.fontSize = 400;
		meta.options.gantt = { pixelsPerDay: 9_999 };
		root.setSharedPluginData(NS, "dgmMeta", JSON.stringify(meta));
		const r = await s.call("figjam_replace_diagram", { diagramId: g.diagramId });
		expect(r.isError).toBe(false);
		const w = r.data.warnings.find((x: { code: string }) => x.code === "META_INVALID");
		expect(w.examples).toEqual(expect.arrayContaining(["options.style.fontSize", "options.gantt.pixelsPerDay"]));
		expect(metaOf(s.fake.byId.get(r.data.rootNodeId) as FakeNode).options.style).toEqual({ theme: "mono" });
	});

	it("dryRun checks a given source without connecting; without one it is INVALID_INPUT", async () => {
		const s = setup({ wrap: () => ({ executeCodeViaUI: async () => { throw new Error("should not connect"); } }) });
		const ok = await s.call("figjam_replace_diagram", { diagramId: "dgm_abcdefghij", mermaid: CHAIN2, dryRun: true });
		expect(ok.data).toMatchObject({ success: true, dryRun: true, kind: "flowchart" });
		expect((await s.call("figjam_replace_diagram", { diagramId: "dgm_abcdefghij", dryRun: true })).data.code).toBe("INVALID_INPUT");
	});
});

// ---------------------------------------------------------------------------
// Replace: what it removes and what it keeps (§15.4)
// ---------------------------------------------------------------------------

describe("replace: removal, foreign nodes and copies", () => {
	it("removes only the old genuine nodes; keeps added nodes in the new root at the same absolute position; re-attaches people's connectors; keeps the z-order", async () => {
		const s = setup();
		const before = s.fake.make("SHAPE_WITH_TEXT", { x: -5000, y: 0 });
		const g = await generate(s);
		const after = s.fake.make("SHAPE_WITH_TEXT", { x: 5000, y: 0 });
		const root = s.fake.byId.get(g.rootNodeId) as FakeNode;
		const index = s.fake.currentPage.children.indexOf(root);
		// People add a sticky inside, duplicate a shape inside, and connect a diagram shape to something outside.
		const sticky = s.fake.make("STICKY", { parent: root, x: root.width - 60, y: 20 });
		const stickyAbs = sticky.absRect();
		const dup = (s.fake.byId.get(g.nodeIds.a) as FakeNode).clone();
		const outside = s.fake.make("STICKY", { x: 9000, y: 9000 });
		const conn = s.fake.make("CONNECTOR") as FakeNode & { connectorStart: unknown; connectorEnd: unknown };
		conn.connectorStart = { endpointNodeId: g.nodeIds.c, magnet: "RIGHT" };
		conn.connectorEnd = { endpointNodeId: outside.id, magnet: "AUTO" };
		const oldGenuine = genuineOf(s.fake, g.diagramId).map((n) => n.id);

		const read = await s.call("figjam_read_diagram", { diagramId: g.diagramId });
		expect(read.data.edits.added.map((a: { id: string }) => a.id).sort()).toEqual([dup.id, sticky.id].sort());
		expect(read.data.edits.foreignConnectors).toBe(1);

		const r = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2 });
		expect(r.isError).toBe(false);
		const newRoot = s.fake.byId.get(r.data.rootNodeId) as FakeNode;
		expect(newRoot.id).not.toBe(root.id);
		expect(root.removed).toBe(true);
		for (const id of oldGenuine) expect(s.fake.byId.get(id)?.removed).toBe(true);
		expect(s.fake.currentPage.children.indexOf(newRoot)).toBe(index);
		expect(before.removed || after.removed).toBe(false);
		// Foreign nodes: inside the new root, same absolute position; the root grew to keep the sticky.
		expect(sticky.parent).toBe(newRoot);
		expect(dup.parent).toBe(newRoot);
		expect(sticky.absRect()).toMatchObject({ x: stickyAbs.x, y: stickyAbs.y });
		expect(newRoot.width).toBeGreaterThanOrEqual(sticky.x + sticky.width + 32);
		expect(r.data.warnings.map((w: { code: string }) => w.code)).toContain("ROOT_GROWN");
		// The connector follows the new shape with the same key, keeping its magnet.
		expect((conn as unknown as { connectorStart: unknown }).connectorStart).toEqual({ endpointNodeId: r.data.nodeIds.c, magnet: "RIGHT" });
		expect(r.data.replaced).toMatchObject({ previousRootNodeId: g.rootNodeId, revision: 2, reattachedConnectors: 1 });
		expect(r.data.replaced.keptUserNodes.sort()).toEqual([dup.id, sticky.id].sort());
		expect(r.data.replaced.removedNodes).toBe(oldGenuine.length);
		// The new diagram is genuine at revision 2 and has no edits.
		const fresh = await s.call("figjam_read_diagram", { diagramId: g.diagramId });
		expect(fresh.data.edited).toBe(false);
		expect(fresh.data.edits.added.map((a: { id: string }) => a.id).sort()).toEqual([dup.id, sticky.id].sort());
	});

	it("leaves the old diagram untouched when the build fails before the replace phase", async () => {
		const s = setup({
			wrap: (inner, fake) => ({
				executeCodeViaUI: async (code: string, t?: number, k?: string) => {
					if (isReplaceBuild(code)) fake.opts.failOn = [{ method: "createConnector", nth: 1 }];
					return inner.executeCodeViaUI(code, t, k);
				},
			}),
		});
		const g = await generate(s);
		const old = genuineOf(s.fake, g.diagramId).map((n) => n.id);
		const r = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2 });
		expect(r.data).toMatchObject({ code: "BUILD_FAILED", rolledBack: true });
		expect(r.data.hint).toContain("old diagram is untouched");
		expect(genuineOf(s.fake, g.diagramId).map((n) => n.id).sort()).toEqual(old.sort());
		expect(ofDiagram(s.fake, g.diagramId)).toHaveLength(old.length);
	});

	it("duplicate then replace: the copy and all its nodes are untouched, and list shows it as a copy", async () => {
		const s = setup();
		const g = await generate(s);
		const copy = (s.fake.byId.get(g.rootNodeId) as FakeNode).clone();
		const copyNodes = [copy, ...copy.findAll()].map((n) => [n.id, n.getSharedPluginData(NS, "dgmTag"), n.parent?.id]);
		const r = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2 });
		expect(r.isError).toBe(false);
		for (const [id, tagRaw, parent] of copyNodes) {
			const n = s.fake.byId.get(id as string) as FakeNode;
			expect(n.removed).toBe(false);
			expect(n.getSharedPluginData(NS, "dgmTag")).toBe(tagRaw);
			expect(n.parent?.id).toBe(parent);
		}
		const list = await s.call("figjam_read_diagram", {});
		expect(list.data.diagrams).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ diagramId: g.diagramId, rootNodeId: r.data.rootNodeId, revision: 2 }),
				expect.objectContaining({ diagramId: null, copyOf: g.diagramId, rootNodeId: copy.id }),
			]),
		);
	});

	it("replacing a copy by its section id adopts it: fresh diagramId, revision 1, the original untouched", async () => {
		const s = setup();
		const g = await generate(s);
		const copy = (s.fake.byId.get(g.rootNodeId) as FakeNode).clone();
		const originals = genuineOf(s.fake, g.diagramId).map((n) => n.id);
		const r = await s.call("figjam_replace_diagram", { diagramId: copy.id, mermaid: "flowchart TB\n  x --> y" });
		expect(r.isError).toBe(false);
		expect(r.data.diagramId).not.toBe(g.diagramId);
		expect(r.data.replaced).toMatchObject({ revision: 1, adoptedFromCopyOf: g.diagramId, previousRootNodeId: copy.id });
		expect(copy.removed).toBe(true);
		for (const id of originals) expect(s.fake.byId.get(id)?.removed).toBe(false);
		expect(metaOf(s.fake.byId.get(r.data.rootNodeId) as FakeNode)).toMatchObject({ diagramId: r.data.diagramId, revision: 1 });
	});

	it("an interrupted replace phase succeeds with replaced.incomplete; the leftovers are stale and the next replace removes them", async () => {
		const s = setup({
			wrap: (inner, fake) => ({
				executeCodeViaUI: async (code: string, t?: number, k?: string) => {
					// The old root is the only section the replace phase removes.
					fake.opts.failOn = isReplaceBuild(code) && !fake.opts.failOn?.length ? [{ method: "remove", type: "SECTION", nth: 1 }] : [];
					return inner.executeCodeViaUI(code, t, k);
				},
			}),
		});
		const g = await generate(s);
		const r = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2 });
		expect(r.isError).toBe(false);
		expect(r.data.replaced).toMatchObject({ incomplete: true, remaining: expect.any(Number) });
		expect(r.data.warnings.map((w: { code: string }) => w.code)).toContain("REPLACE_INCOMPLETE");
		const read = await s.call("figjam_read_diagram", { diagramId: g.diagramId });
		expect(read.data.edits.staleNodes).toBeGreaterThan(0);
		expect(read.data.edited).toBe(false);
		s.fake.opts.failOn = [];
		const next = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN });
		expect(next.isError).toBe(false);
		expect(next.data.replaced.staleRemoved).toBeGreaterThan(0);
		expect(next.data.warnings.map((w: { code: string }) => w.code)).toContain("STALE_NODES_REMOVED");
		expect(ofDiagram(s.fake, g.diagramId).every((n) => (tagOf(n)?.r as number) === 3)).toBe(true);
	});

	it("without the reserved time left, the build rolls back with TIMEOUT before deleting anything", async () => {
		const s = setup({
			wrap: (inner) => ({
				executeCodeViaUI: async (code: string, t?: number, k?: string) =>
					inner.executeCodeViaUI(isReplaceBuild(code) ? rewritePayload(code, (p) => (p.replace.reserveMs = p.budgetMs + 60_000)) : code, t, k),
			}),
		});
		const g = await generate(s);
		const old = genuineOf(s.fake, g.diagramId).length;
		const r = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN2 });
		expect(r.data).toMatchObject({ code: "TIMEOUT", rolledBack: true });
		expect(ofDiagram(s.fake, g.diagramId)).toHaveLength(old);
	});

	it("EDITS_CHANGED when someone edits after the survey, and when they edit between the build and the replace phase", async () => {
		let target = "";
		const early = setup({
			wrap: (inner, fake) => ({
				executeCodeViaUI: async (code: string, t?: number, k?: string) => {
					if (isReplaceBuild(code)) editLabel(fake, target, "late edit");
					return inner.executeCodeViaUI(code, t, k);
				},
			}),
		});
		const g1 = await generate(early);
		target = g1.nodeIds.b;
		const before = early.fake.pageNodes().length;
		const r1 = await early.call("figjam_replace_diagram", { diagramId: g1.diagramId, mermaid: CHAIN2 });
		expect(r1.data).toMatchObject({ code: "EDITS_CHANGED", rolledBack: true });
		expect(r1.data.hint).toContain("call again to review the new edits");
		expect(early.fake.pageNodes()).toHaveLength(before);

		let armed = false;
		let fired = false;
		const late = setup({
			wrap: (inner) => ({
				executeCodeViaUI: async (code: string, t?: number, k?: string) => {
					armed = isReplaceBuild(code);
					return inner.executeCodeViaUI(code, t, k);
				},
			}),
		});
		const g2 = await generate(late);
		late.fake.opts.onCall = (method) => {
			// The first tag written is the build's read-back: the new diagram exists, the replace phase hasn't started.
			if (armed && !fired && method === "setSharedPluginData") {
				fired = true;
				(late.fake.byId.get(g2.nodeIds.c) as FakeNode).x += 50;
			}
		};
		const old = genuineOf(late.fake, g2.diagramId).length;
		const r2 = await late.call("figjam_replace_diagram", { diagramId: g2.diagramId, mermaid: CHAIN2 });
		expect(fired).toBe(true);
		expect(r2.data).toMatchObject({ code: "EDITS_CHANGED", rolledBack: true });
		expect(ofDiagram(late.fake, g2.diagramId)).toHaveLength(old);
	});

	it("container none: meta on the anchor; the replace lands on the old content's top-left; a lost anchor shows as metaLost and replace still works", async () => {
		const s = setup();
		const g = await generate(s, { mermaid: "flowchart TB\n  p --> q", container: "none", placement: { x: 400, y: 9000 } });
		expect(g.rootNodeId).toBeNull();
		const anchor = s.fake.byId.get(g.nodeIds.p) as FakeNode;
		expect(metaOf(anchor)).toMatchObject({ diagramId: g.diagramId, rootId: null, anchorId: anchor.id });
		const r = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: "flowchart TB\n  p --> q --> r" });
		expect(r.isError).toBe(false);
		expect(r.data.bounds).toMatchObject({ x: 400, y: 9000 });
		expect(r.data.replaced.removedNodes).toBe(3);
		// Delete the anchor (the node holding dgmMeta).
		const newAnchor = s.fake.pageNodes().find((n) => n.getSharedPluginData(NS, "dgmMeta") && n.getSharedPluginData(NS, "dgm") === g.diagramId) as FakeNode;
		newAnchor.remove();
		const list = await s.call("figjam_read_diagram", {});
		expect(list.data.diagrams).toEqual([expect.objectContaining({ diagramId: g.diagramId, rootNodeId: null, metaLost: true })]);
		const restyle = await s.call("figjam_replace_diagram", { diagramId: g.diagramId });
		expect(restyle.data.code).toBe("INVALID_INPUT");
		const again = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: "flowchart TB\n  p --> q" });
		expect(again.isError).toBe(false);
		expect(again.data.replaced.revision).toBe(3);
	});

	it("replaces a sequence diagram with a flowchart in the same place", async () => {
		const s = setup();
		const g = await generate(s, { mermaid: fixture("sequence-full.mmd") });
		const root = s.fake.byId.get(g.rootNodeId) as FakeNode;
		const at = root.absRect();
		const r = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: CHAIN });
		expect(r.isError).toBe(false);
		expect(r.data.kind).toBe("flowchart");
		expect(r.data.bounds).toMatchObject({ x: at.x, y: at.y });
		expect(ofDiagram(s.fake, g.diagramId).every((n) => tagOf(n)?.r === 2)).toBe(true);
		const back = await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: fixture("sequence-autonumber.mmd") });
		expect(back.isError).toBe(false);
		expect(back.data.kind).toBe("sequence");
	});
});

// ---------------------------------------------------------------------------
// Read (§7)
// ---------------------------------------------------------------------------

describe("figjam_read_diagram", () => {
	function countWrites(fake: FakeFigJam): () => number {
		let writes = 0;
		fake.opts.onCall = (m) => {
			if (m === "setSharedPluginData") writes++;
		};
		return () => writes;
	}

	it("list mode: genuine diagrams, copies, metaLost and other content", async () => {
		const s = setup();
		const a = await generate(s, { mermaid: CHAIN, title: "Checkout" });
		const b = await generate(s, { mermaid: "flowchart TB\n  x --> y", container: "none" });
		const copy = (s.fake.byId.get(a.rootNodeId) as FakeNode).clone();
		editLabel(s.fake, a.nodeIds.b, "edited");
		s.fake.make("STICKY", { x: -9000, y: 0 });
		(s.fake.byId.get(b.nodeIds.x) as FakeNode).remove();
		const writes = countWrites(s.fake);
		const r = await s.call("figjam_read_diagram", {});
		expect(writes()).toBe(0);
		expect(r.data.page).toBe("Page 1");
		expect(r.data.diagrams).toEqual([
			expect.objectContaining({ diagramId: a.diagramId, rootNodeId: a.rootNodeId, title: "Checkout", kind: "flowchart", revision: 1, edited: true, nodeCount: 6 }),
			expect.objectContaining({ diagramId: null, copyOf: a.diagramId, rootNodeId: copy.id, title: "Checkout", note: expect.stringContaining(copy.id) }),
			expect.objectContaining({ diagramId: b.diagramId, rootNodeId: null, metaLost: true, nodeCount: 2 }),
		]);
		expect(r.data.diagrams[0].bounds).toEqual({ x: expect.any(Number), y: expect.any(Number), width: expect.any(Number), height: expect.any(Number) });
		expect(r.data.otherContent).toMatchObject({ stickies: 1 });
	});

	it("diagram mode: original source with provenance, edits, Mermaid for the current state; json-only and mermaid-only", async () => {
		const s = setup();
		const g = await generate(s);
		editLabel(s.fake, g.nodeIds.b, "Pay now");
		const writes = countWrites(s.fake);
		const r = await s.call("figjam_read_diagram", { diagramId: g.diagramId });
		expect(writes()).toBe(0);
		expect(r.data).toMatchObject({
			source: "generated",
			diagramId: g.diagramId,
			copyOf: null,
			kind: "flowchart",
			rootNodeId: g.rootNodeId,
			original: { format: "mermaid", source: CHAIN, provenance: "board-plugin-data" },
			edited: true,
			edits: { textChanged: [{ key: "n:b", from: "Pay", to: "Pay now" }] },
			graphTooLarge: false,
		});
		expect(r.data.mermaid).toContain('b["Pay now"]');
		expect(r.data.graph.nodes.map((n: { id: string }) => n.id)).toEqual(["a", "b", "c"]);
		const json = await s.call("figjam_read_diagram", { diagramId: g.diagramId, format: "json" });
		expect(json.data.mermaid).toBeUndefined();
		expect(json.data.graph).toBeDefined();
		const mm = await s.call("figjam_read_diagram", { diagramId: g.diagramId, format: "mermaid" });
		expect(mm.data.graph).toBeUndefined();
		expect(mm.data.mermaid).toContain("flowchart LR");
	});

	it("a fresh diagram reads back unedited for every fixture kind, and its Mermaid re-parses", async () => {
		for (const name of ["flowchart-long-labels.mmd", "state-full.mmd", "er-full.mmd", "architecture.mmd", "sequence-autonumber.mmd", "gantt-full.mmd"]) {
			const s = setup();
			const g = await generate(s, { mermaid: fixture(name) });
			const r = await s.call("figjam_read_diagram", { diagramId: g.diagramId });
			expect(r.isError).toBe(false);
			expect(r.data.edited).toBe(false);
			if (name.startsWith("sequence") || name.startsWith("gantt")) {
				expect(r.data.mermaid).toBe(fixture(name));
				expect(r.data.note).toContain("aren't merged into Mermaid");
			} else expect(r.data.mermaid).toMatch(/^---\ntitle: |^(flowchart|stateDiagram-v2|erDiagram|architecture-beta)/);
		}
	});

	it("reading a copy returns copyOf and writes nothing", async () => {
		const s = setup();
		const g = await generate(s);
		const copy = (s.fake.byId.get(g.rootNodeId) as FakeNode).clone();
		const writes = countWrites(s.fake);
		const r = await s.call("figjam_read_diagram", { diagramId: copy.id });
		expect(writes()).toBe(0);
		expect(r.data).toMatchObject({ source: "generated", diagramId: null, copyOf: g.diagramId, rootNodeId: copy.id, edited: false });
		expect(r.data.note).toContain(`figjam_replace_diagram({ diagramId: "${copy.id}" })`);
		expect(r.data.mermaid).toContain('a["Start"]');
	});

	it("board mode: a section with nested sections, maxNodes, selection and page", async () => {
		const s = setup();
		const fake = s.fake;
		await fake.run("await figma.loadFontAsync({ family: 'Inter', style: 'Medium' });");
		const sec = fake.make("SECTION", { x: 0, y: 0, w: 2000, h: 1000 });
		sec.name = "Login";
		const inner = fake.make("SECTION", { parent: sec, x: 600, y: 100, w: 800, h: 600 });
		inner.name = "Server";
		const mk = (parent: FakeNode, text: string, x: number, y: number) => {
			const n = fake.make("SHAPE_WITH_TEXT", { parent, x, y, w: 120, h: 60 });
			n.text!.characters = text;
			return n;
		};
		const u = mk(sec, "User", 50, 100);
		const api = mk(inner, "API", 50, 50);
		const db = mk(inner, "DB", 400, 50);
		const link = (a: FakeNode, b: FakeNode) => {
			const c = fake.make("CONNECTOR", { parent: sec }) as FakeNode & { connectorStart: unknown; connectorEnd: unknown };
			c.connectorStart = { endpointNodeId: a.id, magnet: "AUTO" };
			c.connectorEnd = { endpointNodeId: b.id, magnet: "AUTO" };
			return c;
		};
		link(u, api);
		link(api, db);
		const writes = countWrites(fake);
		const r = await s.call("figjam_read_diagram", { nodeId: sec.id });
		expect(writes()).toBe(0);
		expect(r.data).toMatchObject({ source: "board", scope: "section", kind: "flowchart", direction: "LR", counts: { nodes: 3, edges: 2, groups: 1 }, skipped: [] });
		expect(r.data.mermaid).toContain('subgraph server["Server"]');
		expect(r.data.graph.nodes.find((n: { id: string }) => n.id === "api").group).toBe("server");
		const small = await s.call("figjam_read_diagram", { nodeId: sec.id, maxNodes: 2 });
		expect(small.data.truncated).toBe(true);
		fake.currentPage.selection = [inner];
		const sel = await s.call("figjam_read_diagram", { selection: true });
		expect(sel.data).toMatchObject({ scope: "selection", counts: { nodes: 2, edges: 1 } });
		const page = await s.call("figjam_read_diagram", { page: true });
		expect(page.data).toMatchObject({ scope: "page", counts: { nodes: 3, edges: 2 } });
		const away = fake.make("SECTION", { parent: fake.addPage("Archive") });
		expect((await s.call("figjam_read_diagram", { nodeId: away.id })).data.code).toBe("INVALID_INPUT");
	});

	it("validates its arguments, and reports NOT_FIGJAM", async () => {
		const s = setup();
		expect((await s.call("figjam_read_diagram", { diagramId: "dgm_abcdefghij", page: true })).data.code).toBe("INVALID_INPUT");
		expect((await s.call("figjam_read_diagram", { diagramId: "dgm_abcdefghij" })).data.code).toBe("DIAGRAM_NOT_FOUND");
		const design = setup({ fake: new FakeFigJam({ editorType: "figma", fileName: "Design System" }) });
		const r = await design.call("figjam_read_diagram", {});
		expect(r.data.code).toBe("NOT_FIGJAM");
		expect(r.data.error).toContain('"Design System"');
	});

	it("never logs source, labels, plugin data or bridge text", async () => {
		const secret = "SECRET_LABEL_9911";
		const s = setup();
		const g = await generate(s, { mermaid: `flowchart LR\n  a[${secret}] --> b` });
		await s.call("figjam_read_diagram", { diagramId: g.diagramId });
		await s.call("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: `flowchart LR\n  a[${secret}2] --> b` });
		await s.call("figjam_replace_diagram", { diagramId: "dgm_zzzzzzzzzz", mermaid: `flowchart LR\n  a[${secret}] --> b` });
		const logged = JSON.stringify([...s.log.info.mock.calls, ...s.log.warn.mock.calls]);
		expect(logged).not.toContain(secret);
		expect(logged).not.toContain("dgmTag");
		expect(s.log.info).toHaveBeenCalledWith(expect.objectContaining({ replace: true }), "diagram replaced");
	});
});

// ---------------------------------------------------------------------------
// Scripts: the syntax guard over replace and read scripts (§14.7)
// ---------------------------------------------------------------------------

describe("replace and read scripts are ES2017-safe", () => {
	it("survey, replace build and every read mode pass the syntax guard", () => {
		assertScriptSyntax(measureScript(replaceSurveyPayload("dgm_abcdefghij")), "replace survey");
		const { plan } = planFor(fixtureModel("graph-groups.json"));
		plan.replace = { diagramId: "dgm_abcdefghij", scope: "genuine", rootId: "1:2", metaNodeId: "1:2", oldRevision: 1, editsHash: "deadbeef", reserveMs: 2_000 };
		plan.insertIndex = 3;
		assertScriptSyntax(buildScript(plan), "build (replace)");
		for (const mode of ["list", "diagram", "board"] as const) {
			assertScriptSyntax(readScript({ mode, diagramId: "dgm_abcdefghij", nodeId: "1:2", maxNodes: 500, scanMax: 20_000, maxList: 200 }), `read (${mode})`);
		}
		const code = readScript({ mode: "diagram", diagramId: "dgm_abcdefghij", maxNodes: 1, scanMax: 1, maxList: 1 });
		expect(code.startsWith("const P = JSON.parse(")).toBe(true);
		expect(code).toContain("figma.editorType");
		expect(code).not.toContain("__editorType");
		expect(code).not.toContain("setSharedPluginData");
	});
});
