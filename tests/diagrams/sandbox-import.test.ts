/**
 * Figma's plugin sandbox refuses a whole script whose text looks like a
 * dynamic import ("Syntax error: possible import expression rejected around
 * line N"), even inside a string literal (found live 2026-11-28 during the
 * SVG/assets work, in Design files, live-results.md). The message is
 * realms-shim's rejectImportExpressions, which matches "import" followed by
 * "(", "//" or "/*". Diagram scripts carry user text: Mermaid labels, titles,
 * notes, section names, and the stored source itself. So in a script payload
 * the first letter of every "import" (any case) is written as a JSON escape
 * (backslash-u-0069 / -0049), every "(" as backslash-u-0028, and no static
 * script text contains import followed by any of those.
 *
 * FakeFigJam applies the same rule (sandboxRefusal), so every test that draws,
 * replaces or reads also enforces it; the cases here make sure the hostile
 * forms actually reach the scripts and come back unchanged.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { registerDiagramTools } from "../../src/core/diagram-tools";
import { LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import { batchTexts, collectTexts, toMeasureText } from "../../src/core/diagrams/measure";
import { utf8Bytes } from "../../src/core/diagrams/ids";
import { ProbeCache } from "../../src/core/diagrams/pipeline";
import * as scripts from "../../src/core/diagrams/plugin-scripts";
import { buildScript, finalizeScript, measurePayload, measureScript, readScript, replaceSurveyPayload, sandboxSafeLiteral, scriptLiteral } from "../../src/core/diagrams/plugin-scripts";
import { resolveStyle } from "../../src/core/diagrams/style";
import { FakeFigJam, SANDBOX_IMPORT_CALL, sandboxRefusal, type FakeNode } from "./fake-figjam";
import { DRAWING_FIXTURES, drawingFixture, drawingPlanFor, fixtureModel, GRAPH_FIXTURES, modelFor, planFor, TEST_DIAGRAM_ID } from "./script-helpers";

type ToolResult = { content?: Array<{ type: string; text: string }>; isError?: boolean };
type Handler = (args: unknown, ctx?: unknown) => Promise<ToolResult>;

const NS = "figmaconsole";
/**
 * The forms the sandbox rejects (or might: other case, comments and line breaks in between), including
 * "import" followed by a line or block comment with no "(" at all.
 */
const HOSTILE = [
	"import (x)",
	"IMPORT(",
	"reimport/**/(y)",
	"dynamic import\t(z)",
	"Import\n(next line)",
	"import // c\n(d)",
	"import // x",
	"import /* x */",
	"import//x",
	"IMPORT/*y",
];
const HEAD = "const P = JSON.parse(";
/** realms-shim's rejectImportExpressions pattern, verbatim (the source of Figma's message). */
const REALMS_IMPORT = /\bimport\s*(?:\(|\/[/*])/;

function setup(fake = new FakeFigJam({ fileKey: "file-a" }), isRemoteMode = false) {
	const tools = new Map<string, Handler>();
	const server = { registerTool: (name: string, _c: unknown, h: Handler) => tools.set(name, h) };
	registerDiagramTools(server as never, async () => fake.connector(), {
		probeCache: new ProbeCache(),
		logger: { info: jest.fn(), warn: jest.fn() },
		getServerVersion: () => "9.9.9",
		isRemoteMode,
	});
	const call = async (name: string, args: Record<string, unknown>) => {
		const r = await (tools.get(name) as Handler)(args);
		return { data: r.content ? (JSON.parse(r.content[0].text) as Record<string, any>) : {}, isError: r.isError === true };
	};
	return { fake, call };
}

/** The payload literal of a generated script (between `JSON.parse(` and `);\nconst NS`). */
function literalOf(code: string): string {
	expect(code.startsWith(HEAD)).toBe(true);
	return code.slice(HEAD.length, code.indexOf(");\nconst NS"));
}

/** Every script a call sent: none would be refused, no "(" or "import" in a payload, and the payload decodes. */
function checkRuns(fake: FakeFigJam, from = 0): Array<Record<string, unknown>> {
	const runs = fake.runs.slice(from);
	expect(runs.length).toBeGreaterThan(0);
	return runs.map((r, i) => {
		expect({ run: i, refused: sandboxRefusal(r.code) }).toEqual({ run: i, refused: null });
		// The realms-shim pattern itself, as a second check independent of the fake's broader one.
		expect({ run: i, realms: REALMS_IMPORT.test(r.code) }).toEqual({ run: i, realms: false });
		const lit = literalOf(r.code);
		expect({ run: i, parenInPayload: lit.includes("("), importInPayload: /import/i.test(lit) }).toEqual({ run: i, parenInPayload: false, importInPayload: false });
		return JSON.parse(JSON.parse(lit) as string) as Record<string, unknown>;
	});
}

/** Every text FigJam holds on the page: shape, sticky, connector and TEXT characters, section names, table cells. */
function boardTexts(fake: FakeFigJam): string[] {
	const out: string[] = [];
	for (const n of fake.pageNodes()) {
		if (n.type === "SECTION") out.push(n.name);
		if (n.text) out.push(n.text.characters);
		for (const row of n.cells) for (const c of row) out.push(c.text.characters);
	}
	return out;
}

const metaOf = (fake: FakeFigJam, diagramId: string) => {
	const n = fake.pageNodes().find((x) => x.getSharedPluginData(NS, "dgm") === diagramId && x.getSharedPluginData(NS, "dgmMeta") !== "") as FakeNode;
	return JSON.parse(n.getSharedPluginData(NS, "dgmMeta")) as Record<string, any>;
};

// ---------------------------------------------------------------------------
// The rule itself
// ---------------------------------------------------------------------------

describe("the sandbox rule (as FakeFigJam enforces it)", () => {
	it("refuses import( in any case, spacing or comment form, even inside a string, and names the line", async () => {
		for (const text of HOSTILE) expect({ text, refused: sandboxRefusal(`const s = ${JSON.stringify(text)};`) !== null }).toEqual({ text, refused: true });
		expect(sandboxRefusal("const a = 1;\n// import (x)\nreturn a;")).toBe("possible import expression rejected around line 3");
		expect(sandboxRefusal("const important = (1); return important;")).toBeNull();
		const fake = new FakeFigJam();
		await expect(fake.connector().executeCodeViaUI("return 'import (x)';")).resolves.toEqual({
			success: false,
			error: "Syntax error: possible import expression rejected around line 2",
		});
		await expect(fake.run("return 'IMPORT(';")).rejects.toThrow(/possible import expression rejected/);
	});

	it("refuses import followed by a line or block comment with no ( anywhere, as realms-shim does", async () => {
		for (const text of ["import // x", "import /* x */", "import//x", "a label import //cdn.example.com"]) {
			const code = `const s = ${JSON.stringify(text)};`;
			expect({ text, realms: REALMS_IMPORT.test(code), fake: sandboxRefusal(code) !== null }).toEqual({ text, realms: true, fake: true });
		}
		await expect(new FakeFigJam().connector().executeCodeViaUI("return 'import //x';")).resolves.toEqual({
			success: false,
			error: "Syntax error: possible import expression rejected around line 2",
		});
	});

	it("the fake's pattern contains the real one: whatever realms-shim refuses, the fake refuses", () => {
		const samples = [
			...HOSTILE,
			"import(", "import (", "import\n(", "import//", "import/*", "import \t /* c */", "x.import(y)", "import (",
			"important (no)", "imports (no)", "import /x/ (regex divide)", "import - (minus)", "IMPORT //", "Import/*",
		];
		for (const s of samples) {
			const code = `const s = ${JSON.stringify(s)}; // ${s.replace(/\n/g, " ")}\n${s}`;
			if (REALMS_IMPORT.test(code)) expect({ s, fake: sandboxRefusal(code) !== null }).toEqual({ s, fake: true });
		}
	});

	it("an unescaped payload would have been refused: the literal escaping is what lets these through", () => {
		for (const label of [HOSTILE[0], "import // x", "import /* x */", "import//x"]) {
			const raw = JSON.stringify(JSON.stringify({ label }));
			expect({ label, raw: sandboxRefusal(`${HEAD}${raw});`) !== null }).toEqual({ label, raw: true });
			expect({ label, escaped: sandboxRefusal(`${HEAD}${scriptLiteral({ label })});`) }).toEqual({ label, escaped: null });
		}
	});
});

// ---------------------------------------------------------------------------
// The literal
// ---------------------------------------------------------------------------

describe("scriptLiteral", () => {
	it("writes every ( as \\u0028 and the first letter of every import as an escape, and decodes to the same value", () => {
		const payload = {
			more: ["\\import after a backslash", "\\\\import after two", "\\u0069mport already escaped", "important imports", "iMpOrT mixed", "\timport\t//tab"],
			labels: [...HOSTILE, "plain (parens)", "\\(escaped", "a\\u0028b literal backslash-u", "((nested))", "emoji 🚀 (rocket)", "line\u2028sep\u2029para"],
			nested: { "key (with) parens": ["import(", { deeper: "IMPORT  (" }], "import // key": "import/*value" },
		};
		const lit = scriptLiteral(payload);
		expect(lit).not.toContain("(");
		expect(lit).not.toMatch(/import/i);
		expect(REALMS_IMPORT.test(lit)).toBe(false);
		expect(lit).not.toContain("\u2028");
		expect(lit).not.toContain("\u2029");
		expect(SANDBOX_IMPORT_CALL.test(lit)).toBe(false);
		// The JS engine reads the literal as a string holding JSON; JSON.parse reads the escapes the same way.
		const asJs = new Function(`return ${lit};`)() as string;
		expect(JSON.parse(asJs)).toEqual(payload);
		expect(JSON.parse(JSON.parse(lit) as string)).toEqual(payload);
	});

	it("sandboxSafeLiteral changes only (, U+2028, U+2029 and the first letter of import", () => {
		expect(sandboxSafeLiteral('"a(b)c"')).toBe('"a\\u0028b)c"');
		expect(sandboxSafeLiteral('"no parens"')).toBe('"no parens"');
		expect(sandboxSafeLiteral('"import //x"')).toBe('"\\u0069mport //x"');
		expect(sandboxSafeLiteral('"IMPORT /*x*/ Import iMPORT"')).toBe('"\\u0049MPORT /*x*/ \\u0049mport \\u0069MPORT"');
		// Each single literal decodes to its input, whatever surrounds the word.
		for (const s of ["import", "\\import", "\\\\import", '"import"', "\\u0069mport", "x\\nimport//y", "importimport("]) {
			const lit = sandboxSafeLiteral(JSON.stringify(s));
			expect({ s, decoded: JSON.parse(lit), js: new Function(`return ${lit};`)() }).toEqual({ s, decoded: s, js: s });
		}
	});

	it("measure batches still count bytes exactly when labels are full of (", () => {
		const model = modelFor({ nodes: Array.from({ length: 300 }, (_, i) => ({ id: `n${i}`, label: `import (${i}) ${"(".repeat(i % 50)}` })) });
		const reqs = collectTexts(model, resolveStyle(undefined, model.kind), LOCAL_LIMITS);
		// A small byte cap, a few batches above the bare script's own size (about 33 KB).
		const small = { ...LOCAL_LIMITS, MEASURE_BATCH_TEXTS: 200, MEASURE_BATCH_BYTES: 45_000 };
		const first = { probesFor: null };
		const base = (isFirst: boolean) => utf8Bytes(measureScript(measurePayload([], isFirst ? first : null)));
		const batches = batchTexts(reqs, small, base);
		expect(batches.length).toBeGreaterThan(2);
		expect(batches.flat()).toHaveLength(reqs.length);
		batches.forEach((b, i) => {
			const code = measureScript(measurePayload(b.map((r, k) => toMeasureText(r, k)), i === 0 ? first : null));
			// Each "(" costs six bytes in the literal; the running count includes that, so no batch is over.
			expect(utf8Bytes(code)).toBeLessThanOrEqual(45_000);
			expect(sandboxRefusal(code)).toBeNull();
		});
	});
});

// ---------------------------------------------------------------------------
// Static script text
// ---------------------------------------------------------------------------

describe("no static script text contains import(", () => {
	it("every String.raw body and exported snippet in plugin-scripts.ts", () => {
		const src = readFileSync(join(__dirname, "..", "..", "src", "core", "diagrams", "plugin-scripts.ts"), "utf8");
		const bodies = [...src.matchAll(/String\.raw`([\s\S]*?)`/g)].map((m) => m[1]);
		// COMMON, EDITOR_CHECK and the MEASURE, BUILD, FINALIZE and READ bodies.
		expect(bodies.length).toBeGreaterThanOrEqual(6);
		bodies.forEach((body, i) => expect({ body: i, importCall: SANDBOX_IMPORT_CALL.test(body) }).toEqual({ body: i, importCall: false }));
		const exported = Object.entries(scripts).filter(([, v]) => typeof v === "string") as Array<[string, string]>;
		expect(exported.map(([k]) => k)).toEqual(expect.arrayContaining(["COMMON", "NAMESPACE"]));
		for (const [name, text] of exported) expect({ name, importCall: SANDBOX_IMPORT_CALL.test(text) }).toEqual({ name, importCall: false });
	});

	it.each(GRAPH_FIXTURES)("every script generated for %s (measure, build, finalize, read)", (name) => {
		const model = fixtureModel(name);
		const reqs = collectTexts(model, resolveStyle(undefined, model.kind), LOCAL_LIMITS, { container: "none", title: "T" });
		const texts = reqs.map((r, i) => toMeasureText(r, i));
		const codes = [
			measureScript(measurePayload(texts, { probesFor: null, near: "1:2", inside: "3:4" })),
			measureScript(measurePayload(texts, null)),
			measureScript(replaceSurveyPayload(TEST_DIAGRAM_ID)),
			buildScript(planFor(model).plan),
			buildScript(planFor(fixtureModel(name), { container: "none" }).plan),
			finalizeScript({ diagramId: TEST_DIAGRAM_ID, expectFileKey: null, moves: [{ id: "1:2", x: 1, y: 2 }], resizes: [], reattach: [], view: { zoom: true, select: true }, viewIds: ["1:2"] }),
			readScript({ mode: "list", maxNodes: 500, scanMax: 20_000, maxList: 200 }),
			readScript({ mode: "diagram", diagramId: TEST_DIAGRAM_ID, maxNodes: 500, scanMax: 20_000, maxList: 200 }),
			readScript({ mode: "board", page: true, maxNodes: 500, scanMax: 20_000, maxList: 200 }),
		];
		codes.forEach((code, i) => expect({ name, script: i, refused: sandboxRefusal(code) }).toEqual({ name, script: i, refused: null }));
	});

	it.each(DRAWING_FIXTURES)("every build generated for %s", (name) => {
		const { plan } = drawingPlanFor(drawingFixture(name));
		expect(sandboxRefusal(buildScript(plan))).toBeNull();
	});
});

// ---------------------------------------------------------------------------
// User text through the tools, end to end
// ---------------------------------------------------------------------------

describe("labels, titles, notes and section names with import( draw, store and read back unchanged", () => {
	const FLOW = [
		"%% kept in the stored source: import (comment)",
		"flowchart LR",
		'  subgraph grp ["Section import (one)"]',
		'    a["import (x)"] --> b["IMPORT("]',
		"  end",
		'  b -->|"reimport/**/(y)"| c["dynamic import\t(z)"]',
		// "import" then a line or block comment, no "(" (realms-shim rejects these too).
		"%% import // and import /* in a comment */",
		'  c -->|"import//x"| d["import // x"]',
		'  d --> e["import /* legacy */ module"]',
		'  e --> f["import //cdn.example.com"]',
	].join("\n");

	it("flowchart: generate, read, restyle from the stored source, replace with new text", async () => {
		const s = setup();
		const g = await s.call("figjam_generate_diagram", { mermaid: FLOW, title: "Plan import (draft)" });
		expect(g.isError).toBe(false);
		const payloads = checkRuns(s.fake);
		// The hostile text really travelled in the payloads (as "(" once decoded).
		const sent = JSON.stringify(payloads);
		for (const t of ["import (x)", "IMPORT(", "reimport/**/(y)", "Section import (one)", "Plan import (draft)", "import (comment)", "import // x", "import//x", "import /* legacy */ module", "import //cdn.example.com", "import /* in a comment */"]) {
			expect({ t, sent: sent.includes(t) }).toEqual({ t, sent: true });
		}

		const texts = boardTexts(s.fake);
		for (const t of ["import (x)", "IMPORT(", "reimport/**/(y)", "dynamic import\t(z)", "Section import (one)", "Plan import (draft)", "import // x", "import//x", "import /* legacy */ module", "import //cdn.example.com"]) {
			expect({ t, drawn: texts.includes(t) }).toEqual({ t, drawn: true });
		}
		expect(metaOf(s.fake, g.data.diagramId).source.text).toBe(FLOW);

		// Read: the stored source comes back byte for byte, and the current state re-parses.
		let mark = s.fake.runs.length;
		const read = await s.call("figjam_read_diagram", { diagramId: g.data.diagramId });
		expect(read.isError).toBe(false);
		checkRuns(s.fake, mark);
		expect(read.data.original.source).toBe(FLOW);
		expect(read.data.edited).toBe(false);
		expect(read.data.mermaid).toContain("import (x)");
		expect(read.data.mermaid).toContain("import //cdn.example.com");
		const dry = await s.call("figjam_generate_diagram", { mermaid: read.data.mermaid, dryRun: true });
		expect(dry.isError).toBe(false);

		// Restyle: no source in the call, so the stored source goes back into a build payload.
		mark = s.fake.runs.length;
		const restyled = await s.call("figjam_replace_diagram", { diagramId: g.data.diagramId, style: { theme: "mono" } });
		expect(restyled.isError).toBe(false);
		checkRuns(s.fake, mark);
		expect(metaOf(s.fake, g.data.diagramId).source.text).toBe(FLOW);
		expect(boardTexts(s.fake)).toEqual(expect.arrayContaining(["import (x)", "Section import (one)", "Plan import (draft)", "import /* legacy */ module"]));

		// Replace with new hostile text and a title that is "import" then a line comment.
		mark = s.fake.runs.length;
		const next = `${FLOW}\n  f --> g["IMPORT (final)"] --> h["IMPORT/*final*/"]`;
		const replaced = await s.call("figjam_replace_diagram", { diagramId: g.data.diagramId, mermaid: next, title: "import //x" });
		expect(replaced.isError).toBe(false);
		checkRuns(s.fake, mark);
		expect(boardTexts(s.fake)).toEqual(expect.arrayContaining(["IMPORT (final)", "IMPORT/*final*/", "import //x"]));
		expect(metaOf(s.fake, g.data.diagramId).source.text).toBe(next);
	});

	it("JSON graph: node, edge and group labels and the title; read back as a graph generate accepts", async () => {
		const s = setup();
		const graph = {
			nodes: [
				{ id: "a", label: "import (x)", group: "g" },
				{ id: "b", label: "IMPORT(", kind: "sticky" as const },
				{ id: "c", label: "reimport/**/(y)", kind: "text" as const },
				{ id: "d", label: "import/*x" },
			],
			edges: [{ from: "a", to: "b", label: "import (edge)" }, { from: "b", to: "c" }, { from: "c", to: "d", label: "import // edge" }],
			groups: [{ id: "g", label: "Group import (g)" }],
		};
		const g = await s.call("figjam_generate_diagram", { graph, title: "IMPORT (json)" });
		expect(g.isError).toBe(false);
		checkRuns(s.fake);
		expect(boardTexts(s.fake)).toEqual(expect.arrayContaining(["import (x)", "IMPORT(", "reimport/**/(y)", "import (edge)", "Group import (g)", "IMPORT (json)", "import/*x", "import // edge"]));
		expect(JSON.parse(metaOf(s.fake, g.data.diagramId).source.text)).toMatchObject(graph);

		const read = await s.call("figjam_read_diagram", { diagramId: g.data.diagramId, format: "json" });
		expect(read.isError).toBe(false);
		const labels = (read.data.graph.nodes as Array<{ label?: string }>).map((n) => n.label);
		expect(labels).toEqual(expect.arrayContaining(["import (x)", "IMPORT(", "reimport/**/(y)", "import/*x"]));
		// The graph read back draws again, through the same escaping.
		const mark = s.fake.runs.length;
		const again = await s.call("figjam_generate_diagram", { graph: read.data.graph });
		expect(again.isError).toBe(false);
		checkRuns(s.fake, mark);
	});

	it("sequence: participant aliases, messages, notes, box labels and the title", async () => {
		const s = setup();
		const src = [
			"---",
			"title: Call import (flow)",
			"---",
			"sequenceDiagram",
			"  box Import (side)",
			"    participant A as reimport/**/(y)",
			"  end",
			"  participant B as IMPORT(svc)",
			"  A->>B: import (x)",
			"  Note over A,B: import (note)",
			"  B-->>A: done IMPORT(ok)",
			"  A->>B: import // msg",
			"  Note right of B: import /* note */",
		].join("\n");
		const g = await s.call("figjam_generate_diagram", { mermaid: src });
		expect(g.isError).toBe(false);
		expect(g.data.title).toBe("Call import (flow)");
		checkRuns(s.fake);
		expect(boardTexts(s.fake)).toEqual(
			expect.arrayContaining(["reimport/**/(y)", "IMPORT(svc)", "import (x)", "import (note)", "done IMPORT(ok)", "Call import (flow)", "import // msg", "import /* note */"]),
		);
		const read = await s.call("figjam_read_diagram", { diagramId: g.data.diagramId });
		expect(read.data.original.source).toBe(src);
		expect(read.data.mermaid).toBe(src);
	});

	it("gantt: the title, section names and task names", async () => {
		const s = setup();
		const src = [
			"gantt",
			"  title Release import (v2)",
			"  dateFormat YYYY-MM-DD",
			"  section Import (phase)",
			"  import (data) :a1, 2026-01-05, 3d",
			"  IMPORT(check) :after a1, 2d",
			"  import //next :after a1, 1d",
		].join("\n");
		const g = await s.call("figjam_generate_diagram", { mermaid: src, gantt: { today: "2026-01-06" } });
		expect(g.isError).toBe(false);
		checkRuns(s.fake);
		expect(boardTexts(s.fake)).toEqual(expect.arrayContaining(["Release import (v2)", "import (data)", "IMPORT(check)", "import //next"]));
		expect(boardTexts(s.fake).some((t) => t.includes("Import (phase)"))).toBe(true);
		expect(metaOf(s.fake, g.data.diagramId).source.text).toBe(src);
	});

	it("ER: entity labels and attribute comments, as tables", async () => {
		const s = setup();
		const src = ['erDiagram', '  ORDER ||--o{ LINE : "IMPORT (rows)"', "  ORDER {", '    string source "import (csv)"', "  }"].join("\n");
		const g = await s.call("figjam_generate_diagram", { mermaid: src });
		expect(g.isError).toBe(false);
		checkRuns(s.fake);
		const texts = boardTexts(s.fake);
		expect(texts).toEqual(expect.arrayContaining(["import (csv)", "IMPORT (rows)"]));
	});

	it("a hand-drawn board read and redrawn in Cloud Mode", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const s = setup(fake, true);
		const g = await s.call("figjam_generate_diagram", { mermaid: FLOW, container: "none" });
		expect(g.isError).toBe(false);
		let mark = fake.runs.length;
		const page = await s.call("figjam_read_diagram", { page: true });
		expect(page.isError).toBe(false);
		checkRuns(fake, mark);
		mark = fake.runs.length;
		const redraw = await s.call("figjam_generate_diagram", { mermaid: page.data.mermaid });
		expect(redraw.isError).toBe(false);
		checkRuns(fake, mark);
	});

	// Figma applies the rule in Design files (live-results.md). A refused measure script would come back as a
	// bridge error ("a bug in figma-console-mcp") before the editor check could say NOT_FIGJAM.
	it.each([
		["a Mermaid label", { mermaid: 'flowchart LR\n  a["import //cdn.example.com"] --> b' }],
		["a Mermaid block-comment label", { mermaid: 'flowchart LR\n  a["import /* legacy */ module"]' }],
		["an edge label", { mermaid: 'flowchart LR\n  a -->|"import//x"| b' }],
		["a sequence message", { mermaid: "sequenceDiagram\n  A->>B: import // msg" }],
		["a JSON node label", { graph: { nodes: [{ id: "a", label: "import/*x" }], edges: [] } }],
	])("in a Design file, %s with import then a comment still gets NOT_FIGJAM", async (_what, args) => {
		const s = setup(new FakeFigJam({ editorType: "figma", fileName: "Design System", fileKey: "file-d" }));
		const r = await s.call("figjam_generate_diagram", args);
		expect(r.isError).toBe(true);
		expect(r.data.code).toBe("NOT_FIGJAM");
		checkRuns(s.fake);
	});
});
