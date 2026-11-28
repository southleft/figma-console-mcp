/**
 * to-mermaid.ts (spec §21.2 to-mermaid.test.ts): hand-drawn board records and
 * generated-diagram records back to Mermaid and a JSON graph, the §16.3
 * validity guarantees, and a seeded property test over random boards.
 */

import type { ReadRecord } from "../../src/core/diagrams/board-data";
import { WarningSink } from "../../src/core/diagrams/errors";
import { graphFromJson } from "../../src/core/diagrams/json-graph";
import { LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import { parseMermaid } from "../../src/core/diagrams/mermaid/index";
import type { ErAttribute, GraphModel } from "../../src/core/diagrams/model";
import { graphSchema } from "../../src/core/diagrams/schemas";
import {
	boardGraph,
	escapeLabel,
	generatedGraph,
	graphIsValid,
	IdAllocator,
	isSafeId,
	linkToken,
	serialize,
	slugId,
	STICKY_CLASS_FILL,
	type RevGraph,
	type RevNode,
} from "../../src/core/diagrams/to-mermaid";

// ---------------------------------------------------------------------------
// Record builders (the READ script's record shape, §14.5)
// ---------------------------------------------------------------------------

let nextId = 1;
const nid = () => `5:${nextId++}`;

function shape(text: string, x: number, y: number, opts: Partial<ReadRecord> = {}): ReadRecord {
	return { id: nid(), type: "SHAPE_WITH_TEXT", parentId: "0:1", x, y, w: 120, h: 60, abs: [x, y, 120, 60], text, shapeType: "ROUNDED_RECTANGLE", fills: ["#FFFFFF"], strokes: ["#1E1E1E"], ...opts };
}

function sticky(text: string, x: number, y: number, opts: Partial<ReadRecord> = {}): ReadRecord {
	return { id: nid(), type: "STICKY", parentId: "0:1", x, y, w: 240, h: 240, abs: [x, y, 240, 240], text, fills: ["#FFD966"], ...opts };
}

function section(name: string, x: number, y: number, w: number, h: number, opts: Partial<ReadRecord> = {}): ReadRecord {
	return { id: nid(), type: "SECTION", parentId: "0:1", x, y, w, h, abs: [x, y, w, h], name, fills: ["#FFFFFF"], ...opts };
}

function table(cells: string[][], x: number, y: number, opts: Partial<ReadRecord> = {}): ReadRecord {
	return { id: nid(), type: "TABLE", parentId: "0:1", x, y, w: 300, h: 40 * cells.length, abs: [x, y, 300, 40 * cells.length], table: { rows: cells.length, cols: cells[0].length, cells }, ...opts };
}

function connector(from: ReadRecord | null, to: ReadRecord | null, opts: { startCap?: string; endCap?: string; dash?: number[]; weight?: number; text?: string; lineType?: string } = {}): ReadRecord {
	return {
		id: nid(),
		type: "CONNECTOR",
		parentId: "0:1",
		text: opts.text ?? "",
		strokes: ["#1E1E1E"],
		dash: opts.dash ?? [],
		strokeWeight: opts.weight ?? 2,
		connector: {
			start: from ? { nodeId: from.id, magnet: "AUTO" } : { nodeId: null, position: { x: 0, y: 0 } },
			end: to ? { nodeId: to.id, magnet: "AUTO" } : { nodeId: null, position: { x: 10, y: 10 } },
			lineType: opts.lineType ?? "ELBOWED",
			startCap: opts.startCap ?? "NONE",
			endCap: opts.endCap ?? "ARROW_LINES",
		},
	};
}

function inside(child: ReadRecord, parent: ReadRecord): ReadRecord {
	child.parentId = parent.id;
	return child;
}

function readBoard(records: ReadRecord[], as?: "auto" | "flowchart" | "er", scopeRootId?: string) {
	const warnings = new WarningSink();
	const { rev, skipped, ids } = boardGraph(records, { as, scopeRootId }, warnings);
	return { out: serialize(rev, ids), skipped, warnings, rev };
}

function graphOf(mermaid: string): GraphModel {
	const m = parseMermaid(mermaid, LOCAL_LIMITS);
	if (m.kind === "sequence" || m.kind === "gantt") throw new Error("not a graph");
	return m.graph;
}

// ---------------------------------------------------------------------------
// Hand-drawn boards (§16.2)
// ---------------------------------------------------------------------------

describe("hand-drawn boards", () => {
	it("records → the expected Mermaid (snapshot)", () => {
		nextId = 1;
		const sec = section("Checkout flow", 0, 0, 1000, 400, { fills: ["#EBFFEE"] });
		const cart = inside(shape("Cart", 40, 80), sec);
		const pay = inside(shape("Pay?", 400, 80, { shapeType: "DIAMOND" }), sec);
		const note = inside(sticky("Ask legal", 700, 60), sec);
		const done = shape("Done", 1400, 80, { shapeType: "ELLIPSE", fills: ["#C2E5FF"] });
		const text = { id: nid(), type: "TEXT", parentId: "0:1", x: 1400, y: 300, w: 80, h: 20, abs: [1400, 300, 80, 20], text: "caption", textColor: "#1E1E1E" } as ReadRecord;
		const c1 = connector(cart, pay);
		const c2 = connector(pay, note, { dash: [8, 6], endCap: "NONE", text: "maybe" });
		const c3 = connector(pay, done, { startCap: "ARROW_LINES" });
		const c4 = connector(done, text, { endCap: "CIRCLE_FILLED", weight: 6 });
		const { out } = readBoard([sec, cart, pay, note, done, text, c1, c2, c3, c4]);
		expect(out.kind).toBe("flowchart");
		expect(out.mermaid).toBe(
			[
				"flowchart LR",
				'  done(("Done"))',
				'  caption@{ shape: text, label: "caption" }',
				'  subgraph checkoutFlow["Checkout flow"]',
				'    askLegal@{ shape: rounded, label: "Ask legal" }',
				'    cart("Cart")',
				'    pay{"Pay?"}',
				"  end",
				"  done ==o caption",
				"  cart --> pay",
				'  pay -.-|"maybe"| askLegal',
				"  pay <--> done",
				"  style done fill:#C2E5FF",
				"  style checkoutFlow fill:#EBFFEE",
				`  classDef sticky fill:${STICKY_CLASS_FILL}`,
				"  class askLegal sticky",
			].join("\n"),
		);
		const g = graphOf(out.mermaid);
		expect(g.nodes.find((n) => n.id === "askLegal")?.group).toBe("checkoutFlow");
		expect(out.graph?.nodes.find((n) => n.id === "askLegal")?.kind).toBe("sticky");
		expect(out.graph?.nodes.find((n) => n.id === "caption")?.kind).toBe("text");
		expect(graphIsValid(out.graph as NonNullable<typeof out.graph>)).toBe(true);
	});

	it("generates ids: camelCase slugs, digit prefix, reserved words, collisions, empty labels by position", () => {
		expect(slugId("Hello world")).toBe("helloWorld");
		expect(slugId("Crème brûlée")).toBe("cremeBrulee");
		expect(slugId("3 retries")).toBe("n3Retries");
		expect(slugId("a very long label that keeps going and going")).toHaveLength(24);
		const ids = new IdAllocator(new WarningSink());
		expect(ids.generated("end", 0)).toBe("end_n");
		expect(ids.generated("Pay", 0)).toBe("pay");
		expect(ids.generated("pay", 0)).toBe("pay_2");
		expect(ids.generated("", 1)).toBe("n1");
		nextId = 100;
		const lower = shape("", 0, 200);
		const upper = shape("", 0, 0);
		const right = shape("", 300, 0);
		const { out } = readBoard([lower, upper, right]);
		const g = graphOf(out.mermaid);
		// n1, n2, … by position: y, then x.
		expect(g.nodes.map((n) => n.id)).toEqual(["n1", "n2", "n3"]);
		expect(out.graph?.nodes.map((n) => n.id)).toEqual(["n1", "n2", "n3"]);
	});

	it("remaps ids Mermaid or GRAPH_ID can't take, and reports them in idMap", () => {
		const sink = new WarningSink();
		const ids = new IdAllocator(sink);
		for (const bad of ["end", "a--b", "x.", "a:b", "a..b", "has space", "ünï"]) {
			expect(isSafeId(bad)).toBe(false);
			const out = ids.source(bad);
			expect(isSafeId(out)).toBe(true);
			expect(ids.idMap.get(bad)).toBe(out);
		}
		expect(ids.idMap.get("end")).toBe("end_1");
		expect(ids.source("ok_id")).toBe("ok_id");
		expect(ids.source("__proto__")).toBe("__proto__");
		expect(sink.get("ID_REMAPPED")?.count).toBe(7);
	});

	it("escapes labels so they parse back to the same text, and truncates over-cap labels", () => {
		const hostile = 'He said "hi" #35; <b>bold</b> C:\\new 100%% [x] {y} a;b `code` fa:fa-user tab|pipe';
		const escaped = escapeLabel(`${hostile}\nsecond line`);
		expect(escaped).not.toContain('"');
		const g = graphOf(`flowchart TB\n  a["${escaped}"]`);
		expect(g.nodes[0].label.text).toBe(`${hostile}\nsecond line`);
		expect(g.nodes[0].label.runs).toBeUndefined();
		const long = shape("x".repeat(1200), 0, 0);
		const { out, warnings } = readBoard([long]);
		expect(warnings.has("LABEL_TRUNCATED")).toBe(true);
		const label = graphOf(out.mermaid).nodes[0].label.text;
		expect(Array.from(label)).toHaveLength(1000);
		expect(label.endsWith("…")).toBe(true);
		expect(out.graph?.nodes[0].label).toBe(label);
	});

	it("turns caps, dashes and weights into spaced link tokens", () => {
		expect(linkToken("solid", "NONE", "ARROW_LINES")).toBe("-->");
		expect(linkToken("solid", "NONE", "NONE")).toBe("---");
		expect(linkToken("solid", "ARROW_LINES", "TRIANGLE_FILLED")).toBe("<-->");
		expect(linkToken("solid", "ARROW_LINES", "NONE")).toBe("<---");
		expect(linkToken("solid", "CIRCLE_FILLED", "CIRCLE_FILLED")).toBe("o--o");
		expect(linkToken("dotted", "NONE", "ARROW_LINES")).toBe("-.->");
		expect(linkToken("dotted", "NONE", "NONE")).toBe("-.-");
		expect(linkToken("thick", "NONE", "ARROW_LINES")).toBe("==>");
		expect(linkToken("thick", "NONE", "NONE")).toBe("===");
		expect(linkToken("solid", "NONE", "ARROW_LINES", 3)).toBe("---->");
		nextId = 200;
		// An `o`/`x`-starting id after a link is never read as a cap, because tokens are spaced.
		const a = shape("x", 0, 0);
		const b = shape("ok", 300, 0);
		const c = shape("open", 600, 0);
		const edges = [connector(a, b, { weight: 2 }), connector(b, c, { weight: 6 }), connector(a, c, { dash: [4, 4], weight: 2 }), connector(c, a, { startCap: "ARROW_LINES", endCap: "ARROW_LINES", weight: 2 })];
		const { out } = readBoard([a, b, c, ...edges]);
		const g = graphOf(out.mermaid);
		expect(g.edges.map((e) => `${e.from}>${e.to}:${e.line}:${e.startCap}:${e.endCap}`)).toEqual([
			"x>ok:solid:NONE:ARROW_LINES",
			"x>open:dotted:NONE:ARROW_LINES",
			"ok>open:thick:NONE:ARROW_LINES",
			"open>x:solid:ARROW_LINES:ARROW_LINES",
		]);
		expect(out.mermaid).toContain("  x --> ok");
	});

	it("infers the direction from the mean edge vector", () => {
		const dir = (dx: number, dy: number) => {
			const a = shape("a", 1000, 1000);
			const b = shape("b", 1000 + dx, 1000 + dy);
			return readBoard([a, b, connector(a, b)]).out.direction;
		};
		expect(dir(400, 50)).toBe("LR");
		expect(dir(-400, 50)).toBe("RL");
		expect(dir(20, 300)).toBe("TB");
		expect(dir(20, -300)).toBe("BT");
		expect(readBoard([shape("alone", 0, 0)]).out.direction).toBe("TB");
	});

	it("detects ER boards (tables joined by crow's-foot caps) and serializes entities", () => {
		nextId = 300;
		const customer = table(
			[
				["Customer", "", ""],
				["string", "name", ""],
				["int?", "id", "PK"],
			],
			0,
			0,
		);
		const order = table(
			[
				["Order", ""],
				["decimal(10,2)", "total"],
			],
			500,
			0,
		);
		const rel = connector(customer, order, { startCap: "ERD_EXACTLY_ONE", endCap: "ERD_ZERO_OR_MORE", text: "places" });
		const weak = connector(order, customer, { startCap: "ERD_ONE_OR_MORE", endCap: "ERD_ZERO_OR_ONE", dash: [8, 6] });
		const { out } = readBoard([customer, order, rel, weak]);
		expect(out.kind).toBe("er");
		expect(out.mermaid).toContain('customer ||--o{ order : "places"');
		expect(out.mermaid).toContain('order }|..o| customer : ""');
		const m = parseMermaid(out.mermaid, LOCAL_LIMITS);
		expect(m.kind).toBe("er");
		const g = (m as { graph: GraphModel }).graph;
		const cust = g.nodes.find((n) => n.id === "customer");
		expect(cust?.label.text).toBe("Customer");
		expect(cust?.entity?.attributes).toEqual([
			{ type: "string", name: "name", keys: [] },
			{ type: "int", name: "id", keys: ["PK"], nullable: true },
		]);
		expect(g.nodes.find((n) => n.id === "order")?.entity?.attributes).toEqual([{ type: "decimal(10,2)", name: "total", keys: [] }]);
		expect(g.edges.map((e) => [e.startCap, e.endCap, e.line])).toEqual([
			["ERD_EXACTLY_ONE", "ERD_ZERO_OR_MORE", "solid"],
			["ERD_ONE_OR_MORE", "ERD_ZERO_OR_ONE", "dotted"],
		]);
		// as: "flowchart" overrides the detection; a board without ERD caps is a flowchart.
		expect(readBoard([customer, order, rel], "flowchart").out.kind).toBe("flowchart");
		expect(readBoard([customer, order, connector(customer, order)]).out.kind).toBe("flowchart");
		// as: "er" forces it.
		expect(readBoard([customer, order, connector(customer, order)], "er").out.kind).toBe("er");
	});

	it("skips connectors with a floating end or an end outside the read scope", () => {
		const a = shape("a", 0, 0);
		const b = shape("b", 300, 0);
		const floating = connector(a, null);
		const outside = connector(a, b);
		const { out, skipped } = readBoard([a, floating, outside]);
		expect(skipped).toEqual([
			{ id: floating.id, type: "CONNECTOR", reason: "end isn't attached to a node" },
			{ id: outside.id, type: "CONNECTOR", reason: "end is attached to a node outside the read scope" },
		]);
		expect(graphOf(out.mermaid).edges).toEqual([]);
	});

	it("a section used as an endpoint is referenced by its subgraph id; the scope root isn't a subgraph", () => {
		const root = section("Board", 0, 0, 3000, 2000);
		const sec = inside(section("Team", 100, 100, 800, 400), root);
		const a = inside(shape("Alice", 150, 150), sec);
		const b = inside(shape("Bob", 1200, 150), root);
		const c = connector(b, sec);
		const { out } = readBoard([root, sec, a, b, c], "auto", root.id);
		const g = graphOf(out.mermaid);
		expect(g.groups.map((x) => x.id)).toEqual(["team"]);
		expect(g.edges[0]).toMatchObject({ from: "bob", to: "team" });
		expect(out.graph?.edges?.[0]).toMatchObject({ from: "bob", to: "team" });
	});

	it("over-cap boards set graphTooLarge and keep the Mermaid", () => {
		const nodes = Array.from({ length: 501 }, (_, i) => shape(`node ${i}`, (i % 30) * 200, Math.floor(i / 30) * 100));
		const { out } = readBoard(nodes);
		expect(out.graphTooLarge).toBe(true);
		expect(out.graph).toBeUndefined();
		// Over generate's caps the Mermaid can't be generated in one piece either, but it is kept whole.
		expect(out.mermaid.split("\n").filter((l) => /^ {2}node\d+\(/.test(l))).toHaveLength(501);
	});

	it("a floating end as FigJam reads it back (the page's id plus a position) is 'not attached', not 'outside the scope'", () => {
		const a = shape("a", 0, 0);
		const b = shape("b", 300, 0);
		// live-results.md §4: a floating endpoint reads back as { endpointNodeId: <page id>, position }. The read script
		// turns the page's id into nodeId null, so this is what reaches boardGraph.
		const floating = connector(a, null);
		(floating.connector as { end: Record<string, unknown> }).end = { nodeId: null, position: { x: 400, y: 30 } };
		// A real node id with a position is a connector pinned to a fixed point on that node: still an edge.
		const pinned = connector(a, b);
		(pinned.connector as { end: Record<string, unknown> }).end = { nodeId: b.id, position: { x: 10, y: 10 } };
		const { out, skipped } = readBoard([a, b, floating, pinned]);
		expect(skipped).toEqual([{ id: floating.id, type: "CONNECTOR", reason: "end isn't attached to a node" }]);
		expect(graphOf(out.mermaid).edges.map((e) => [e.from, e.to])).toEqual([["a", "b"]]);
	});

	it("cuts Mermaid over the byte cap at a statement boundary and closes what is open", () => {
		const sec = section("Big", 0, 0, 10000, 10000);
		const nodes = Array.from({ length: 300 }, (_, i) => inside(shape(`a fairly long label number ${i} `.repeat(3), (i % 20) * 200, Math.floor(i / 20) * 100), sec));
		const warnings = new WarningSink();
		const { rev, ids } = boardGraph([sec, ...nodes], {}, warnings);
		const out = serialize(rev, ids, 8_000);
		expect(out.truncated).toBe(true);
		expect(new TextEncoder().encode(out.mermaid).length).toBeLessThanOrEqual(8_000);
		expect(() => parseMermaid(out.mermaid, LOCAL_LIMITS)).not.toThrow();
	});
});

describe("truncated output still parses for every block kind", () => {
	const node = (id: string, extra: Partial<RevNode> = {}): RevNode => ({ id, label: id, shape: "rounded", kind: "shape", role: "node", x: 0, y: 0, order: 0, ...extra });
	const attrs = (n: number): ErAttribute[] => Array.from({ length: n }, (_, i) => ({ type: "varchar(255)", name: `column_${i}`, keys: i === 0 ? ["PK"] : [], comment: "a documented column with a long comment" }));
	const er = (inGroup: boolean): RevGraph => ({
		kind: "er",
		direction: "TB",
		nodes: Array.from({ length: 20 }, (_, i) => node(`e${i}`, { kind: "table", role: "entity", attributes: attrs(30), order: i, ...(inGroup ? { group: "g" } : {}) })),
		edges: Array.from({ length: 19 }, (_, i) => ({ from: `e${i}`, to: `e${i + 1}`, line: "solid" as const, startCap: "ERD_EXACTLY_ONE" as never, endCap: "ERD_ZERO_OR_MORE" as never, minLength: 1, order: i })),
		groups: inGroup ? [{ id: "g", label: "Schema", role: "er-group", order: 0 }] : [],
	});
	const state = (): RevGraph => ({
		kind: "state",
		direction: "TB",
		nodes: [
			...Array.from({ length: 40 }, (_, i) => node(`s${i}`, { order: i })),
			...Array.from({ length: 40 }, (_, i) => node(`__note_${i + 1}`, { role: "note", label: Array.from({ length: 10 }, (_, k) => `note ${i} line ${k}`).join("\n"), order: 40 + i })),
		],
		edges: [
			...Array.from({ length: 39 }, (_, i) => ({ from: `s${i}`, to: `s${i + 1}`, line: "solid" as const, startCap: "NONE" as never, endCap: "ARROW_LINES" as never, minLength: 1, order: i })),
			...Array.from({ length: 40 }, (_, i) => ({ from: `__note_${i + 1}`, to: `s${i}`, line: "dotted" as const, startCap: "NONE" as never, endCap: "NONE" as never, minLength: 1, isNoteLink: true, order: 39 + i })),
		],
		groups: [],
	});
	const cases: Array<[string, () => RevGraph, number[]]> = [
		["an ER diagram (attribute blocks)", () => er(false), [1_000, 3_000, 5_000, 7_777]],
		["an ER diagram inside a subgraph", () => er(true), [1_000, 3_000, 5_000, 7_777]],
		["a state diagram (multi-line notes)", state, [1_500, 3_000, 5_000]],
	];
	it.each(cases)("%s", (_name, make, caps) => {
		for (const cap of caps) {
			const rev = make();
			const out = serialize(rev, new IdAllocator(new WarningSink()), cap);
			expect(out.truncated).toBe(true);
			expect(new TextEncoder().encode(out.mermaid).length).toBeLessThanOrEqual(cap);
			expect(() => parseMermaid(out.mermaid, LOCAL_LIMITS)).not.toThrow();
		}
		// Uncut, it parses too.
		expect(() => parseMermaid(serialize(make(), new IdAllocator(new WarningSink()), 10_000_000).mermaid, { ...LOCAL_LIMITS, MERMAID_MAX_CHARS: 10_000_000, MERMAID_MAX_LINES: 100_000 })).not.toThrow();
	});
});

// ---------------------------------------------------------------------------
// Generated diagrams (§16.1)
// ---------------------------------------------------------------------------

describe("generated diagrams", () => {
	const DGM = "dgm_abcdefghij";
	const tag = (k: string, id: string, extra: Record<string, unknown> = {}) => JSON.stringify({ k, i: id, r: 1, pk: "", ...extra });

	it("restores logical labels: unchanged text → dgmLabel; an edited connector label without original breaks → breaks become spaces", () => {
		const a: ReadRecord = { ...shape("A", 0, 0), id: "7:1", genuine: true };
		a.tags = { dgm: DGM, dgmTag: tag("n:a", "7:1", { sh: "rect", st: "ROUNDED_RECTANGLE" }), dgmText: "A" };
		const b: ReadRecord = { ...shape("B", 300, 0), id: "7:2", genuine: true };
		b.tags = { dgm: DGM, dgmTag: tag("n:b", "7:2", { sh: "rect", st: "ROUNDED_RECTANGLE" }), dgmText: "B" };
		const wrapped: ReadRecord = { ...connector(a, b, { text: "a long\nlabel" }), id: "7:3", genuine: true };
		wrapped.tags = { dgm: DGM, dgmTag: tag("e:0", "7:3", { e: { from: "a", to: "b", line: "solid", minLength: 1 } }), dgmText: "a long\nlabel", dgmLabel: "a long label" };
		const edited: ReadRecord = { ...connector(b, a, { text: "now\nedited" }), id: "7:4", genuine: true };
		edited.tags = { dgm: DGM, dgmTag: tag("e:1", "7:4", { e: { from: "b", to: "a", line: "solid", minLength: 1 } }), dgmText: "was" };
		const meta = { v: 2 as const, diagramId: DGM, rootId: null, anchorId: "7:1", kind: "flowchart" as const, revision: 1, source: { format: "mermaid" as const, hash: "x", stored: false }, options: {}, keysStored: false };
		const warnings = new WarningSink();
		const { rev, ids } = generatedGraph({ records: [a, b, wrapped, edited], meta, rootId: null }, warnings);
		const out = serialize(rev, ids);
		const g = graphOf(out.mermaid);
		expect(g.edges.map((e) => e.label?.text)).toEqual(["a long label", "now edited"]);
		// The shape shows its tagged abstract shape while FigJam still holds the built shapeType…
		expect(g.nodes.find((n) => n.id === "a")?.shape).toBe("rect");
		// …and the inverse of the current shapeType once people changed it.
		const changed: ReadRecord = { ...a, shapeType: "DIAMOND" };
		const again = generatedGraph({ records: [changed, b], meta, rootId: null }, warnings);
		expect(again.rev.nodes.find((n) => n.id === "a")?.shape).toBe("diam");
	});
});

// ---------------------------------------------------------------------------
// Property test (§16.3)
// ---------------------------------------------------------------------------

describe("property: every output re-parses and validates", () => {
	/** Deterministic LCG (seed 7), as the fixture generators use. */
	function lcg(seed: number) {
		let s = seed >>> 0;
		return () => {
			s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
			return s / 0x100000000;
		};
	}

	const LABELS = [
		"__proto__",
		"constructor",
		"toString",
		"hasOwnProperty",
		"valueOf",
		"end",
		"subgraph",
		'quote "this"',
		"#35; entity",
		"<b>bold</b>",
		"a;b|c",
		"[brackets] {braces}",
		"line one\nline two",
		"emoji 🚀",
		"日本語",
		"",
		"   ",
		"100%% sure",
		"C:\\new folder",
		"`tick`",
		"fa:fa-user",
		"o",
		"x",
		"plain",
	];
	const SHAPES = ["SQUARE", "ELLIPSE", "ROUNDED_RECTANGLE", "DIAMOND", "TRIANGLE_UP", "PARALLELOGRAM_RIGHT", "ENG_DATABASE", "STAR", "SHIELD", "HEXAGON", "CHEVRON", "OR"];
	const CAPS = ["NONE", "ARROW_LINES", "TRIANGLE_FILLED", "CIRCLE_FILLED", "DIAMOND_FILLED", "ERD_EXACTLY_ONE", "ERD_ZERO_OR_MORE", "ERD_ONE_OR_MORE"];

	it("200 random boards (prototype-named labels included)", () => {
		const rnd = lcg(7);
		const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
		for (let board = 0; board < 200; board++) {
			const records: ReadRecord[] = [];
			const sections: ReadRecord[] = [];
			const nSections = Math.floor(rnd() * 4);
			for (let i = 0; i < nSections; i++) {
				const s = section(pick(LABELS), i * 2000, 0, 1800, 1800);
				if (sections.length && rnd() < 0.5) s.parentId = pick(sections).id;
				sections.push(s);
				records.push(s);
			}
			const nodes: ReadRecord[] = [];
			const nNodes = 1 + Math.floor(rnd() * 14);
			for (let i = 0; i < nNodes; i++) {
				const kind = rnd();
				const x = Math.floor(rnd() * 4000);
				const y = Math.floor(rnd() * 3000);
				let n: ReadRecord;
				if (kind < 0.6) n = shape(pick(LABELS), x, y, { shapeType: pick(SHAPES), fills: rnd() < 0.2 ? [] : ["#C2E5FF"], strokes: rnd() < 0.2 ? [] : ["#1E1E1E"] });
				else if (kind < 0.75) n = sticky(pick(LABELS), x, y);
				else if (kind < 0.9) n = table([[pick(LABELS), ""], [pick(["int", "string", "x y", "9bad"]), pick(["id", "name", "*pk", "a-b", "bad name"])]], x, y);
				else n = { id: nid(), type: "TEXT", parentId: "0:1", x, y, w: 50, h: 20, abs: [x, y, 50, 20], text: pick(LABELS) } as ReadRecord;
				if (sections.length && rnd() < 0.6) n.parentId = pick(sections).id;
				nodes.push(n);
				records.push(n);
			}
			const nEdges = Math.floor(rnd() * 20);
			for (let i = 0; i < nEdges; i++) {
				const a = rnd() < 0.1 ? null : rnd() < 0.15 && sections.length ? pick(sections) : pick(nodes);
				const b = rnd() < 0.1 ? null : pick(nodes);
				records.push(connector(a, b, { startCap: pick(CAPS), endCap: pick(CAPS), dash: rnd() < 0.3 ? [8, 6] : [], weight: rnd() < 0.2 ? 8 : 2, text: rnd() < 0.4 ? pick(LABELS) : "" }));
			}
			for (const as of ["auto", "flowchart", "er"] as const) {
				const { out } = readBoard(records, as);
				let parsed;
				try {
					parsed = parseMermaid(out.mermaid, LOCAL_LIMITS);
				} catch (e) {
					throw new Error(`board ${board} (${as}) produced Mermaid that doesn't parse: ${(e as Error).message}\n${out.mermaid}`);
				}
				expect(parsed.kind === "er" || parsed.kind === "flowchart").toBe(true);
				expect(out.graphTooLarge).toBe(false);
				const graph = out.graph as NonNullable<typeof out.graph>;
				const z = graphSchema.safeParse(graph);
				if (!z.success) throw new Error(`board ${board} (${as}): graph fails graphSchema: ${JSON.stringify(z.error.issues.slice(0, 3))}`);
				expect(() => graphFromJson(graph, LOCAL_LIMITS)).not.toThrow();
				// __proto__ and friends stay ordinary keys in idMap.
				if (out.idMap) expect(Object.getPrototypeOf(out.idMap)).toBeNull();
			}
		}
	});
});
