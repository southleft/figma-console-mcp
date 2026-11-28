/**
 * Gantt layout (spec §13.7): a linear UTC time scale, ticks, one row per
 * task (or first-fit packed rows in compact mode), section bands, bars,
 * milestones, the today / vert markers, excluded-day shading and optional
 * dependency arrows.
 *
 * The scale and ticks depend only on the model and options (tick spacing is
 * judged with the estimator), so the measure pass can list the exact tick
 * labels before anything is measured, and the layout asks for the same keys.
 */

import { DiagramError, WarningSink } from "../errors.js";
import { edgeKey, extraKey, nodeKey } from "../ids.js";
import { formatCount, type DiagramLimits } from "../limits.js";
import { DAY_MS, dayNumber, formatAxis, HOUR_MS, isExcludedDay, MINUTE_MS, type ExcludeRules } from "../mermaid/gantt-dates.js";
import { ganttTasks } from "../mermaid/gantt.js";
import type { GanttModel, GanttTask } from "../model.js";
import type { ConnectorElement, Run, ShapeElement, TextElement, RectElement } from "../plan.js";
import { FIXED_SIZES } from "../shape-metrics.js";
import { estimateSize } from "../text-estimate.js";
import { pickTextColor, themePaint, toHex, type ResolvedStyle, type ThemeRole } from "../style.js";
import { LAYER, translateItems, unionOf, type DrawItem, type Drawing } from "./drawing.js";
import { ROOT_PADDING } from "./graph-layout.js";
import { fontRuns, makeRequest, requestForLabel, type TextRequest, type TextSizer } from "./text-requests.js";
import type { Rect, Size } from "./types.js";

export const GANTT = {
	rowH: 40,
	barH: FIXED_SIZES.ganttBarHeight,
	labelColMax: 240,
	labelColPad: 32,
	sectionInset: 16,
	barFont: 13,
	axisFont: 12,
	sectionFont: 14,
	sectionWrap: 220,
	minBarW: 4,
	labelGap: 8,
	insidePad: 16,
	axisGap: 6,
	axisH: 28,
	chartMinW: 600,
	chartMaxW: 4000,
	/** Upper bound for an explicit pixelsPerDay, so geometry stays sane. */
	chartAbsMaxW: 100_000,
	autoPxPerDay: 2400,
	minPxPerDay: 2,
	maxPxPerDay: 160,
	tickLabelGap: 24,
	maxShadedRanges: 366,
	markerW: 2,
	packGap: 4,
} as const;

const COLORS = {
	bands: ["#FFFFFF", "#F9F9F9"],
	grid: "#E6E6E6",
	excluded: "#F5F5F5",
	today: "#FF7556",
	vert: "#FF9E42",
	dependency: "#757575",
	text: "#1E1E1E",
} as const;

export const DEFAULT_AXIS_FORMAT = "%Y-%m-%d";

type TickUnit = NonNullable<GanttModel["tickInterval"]>["unit"] | "year";
export interface TickInterval {
	n: number;
	unit: TickUnit;
}

/**
 * Automatic tick intervals, smallest first (§13.7 step 3). The sub-hour steps
 * extend the spec's list (1h…1y) so time-only charts spanning minutes still
 * get ticks.
 */
export const AUTO_INTERVALS: readonly TickInterval[] = [
	{ n: 1, unit: "minute" },
	{ n: 5, unit: "minute" },
	{ n: 15, unit: "minute" },
	{ n: 30, unit: "minute" },
	{ n: 1, unit: "hour" },
	{ n: 3, unit: "hour" },
	{ n: 6, unit: "hour" },
	{ n: 12, unit: "hour" },
	{ n: 1, unit: "day" },
	{ n: 2, unit: "day" },
	{ n: 1, unit: "week" },
	{ n: 2, unit: "week" },
	{ n: 1, unit: "month" },
	{ n: 3, unit: "month" },
	{ n: 6, unit: "month" },
	{ n: 1, unit: "year" },
];

const FIXED_MS: Partial<Record<TickUnit, number>> = {
	millisecond: 1,
	second: 1000,
	minute: MINUTE_MS,
	hour: HOUR_MS,
	day: DAY_MS,
	week: 7 * DAY_MS,
};

function approxMs(iv: TickInterval): number {
	if (iv.unit === "month") return iv.n * 30.44 * DAY_MS;
	if (iv.unit === "year") return iv.n * 365.25 * DAY_MS;
	return iv.n * (FIXED_MS[iv.unit] as number);
}

/** The first tick at or before `t`, aligned to the interval (weeks start on `weekday`). */
export function floorTick(t: number, iv: TickInterval, weekday: number): number {
	const d = new Date(t);
	switch (iv.unit) {
		case "year":
			return Date.UTC(d.getUTCFullYear() - (d.getUTCFullYear() % iv.n), 0, 1);
		case "month": {
			const m = d.getUTCMonth();
			return Date.UTC(d.getUTCFullYear(), m - (m % iv.n), 1);
		}
		case "week": {
			const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
			const back = (new Date(day).getUTCDay() - weekday + 7) % 7;
			return day - back * DAY_MS;
		}
		case "day": {
			const n = dayNumber(t);
			return (n - (((n % iv.n) + iv.n) % iv.n)) * DAY_MS;
		}
		default: {
			const step = approxMs(iv);
			return Math.floor(t / step) * step;
		}
	}
}

export function addTick(t: number, iv: TickInterval): number {
	if (iv.unit === "month" || iv.unit === "year") {
		const d = new Date(t);
		const months = iv.unit === "year" ? 12 * iv.n : iv.n;
		return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1);
	}
	return t + approxMs(iv);
}

/** Ticks from the first aligned tick inside the domain to its end; stops past `cap` (returns cap + 1 items). */
export function tickTimes(start: number, end: number, iv: TickInterval, weekday: number, cap: number): number[] {
	const out: number[] = [];
	let t = floorTick(start, iv, weekday);
	while (t < start) t = addTick(t, iv);
	while (t <= end && out.length <= cap) {
		out.push(t);
		t = addTick(t, iv);
	}
	return out;
}

export interface GanttScale {
	domainStart: number;
	domainEnd: number;
	spanDays: number;
	pxPerDay: number;
	chartW: number;
	interval: TickInterval;
	ticks: number[];
	tickLabels: string[];
	coarsened: boolean;
}

/** The domain end of a task: its end, or its start for milestones and vert markers (points). */
function taskEnd(t: GanttTask): number {
	return t.tags.milestone || t.tags.vert ? t.startMs : t.endMs;
}

export interface GanttScaleOptions {
	pixelsPerDay?: number;
	limits: DiagramLimits;
}

export function ganttScale(g: GanttModel, opts: GanttScaleOptions): GanttScale {
	const tasks = ganttTasks(g);
	let start = Infinity;
	let end = -Infinity;
	for (const t of tasks) {
		start = Math.min(start, t.startMs);
		end = Math.max(end, taskEnd(t));
	}
	if (!Number.isFinite(start)) {
		start = 0;
		end = DAY_MS;
	}
	if (end <= start) end = start + DAY_MS;
	const spanDays = (end - start) / DAY_MS;
	let pxPerDay: number;
	if (opts.pixelsPerDay !== undefined) {
		pxPerDay = Math.min(opts.pixelsPerDay, GANTT.chartAbsMaxW / spanDays);
	} else {
		pxPerDay = Math.min(GANTT.maxPxPerDay, Math.max(GANTT.minPxPerDay, GANTT.autoPxPerDay / spanDays));
		const w = spanDays * pxPerDay;
		if (w < GANTT.chartMinW) pxPerDay = GANTT.chartMinW / spanDays;
		else if (w > GANTT.chartMaxW) pxPerDay = GANTT.chartMaxW / spanDays;
	}
	const chartW = spanDays * pxPerDay;
	const fmt = g.axisFormat ?? DEFAULT_AXIS_FORMAT;
	const cap = opts.limits.MAX_TICKS;
	let interval: TickInterval;
	let ticks: number[];
	let coarsened = false;
	if (g.tickInterval) {
		interval = { n: g.tickInterval.n, unit: g.tickInterval.unit };
		ticks = tickTimes(start, end, interval, g.weekday, cap);
		if (ticks.length > cap) {
			throw new DiagramError({
				code: "LIMIT_EXCEEDED",
				message: `tickInterval ${interval.n}${interval.unit} gives more than ${formatCount(cap)} ticks across this chart; the limit is ${formatCount(cap)}. Use a coarser interval.`,
				details: { limit: "ticks", value: ticks.length, max: cap },
			});
		}
	} else {
		const sample = estimateSize(formatAxis(start, fmt), { fontSize: GANTT.axisFont, font: "medium", wrapWidth: 0 }).w;
		const want = sample + GANTT.tickLabelGap;
		let k = AUTO_INTERVALS.findIndex((iv) => (approxMs(iv) / DAY_MS) * pxPerDay >= want);
		if (k < 0) k = AUTO_INTERVALS.length - 1;
		interval = AUTO_INTERVALS[k];
		ticks = tickTimes(start, end, interval, g.weekday, cap);
		while (ticks.length > cap && k < AUTO_INTERVALS.length - 1) {
			coarsened = true;
			interval = AUTO_INTERVALS[++k];
			ticks = tickTimes(start, end, interval, g.weekday, cap);
		}
		if (ticks.length > cap) ticks = ticks.slice(0, cap);
	}
	return { domainStart: start, domainEnd: end, spanDays, pxPerDay, chartW, interval, ticks, tickLabels: ticks.map((t) => formatAxis(t, fmt)), coarsened };
}

// ---------------------------------------------------------------------------
// Text requests
// ---------------------------------------------------------------------------

export function barLabelRequest(t: GanttTask): TextRequest {
	return requestForLabel(t.name, "medium", GANTT.barFont, 0);
}

export function sectionRequest(name: string): TextRequest {
	return makeRequest(name, "bold", GANTT.sectionFont, GANTT.sectionWrap);
}

export function tickRequest(label: string): TextRequest {
	return makeRequest(label, "regular", GANTT.axisFont, 0);
}

export function ganttTextRequests(g: GanttModel, opts: GanttScaleOptions): TextRequest[] {
	const seen = new Map<string, TextRequest>();
	const add = (r: TextRequest) => {
		if (r.text && !seen.has(r.key)) seen.set(r.key, r);
	};
	for (const s of g.sections) {
		if (s.name) add(sectionRequest(s.name));
		for (const t of s.tasks) add(barLabelRequest(t));
	}
	for (const l of ganttScale(g, opts).tickLabels) add(tickRequest(l));
	return [...seen.values()];
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

export interface GanttLayoutOptions extends GanttScaleOptions {
	showDependencies?: boolean;
	/** UTC ms of "today" (gantt.today or the injected clock). */
	todayMs?: number;
	container?: "section" | "none";
	hasTitle?: boolean;
	warnings?: WarningSink;
}

export interface GanttLayout extends Drawing {
	kind: "gantt";
	scale: GanttScale;
	/** Chart area (time axis x range, rows y range) after the final shift. */
	chart: Rect;
	/** Bar / milestone / vert rect per task id. */
	bars: Map<string, Rect>;
	/** Row index of each drawn task within its section, and its section. */
	rows: Map<string, { section: number; row: number }>;
	/** Where each bar's label went. */
	labelPlacement: Map<string, "inside" | "right" | "left">;
}

export function taskRole(t: GanttTask): ThemeRole {
	if (t.tags.crit) return t.tags.done ? "ganttCritDone" : "ganttCrit";
	if (t.tags.milestone) return "ganttMilestone";
	if (t.tags.active) return "ganttActive";
	if (t.tags.done) return "ganttDone";
	return "ganttTask";
}

function excludeRulesOf(g: GanttModel): ExcludeRules {
	const days = (list: readonly string[] | undefined) => new Set((list ?? []).map((iso) => dayNumber(Date.parse(iso))).filter((n) => Number.isFinite(n)));
	return { weekends: g.excludes.weekends, weekdays: [...g.excludes.weekdays], dates: days(g.excludes.dates), includes: days(g.includes), weekend: g.weekend };
}

function runsOf(t: GanttTask): Run[] | undefined {
	const fr = fontRuns(t.name.runs, "medium");
	return fr ? fr.map((r) => [r.start, r.end, r.font] as Run) : undefined;
}

export function layoutGantt(g: GanttModel, style: ResolvedStyle, sizer: TextSizer, opts: GanttLayoutOptions): GanttLayout {
	const warnings = opts.warnings ?? new WarningSink();
	const scale = ganttScale(g, opts);
	if (scale.coarsened) warnings.add("TICKS_COARSENED", { example: `${scale.interval.n} ${scale.interval.unit}` });
	const size = (r: TextRequest): Size => (r.text ? sizer(r) : { w: 0, h: 0 });
	const items: DrawItem[] = [];
	const push = (layer: number, el: DrawItem["el"], rect: Rect) => items.push({ layer, el, rect });

	const sectionSizes = g.sections.map((s) => (s.name ? size(sectionRequest(s.name)) : { w: 0, h: 0 }));
	const named = g.sections.some((s) => !!s.name);
	const labelCol = named ? Math.min(GANTT.labelColMax, Math.max(...sectionSizes.map((s) => s.w)) + GANTT.labelColPad) : 0;
	const x0 = labelCol;
	const xOf = (t: number) => x0 + ((t - scale.domainStart) / DAY_MS) * scale.pxPerDay;
	const chartRight = x0 + scale.chartW;

	const tasks = ganttTasks(g);
	const verts = tasks.filter((t) => t.tags.vert);
	const vertSizes = new Map(verts.map((t) => [t.id, size(barLabelRequest(t))]));
	const vertBand = verts.length ? Math.max(...[...vertSizes.values()].map((s) => s.h)) + GANTT.labelGap : 0;
	const tickSizes = scale.tickLabels.map((l) => size(tickRequest(l)));
	const tickH = tickSizes.length ? Math.max(...tickSizes.map((s) => s.h)) : 0;
	const axisTop = vertBand;
	const rowsTop = vertBand + (g.topAxis ? Math.max(GANTT.axisH, tickH + 2 * GANTT.axisGap) : 0);

	// Label placement and row packing.
	const labelSizes = new Map<string, Size>();
	const placement = new Map<string, "inside" | "right" | "left">();
	interface Slot {
		t: GanttTask;
		xs: number;
		xe: number;
		occ: [number, number];
	}
	const slots = new Map<string, Slot>();
	for (const t of tasks) {
		if (t.tags.vert) continue;
		const ls = size(barLabelRequest(t));
		labelSizes.set(t.id, ls);
		if (t.tags.milestone) {
			const cx = xOf(t.startMs);
			const half = FIXED_SIZES.milestone.w / 2;
			const right = cx + half + GANTT.labelGap + ls.w > chartRight && cx - half - GANTT.labelGap - ls.w >= 0 ? "left" : "right";
			placement.set(t.id, right);
			const occ: [number, number] = right === "right" ? [cx - half, cx + half + (ls.w ? GANTT.labelGap + ls.w : 0)] : [cx - half - GANTT.labelGap - ls.w, cx + half];
			slots.set(t.id, { t, xs: cx - half, xe: cx + half, occ });
			continue;
		}
		const xs = xOf(t.startMs);
		// Drawn to the render end (Mermaid's renderEndTime): not across the excluded days that trail it.
		const xe = Math.max(xOf(t.renderEndMs ?? t.endMs), xs + GANTT.minBarW);
		let where: "inside" | "right" | "left" = "inside";
		if (ls.w > 0 && ls.w + GANTT.insidePad > xe - xs) where = xe + GANTT.labelGap + ls.w > chartRight ? "left" : "right";
		placement.set(t.id, where);
		const occ: [number, number] = where === "right" ? [xs, xe + GANTT.labelGap + ls.w] : where === "left" ? [xs - GANTT.labelGap - ls.w, xe] : [xs, xe];
		slots.set(t.id, { t, xs, xe, occ });
	}
	const rows = new Map<string, { section: number; row: number }>();
	const sectionRows: number[] = [];
	g.sections.forEach((s, si) => {
		const lanes: Array<Array<[number, number]>> = [];
		for (const t of s.tasks) {
			const slot = slots.get(t.id);
			if (!slot) continue;
			let row = lanes.length;
			if (g.compact) {
				row = lanes.findIndex((lane) => lane.every(([a, b]) => slot.occ[1] + GANTT.packGap <= a || slot.occ[0] >= b + GANTT.packGap));
				if (row < 0) row = lanes.length;
			}
			if (!lanes[row]) lanes[row] = [];
			lanes[row].push(slot.occ);
			rows.set(t.id, { section: si, row });
		}
		sectionRows.push(lanes.length);
	});
	const chartH = sectionRows.reduce((a, b) => a + b, 0) * GANTT.rowH;
	const fullLeft = 0;

	// Section bands and labels (layer 2), excluded days (layer 2, above bands).
	let y = rowsTop;
	const sectionTop: number[] = [];
	g.sections.forEach((s, si) => {
		sectionTop.push(y);
		const h = sectionRows[si] * GANTT.rowH;
		if (h > 0) {
			const r: Rect = { x: fullLeft, y: Math.round(y), w: Math.round(chartRight - fullLeft), h };
			push(LAYER.background, { t: "rect", key: extraKey("band", si), parent: null, x: r.x, y: r.y, w: r.w, h: r.h, fill: COLORS.bands[si % 2], locked: true, name: s.name ? `section: ${s.name}`.slice(0, 200) : "section" } as RectElement, r);
			if (s.name) {
				const ls = sectionSizes[si];
				const lr = { x: GANTT.sectionInset, y: Math.round(y + (h - ls.h) / 2), w: Math.ceil(ls.w), h: Math.ceil(ls.h) };
				push(LAYER.texts, { t: "text", key: extraKey("seclabel", si), parent: null, x: lr.x, y: lr.y, w: lr.w, text: s.name, fontSize: GANTT.sectionFont, font: "bold", color: COLORS.text } as TextElement, lr);
			}
		}
		y += h;
	});
	const chartTop = rowsTop;
	const chartBottom = rowsTop + chartH;

	const rules = excludeRulesOf(g);
	const anyExclude = rules.weekends || rules.weekdays.length > 0 || rules.dates.size > 0;
	if (anyExclude && chartH > 0) {
		const ranges: Array<[number, number]> = [];
		const first = dayNumber(scale.domainStart);
		const last = dayNumber(scale.domainEnd);
		for (let d = first; d <= last; d++) {
			if (!isExcludedDay(d * DAY_MS, rules)) continue;
			const prev = ranges[ranges.length - 1];
			if (prev && prev[1] === d) prev[1] = d + 1;
			else ranges.push([d, d + 1]);
			if (ranges.length > GANTT.maxShadedRanges) break;
		}
		if (ranges.length > GANTT.maxShadedRanges) {
			warnings.add("EXCLUDES_NOT_SHADED", { example: `more than ${GANTT.maxShadedRanges} excluded ranges` });
		} else {
			ranges.forEach(([a, b], i) => {
				const xa = xOf(Math.max(a * DAY_MS, scale.domainStart));
				const xb = xOf(Math.min(b * DAY_MS, scale.domainEnd));
				if (xb - xa < 1) return;
				const r: Rect = { x: Math.round(xa), y: Math.round(chartTop), w: Math.max(1, Math.round(xb - xa)), h: Math.round(chartH) };
				push(LAYER.background + 0.1, { t: "rect", key: extraKey("excl", i), parent: null, x: r.x, y: r.y, w: r.w, h: r.h, fill: COLORS.excluded, locked: true, name: "excluded days" } as RectElement, r);
			});
		}
	}

	// Grid lines (1 px rects) and tick labels.
	scale.ticks.forEach((t, i) => {
		const x = Math.round(xOf(t));
		if (chartH > 0) {
			const r: Rect = { x, y: Math.round(chartTop), w: 1, h: Math.round(chartH) };
			push(LAYER.grid, { t: "rect", key: extraKey("grid", i), parent: null, x: r.x, y: r.y, w: 1, h: r.h, fill: COLORS.grid, locked: true, name: "grid" } as RectElement, r);
		}
		const s = tickSizes[i];
		if (!s.w) return;
		const ty = g.topAxis ? axisTop + GANTT.axisGap : chartBottom + GANTT.axisGap;
		const lr = { x: Math.round(x - s.w / 2), y: Math.round(ty), w: Math.ceil(s.w), h: Math.ceil(s.h) };
		push(LAYER.texts, { t: "text", key: extraKey("tick", i), parent: null, x: lr.x, y: lr.y, text: scale.tickLabels[i], fontSize: GANTT.axisFont, font: "regular", color: "#757575" } as TextElement, lr);
	});

	// Bars and milestones (shapes), with labels inside or beside.
	const bars = new Map<string, Rect>();
	for (const t of tasks) {
		const slot = slots.get(t.id);
		const rowInfo = rows.get(t.id);
		if (!slot || !rowInfo) continue;
		const rowY = sectionTop[rowInfo.section] + rowInfo.row * GANTT.rowH;
		const paint = themePaint(style.theme, taskRole(t), style.colorMode);
		const fill = paint.fill ? toHex(paint.fill) : null;
		const ls = labelSizes.get(t.id) as Size;
		const where = placement.get(t.id) as "inside" | "right" | "left";
		let r: Rect;
		let shape: ShapeElement;
		if (t.tags.milestone) {
			const m = FIXED_SIZES.milestone;
			r = { x: Math.round(xOf(t.startMs) - m.w / 2), y: Math.round(rowY + (GANTT.rowH - m.h) / 2), w: m.w, h: m.h };
			shape = { t: "shape", key: nodeKey(t.id), parent: null, x: r.x, y: r.y, w: r.w, h: r.h, shapeType: "DIAMOND", text: "", font: "medium", fontSize: GANTT.barFont, fill, stroke: paint.stroke ? toHex(paint.stroke) : null, sh: "diam" };
		} else {
			r = { x: Math.round(slot.xs), y: Math.round(rowY + (GANTT.rowH - GANTT.barH) / 2), w: Math.max(GANTT.minBarW, Math.round(slot.xe - slot.xs)), h: GANTT.barH };
			shape = { t: "shape", key: nodeKey(t.id), parent: null, x: r.x, y: r.y, w: r.w, h: r.h, shapeType: "SQUARE", text: "", font: "medium", fontSize: GANTT.barFont, fill, stroke: paint.stroke ? toHex(paint.stroke) : null, sh: "rect" };
			if (where === "inside" && t.name.text) {
				shape.text = t.name.text;
				shape.textColor = toHex(pickTextColor(paint.fill));
				const runs = runsOf(t);
				if (runs) shape.runs = runs;
				if (t.name.link) shape.link = t.name.link;
			}
		}
		bars.set(t.id, r);
		push(LAYER.shapes, shape, r);
		if (where !== "inside" && ls.w > 0) {
			const lx = where === "right" ? r.x + r.w + GANTT.labelGap : r.x - GANTT.labelGap - ls.w;
			const lr = { x: Math.round(lx), y: Math.round(rowY + (GANTT.rowH - ls.h) / 2), w: Math.ceil(ls.w), h: Math.ceil(ls.h) };
			const te: TextElement = { t: "text", key: extraKey("barlabel", t.id), parent: null, x: lr.x, y: lr.y, w: lr.w, text: t.name.text, fontSize: GANTT.barFont, font: "medium", color: COLORS.text };
			const runs = runsOf(t);
			if (runs) te.runs = runs;
			if (t.name.link) te.link = t.name.link;
			push(LAYER.texts, te, lr);
		}
	}

	// Markers: today and vert tasks (above the bars).
	if (g.todayMarker && opts.todayMs !== undefined && opts.todayMs >= scale.domainStart && opts.todayMs <= scale.domainEnd && chartH > 0) {
		const x = Math.round(xOf(opts.todayMs) - GANTT.markerW / 2);
		const r: Rect = { x, y: Math.round(chartTop), w: GANTT.markerW, h: Math.round(chartH) };
		push(LAYER.shapes + 0.5, { t: "rect", key: extraKey("today", 0), parent: null, x: r.x, y: r.y, w: r.w, h: r.h, fill: COLORS.today, locked: true, name: "today" } as RectElement, r);
	}
	for (const t of verts) {
		const x = Math.round(xOf(t.startMs) - GANTT.markerW / 2);
		const r: Rect = { x, y: Math.round(chartTop), w: GANTT.markerW, h: Math.max(1, Math.round(chartH)) };
		push(LAYER.shapes + 0.5, { t: "rect", key: nodeKey(t.id), parent: null, x: r.x, y: r.y, w: r.w, h: r.h, fill: COLORS.vert, name: `vert: ${t.name.text}`.slice(0, 200) } as RectElement, r);
		bars.set(t.id, r);
		const ls = vertSizes.get(t.id) as Size;
		if (ls.w > 0) {
			const lr = { x: Math.round(x + GANTT.markerW / 2 - ls.w / 2), y: 0, w: Math.ceil(ls.w), h: Math.ceil(ls.h) };
			push(LAYER.texts, { t: "text", key: extraKey("vertlabel", t.id), parent: null, x: lr.x, y: lr.y, w: lr.w, text: t.name.text, fontSize: GANTT.barFont, font: "medium", color: COLORS.text } as TextElement, lr);
		}
	}

	// Dependencies: predecessor RIGHT → dependent LEFT.
	if (opts.showDependencies) {
		let k = 0;
		for (const t of tasks) {
			const to = bars.get(t.id);
			if (!to || t.tags.vert) continue;
			for (const dep of t.deps) {
				const from = bars.get(dep);
				const depTask = tasks.find((x) => x.id === dep);
				if (!from || !depTask || depTask.tags.vert) continue;
				const el: ConnectorElement = {
					t: "connector",
					key: edgeKey(k++),
					parent: null,
					from: { key: nodeKey(dep), magnet: "RIGHT", at: [from.x + from.w, Math.round(from.y + from.h / 2)] },
					to: { key: nodeKey(t.id), magnet: "LEFT", at: [to.x, Math.round(to.y + to.h / 2)] },
					lineType: "ELBOWED",
					startCap: "NONE",
					endCap: "ARROW_LINES",
					stroke: COLORS.dependency,
					edgeMeta: { from: dep, to: t.id, line: "solid", minLength: 1 },
				};
				const x0d = Math.min(from.x + from.w, to.x);
				const y0d = Math.min(from.y, to.y);
				push(LAYER.connectors, el, { x: x0d, y: y0d, w: Math.abs(to.x - (from.x + from.w)), h: Math.max(from.y + from.h, to.y + to.h) - y0d });
			}
		}
	}

	// Shift so the content starts at the root padding.
	const top = opts.container === "none" && opts.hasTitle ? ROOT_PADDING.titledTop : ROOT_PADDING.top;
	const side = ROOT_PADDING.side;
	const content = unionOf(items.map((it) => it.rect)) ?? { x: 0, y: 0, w: 0, h: 0 };
	const dx = side - content.x;
	const dy = top - content.y;
	translateItems(items, dx, dy);
	for (const [id, r] of bars) bars.set(id, { x: r.x + Math.round(dx), y: r.y + Math.round(dy), w: r.w, h: r.h });
	return {
		kind: "gantt",
		size: { w: Math.round(content.w + 2 * side), h: Math.round(content.h + top + ROOT_PADDING.top) },
		padding: { side, top },
		items: items.map((it, i) => ({ it, i })).sort((a, b) => a.it.layer - b.it.layer || a.i - b.i).map((x) => x.it),
		scale,
		chart: { x: Math.round(x0 + dx), y: Math.round(chartTop + dy), w: Math.round(scale.chartW), h: Math.round(chartH) },
		bars,
		rows,
		labelPlacement: placement,
	};
}
