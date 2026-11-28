/**
 * Foundation modules without a dedicated spec test file: ids, errors and
 * warnings, limits, shapes table consistency, and the shared schemas.
 */

import { DiagramError, makeSnippet, MAX_WARNING_CODES, parseError, WARNING_LEVELS, WarningSink } from "../../src/core/diagrams/errors";
import {
	DIAGRAM_ID_RE,
	edgeKey,
	extraKey,
	groupKey,
	hash32,
	newDiagramId,
	nodeKey,
	nullProtoRecord,
	parseKey,
	sourceHash,
	utf8Bytes,
} from "../../src/core/diagrams/ids";
import { checkModelLimits, CLOUD_LIMITS, formatCount, LimitCounter, limitsFor, LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import type { DiagramModel } from "../../src/core/diagrams/model";
import { CAPS } from "../../src/core/diagrams/model";
import {
	classicDelimiters,
	CLASSIC_SHAPES,
	FIGJAM_SHAPE_TYPES,
	FIGJAM_TO_NODE_SHAPE,
	resolveJsonShape,
	shapeInfo,
} from "../../src/core/diagrams/shapes";
import {
	CONTAINER,
	DIRECTION,
	erOptionsSchema,
	ganttOptionsSchema,
	graphSchema,
	sequenceOptionsSchema,
	styleSchema,
} from "../../src/core/diagrams/schemas";
import { containsAnyTypeSchema, zodToJsonSchema } from "../helpers/schema";

const diagramSchemasForTest = {
	graphSchema,
	styleSchema,
	sequenceOptionsSchema,
	ganttOptionsSchema,
	erOptionsSchema,
	DIRECTION,
	CONTAINER,
};

describe("ids", () => {
	it("newDiagramId is dgm_ plus 10 [a-z0-9] characters and varies", () => {
		const ids = new Set(Array.from({ length: 200 }, () => newDiagramId()));
		for (const id of ids) expect(id).toMatch(DIAGRAM_ID_RE);
		expect(ids.size).toBe(200);
	});

	it("sourceHash is FNV-1a 64 over UTF-8", () => {
		expect(sourceHash("")).toBe("cbf29ce484222325");
		expect(sourceHash("a")).toBe("af63dc4c8601ec8c");
		expect(sourceHash("foobar")).toBe("85944171f73967e8");
		expect(sourceHash("中")).not.toBe(sourceHash("中 "));
	});

	it("hash32 is FNV-1a 32 over UTF-16 units", () => {
		expect(hash32("")).toBe("811c9dc5");
		expect(hash32("a")).toBe("e40c292c");
		expect(hash32("foobar")).toBe("bf9cf968");
	});

	it("element keys round-trip", () => {
		expect(parseKey(nodeKey("__proto__"))).toEqual({ type: "node", id: "__proto__" });
		expect(parseKey(nodeKey("a:b"))).toEqual({ type: "node", id: "a:b" });
		expect(parseKey(edgeKey(12))).toEqual({ type: "edge", index: 12 });
		expect(parseKey(groupKey("g"))).toEqual({ type: "group", id: "g" });
		expect(parseKey(extraKey("msglabel", 3))).toEqual({ type: "extra", kind: "msglabel", n: "3" });
		expect(parseKey("root")).toEqual({ type: "root" });
		expect(parseKey("e:x")).toBeNull();
		expect(parseKey("zz")).toBeNull();
	});

	it("nullProtoRecord keeps __proto__ and constructor as own keys", () => {
		const r = nullProtoRecord<string>([
			["__proto__", "1:1"],
			["constructor", "1:2"],
			["toString", "1:3"],
		]);
		expect(Object.getPrototypeOf(r)).toBeNull();
		expect(JSON.parse(JSON.stringify(r))).toEqual({ ["__proto__"]: "1:1", constructor: "1:2", toString: "1:3" });
		expect(JSON.stringify(r)).toContain('"__proto__":"1:1"');
	});

	it("utf8Bytes counts bytes, not characters", () => {
		expect(utf8Bytes("abc")).toBe(3);
		expect(utf8Bytes("中")).toBe(3);
		expect(utf8Bytes("😀")).toBe(4);
	});
});

describe("errors and warnings", () => {
	it("snippet: source line plus a caret, centered and capped at 160 characters", () => {
		expect(makeSnippet("A --> ;", 7)).toBe("A --> ;\n      ^");
		const long = "x".repeat(300) + "Y" + "x".repeat(300);
		const s = makeSnippet(long, 301);
		const [line, caret] = s.split("\n");
		expect(line).toHaveLength(160);
		expect(line[caret.indexOf("^")]).toBe("Y");
		expect(caret.length).toBeLessThanOrEqual(160);
		expect(makeSnippet("\tA", 2)).toBe(" A\n ^");
	});

	it("parseError formats the standard message", () => {
		const e = parseError({ line: 4, column: 9, sourceLine: "  A -->  ;", expected: ["a node id after '-->'"], found: "';'" });
		expect(e.message).toBe("Mermaid parse error on line 4, column 9: expected a node id after '-->' but found ';'.");
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.hint).toBe("Fix that line and call again. dryRun: true checks syntax without drawing.");
		expect(e.toPayload()).toMatchObject({ error: e.message, code: "MERMAID_PARSE_ERROR", line: 4, column: 9, found: "';'" });
	});

	it("expected lists read naturally", () => {
		const e = parseError({ line: 1, column: 1, sourceLine: "x", expected: ["a", "b", "c"], found: "'x'" });
		expect(e.message).toContain("expected a, b or c but found 'x'");
	});

	it("DiagramError payload omits absent fields", () => {
		const e = new DiagramError({ code: "EMPTY_DIAGRAM", message: "empty" });
		expect(e.toPayload()).toEqual({ error: "empty", code: "EMPTY_DIAGRAM" });
		expect(e).toBeInstanceOf(Error);
	});

	it("aggregates warnings by code with counts and at most 10 examples", () => {
		const w = new WarningSink();
		for (let i = 0; i < 30; i++) w.add("SHAPE_APPROXIMATED", { example: `n${i}`, line: i + 1 });
		const [only] = w.toArray();
		expect(only.count).toBe(30);
		expect(only.examples).toHaveLength(10);
		expect(only.examples[0]).toBe("n0 (line 1)");
		expect(only.level).toBe("info");
	});

	it("caps the result at 25 codes, warn level first", () => {
		const w = new WarningSink();
		const codes = Object.keys(WARNING_LEVELS) as Array<keyof typeof WARNING_LEVELS>;
		for (const c of codes) w.add(c);
		const out = w.toArray();
		expect(out).toHaveLength(MAX_WARNING_CODES);
		const firstInfo = out.findIndex((x) => x.level === "info");
		expect(out.slice(0, firstInfo).every((x) => x.level === "warn")).toBe(true);
	});

	it("merges warnings and sums details", () => {
		const a = new WarningSink();
		a.add("ENDPOINT_FALLBACK", { details: { auto: 2 } });
		const b = new WarningSink();
		b.add("ENDPOINT_FALLBACK", { details: { auto: 1, floating: 1 }, example: "e:3" });
		a.merge(b.toArray());
		expect(a.get("ENDPOINT_FALLBACK")).toMatchObject({ count: 2, details: { auto: 3, floating: 1 }, examples: ["e:3"] });
	});
});

describe("limits", () => {
	it("has Local and Cloud variants", () => {
		expect(limitsFor(false)).toBe(LOCAL_LIMITS);
		expect(limitsFor(true)).toBe(CLOUD_LIMITS);
		expect(CLOUD_LIMITS).toMatchObject({ MAX_NODES: 300, MAX_EDGES: 600, MAX_GROUPS: 60, MAX_LAYERED_SIZE: 5000, MODE: "cloud" });
		expect(LOCAL_LIMITS).toMatchObject({ MAX_NODES: 500, MAX_EDGES: 1000, MAX_GROUPS: 100, MAX_LAYERED_SIZE: 10000, MODE: "local" });
		expect(Object.isFrozen(LOCAL_LIMITS)).toBe(true);
	});

	it("LimitCounter reserves before counting and reports the line", () => {
		const c = new LimitCounter(CLOUD_LIMITS);
		c.reserve("participants", 50, 3);
		let caught: unknown;
		try {
			c.reserve("participants", 1, 9);
		} catch (e) {
			caught = e;
		}
		expect((caught as DiagramError).code).toBe("LIMIT_EXCEEDED");
		expect((caught as DiagramError).line).toBe(9);
		expect(c.count("participants")).toBe(50);
		expect(c.max("entities")).toBe(100);
	});

	it("formatCount adds separators", () => {
		expect(formatCount(160000)).toBe("160,000");
		expect(formatCount(999)).toBe("999");
		expect(formatCount(-1234567)).toBe("-1,234,567");
	});

	it("checkModelLimits catches over-cap models built outside the parsers", () => {
		const nodes = Array.from({ length: 301 }, (_, i) => ({
			id: `n${i}`,
			label: { text: "x" },
			shape: "rect" as const,
			role: "node" as const,
			style: {},
			classes: [],
			line: 0,
		}));
		const model: DiagramModel = {
			kind: "graph",
			graph: { kind: "graph", direction: "TB", directionExplicit: false, nodes, edges: [], groups: [] },
			warnings: [],
			source: { format: "json", hash: "h" },
		};
		expect(() => checkModelLimits(model, LOCAL_LIMITS)).not.toThrow();
		expect(() => checkModelLimits(model, CLOUD_LIMITS)).toThrow(DiagramError);
		expect(() => checkModelLimits({ ...model, title: "t".repeat(201) }, LOCAL_LIMITS)).toThrow(DiagramError);
	});
});

describe("shapes table", () => {
	it("classic openers are ordered longest first where they share a prefix", () => {
		const opens = CLASSIC_SHAPES.map((c) => c.open);
		for (let i = 0; i < opens.length; i++) {
			for (let j = i + 1; j < opens.length; j++) {
				expect(opens[j].startsWith(opens[i]) && opens[j].length > opens[i].length).toBe(false);
			}
		}
	});

	it("every FigJam type maps back to a NodeShape with the same FigJam type", () => {
		for (const t of FIGJAM_SHAPE_TYPES) {
			const back = FIGJAM_TO_NODE_SHAPE[t];
			expect(shapeInfo(back).figjam).toBe(t);
		}
	});

	it("classic delimiters exist for the classic shapes", () => {
		expect(classicDelimiters("rect")).toEqual({ open: "[", close: "]" });
		expect(classicDelimiters("trap-t")).toEqual({ open: "[\\", close: "/]" });
		expect(classicDelimiters("doc")).toBeUndefined();
	});

	it("resolveJsonShape: FigJam types, Mermaid names, FigJam names in any case", () => {
		expect(resolveJsonShape("DIAMOND")).toBe("DIAMOND");
		expect(resolveJsonShape("diamond")).toBe("diam");
		expect(resolveJsonShape("speech-bubble")).toBe("SPEECH_BUBBLE");
		expect(resolveJsonShape("nope")).toBeUndefined();
	});
});

describe("shared schemas", () => {
	it("are Gemini-safe (no empty schemas)", () => {
		for (const [name, schema] of Object.entries(diagramSchemasForTest)) {
			expect([name, containsAnyTypeSchema(zodToJsonSchema(schema))]).toEqual([name, []]);
		}
	});

	it("CAPS matches the FigJam connector caps", () => {
		expect(CAPS).toContain("ERD_ONE_OR_MORE");
		expect(CAPS).toHaveLength(12);
	});
});
