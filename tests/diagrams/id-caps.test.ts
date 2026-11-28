/**
 * Id length caps and the dgmTag size backstop (review fix: ids of 299+ characters
 * built a diagram, then failed the result schema with a retryable BRIDGE_ERROR,
 * and ids near 1 KB made tags unreadable). Source ids are capped at 64
 * characters for every kind; keys and tags are checked again before building;
 * the plugin and board-data.ts count tag size the same way; and a build that
 * answered ok:true is never reported as safe to retry.
 */

import { registerDiagramTools } from "../../src/core/diagram-tools";
import { DiagramError } from "../../src/core/diagrams/errors";
import { LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import { ProbeCache, runDiagramPipeline, type DiagramConnector } from "../../src/core/diagrams/pipeline";
import { checkElementTags, type PlanElement } from "../../src/core/diagrams/plan";
import { COMMON, scriptLiteral } from "../../src/core/diagrams/plugin-scripts";
import { FakeFigJam, tagOf, type FakeNode } from "./fake-figjam";

type Handler = (args: unknown, ctx?: unknown) => Promise<{ content?: Array<{ type: string; text: string }>; isError?: boolean }>;

const NS = "figmaconsole";
const noConnect = {
	getDesktopConnector: async (): Promise<DiagramConnector> => {
		throw new Error("dryRun must not connect");
	},
};

async function dryRunError(mermaid: string): Promise<DiagramError> {
	try {
		await runDiagramPipeline({ mermaid, dryRun: true }, noConnect);
	} catch (e) {
		if (e instanceof DiagramError) return e;
		throw e;
	}
	throw new Error("expected an error");
}

function setup(opts: { fake?: FakeFigJam; wrap?: (inner: DiagramConnector) => DiagramConnector } = {}) {
	const fake = opts.fake ?? new FakeFigJam({ fileKey: "file-a" });
	const tools = new Map<string, Handler>();
	const server = { registerTool: (name: string, _c: unknown, h: Handler) => tools.set(name, h) };
	const inner = fake.connector();
	registerDiagramTools(server as never, async () => (opts.wrap ? opts.wrap(inner) : inner), { probeCache: new ProbeCache(), logger: { info: jest.fn(), warn: jest.fn() }, getServerVersion: () => "9.9.9" });
	const call = async (name: string, args: Record<string, unknown>) => {
		const r = await (tools.get(name) as Handler)(args);
		return { data: JSON.parse((r.content as Array<{ text: string }>)[0].text) as Record<string, any>, isError: r.isError === true };
	};
	return { fake, call };
}

const genuine = (fake: FakeFigJam, diagramId: string) => fake.pageNodes().filter((n) => n.getSharedPluginData(NS, "dgm") === diagramId && tagOf(n)?.i === n.id);

describe("source ids are capped at 64 characters, for every kind, before dryRun returns", () => {
	const cases: Array<[string, (id: string) => string, number]> = [
		["a flowchart node", (x) => `flowchart TB\n  ${x}[Start] --> b[End]`, 2],
		["a flowchart subgraph", (x) => `flowchart TB\n  subgraph ${x}[Group]\n    a --> b\n  end`, 2],
		["a state", (x) => `stateDiagram-v2\n  [*] --> ${x}\n  ${x} --> [*]`, 2],
		["an ER entity", (x) => `erDiagram\n  ${x} ||--o{ B : has`, 2],
		["an architecture service", (x) => `architecture-beta\n  service ${x}(server)[S]\n  service b(server)[B]\n  ${x}:R -- L:b`, 2],
		["a sequence participant", (x) => `sequenceDiagram\n  participant ${x}\n  ${x}->>B: hi`, 2],
		["a gantt task", (x) => `gantt\n  dateFormat YYYY-MM-DD\n  A task : ${x}, 2024-01-01, 2d`, 3],
	];
	it.each(cases)("%s", async (_name, make, line) => {
		await expect(runDiagramPipeline({ mermaid: make("a".repeat(64)), dryRun: true }, noConnect)).resolves.toMatchObject({ success: true });
		const e = await dryRunError(make("a".repeat(65)));
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.line).toBe(line);
		expect(e.message).toMatch(/is 65 characters; ids can be at most 64 characters/);
		// The 400-character id from the report fails the same way, without echoing it whole.
		const long = await dryRunError(make("a".repeat(400)));
		expect(long.code).toBe("LIMIT_EXCEEDED");
		expect(long.message.length).toBeLessThan(200);
	});

	it("ids the state parser derives from a 64-character composite (pseudo-states, regions) are allowed", async () => {
		const x = "c".repeat(64);
		const src = `stateDiagram-v2\n  state ${x} {\n    [*] --> a\n    a --> [*]\n    --\n    [*] --> b\n  }\n  [*] --> ${x}`;
		await expect(runDiagramPipeline({ mermaid: src, dryRun: true }, noConnect)).resolves.toMatchObject({ success: true });
	});

	it("a generate with a 299-character id fails before anything is drawn (it used to draw, then error)", async () => {
		const s = setup();
		const r = await s.call("figjam_generate_diagram", { mermaid: `flowchart LR\n  ${"x".repeat(299)} --> b` });
		expect(r.isError).toBe(true);
		expect(r.data.code).toBe("LIMIT_EXCEEDED");
		expect(s.fake.pageNodes()).toEqual([]);
	});
});

describe("the longest allowed ids round-trip through generate, read and replace", () => {
	it.each([
		["ASCII", "a"],
		["CJK (3 UTF-8 bytes each)", "中"],
	])("%s", async (_name, ch) => {
		const g = `g${ch.repeat(63)}`;
		const a = `a${ch.repeat(63)}`;
		const b = `b${ch.repeat(63)}`;
		const src = `flowchart TB\n  subgraph ${g}[Group]\n    ${a}[Start] --> ${b}[End]\n  end`;
		const s = setup();
		const gen = await s.call("figjam_generate_diagram", { mermaid: src });
		expect(gen.isError).toBe(false);
		expect(Object.keys(gen.data.nodeIds).sort()).toEqual([a, b].sort());
		// Every tag the build wrote is within 1,024 UTF-8 bytes, so every node reads back as genuine.
		const nodes = genuine(s.fake, gen.data.diagramId);
		expect(nodes).toHaveLength(gen.data.counts.total);
		for (const n of nodes) expect(new TextEncoder().encode(n.getSharedPluginData(NS, "dgmTag")).length).toBeLessThanOrEqual(1024);

		const read = await s.call("figjam_read_diagram", { diagramId: gen.data.diagramId });
		expect(read.isError).toBe(false);
		expect((read.data.warnings ?? []).map((w: { code: string }) => w.code)).not.toContain("META_INVALID");
		expect(read.data.edited).toBe(false);
		// Mermaid-safe ids are ASCII, so CJK ids come back remapped (idMap), ASCII ones as written.
		const ida = read.data.idMap?.[a] ?? a;
		const idb = read.data.idMap?.[b] ?? b;
		expect(read.data.mermaid).toContain(`${ida} --> ${idb}`);

		const rep = await s.call("figjam_replace_diagram", { diagramId: gen.data.diagramId, mermaid: src });
		expect(rep.isError).toBe(false);
		expect(rep.data.replaced.keptUserNodes).toEqual([]);
		expect(rep.data.replaced.reattachedConnectors).toBe(0);
		expect(s.fake.byType("CONNECTOR")).toHaveLength(1);
		const list = await s.call("figjam_read_diagram", {});
		expect(list.data.diagrams).toHaveLength(1);
		expect(list.data.diagrams[0].nodeCount).toBe(gen.data.counts.total);
	});
});

describe("the plan's key and tag backstop", () => {
	const lone = "\ud800".repeat(64);
	it("refuses an element key over 300 characters", () => {
		const el = { t: "shape", key: `n:${"k".repeat(299)}`, parent: null, x: 0, y: 0, w: 10, h: 10, shapeType: "SQUARE", text: "", font: "medium", fontSize: 14, fill: null, stroke: null, sh: "rect" } as PlanElement;
		expect(() => checkElementTags([el], true, LOCAL_LIMITS)).toThrow(/characters of key; the limit is 300/);
	});

	it("refuses a tag that would be over 1,024 UTF-8 bytes (lone surrogates escape to 6 characters each)", () => {
		const el = {
			t: "connector",
			key: "e:0",
			parent: `g:${lone}`,
			from: { x: 0, y: 0 },
			to: { x: 1, y: 1 },
			lineType: "ELBOWED",
			startCap: "NONE",
			endCap: "ARROW_LINES",
			edgeMeta: { from: lone, to: lone, line: "solid", minLength: 1 },
		} as PlanElement;
		let err: unknown;
		try {
			checkElementTags([el], true, LOCAL_LIMITS);
		} catch (e) {
			err = e;
		}
		expect(err).toBeInstanceOf(DiagramError);
		expect((err as DiagramError).code).toBe("LIMIT_EXCEEDED");
		expect((err as DiagramError).message).toMatch(/bytes of FigJam plugin data; the limit is 1,024/);
	});
});

describe("readTag counts UTF-8 bytes, like board-data.ts", () => {
	it("a tag under 1,024 UTF-16 units but over 1,024 UTF-8 bytes isn't genuine; the ASCII control is", async () => {
		const fake = new FakeFigJam();
		const node = fake.make("SHAPE_WITH_TEXT") as FakeNode;
		const run = async (s: string) => {
			node.setSharedPluginData(NS, "dgmTag", JSON.stringify({ k: "n:a", i: node.id, r: 1, pk: "", s }));
			const code = "const P = JSON.parse(" + scriptLiteral(node.id) + ");\nconst NS = 'figmaconsole';\n" + COMMON + "\nconst n = await figma.getNodeByIdAsync(P); return isGenuine(n, readTag(n));";
			return fake.run(code);
		};
		const cjk = "中".repeat(340);
		expect(JSON.stringify({ k: "n:a", i: node.id, r: 1, pk: "", s: cjk }).length).toBeLessThan(1024);
		expect(new TextEncoder().encode(JSON.stringify({ k: "n:a", i: node.id, r: 1, pk: "", s: cjk })).length).toBeGreaterThan(1024);
		expect(await run(cjk)).toBe(false);
		expect(await run("a".repeat(320))).toBe(true);
	});
});

describe("a build that answered ok:true is never reported as safe to retry", () => {
	const isBuild = (code: string) => code.includes("stage = 'edits-recheck'");
	/** Corrupts the build's answer after it ran: the diagram is on the board, its result can't be read. */
	const corrupt = (inner: DiagramConnector): DiagramConnector => ({
		async executeCodeViaUI(code: string, t?: number, k?: string) {
			const env = (await inner.executeCodeViaUI(code, t, k)) as { success: boolean; result: Record<string, any> };
			if (isBuild(code) && env.result?.ok === true) env.result.ids.push([`n:${"x".repeat(400)}`, "1:1"]);
			return env;
		},
	});

	it("generate: BRIDGE_ERROR with the diagramId, rolledBack false, and 'don't call again'", async () => {
		const s = setup({ wrap: corrupt });
		const r = await s.call("figjam_generate_diagram", { mermaid: "flowchart LR\n  a --> b" });
		expect(r.isError).toBe(true);
		expect(r.data.code).toBe("BRIDGE_ERROR");
		expect(r.data.rolledBack).toBe(false);
		expect(r.data.details).toMatchObject({ built: true });
		expect(r.data.details.diagramId).toMatch(/^dgm_[a-z0-9]{10}$/);
		expect(r.data.hint).toContain("Don't call figjam_generate_diagram again");
		expect(r.data.hint).toContain(`figjam_read_diagram({ diagramId: "${r.data.details.diagramId}" })`);
		// It is on the board, under that id.
		expect(genuine(s.fake, r.data.details.diagramId).length).toBeGreaterThan(0);
	});

	it("replace: the same, naming figjam_replace_diagram", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const plain = setup({ fake });
		const g = await plain.call("figjam_generate_diagram", { mermaid: "flowchart LR\n  a --> b" });
		const s = setup({ fake, wrap: corrupt });
		const r = await s.call("figjam_replace_diagram", { diagramId: g.data.diagramId, mermaid: "flowchart LR\n  a --> b --> c" });
		expect(r.isError).toBe(true);
		expect(r.data.code).toBe("BRIDGE_ERROR");
		expect(r.data.rolledBack).toBe(false);
		expect(r.data.details.diagramId).toBe(g.data.diagramId);
		expect(r.data.hint).toContain("Don't call figjam_replace_diagram again");
	});
});
