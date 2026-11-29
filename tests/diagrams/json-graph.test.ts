import { readFileSync } from "fs";
import { join } from "path";
import { DiagramError } from "../../src/core/diagrams/errors";
import { graphFromJson } from "../../src/core/diagrams/json-graph";
import { CLOUD_LIMITS, LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import type { GraphModel } from "../../src/core/diagrams/model";
import { graphSchema, type GraphInput } from "../../src/core/diagrams/schemas";
import { shapeInfo } from "../../src/core/diagrams/shapes";
import { parseHex, toHex } from "../../src/core/diagrams/style";
import { containsAnyTypeSchema, zodToJsonSchema } from "../helpers/schema";

const FIX = join(__dirname, "..", "fixtures", "diagrams");
const fixture = (name: string): GraphInput => graphSchema.parse(JSON.parse(readFileSync(join(FIX, name), "utf8")));

function g(input: unknown, limits = LOCAL_LIMITS, opts = {}): GraphModel {
	const m = graphFromJson(graphSchema.parse(input), limits, opts);
	if (m.kind !== "graph") throw new Error("expected graph");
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

describe("graphFromJson", () => {
	it("applies defaults", () => {
		const m = graphFromJson(graphSchema.parse({ nodes: [{ id: "a" }, { id: "b" }], edges: [{ from: "a", to: "b" }] }));
		expect(m.kind).toBe("graph");
		expect(m.source.format).toBe("json");
		expect(m.source.hash).toMatch(/^[0-9a-f]{16}$/);
		const gr = (m as { graph: GraphModel }).graph;
		expect(gr.direction).toBe("TB");
		expect(gr.directionExplicit).toBe(false);
		expect(gr.nodes[0]).toMatchObject({ id: "a", label: { text: "a" }, shape: "rounded", role: "node" });
		expect(gr.edges[0]).toMatchObject({ key: "e:0", line: "solid", startCap: "NONE", endCap: "ARROW_LINES", minLength: 1 });
	});

	it("parses both fixtures", () => {
		const basic = graphFromJson(fixture("graph-basic.json"));
		const gb = (basic as { graph: GraphModel }).graph;
		expect(gb.direction).toBe("LR");
		expect(gb.nodes.find((n) => n.id === "note")?.role).toBe("sticky");
		expect(gb.nodes.find((n) => n.id === "done")?.label.link).toBe("https://example.com");
		expect(gb.edges[2]).toMatchObject({ line: "dotted", startCap: "ARROW_LINES", endCap: "ARROW_LINES" });
		expect(gb.edges[3]).toMatchObject({ lineType: "curved", minLength: 2 });
		const groups = (graphFromJson(fixture("graph-groups.json")) as { graph: GraphModel }).graph;
		expect(groups.groups.map((x) => [x.id, x.parent])).toEqual([
			["frontend", undefined],
			["backend", undefined],
			["jobs", "backend"],
		]);
		expect(groups.groups[1].direction).toBe("LR");
		expect(groups.edges[2]).toMatchObject({ startCap: "ERD_EXACTLY_ONE", endCap: "ERD_ZERO_OR_MORE" });
	});

	it("arrow end/start/both/none and cap overrides; filled arrowheads", () => {
		const gr = g(
			{
				nodes: [{ id: "a" }, { id: "b" }],
				edges: [
					{ from: "a", to: "b", arrow: "start" },
					{ from: "a", to: "b", arrow: "both" },
					{ from: "a", to: "b", arrow: "none" },
					{ from: "a", to: "b", arrow: "none", endCap: "DIAMOND_FILLED" },
				],
			},
			LOCAL_LIMITS,
			{ arrowhead: "filled" },
		);
		expect(gr.edges.map((e) => [e.startCap, e.endCap])).toEqual([
			["ARROW_EQUILATERAL", "NONE"],
			["ARROW_EQUILATERAL", "ARROW_EQUILATERAL"],
			["NONE", "NONE"],
			["NONE", "DIAMOND_FILLED"],
		]);
	});

	it("parallel edges are all kept", () => {
		const gr = g({ nodes: [{ id: "a" }, { id: "b" }], edges: [{ from: "a", to: "b" }, { from: "a", to: "b" }] });
		expect(gr.edges.map((e) => e.key)).toEqual(["e:0", "e:1"]);
	});

	describe("integrity", () => {
		it("duplicate node id", () => {
			const e = err(() => g({ nodes: [{ id: "a" }, { id: "a" }] }));
			expect(e.code).toBe("GRAPH_INVALID");
			expect(e.message).toContain('"a"');
		});

		it("node id equal to a group id", () => {
			const e = err(() => g({ nodes: [{ id: "x" }], groups: [{ id: "x" }] }));
			expect(e.code).toBe("GRAPH_INVALID");
			expect(e.message).toContain("both a node id and a group id");
		});

		it("unknown edge endpoint", () => {
			const e = err(() => g({ nodes: [{ id: "a" }], edges: [{ from: "a", to: "ghost" }] }));
			expect(e.code).toBe("GRAPH_INVALID");
			expect(e.message).toContain('"ghost"');
		});

		it("an edge to a group is allowed", () => {
			const gr = g({ nodes: [{ id: "a" }, { id: "b", group: "G" }], groups: [{ id: "G" }], edges: [{ from: "a", to: "G" }] });
			expect(gr.edges[0].to).toBe("G");
		});

		it("unknown group parent", () => {
			const e = err(() => g({ nodes: [{ id: "a" }], groups: [{ id: "G", parent: "nope" }] }));
			expect(e.code).toBe("GRAPH_INVALID");
			expect(e.message).toContain('"nope"');
		});

		it("cyclic group parents", () => {
			const e = err(() =>
				g({
					nodes: [{ id: "a" }],
					groups: [
						{ id: "A", parent: "B" },
						{ id: "B", parent: "C" },
						{ id: "C", parent: "A" },
					],
				}),
			);
			expect(e.code).toBe("GRAPH_INVALID");
			expect(e.message).toContain("cycle");
			expect(e.message).toContain("A → B → C → A");
		});

		it("group depth over 10", () => {
			const groups = Array.from({ length: 11 }, (_, i) => (i === 0 ? { id: "g0" } : { id: `g${i}`, parent: `g${i - 1}` }));
			const e = err(() => g({ nodes: [{ id: "a", group: "g10" }], groups }));
			expect(e.code).toBe("GRAPH_INVALID");
			expect(e.message).toContain("nested 11 deep");
			const ok = groups.slice(0, 10);
			expect(() => g({ nodes: [{ id: "a", group: "g9" }], groups: ok })).not.toThrow();
		});

		it("unknown node group", () => {
			const e = err(() => g({ nodes: [{ id: "a", group: "missing" }] }));
			expect(e.code).toBe("GRAPH_INVALID");
			expect(e.message).toContain('"missing"');
		});
	});

	describe("shapes", () => {
		it("resolves Mermaid aliases and FigJam shapeTypes", () => {
			const gr = g({
				nodes: [
					{ id: "a", shape: "diamond" },
					{ id: "b", shape: "cylinder" },
					{ id: "c", shape: "DIAMOND" },
					{ id: "d", shape: "SPEECH_BUBBLE" },
					{ id: "e", shape: "star" },
					{ id: "f", shape: "doc" },
				],
			});
			expect(gr.nodes.map((n) => shapeInfo(n.shape).figjam)).toEqual([
				"DIAMOND",
				"ENG_DATABASE",
				"DIAMOND",
				"SPEECH_BUBBLE",
				"STAR",
				"DOCUMENT_SINGLE",
			]);
		});

		it("an unknown shape lists the canonical names", () => {
			const e = err(() => g({ nodes: [{ id: "a", shape: "blob" }] }));
			expect(e.code).toBe("INVALID_INPUT");
			expect(e.message).toContain('"blob"');
			expect(e.message).toContain("rounded");
			expect(e.message).toContain("ENG_DATABASE");
		});
	});

	describe("colors", () => {
		const fillOf = (color: string) => toHex(g({ nodes: [{ id: "a", color }] }).nodes[0].style.fill ?? { r: 0, g: 0, b: 0, a: 1 });

		it("FigJam names win over CSS (lightBlue → #C2E5FF, not CSS lightblue)", () => {
			expect(fillOf("lightBlue")).toBe("#C2E5FF");
		});

		it("falls back to CSS names", () => {
			expect(fillOf("lightgoldenrodyellow")).toBe("#FAFAD2");
			expect(fillOf("mediumspringgreen")).toBe("#00FA9A");
		});

		it.each(["light-blue", "light_blue", "LightBlue", "LIGHTBLUE"])("normalizes %s", (name) => {
			expect(fillOf(name)).toBe("#C2E5FF");
		});

		it("accepts hex with alpha", () => {
			const fill = g({ nodes: [{ id: "a", color: "#ff000080" }] }).nodes[0].style.fill;
			expect(fill?.a).toBeCloseTo(128 / 255, 5);
			expect(g({ nodes: [{ id: "a", color: "#f008" }] }).nodes[0].style.fill?.a).toBeCloseTo(0x88 / 255, 5);
		});

		it("resolves per role: group colors use section tints, edge colors connector colors", () => {
			const gr = g({
				nodes: [{ id: "a", group: "G" }, { id: "b" }],
				groups: [{ id: "G", color: "blue" }],
				edges: [{ from: "a", to: "b", color: "blue" }],
			});
			expect(toHex(gr.groups[0].style.fill ?? parseHex("#000")!)).toBe("#F5FBFF");
			expect(toHex(gr.edges[0].style.stroke ?? parseHex("#000")!)).toBe("#3DADFF");
		});

		it("a bad name lists the FigJam names plus 'any CSS color name'", () => {
			const e = err(() => g({ nodes: [{ id: "a", color: "blurple" }] }));
			expect(e.code).toBe("INVALID_INPUT");
			expect(e.message).toContain('"blurple"');
			expect(e.message).toContain("lightBlue");
			expect(e.message).toContain("any CSS color name");
		});
	});

	describe("prototype-named ids", () => {
		const ids = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"];
		it("work as nodes and groups", () => {
			const gr = g({
				nodes: ids.map((id) => ({ id, group: `${id}_g` })),
				groups: ids.map((id) => ({ id: `${id}_g` })),
				edges: [
					{ from: "__proto__", to: "constructor" },
					{ from: "toString", to: "valueOf_g" },
				],
			});
			expect(gr.nodes.map((n) => n.id)).toEqual(ids);
			expect(gr.groups.map((x) => x.id)).toEqual(ids.map((id) => `${id}_g`));
			expect(gr.edges.map((e) => `${e.from}>${e.to}`)).toEqual(["__proto__>constructor", "toString>valueOf_g"]);
		});

		it("work as group ids directly", () => {
			const gr = g({ nodes: [{ id: "a", group: "constructor" }], groups: [{ id: "constructor" }, { id: "__proto__", parent: "constructor" }] });
			expect(gr.groups.map((x) => [x.id, x.parent])).toEqual([
				["constructor", undefined],
				["__proto__", "constructor"],
			]);
		});
	});

	it("':' in an id is rejected by the schema", () => {
		expect(graphSchema.safeParse({ nodes: [{ id: "a:b" }] }).success).toBe(false);
		expect(graphSchema.safeParse({ nodes: [{ id: "a" }], edges: [{ from: "a", to: "b:c" }] }).success).toBe(false);
	});

	it("the graph schema is Gemini-safe", () => {
		expect(containsAnyTypeSchema(zodToJsonSchema(graphSchema))).toEqual([]);
	});

	it("link schemes: http(s)/mailto accepted, others INVALID_INPUT", () => {
		expect(g({ nodes: [{ id: "a", link: "mailto:x@y.z" }] }).nodes[0].label.link).toBe("mailto:x@y.z");
		const e = err(() => g({ nodes: [{ id: "a", link: "javascript:alert(1)" }] }));
		expect(e.code).toBe("INVALID_INPUT");
		expect(e.message).toContain("https://");
	});

	it("sticky and text kinds", () => {
		const gr = g({
			nodes: [
				{ id: "s", kind: "sticky", label: "x".repeat(81), color: "violet" },
				{ id: "t", kind: "text", label: "caption" },
			],
		});
		expect(gr.nodes[0].role).toBe("sticky");
		expect(gr.nodes[0].label.text.length).toBeGreaterThan(80);
		expect(toHex(gr.nodes[0].style.fill!)).toBe(toHex({ r: 0.78, g: 0.65, b: 1, a: 1 }));
		expect(gr.nodes[1].role).toBe("text");
		expect(shapeInfo(gr.nodes[1].shape).render).toBe("text-like");
	});

	it("labels are literal unless markdown is on", () => {
		const lit = g({ nodes: [{ id: "a", label: "**x** get_user_by_id" }] });
		expect(lit.nodes[0].label).toEqual({ text: "**x** get_user_by_id" });
		const mdg = g({ markdown: true, nodes: [{ id: "a", label: "**x** get_user_by_id" }] });
		expect(mdg.nodes[0].label).toEqual({ text: "x get_user_by_id", runs: [{ start: 0, end: 1, bold: true }] });
	});

	it("Cloud caps are enforced by GraphBuilder even when zod passes", () => {
		const input = { nodes: Array.from({ length: 301 }, (_, i) => ({ id: `n${i}` })) };
		expect(graphSchema.safeParse(input).success).toBe(true);
		expect(() => g(input)).not.toThrow();
		const e = err(() => g(input, CLOUD_LIMITS));
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.message).toContain("300");
		expect(e.message).toContain("Cloud Mode");
		const edges = { nodes: [{ id: "a" }, { id: "b" }], edges: Array.from({ length: 601 }, () => ({ from: "a", to: "b" })) };
		expect(err(() => g(edges, CLOUD_LIMITS)).code).toBe("LIMIT_EXCEEDED");
	});

	it("TD normalizes to TB", () => {
		expect(g({ direction: "TD", nodes: [{ id: "a" }] }).direction).toBe("TB");
	});
});
