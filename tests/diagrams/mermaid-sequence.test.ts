/**
 * sequenceDiagram parser (spec §9.6, §21.2 mermaid-sequence.test.ts).
 */

import { DiagramError } from "../../src/core/diagrams/errors";
import { CLOUD_LIMITS, LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import { parseMermaid } from "../../src/core/diagrams/mermaid/index";
import { numberedLabel, SEQUENCE_ARROWS } from "../../src/core/diagrams/mermaid/sequence";
import type { SeqEvent, SequenceDiagramModel } from "../../src/core/diagrams/model";
import { fixture } from "./layout-helpers";

function seq(body: string, limits = LOCAL_LIMITS): SequenceDiagramModel {
	const m = parseMermaid(`sequenceDiagram\n${body}`, limits);
	if (m.kind !== "sequence") throw new Error("not a sequence");
	return m;
}

function fails(body: string, limits = LOCAL_LIMITS): DiagramError {
	try {
		seq(body, limits);
	} catch (e) {
		if (e instanceof DiagramError) return e;
		throw e;
	}
	throw new Error("expected a parse error");
}

const msgs = (m: SequenceDiagramModel) => m.seq.events.filter((e): e is Extract<SeqEvent, { t: "msg" }> => e.t === "msg");
const codes = (m: SequenceDiagramModel) => m.warnings.map((w) => w.code);

describe("participants", () => {
	it("orders by first mention: declarations and messages alike", () => {
		const m = seq("A->>B: hi\nparticipant C\nparticipant B\nC->>A: yo");
		expect(m.seq.participants.map((p) => p.id)).toEqual(["A", "B", "C"]);
		const d = seq("participant Z\nparticipant Y\nY->>Z: x");
		expect(d.seq.participants.map((p) => p.id)).toEqual(["Z", "Y"]);
	});

	it("takes aliases (with <br>) and actor types", () => {
		const m = seq("actor U as The<br>User\nparticipant S as Server\nU->>S: go");
		expect(m.seq.participants[0]).toMatchObject({ id: "U", type: "actor", label: { text: "The\nUser" } });
		expect(m.seq.participants[1].label.text).toBe("Server");
	});

	it("reads @{type} data, and an external 'as' beats the alias key", () => {
		const m = seq('participant DB@{ "type": "database", "alias": "Orders" }\nparticipant Q@{ "type": "queue", "alias": "Jobs" } as Job queue\nDB->>Q: x');
		expect(m.seq.participants[0]).toMatchObject({ id: "DB", type: "database", label: { text: "Orders" } });
		expect(m.seq.participants[1]).toMatchObject({ id: "Q", type: "queue", label: { text: "Job queue" } });
	});

	it("rejects invalid participant JSON with its line and column", () => {
		const e = fails('participant DB@{ "type": database }');
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.line).toBe(2);
		expect(e.column).toBeGreaterThan(16);
		expect(e.message).toMatch(/isn't valid JSON/);
		expect(e.snippet).toContain("^");
		expect(fails('participant X@{ "type": "robot" }').message).toMatch(/type must be one of/);
	});

	it("keeps ids like __proto__ and constructor as ordinary participants", () => {
		const m = seq("__proto__->>constructor: hi");
		expect(m.seq.participants.map((p) => p.id)).toEqual(["__proto__", "constructor"]);
	});
});

describe("messages", () => {
	const table: Array<[string, string, string, string, boolean]> = [
		["<<-->>", "dotted", "filled", "filled", false],
		["<<->>", "solid", "filled", "filled", false],
		["-->>", "dotted", "none", "filled", false],
		["->>", "solid", "none", "filled", false],
		["-->", "dotted", "none", "none", false],
		["->", "solid", "none", "none", false],
		["--x", "dotted", "none", "cross", false],
		["-x", "solid", "none", "cross", false],
		["--)", "dotted", "none", "open", false],
		["-)", "solid", "none", "open", false],
		["-|\\", "solid", "none", "open", true],
		["-|/", "solid", "none", "open", true],
		["-\\\\", "solid", "none", "open", true],
		["-//", "solid", "none", "open", true],
		["--|\\", "dotted", "none", "open", true],
		["--|/", "dotted", "none", "open", true],
		["--\\\\", "dotted", "none", "open", true],
		["--//", "dotted", "none", "open", true],
		["/|-", "solid", "open", "none", true],
		["\\|-", "solid", "open", "none", true],
		["//-", "solid", "open", "none", true],
		["\\\\-", "solid", "open", "none", true],
		["/|--", "dotted", "open", "none", true],
		["\\|--", "dotted", "open", "none", true],
		["//--", "dotted", "open", "none", true],
		["\\\\--", "dotted", "open", "none", true],
	];

	it("the token table covers every arrow, longest first", () => {
		expect(SEQUENCE_ARROWS.map((a) => a.token).sort()).toEqual(table.map((r) => r[0]).sort());
		for (let i = 1; i < SEQUENCE_ARROWS.length; i++) expect(SEQUENCE_ARROWS[i - 1].token.length).toBeGreaterThanOrEqual(SEQUENCE_ARROWS[i].token.length);
	});

	it.each(table)("%s → line %s, start %s, end %s", (token, line, start, end, half) => {
		const m = seq(`A${token}B: hi`);
		const [ev] = msgs(m);
		expect(ev.arrow).toEqual(half ? { line, start, end, half: true } : { line, start, end });
		expect(ev.from).toBe("A");
		expect(ev.to).toBe("B");
		expect(codes(m).includes("ARROWHEAD_APPROXIMATED")).toBe(half);
	});

	it("allows spaces around the arrow and decodes labels", () => {
		const [ev] = msgs(seq("A ->> B : say <b>hi</b> #quot;there#quot;"));
		expect(ev.label.text).toBe('say hi "there"');
		expect(ev.label.runs).toEqual([{ start: 4, end: 6, bold: true }]);
	});

	it("accepts a missing colon with MESSAGE_WITHOUT_TEXT", () => {
		const m = seq("A->>B");
		expect(msgs(m)[0].label.text).toBe("");
		expect(codes(m)).toContain("MESSAGE_WITHOUT_TEXT");
	});

	it("splits on ';' but keeps #59; as a literal semicolon", () => {
		const m = seq("A->>B: one #59; two; B->>A: back;");
		expect(msgs(m).map((e) => e.label.text)).toEqual(["one ; two", "back"]);
	});

	it("marks central connections", () => {
		const evs = msgs(seq("A->>()B: in\nA()->>B: out\nA()->>()B: both"));
		expect(evs.map((e) => [!!e.centralFrom, !!e.centralTo])).toEqual([
			[false, true],
			[true, false],
			[true, true],
		]);
	});

	it("reports a bad arrow with line and column", () => {
		const e = fails("A=>B: x");
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.line).toBe(2);
		expect(e.expected?.[0]).toMatch(/an arrow/);
	});
});

describe("activations", () => {
	it("+ activates the target, - deactivates the source, and they stack", () => {
		const m = seq("A->>+B: start\nB->>+B: nested\nB-->>-B: done\nB-->>-A: end");
		expect(msgs(m).map((e) => e.activate)).toEqual(["+", "+", "-", "-"]);
	});

	it("activate / deactivate statements stack, and underflow is an error", () => {
		const m = seq("A->>B: x\nactivate B\nactivate B\ndeactivate B\ndeactivate B");
		expect(m.seq.events.filter((e) => e.t === "activate" || e.t === "deactivate")).toHaveLength(4);
		expect(fails("A->>B: x\ndeactivate B").message).toMatch(/isn't active/);
		expect(fails("A->>B: x\nB-->>-A: y").message).toMatch(/isn't active/);
	});
});

describe("notes", () => {
	it("left of, right of, over one and over two", () => {
		const m = seq("A->>B: x\nNote left of A: l\nnote right of B: r\nNote over A: o\nNote over A,B: span");
		const notes = m.seq.events.filter((e): e is Extract<SeqEvent, { t: "note" }> => e.t === "note");
		expect(notes.map((n) => [n.placement, n.on, n.text.text])).toEqual([
			["left", ["A"], "l"],
			["right", ["B"], "r"],
			["over", ["A"], "o"],
			["over", ["A", "B"], "span"],
		]);
	});

	it("rejects three participants and a missing colon", () => {
		expect(fails("Note over A,B,C: x").message).toMatch(/one or two participants/);
		expect(fails("Note over A x").code).toBe("MERMAID_PARSE_ERROR");
	});
});

describe("blocks", () => {
	it("parses every block type with branches and nesting", () => {
		const m = seq(
			[
				"loop forever",
				"  alt ok",
				"    A->>B: a",
				"  else bad",
				"    A->>B: b",
				"  end",
				"end",
				"opt maybe",
				"  A->>B: c",
				"end",
				"par one",
				"  A->>B: d",
				"and two",
				"  A->>B: e",
				"end",
				"critical lock",
				"  A->>B: f",
				"option timeout",
				"  A->>B: g",
				"end",
				"break stop",
				"  A->>B: h",
				"end",
				"rect rgb(200, 220, 255)",
				"  A->>B: i",
				"end",
			].join("\n"),
		);
		const blocks = m.seq.events.filter((e): e is Extract<SeqEvent, { t: "block" }> => e.t === "block");
		expect(blocks.map((b) => [b.kind, b.label])).toEqual([
			["loop", "forever"],
			["alt", "ok"],
			["opt", "maybe"],
			["par", "one"],
			["critical", "lock"],
			["break", "stop"],
			["rect", ""],
		]);
		expect(blocks[6].color).toMatchObject({ a: 1 });
		const branches = m.seq.events.filter((e): e is Extract<SeqEvent, { t: "branch" }> => e.t === "branch");
		expect(branches.map((b) => [b.kind, b.label])).toEqual([
			["else", "bad"],
			["and", "two"],
			["option", "timeout"],
		]);
		expect(m.seq.events.filter((e) => e.t === "end")).toHaveLength(7);
	});

	it("rejects a branch keyword in the wrong block, a stray end, and an unclosed block", () => {
		expect(fails("par x\n A->>B: y\nelse z\nend").message).toMatch(/'else' only works inside 'alt'/);
		expect(fails("alt x\n A->>B: y\nand z\nend").message).toMatch(/'and' only works inside 'par'/);
		expect(fails("A->>B: y\nend").message).toMatch(/'end' without an open block/);
		const e = fails("loop x\n A->>B: y");
		expect(e.message).toMatch(/'loop' opened on line 2 was never closed/);
	});

	it("caps nesting depth", () => {
		const body = Array.from({ length: 11 }, (_, i) => `loop l${i}`).join("\n") + "\nA->>B: x\n" + "end\n".repeat(11);
		const e = fails(body);
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.message).toMatch(/nested 11 deep/);
	});
});

describe("autonumber", () => {
	it("numbers later messages: start, step, decimals and off", () => {
		const m = parseMermaid(fixture("sequence-autonumber.mmd")) as SequenceDiagramModel;
		expect(msgs(m).map((e) => e.number)).toEqual(["1", "2", "10", "15", undefined, "1.5", "1.75"]);
		expect(m.seq.autonumberUsed).toBe(true);
	});

	it("shifts runs by the prefix length", () => {
		const m = parseMermaid(fixture("sequence-autonumber.mmd")) as SequenceDiagramModel;
		const bold = msgs(m)[2];
		expect(bold.label).toEqual({ text: "Bold start", runs: [{ start: 0, end: 4, bold: true }] });
		const shown = numberedLabel(bold);
		expect(shown.text).toBe("10. Bold start");
		expect(shown.runs).toEqual([{ start: 4, end: 8, bold: true }]);
	});

	it("rejects more than two hundredths and extra values", () => {
		expect(fails("autonumber 1.555").message).toMatch(/at most two decimals/);
		expect(fails("autonumber 1 2 3").message).toMatch(/at most a start and a step/);
	});
});

describe("create and destroy", () => {
	it("creates a participant whose header appears at the create event", () => {
		const m = seq("A->>B: x\ncreate participant C as Carol\nA->>C: hello\ndestroy C\nC-->>A: bye");
		const c = m.seq.participants.find((p) => p.id === "C");
		expect(c?.label.text).toBe("Carol");
		expect(m.seq.events[c?.createdAtEvent as number]).toMatchObject({ t: "create", who: "C" });
		expect(m.seq.events[c?.destroyedAtEvent as number]).toMatchObject({ t: "msg", from: "C", to: "A" });
	});

	it("enforces Mermaid's rules", () => {
		expect(fails("create participant C\nA->>B: x").message).toMatch(/must go to it/);
		expect(fails("A->>C: x\ncreate participant C\nA->>C: y").message).toMatch(/already appears earlier/);
		expect(fails("A->>B: x\ndestroy B\nA->>C: y").message).toMatch(/must involve it/);
		expect(fails("A->>B: x\ndestroy B").message).toMatch(/no later message involves it/);
		expect(fails("create actor C").message).toMatch(/no message targets it/);
		expect(fails("A->>B: x\ndestroy B\nB->>A: y\nA->>B: again").message).toMatch(/was destroyed on line 3/);
	});
});

describe("boxes", () => {
	it.each([
		["rgb(10, 20, 30)", "Team", { r: 10 / 255, a: 1 }],
		["rgba(10, 20, 30, 0.5)", "Half", { a: 0.5 }],
		["hsl(200, 50%, 50%)", "Hue", { a: 1 }],
		["Aqua", "Named", { r: 0, g: 1, b: 1, a: 1 }],
		["transparent", "Clear", { a: 0 }],
	])("box %s %s", (color, label, want) => {
		const m = seq(`box ${color} ${label}\nparticipant A\nparticipant B\nend\nA->>B: x`);
		expect(m.seq.boxes[0]).toMatchObject({ label, participants: ["A", "B"] });
		expect(m.seq.boxes[0].color).toMatchObject(want);
		expect(m.seq.participants[0].box).toBe(0);
	});

	it("a box without a color word keeps the whole text as its label", () => {
		const m = seq("box Purple team\nparticipant A\nend\nA->>A: x");
		expect(m.seq.boxes[0].label).toBe("team");
		const n = seq("box Front office\nparticipant A\nend\nA->>A: x");
		expect(n.seq.boxes[0].color).toBeUndefined();
		expect(n.seq.boxes[0].label).toBe("Front office");
	});

	it("boxes hold only declarations and can't nest", () => {
		expect(fails("box Aqua X\nA->>B: x\nend").message).toMatch(/only holds participant/);
		expect(fails("box Aqua X\nbox Red Y\nend\nend").message).toMatch(/only holds participant|can't be nested/);
	});
});

describe("links, titles and other statements", () => {
	it("puts the first http(s) link on the participant label", () => {
		const m = seq('participant A\nlink A: Docs @ https://example.com/docs\nlink A: More @ https://example.com/more\nlinks A: {"Wiki": "https://example.com/wiki"}\nA->>A: x');
		expect(m.seq.participants[0].link).toBe("https://example.com/docs");
		expect(m.seq.participants[0].label.link).toBe("https://example.com/docs");
		expect(m.warnings.find((w) => w.code === "INTERACTION_IGNORED")?.count).toBe(2);
		const bad = seq("participant A\nlink A: Evil @ javascript:alert(1)\nA->>A: x");
		expect(bad.seq.participants[0].link).toBeUndefined();
		expect(codes(bad)).toContain("LINK_REJECTED");
	});

	it.each([
		["title Login flow", "Login flow"],
		["title: Login flow", "Login flow"],
	])("reads '%s'", (line, want) => {
		expect(seq(`${line}\nA->>B: x`).title).toBe(want);
	});

	it("takes the front-matter title and accessibility statements", () => {
		const m = parseMermaid(fixture("sequence-full.mmd")) as SequenceDiagramModel;
		expect(m.title).toBe("Checkout");
		const a = seq("accTitle: Login\naccDescr: How users sign in\nA->>B: x");
		expect([a.accTitle, a.accDescr]).toEqual(["Login", "How users sign in"]);
	});

	it("ignores properties and details with UNSUPPORTED_STATEMENT", () => {
		const m = seq('participant A\nproperties A: {"class": "x"}\ndetails A: {"k": "v"}\nA->>A: x');
		expect(m.warnings.find((w) => w.code === "UNSUPPORTED_STATEMENT")?.count).toBe(2);
	});

	it("an empty diagram is EMPTY_DIAGRAM", () => {
		expect(fails("").code).toBe("EMPTY_DIAGRAM");
	});
});

describe("limits", () => {
	it("51 participants fail while parsing (Local); the Cloud limit is the same", () => {
		const body = Array.from({ length: 51 }, (_, i) => `participant P${i}`).join("\n");
		for (const limits of [LOCAL_LIMITS, CLOUD_LIMITS]) {
			const e = fails(body, limits);
			expect(e.code).toBe("LIMIT_EXCEEDED");
			expect(e.line).toBe(52);
		}
	});

	it("1,501 events fail while parsing, naming the line", () => {
		const body = Array.from({ length: 1_501 }, () => "A->>B: x").join("\n");
		const e = fails(body);
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.line).toBe(1_502);
	});

	it("participant data over 1 KB is LIMIT_EXCEEDED", () => {
		const e = fails(`participant A@{ "alias": "${"x".repeat(1_100)}" }`);
		expect(e.code).toBe("LIMIT_EXCEEDED");
	});
});

describe("fixtures", () => {
	it("sequence-full.mmd parses every construct", () => {
		const m = parseMermaid(fixture("sequence-full.mmd")) as SequenceDiagramModel;
		expect(m.seq.participants.map((p) => [p.id, p.type])).toEqual([
			["U", "actor"],
			["W", "participant"],
			["API", "control"],
			["DB", "database"],
			["Q", "queue"],
			["M", "participant"],
		]);
		expect(m.seq.boxes).toHaveLength(1);
		expect(new Set(m.seq.events.map((e) => e.t))).toEqual(new Set(["msg", "note", "block", "branch", "end", "create", "destroy", "activate", "deactivate"]));
	});
});
