/**
 * architecture-beta parser (spec §9.9, §21.2 mermaid-architecture.test.ts).
 */

import { DiagramError } from "../../src/core/diagrams/errors";
import { CLOUD_LIMITS, LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import { parseMermaid } from "../../src/core/diagrams/mermaid/index";
import type { GraphDiagramModel } from "../../src/core/diagrams/model";
import { shapeInfo } from "../../src/core/diagrams/shapes";
import { fixture } from "./layout-helpers";

function arch(body: string, limits = LOCAL_LIMITS): GraphDiagramModel {
	const m = parseMermaid(`architecture-beta\n${body}`, limits);
	if (m.kind !== "architecture") throw new Error("not architecture");
	return m;
}

function fails(body: string, limits = LOCAL_LIMITS): DiagramError {
	try {
		arch(body, limits);
	} catch (e) {
		if (e instanceof DiagramError) return e;
		throw e;
	}
	throw new Error("expected an error");
}

describe("declarations", () => {
	it("groups, services and junctions with icons, titles and in", () => {
		const m = arch(
			[
				"group api(cloud)[API layer]",
				"group inner[Inner] in api",
				"service db(database)[Main DB] in inner",
				"service web(server)[Web] in api",
				"service bare",
				"junction j in api",
				'service quoted(internet)["Edge, CDN"]',
			].join("\n"),
		);
		const g = m.graph;
		expect(g.groups.map((x) => [x.id, x.label.text, x.parent ?? null, x.role, x.icon ?? null])).toEqual([
			["api", "API layer", null, "arch-group", "cloud"],
			["inner", "Inner", "api", "arch-group", null],
		]);
		expect(g.nodes.map((n) => [n.id, n.label.text, n.group ?? null, n.shape, n.role])).toEqual([
			["db", "Main DB", "inner", "cyl", "node"],
			["web", "Web", "api", "rect", "node"],
			["bare", "bare", null, "rounded", "node"],
			["j", "", "api", "f-circ", "junction"],
			["quoted", "Edge, CDN", null, "ELLIPSE", "node"],
		]);
	});

	it("maps built-in icons and ignores iconify icons", () => {
		const m = arch("service a(database)\nservice b(disk)\nservice c(server)\nservice d(internet)\nservice e(cloud)\nservice f(logos:aws-s3)");
		const figjam = m.graph.nodes.map((n) => shapeInfo(n.shape).figjam);
		expect(figjam).toEqual(["ENG_DATABASE", "ENG_DATABASE", "SQUARE", "ELLIPSE", "ROUNDED_RECTANGLE", "ROUNDED_RECTANGLE"]);
		const codes = m.warnings.map((w) => w.code);
		expect(codes).toContain("ICON_IGNORED");
		expect(m.warnings.find((w) => w.code === "SHAPE_APPROXIMATED")?.count).toBe(2);
	});

	it("accepts declarations in any order (parents resolved at the end)", () => {
		const m = arch("service a in g\ngroup g[G]");
		expect(m.graph.nodes[0].group).toBe("g");
	});
});

describe("edges", () => {
	const sides = ["T", "B", "L", "R"] as const;
	const full = { T: "TOP", B: "BOTTOM", L: "LEFT", R: "RIGHT" } as const;
	it.each(sides.flatMap((a) => sides.map((b) => [a, b] as const)))("a:%s -- %s:b keeps the declared sides", (a, b) => {
		const m = arch(`service a\nservice b\na:${a} -- ${b}:b`);
		expect(m.graph.edges[0]).toMatchObject({ from: "a", to: "b", sides: { from: full[a], to: full[b] }, lineType: "elbowed", line: "solid" });
	});

	it.each([
		["a:R -- L:b", "NONE", "NONE"],
		["a:R --> L:b", "NONE", "ARROW_LINES"],
		["a:R <-- L:b", "ARROW_LINES", "NONE"],
		["a:R <--> L:b", "ARROW_LINES", "ARROW_LINES"],
		["a:R-->L:b", "NONE", "ARROW_LINES"],
	])("%s → caps %s / %s", (edge, startCap, endCap) => {
		const m = arch(`service a\nservice b\n${edge}`);
		expect(m.graph.edges[0]).toMatchObject({ startCap, endCap });
	});

	it("takes an edge title", () => {
		const m = arch("service a\nservice b\na:R -[calls]- L:b");
		expect(m.graph.edges[0].label?.text).toBe("calls");
	});

	it("{group} lifts an end to the service's outermost group that doesn't hold the other end", () => {
		const m = arch(
			["group outer[O]", "group inner[I] in outer", "service a in inner", "service b in outer", "service c", "a{group}:R --> L:c", "a{group}:B -- T:b"].join("\n"),
		);
		expect(m.graph.edges[0]).toMatchObject({ from: "outer", to: "c", via: { from: "a" } });
		expect(m.graph.edges[1]).toMatchObject({ from: "inner", to: "b", via: { from: "a" } });
	});

	it("rejects a group id without {group}, unknown ends, bad sides and pointless {group}", () => {
		expect(fails("group g[G]\nservice a in g\nservice b\ng:R -- L:b").message).toMatch(/'g' is a group\. Connect a service inside it and add \{group\}/);
		expect(fails("service a\na:R -- L:nope").message).toMatch(/'nope' isn't a declared service/);
		const side = fails("service a\nservice b\na:X -- L:b");
		expect(side.expected?.[0]).toMatch(/a side \(T, B, L or R\)/);
		expect(fails("service a\nservice b\na{group}:R -- L:b").message).toMatch(/needs 'a' to be inside a group/);
		expect(fails("group g[G]\nservice a in g\nservice b in g\na{group}:R -- L:b").message).toMatch(/its group also holds 'b'/);
	});
});

describe("align", () => {
	it("row and column, with their members", () => {
		const m = arch("service a\nservice b\nservice c\nalign row a b c\nalign column a c");
		expect(m.graph.align).toEqual([
			{ axis: "row", ids: ["a", "b", "c"] },
			{ axis: "column", ids: ["a", "c"] },
		]);
	});

	it("validates members", () => {
		expect(fails("service a\nalign row a b").message).toMatch(/'b', which isn't declared yet/);
		expect(fails("service a\nalign row a").message).toMatch(/at least two services/);
		expect(fails("group g[G]\nservice a\nalign row a g").message).toMatch(/'g' is a group/);
		expect(fails("group g[G]\nservice a in g\nservice b\nalign row a b").message).toMatch(/must be in the same group/);
		expect(fails("service a\nservice b\nalign diagonal a b").code).toBe("MERMAID_PARSE_ERROR");
	});
});

describe("errors", () => {
	it("unknown parent, parent cycles, duplicate ids", () => {
		expect(fails("service a in nowhere").message).toMatch(/'a' is in 'nowhere', but no group has that id/);
		expect(fails("service s\nservice a in s").message).toMatch(/which is a service, not a group/);
		expect(fails("group a[A] in b\ngroup b[B] in a").message).toMatch(/inside each other/);
		expect(fails("service a\ngroup a[A]").message).toMatch(/'a' is already declared on line 2/);
	});

	it("an empty diagram is EMPTY_DIAGRAM", () => {
		expect(fails("group g[G]").code).toBe("EMPTY_DIAGRAM");
	});
});

describe("limits and titles", () => {
	it("counts each edge once against the edge cap: 1,000 Local, 600 Cloud, naming the offending line", () => {
		const services = Array.from({ length: 100 }, (_, i) => `service s${i}`);
		const edges = (n: number) => Array.from({ length: n }, (_, i) => `s${i % 100}:R -- L:s${(i + 1) % 100}`);
		expect(arch([...services, ...edges(1_000)].join("\n")).graph.edges).toHaveLength(1_000);
		const local = fails([...services, ...edges(1_001)].join("\n"));
		expect(local.code).toBe("LIMIT_EXCEEDED");
		expect(local.message).toBe("Line 1102 adds edge number 1,001; the limit is 1,000 edges.");
		expect(local.line).toBe(1102);
		expect(arch([...services, ...edges(600)].join("\n"), CLOUD_LIMITS).graph.edges).toHaveLength(600);
		const cloud = fails([...services, ...edges(601)].join("\n"), CLOUD_LIMITS);
		expect(cloud.message).toBe("Line 702 adds edge number 601; the limit is 600 edges in Cloud Mode.");
	});

	it("caps services and groups while parsing (Local and Cloud)", () => {
		const services = (n: number) => Array.from({ length: n }, (_, i) => `service s${i}`).join("\n");
		expect(fails(services(301)).code).toBe("LIMIT_EXCEEDED");
		expect(fails(services(301)).line).toBe(302);
		expect(fails(services(201), CLOUD_LIMITS).code).toBe("LIMIT_EXCEEDED");
		const groups = Array.from({ length: 61 }, (_, i) => `group g${i}[G]`).join("\n");
		expect(fails(`${groups}\nservice a`).code).toBe("LIMIT_EXCEEDED");
	});

	it("reads title lines and front matter", () => {
		expect(arch("title Platform\nservice a").title).toBe("Platform");
		const m = parseMermaid(fixture("architecture.mmd")) as GraphDiagramModel;
		expect(m.title).toBe("Web platform");
		expect(m.graph.nodes).toHaveLength(7);
		expect(m.graph.edges).toHaveLength(6);
	});
});
