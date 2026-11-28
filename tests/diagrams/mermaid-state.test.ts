import { DiagramError } from "../../src/core/diagrams/errors";
import { statePseudoSize } from "../../src/core/diagrams/layout/state-layout";
import { CLOUD_LIMITS, LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import { parseMermaid } from "../../src/core/diagrams/mermaid/index";
import type { DiagramModel, DNode, GraphModel } from "../../src/core/diagrams/model";
import { fixture } from "./layout-helpers";

function model(text: string, limits = LOCAL_LIMITS): DiagramModel {
	return parseMermaid(text, limits);
}
function graph(text: string, limits = LOCAL_LIMITS): GraphModel {
	const m = model(text, limits);
	if (m.kind !== "state") throw new Error(`kind ${m.kind}`);
	return m.graph;
}
function err(fn: () => unknown): DiagramError {
	try {
		fn();
	} catch (e) {
		if (e instanceof DiagramError) return e;
		throw e;
	}
	throw new Error("expected a DiagramError");
}
const node = (g: GraphModel, id: string): DNode => {
	const n = g.nodes.find((x) => x.id === id);
	if (!n) throw new Error(`no node ${id}`);
	return n;
};
const pairs = (g: GraphModel) => g.edges.map((e) => `${e.from}>${e.to}`);
const sd = (body: string) => `stateDiagram-v2\n${body}`;

describe("stateDiagram parser", () => {
	it("maps [*] to one start and one end per scope", () => {
		const g = graph(sd("  [*] --> A\n  [*] --> B\n  A --> [*]\n  B --> [*]\n  state C {\n    [*] --> c1\n    c1 --> [*]\n  }"));
		const starts = g.nodes.filter((n) => n.role === "start");
		const ends = g.nodes.filter((n) => n.role === "end");
		expect(starts.map((n) => n.id)).toEqual(["__start_root", "__start_C"]);
		expect(ends.map((n) => n.id)).toEqual(["__end_root", "__end_C"]);
		expect(node(g, "__start_C").group).toBe("C");
		expect(node(g, "__start_root").group).toBeUndefined();
		expect(pairs(g)).toEqual(["__start_root>A", "__start_root>B", "A>__end_root", "B>__end_root", "__start_C>c1", "c1>__end_C"]);
		expect(node(g, "__start_root")).toMatchObject({ shape: "sm-circ", label: { text: "" } });
		expect(node(g, "__end_root")).toMatchObject({ shape: "fr-circ" });
	});

	it("keeps labels containing colons (everything after the first ':')", () => {
		const g = graph(sd("  A --> B : retry: 3 times: max"));
		expect(g.edges[0].label?.text).toBe("retry: 3 times: max");
		expect(g.edges[0]).toMatchObject({ line: "solid", startCap: "NONE", endCap: "ARROW_LINES" });
	});

	it("state \"x\" as Y and description lines (bold name run)", () => {
		const g = graph(sd('  state "Waiting for payment" as W\n  W : first line\n  state W : second line\n  X : only desc'));
		expect(node(g, "W").label).toEqual({
			text: "Waiting for payment\nfirst line\nsecond line",
			runs: [{ start: 0, end: 19, bold: true }],
		});
		expect(node(g, "X").label).toEqual({ text: "X\nonly desc", runs: [{ start: 0, end: 1, bold: true }] });
		expect(node(g, "W")).toMatchObject({ shape: "rounded", role: "node" });
	});

	it("nests composites two deep with scoped pseudo-states and direction", () => {
		const g = graph(sd('  direction LR\n  state Outer {\n    direction TB\n    [*] --> o1\n    state "Inner name" as Inner {\n      direction RL\n      [*] --> i1\n      i1 --> [*]\n    }\n    o1 --> Inner\n  }\n  [*] --> Outer'));
		expect(g.direction).toBe("LR");
		expect(g.groups.map((x) => [x.id, x.role, x.parent, x.direction, x.label.text])).toEqual([
			["Outer", "composite", undefined, "TB", "Outer"],
			["Inner", "composite", "Outer", "RL", "Inner name"],
		]);
		expect(node(g, "__start_Outer").group).toBe("Outer");
		expect(node(g, "__start_Inner").group).toBe("Inner");
		expect(node(g, "__end_Inner").group).toBe("Inner");
		expect(node(g, "i1").group).toBe("Inner");
		expect(pairs(g)).toContain("o1>Inner");
		expect(pairs(g)).toContain("__start_root>Outer");
	});

	it("turns a state mentioned before its block into the composite", () => {
		const g = graph(sd("  A --> X\n  state X {\n    x1\n  }"));
		expect(g.nodes.some((n) => n.id === "X")).toBe(false);
		expect(g.groups.map((x) => x.id)).toEqual(["X"]);
		expect(pairs(g)).toEqual(["A>X"]);
	});

	it("choice, fork and join roles with fixed sizes", () => {
		const g = graph(sd("  state c <<choice>>\n  state f <<fork>>\n  state j <<join>>\n  [*] --> f\n  f --> a\n  f --> b\n  a --> j\n  b --> j\n  j --> c\n  c --> d : yes"));
		expect(node(g, "c")).toMatchObject({ role: "choice", shape: "diam", label: { text: "" } });
		expect(node(g, "f")).toMatchObject({ role: "fork", shape: "fork" });
		expect(node(g, "j")).toMatchObject({ role: "join", shape: "fork" });
		expect(statePseudoSize(node(g, "c"), "TB")).toEqual({ w: 32, h: 32 });
		expect(statePseudoSize(node(g, "f"), "TB")).toEqual({ w: 80, h: 8 });
		expect(statePseudoSize(node(g, "j"), "LR")).toEqual({ w: 8, h: 80 });
		expect(statePseudoSize(node(g, "__start_root"), "TB")).toEqual({ w: 24, h: 24 });
		expect(statePseudoSize({ role: "end" }, "TB")).toEqual({ w: 30, h: 30 });
		expect(statePseudoSize(node(g, "a"), "TB")).toBeNull();
	});

	it("single-line and multi-line notes, with left/right placement", () => {
		const g = graph(sd("  A --> B\n  note left of A : short one\n  note right of B\n    line one\n    line <b>two</b>\n  end note"));
		const notes = g.nodes.filter((n) => n.role === "note");
		expect(notes.map((n) => [n.id, n.noteFor, n.label.text])).toEqual([
			["__note_1", { target: "A", side: "left" }, "short one"],
			["__note_2", { target: "B", side: "right" }, "line one\nline two"],
		]);
		expect(notes[1].label.runs).toEqual([{ start: 14, end: 17, bold: true }]);
		const links = g.edges.filter((e) => e.isNoteLink);
		expect(links.map((e) => [e.from, e.to, e.line, e.startCap, e.endCap])).toEqual([
			["__note_1", "A", "dotted", "NONE", "NONE"],
			["__note_2", "B", "dotted", "NONE", "NONE"],
		]);
	});

	it("puts a note in its target's container", () => {
		const g = graph(sd("  state C {\n    c1\n  }\n  note right of c1 : inside"));
		expect(node(g, "__note_1").group).toBe("C");
	});

	it("-- concurrency creates regions with their own pseudo-state scopes", () => {
		const g = graph(sd("  state Active {\n    [*] --> a1\n    a1 --> a2\n    --\n    [*] --> b1\n    --\n    [*] --> c1\n    c1 --> [*]\n  }"));
		const regions = g.groups.filter((x) => x.role === "region");
		expect(regions.map((r) => [r.id, r.parent, r.label.text])).toEqual([
			["Active__region1", "Active", "Active · region 1"],
			["Active__region2", "Active", "Active · region 2"],
			["Active__region3", "Active", "Active · region 3"],
		]);
		expect(node(g, "a1").group).toBe("Active__region1");
		expect(node(g, "__start_Active").group).toBe("Active__region1");
		expect(node(g, "b1").group).toBe("Active__region2");
		expect(node(g, "__start_Active__region2").group).toBe("Active__region2");
		expect(node(g, "__start_Active__region3").group).toBe("Active__region3");
		expect(node(g, "__end_Active__region3").group).toBe("Active__region3");
		expect(g.nodes.filter((n) => n.group === "Active")).toEqual([]);
	});

	it("rejects -- outside a composite", () => {
		const e = err(() => graph(sd("  A --> B\n  --")));
		expect(e.message).toContain("'--' only works inside a composite state");
		expect(e.line).toBe(3);
	});

	it("applies styling statements (classDef, class, :::, style, classDef default)", () => {
		const g = graph(sd("  classDef bad fill:#f00,color:#fff\n  classDef default stroke:#00f\n  [*] --> A\n  A --> B:::bad\n  class C bad\n  style A fill:#0f0\n  C --> [*]"));
		expect(node(g, "B").classes).toEqual(["bad"]);
		expect(node(g, "B").style.fill).toEqual({ r: 1, g: 0, b: 0, a: 1 });
		expect(node(g, "C").style.fill).toEqual({ r: 1, g: 0, b: 0, a: 1 });
		expect(node(g, "A").style).toMatchObject({ fill: { r: 0, g: 1, b: 0, a: 1 }, stroke: { r: 0, g: 0, b: 1, a: 1 } });
		// Pseudo-states don't take classDef default.
		expect(node(g, "__start_root").style).toEqual({});
	});

	it("warns STYLE_IGNORED for styling unknown ids", () => {
		const m = model(sd("  A\n  style Nope fill:#f00"));
		expect(m.warnings.find((w) => w.code === "STYLE_IGNORED")?.examples).toEqual(["style on unknown id 'Nope' (line 3)"]);
	});

	it("parses the v1 header identically", () => {
		const body = '  [*] --> A\n  state "Long" as A\n  A --> B : go\n  B --> [*]';
		const v1 = graph(`stateDiagram\n${body}`);
		const v2 = graph(`stateDiagram-v2\n${body}`);
		expect(v1).toEqual(v2);
	});

	it("reports an unclosed { at its opening line, and a stray }", () => {
		const unclosed = err(() => graph(sd("  A --> B\n  state C {\n    c1\n")));
		expect(unclosed.code).toBe("MERMAID_PARSE_ERROR");
		expect(unclosed.line).toBe(3);
		expect(unclosed.message).toMatch(/composite state 'C' opened on line 3 was never closed with '\}'/);
		const stray = err(() => graph(sd("  A\n  }")));
		expect(stray.line).toBe(3);
		expect(stray.message).toContain("'}' without an open composite state");
	});

	it("explains that cross-composite internal transitions aren't allowed", () => {
		const e = err(() => graph(sd("  state First {\n    a\n  }\n  state Second {\n    b\n  }\n  a --> b")));
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.line).toBe(8);
		expect(e.message).toContain("Mermaid doesn't allow transitions between internal states of different composite states");
		expect(e.message).toContain("'a' is inside 'First'");
		// Into a composite itself, or out to the top level, is fine.
		expect(() => graph(sd("  state First {\n    a\n  }\n  state Second {\n    b\n  }\n  a --> Second\n  b --> top"))).not.toThrow();
		// Concurrent regions are separate too.
		expect(() => graph(sd("  state P {\n    x\n    --\n    y\n  }\n  x --> y"))).toThrow(/different composite states/);
	});

	it("ignores hide empty description and scale with info warnings", () => {
		const m = model(sd("  hide empty description\n  scale 350 width\n  A --> B"));
		const w = m.warnings.find((x) => x.code === "UNSUPPORTED_STATEMENT");
		expect(w).toMatchObject({ level: "info", count: 2 });
	});

	it("warns UNSUPPORTED_STATEMENT for floating notes and skips them", () => {
		const m = model(sd('  A\n  note "floating" as N1'));
		expect(m.warnings.find((x) => x.code === "UNSUPPORTED_STATEMENT")?.examples).toEqual(["floating note (line 3)"]);
		if (m.kind !== "state") throw new Error("kind");
		expect(m.graph.nodes.map((n) => n.id)).toEqual(["A"]);
	});

	it("note errors: end note without a note, missing target, unclosed multi-line note", () => {
		expect(err(() => graph(sd("  A\n  end note"))).message).toContain("'end note' without an open note");
		const missing = err(() => graph(sd("  A\n  note left of : hi")));
		expect(missing.expected).toEqual(["the id of the state the note belongs to"]);
		expect(missing.line).toBe(3);
		const unclosed = err(() => graph(sd("  A\n  note right of A\n  text")));
		expect(unclosed.message).toMatch(/note opened on line 3 was never closed with 'end note'/);
	});

	it("states named constructor and __start_root are ordinary and never collide with pseudo-states", () => {
		const g = graph(sd("  [*] --> constructor\n  constructor --> __start_root\n  __start_root --> toString\n  toString --> [*]\n  __proto__ --> hasOwnProperty"));
		const ids = g.nodes.map((n) => n.id);
		expect(ids).toContain("constructor");
		expect(ids).toContain("__proto__");
		expect(node(g, "__start_root").role).toBe("node");
		const start = g.nodes.find((n) => n.role === "start") as DNode;
		expect(start.id).not.toBe("__start_root");
		expect(start.id.startsWith("__start_root")).toBe(true);
		expect(new Set(ids).size).toBe(ids.length);
		expect(pairs(g)[0]).toBe(`${start.id}>constructor`);
	});

	it("parses accTitle and accDescr", () => {
		const m = model(sd("  accTitle: Orders\n  accDescr {\n    How orders move\n    through states\n  }\n  A --> B"));
		expect(m.accTitle).toBe("Orders");
		expect(m.accDescr).toBe("How orders move\nthrough states");
	});

	it("reports EMPTY_DIAGRAM for no states", () => {
		expect(err(() => graph("stateDiagram-v2\n  hide empty description")).code).toBe("EMPTY_DIAGRAM");
	});

	it("enforces graph caps while parsing (Cloud lower)", () => {
		const lines = Array.from({ length: 301 }, (_, i) => `  s${i}`).join("\n");
		expect(() => graph(sd(lines))).not.toThrow();
		const e = err(() => graph(sd(lines), CLOUD_LIMITS));
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.line).toBe(302);
	});

	it("parses the full fixture", () => {
		const m = model(fixture("state-full.mmd"));
		expect(m.kind).toBe("state");
		expect(m.title).toBe("Order lifecycle");
		if (m.kind !== "state") return;
		expect(m.graph.groups.map((x) => x.role)).toEqual(["composite", "composite", "region", "region"]);
		expect(m.graph.nodes.filter((n) => n.role === "note")).toHaveLength(2);
	});

	it("gives line/column errors for unknown syntax", () => {
		const e = err(() => graph(sd("  A --> B\n  A -> C")));
		expect(e.line).toBe(3);
		expect(e.column).toBe(5);
		expect(e.expected).toEqual(["'-->'", "':'", "end of line"]);
	});
});
