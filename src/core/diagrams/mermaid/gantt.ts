/**
 * Mermaid gantt parser → GanttModel (spec §9.8).
 *
 * Tasks are collected first with unresolved references, then resolved in a
 * topological order of their dependencies (`after`, `until`, and the
 * implicit "starts when the previous task ends"), so forward references work
 * and a cycle is reported in source terms instead of looping. Pushing ends
 * past excluded days is bounded per task and per chart, and an excludes set
 * that covers every weekday is rejected on its line.
 *
 * Everything is UTC (gantt-dates.ts).
 */

import { DiagramError, type WarningSink } from "../errors.js";
import { formatCount, LimitCounter, limitError, type DiagramLimits } from "../limits.js";
import type { GanttModel, GanttTask, RichText } from "../model.js";
import { decodeLabel, isAllowedLink } from "../rich-text.js";
import {
	DAY_MS,
	dateParser,
	DateFormatError,
	excludesEveryDay,
	isoDate,
	parseDuration,
	parseIsoUtc,
	pushPastExcludes,
	StepLimitError,
	validateAxisFormat,
	AxisFormatError,
	weekdayIndex,
	DURATION_UNITS,
	type DateParser,
	type ExcludeRules,
	dayNumber,
} from "./gantt-dates.js";
import { checkHeaderRest, LineCursor, parseAccStatement, splitStatements, type Statement } from "./lines.js";
import type { Preprocessed } from "./preprocess.js";
import { Scanner } from "./scanner.js";

export interface GanttResult {
	gantt: GanttModel;
	title?: string;
	accTitle?: string;
	accDescr?: string;
}

const TAGS = ["done", "active", "crit", "milestone", "vert"] as const;
type Tag = (typeof TAGS)[number];
export const TICK_INTERVAL_RE = /^([1-9][0-9]*)(millisecond|second|minute|hour|day|week|month)$/;

type StartRef = { kind: "date"; raw: string } | { kind: "after"; ids: string[] } | { kind: "prev" };
type EndRef = { kind: "date"; raw: string } | { kind: "duration"; ms: number } | { kind: "until"; ids: string[] };

interface RawTask {
	task: GanttTask;
	section: number;
	start: StartRef;
	end: EndRef;
	/** Index of the previous task in source order (for `prev` starts). */
	prev: number;
	line: number;
	/** Absolute offset of the task's metadata, for errors. */
	at: number;
}

const DEFAULT_DATE_FORMAT = "YYYY-MM-DD";

export class GanttParser {
	private readonly s: Scanner;
	private readonly counter: LimitCounter;
	private dateFormat = DEFAULT_DATE_FORMAT;
	private dateFormatLine = 0;
	private axisFormat?: string;
	private tickInterval?: GanttModel["tickInterval"];
	private excludeWords: Array<{ items: string[]; line: number; at: number }> = [];
	private includeWords: Array<{ items: string[]; line: number; at: number }> = [];
	private weekend: "saturday" | "friday" = "saturday";
	private weekday = 1;
	private todayMarker = true;
	private inclusiveEndDates = false;
	private topAxis = false;
	private compact = false;
	private readonly sections: Array<{ name: string; tasks: GanttTask[] }> = [];
	private readonly raw: RawTask[] = [];
	private readonly byId = new Map<string, RawTask>();
	private readonly clicks: Array<{ id: string; url?: string; call: boolean; line: number }> = [];
	private title?: string;
	private accTitle?: string;
	private accDescr?: string;

	constructor(
		private readonly pre: Preprocessed,
		private readonly limits: DiagramLimits,
		private readonly warnings: WarningSink,
	) {
		this.s = new Scanner(pre, pre.headerEnd);
		this.counter = new LimitCounter(limits);
		if (pre.displayMode !== undefined && pre.displayMode.trim().toLowerCase() === "compact") this.compact = true;
	}

	parse(): GanttResult {
		checkHeaderRest(this.s, this.pre);
		const statements = splitStatements(this.pre, false);
		for (let i = 1; i < statements.length; i++) {
			const c = LineCursor.of(this.s, statements[i]);
			if (c.eol()) continue;
			i = this.statement(c, statements, i);
		}
		if (this.raw.length === 0) throw new DiagramError({ code: "EMPTY_DIAGRAM", message: "The gantt chart has no tasks." });
		const rules = this.excludeRules();
		this.resolve(rules);
		this.applyClicks();
		const gantt: GanttModel = {
			dateFormat: this.dateFormat,
			excludes: { weekends: rules.weekends, weekdays: [...rules.weekdays], dates: [...rules.dates].sort((a, b) => a - b).map((d) => isoDate(d * DAY_MS)) },
			weekend: this.weekend,
			weekday: this.weekday,
			todayMarker: this.todayMarker,
			inclusiveEndDates: this.inclusiveEndDates,
			topAxis: this.topAxis,
			compact: this.compact,
			sections: this.sections.filter((s) => s.tasks.length > 0 || s.name !== ""),
		};
		if (rules.includes.size) gantt.includes = [...rules.includes].sort((a, b) => a - b).map((d) => isoDate(d * DAY_MS));
		if (this.axisFormat !== undefined) gantt.axisFormat = this.axisFormat;
		if (this.tickInterval) gantt.tickInterval = this.tickInterval;
		const out: GanttResult = { gantt };
		if (this.title !== undefined) out.title = this.title;
		if (this.accTitle !== undefined) out.accTitle = this.accTitle;
		if (this.accDescr !== undefined) out.accDescr = this.accDescr;
		return out;
	}

	// -----------------------------------------------------------------------
	// Statements
	// -----------------------------------------------------------------------

	private statement(c: LineCursor, statements: readonly Statement[], i: number): number {
		const word = c.word();
		const kw = word.toLowerCase();
		const isKw = (k: string) => kw === k.toLowerCase() && c.isWord(word);
		const restAfter = () => c.text.slice(c.pos + word.length).trim();
		const acc = parseAccStatement(c, statements, i, this.limits);
		if (acc) {
			if (acc.accTitle !== undefined) this.accTitle = acc.accTitle;
			if (acc.accDescr !== undefined) this.accDescr = acc.accDescr;
			return acc.consumed;
		}
		// A task line has a ':' and doesn't start with a keyword; keywords never carry one.
		if (kw === "title" && c.isWord(word)) {
			this.title = restAfter();
			return i;
		}
		if (isKw("dateFormat")) {
			const fmt = restAfter();
			if (!fmt) throw c.error(["a date format like YYYY-MM-DD"], c.text.length);
			try {
				dateParser(fmt);
			} catch (err) {
				if (err instanceof DateFormatError) throw c.errorMsg(`Line ${c.no}: ${err.message}`, c.pos + word.length + 1);
				throw err;
			}
			this.dateFormat = fmt;
			this.dateFormatLine = c.no;
			return i;
		}
		if (isKw("axisFormat")) {
			const fmt = restAfter();
			try {
				validateAxisFormat(fmt);
			} catch (err) {
				if (err instanceof AxisFormatError) throw c.errorMsg(`Line ${c.no}: ${err.message}`, c.pos + word.length + 1);
				throw err;
			}
			this.axisFormat = fmt;
			return i;
		}
		if (isKw("tickInterval")) {
			const v = restAfter();
			const m = TICK_INTERVAL_RE.exec(v);
			if (!m) throw c.errorMsg(`Line ${c.no}: tickInterval '${v}' must match ${TICK_INTERVAL_RE.source}, like 1day or 2week.`, c.pos + word.length + 1);
			this.tickInterval = { n: Number(m[1]), unit: m[2] as NonNullable<GanttModel["tickInterval"]>["unit"] };
			return i;
		}
		if (isKw("excludes") || isKw("includes")) {
			const at = c.pos + word.length + 1;
			const items = restAfter()
				.toLowerCase()
				.split(/[\s,]+/)
				.filter((x) => x.length > 0);
			(kw === "excludes" ? this.excludeWords : this.includeWords).push({ items, line: c.no, at: c.abs(at) });
			return i;
		}
		if (isKw("weekend")) {
			const v = restAfter().toLowerCase();
			if (v !== "friday" && v !== "saturday") throw c.errorMsg(`Line ${c.no}: weekend must be friday or saturday.`, c.pos + word.length + 1);
			this.weekend = v;
			return i;
		}
		if (isKw("weekday")) {
			const v = weekdayIndex(restAfter());
			if (v < 0) throw c.errorMsg(`Line ${c.no}: weekday must be a day name like monday.`, c.pos + word.length + 1);
			this.weekday = v;
			return i;
		}
		if (isKw("todayMarker")) {
			const v = restAfter();
			if (v.toLowerCase() === "off") this.todayMarker = false;
			else {
				// Anything else is a style string in Mermaid: the marker stays on, the style can't be applied.
				this.todayMarker = true;
				if (v && v.toLowerCase() !== "on") this.warnings.add("STYLE_IGNORED", { example: `todayMarker ${v.slice(0, 40)}`, line: c.no });
			}
			return i;
		}
		if (kw === "inclusiveenddates" && c.isWord(word)) {
			this.inclusiveEndDates = true;
			return i;
		}
		if (kw === "topaxis" && c.isWord(word)) {
			this.topAxis = true;
			return i;
		}
		if (isKw("displayMode")) {
			const v = restAfter().replace(/^:/, "").trim().toLowerCase();
			if (v === "compact") this.compact = true;
			return i;
		}
		if (isKw("section")) {
			const name = restAfter();
			this.sections.push({ name: this.decode(name, c.no, "section name").text, tasks: [] });
			return i;
		}
		if (isKw("click")) {
			this.parseClick(c, word);
			return i;
		}
		this.parseTask(c);
		return i;
	}

	private decode(raw: string, line: number, what: string, example?: string): RichText {
		return decodeLabel(raw, { source: "mermaid", maxLength: this.limits.MAX_NODE_LABEL, line, what, example, warnings: this.warnings, limits: this.limits });
	}

	private parseClick(c: LineCursor, word: string): void {
		c.eat(word);
		const idStart = c.pos;
		while (!c.eol() && c.peek() !== " " && c.peek() !== "\t") c.pos++;
		const id = c.text.slice(idStart, c.pos);
		if (!id) throw c.error(["a task id"]);
		const rest = c.rest();
		const href = /\bhref\s+"([^"]*)"/.exec(rest);
		const call = /\bcall\s+/.test(rest);
		if (!href && !call) throw c.errorMsg(`Line ${c.no}: click needs href "url" or call fn().`);
		this.clicks.push({ id, url: href ? href[1] : undefined, call, line: c.no });
	}

	private parseTask(c: LineCursor): void {
		const colon = c.text.indexOf(":", c.pos);
		if (colon < 0) throw c.error(["':' followed by task data (Task name : 2024-01-01, 3d)"], c.text.length);
		const name = c.text.slice(c.pos, colon).trim();
		if (!name) throw c.error(["a task name"]);
		this.counter.reserve("tasks", 1, c.no);
		const metaRaw = c.text.slice(colon + 1);
		const items = metaRaw.split(",").map((x) => x.trim());
		const tags: GanttTask["tags"] = { done: false, active: false, crit: false, milestone: false, vert: false };
		let k = 0;
		while (k < items.length && (TAGS as readonly string[]).includes(items[k])) {
			tags[items[k] as Tag] = true;
			k++;
		}
		const rest = items.slice(k);
		if (rest.length === 0 || (rest.length === 1 && rest[0] === "")) {
			throw c.error(["an end date or duration after the tags"], colon + 1 + metaRaw.length);
		}
		if (rest.length > 3) throw c.errorMsg(`Line ${c.no}: a task takes at most id, start and end after its tags; found ${rest.length} values.`, colon + 1);
		let explicitId: string | undefined;
		let startRaw: string | undefined;
		let endRaw: string;
		if (rest.length === 1) endRaw = rest[0];
		else if (rest.length === 2) {
			startRaw = rest[0];
			endRaw = rest[1];
		} else {
			explicitId = rest[0];
			startRaw = rest[1];
			endRaw = rest[2];
		}
		if (explicitId !== undefined) {
			if (!/^[^\s,:]+$/.test(explicitId)) throw c.errorMsg(`Line ${c.no}: task id '${explicitId}' can't contain spaces, ':' or ','.`, colon + 1);
			if (this.byId.has(explicitId)) {
				throw c.errorMsg(`Line ${c.no}: task id '${explicitId}' is already used on line ${(this.byId.get(explicitId) as RawTask).line}.`, colon + 1);
			}
		}
		const start: StartRef = startRaw === undefined ? { kind: "prev" } : this.startRef(startRaw);
		const end = this.endRef(endRaw, c, colon + 1);
		if (start.kind === "prev" && this.raw.length === 0) {
			throw c.errorMsg(`Line ${c.no}: the first task needs a start date, like '${name} : 2024-01-01, 3d'.`, colon + 1);
		}
		if (this.sections.length === 0) this.sections.push({ name: "", tasks: [] });
		const task: GanttTask = {
			id: explicitId ?? "",
			generatedId: explicitId === undefined,
			name: this.decode(name, c.no, "task name"),
			startMs: 0,
			endMs: 0,
			tags,
			deps: start.kind === "after" ? [...start.ids] : [],
			line: c.no,
		};
		const raw: RawTask = { task, section: this.sections.length - 1, start, end, prev: this.raw.length - 1, line: c.no, at: c.abs(colon + 1) };
		this.raw.push(raw);
		if (explicitId !== undefined) this.byId.set(explicitId, raw);
		this.sections[this.sections.length - 1].tasks.push(task);
	}

	private startRef(raw: string): StartRef {
		const m = /^after\s+(.+)$/i.exec(raw);
		if (m) return { kind: "after", ids: m[1].trim().split(/\s+/) };
		return { kind: "date", raw };
	}

	private endRef(raw: string, c: LineCursor, at: number): EndRef {
		const m = /^until\s+(.+)$/i.exec(raw);
		if (m) return { kind: "until", ids: m[1].trim().split(/\s+/) };
		const d = parseDuration(raw);
		if (d === "badUnit") throw c.errorMsg(`Line ${c.no}: '${raw}' isn't a valid duration. Units: ${DURATION_UNITS.join(", ")} (like 3d, 1.5h, 2w).`, at);
		if (d !== null) return { kind: "duration", ms: d };
		return { kind: "date", raw };
	}

	// -----------------------------------------------------------------------
	// Excludes
	// -----------------------------------------------------------------------

	private parseDateOrNull(raw: string, parser: DateParser): number | null {
		const v = parser.parse(raw);
		return v !== null ? v : parseIsoUtc(raw);
	}

	private excludeRules(): ExcludeRules {
		const parser = dateParser(this.dateFormat);
		const rules: ExcludeRules = { weekends: false, weekdays: [], dates: new Set(), includes: new Set(), weekend: this.weekend };
		const readDates = (list: Array<{ items: string[]; line: number; at: number }>, into: Set<number>, allowDays: boolean) => {
			for (const entry of list) {
				for (const item of entry.items) {
					if (allowDays && item === "weekends") {
						rules.weekends = true;
						continue;
					}
					const dow = weekdayIndex(item);
					if (allowDays && dow >= 0) {
						if (!rules.weekdays.includes(dow)) rules.weekdays.push(dow);
						continue;
					}
					const ms = this.parseDateOrNull(item, parser);
					if (ms === null) {
						throw this.s.errorMsg(
							`Line ${entry.line}: '${item}' isn't ${allowDays ? "weekends, a weekday name or " : ""}a date in dateFormat ${this.dateFormat}.`,
							entry.at,
						);
					}
					into.add(dayNumber(ms));
				}
			}
		};
		readDates(this.excludeWords, rules.dates, true);
		readDates(this.includeWords, rules.includes, false);
		if (this.excludeWords.length && excludesEveryDay(rules)) {
			const last = this.excludeWords[this.excludeWords.length - 1];
			throw new DiagramError({
				code: "MERMAID_PARSE_ERROR",
				message: `Line ${last.line}: excludes covers every day of the week, so no task could ever end.`,
				line: last.line,
				hint: "Remove a weekday from excludes.",
			});
		}
		return rules;
	}

	// -----------------------------------------------------------------------
	// Resolution
	// -----------------------------------------------------------------------

	private assignIds(): void {
		const used = new Set(this.byId.keys());
		let n = 0;
		for (const r of this.raw) {
			if (!r.task.generatedId) continue;
			let id: string;
			do id = `task${++n}`;
			while (used.has(id));
			used.add(id);
			r.task.id = id;
			this.byId.set(id, r);
		}
	}

	private ref(id: string, r: RawTask): RawTask {
		const t = this.byId.get(id);
		if (!t) {
			throw this.s.errorMsg(`Line ${r.line}: task '${r.task.id}' refers to '${id}', but no task has that id.`, r.at);
		}
		return t;
	}

	private resolve(rules: ExcludeRules): void {
		this.assignIds();
		const n = this.raw.length;
		const index = new Map<RawTask, number>(this.raw.map((r, i) => [r, i]));
		// deps[i]: tasks i waits for.
		const deps: number[][] = this.raw.map((r) => {
			const out: number[] = [];
			if (r.start.kind === "after") for (const id of r.start.ids) out.push(index.get(this.ref(id, r)) as number);
			if (r.start.kind === "prev") out.push(r.prev);
			if (r.end.kind === "until") for (const id of r.end.ids) out.push(index.get(this.ref(id, r)) as number);
			return out;
		});
		for (let i = 0; i < n; i++) {
			if (deps[i].includes(i)) {
				const r = this.raw[i];
				throw this.s.errorMsg(`Line ${r.line}: task '${r.task.id}' depends on itself through ${r.task.id} → ${r.task.id}.`, r.at);
			}
		}
		// Kahn's algorithm; ties resolve in source order (lowest index first).
		const indeg = deps.map((d) => new Set(d).size);
		const users: number[][] = this.raw.map(() => []);
		deps.forEach((d, i) => {
			for (const j of new Set(d)) users[j].push(i);
		});
		const ready: number[] = [];
		for (let i = 0; i < n; i++) if (indeg[i] === 0) ready.push(i);
		const order: number[] = [];
		while (ready.length) {
			let best = 0;
			for (let k = 1; k < ready.length; k++) if (ready[k] < ready[best]) best = k;
			const i = ready.splice(best, 1)[0];
			order.push(i);
			for (const u of users[i]) if (--indeg[u] === 0) ready.push(u);
		}
		if (order.length < n) this.cycleError(deps, new Set(order));

		const parser = this.dateFormatParser();
		const budget = { steps: 0, max: this.limits.MAX_EXCLUDE_STEPS };
		const hasExcludes = rules.weekends || rules.weekdays.length > 0 || rules.dates.size > 0;
		for (const i of order) {
			const r = this.raw[i];
			const t = r.task;
			switch (r.start.kind) {
				case "date":
					t.startMs = this.date(r.start.raw, parser, r);
					break;
				case "after": {
					let s = -Infinity;
					for (const id of r.start.ids) s = Math.max(s, this.ref(id, r).task.endMs);
					t.startMs = s;
					break;
				}
				case "prev":
					t.startMs = this.raw[r.prev].task.endMs;
					break;
			}
			switch (r.end.kind) {
				case "date": {
					let e = this.date(r.end.raw, parser, r);
					if (this.inclusiveEndDates) e += DAY_MS;
					t.endMs = e;
					break;
				}
				case "duration": {
					let e = t.startMs + r.end.ms;
					if (hasExcludes) {
						try {
							const pushed = pushPastExcludes(t.startMs, e, rules, this.limits.MAX_SPAN_DAYS, budget);
							e = pushed.end;
							if (pushed.renderEnd < pushed.end) t.renderEndMs = pushed.renderEnd;
						} catch (err) {
							if (!(err instanceof StepLimitError)) throw err;
							const chart = err.scope === "chart";
							throw limitError(
								this.limits,
								chart ? "excludeSteps" : "taskSpan",
								chart ? budget.steps : this.limits.MAX_SPAN_DAYS + 1,
								chart ? budget.max : this.limits.MAX_SPAN_DAYS,
								chart
									? `Line ${r.line}: skipping excluded days took over ${formatCount(budget.max)} steps across the chart.`
									: `Line ${r.line}: task '${t.id}' would span over ${this.limits.MAX_SPAN_YEARS} years once excluded days are skipped.`,
								r.line,
							);
						}
					}
					t.endMs = e;
					break;
				}
				case "until": {
					let e = Infinity;
					for (const id of r.end.ids) e = Math.min(e, this.ref(id, r).task.startMs);
					t.endMs = e;
					break;
				}
			}
			if (!Number.isFinite(t.startMs) || !Number.isFinite(t.endMs)) {
				throw this.s.errorMsg(`Line ${r.line}: task '${t.id}' has no resolvable dates.`, r.at);
			}
			if (t.endMs < t.startMs) t.endMs = t.startMs;
		}
		this.checkSpan();
	}

	private dateFormatParser(): DateParser {
		try {
			return dateParser(this.dateFormat);
		} catch (err) {
			// Validated when the statement was read; this only guards the default.
			throw new DiagramError({ code: "MERMAID_PARSE_ERROR", message: `Line ${this.dateFormatLine}: ${(err as Error).message}`, line: this.dateFormatLine });
		}
	}

	private date(raw: string, parser: DateParser, r: RawTask): number {
		const v = this.parseDateOrNull(raw, parser);
		if (v === null) {
			throw this.s.errorMsg(`Line ${r.line}: '${raw}' isn't a date in dateFormat ${this.dateFormat}, 'after <id>', or a duration like 3d.`, r.at);
		}
		return v;
	}

	private cycleError(deps: number[][], done: Set<number>): never {
		// Start from the first unresolved task in source order and walk its unresolved deps until one repeats.
		let start = 0;
		while (done.has(start)) start++;
		const path: number[] = [];
		const seenAt = new Map<number, number>();
		let cur = start;
		while (!seenAt.has(cur)) {
			seenAt.set(cur, path.length);
			path.push(cur);
			cur = deps[cur].find((d) => !done.has(d)) as number;
		}
		const cycle = path.slice(seenAt.get(cur));
		const first = this.raw[cycle[0]];
		const names = [...cycle, cycle[0]].map((i) => this.raw[i].task.id).join(" → ");
		throw this.s.errorMsg(`Line ${first.line}: task '${first.task.id}' depends on itself through ${names}.`, first.at);
	}

	private checkSpan(): void {
		if (!this.raw.length) return;
		let min = Infinity;
		let max = -Infinity;
		for (const r of this.raw) {
			min = Math.min(min, r.task.startMs);
			max = Math.max(max, r.task.tags.milestone ? r.task.startMs : r.task.endMs);
		}
		const maxMs = this.limits.MAX_SPAN_YEARS * 365.25 * DAY_MS;
		if (max - min > maxMs) {
			const years = Math.floor((max - min) / (365.25 * DAY_MS));
			throw limitError(
				this.limits,
				"spanYears",
				years,
				this.limits.MAX_SPAN_YEARS,
				`The chart spans ${years} years (${isoDate(min)} to ${isoDate(max)}); the limit is ${this.limits.MAX_SPAN_YEARS}.`,
			);
		}
	}

	private applyClicks(): void {
		for (const cl of this.clicks) {
			const r = this.byId.get(cl.id);
			if (!r) {
				this.warnings.add("INTERACTION_IGNORED", { example: `click ${cl.id}`, line: cl.line });
				continue;
			}
			if (cl.call) this.warnings.add("INTERACTION_IGNORED", { example: `click ${cl.id} call`, line: cl.line });
			if (cl.url === undefined) continue;
			if (!isAllowedLink(cl.url)) {
				this.warnings.add("LINK_REJECTED", { example: cl.id, line: cl.line });
				continue;
			}
			r.task.link = cl.url.trim();
			r.task.name = { ...r.task.name, link: cl.url.trim() };
		}
	}
}

export function parseGantt(pre: Preprocessed, limits: DiagramLimits, warnings: WarningSink): GanttResult {
	return new GanttParser(pre, limits, warnings).parse();
}

/** Every task in source order (sections flattened). */
export function ganttTasks(g: GanttModel): GanttTask[] {
	const out: GanttTask[] = [];
	for (const s of g.sections) out.push(...s.tasks);
	return out;
}
