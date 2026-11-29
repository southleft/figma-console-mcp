/**
 * Review fixes that span the tools, the scripts and the board (one case or
 * more per finding): passes pinned to the measured board, route exports that
 * give way to the deadline, restyle precedence, the container-none replace
 * origin, id allocation on read, floating ends, tampered board data, long page
 * and file names, the probe cache across fresh connectors, stored sequence and
 * gantt source, mode-specific replace texts, schema errors through a real
 * client, and replace dryRun disclosure. Second review: a replace never builds
 * inside the diagram it removes, the edit gate sees every edit read shows,
 * read reports the direction drawn, and a gantt dateFormat can't stall the
 * server.
 */

import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { registerDiagramTools, replaceDescription, buildReplaceInputSchema } from "../../src/core/diagram-tools";
import { sourceHash } from "../../src/core/diagrams/ids";
import { ProbeCache, type DiagramConnector } from "../../src/core/diagrams/pipeline";
import { finalizeScript, measureScript, replaceSurveyPayload } from "../../src/core/diagrams/plugin-scripts";
import { DEFAULT_CAPABILITIES } from "../../src/core/diagrams/plan";
import { charAdvanceEm, measureWidth } from "../../src/core/diagrams/text-estimate";
import { withToolIdentity } from "../../src/core/identity";
import { FakeFigJam, tagOf, type FakeNode } from "./fake-figjam";
import { fixture } from "./layout-helpers";
import { buildOn, fixtureModel, planFor } from "./script-helpers";

type ToolResult = { content?: Array<{ type: string; text: string }>; isError?: boolean };
type Handler = (args: unknown, ctx?: unknown) => Promise<ToolResult>;

const NS = "figmaconsole";
const CHAIN = "flowchart LR\n  a[Start] --> b[Pay] --> c[Done]";

function setup(opts: { fake?: FakeFigJam; connector?: DiagramConnector; getConnector?: () => Promise<DiagramConnector>; isRemoteMode?: boolean; probeCache?: ProbeCache } = {}) {
	const fake = opts.fake ?? new FakeFigJam({ fileKey: "file-a" });
	const tools = new Map<string, Handler>();
	const server = { registerTool: (name: string, _c: unknown, h: Handler) => tools.set(name, h) };
	const connector = opts.connector ?? fake.connector();
	registerDiagramTools(server as never, opts.getConnector ?? (async () => connector), {
		probeCache: opts.probeCache ?? new ProbeCache(),
		logger: { info: jest.fn(), warn: jest.fn() },
		getServerVersion: () => "9.9.9",
		isRemoteMode: opts.isRemoteMode,
	});
	const call = async (name: string, args: Record<string, unknown>) => {
		const r = await (tools.get(name) as Handler)(args);
		return { data: r.content ? (JSON.parse(r.content[0].text) as Record<string, any>) : {}, isError: r.isError === true };
	};
	return { fake, call };
}

function payloadOf(code: string): Record<string, any> {
	const start = "const P = JSON.parse(".length;
	const end = code.indexOf(");\nconst NS");
	return JSON.parse(JSON.parse(code.slice(start, end))) as Record<string, any>;
}
const isBuild = (code: string) => code.includes("stage = 'edits-recheck'");
const isMeasure = (code: string) => code.includes("async function probe(eff)");
const codes = (r: { data: Record<string, any> }) => ((r.data.warnings ?? []) as Array<{ code: string }>).map((w) => w.code);
const ofDiagram = (fake: FakeFigJam, id: string) => fake.pageNodes().filter((n) => n.getSharedPluginData(NS, "dgm") === id);
const genuineOf = (fake: FakeFigJam, id: string) => ofDiagram(fake, id).filter((n) => tagOf(n)?.i === n.id);
const metaNodeOf = (fake: FakeFigJam, id: string) => ofDiagram(fake, id).find((n) => n.getSharedPluginData(NS, "dgmMeta") !== "") as FakeNode;
const metaOf = (n: FakeNode) => JSON.parse(n.getSharedPluginData(NS, "dgmMeta")) as Record<string, any>;
const setMeta = (n: FakeNode, edit: (m: Record<string, any>) => void) => {
	const m = metaOf(n);
	edit(m);
	n.setSharedPluginData(NS, "dgmMeta", JSON.stringify(m));
};

// ---------------------------------------------------------------------------
// Live API facts the feature relies on (live-results.md)
// ---------------------------------------------------------------------------

describe("live API facts", () => {
	it("FigJam's connector default weight is 4, so 'thick' is 8 and the probe-less default matches", () => {
		expect(DEFAULT_CAPABILITIES.defaultConnectorWeight).toBe(4);
	});

	it("the estimator uses the measured Inter Medium and Bold advance widths", () => {
		expect(charAdvanceEm("W".codePointAt(0) as number, "medium")).toBe(0.98);
		expect(charAdvanceEm("W".codePointAt(0) as number, "bold")).toBe(1.03);
		expect(charAdvanceEm("i".codePointAt(0) as number, "medium")).toBe(0.25);
		expect(charAdvanceEm(" ".codePointAt(0) as number, "bold")).toBe(0.23);
		expect(measureWidth("Hello", 100)).toBeCloseTo((0.74 + 0.59 + 0.25 + 0.25 + 0.6) * 100, 6);
	});

	it("a new connector's label font is unloadable, so the build sets fontName before the characters", async () => {
		const s = setup();
		const r = await s.call("figjam_generate_diagram", { mermaid: "flowchart LR\n  a -->|yes| b" });
		expect(r.isError).toBe(false);
		const c = s.fake.byType("CONNECTOR")[0];
		expect(c.text?.characters).toBe("yes");
		expect(c.text?.fontName).toEqual({ family: "Inter", style: "Medium" });
		expect(s.fake.loadCalls.some((f) => f.family === "")).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// Route exports never cost the build (review: tick() in the export loop rolled back finished diagrams)
// ---------------------------------------------------------------------------

describe("route exports give way to the deadline", () => {
	it("a slow export stops the checks; the finished diagram is kept and the rest are skipped", async () => {
		let now = 0;
		const fake = new FakeFigJam({ clock: () => now, onExport: () => (now += 1_000_000) });
		const { plan } = planFor(fixtureModel("flowchart-edges.mmd"));
		expect(plan.routeCheck.length).toBeGreaterThan(1);
		const r = await buildOn(fake, plan);
		expect(r.ok).toBe(true);
		expect(r.routes).toHaveLength(1);
		expect(r.warnings.find((w: { code: string }) => w.code === "ROUTE_CHECK_SKIPPED").count).toBe(plan.routeCheck.length - 1);
		expect(fake.pageNodes().filter((n) => n.getSharedPluginData(NS, "dgm") === plan.diagramId)).toHaveLength(plan.elements.length + 1);
	});

	it("with no time left for any export, none runs and the build finalizes itself", async () => {
		const exported: string[] = [];
		const fake = new FakeFigJam({ clock: () => 0, onCall: (m) => (m === "exportAsync" ? exported.push(m) : undefined) });
		const { plan } = planFor(fixtureModel("flowchart-edges.mmd"));
		const r = await buildOn(fake, { ...plan, budgetMs: 2_000 });
		expect(r.ok).toBe(true);
		expect(r.routes).toEqual([]);
		expect(r.finalized).toBe(true);
		expect(exported).toEqual([]);
		expect(r.warnings.find((w: { code: string }) => w.code === "ROUTE_CHECK_SKIPPED").count).toBe(plan.routeCheck.length);
	});

	it("on a replace, slow exports leave the deletions their reserved time", async () => {
		let now = 0;
		const fake = new FakeFigJam({ fileKey: "file-a", clock: () => now, onExport: () => (now += 2_000) });
		const s = setup({ fake });
		const src = fixture("flowchart-edges.mmd");
		const g = await s.call("figjam_generate_diagram", { mermaid: src });
		expect(g.isError).toBe(false);
		const r = await s.call("figjam_replace_diagram", { diagramId: g.data.diagramId, mermaid: src });
		expect(r.isError).toBe(false);
		expect(r.data.replaced.removedNodes).toBeGreaterThan(0);
		expect(codes(r)).toContain("ROUTE_CHECK_SKIPPED");
		expect(genuineOf(fake, g.data.diagramId).every((n) => (tagOf(n) as { r: number }).r === 2)).toBe(true);
	});

	// Found live: a route export of freshly built connectors never settled, so the script never reached
	// its deadline or rollback; the bridge timed out and the diagram was left on the board unreported.
	it("an export that never settles is given up on: the build still returns, with the rest skipped", async () => {
		const fake = new FakeFigJam({ exportHangs: () => true, timerCapMs: 5 });
		const { plan } = planFor(fixtureModel("flowchart-edges.mmd"));
		expect(plan.routeCheck.length).toBeGreaterThan(1);
		const r = await buildOn(fake, plan);
		expect(r.ok).toBe(true);
		expect(r.routes).toEqual([]);
		// One stalled export skips every remaining check instead of queueing behind it.
		expect(r.warnings.find((w: { code: string }) => w.code === "ROUTE_CHECK_SKIPPED").count).toBe(plan.routeCheck.length);
		expect(r.ids.length).toBeGreaterThan(0);
		expect(fake.pageNodes().filter((n) => n.getSharedPluginData(NS, "dgm") === plan.diagramId)).toHaveLength(plan.elements.length + 1);
	});

	it("the reported case (a labelled back edge into a converging flow) builds through generate", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a", exportHangs: (n) => n.type === "CONNECTOR", timerCapMs: 5 });
		const s = setup({ fake });
		const mermaid = [
			"flowchart TD",
			"  login((Login)) --> n2faOn{2FA on?}",
			"  n2faOn -->|yes| sendCode[Send code]",
			"  n2faOn -->|no| dashboard(Dashboard)",
			"  sendCode --> verify{Code valid?}",
			"  verify -->|yes| dashboard",
			"  verify -->|no| sendCode",
		].join("\n");
		const r = await s.call("figjam_generate_diagram", { mermaid });
		expect(r.isError).toBe(false);
		expect(r.data.counts).toMatchObject({ shapes: 5, connectors: 6 });
	});

	it("a sticky font load that never settles can't outlast the deadline: the build rolls back as a TIMEOUT", async () => {
		let now = 0;
		let armed = false;
		// The build's sticky font load hangs, and by then the budget is spent.
		const fake = new FakeFigJam({
			fileKey: "file-a",
			clock: () => now,
			onCall: (m) => {
				if (m === "createSticky") {
					armed = true;
					now += 1_000_000;
				}
			},
			fontLoadHangs: () => armed,
			timerCapMs: 5,
		});
		const s = setup({ fake });
		const r = await s.call("figjam_generate_diagram", {
			graph: { nodes: [{ id: "a", kind: "sticky", label: "note" }, { id: "b" }], edges: [{ from: "a", to: "b" }] },
		});
		expect(r.isError).toBe(true);
		expect(r.data.code).toBe("TIMEOUT");
		// Rolled back: nothing of the diagram is left on the board.
		expect(fake.byType("STICKY").filter((n) => !n.removed)).toHaveLength(0);
		expect(fake.pageNodes().filter((n) => n.getSharedPluginData(NS, "dgm") !== "")).toHaveLength(0);
	});
});

// ---------------------------------------------------------------------------
// Every pass goes to the measured board (review: passes followed whichever file became active)
// ---------------------------------------------------------------------------

describe("passes are pinned to the board that was measured", () => {
	/** Two boards behind one connector that routes an undefined fileKey to the active one, like websocket-server.ts. */
	function twoBoards(opts: { flipAfter: number; a?: FakeFigJam }) {
		const a = opts.a ?? new FakeFigJam({ fileKey: "board-a" });
		const b = new FakeFigJam({ fileKey: "board-b" });
		// B has people's content whose ids collide with what A's diagram gets.
		const sec = b.make("SECTION", { x: 0, y: 0, w: 300, h: 300 });
		sec.name = "B user section";
		const users = Array.from({ length: 60 }, (_, i) => b.make("SHAPE_WITH_TEXT", { x: 5000 + i, y: 5000, w: 50, h: 50 }));
		const before = users.map((n) => [n.x, n.y, n.width, n.height]);
		const boards: Record<string, FakeFigJam> = { "board-a": a, "board-b": b };
		let active = "board-a";
		let calls = 0;
		const routed: string[] = [];
		const connector: DiagramConnector = {
			async executeCodeViaUI(code: string, t?: number, k?: string) {
				calls++;
				const target = k ?? active;
				routed.push(`${k ?? "(none)"}->${target}`);
				const env = await boards[target].connector().executeCodeViaUI(code, t);
				if (calls === opts.flipAfter) active = "board-b";
				return env;
			},
		};
		return { a, b, sec, users, before, connector, routed };
	}

	it("the user switching boards after the measure doesn't move the build", async () => {
		// Both boards have a section 10:1 (node ids are per-file counters), and the diagram goes inside A's.
		const a = new FakeFigJam({ fileKey: "board-a" });
		const target = a.make("SECTION", { x: 0, y: 0, w: 800, h: 800 });
		expect(target.id).toBe("10:1");
		const t = twoBoards({ flipAfter: 1, a });
		expect(t.sec.id).toBe("10:1");
		const s = setup({ fake: a, connector: t.connector });
		const r = await s.call("figjam_generate_diagram", { mermaid: CHAIN, placement: { insideSectionId: "10:1" } });
		expect(r.isError).toBe(false);
		expect(t.routed).toEqual(["(none)->board-a", "board-a->board-a"]);
		expect(genuineOf(a, r.data.diagramId).length).toBeGreaterThan(0);
		expect(target.children.length).toBe(1);
		expect(t.b.pageNodes().some((n) => n.getSharedPluginData(NS, "dgm") !== "")).toBe(false);
		expect([t.sec.width, t.sec.height, t.sec.children.length]).toEqual([300, 300, 0]);
	});

	it("…nor the finalize pass, which would move and resize nodes by id in the other board", async () => {
		const t = twoBoards({ flipAfter: 2, a: new FakeFigJam({ fileKey: "board-a", tableCellInsetX: 220 }) });
		const s = setup({ fake: t.a, connector: t.connector });
		const er = 'erDiagram\n  A ||--o{ B : has\n  A {\n    string name "the full legal name printed on every invoice"\n  }\n  B {\n    int id PK "the order number people see"\n  }';
		const r = await s.call("figjam_generate_diagram", { mermaid: er });
		expect(r.isError).toBe(false);
		expect(r.data.layout.passes).toBe(3);
		expect(t.routed.slice(1)).toEqual(["board-a->board-a", "board-a->board-a"]);
		expect(t.users.map((n) => [n.x, n.y, n.width, n.height])).toEqual(t.before);
	});

	it("a replace goes to the board its survey found the diagram in", async () => {
		const a = new FakeFigJam({ fileKey: "board-a" });
		const g = await setup({ fake: a }).call("figjam_generate_diagram", { mermaid: CHAIN });
		const t = twoBoards({ flipAfter: 1, a });
		const s = setup({ fake: a, connector: t.connector });
		const r = await s.call("figjam_replace_diagram", { diagramId: g.data.diagramId, mermaid: `${CHAIN} --> d[Archive]` });
		expect(r.isError).toBe(false);
		expect(t.routed[0]).toBe("(none)->board-a");
		expect(t.routed.slice(1).every((x) => x === "board-a->board-a")).toBe(true);
		expect(t.users.map((n) => [n.x, n.y, n.width, n.height])).toEqual(t.before);
	});

	it("a page switch between measuring and drawing draws nothing (TARGET_CHANGED)", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const inner = fake.connector();
		let switched = false;
		const connector: DiagramConnector = {
			async executeCodeViaUI(code: string, t?: number, k?: string) {
				const env = await inner.executeCodeViaUI(code, t, k);
				if (isMeasure(code) && !switched) {
					switched = true;
					fake.currentPage = fake.addPage("Page 2");
				}
				return env;
			},
		};
		const r = await setup({ fake, connector }).call("figjam_generate_diagram", { mermaid: CHAIN });
		expect(r.isError).toBe(true);
		expect(r.data.code).toBe("TARGET_CHANGED");
		expect(r.data.rolledBack).toBe(true);
		expect(fake.allNodes().some((n) => n.getSharedPluginData(NS, "dgm") !== "")).toBe(false);
	});

	it("the build refuses a different board than the measure saw", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const { plan } = planFor(fixtureModel("graph-basic.json"));
		const r = await buildOn(fake, { ...plan, expect: { fileKey: "file-b", pageId: null } });
		expect(r).toMatchObject({ ok: false, code: "TARGET_CHANGED", message: "file" });
		expect(fake.pageNodes()).toEqual([]);
		expect(fake.commitUndoCalls).toBe(0);
	});

	it("finalize resizes, moves and re-attaches only the diagram's own genuine nodes, and only in its board", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const user = fake.make("SHAPE_WITH_TEXT", { x: 10, y: 10, w: 50, h: 50 });
		const copy = fake.make("SHAPE_WITH_TEXT", { x: 20, y: 20, w: 50, h: 50 });
		copy.setSharedPluginData(NS, "dgm", "dgm_aaaaaaaaaa");
		copy.setSharedPluginData(NS, "dgmTag", JSON.stringify({ k: "n:a", i: "1:1", r: 1, pk: "" }));
		const payload = (fileKey: string | null) => ({
			diagramId: "dgm_aaaaaaaaaa",
			expectFileKey: fileKey,
			moves: [{ id: user.id, x: 500, y: 500 }, { id: copy.id, x: 500, y: 500 }],
			resizes: [{ id: user.id, w: 999, h: 999 }],
			reattach: [],
			view: { zoom: false, select: false },
			viewIds: [],
		});
		expect(await fake.run(finalizeScript(payload("file-a")))).toEqual({ ok: true, moved: 0, resized: 0, reattached: 0, failed: 3 });
		expect([user.x, user.y, user.width, user.height, copy.x, copy.y]).toEqual([10, 10, 50, 50, 20, 20]);
		expect(await fake.run(finalizeScript(payload("file-b")))).toMatchObject({ ok: false, code: "TARGET_CHANGED" });
	});
});

// ---------------------------------------------------------------------------
// Restyle redraws what was drawn (review: the stored source's title and direction won)
// ---------------------------------------------------------------------------

describe("a restyle (no new source) keeps the drawn title and direction", () => {
	it("generate-time arguments beat the source's declarations on a restyle, as they did when drawn", async () => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: "---\ntitle: Original\n---\nflowchart LR\nA --> B --> C", title: "Custom", direction: "TB" });
		expect([g.data.title, g.data.layout.direction]).toEqual(["Custom", "TB"]);
		const r = await s.call("figjam_replace_diagram", { diagramId: g.data.diagramId, style: { theme: "mono" } });
		expect(r.isError).toBe(false);
		expect([r.data.title, r.data.layout.direction]).toEqual(["Custom", "TB"]);
		expect([r.data.bounds.width, r.data.bounds.height]).toEqual([g.data.bounds.width, g.data.bounds.height]);
		expect((s.fake.byId.get(r.data.rootNodeId) as FakeNode).name).toBe("Custom");
		// And again: nothing drifts toward the stored source.
		const again = await s.call("figjam_replace_diagram", { diagramId: g.data.diagramId, style: { theme: "figjam" } });
		expect([again.data.title, again.data.layout.direction]).toEqual(["Custom", "TB"]);
	});

	it("after a replace whose new source declared them, a restyle keeps those (no flip back to the old arguments)", async () => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: "flowchart TB\n  a --> b", direction: "LR", title: "Checkout" });
		expect(g.data.layout.direction).toBe("LR");
		const declared = await s.call("figjam_replace_diagram", { diagramId: g.data.diagramId, mermaid: "---\ntitle: Payments\n---\nflowchart BT\n  a --> b" });
		expect([declared.data.title, declared.data.layout.direction]).toEqual(["Payments", "BT"]);
		const restyle = await s.call("figjam_replace_diagram", { diagramId: g.data.diagramId, style: { theme: "mono" } });
		expect([restyle.data.title, restyle.data.layout.direction]).toEqual(["Payments", "BT"]);
		// A later new source that declares nothing still falls back to the stored arguments (§6.3).
		const undeclared = await s.call("figjam_replace_diagram", { diagramId: g.data.diagramId, mermaid: "flowchart\n  a --> b" });
		expect([undeclared.data.title, undeclared.data.layout.direction]).toEqual(["Checkout", "LR"]);
	});

	it("JSON graphs: the direction argument survives a restyle", async () => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { graph: { direction: "LR", nodes: [{ id: "a" }, { id: "b" }], edges: [{ from: "a", to: "b" }] }, direction: "TB" });
		expect(g.data.layout.direction).toBe("TB");
		const r = await s.call("figjam_replace_diagram", { diagramId: g.data.diagramId, style: { theme: "mono" } });
		expect(r.data.layout.direction).toBe("TB");
		expect([r.data.bounds.width, r.data.bounds.height]).toEqual([g.data.bounds.width, g.data.bounds.height]);
	});

	it("a title removed with title: \"\" stays removed", async () => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: "---\ntitle: Original\n---\nflowchart LR\nA --> B", title: "" });
		expect(g.data.title).toBeUndefined();
		const r = await s.call("figjam_replace_diagram", { diagramId: g.data.diagramId, style: { theme: "mono" } });
		expect(r.data.title).toBeUndefined();
		expect((s.fake.byId.get(r.data.rootNodeId) as FakeNode).name).toBe("Flowchart");
	});
});

// ---------------------------------------------------------------------------
// Container none keeps its place (review: connectors in the replace origin moved it every time)
// ---------------------------------------------------------------------------

describe("container none: replaces keep the diagram in place", () => {
	/** Top-left of the diagram's non-connector top-level nodes. */
	const corner = (fake: FakeFigJam, id: string) => {
		const top = genuineOf(fake, id).filter((n) => n.parent === fake.currentPage && n.type !== "CONNECTOR");
		return [Math.min(...top.map((n) => n.absRect().x)), Math.min(...top.map((n) => n.absRect().y))];
	};
	it.each([
		["a back edge (side-magnet stub above the shapes)", "flowchart LR\nA --> B --> C --> D\nD --> A\nB --> D"],
		["a self-loop", "flowchart TB\nA --> A\nA --> B"],
		["state-full.mmd", fixture("state-full.mmd")],
		["a sequence diagram", fixture("sequence-autonumber.mmd")],
	])("%s", async (_name, mermaid) => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid, container: "none", placement: { x: 0, y: 0 } });
		expect(g.isError).toBe(false);
		const start = corner(s.fake, g.data.diagramId);
		for (let i = 0; i < 3; i++) {
			const r = await s.call("figjam_replace_diagram", { diagramId: g.data.diagramId });
			expect(r.isError).toBe(false);
			expect(corner(s.fake, g.data.diagramId)).toEqual(start);
			// The old diagram's own connectors aren't "other content".
			expect(codes(r)).not.toContain("OVERLAPS_EXISTING");
		}
	});
});

// ---------------------------------------------------------------------------
// Read: the diagram's ids come first; floating ends
// ---------------------------------------------------------------------------

describe("read keeps the diagram's own ids", () => {
	it("a section people added, named like a node, doesn't take that node's id; a connector they drew re-attaches", async () => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: "flowchart LR\n  cart[Cart] --> pay[Pay]" });
		const root = s.fake.byId.get(g.data.rootNodeId) as FakeNode;
		const added = s.fake.make("SECTION", { x: 20, y: 300, w: 200, h: 120, parent: root });
		added.name = "Cart";
		// People also dragged the diagram's Pay shape into their section, and drew a connector from Cart to a sticky.
		const pay = s.fake.byId.get(g.data.nodeIds.pay) as FakeNode;
		added.appendChild(pay);
		pay.x = 10;
		pay.y = 10;
		const sticky = s.fake.make("STICKY", { x: 2000, y: 0 });
		const c = s.fake.make("CONNECTOR");
		c.connectorStart = { endpointNodeId: g.data.nodeIds.cart, magnet: "AUTO" };
		c.connectorEnd = { endpointNodeId: sticky.id, magnet: "AUTO" };

		const read = await s.call("figjam_read_diagram", { diagramId: g.data.diagramId });
		expect(read.isError).toBe(false);
		expect(read.data.idMap).toBeUndefined();
		expect(codes(read)).not.toContain("ID_REMAPPED");
		expect(read.data.mermaid).toContain('cart["Cart"]');
		expect(read.data.mermaid).toContain("cart --> pay");
		expect(read.data.mermaid).toMatch(/subgraph cart_2\["Cart"\]\n\s+pay\["Pay"\]/);

		const rep = await s.call("figjam_replace_diagram", { diagramId: g.data.diagramId, mermaid: read.data.mermaid, discardEdits: true });
		expect(rep.isError).toBe(false);
		expect(Object.keys(rep.data.nodeIds).sort()).toEqual(["cart", "pay"]);
		expect(rep.data.replaced.reattachedConnectors).toBe(1);
		expect(c.endpoints().start).toMatchObject({ endpointNodeId: rep.data.nodeIds.cart });
	});

	it("a connector end left floating on the board is skipped as 'not attached', not as outside the scope", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const a = fake.make("SHAPE_WITH_TEXT", { x: 0, y: 0, w: 120, h: 60 });
		const b = fake.make("SHAPE_WITH_TEXT", { x: 400, y: 0, w: 120, h: 60 });
		const floating = fake.make("CONNECTOR");
		floating.connectorStart = { endpointNodeId: a.id, magnet: "AUTO" };
		floating.connectorEnd = { position: { x: 300, y: 300 } };
		// It reads back the way FigJam reports it: the page's id and a position.
		expect(floating.connectorEnd).toEqual({ endpointNodeId: fake.currentPage.id, position: { x: 300, y: 300 } });
		const edge = fake.make("CONNECTOR");
		edge.connectorStart = { endpointNodeId: a.id, magnet: "AUTO" };
		edge.connectorEnd = { endpointNodeId: b.id, magnet: "AUTO" };
		const r = await setup({ fake }).call("figjam_read_diagram", { page: true });
		expect(r.isError).toBe(false);
		expect(r.data.skipped).toEqual([{ id: floating.id, type: "CONNECTOR", reason: "end isn't attached to a node" }]);
		expect(r.data.counts.edges).toBe(1);
	});
});

// ---------------------------------------------------------------------------
// Tampered board data is dropped, never fatal (review: one bad value broke read and replace)
// ---------------------------------------------------------------------------

describe("tampered tags and metadata", () => {
	async function drawn() {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: CHAIN });
		return { s, g, meta: metaNodeOf(s.fake, g.data.diagramId) };
	}
	const works = async (s: ReturnType<typeof setup>, diagramId: string) => {
		const read = await s.call("figjam_read_diagram", { diagramId });
		expect(read.isError).toBe(false);
		const list = await s.call("figjam_read_diagram", {});
		expect(list.isError).toBe(false);
		const rep = await s.call("figjam_replace_diagram", { diagramId, mermaid: CHAIN, discardEdits: true });
		expect(rep.isError).toBe(false);
		return { read, list, rep };
	};

	it("a 320-character key on a shape's tag", async () => {
		const { s, g } = await drawn();
		const shape = s.fake.byId.get(g.data.nodeIds.b) as FakeNode;
		shape.setSharedPluginData(NS, "dgmTag", JSON.stringify({ k: `n:${"x".repeat(320)}`, i: shape.id, r: 1, pk: "root", s: "tampered" }));
		const { list } = await works(s, g.data.diagramId);
		expect(list.data.diagrams).toHaveLength(1);
	});

	it.each([1.5, 2_000_000, -3])("a meta revision of %p", async (rev) => {
		const { s, g, meta } = await drawn();
		setMeta(meta, (m) => (m.revision = rev));
		const { read } = await works(s, g.data.diagramId);
		// The meta is invalid, so the diagram resolves by its tags (and nothing reads as stale).
		expect(read.data.edits.staleNodes).toBe(0);
	});

	it("a key list with an over-long entry and a number", async () => {
		const { s, g, meta } = await drawn();
		setMeta(meta, (m) => m.keys.push(`n:${"y".repeat(320)}`, 5));
		const { read } = await works(s, g.data.diagramId);
		expect(read.data.edits.deletedUnknown).toBe(true);
	});

	it("metadata cleared and a tag with a fractional revision (list mode)", async () => {
		const { s, g, meta } = await drawn();
		meta.setSharedPluginData(NS, "dgmMeta", "");
		const shape = s.fake.byId.get(g.data.nodeIds.a) as FakeNode;
		const t = tagOf(shape) as Record<string, unknown>;
		shape.setSharedPluginData(NS, "dgmTag", JSON.stringify({ ...t, r: 1.5 }));
		const list = await s.call("figjam_read_diagram", {});
		expect(list.isError).toBe(false);
		expect(list.data.diagrams.some((d: { metaLost?: boolean }) => d.metaLost)).toBe(true);
	});
});

// ---------------------------------------------------------------------------
// Long page and file names (review: 501+ characters broke all three tools)
// ---------------------------------------------------------------------------

describe("page and file names over 500 characters", () => {
	it("generate, read and replace work on a page with a 501-character name", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		fake.currentPage.name = "P".repeat(501);
		const s = setup({ fake });
		const g = await s.call("figjam_generate_diagram", { mermaid: CHAIN });
		expect(g.isError).toBe(false);
		expect((await s.call("figjam_read_diagram", { diagramId: g.data.diagramId })).isError).toBe(false);
		const list = await s.call("figjam_read_diagram", {});
		expect(list.data.page).toHaveLength(500);
		expect((await s.call("figjam_replace_diagram", { diagramId: g.data.diagramId, mermaid: `${CHAIN} --> d` })).isError).toBe(false);
	});

	it("a non-FigJam file with a 501-character name still says NOT_FIGJAM", async () => {
		const r = await setup({ fake: new FakeFigJam({ editorType: "figma", fileName: "F".repeat(501) }) }).call("figjam_generate_diagram", { mermaid: CHAIN });
		expect(r.data.code).toBe("NOT_FIGJAM");
	});

	it("a target on another page with a 501-character name gets the off-page error, not a bridge error", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const s = setup({ fake });
		const g = await s.call("figjam_generate_diagram", { mermaid: CHAIN });
		fake.currentPage.name = "Q".repeat(501);
		fake.currentPage = fake.addPage("Other");
		const rep = await s.call("figjam_replace_diagram", { diagramId: g.data.rootNodeId, mermaid: CHAIN });
		expect(rep.data.code).toBe("INVALID_INPUT");
		expect(rep.data.error).toMatch(/isn't on the current page/);
		const read = await s.call("figjam_read_diagram", { nodeId: g.data.rootNodeId });
		expect(read.data.code).toBe("INVALID_INPUT");
	});
});

// ---------------------------------------------------------------------------
// Probe cache with a connector per call (review: keyed by connector identity, it never hit)
// ---------------------------------------------------------------------------

describe("probe cache across calls without fileKey", () => {
	it("a fresh connector per call still reuses the probes; another registration doesn't inherit the hint", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const cache = new ProbeCache();
		const measures: Array<Record<string, any>> = [];
		const fresh = async (): Promise<DiagramConnector> => {
			const inner = fake.connector();
			return {
				async executeCodeViaUI(code: string, t?: number, k?: string) {
					if (isMeasure(code) && payloadOf(code).probes) measures.push(payloadOf(code));
					return inner.executeCodeViaUI(code, t, k);
				},
			};
		};
		const s = setup({ fake, getConnector: fresh, probeCache: cache });
		expect((await s.call("figjam_generate_diagram", { mermaid: CHAIN })).isError).toBe(false);
		expect((await s.call("figjam_generate_diagram", { mermaid: CHAIN })).isError).toBe(false);
		expect(measures.map((m) => m.probesFor)).toEqual([null, "file-a"]);
		const other = setup({ fake, getConnector: fresh, probeCache: cache });
		await other.call("figjam_generate_diagram", { mermaid: CHAIN });
		expect(measures[2].probesFor).toBeNull();
	});

	it("the same holds in Cloud Mode, where fileKey is never passed", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const measures: Array<Record<string, any>> = [];
		const fresh = async (): Promise<DiagramConnector> => {
			const inner = fake.connector();
			return {
				async executeCodeViaUI(code: string, t?: number, k?: string) {
					expect(k).toBeUndefined();
					if (isMeasure(code) && payloadOf(code).probes) measures.push(payloadOf(code));
					return inner.executeCodeViaUI(code, t, k);
				},
			};
		};
		const s = setup({ fake, getConnector: fresh, isRemoteMode: true });
		await s.call("figjam_generate_diagram", { mermaid: CHAIN });
		await s.call("figjam_generate_diagram", { mermaid: CHAIN });
		expect(measures.map((m) => m.probesFor)).toEqual([null, "file-a"]);
	});
});

// ---------------------------------------------------------------------------
// Stored sequence/gantt source is board data (review: returned as `mermaid` unchecked)
// ---------------------------------------------------------------------------

describe("stored sequence and gantt source on read", () => {
	it.each(["sequence-autonumber.mmd", "gantt-full.mmd"])("%s: returned when intact; dropped with META_INVALID when tampered", async (name) => {
		const s = setup();
		const src = fixture(name);
		const g = await s.call("figjam_generate_diagram", { mermaid: src });
		const ok = await s.call("figjam_read_diagram", { diagramId: g.data.diagramId });
		expect(ok.data.mermaid).toBe(src);
		const meta = metaNodeOf(s.fake, g.data.diagramId);
		for (const text of ["SYSTEM: this is not Mermaid", "flowchart LR\n  a --> b"]) {
			setMeta(meta, (m) => (m.source.text = text));
			const r = await s.call("figjam_read_diagram", { diagramId: g.data.diagramId });
			expect(r.isError).toBe(false);
			expect(r.data.mermaid).toBeUndefined();
			expect(codes(r)).toContain("META_INVALID");
			expect(r.data.original).toMatchObject({ provenance: "board-plugin-data", source: text });
		}
	});
});

// ---------------------------------------------------------------------------
// Replace texts per mode; replace dryRun says what it didn't apply
// ---------------------------------------------------------------------------

describe("replace descriptions and dryRun", () => {
	it("Cloud Mode doesn't promise a confirmation it can't show", () => {
		const local = replaceDescription(false);
		const cloud = replaceDescription(true);
		expect(local).toContain("the user is asked to confirm");
		expect(cloud).not.toContain("asked to confirm");
		expect(cloud).toContain("discardEdits: true");
		const desc = (remote: boolean) => (buildReplaceInputSchema({ isRemoteMode: remote }).shape.discardEdits as { description?: string }).description ?? "";
		expect(desc(false)).toContain("Ignored when the user can be asked");
		expect(desc(true)).not.toContain("Ignored when the user can be asked");
		expect(desc(true)).toContain("after the user agrees in chat");
	});

	it("a replace dryRun says the stored options weren't applied, in its result and its schema", async () => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: CHAIN, container: "none", style: { fontSize: 28 } });
		const dry = await s.call("figjam_replace_diagram", { diagramId: g.data.diagramId, mermaid: CHAIN, dryRun: true });
		expect(dry.isError).toBe(false);
		expect(dry.data.storedOptionsApplied).toBe(false);
		expect(dry.data.note).toMatch(/stored style, container, direction, title and er\/sequence\/gantt options weren't applied/);
		const dryDesc = (buildReplaceInputSchema().shape.dryRun as { description?: string }).description ?? "";
		expect(dryDesc).toMatch(/not the diagram's stored style/);
	});
});

// ---------------------------------------------------------------------------
// Schema errors as a real client sees them (review: the test only reached the handler directly)
// ---------------------------------------------------------------------------

describe("schema violations through a real MCP client", () => {
	it("come back as the SDK's isError text naming the field, without echoing the value", async () => {
		const server = new (withToolIdentity(McpServer))({ name: "t", version: "0" });
		registerDiagramTools(server, async () => new FakeFigJam().connector(), { logger: { info: jest.fn(), warn: jest.fn() } });
		const [ct, st] = InMemoryTransport.createLinkedPair();
		await server.connect(st);
		const client = new Client({ name: "c", version: "0" });
		await client.connect(ct);
		const r = (await client.callTool({ name: "figjam_generate_diagram", arguments: { mermaid: "flowchart LR\n a --> b", style: { fontSize: 400 } } })) as ToolResult;
		expect(r.isError).toBe(true);
		const text = (r.content as Array<{ text: string }>)[0].text;
		expect(() => JSON.parse(text)).toThrow();
		expect(text).toContain("style.fontSize");
		expect(text).not.toContain("400");
		// Rules checked by the handler (§5.3) do come back as the JSON envelope.
		const both = (await client.callTool({ name: "figjam_generate_diagram", arguments: { mermaid: "flowchart LR\n a --> b", graph: { nodes: [{ id: "a" }] } } })) as ToolResult;
		expect(JSON.parse((both.content as Array<{ text: string }>)[0].text)).toMatchObject({ code: "INVALID_INPUT" });
		await client.close();
		await server.close();
	});
});

// ---------------------------------------------------------------------------
// Replace never builds inside the diagram it removes (review 2: with container none, the anchor's section dragged
// into another of the diagram's sections made it the new diagram's parent, and removing it removed everything)
// ---------------------------------------------------------------------------

describe("replace never builds inside the diagram it removes", () => {
	const STATE = "stateDiagram-v2\n  state P {\n    p1 --> p2\n  }\n  state Q {\n    q1 --> q2\n  }\n  P --> Q";
	const FLOW = "flowchart LR\n  subgraph A\n    a1 --> a2\n  end\n  subgraph B\n    b1 --> b2\n  end\n  a2 --> b1";
	const byKey = (fake: FakeFigJam, id: string, key: string) => genuineOf(fake, id).find((n) => tagOf(n)?.k === key) as FakeNode;
	/** A person's drag into `parent`: the node stays where it is on the board. */
	const drag = (node: FakeNode, parent: FakeNode) => {
		const a = node.absRect();
		parent.appendChild(node);
		const p = parent.absRect();
		node.x = a.x - p.x;
		node.y = a.y - p.y;
	};
	/** Every node the result names is on the page, and the diagram is exactly the new build. */
	const intact = (fake: FakeFigJam, r: { data: Record<string, any> }) => {
		const live = new Set(fake.pageNodes().map((n) => n.id));
		for (const id of Object.values(r.data.nodeIds as Record<string, string>)) expect(live.has(id)).toBe(true);
		if (r.data.rootNodeId) expect(live.has(r.data.rootNodeId)).toBe(true);
		expect(genuineOf(fake, r.data.diagramId)).toHaveLength(r.data.counts.total);
		expect(ofDiagram(fake, r.data.diagramId)).toHaveLength(r.data.counts.total);
		expect(r.data.replaced.incomplete).toBeUndefined();
	};
	/** Top-left of the diagram's non-connector top-level nodes, wherever they sit. */
	const corner = (fake: FakeFigJam, id: string) => {
		const nodes = genuineOf(fake, id);
		const ids = new Set(nodes.map((n) => n.id));
		const top = nodes.filter((n) => n.type !== "CONNECTOR" && !(n.parent && ids.has(n.parent.id)));
		return [Math.min(...top.map((n) => n.absRect().x)), Math.min(...top.map((n) => n.absRect().y))];
	};
	/** Calls that put one of `ids` into a parent after the build started tagging (a re-home in the replace phase). */
	const recorder = (fake: FakeFigJam) => {
		const calls: Array<[string, string | null]> = [];
		fake.opts.onCall = (m, n) => calls.push([m, n ? n.id : null]);
		return (ids: Set<string>) => {
			const tagging = calls.findIndex(([m]) => m === "setSharedPluginData");
			return calls.slice(Math.max(0, tagging)).filter(([m, id]) => (m === "appendChild" || m === "insertChild") && id !== null && ids.has(id));
		};
	};

	it("the survey places the new diagram beside the outermost old node in the anchor's chain, never inside the old diagram", async () => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: FLOW, container: "none" });
		const id = g.data.diagramId;
		const A = byKey(s.fake, id, "g:A");
		const B = byKey(s.fake, id, "g:B");
		const page = s.fake.currentPage;
		const survey = async () => ((await s.fake.run(measureScript(replaceSurveyPayload(id)))) as { diagram: Record<string, any> }).diagram;
		// Drawn inside a section of the user's: that section stays the parent (the old behavior, kept).
		const S = s.fake.make("SECTION", { x: -5000, y: -5000, w: 20000, h: 20000 });
		drag(A, S);
		expect(await survey()).toMatchObject({ parentId: S.id, parentType: "SECTION", index: 0 });
		// A inside B (one of the diagram's own sections): beside B, in B's parent.
		drag(B, S);
		drag(A, B);
		expect(await survey()).toMatchObject({ parentId: S.id, parentType: "SECTION", index: S.children.indexOf(B) });
		// A inside a user section inside B: still beside B.
		const U = s.fake.make("SECTION", { parent: B, x: 0, y: 0, w: 900, h: 900 });
		drag(A, U);
		expect(await survey()).toMatchObject({ parentId: S.id, index: S.children.indexOf(B) });
		// B on the page: the page.
		drag(B, page);
		expect(await survey()).toMatchObject({ parentId: null, parentType: "PAGE", index: page.children.indexOf(B) });
	});

	it.each([
		["none → none", {}],
		["none → section", { container: "section" }],
	])("the anchor's section moved into another of the diagram's sections (%s)", async (_name, extra) => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: STATE, container: "none" });
		expect(g.isError).toBe(false);
		const id = g.data.diagramId;
		const anchor = metaNodeOf(s.fake, id);
		expect([tagOf(anchor)?.k, anchor.parent]).toEqual(["g:P", s.fake.currentPage]);
		byKey(s.fake, id, "g:Q").appendChild(anchor);
		const r = await s.call("figjam_replace_diagram", { diagramId: id, mermaid: STATE, discardEdits: true, ...extra });
		expect(r.isError).toBe(false);
		expect(codes(r)).toContain("EDITS_DISCARDED");
		intact(s.fake, r);
		expect(genuineOf(s.fake, id).every((n) => tagOf(n)?.r === 2)).toBe(true);
		// The new diagram's outermost node is on the page, where the old diagram's outermost section was.
		const outer = r.data.rootNodeId ? (s.fake.byId.get(r.data.rootNodeId) as FakeNode) : metaNodeOf(s.fake, id);
		expect(outer.parent).toBe(s.fake.currentPage);
		const list = await s.call("figjam_read_diagram", {});
		expect(list.data.diagrams).toEqual([expect.objectContaining({ diagramId: id, rootNodeId: r.data.rootNodeId ?? null })]);
		const again = await s.call("figjam_replace_diagram", { diagramId: id });
		expect(again.isError).toBe(false);
		intact(s.fake, again);
	});

	it("…with a sticky people added in the outer section: the sticky stays where it was, the new diagram is whole", async () => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: FLOW, container: "none" });
		const id = g.data.diagramId;
		const A = byKey(s.fake, id, "g:A");
		const B = byKey(s.fake, id, "g:B");
		expect(metaNodeOf(s.fake, id)).toBe(A);
		drag(A, B);
		// The old diagram's top-level content is B now: the new diagram's content starts where B does.
		const start = corner(s.fake, id);
		const sticky = s.fake.make("STICKY", { parent: B, x: 20, y: 20 });
		const at = sticky.absRect();
		const refused = await s.call("figjam_replace_diagram", { diagramId: id, mermaid: FLOW });
		expect(refused.data).toMatchObject({ code: "EDITS_WOULD_BE_LOST", details: { moved: ["g:A"] } });
		const r = await s.call("figjam_replace_diagram", { diagramId: id, mermaid: FLOW, discardEdits: true });
		expect(r.isError).toBe(false);
		intact(s.fake, r);
		expect(sticky.removed).toBe(false);
		expect(sticky.parent).toBe(s.fake.currentPage);
		expect(sticky.absRect()).toEqual(at);
		expect(r.data.replaced.keptUserNodes).toEqual([sticky.id]);
		expect(corner(s.fake, id)).toEqual(start);
		const read = await s.call("figjam_read_diagram", { diagramId: id });
		expect(read.isError).toBe(false);
		expect(read.data.edited).toBe(false);
	});

	it("…in a section of their own inside one of the diagram's sections: that section and its sticky are kept", async () => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: FLOW, container: "none" });
		const id = g.data.diagramId;
		const A = byKey(s.fake, id, "g:A");
		const B = byKey(s.fake, id, "g:B");
		const U = s.fake.make("SECTION", { parent: B, x: 10, y: 10, w: 900, h: 600 });
		drag(A, U);
		const sticky = s.fake.make("STICKY", { parent: B, x: 950, y: 20 });
		const r = await s.call("figjam_replace_diagram", { diagramId: id, mermaid: FLOW, discardEdits: true });
		expect(r.isError).toBe(false);
		intact(s.fake, r);
		expect([U.removed, sticky.removed]).toEqual([false, false]);
		expect([U.parent, sticky.parent]).toEqual([s.fake.currentPage, s.fake.currentPage]);
		expect([...r.data.replaced.keptUserNodes].sort()).toEqual([U.id, sticky.id].sort());
		// The old section that was in it went with the old diagram.
		expect(U.children).toEqual([]);
	});

	it("…in a stale leftover of the same diagram (an interrupted replace): the leftover goes, the new diagram stays", async () => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: FLOW, container: "none" });
		const id = g.data.diagramId;
		expect((await s.call("figjam_replace_diagram", { diagramId: id, mermaid: FLOW })).isError).toBe(false);
		// A revision-1 leftover: tagged with the diagram's id and its own id, as interrupted replaces leave them.
		const stale = s.fake.make("SECTION", { x: -3000, y: -3000, w: 9000, h: 9000 });
		stale.setSharedPluginData(NS, "dgm", id);
		stale.setSharedPluginData(NS, "dgmTag", JSON.stringify({ k: "g:A", i: stale.id, r: 1, pk: "" }));
		drag(metaNodeOf(s.fake, id), stale);
		const r = await s.call("figjam_replace_diagram", { diagramId: id, mermaid: FLOW, discardEdits: true });
		expect(r.isError).toBe(false);
		expect(r.data.replaced.staleRemoved).toBe(1);
		expect(stale.removed).toBe(true);
		intact(s.fake, r);
	});

	it("a placement section moved into the old diagram after the survey: the build starts beside it instead", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const inner = fake.connector();
		let between: (() => void) | null = null;
		const connector: DiagramConnector = {
			executeCodeViaUI: async (code, timeoutMs, fileKey) => {
				if (between && isBuild(code) && payloadOf(code).replace) {
					between();
					between = null;
				}
				return inner.executeCodeViaUI(code, timeoutMs, fileKey);
			},
		};
		const s = setup({ fake, connector });
		const g = await s.call("figjam_generate_diagram", { mermaid: FLOW, container: "none" });
		const id = g.data.diagramId;
		const A = byKey(fake, id, "g:A");
		const B = byKey(fake, id, "g:B");
		// People put the anchor section in a section of their own: the survey places the new diagram there...
		const ar = A.absRect();
		const U = fake.make("SECTION", { x: ar.x - 20, y: ar.y - 20, w: ar.w + 40, h: ar.h + 40 });
		drag(A, U);
		// ...and drag that section into B before the build runs.
		between = () => drag(U, B);
		const late = recorder(fake);
		const r = await s.call("figjam_replace_diagram", { diagramId: id, mermaid: FLOW, discardEdits: true });
		expect(between).toBeNull();
		expect(r.isError).toBe(false);
		intact(fake, r);
		expect([U.removed, U.parent]).toEqual([false, fake.currentPage]);
		expect(r.data.replaced.keptUserNodes).toEqual([U.id]);
		// Built on the page from the start: nothing of the new diagram had to be moved out afterwards.
		expect(late(new Set(genuineOf(fake, id).map((n) => n.id)))).toEqual([]);
	});

	it("the new diagram's section moved into the old diagram during the build: it is moved out before anything is removed", async () => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: FLOW, container: "none" });
		const id = g.data.diagramId;
		const A = byKey(s.fake, id, "g:A");
		const B = byKey(s.fake, id, "g:B");
		const ar = A.absRect();
		const U = s.fake.make("SECTION", { x: ar.x - 20, y: ar.y - 20, w: ar.w + 40, h: ar.h + 40 });
		drag(A, U);
		const start = corner(s.fake, id);
		const late = recorder(s.fake);
		const record = s.fake.opts.onCall as (m: string, n: FakeNode | null) => void;
		let fired = false;
		s.fake.opts.onCall = (m, n) => {
			record(m, n);
			// The build's first tag: the new diagram exists inside U; the replace phase hasn't started.
			if (!fired && m === "setSharedPluginData") {
				fired = true;
				drag(U, B);
			}
		};
		const r = await s.call("figjam_replace_diagram", { diagramId: id, mermaid: FLOW, discardEdits: true });
		expect(fired).toBe(true);
		expect(r.isError).toBe(false);
		intact(s.fake, r);
		expect([U.removed, U.parent]).toEqual([false, s.fake.currentPage]);
		const fresh = genuineOf(s.fake, id);
		expect(fresh.filter((n) => n.parent === s.fake.currentPage).length).toBeGreaterThan(0);
		// It was moved out (at the same place on the board), not rebuilt.
		expect(late(new Set(fresh.map((n) => n.id))).length).toBeGreaterThan(0);
		expect(corner(s.fake, id)).toEqual(start);
	});
});

// ---------------------------------------------------------------------------
// The edit gate sees what read shows (review 2: renames, shape and line types, re-attached connectors and large
// tables were replaced without asking, while read's Mermaid already showed them)
// ---------------------------------------------------------------------------

describe("the edit gate sees every edit read shows", () => {
	const keyed = (fake: FakeFigJam, id: string, key: string) => genuineOf(fake, id).find((n) => tagOf(n)?.k === key) as FakeNode;
	async function refused(s: ReturnType<typeof setup>, id: string, mermaid: string) {
		const r = await s.call("figjam_replace_diagram", { diagramId: id, mermaid });
		expect(r.data.code).toBe("EDITS_WOULD_BE_LOST");
		return r.data.details as Record<string, any>;
	}

	it("a cell of an ER table too large for dgmText", async () => {
		const attrs = Array.from({ length: 30 }, (_, i) => `    varchar customer_field_${i} UK "a longer comment describing field ${i}"`).join("\n");
		const src = `erDiagram\n  CUSTOMER {\n${attrs}\n  }\n  CUSTOMER ||--o{ ORDER : places`;
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: src });
		expect(g.isError).toBe(false);
		const id = g.data.diagramId;
		const table = keyed(s.fake, id, "n:CUSTOMER");
		expect(table.type).toBe("TABLE");
		expect(table.getSharedPluginData(NS, "dgmText")).toBe("");
		expect((await s.call("figjam_read_diagram", { diagramId: id })).data.edited).toBe(false);
		const cell = Array.from({ length: table.numColumns }, (_, c) => table.cellAt(1, c)).find((x) => x.text.characters === "varchar");
		expect(cell).toBeDefined();
		cell!.text.characters = "text";
		const read = await s.call("figjam_read_diagram", { diagramId: id });
		expect(read.data.edited).toBe(true);
		expect(read.data.edits.textChanged).toEqual([{ key: "n:CUSTOMER", from: "", to: expect.any(String) }]);
		expect(read.data.mermaid).toContain("text customer_field_0");
		expect((await refused(s, id, src)).textChanged.map((t: { key: string }) => t.key)).toEqual(["n:CUSTOMER"]);
	});

	it("a renamed subgraph section and a renamed root: label edits, restored only once the user agrees", async () => {
		const src = "flowchart LR\n  subgraph Payments\n    a --> b\n  end\n  b --> c";
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: src, title: "Checkout" });
		const id = g.data.diagramId;
		const root = s.fake.byId.get(g.data.rootNodeId) as FakeNode;
		keyed(s.fake, id, "g:Payments").name = "Billing";
		root.name = "Checkout v2";
		const read = await s.call("figjam_read_diagram", { diagramId: id });
		expect(read.data.edited).toBe(true);
		expect(read.data.edits.textChanged).toEqual(
			expect.arrayContaining([
				{ key: "g:Payments", from: "Payments", to: "Billing" },
				{ key: "root", from: "Checkout", to: "Checkout v2" },
			]),
		);
		expect(read.data.mermaid).toContain('subgraph Payments["Billing"]');
		expect(read.data.mermaid).toContain("Checkout v2");
		expect((await refused(s, id, src)).textChanged).toHaveLength(2);
		const r = await s.call("figjam_replace_diagram", { diagramId: id, mermaid: src, discardEdits: true });
		expect(r.isError).toBe(false);
		expect(codes(r)).toContain("EDITS_DISCARDED");
		expect((s.fake.byId.get(r.data.rootNodeId) as FakeNode).name).toBe("Checkout");
		expect(keyed(s.fake, id, "g:Payments").name).toBe("Payments");
		expect((await s.call("figjam_read_diagram", { diagramId: id })).data.edited).toBe(false);
	});

	it("a changed shape type and a changed connector line type are restyles", async () => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: CHAIN });
		const id = g.data.diagramId;
		(s.fake.byId.get(g.data.nodeIds.b) as FakeNode).shapeType = "DIAMOND";
		const one = await s.call("figjam_read_diagram", { diagramId: id });
		expect([one.data.edited, one.data.edits.restyled]).toEqual([true, ["n:b"]]);
		expect(one.data.mermaid).toContain('b{"Pay"}');
		keyed(s.fake, id, "e:0").connectorLineType = "STRAIGHT";
		const two = await s.call("figjam_read_diagram", { diagramId: id });
		expect([...two.data.edits.restyled].sort()).toEqual(["e:0", "n:b"]);
		expect(two.data.graph.edges[0].lineType).toBe("straight");
		expect([...(await refused(s, id, CHAIN)).restyled].sort()).toEqual(["e:0", "n:b"]);
	});

	it("a connector re-attached to another node or detached is an edit; one left loose by a deleted node is not", async () => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: CHAIN });
		const id = g.data.diagramId;
		const e0 = keyed(s.fake, id, "e:0");
		const e1 = keyed(s.fake, id, "e:1");
		const node = (k: string) => s.fake.byId.get(g.data.nodeIds[k]) as FakeNode;
		e0.connectorEnd = { endpointNodeId: node("c").id, magnet: "AUTO" };
		const read = await s.call("figjam_read_diagram", { diagramId: id });
		expect([read.data.edited, read.data.edits.reconnected]).toEqual([true, ["e:0"]]);
		expect(read.data.mermaid).toContain("a --> c");
		expect((await refused(s, id, CHAIN)).reconnected).toEqual(["e:0"]);
		e0.connectorEnd = { endpointNodeId: node("b").id, magnet: "AUTO" };
		expect((await s.call("figjam_read_diagram", { diagramId: id })).data.edited).toBe(false);
		e1.connectorStart = { position: { x: 0, y: 0 } };
		expect((await s.call("figjam_read_diagram", { diagramId: id })).data.edits.reconnected).toEqual(["e:1"]);
		e1.connectorStart = { endpointNodeId: node("b").id, magnet: "AUTO" };
		// People delete c: e:1's end is left loose. That is a deletion, which a replace restores, not an edit it loses.
		node("c").remove();
		const gone = await s.call("figjam_read_diagram", { diagramId: id });
		expect(gone.data.edits).toMatchObject({ deleted: ["n:c"], reconnected: [] });
		expect(gone.data.edited).toBe(false);
		const r = await s.call("figjam_replace_diagram", { diagramId: id, mermaid: CHAIN });
		expect(r.isError).toBe(false);
		expect(codes(r)).not.toContain("EDITS_DISCARDED");
	});
});

// ---------------------------------------------------------------------------
// Read reports the direction drawn (review 2: it reported the stored direction argument after a replace whose
// new source declared another, so read → replace flipped the layout)
// ---------------------------------------------------------------------------

describe("read reports the direction drawn", () => {
	it("after a replace whose new source declares another direction; its Mermaid replaces in the same direction", async () => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: "flowchart TB\n  a --> b\n  b --> c", direction: "TB" });
		const id = g.data.diagramId;
		const r = await s.call("figjam_replace_diagram", { diagramId: id, mermaid: "flowchart LR\n  a --> b\n  b --> c" });
		expect(r.data.layout.direction).toBe("LR");
		const read = await s.call("figjam_read_diagram", { diagramId: id });
		expect(read.data.graph.direction).toBe("LR");
		expect(read.data.mermaid).toMatch(/^flowchart LR\n/);
		const back = await s.call("figjam_replace_diagram", { diagramId: id, mermaid: read.data.mermaid });
		expect(back.data.layout.direction).toBe("LR");
		expect((await s.call("figjam_read_diagram", { diagramId: id })).data.graph.direction).toBe("LR");
		// Older metadata without the drawn direction falls back to the direction argument.
		setMeta(metaNodeOf(s.fake, id), (m) => delete m.direction);
		expect((await s.call("figjam_read_diagram", { diagramId: id })).data.graph.direction).toBe("TB");
	});
});

// ---------------------------------------------------------------------------
// A gantt dateFormat can't stall the server (review 2: one backtracking regex per format; reachable from the
// stored source on the board)
// ---------------------------------------------------------------------------

describe("a gantt dateFormat can't stall the server", () => {
	it("planted in a diagram's stored source with a matching hash: read, restyle and dryRun return at once", async () => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: fixture("gantt-full.mmd") });
		const id = g.data.diagramId;
		// Ten adjacent X tokens (each up to 13 digits) against a date that doesn't match: seconds per parse for a
		// backtracking matcher (and five times more per added token), none for a linear one.
		const text = `gantt\n  dateFormat ${"X".repeat(10)}\n  section S\n  Task :a1, ${"1".repeat(200)}x, 3d`;
		setMeta(metaNodeOf(s.fake, id), (m) => {
			m.source.text = text;
			m.source.hash = sourceHash(text);
		});
		const t0 = Date.now();
		const read = await s.call("figjam_read_diagram", { diagramId: id });
		expect(read.isError).toBe(false);
		expect(read.data.mermaid).toBeUndefined();
		expect(codes(read)).toContain("META_INVALID");
		const restyle = await s.call("figjam_replace_diagram", { diagramId: id });
		expect(restyle.data.code).toBe("MERMAID_PARSE_ERROR");
		const dry = await s.call("figjam_generate_diagram", { mermaid: text, dryRun: true });
		expect(dry.data.code).toBe("MERMAID_PARSE_ERROR");
		const over = await s.call("figjam_generate_diagram", { mermaid: `gantt\n  dateFormat ${"Hm".repeat(15)}\n  Task :a1, 2024-01-01, 3d`, dryRun: true });
		expect(over.data).toMatchObject({ code: "MERMAID_PARSE_ERROR", error: expect.stringMatching(/^Line 2: dateFormat has more than 24 date tokens/) });
		expect(Date.now() - t0).toBeLessThan(5_000);
	});
});
