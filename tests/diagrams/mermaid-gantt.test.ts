/**
 * gantt parser and its UTC date helpers (spec §9.8, §21.2 mermaid-gantt.test.ts).
 */

import { DiagramError } from "../../src/core/diagrams/errors";
import { CLOUD_LIMITS, LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import {
	dateParser,
	DateFormatError,
	formatAxis,
	MAX_DATE_FORMAT_CHARS,
	MAX_DATE_FORMAT_TOKENS,
	parseDuration,
	tokenizeDateFormat,
	validateAxisFormat,
} from "../../src/core/diagrams/mermaid/gantt-dates";
import { ganttTasks } from "../../src/core/diagrams/mermaid/gantt";
import { parseMermaid } from "../../src/core/diagrams/mermaid/index";
import type { GanttDiagramModel, GanttTask } from "../../src/core/diagrams/model";
import { fixture } from "./layout-helpers";

const D = (s: string) => Date.parse(`${s}Z`);
const day = (s: string) => Date.parse(`${s}T00:00:00Z`);

function gantt(body: string, limits = LOCAL_LIMITS, header = "gantt"): GanttDiagramModel {
	const m = parseMermaid(`${header}\n${body}`, limits);
	if (m.kind !== "gantt") throw new Error("not a gantt");
	return m;
}

function fails(body: string, limits = LOCAL_LIMITS): DiagramError {
	try {
		gantt(body, limits);
	} catch (e) {
		if (e instanceof DiagramError) return e;
		throw e;
	}
	throw new Error("expected an error");
}

const tasks = (m: GanttDiagramModel) => ganttTasks(m.gantt);
const byId = (m: GanttDiagramModel) => new Map<string, GanttTask>(tasks(m).map((t) => [t.id, t]));
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16);

describe("dateFormat", () => {
	it.each([
		["YYYY-MM-DD", "2024-03-05", "2024-03-05T00:00"],
		["DD/MM/YYYY", "05/03/2024", "2024-03-05T00:00"],
		["YYYY-MM-DD HH:mm", "2024-03-05 14:30", "2024-03-05T14:30"],
		["X", "1709648400", "2024-03-05T14:20"],
		["x", "1709648400000", "2024-03-05T14:20"],
		["MMM D, YYYY", "Mar 5, 2024", "2024-03-05T00:00"],
		["Do MMMM YY", "5th March 24", "2024-03-05T00:00"],
		["YYYY-MM-DD[T]HH:mm:ss.SSS", "2024-03-05T01:02:03.456", "2024-03-05T01:02"],
		["hh:mm A", "02:30 PM", "1970-01-01T14:30"],
		["YYYY-MM-DDTHH:mmZ", "2024-03-05T14:30+02:00", "2024-03-05T12:30"],
	])("%s reads %s as UTC", (fmt, input, want) => {
		const ms = dateParser(fmt).parse(input);
		expect(ms).not.toBeNull();
		expect(iso(ms as number)).toBe(want);
	});

	it("is strict about calendar values", () => {
		expect(dateParser("YYYY-MM-DD").parse("2024-02-30")).toBeNull();
		expect(dateParser("YYYY-MM-DD").parse("2024-13-01")).toBeNull();
		expect(dateParser("YYYY-MM-DD").parse("05/03/2024")).toBeNull();
	});

	it("rejects unsupported tokens with the supported list", () => {
		expect(() => tokenizeDateFormat("YYYY-ww")).toThrow(DateFormatError);
		const e = fails("dateFormat YYYY-ww\nA : 2024-01-01, 1d");
		expect(e.message).toMatch(/Line 2: dateFormat token 'ww' isn't supported\. Supported: YYYY/);
	});

	it("parses the chart in its dateFormat, falling back to ISO like Mermaid's Date fallback", () => {
		const m = gantt("dateFormat DD/MM/YYYY\nA : a, 05/03/2024, 2d\nB : b, 2024-03-10, 1d");
		expect(byId(m).get("a")?.startMs).toBe(day("2024-03-05"));
		expect(byId(m).get("b")?.startMs).toBe(day("2024-03-10"));
		expect(fails("A : a, someday, 1d").message).toMatch(/'someday' isn't a date in dateFormat YYYY-MM-DD/);
	});
});

describe("dateFormat matching is linear (review 2: one backtracking regex per format stalled the server)", () => {
	it("reads each token greedily, left to right, as dayjs's customParseFormat does", () => {
		expect(iso(dateParser("YYYYMMDD").parse("20240305") as number)).toBe("2024-03-05T00:00");
		expect(iso(dateParser("D.M.YYYY").parse("5.3.2024") as number)).toBe("2024-03-05T00:00");
		expect(iso(dateParser("Hmm").parse("0930") as number)).toBe("1970-01-01T09:30");
		// H takes "93" and leaves one digit for mm. dayjs reads it the same way, so Mermaid doesn't take it as 09:30 either.
		expect(dateParser("Hmm").parse("930")).toBeNull();
		expect(iso(dateParser("mmm").parse("jan") as number)).toBe("1970-01-01T00:00");
		expect(dateParser("YYYY-MM-DD").parse("2024-03-05 ")).not.toBeNull();
		expect(dateParser("YYYY-MM-DD").parse("2024-03-05x")).toBeNull();
	});

	it("adjacent variable-width tokens against a date that doesn't match return at once", () => {
		const t0 = Date.now();
		// Each X takes up to 13 digits, and a backtracking regex tries every split of the digits: about 15 s for these
		// ten (measured on the old parser: 1, 5 ms for four and five, five times more per token). Ten keeps a
		// regression a failure, not a hang.
		expect(dateParser("X".repeat(10)).parse(`${"1".repeat(200)}x`)).toBeNull();
		expect(dateParser("Hm".repeat(MAX_DATE_FORMAT_TOKENS / 2)).parse(`${"1".repeat(60)}x`)).toBeNull();
		expect(dateParser("MD".repeat(MAX_DATE_FORMAT_TOKENS / 2)).parse("1".repeat(100))).toBeNull();
		expect(Date.now() - t0).toBeLessThan(1_000);
		const e = fails(`dateFormat ${"Hm".repeat(MAX_DATE_FORMAT_TOKENS / 2)}\nsection S\nTask :a1, ${"1".repeat(60)}x, 3d`);
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.message).toMatch(/^Line 4: '1+x' isn't a date in dateFormat/);
		expect(Date.now() - t0).toBeLessThan(1_000);
	});

	it(`caps a dateFormat at ${MAX_DATE_FORMAT_TOKENS} tokens and ${MAX_DATE_FORMAT_CHARS} characters, on its own line`, () => {
		expect(() => dateParser("Hm".repeat(MAX_DATE_FORMAT_TOKENS / 2))).not.toThrow();
		expect(() => tokenizeDateFormat("H:".repeat(MAX_DATE_FORMAT_TOKENS + 1))).toThrow(DateFormatError);
		expect(() => tokenizeDateFormat("H:".repeat(MAX_DATE_FORMAT_TOKENS))).not.toThrow();
		expect(fails(`dateFormat ${"Hm".repeat(15)}\nA : 2024-01-01, 1d`).message).toMatch(/^Line 2: dateFormat has more than 24 date tokens/);
		expect(fails(`dateFormat YYYY-MM-DD[${"x".repeat(MAX_DATE_FORMAT_CHARS)}]\nA : 2024-01-01, 1d`).message).toMatch(/^Line 2: dateFormat is \d+ characters long; at most 120 are allowed\./);
		// Escaped text counts toward the characters, not the tokens.
		expect(() => dateParser(`[${"Y".repeat(100)}]YYYY`)).not.toThrow();
	});
});

describe("tasks", () => {
	it("reads 1, 2 and 3 metadata values per Mermaid's rules", () => {
		const m = gantt("A : a1, 2024-01-01, 3d\nB : 2024-01-10, 2d\nC : 4d");
		const [a, b, c] = tasks(m);
		expect([a.id, a.generatedId, iso(a.startMs), iso(a.endMs)]).toEqual(["a1", false, "2024-01-01T00:00", "2024-01-04T00:00"]);
		expect([b.id, b.generatedId, iso(b.startMs), iso(b.endMs)]).toEqual(["task1", true, "2024-01-10T00:00", "2024-01-12T00:00"]);
		expect([c.id, iso(c.startMs), iso(c.endMs)]).toEqual(["task2", "2024-01-12T00:00", "2024-01-16T00:00"]);
	});

	it("generated ids skip ids the source uses", () => {
		const m = gantt("A : 2024-01-01, 1d\nB : task1, 2024-01-05, 1d");
		expect(tasks(m).map((t) => t.id)).toEqual(["task2", "task1"]);
	});

	it("takes leading tags in any combination", () => {
		const m = gantt("A : done, crit, a, 2024-01-01, 1d\nB : active, 1d\nC : milestone, m, 2024-01-05, 0d\nD : vert, v, 2024-01-06, 0d");
		const t = byId(m);
		expect(t.get("a")?.tags).toEqual({ done: true, active: false, crit: true, milestone: false, vert: false });
		expect(t.get("task1")?.tags.active).toBe(true);
		expect(t.get("m")?.tags.milestone).toBe(true);
		expect(t.get("v")?.tags.vert).toBe(true);
	});

	it("rejects tasks without data, too many values, duplicates and a first task without a start", () => {
		expect(fails("A : 2024-01-01, 1d\nB").code).toBe("MERMAID_PARSE_ERROR");
		expect(fails("A : done").message).toMatch(/end date or duration/);
		expect(fails("A : a, b, 2024-01-01, 1d").message).toMatch(/at most id, start and end/);
		expect(fails("A : a, 2024-01-01, 1d\nB : a, 2024-01-02, 1d").message).toMatch(/already used on line 2/);
		expect(fails("A : 3d").message).toMatch(/first task needs a start date/);
	});

	it("puts tasks before any section in a section with an empty name", () => {
		const m = gantt("A : 2024-01-01, 1d\nsection Later\nB : 1d");
		expect(m.gantt.sections.map((s) => [s.name, s.tasks.length])).toEqual([
			["", 1],
			["Later", 1],
		]);
	});
});

describe("dependencies", () => {
	it("after one or several ids (latest end), until (earliest start), forward references", () => {
		const m = gantt(["A : a, 2024-01-01, 2d", "B : b, 2024-01-01, 5d", "C : c, after a b, 1d", "D : d, 2024-01-02, until e f", "E : e, after c, 1d", "F : f, 2024-01-09, 1d"].join("\n"));
		const t = byId(m);
		expect(iso(t.get("c")?.startMs as number)).toBe("2024-01-06T00:00");
		expect(t.get("c")?.deps).toEqual(["a", "b"]);
		expect(iso(t.get("d")?.endMs as number)).toBe("2024-01-07T00:00");
	});

	it("an unknown id is an error on the task's line", () => {
		const e = fails("A : a, 2024-01-01, 1d\nB : b, after zz, 1d");
		expect(e.line).toBe(3);
		expect(e.message).toMatch(/Line 3: task 'b' refers to 'zz'/);
	});

	it("names a cycle in source terms", () => {
		const e = fails("A : a, after b, 1d\nB : b, after a, 1d");
		expect(e.message).toMatch(/Line 2: task 'a' depends on itself through a → b → a\./);
		expect(e.line).toBe(2);
		expect(fails("A : a, after a, 1d").message).toMatch(/task 'a' depends on itself/);
		expect(fails("A : a, 2024-01-01, until b\nB : b, after a, 1d").message).toMatch(/a → b → a/);
		expect(fails("A : a, 2024-01-01, 1d\nB : b, after c, 1d\nC : c, after d, 1d\nD : d, after b, 1d").message).toMatch(/task 'b' depends on itself through b → c → d → b/);
	});
});

describe("excludes", () => {
	it("pushes duration-based ends past excluded days only", () => {
		const m = gantt("excludes weekends\nA : a, 2024-01-05, 3d\nB : b, 2024-01-05, 2024-01-09");
		const t = byId(m);
		// Fri + 3 working days → Mon, Tue, so the end (exclusive) is Wed 10th.
		expect(iso(t.get("a")?.endMs as number)).toBe("2024-01-10T00:00");
		expect(iso(t.get("b")?.endMs as number)).toBe("2024-01-09T00:00");
		expect(m.gantt.excludes.weekends).toBe(true);
	});

	it("weekday names and dates, and weekend friday", () => {
		const m = gantt("excludes monday, 2024-01-03\nA : a, 2024-01-01, 3d");
		expect(iso(byId(m).get("a")?.endMs as number)).toBe("2024-01-05T00:00");
		expect(m.gantt.excludes).toEqual({ weekends: false, weekdays: [1], dates: ["2024-01-03"] });
		const f = gantt("weekend friday\nexcludes weekends\nA : a, 2024-01-04, 2d");
		// Thu + 2: Fri and Sat excluded → Sun, Mon.
		expect(iso(byId(f).get("a")?.endMs as number)).toBe("2024-01-08T00:00");
		expect(f.gantt.weekend).toBe("friday");
	});

	it("includes un-exclude a date", () => {
		// Fri + 2 working days with Saturday included: Fri, Sat → end (exclusive) Sunday pushed to Monday.
		const m = gantt("excludes weekends\nincludes 2024-01-06\nA : a, 2024-01-05, 2d");
		expect(iso(byId(m).get("a")?.endMs as number)).toBe("2024-01-08T00:00");
		expect(m.gantt.includes).toEqual(["2024-01-06"]);
	});

	it.each(["excludes weekends, monday, tuesday, wednesday, thursday, friday", "excludes monday tuesday wednesday thursday friday saturday sunday"])(
		"'%s' covers every weekday: error on its line",
		(line) => {
			const e = fails(`dateFormat YYYY-MM-DD\n${line}\nA : a, 2024-01-01, 1d`);
			expect(e.message).toBe("Line 3: excludes covers every day of the week, so no task could ever end.");
			expect(e.line).toBe(3);
		},
	);

	it("rejects unknown exclude items", () => {
		expect(fails("excludes weekend\nA : a, 2024-01-01, 1d").message).toMatch(/'weekend' isn't weekends, a weekday name or a date/);
	});

	it("caps the stepping per task", () => {
		const e = fails("excludes weekends\nA : a, 2000-01-01, 18000d");
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.message).toMatch(/would span over 50 years once excluded days are skipped/);
	});

	it("caps the stepping across the chart", () => {
		// The cap is a step counter, so it's checked by what it reports, not by the wall clock: this case does
		// ~2,000,000 real steps (0.3-0.6 s quiet, past 5 s on a loaded machine), and a timing bound here flaked.
		// perf.test.ts (DIAGRAM_PERF=1) times it.
		const body = ["excludes weekends", ...Array.from({ length: 150 }, (_, i) => `T${i} : t${i}, 2000-01-01, 13000d`)].join("\n");
		const e = fails(body);
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.message).toMatch(/took over 2,000,000 steps/);
		expect(e.details).toMatchObject({ limit: "excludeSteps", max: LOCAL_LIMITS.MAX_EXCLUDE_STEPS });
		expect((e.details as { value: number }).value).toBe(LOCAL_LIMITS.MAX_EXCLUDE_STEPS + 1);
	});

	it("caps the stepping across the chart at whatever the limit is (fast, with a small cap)", () => {
		const small = { ...LOCAL_LIMITS, MAX_EXCLUDE_STEPS: 20_000 };
		const body = ["excludes weekends", ...Array.from({ length: 10 }, (_, i) => `T${i} : t${i}, 2000-01-01, 3000d`)].join("\n");
		const e = fails(body, small);
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.message).toMatch(/took over 20,000 steps/);
		expect((e.details as { value: number }).value).toBe(20_001);
	});
});

describe("durations", () => {
	it.each([
		["250ms", 250],
		["30s", 30_000],
		["15m", 900_000],
		["1.5h", 5_400_000],
		["2d", 172_800_000],
		["1w", 604_800_000],
	])("%s", (s, ms) => {
		expect(parseDuration(s)).toBe(ms);
		const m = gantt(`dateFormat YYYY-MM-DD HH:mm\nA : a, 2024-01-01 00:00, ${s}`);
		expect(byId(m).get("a")?.endMs).toBe(D("2024-01-01T00:00:00") + ms);
	});

	it("rejects other units, listing the valid ones", () => {
		expect(parseDuration("3y")).toBe("badUnit");
		expect(fails("A : a, 2024-01-01, 3y").message).toMatch(/'3y' isn't a valid duration\. Units: ms, s, m, h, d, w/);
	});
});

describe("chart statements", () => {
	it("inclusiveEndDates adds a day to date ends", () => {
		const m = gantt("inclusiveEndDates\nA : a, 2024-01-01, 2024-01-03");
		expect(iso(byId(m).get("a")?.endMs as number)).toBe("2024-01-04T00:00");
		expect(m.gantt.inclusiveEndDates).toBe(true);
	});

	it("axisFormat and tickInterval", () => {
		const m = gantt("axisFormat %d %b\ntickInterval 2week\nA : a, 2024-01-01, 1d");
		expect(m.gantt.axisFormat).toBe("%d %b");
		expect(m.gantt.tickInterval).toEqual({ n: 2, unit: "week" });
		expect(fails("tickInterval 2weeks\nA : a, 2024-01-01, 1d").message).toMatch(/must match \^\(\[1-9\]\[0-9\]\*\)\(millisecond\|second\|minute\|hour\|day\|week\|month\)\$/);
		expect(fails("axisFormat %Q\nA : a, 2024-01-01, 1d").message).toMatch(/axisFormat directive '%Q' isn't supported/);
	});

	it("todayMarker off, topAxis, and compact via front matter or the lenient statement", () => {
		const m = gantt("todayMarker off\ntopAxis\nA : a, 2024-01-01, 1d");
		expect([m.gantt.todayMarker, m.gantt.topAxis, m.gantt.compact]).toEqual([false, true, false]);
		expect(gantt("todayMarker stroke-width:5px\nA : a, 2024-01-01, 1d").gantt.todayMarker).toBe(true);
		expect(gantt("displayMode compact\nA : a, 2024-01-01, 1d").gantt.compact).toBe(true);
		const fm = parseMermaid("---\ndisplayMode: compact\n---\ngantt\nA : a, 2024-01-01, 1d") as GanttDiagramModel;
		expect(fm.gantt.compact).toBe(true);
	});

	it("click href sets the task link; call is ignored; javascript: is rejected", () => {
		const m = gantt('A : a, 2024-01-01, 1d\nB : b, 2024-01-02, 1d\nclick a href "https://example.com/a"\nclick b call doIt()\nclick a href "javascript:alert(1)"');
		const t = byId(m);
		expect(t.get("a")?.link).toBe("https://example.com/a");
		expect(t.get("a")?.name.link).toBe("https://example.com/a");
		expect(m.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(["INTERACTION_IGNORED", "LINK_REJECTED"]));
	});

	it("titles and accessibility statements", () => {
		const m = gantt("title Plan\naccTitle: A\naccDescr: B\nA : a, 2024-01-01, 1d");
		expect([m.title, m.accTitle, m.accDescr]).toEqual(["Plan", "A", "B"]);
	});

	it("a chart without tasks is EMPTY_DIAGRAM", () => {
		expect(fails("title Nothing").code).toBe("EMPTY_DIAGRAM");
	});
});

describe("limits", () => {
	it("501 tasks fail while parsing", () => {
		const body = ["A : a, 2024-01-01, 1d", ...Array.from({ length: 500 }, (_, i) => `T${i} : 1d`)].join("\n");
		const e = fails(body);
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.line).toBe(502);
		expect(fails(body, CLOUD_LIMITS).code).toBe("LIMIT_EXCEEDED");
	});

	it("a span over 50 years is LIMIT_EXCEEDED", () => {
		const e = fails("A : a, 2000-01-01, 1d\nB : b, 2051-02-01, 1d");
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.message).toMatch(/spans 51 years/);
	});
});

describe("axisFormat", () => {
	const t = Date.UTC(2024, 2, 5, 14, 7, 9, 45);
	it.each([
		["%Y-%m-%d", "2024-03-05"],
		["%y %B %b", "24 March Mar"],
		["%e|%d", " 5|05"],
		["%-d %a %A", "5 Tue Tuesday"],
		["%H:%M:%S.%L", "14:07:09.045"],
		["%I %p", "02 PM"],
		["%j", "065"],
		["%U %W", "09 10"],
		["100%%", "100%"],
	])("%s", (fmt, want) => {
		validateAxisFormat(fmt);
		expect(formatAxis(t, fmt)).toBe(want);
	});
});

describe("fixture", () => {
	it("gantt-full.mmd", () => {
		const m = parseMermaid(fixture("gantt-full.mmd")) as GanttDiagramModel;
		expect(m.title).toBe("Release plan");
		expect(m.gantt.compact).toBe(true);
		expect(m.gantt.sections.map((s) => s.name)).toEqual(["Design", "Build", "Release"]);
		const t = byId(m);
		expect(iso(t.get("dev3")?.startMs as number)).toBe("2024-02-12T00:00");
		expect(t.get("dev1")?.link).toBe("https://example.com/backend");
		expect(m.warnings).toEqual([]);
	});
});
