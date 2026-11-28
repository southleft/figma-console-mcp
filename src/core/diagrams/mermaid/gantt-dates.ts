/**
 * Gantt date handling (spec §9.8), UTC only: Mermaid's dateFormat tokens
 * (the dayjs subset it documents), durations, excluded days and the d3
 * strftime subset axisFormat uses.
 *
 * Nothing reads the server's time zone or clock, so the same source always
 * yields the same dates. A date with no year (time-only formats like HH:mm)
 * lands on 1970-01-01, which keeps time-only charts deterministic.
 */

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
export const MINUTE_MS = 60_000;

export const SUPPORTED_DATE_TOKENS = [
	"YYYY",
	"YY",
	"Q",
	"M",
	"MM",
	"MMM",
	"MMMM",
	"D",
	"DD",
	"Do",
	"H",
	"HH",
	"h",
	"hh",
	"m",
	"mm",
	"s",
	"ss",
	"SSS",
	"A",
	"a",
	"X",
	"x",
	"Z",
	"ZZ",
] as const;

/** dayjs tokens we don't implement: named in the error instead of being read as literal text. */
const UNSUPPORTED_DATE_TOKENS = ["dddd", "ddd", "dd", "d", "ww", "w", "WW", "W", "kk", "k", "gggg", "GGGG", "SS", "S", "E", "e", "LTS", "LT", "LLLL", "LLL", "LL", "L", "z"];

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTHS_SHORT = MONTHS.map((m) => m.slice(0, 3));
const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

export type DateToken = (typeof SUPPORTED_DATE_TOKENS)[number];
export type FormatPart = { token: DateToken } | { literal: string };

// Longest first so MMMM wins over MMM, and so on.
const TOKEN_ORDER: string[] = [...SUPPORTED_DATE_TOKENS, ...UNSUPPORTED_DATE_TOKENS].sort((a, b) => b.length - a.length);

export class DateFormatError extends Error {
	constructor(
		message: string,
		readonly token?: string,
	) {
		super(message);
	}
}

/**
 * Caps on one dateFormat. Real formats are far smaller (`YYYY-MM-DD HH:mm:ss.SSS ZZ` is 26 characters and 8
 * tokens); the caps reject formats no chart needs and bound the work each date costs. The stored source of a
 * gantt on the board is re-parsed on read and restyle, so this is also board data (§18).
 */
export const MAX_DATE_FORMAT_CHARS = 120;
export const MAX_DATE_FORMAT_TOKENS = 24;

/** Splits a dateFormat into tokens and literal text; throws DateFormatError on a dayjs token we don't support. */
export function tokenizeDateFormat(fmt: string): FormatPart[] {
	if (fmt.length > MAX_DATE_FORMAT_CHARS) {
		throw new DateFormatError(`dateFormat is ${fmt.length} characters long; at most ${MAX_DATE_FORMAT_CHARS} are allowed.`);
	}
	const parts: FormatPart[] = [];
	let tokenCount = 0;
	let lit = "";
	let i = 0;
	const flush = () => {
		if (lit) parts.push({ literal: lit });
		lit = "";
	};
	outer: while (i < fmt.length) {
		if (fmt[i] === "[") {
			const close = fmt.indexOf("]", i + 1);
			if (close > i) {
				lit += fmt.slice(i + 1, close);
				i = close + 1;
				continue;
			}
		}
		for (const t of TOKEN_ORDER) {
			if (!fmt.startsWith(t, i)) continue;
			if (UNSUPPORTED_DATE_TOKENS.includes(t)) {
				throw new DateFormatError(`dateFormat token '${t}' isn't supported. Supported: ${SUPPORTED_DATE_TOKENS.join(" ")}, plus literal separators and [escaped text].`, t);
			}
			flush();
			if (++tokenCount > MAX_DATE_FORMAT_TOKENS) {
				throw new DateFormatError(`dateFormat has more than ${MAX_DATE_FORMAT_TOKENS} date tokens (like YYYY, MM or HH); at most ${MAX_DATE_FORMAT_TOKENS} are allowed.`);
			}
			parts.push({ token: t as DateToken });
			i += t.length;
			continue outer;
		}
		lit += fmt[i];
		i++;
	}
	flush();
	return parts;
}

const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const TOKEN_RE: Record<DateToken, string> = {
	YYYY: "([+-]?\\d{4})",
	YY: "(\\d{2})",
	Q: "([1-4])",
	M: "(\\d{1,2})",
	MM: "(\\d{2})",
	MMM: `(${MONTHS_SHORT.join("|")})`,
	MMMM: `(${MONTHS.join("|")})`,
	D: "(\\d{1,2})",
	DD: "(\\d{2})",
	Do: "(\\d{1,2})(?:st|nd|rd|th)",
	H: "(\\d{1,2})",
	HH: "(\\d{2})",
	h: "(\\d{1,2})",
	hh: "(\\d{2})",
	m: "(\\d{1,2})",
	mm: "(\\d{2})",
	s: "(\\d{1,2})",
	ss: "(\\d{2})",
	SSS: "(\\d{3})",
	A: "(am|pm)",
	a: "(am|pm)",
	X: "(-?\\d{1,13}(?:\\.\\d{1,3})?)",
	x: "(-?\\d{1,16})",
	Z: "(Z|[+-]\\d{2}:\\d{2})",
	ZZ: "(Z|[+-]\\d{4})",
};

export interface DateParser {
	format: string;
	parse(s: string): number | null;
}

function daysInMonth(y: number, m: number): number {
	return new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
}

/**
 * A strict parser for one dateFormat (UTC). Throws DateFormatError for unsupported tokens.
 *
 * It reads the input left to right, each token taking the longest match its own pattern allows, the way
 * dayjs's customParseFormat (what Mermaid uses) does, and never goes back to try a shorter one. One regex
 * for the whole format would backtrack across adjacent variable-width tokens (`HmHm…` against a date that
 * doesn't match takes exponential time), so the work here is linear in the input whatever the format.
 */
export function dateParser(format: string): DateParser {
	const parts = tokenizeDateFormat(format.trim());
	const tokens: DateToken[] = [];
	// One sticky, case-insensitive pattern per part: a token's has exactly one capture group, a literal's none.
	const steps: Array<{ re: RegExp; token: boolean }> = [];
	for (const p of parts) {
		if ("literal" in p) steps.push({ re: new RegExp(reEscape(p.literal), "iy"), token: false });
		else {
			steps.push({ re: new RegExp(TOKEN_RE[p.token], "iy"), token: true });
			tokens.push(p.token);
		}
	}
	const match = (s: string): string[] | null => {
		const values: string[] = [];
		let pos = 0;
		for (const st of steps) {
			st.re.lastIndex = pos;
			const r = st.re.exec(s);
			if (!r) return null;
			if (st.token) values.push(r[1]);
			pos += r[0].length;
		}
		return pos === s.length ? values : null;
	};
	return {
		format,
		parse(input: string): number | null {
			const vals = match(input.trim());
			if (!vals) return null;
			// m[i + 1] is token i's text, as a single regex's capture groups were.
			const m = [""].concat(vals);
			let year = 1970;
			let month = 0;
			let monthSet = false;
			let quarter = -1;
			let day = 1;
			let hour = 0;
			let minute = 0;
			let second = 0;
			let ms = 0;
			let pm: boolean | null = null;
			let twelve = false;
			let offsetMin = 0;
			for (let i = 0; i < tokens.length; i++) {
				const v = m[i + 1];
				switch (tokens[i]) {
					case "X":
						return Math.round(Number(v) * 1000);
					case "x":
						return Number(v);
					case "YYYY":
						year = Number(v);
						break;
					case "YY": {
						const n = Number(v);
						year = n + (n > 68 ? 1900 : 2000);
						break;
					}
					case "Q":
						quarter = Number(v) - 1;
						break;
					case "M":
					case "MM":
						month = Number(v) - 1;
						monthSet = true;
						break;
					case "MMM":
						month = MONTHS_SHORT.indexOf(v.toLowerCase());
						monthSet = true;
						break;
					case "MMMM":
						month = MONTHS.indexOf(v.toLowerCase());
						monthSet = true;
						break;
					case "D":
					case "DD":
					case "Do":
						day = Number(v);
						break;
					case "H":
					case "HH":
						hour = Number(v);
						break;
					case "h":
					case "hh":
						hour = Number(v);
						twelve = true;
						break;
					case "m":
					case "mm":
						minute = Number(v);
						break;
					case "s":
					case "ss":
						second = Number(v);
						break;
					case "SSS":
						ms = Number(v);
						break;
					case "A":
					case "a":
						pm = v.toLowerCase() === "pm";
						break;
					case "Z":
					case "ZZ": {
						if (v.toUpperCase() === "Z") break;
						const sign = v[0] === "-" ? -1 : 1;
						const digits = v.replace(/[^0-9]/g, "");
						offsetMin = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)));
						break;
					}
				}
			}
			if (!monthSet && quarter >= 0) month = quarter * 3;
			if (twelve) {
				if (hour < 1 || hour > 12) return null;
				if (pm !== null) hour = (hour % 12) + (pm ? 12 : 0);
			} else if (pm === true && hour < 12) hour += 12;
			if (month < 0 || month > 11 || day < 1 || day > daysInMonth(year, month)) return null;
			if (hour > 23 || minute > 59 || second > 59) return null;
			const t = Date.UTC(year, month, day, hour, minute, second, ms);
			// Date.UTC maps years 0–99 to 1900–1999; set the year explicitly.
			const d = new Date(t);
			if (year >= 0 && year < 100) d.setUTCFullYear(year);
			return d.getTime() - offsetMin * MINUTE_MS;
		},
	};
}

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?(Z)?$/;

/**
 * The fallback Mermaid applies when a date doesn't match dateFormat (it hands
 * the text to `new Date`), restricted to ISO forms and read as UTC so the
 * result never depends on the server's time zone.
 */
export function parseIsoUtc(s: string): number | null {
	const m = ISO_RE.exec(s.trim());
	if (!m) return null;
	const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
	if (mo < 0 || mo > 11 || d < 1 || d > daysInMonth(y, mo)) return null;
	const h = m[4] ? Number(m[4]) : 0;
	const mi = m[5] ? Number(m[5]) : 0;
	const se = m[6] ? Number(m[6]) : 0;
	if (h > 23 || mi > 59 || se > 59) return null;
	return Date.UTC(y, mo, d, h, mi, se, m[7] ? Number(m[7].padEnd(3, "0")) : 0);
}

export const DURATION_UNITS = ["ms", "s", "m", "h", "d", "w"] as const;
const DURATION_RE = /^(\d+(?:\.\d+)?)(ms|s|m|h|d|w)$/;
const UNIT_MS: Record<(typeof DURATION_UNITS)[number], number> = { ms: 1, s: 1000, m: MINUTE_MS, h: HOUR_MS, d: DAY_MS, w: 7 * DAY_MS };

/** `3d`, `1.5h`, `250ms` → milliseconds; null when it isn't a duration; "badUnit" when the number is fine but the unit isn't. */
export function parseDuration(s: string): number | null | "badUnit" {
	const t = s.trim();
	const m = DURATION_RE.exec(t);
	if (m) return Math.round(Number(m[1]) * UNIT_MS[m[2] as keyof typeof UNIT_MS]);
	if (/^\d+(?:\.\d+)?[A-Za-z]+$/.test(t)) return "badUnit";
	return null;
}

export function weekdayIndex(name: string): number {
	return DAYS.indexOf(name.toLowerCase());
}

export const WEEKDAY_NAMES: readonly string[] = DAYS;

export interface ExcludeRules {
	weekends: boolean;
	/** getUTCDay() numbers (0 = Sunday). */
	weekdays: number[];
	/** UTC day numbers (ms / DAY_MS, floored). */
	dates: Set<number>;
	/** UTC day numbers that are never excluded. */
	includes: Set<number>;
	weekend: "saturday" | "friday";
}

export function dayNumber(ms: number): number {
	return Math.floor(ms / DAY_MS);
}

export function isExcludedDay(ms: number, rules: ExcludeRules): boolean {
	const day = dayNumber(ms);
	if (rules.includes.has(day)) return false;
	const dow = new Date(ms).getUTCDay();
	if (rules.weekends) {
		const first = rules.weekend === "friday" ? 5 : 6;
		if (dow === first || dow === (first + 1) % 7) return true;
	}
	if (rules.weekdays.includes(dow)) return true;
	return rules.dates.has(day);
}

/** Every weekday excluded: no duration-based task could ever end. */
export function excludesEveryDay(rules: ExcludeRules): boolean {
	for (let dow = 0; dow < 7; dow++) {
		const weekend = rules.weekends && (rules.weekend === "friday" ? dow === 5 || dow === 6 : dow === 6 || dow === 0);
		if (!weekend && !rules.weekdays.includes(dow)) return false;
	}
	return true;
}

export class StepLimitError extends Error {
	constructor(readonly scope: "task" | "chart") {
		super(scope);
	}
}

/**
 * Pushes a duration-based end past excluded days, one day at a time, the way
 * Mermaid's fixTaskDates does (it checks the days after the start up to the
 * moving end). `budget.steps` is shared by the whole chart.
 *
 * Returns the pushed `end` (what `after` dependencies and the scale use) and
 * `renderEnd`, where the bar is drawn to: Mermaid's renderEndTime, the end as
 * it stood before the excluded days that trail it (a 5-day task from Monday
 * ends on Monday for dependencies but is drawn Monday to Friday).
 */
export function pushPastExcludes(
	startMs: number,
	endMs: number,
	rules: ExcludeRules,
	maxTaskSteps: number,
	budget: { steps: number; max: number },
): { end: number; renderEnd: number } {
	let cur = startMs + DAY_MS;
	let end = endMs;
	let renderEnd = endMs;
	let prevExcluded = false;
	let steps = 0;
	while (cur <= end) {
		// Mermaid: `if (!invalid) renderEndTime = endTime` before each day is checked.
		if (!prevExcluded) renderEnd = end;
		prevExcluded = isExcludedDay(cur, rules);
		if (prevExcluded) end += DAY_MS;
		cur += DAY_MS;
		steps++;
		budget.steps++;
		if (steps > maxTaskSteps) throw new StepLimitError("task");
		if (budget.steps > budget.max) throw new StepLimitError("chart");
	}
	return { end, renderEnd };
}

// ---------------------------------------------------------------------------
// axisFormat (d3 strftime subset)
// ---------------------------------------------------------------------------

export const AXIS_DIRECTIVES = ["Y", "y", "m", "B", "b", "d", "e", "a", "A", "H", "I", "M", "S", "L", "p", "j", "U", "W", "%"] as const;

export class AxisFormatError extends Error {}

/** Checks an axisFormat, throwing AxisFormatError for a directive outside the subset. */
export function validateAxisFormat(fmt: string): void {
	for (let i = 0; i < fmt.length; i++) {
		if (fmt[i] !== "%") continue;
		let c = fmt[i + 1];
		if (c === "-" || c === "_" || c === "0") c = fmt[i + 2] ?? "";
		if (!(AXIS_DIRECTIVES as readonly string[]).includes(c)) {
			throw new AxisFormatError(`axisFormat directive '%${c}' isn't supported. Supported: ${AXIS_DIRECTIVES.map((d) => `%${d}`).join(" ")}.`);
		}
		i += fmt[i + 1] === c ? 1 : 2;
	}
}

function pad(n: number, width: number, fill: string): string {
	const s = String(n);
	return s.length >= width ? s : fill.repeat(width - s.length) + s;
}

function weekOfYear(d: Date, mondayFirst: boolean): number {
	const start = Date.UTC(d.getUTCFullYear(), 0, 1);
	const yday = Math.floor((d.getTime() - start) / DAY_MS);
	const jan1 = new Date(start).getUTCDay();
	const firstDow = mondayFirst ? 1 : 0;
	const offset = (7 + firstDow - jan1) % 7;
	return Math.floor((yday - offset) / 7) + 1;
}

/** Formats a UTC time with the axisFormat subset (assumed validated). */
export function formatAxis(ms: number, fmt: string): string {
	const d = new Date(ms);
	let out = "";
	for (let i = 0; i < fmt.length; i++) {
		const ch = fmt[i];
		if (ch !== "%") {
			out += ch;
			continue;
		}
		let padMode: string | null = null;
		let c = fmt[i + 1] ?? "";
		if (c === "-" || c === "_" || c === "0") {
			padMode = c;
			c = fmt[i + 2] ?? "";
			i++;
		}
		i++;
		const num = (n: number, width: number, def = "0") => (padMode === "-" ? String(n) : pad(n, width, padMode === "_" ? " " : padMode === "0" ? "0" : def));
		switch (c) {
			case "Y":
				out += String(d.getUTCFullYear());
				break;
			case "y":
				out += num(d.getUTCFullYear() % 100, 2);
				break;
			case "m":
				out += num(d.getUTCMonth() + 1, 2);
				break;
			case "B":
				out += MONTHS[d.getUTCMonth()].replace(/^./, (x) => x.toUpperCase());
				break;
			case "b":
				out += MONTHS_SHORT[d.getUTCMonth()].replace(/^./, (x) => x.toUpperCase());
				break;
			case "d":
				out += num(d.getUTCDate(), 2);
				break;
			case "e":
				out += num(d.getUTCDate(), 2, " ");
				break;
			case "a":
				out += DAYS[d.getUTCDay()].slice(0, 3).replace(/^./, (x) => x.toUpperCase());
				break;
			case "A":
				out += DAYS[d.getUTCDay()].replace(/^./, (x) => x.toUpperCase());
				break;
			case "H":
				out += num(d.getUTCHours(), 2);
				break;
			case "I":
				out += num(d.getUTCHours() % 12 || 12, 2);
				break;
			case "M":
				out += num(d.getUTCMinutes(), 2);
				break;
			case "S":
				out += num(d.getUTCSeconds(), 2);
				break;
			case "L":
				out += num(d.getUTCMilliseconds(), 3);
				break;
			case "p":
				out += d.getUTCHours() < 12 ? "AM" : "PM";
				break;
			case "j":
				out += num(Math.floor((ms - Date.UTC(d.getUTCFullYear(), 0, 1)) / DAY_MS) + 1, 3);
				break;
			case "U":
				out += num(weekOfYear(d, false), 2);
				break;
			case "W":
				out += num(weekOfYear(d, true), 2);
				break;
			case "%":
				out += "%";
				break;
			default:
				out += `%${c}`;
		}
	}
	return out;
}

/** ISO date (UTC) for summaries and stored excludes. */
export function isoDate(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10);
}
