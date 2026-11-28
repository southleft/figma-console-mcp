import { DiagramError } from "../../src/core/diagrams/errors";
import { CLOUD_LIMITS, LOCAL_LIMITS, type DiagramLimits } from "../../src/core/diagrams/limits";
import { ER_LEFT_MARKERS, ER_RIGHT_MARKERS, ER_WORDS } from "../../src/core/diagrams/mermaid/er";
import { parseMermaid } from "../../src/core/diagrams/mermaid/index";
import type { DiagramModel, DNode, GraphModel } from "../../src/core/diagrams/model";
import { fixture } from "./layout-helpers";

function model(text: string, limits: DiagramLimits = LOCAL_LIMITS): DiagramModel {
	return parseMermaid(text, limits);
}
function graph(text: string, limits: DiagramLimits = LOCAL_LIMITS): GraphModel {
	const m = model(text, limits);
	if (m.kind !== "er") throw new Error(`kind ${m.kind}`);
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
const er = (body: string) => `erDiagram\n${body}`;

describe("erDiagram parser", () => {
	const lefts = [...ER_LEFT_MARKERS];
	const rights = [...ER_RIGHT_MARKERS];
	const allPairs = lefts.flatMap(([l, lc]) => rights.map(([r, rc]) => [l, r, lc, rc] as const));

	it("has 16 symbolic cardinality pairs", () => expect(allPairs).toHaveLength(16));

	it.each(allPairs)("symbolic %s--%s → start/end caps", (l, r, lc, rc) => {
		const g = graph(er(`  A ${l}--${r} B : rel`));
		expect(g.edges[0]).toMatchObject({ from: "A", to: "B", startCap: lc, endCap: rc, line: "solid" });
	});

	it("maps each marker to its FigJam ERD cap", () => {
		expect(Object.fromEntries(ER_LEFT_MARKERS)).toEqual({ "|o": "ERD_ZERO_OR_ONE", "||": "ERD_EXACTLY_ONE", "}o": "ERD_ZERO_OR_MORE", "}|": "ERD_ONE_OR_MORE" });
		expect(Object.fromEntries(ER_RIGHT_MARKERS)).toEqual({ "o|": "ERD_ZERO_OR_ONE", "||": "ERD_EXACTLY_ONE", "o{": "ERD_ZERO_OR_MORE", "|{": "ERD_ONE_OR_MORE" });
	});

	it("identifying (--) is solid, non-identifying (..) is dotted", () => {
		const g = graph(er("  A ||--o{ B : id\n  A ||..o{ C : nonid"));
		expect(g.edges.map((e) => e.line)).toEqual(["solid", "dotted"]);
	});

	it.each(ER_WORDS.map(([w, cap]) => [w, cap] as const))("word form '%s' with to / optionally to", (words, cap) => {
		const g = graph(er(`  A ${words} to ${words} B : solid\n  C ${words} optionally to ${words} D : dotted`));
		expect(g.edges[0]).toMatchObject({ from: "A", to: "B", startCap: cap, endCap: cap, line: "solid" });
		expect(g.edges[1]).toMatchObject({ from: "C", to: "D", startCap: cap, endCap: cap, line: "dotted" });
	});

	it("tolerates extra spaces inside word forms", () => {
		const g = graph(er("  A only   one  to  zero or   more B : x"));
		expect(g.edges[0]).toMatchObject({ startCap: "ERD_EXACTLY_ONE", endCap: "ERD_ZERO_OR_MORE" });
	});

	it("quoted, unquoted and empty labels", () => {
		const g = graph(er('  A ||--|| B : "has many: really"\n  A ||--|| C : plain words here\n  A ||--|| D : ""'));
		expect(g.edges.map((e) => e.label?.text)).toEqual(["has many: really", "plain words here", undefined]);
	});

	it("a missing label is an error that shows the expected form", () => {
		const e = err(() => graph(er("  CUSTOMER ||--o{ ORDER")));
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.line).toBe(2);
		expect(e.message).toContain("': label'");
		expect(e.message).toContain("CUSTOMER ||--o{ ORDER : places");
	});

	it("aliases and quoted names", () => {
		const g = graph(er('  p[Person] ||--o{ a["Customer Account"] : owns\n  "Line Item" }|--|| p : refers\n  p[Human]'));
		expect(node(g, "p").label.text).toBe("Human");
		expect(node(g, "a").label.text).toBe("Customer Account");
		expect(node(g, "Line Item").label.text).toBe("Line Item");
		expect(g.edges.map((e) => `${e.from}>${e.to}`)).toEqual(["p>a", "Line Item>p"]);
	});

	it("attribute types with (), [], ?; keys; comments; *name marks PK; snake_case stays literal", () => {
		const g = graph(
			er('  T {\n    varchar(255) email UK\n    decimal(10,2) total\n    string[] tags\n    int? score\n    int *id\n    int customer_id PK, FK "the owner"\n    datetime created_at FK,UK\n    string __bold__ "*not italic*"\n  }'),
		);
		expect(node(g, "T").entity?.attributes).toEqual([
			{ type: "varchar(255)", name: "email", keys: ["UK"] },
			{ type: "decimal(10,2)", name: "total", keys: [] },
			{ type: "string[]", name: "tags", keys: [] },
			{ type: "int", name: "score", keys: [], nullable: true },
			{ type: "int", name: "id", keys: ["PK"] },
			{ type: "int", name: "customer_id", keys: ["PK", "FK"], comment: "the owner" },
			{ type: "datetime", name: "created_at", keys: ["FK", "UK"] },
			{ type: "string", name: "__bold__", keys: [], comment: "*not italic*" },
		]);
		expect(node(g, "T")).toMatchObject({ role: "entity", shape: "rect" });
	});

	it("reports bad attribute lines with line and column", () => {
		const e = err(() => graph(er("  T {\n    int id PK junk\n  }")));
		expect(e.line).toBe(3);
		expect(e.column).toBe(15);
		const unclosed = err(() => graph(er("  T {\n    int id\n")));
		expect(unclosed.message).toMatch(/attribute block of 'T' opened on line 2 was never closed/);
	});

	it("standalone entity; block before and after relationships; same-line blocks", () => {
		const g = graph(er("  LONELY\n  A {\n    int id\n  }\n  A ||--o{ B : has\n  B {\n    int a_id FK\n  }\n  C { }\n  D { string name }"));
		expect(g.nodes.map((n) => n.id)).toEqual(["LONELY", "A", "B", "C", "D"]);
		expect(node(g, "LONELY").entity?.attributes).toEqual([]);
		expect(node(g, "B").entity?.attributes).toEqual([{ type: "int", name: "a_id", keys: ["FK"] }]);
		expect(node(g, "C").entity?.attributes).toEqual([]);
		expect(node(g, "D").entity?.attributes).toEqual([{ type: "string", name: "name", keys: [] }]);
	});

	it("direction defaults to TB and can be set", () => {
		expect(graph(er("  A")).direction).toBe("TB");
		expect(graph(er("  direction LR\n  A")).direction).toBe("LR");
		expect(graph(er("  direction LR\n  A")).directionExplicit).toBe(true);
	});

	it("styling in declarations and relationships", () => {
		const g = graph(er("  classDef hot fill:#f00\n  A:::hot ||--o{ B:::hot : x\n  C:::hot {\n    int id\n  }\n  class D hot\n  D\n  style A stroke:#00f"));
		for (const id of ["A", "B", "C", "D"]) expect(node(g, id).classes).toEqual(["hot"]);
		expect(node(g, "A").style).toMatchObject({ fill: { r: 1, g: 0, b: 0, a: 1 }, stroke: { r: 0, g: 0, b: 1, a: 1 } });
	});

	it("subgraphs group entities (role er-group)", () => {
		const g = graph(er('  subgraph Sales [Sales domain]\n    CUSTOMER\n    ORDER\n  end\n  subgraph "Ops"\n    SHIP\n  end\n  CUSTOMER ||--o{ SHIP : ships'));
		expect(g.groups.map((x) => [x.id, x.role, x.label.text])).toEqual([
			["Sales", "er-group", "Sales domain"],
			["Ops", "er-group", "Ops"],
		]);
		expect(node(g, "CUSTOMER").group).toBe("Sales");
		expect(node(g, "SHIP").group).toBe("Ops");
		expect(err(() => graph(er("  subgraph S\n    A\n")))).toMatchObject({ code: "MERMAID_PARSE_ERROR", line: 2 });
	});

	it("a bad cardinality token lists the valid ones", () => {
		const e = err(() => graph(er("  A |x--o{ B : bad")));
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.message).toContain("'|x--o{' isn't a relationship");
		for (const m of ["|o", "||", "}o", "}|", "o|", "o{", "|{"]) expect(e.message).toContain(m);
		const words = err(() => graph(er("  A sometimes to many B : bad")));
		expect(words.message).toContain("zero or more");
	});

	it("parses accTitle and accDescr", () => {
		const m = model(er("  accTitle: Schema\n  accDescr: The core tables\n  A"));
		expect(m.accTitle).toBe("Schema");
		expect(m.accDescr).toBe("The core tables");
	});

	it("reports EMPTY_DIAGRAM for no entities", () => {
		expect(err(() => graph(er("  direction LR"))).code).toBe("EMPTY_DIAGRAM");
	});

	describe("caps", () => {
		it("entities (Local 150, Cloud 100)", () => {
			const ents = (n: number) => er(Array.from({ length: n }, (_, i) => `  E${i}`).join("\n"));
			expect(() => graph(ents(150))).not.toThrow();
			const local = err(() => graph(ents(151)));
			expect(local.details).toMatchObject({ limit: "entities", max: 150 });
			expect(local.line).toBe(152);
			const cloud = err(() => graph(ents(101), CLOUD_LIMITS));
			expect(cloud.details).toMatchObject({ limit: "entities", max: 100, mode: "cloud" });
		});

		it("attributes per entity (100)", () => {
			const attrs = (n: number) => er(`  T {\n${Array.from({ length: n }, (_, i) => `    int a${i}`).join("\n")}\n  }`);
			expect(() => graph(attrs(100))).not.toThrow();
			const e = err(() => graph(attrs(101)));
			expect(e.details).toMatchObject({ limit: "attributes", max: 100 });
			expect(e.line).toBe(103);
		});

		it("table cells (Local 6,000, Cloud 4,000), counted as drawn while parsing", () => {
			const tables = (n: number, attr: (i: number) => string) =>
				er(Array.from({ length: n }, (_, k) => `  T${k} {\n${Array.from({ length: 99 }, (_, i) => `    ${attr(i)}`).join("\n")}\n  }`).join("\n"));
			// Keys and comments make four columns: (99 attributes + header) × 4 = 400 cells per table.
			const wide = (i: number) => `int a${i} PK "c"`;
			expect(() => graph(tables(15, wide))).not.toThrow();
			const local = err(() => graph(tables(16, wide)));
			expect(local.details).toMatchObject({ limit: "cells", max: 6000 });
			expect(local.line).toBeGreaterThan(15 * 101);
			expect(err(() => graph(tables(15, wide), CLOUD_LIMITS)).details).toMatchObject({ limit: "cells", max: 4000, mode: "cloud" });
			// A new key column widens every row of that table, and those cells count too.
			const plain = tables(20, (i) => `int a${i}`);
			expect(() => graph(plain, CLOUD_LIMITS)).not.toThrow();
			const widened = `${plain}\n  T0 {\n    int extra PK\n  }`;
			const e = err(() => graph(widened, CLOUD_LIMITS));
			expect(e.details).toMatchObject({ limit: "cells", max: 4000 });
			expect(e.message).toContain("entity 'T0'");
		});

		it("relationships (Local 400, Cloud 300)", () => {
			const rels = (n: number) => er(Array.from({ length: n }, (_, i) => `  A ||--o{ B${i % 50} : r${i}`).join("\n"));
			expect(() => graph(rels(300), CLOUD_LIMITS)).not.toThrow();
			expect(err(() => graph(rels(301), CLOUD_LIMITS)).details).toMatchObject({ limit: "relationships", max: 300 });
			expect(err(() => graph(rels(401))).details).toMatchObject({ limit: "relationships", max: 400 });
		});
	});

	it("parses the full fixture", () => {
		const m = model(fixture("er-full.mmd"));
		if (m.kind !== "er") throw new Error("kind");
		expect(m.graph.direction).toBe("LR");
		expect(m.graph.nodes).toHaveLength(7);
		expect(m.graph.edges).toHaveLength(6);
		expect(node(m.graph, "INVOICE").group).toBe("Billing");
		expect(node(m.graph, "ORDER").classes).toEqual(["hot"]);
	});
});
