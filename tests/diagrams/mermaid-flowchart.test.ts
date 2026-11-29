import { readFileSync } from "fs";
import { join } from "path";
import { DiagramError } from "../../src/core/diagrams/errors";
import { CLOUD_LIMITS, LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import type { DEdge, DiagramModel, GraphModel } from "../../src/core/diagrams/model";
import { GraphBuilder } from "../../src/core/diagrams/mermaid/graph-builder";
import { parseMermaid } from "../../src/core/diagrams/mermaid/index";
import { allMermaidShapeNames, MERMAID_SHAPE_NAMES, MERMAID_SHAPES, resolveMermaidShape, shapeInfo } from "../../src/core/diagrams/shapes";
import { preWrap } from "../../src/core/diagrams/text-estimate";

const FIX = join(__dirname, "..", "fixtures", "diagrams");
const fixture = (name: string): string => readFileSync(join(FIX, name), "utf8");

function model(text: string, limits = LOCAL_LIMITS, opts = {}): DiagramModel {
	return parseMermaid(text, limits, opts);
}

function graph(text: string, limits = LOCAL_LIMITS, opts = {}): GraphModel {
	const m = model(text, limits, opts);
	if (m.kind === "sequence" || m.kind === "gantt") throw new Error("not a graph");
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

const node = (g: GraphModel, id: string) => {
	const n = g.nodes.find((x) => x.id === id);
	if (!n) throw new Error(`no node ${id}`);
	return n;
};
const warning = (m: DiagramModel, code: string) => m.warnings.find((w) => w.code === code);
const pairs = (g: GraphModel) => g.edges.map((e) => `${e.from}>${e.to}`);

describe("flowchart header", () => {
	it.each([
		["flowchart TB", "TB"],
		["flowchart TD", "TB"],
		["graph BT", "BT"],
		["graph LR", "LR"],
		["flowchart RL", "RL"],
	])("%s → %s", (header, dir) => {
		const g = graph(`${header}\nA --> B`);
		expect(g.direction).toBe(dir);
		expect(g.directionExplicit).toBe(true);
	});

	it("defaults to TB when no direction is given", () => {
		const g = graph("flowchart\nA --> B");
		expect(g.direction).toBe("TB");
		expect(g.directionExplicit).toBe(false);
	});

	it("accepts statements after the header on the same line", () => {
		const g = graph("graph TD;A-->B;B-->C");
		expect(pairs(g)).toEqual(["A>B", "B>C"]);
	});

	it("rejects an unknown direction", () => {
		const e = err(() => graph("flowchart XY\nA-->B"));
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.line).toBe(1);
	});
});

describe("classic shapes", () => {
	it.each([
		["A(((t)))", "dbl-circ", "ELLIPSE"],
		["A([t])", "stadium", "ROUNDED_RECTANGLE"],
		["A((t))", "circle", "ELLIPSE"],
		["A(t)", "rounded", "ROUNDED_RECTANGLE"],
		["A[[t]]", "fr-rect", "PREDEFINED_PROCESS"],
		["A[(t)]", "cyl", "ENG_DATABASE"],
		["A[/t/]", "lean-r", "PARALLELOGRAM_RIGHT"],
		["A[/t\\]", "trap-b", "TRAPEZOID"],
		["A[\\t\\]", "lean-l", "PARALLELOGRAM_LEFT"],
		["A[\\t/]", "trap-t", "TRAPEZOID"],
		["A[t]", "rect", "SQUARE"],
		["A{{t}}", "hex", "HEXAGON"],
		["A{t}", "diam", "DIAMOND"],
		["A>t]", "odd", "CHEVRON"],
	])("%s → %s / %s", (src, shape, figjam) => {
		const g = graph(`flowchart TD\n${src}`);
		const n = node(g, "A");
		expect(n.shape).toBe(shape);
		expect(n.label.text).toBe("t");
		expect(shapeInfo(n.shape).figjam).toBe(figjam);
	});

	it("a bare id is a rectangle labelled with its id", () => {
		const n = node(graph("flowchart TD\nonly"), "only");
		expect(n.shape).toBe("rect");
		expect(n.label.text).toBe("only");
	});

	it("approximated shapes warn SHAPE_APPROXIMATED with the line", () => {
		const m = model("flowchart TD\nA([Start])");
		const w = warning(m, "SHAPE_APPROXIMATED");
		expect(w?.examples[0]).toContain("line 2");
	});

	it("parses the shape fixture", () => {
		const g = graph(fixture("flowchart-shapes.mmd"));
		expect(node(g, "multi").shape).toBe("notch-rect");
		expect(node(g, "multi").label.text).toBe("Spans lines");
		expect(node(g, "fc").shape).toBe("f-circ");
		expect(g.edges).toHaveLength(12);
	});
});

describe("@{ shape } node data", () => {
	const allNames = allMermaidShapeNames();

	it.each(allNames.map((n) => [n]))("shape name %s resolves", (name) => {
		const g = graph(`flowchart TD\nA@{ shape: ${name}, label: "L" }`);
		const n = node(g, "A");
		expect(n.shape).toBe(resolveMermaidShape(name));
		expect(n.label.text).toBe("L");
	});

	it("covers every canonical name and alias in the table", () => {
		for (const canonical of MERMAID_SHAPE_NAMES) {
			expect(resolveMermaidShape(canonical)).toBe(canonical);
			for (const alias of MERMAID_SHAPES[canonical].aliases) expect(resolveMermaidShape(alias)).toBe(canonical);
		}
	});

	it("an unknown shape is an error with the line and the canonical list", () => {
		const e = err(() => graph("flowchart TD\nA --> B\nC@{ shape: blob }"));
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.line).toBe(3);
		expect(e.message).toContain("blob");
		expect(e.message).toContain("rounded");
		expect(e.message).toContain("notch-rect");
	});

	it("text and brace shapes are text-like", () => {
		const g = graph("flowchart TD\nA@{ shape: text, label: \"t\" }\nB@{ shape: brace }\nC@{ shape: brace-r }\nD@{ shape: braces }");
		for (const id of ["A", "B", "C", "D"]) expect(shapeInfo(node(g, id).shape).render).toBe("text-like");
	});

	it("multi-line node data and a label key", () => {
		const g = graph('flowchart TD\nA@{\n  shape: hex\n  label: "Hex, with comma"\n} --> B');
		expect(node(g, "A").shape).toBe("hex");
		expect(node(g, "A").label.text).toBe("Hex, with comma");
		expect(pairs(g)).toEqual(["A>B"]);
	});

	it("icon and img data keep the label, draw a rounded rect and warn ICON_IGNORED", () => {
		const m = model('flowchart TD\nA@{ icon: "fa:user", form: "square", label: "User", pos: "t", h: 60 }\nB@{ img: "https://example.com/x.png", label: "Pic", w: 60, constraint: "on" }');
		const g = (m as { graph: GraphModel }).graph;
		expect(node(g, "A").shape).toBe("rounded");
		expect(node(g, "A").label.text).toBe("User");
		expect(node(g, "B").label.text).toBe("Pic");
		expect(warning(m, "ICON_IGNORED")?.count).toBe(2);
	});

	it("unknown keys warn NODE_DATA_KEY_IGNORED", () => {
		const m = model("flowchart TD\nA@{ shape: rect, wobble: 3 }");
		expect(warning(m, "NODE_DATA_KEY_IGNORED")).toBeDefined();
	});

	it("over-size node data is LIMIT_EXCEEDED", () => {
		const e = err(() => graph(`flowchart TD\nA@{ label: "${"x".repeat(4200)}" }`));
		expect(e.code).toBe("LIMIT_EXCEEDED");
	});
});

describe("links", () => {
	const A = "ARROW_LINES";
	it.each<[string, string, string, string, number, string | undefined]>([
		["-->", "solid", "NONE", A, 1, undefined],
		["---", "solid", "NONE", "NONE", 1, undefined],
		["-.->", "dotted", "NONE", A, 1, undefined],
		["-.-", "dotted", "NONE", "NONE", 1, undefined],
		["==>", "thick", "NONE", A, 1, undefined],
		["===", "thick", "NONE", "NONE", 1, undefined],
		["~~~", "invisible", "NONE", "NONE", 1, undefined],
		["--o", "solid", "NONE", "CIRCLE_FILLED", 1, undefined],
		["--x", "solid", "NONE", "NONE", 1, "end"],
		["<-->", "solid", A, A, 1, undefined],
		["o--o", "solid", "CIRCLE_FILLED", "CIRCLE_FILLED", 1, undefined],
		["x--x", "solid", "NONE", "NONE", 1, "both"],
		["<-.->", "dotted", A, A, 1, undefined],
		["<==>", "thick", A, A, 1, undefined],
		["==o", "thick", "NONE", "CIRCLE_FILLED", 1, undefined],
		["-.-x", "dotted", "NONE", "NONE", 1, "end"],
	])("A %s B", (tok, line, startCap, endCap, minLength, cross) => {
		const g = graph(`flowchart LR\nA ${tok} B`);
		expect(g.edges).toHaveLength(1);
		const e = g.edges[0];
		expect([e.from, e.to]).toEqual(["A", "B"]);
		expect(e.line).toBe(line);
		expect(e.startCap).toBe(startCap);
		expect(e.endCap).toBe(endCap);
		expect(e.minLength).toBe(minLength);
		expect(e.crossMarker).toBe(cross);
	});

	it("filled arrowheads use ARROW_EQUILATERAL (FigJam's TRIANGLE_FILLED points backward)", () => {
		const g = graph("flowchart LR\nA --> B", LOCAL_LIMITS, { arrowhead: "filled" });
		expect(g.edges[0].endCap).toBe("ARROW_EQUILATERAL");
	});

	it.each([1, 2, 3, 4, 5, 6])("length %i for each family", (n) => {
		const cases: Array<[string, string]> = [
			[`${"-".repeat(n + 1)}>`, "solid"],
			[`${"-".repeat(n + 2)}`, "solid"],
			[`${"=".repeat(n + 1)}>`, "thick"],
			[`${"=".repeat(n + 2)}`, "thick"],
			[`-${".".repeat(n)}->`, "dotted"],
			[`-${".".repeat(n)}-`, "dotted"],
			[`${"~".repeat(n + 2)}`, "invisible"],
		];
		for (const [tok, line] of cases) {
			const e = graph(`flowchart LR\nA ${tok} B`).edges[0];
			expect([tok, e.line, e.minLength]).toEqual([tok, line, n]);
		}
	});

	it("clamps very long links to minLength 8", () => {
		expect(graph(`flowchart LR\nA ${"-".repeat(30)}> B`).edges[0].minLength).toBe(8);
	});

	it.each<[string, string, string, string]>([
		["A -- text --> B", "text", "solid", "ARROW_LINES"],
		["A -- text --- B", "text", "solid", "NONE"],
		["A -. dotted text .-> B", "dotted text", "dotted", "ARROW_LINES"],
		["A -. t .- B", "t", "dotted", "NONE"],
		["A == thick ==> B", "thick", "thick", "ARROW_LINES"],
		["A == t === B", "t", "thick", "NONE"],
		["A -->|t| B", "t", "solid", "ARROW_LINES"],
		['A -->|"t | u"| B', "t | u", "solid", "ARROW_LINES"],
		["A---|plain|B", "plain", "solid", "NONE"],
		["A <-- both --> B", "both", "solid", "ARROW_LINES"],
	])("text form %s", (src, label, line, endCap) => {
		const g = graph(`flowchart LR\n${src}`);
		expect(g.edges).toHaveLength(1);
		const e = g.edges[0];
		expect([e.from, e.to]).toEqual(["A", "B"]);
		expect(e.label?.text).toBe(label);
		expect(e.line).toBe(line);
		expect(e.endCap).toBe(endCap);
	});

	it("text-form length comes from the closing token", () => {
		expect(graph("flowchart LR\nA -- t ---> B").edges[0].minLength).toBe(2);
	});

	it("chaining creates edges in order", () => {
		const g = graph("flowchart LR\nA --> B --> C -.-> D");
		expect(pairs(g)).toEqual(["A>B", "B>C", "C>D"]);
		expect(g.edges.map((e) => e.key)).toEqual(["e:0", "e:1", "e:2"]);
		expect(g.edges[2].line).toBe("dotted");
	});

	it("& groups create a cartesian product in Mermaid's order", () => {
		const g = graph("flowchart LR\nA & B --> C & D");
		expect(pairs(g)).toEqual(["A>C", "A>D", "B>C", "B>D"]);
	});

	it("& explosion fails on its line before allocating any edge", () => {
		// Short ids and no spaces keep the line under the 4,000-character cap.
		const ids = Array.from({ length: 400 }, (_, i) => `n${i.toString(36)}`).join("&");
		const src = `flowchart LR\n%% padding\n${ids} --> ${ids}`;
		const spy = jest.spyOn(GraphBuilder.prototype, "addEdge");
		const t0 = Date.now();
		const e = err(() => graph(src));
		expect(Date.now() - t0).toBeLessThan(1000);
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.line).toBe(3);
		expect(e.message).toContain("Line 3");
		expect(e.message).toContain("160,000 edges");
		expect(e.message).toContain("400 times one of 400");
		expect(spy).not.toHaveBeenCalled();
		spy.mockRestore();
	});

	it("two distinct 400-member groups hit the node cap on that line", () => {
		const left = Array.from({ length: 400 }, (_, i) => `l${i.toString(36)}`).join("&");
		const right = Array.from({ length: 400 }, (_, i) => `r${i.toString(36)}`).join("&");
		const e = err(() => graph(`flowchart LR\n${left} --> ${right}`));
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.line).toBe(2);
	});

	it("parses the edge fixture", () => {
		const m = model(fixture("flowchart-edges.mmd"));
		const g = (m as { graph: GraphModel }).graph;
		expect(g.edges.length).toBe(27);
		expect(warning(m, "LINK_CAP_LETTER")).toBeDefined();
		expect(g.edges.find((e) => e.edgeId === "e1")?.lineType).toBe("straight");
	});
});

describe("fixtures", () => {
	it("flowchart-long-labels.mmd has connector labels long enough to pre-wrap", () => {
		const g = graph(fixture("flowchart-long-labels.mmd"));
		expect(g.nodes.map((n) => n.id)).toEqual(["start", "check", "save", "fix"]);
		const labelled = g.edges.filter((e) => e.label);
		expect(labelled).toHaveLength(3);
		for (const e of labelled) {
			const text = e.label?.text ?? "";
			expect(text.length).toBeGreaterThan(50);
			const wrapped = preWrap(text, 220, 14);
			expect(wrapped).not.toBe(text);
			expect(wrapped.length).toBe(text.length);
		}
	});

	it("every flowchart fixture parses", () => {
		for (const name of [
			"flowchart-shapes.mmd",
			"flowchart-edges.mmd",
			"flowchart-subgraphs.mmd",
			"flowchart-styles.mmd",
			"flowchart-long-labels.mmd",
			"flowchart-proto-ids.mmd",
		]) {
			expect(() => graph(fixture(name))).not.toThrow();
		}
	});
});

describe("edge ids and edge data", () => {
	it("curve maps to a line type; animate warns", () => {
		const m = model("flowchart LR\nA e1@--> B\ne1@{ curve: linear }\nB e2@--> C\ne2@{ curve: stepAfter, animate: true }\nC e3@--> D\ne3@{ curve: basis }");
		const g = (m as { graph: GraphModel }).graph;
		const byId = (id: string) => g.edges.find((e) => e.edgeId === id) as DEdge;
		expect(byId("e1").lineType).toBe("straight");
		expect(byId("e2").lineType).toBe("elbowed");
		expect(byId("e3").lineType).toBe("curved");
		expect(warning(m, "ANIMATION_IGNORED")?.level).toBe("info");
		expect(g.nodes.map((n) => n.id)).toEqual(["A", "B", "C", "D"]);
	});

	it("a duplicate edge id is an error", () => {
		const e = err(() => graph("flowchart LR\nA e1@--> B\nB e1@--> C"));
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.line).toBe(3);
	});
});

describe("o/x cap letters", () => {
	it("A---oB is a circle edge to B and warns", () => {
		const m = model("flowchart LR\nA---oB");
		const g = (m as { graph: GraphModel }).graph;
		expect(pairs(g)).toEqual(["A>B"]);
		expect(g.edges[0].endCap).toBe("CIRCLE_FILLED");
		expect(warning(m, "LINK_CAP_LETTER")?.message).toContain("'oB'");
	});

	it("A --xray is a cross edge to ray", () => {
		const g = graph("flowchart LR\nA --xray");
		expect(pairs(g)).toEqual(["A>ray"]);
		expect(g.edges[0].crossMarker).toBe("end");
	});

	it("a space keeps the letter in the id", () => {
		const m = model("flowchart LR\nA --- oB");
		expect(pairs((m as { graph: GraphModel }).graph)).toEqual(["A>oB"]);
		expect(warning(m, "LINK_CAP_LETTER")).toBeUndefined();
	});

	it("A-->xray keeps xray as the node", () => {
		expect(pairs(graph("flowchart LR\nA-->xray"))).toEqual(["A>xray"]);
	});
});

describe("end as a node id", () => {
	it.each([["A --> end"], ["end --> A"], ["end[Done]"]])("%s gives the explanation", (stmt) => {
		const src = `flowchart TD\n${stmt}`;
		const e = err(() => graph(src));
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.message).toContain("'end' closes a subgraph");
		expect(e.message).toContain("Capitalize it (End)");
	});

	it("End and endpoint are ordinary ids", () => {
		expect(pairs(graph("flowchart TD\nA --> End\nendpoint --> A"))).toEqual(["A>End", "endpoint>A"]);
	});
});

describe("subgraphs", () => {
	it("every header form", () => {
		const g = graph(fixture("flowchart-subgraphs.mmd"));
		const grp = (id: string) => g.groups.find((x) => x.id === id);
		expect(grp("one")?.label.text).toBe("one");
		expect(grp("two")?.label.text).toBe("Second group");
		expect(grp("inner")?.label.text).toBe("Inner group");
		expect(grp("Multi word title")?.label.text).toBe("Multi word title");
		expect(grp("Quoted title")?.label.text).toBe("Quoted title");
	});

	it("nests three deep with parents and a subgraph direction", () => {
		const g = graph(fixture("flowchart-subgraphs.mmd"));
		const grp = (id: string) => g.groups.find((x) => x.id === id);
		expect(grp("inner")?.parent).toBe("two");
		expect(grp("deepest")?.parent).toBe("inner");
		expect(grp("two")?.direction).toBe("LR");
		expect(node(g, "d1").group).toBe("deepest");
		expect(node(g, "a2").group).toBe("one");
		expect(node(g, "c1").group).toBeUndefined();
	});

	it("edges to subgraphs are kept as group endpoints", () => {
		const g = graph(fixture("flowchart-subgraphs.mmd"));
		expect(pairs(g)).toContain("one>two");
		expect(pairs(g)).toContain("c1>inner");
		expect(g.nodes.find((n) => n.id === "one")).toBeUndefined();
	});

	it("an edge to a subgraph declared later converts the reference", () => {
		const g = graph("flowchart TD\nA --> S\nsubgraph S\n  B\nend");
		expect(g.nodes.map((n) => n.id)).toEqual(["A", "B"]);
		expect(pairs(g)).toEqual(["A>S"]);
		expect(g.groups[0].id).toBe("S");
	});

	it("unclosed subgraph reports the opening line", () => {
		const e = err(() => graph("flowchart TD\nA\nsubgraph API\n  B\n  C"));
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.line).toBe(3);
		expect(e.message).toBe("Line 5 (end of input): subgraph 'API' opened on line 3 was never closed with 'end'.");
	});

	it("a stray end is an error", () => {
		const e = err(() => graph("flowchart TD\nA --> B\nend"));
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.line).toBe(3);
		expect(e.message).toContain("without an open subgraph");
	});

	it("nesting over 10 deep is LIMIT_EXCEEDED", () => {
		const open = Array.from({ length: 11 }, (_, i) => `subgraph g${i}`).join("\n");
		const close = Array.from({ length: 11 }, () => "end").join("\n");
		const e = err(() => graph(`flowchart TD\n${open}\nA\n${close}`));
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.line).toBe(12);
	});

	it("membership: innermost mention wins", () => {
		const g = graph("flowchart TD\nsubgraph outer\n  x\n  subgraph inner\n    x\n  end\nend\nsubgraph outer2\nend");
		expect(node(g, "x").group).toBe("inner");
		const g2 = graph("flowchart TD\nsubgraph outer\n  subgraph inner\n    y\n  end\n  y\nend");
		expect(node(g2, "y").group).toBe("inner");
	});

	it("membership: top-level mentions never remove a node from its subgraph", () => {
		const g = graph("flowchart TD\nsubgraph S\n  a\nend\na --> b");
		expect(node(g, "a").group).toBe("S");
		expect(node(g, "b").group).toBeUndefined();
	});

	it("membership: unrelated subgraphs keep the first and warn", () => {
		const m = model("flowchart TD\nsubgraph S1\n  n\nend\nsubgraph S2\n  n\nend");
		expect(node((m as { graph: GraphModel }).graph, "n").group).toBe("S1");
		expect(warning(m, "NODE_IN_MULTIPLE_GROUPS")?.level).toBe("warn");
	});
});

describe("labels", () => {
	it("node redefinition: the last label and shape win", () => {
		const g = graph("flowchart TD\nA[First] --> B\nA(Second)");
		expect(node(g, "A").label.text).toBe("Second");
		expect(node(g, "A").shape).toBe("rounded");
	});

	it("a later bare mention keeps the label", () => {
		const g = graph("flowchart TD\nA[Label]\nA --> B");
		expect(node(g, "A").label.text).toBe("Label");
	});

	it("quoted labels may contain brackets", () => {
		const g = graph('flowchart TD\nA["a [b] (c) {d}"] --> B("x)y")');
		expect(node(g, "A").label.text).toBe("a [b] (c) {d}");
		expect(node(g, "B").label.text).toBe("x)y");
	});

	it("unquoted parentheses inside [] are accepted (lenient)", () => {
		expect(node(graph("flowchart TD\nA[foo (bar) baz]"), "A").label.text).toBe("foo (bar) baz");
	});

	it("markdown strings and <br>", () => {
		const g = graph('flowchart TD\nA["`**Bold** get_user_by_id`"] --> B["one<br>two"]');
		expect(node(g, "A").label).toEqual({ text: "Bold get_user_by_id", runs: [{ start: 0, end: 4, bold: true }] });
		expect(node(g, "B").label.text).toBe("one\ntwo");
	});

	it("an empty label falls back to the id", () => {
		expect(node(graph('flowchart TD\nA[""]'), "A").label.text).toBe("A");
	});

	it("an over-length label is LIMIT_EXCEEDED on its line", () => {
		const e = err(() => graph(`flowchart TD\nA --> B\nC[${"x".repeat(1001)}]`));
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.line).toBe(3);
	});
});

describe("styling", () => {
	it("classDef, class, :::, style, classDef default and precedence", () => {
		const m = model(fixture("flowchart-styles.mmd"));
		const g = (m as { graph: GraphModel }).graph;
		const plain = node(g, "plain");
		expect(plain.classes).toEqual([]);
		expect(plain.style.fill).toBeDefined(); // classDef default
		const a = node(g, "a");
		expect(a.classes).toEqual(["hot"]);
		expect(a.style.strokeWidth).toBe(4);
		expect(a.style.textColor).toEqual({ r: 1, g: 1, b: 1, a: 1 });
		const b = node(g, "b");
		expect(b.classes).toEqual(["cool"]);
		expect(b.style.bold).toBe(true);
		expect(b.style.italic).toBe(true);
		expect(b.style.fontSize).toBe(18);
		expect(b.style.dash).toEqual([5, 5]);
		expect(b.style.opacity).toBe(0.8);
		const c = node(g, "c");
		expect(c.classes).toEqual(["hot", "cool"]);
		// style statement beats both classes; later class (cool) beats hot for shared props
		expect(c.style.fill).toEqual({ r: 1, g: 0, b: 0, a: 1 });
		expect(c.style.strokeWidth).toBe(4);
		expect(c.style.bold).toBe(true);
		expect(g.groups[0].style.fill).toBeDefined();
		expect(warning(m, "STYLE_IGNORED")?.examples.join(" ")).toContain("rx");
	});

	it("linkStyle by index, default, interpolate, and invisible links counted", () => {
		const g = graph(fixture("flowchart-styles.mmd"));
		expect(g.edges[2].line).toBe("invisible");
		expect(g.edges[0].style.strokeWidth).toBe(3);
		expect(g.edges[3].style.strokeWidth).toBe(3);
		expect(g.edges[2].style.strokeWidth).toBeUndefined();
		expect(g.edges[1].lineType).toBe("straight");
		expect(g.edges[1].style.dash).toEqual([4]);
		// default applies to every edge
		for (const e of g.edges) expect(e.style.stroke).toBeDefined();
	});

	it("an out-of-range linkStyle index is an error on its line", () => {
		const e = err(() => graph("flowchart LR\nA --> B\nlinkStyle 3 stroke:#f00"));
		expect(e.line).toBe(3);
		expect(e.message).toContain("index 3");
	});

	it("class on an unknown id warns STYLE_IGNORED", () => {
		const m = model("flowchart LR\nA --> B\nclassDef x fill:#f00\nclass Z x");
		expect(warning(m, "STYLE_IGNORED")).toBeDefined();
	});
});

describe("interaction and accessibility", () => {
	it("click href sets a link; a bare URL works too", () => {
		const g = graph('flowchart LR\nA --> B\nclick A href "https://example.com" "tip" _blank\nclick B "mailto:a@b.co"');
		expect(node(g, "A").label.link).toBe("https://example.com");
		expect(node(g, "B").label.link).toBe("mailto:a@b.co");
	});

	it("callbacks warn INTERACTION_IGNORED", () => {
		const m = model("flowchart LR\nA --> B\nclick A callback\nclick B call doIt()");
		expect(warning(m, "INTERACTION_IGNORED")?.count).toBe(2);
	});

	it("javascript: links are dropped with LINK_REJECTED", () => {
		const m = model('flowchart LR\nA --> B\nclick A href "javascript:alert(1)"');
		expect(node((m as { graph: GraphModel }).graph, "A").label.link).toBeUndefined();
		expect(warning(m, "LINK_REJECTED")?.level).toBe("warn");
	});

	it("accTitle and accDescr, single-line and block", () => {
		const m1 = model("flowchart LR\naccTitle: Checkout\naccDescr: The checkout flow\nA --> B");
		expect(m1.accTitle).toBe("Checkout");
		expect(m1.accDescr).toBe("The checkout flow");
		const m2 = model("flowchart LR\naccDescr {\n  Line one\n  Line two\n}\nA --> B");
		expect(m2.accDescr).toBe("Line one\nLine two");
	});
});

describe("separators", () => {
	it("; separates statements and trailing semicolons are fine", () => {
		const g = graph("flowchart LR\nA --> B; B --> C;\nC --> D;;\n");
		expect(pairs(g)).toEqual(["A>B", "B>C", "C>D"]);
	});

	it("#59; inside a label is a literal semicolon", () => {
		expect(node(graph("flowchart LR\nA[a #59; b] --> B"), "A").label.text).toBe("a ; b");
	});
});

describe("prototype-named ids", () => {
	it("parse into distinct nodes and edges", () => {
		const g = graph(fixture("flowchart-proto-ids.mmd"));
		expect(g.nodes.map((n) => n.id)).toEqual(["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf", "x"]);
		expect(pairs(g)).toEqual(["__proto__>constructor", "constructor>toString", "hasOwnProperty>x", "valueOf>x"]);
		expect(node(g, "toString").group).toBe("prototype");
		expect(Object.getPrototypeOf(node(g, "__proto__"))).toBe(Object.prototype);
	});
});

describe("errors", () => {
	it("missing ] gives line, column, expected ']' and a snippet", () => {
		const e = err(() => graph("flowchart TD\nA --> B\nC[unclosed --> D\nE --> F"));
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.line).toBe(3);
		expect(e.column).toBe(17);
		expect(e.expected).toEqual(["']'"]);
		expect(e.found).toBe("end of line");
		expect(e.snippet).toBe("C[unclosed --> D\n                ^");
		expect(e.hint).toContain("dryRun");
	});

	it("dangling --> at end of line", () => {
		const e = err(() => graph("flowchart TD\nA -->\nB"));
		expect(e.line).toBe(2);
		expect(e.message).toBe("Mermaid parse error on line 2, column 6: expected a node id after '-->' but found end of line.");
	});

	it("dangling --> before ;", () => {
		const e = err(() => graph("flowchart TD\nA --> ;"));
		expect(e.message).toContain("expected a node id after '-->' but found ';'");
	});

	it("an unknown character", () => {
		const e = err(() => graph("flowchart TD\nA --> B $"));
		expect(e.line).toBe(2);
		expect(e.column).toBe(9);
		expect(e.found).toBe("'$'");
	});

	it("a text link without a closing token", () => {
		const e = err(() => graph("flowchart TD\nA -- never closed B"));
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.message).toContain("'-->'");
	});
});

describe("limits", () => {
	const nodes = (n: number) => `flowchart TD\n${Array.from({ length: n }, (_, i) => `n${i}`).join("\n")}`;

	it("501 nodes → LIMIT_EXCEEDED (Local) naming the line", () => {
		expect(() => graph(nodes(500))).not.toThrow();
		const e = err(() => graph(nodes(501)));
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.line).toBe(502);
		expect(e.details).toMatchObject({ limit: "nodes", value: 501, max: 500 });
	});

	it("301 nodes → LIMIT_EXCEEDED (Cloud)", () => {
		expect(() => graph(nodes(300), CLOUD_LIMITS)).not.toThrow();
		const e = err(() => graph(nodes(301), CLOUD_LIMITS));
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.message).toContain("Cloud Mode");
	});

	it("1,001 edges → LIMIT_EXCEEDED", () => {
		const lines = Array.from({ length: 1001 }, (_, i) => `a${i % 100} --> b${i % 100}`).join("\n");
		const e = err(() => graph(`flowchart TD\n${lines}`));
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.details).toMatchObject({ limit: "edges" });
	});

	it("long link lines stay linear", () => {
		const lines = Array.from({ length: 12 }, (_, i) => `a${i} ${"-".repeat(3900)}> b${i}`).join("\n");
		const t0 = Date.now();
		const g = graph(`flowchart TD\n${lines}`);
		expect(Date.now() - t0).toBeLessThan(2000);
		expect(g.edges).toHaveLength(12);
	});
});
