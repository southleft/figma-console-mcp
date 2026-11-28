/**
 * Gantt layout (spec §13.7, §21.2 gantt-layout.test.ts).
 */

import { DiagramError, WarningSink } from "../../src/core/diagrams/errors";
import { GANTT, ganttScale, layoutGantt, type GanttLayout, type GanttLayoutOptions } from "../../src/core/diagrams/layout/gantt-layout";
import { estimateSizer } from "../../src/core/diagrams/layout/text-requests";
import type { Rect } from "../../src/core/diagrams/layout/types";
import { LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import type { GanttModel } from "../../src/core/diagrams/model";
import type { ConnectorElement, ShapeElement, TextElement } from "../../src/core/diagrams/plan";
import { resolveStyle } from "../../src/core/diagrams/style";
import { drawingFixture, drawingModel, drawingPlanFor } from "./script-helpers";

const DAY = 86_400_000;

function model(body: string): GanttModel {
	const m = drawingModel(`gantt\n${body}`);
	if (m.kind !== "gantt") throw new Error("not gantt");
	return m.gantt;
}

function lay(body: string, opts: Partial<GanttLayoutOptions> = {}): GanttLayout {
	return layoutGantt(model(body), resolveStyle(undefined, "gantt"), estimateSizer, { limits: LOCAL_LIMITS, ...opts });
}

const keyed = (l: GanttLayout, prefix: string) => l.items.filter((x) => x.el.key.startsWith(prefix));
const item = (l: GanttLayout, key: string) => {
	const it = l.items.find((x) => x.el.key === key);
	if (!it) throw new Error(`no ${key}`);
	return it;
};
const bar = (l: GanttLayout, id: string) => l.bars.get(id) as Rect;

describe("scale", () => {
	it("is linear: bar x and width follow the dates", () => {
		const l = lay("A : a, 2024-01-01, 2d\nB : b, 2024-01-03, 4d\nC : c, 2024-01-07, 1d");
		const ppd = l.scale.pxPerDay;
		expect(bar(l, "b").x - bar(l, "a").x).toBe(Math.round(2 * ppd));
		expect(bar(l, "b").w / bar(l, "a").w).toBeCloseTo(2, 1);
		expect(bar(l, "a").x).toBe(l.chart.x);
		expect(l.scale.chartW).toBeGreaterThanOrEqual(GANTT.chartMinW);
		expect(l.scale.chartW).toBeLessThanOrEqual(GANTT.chartMaxW);
	});

	it("honors an explicit pixelsPerDay", () => {
		const l = lay("A : a, 2024-01-01, 10d", { pixelsPerDay: 7 });
		expect(l.scale.pxPerDay).toBe(7);
		expect(bar(l, "a").w).toBe(70);
	});

	it.each([
		["1 day", "dateFormat YYYY-MM-DD HH:mm\nA : a, 2024-01-01 00:00, 24h", ["hour", "minute"]],
		["2 weeks", "A : a, 2024-01-01, 14d", ["day"]],
		["6 months", "A : a, 2024-01-01, 182d", ["week", "month"]],
		["5 years", "A : a, 2020-01-01, 1826d", ["month", "year"]],
	])("picks a tick interval for a %s span", (_name, body, units) => {
		const s = ganttScale(model(body), { limits: LOCAL_LIMITS });
		expect(units).toContain(s.interval.unit);
		expect(s.ticks.length).toBeGreaterThan(1);
		// Labels never collide: spacing covers the label plus 24 px.
		const spacing = ((s.ticks[1] - s.ticks[0]) / DAY) * s.pxPerDay;
		const widest = Math.max(...s.tickLabels.map((t) => estimateSizer({ key: t, text: t, font: "regular", fontSize: 12, wrapWidth: 0 }).w));
		expect(spacing).toBeGreaterThanOrEqual(widest + 24 - 8);
	});

	it("aligns ticks: weeks on the weekday, months on day 1", () => {
		const w = ganttScale(model("tickInterval 1week\nA : a, 2024-01-03, 30d"), { limits: LOCAL_LIMITS });
		expect(w.ticks.every((t) => new Date(t).getUTCDay() === 1)).toBe(true);
		const m = ganttScale(model("tickInterval 1month\nA : a, 2024-01-03, 120d"), { limits: LOCAL_LIMITS });
		expect(m.ticks.every((t) => new Date(t).getUTCDate() === 1)).toBe(true);
		const sun = ganttScale(model("weekday sunday\ntickInterval 1week\nA : a, 2024-01-03, 30d"), { limits: LOCAL_LIMITS });
		expect(sun.ticks.every((t) => new Date(t).getUTCDay() === 0)).toBe(true);
	});

	it("formats tick labels with axisFormat, or %Y-%m-%d by default", () => {
		const d = ganttScale(model("tickInterval 1day\nA : a, 2024-01-01, 3d"), { limits: LOCAL_LIMITS });
		expect(d.tickLabels.slice(0, 2)).toEqual(["2024-01-01", "2024-01-02"]);
		const f = ganttScale(model("axisFormat %b %e\ntickInterval 1day\nA : a, 2024-01-01, 3d"), { limits: LOCAL_LIMITS });
		expect(f.tickLabels[0]).toBe("Jan  1");
	});

	it("an explicit tickInterval past 400 ticks is an error; an automatic one coarsens with TICKS_COARSENED", () => {
		expect(() => ganttScale(model("tickInterval 1day\nA : a, 2020-01-01, 800d"), { limits: LOCAL_LIMITS })).toThrow(DiagramError);
		const warnings = new WarningSink();
		const l = lay("dateFormat YYYY-MM-DD HH:mm\nA : a, 2020-01-01 00:00, 3000d", { pixelsPerDay: 33, warnings });
		expect(l.scale.ticks.length).toBeLessThanOrEqual(400);
		expect(l.scale.coarsened).toBe(true);
		expect(warnings.has("TICKS_COARSENED")).toBe(true);
	});
});

describe("bars and labels", () => {
	it("puts the label inside when it fits, else right of the bar, else left near the right edge", () => {
		const l = lay("A long task name : a, 2024-01-01, 20d\nKickoff meeting with everyone : b, 2024-01-01, 1d\nLate task with a long name : c, 2024-01-20, 1d");
		expect(l.labelPlacement.get("a")).toBe("inside");
		expect((item(l, "n:a").el as ShapeElement).text).toBe("A long task name");
		expect(l.labelPlacement.get("b")).toBe("right");
		const right = item(l, "x:barlabel:b").rect;
		expect(right.x).toBe(bar(l, "b").x + bar(l, "b").w + GANTT.labelGap);
		expect(l.labelPlacement.get("c")).toBe("left");
		const left = item(l, "x:barlabel:c").rect;
		expect(left.x + left.w).toBeLessThanOrEqual(bar(l, "c").x - GANTT.labelGap + 1);
		expect((item(l, "n:c").el as ShapeElement).text).toBe("");
	});

	it("draws a bar to Mermaid's render end, not across the excluded days that trail it; dependencies still use the pushed end", () => {
		// 2024-01-01 is a Monday: 5 working days end on Friday for the bar, but 'after a1' starts on Monday the 8th.
		const l = lay("excludes weekends\nT1 :a1, 2024-01-01, 5d\nT2 :a2, after a1, 1d", { pixelsPerDay: 10 });
		const a1 = bar(l, "a1");
		const a2 = bar(l, "a2");
		expect(a1.w).toBe(5 * 10);
		expect(a2.x).toBeCloseTo(l.chart.x + 7 * 10, 0);
		const m = model("excludes weekends\nT1 :a1, 2024-01-01, 5d\nT2 :a2, after a1, 1d");
		const t1 = m.sections[0].tasks[0];
		expect(new Date(t1.endMs).toISOString().slice(0, 10)).toBe("2024-01-08");
		expect(new Date(t1.renderEndMs as number).toISOString().slice(0, 10)).toBe("2024-01-06");
	});

	it("a bar with no trailing excluded days, or a date end, has no separate render end", () => {
		const m = model("excludes weekends\nT1 :a1, 2024-01-02, 2d\nT2 :a2, 2024-01-01, 2024-01-10");
		expect(m.sections[0].tasks.map((t) => t.renderEndMs)).toEqual([undefined, undefined]);
	});

	it("colors by tag: crit wins (crit + done → lightRed), then active, then done", () => {
		const l = lay("A : crit, done, a, 2024-01-01, 2d\nB : crit, active, b, 2024-01-01, 2d\nC : active, c, 2024-01-01, 2d\nD : done, d, 2024-01-01, 2d\nE : e, 2024-01-01, 2d");
		const fill = (id: string) => (item(l, `n:${id}`).el as ShapeElement).fill;
		expect([fill("a"), fill("b"), fill("c"), fill("d"), fill("e")]).toEqual(["#FFCDC2", "#FF7556", "#3DADFF", "#D9D9D9", "#C2E5FF"]);
	});

	it("centers a 22 px diamond milestone on its date with the label to its right", () => {
		const l = lay("A : a, 2024-01-01, 4d\nShip : milestone, m, 2024-01-03, 0d");
		const m = bar(l, "m");
		expect([m.w, m.h]).toEqual([22, 22]);
		expect(m.x + m.w / 2).toBeCloseTo(l.chart.x + 2 * l.scale.pxPerDay, 0);
		expect((item(l, "n:m").el as ShapeElement).shapeType).toBe("DIAMOND");
		expect(item(l, "x:barlabel:m").rect.x).toBe(m.x + m.w + GANTT.labelGap);
	});

	it("gives each task its own 40 px row, or packs rows first-fit in compact mode", () => {
		const body = "section S\nA : a, 2024-01-01, 2d\nB : b, 2024-01-10, 2d\nC : c, 2024-01-02, 2d";
		const normal = lay(body);
		expect([...normal.rows.values()].map((r) => r.row)).toEqual([0, 1, 2]);
		expect(bar(normal, "b").y - bar(normal, "a").y).toBe(GANTT.rowH);
		const compact = lay(`displayMode compact\n${body}`);
		expect(compact.rows.get("a")?.row).toBe(0);
		expect(compact.rows.get("b")?.row).toBe(0);
		expect(compact.rows.get("c")?.row).toBe(1);
		expect(compact.chart.h).toBe(2 * GANTT.rowH);
	});

	it("bands each section and centers its label in the label column", () => {
		const l = lay("section Alpha\nA : a, 2024-01-01, 2d\nB : b, 2024-01-03, 2d\nsection Beta\nC : c, 2024-01-05, 2d");
		const bands = keyed(l, "x:band:");
		expect(bands.map((b) => b.rect.h)).toEqual([80, 40]);
		expect(bands.map((b) => (b.el as { fill?: string }).fill)).toEqual(["#FFFFFF", "#F9F9F9"]);
		expect(bands.every((b) => (b.el as { locked?: boolean }).locked)).toBe(true);
		const lab = item(l, "x:seclabel:0").rect;
		expect(Math.abs(lab.y + lab.h / 2 - (bands[0].rect.y + 40))).toBeLessThanOrEqual(1);
		expect(lab.x + lab.w).toBeLessThanOrEqual(l.chart.x);
	});
});

describe("markers, shading, dependencies and axis", () => {
	it("shades excluded ranges, one rect per run, and stops past the cap", () => {
		const l = lay("excludes weekends\nA : a, 2024-01-01, 20d");
		const shades = keyed(l, "x:excl:");
		expect(shades.length).toBe(4);
		expect(shades[0].rect.w).toBe(Math.round(2 * l.scale.pxPerDay));
		const warnings = new WarningSink();
		const many = lay("excludes weekends\nA : a, 2010-01-01, 3000d", { warnings });
		expect(keyed(many, "x:excl:")).toHaveLength(0);
		expect(warnings.has("EXCLUDES_NOT_SHADED")).toBe(true);
	});

	it("draws the today marker only when today falls in the chart", () => {
		const inside = lay("A : a, 2024-01-01, 10d", { todayMs: Date.UTC(2024, 0, 5) });
		const t = item(inside, "x:today:0");
		expect(t.rect.w).toBe(2);
		expect(t.rect.x + 1).toBeCloseTo(inside.chart.x + 4 * inside.scale.pxPerDay, 0);
		expect(keyed(lay("A : a, 2024-01-01, 10d", { todayMs: Date.UTC(2025, 0, 5) }), "x:today")).toHaveLength(0);
		expect(keyed(lay("todayMarker off\nA : a, 2024-01-01, 10d", { todayMs: Date.UTC(2024, 0, 5) }), "x:today")).toHaveLength(0);
	});

	it("draws vert markers with their label at the top", () => {
		const l = lay("A : a, 2024-01-01, 10d\nFreeze : vert, v, 2024-01-05, 0d");
		const v = item(l, "n:v");
		expect(v.rect.w).toBe(2);
		expect(item(l, "x:vertlabel:v").rect.y + item(l, "x:vertlabel:v").rect.h).toBeLessThanOrEqual(v.rect.y);
		expect(l.rows.has("v")).toBe(false);
	});

	it("adds dependency connectors only with showDependencies", () => {
		const body = "A : a, 2024-01-01, 2d\nB : b, after a, 2d";
		expect(keyed(lay(body), "e:")).toHaveLength(0);
		const l = lay(body, { showDependencies: true });
		const c = item(l, "e:0").el as ConnectorElement;
		expect(c).toMatchObject({ lineType: "ELBOWED", endCap: "ARROW_LINES", from: { key: "n:a", magnet: "RIGHT" }, to: { key: "n:b", magnet: "LEFT" } });
	});

	it("puts the axis at the bottom, or the top with topAxis, with 1 px locked grid lines", () => {
		const bottom = lay("tickInterval 1day\nA : a, 2024-01-01, 3d");
		const tick = item(bottom, "x:tick:0").rect;
		expect(tick.y).toBeGreaterThan(bottom.chart.y + bottom.chart.h);
		const grid = keyed(bottom, "x:grid:");
		expect(grid.every((g) => g.rect.w === 1 && (g.el as { locked?: boolean }).locked)).toBe(true);
		const top = lay("topAxis\ntickInterval 1day\nA : a, 2024-01-01, 3d");
		expect(item(top, "x:tick:0").rect.y + item(top, "x:tick:0").rect.h).toBeLessThanOrEqual(top.chart.y);
		expect((item(top, "x:tick:0").el as TextElement).font).toBe("regular");
	});

	it("draws a title TEXT only for container none", () => {
		const m = drawingFixture("gantt-full.mmd");
		const section = drawingPlanFor(m).plan;
		expect(section.root?.name).toBe("Release plan");
		expect(section.elements.some((e) => e.key === "x:title:0")).toBe(false);
		const none = drawingPlanFor(m, { container: "none" }).plan;
		const title = none.elements.find((e) => e.key === "x:title:0") as TextElement;
		expect(title).toMatchObject({ text: "Release plan", fontSize: 24, font: "bold" });
		expect(none.root).toBeNull();
		// Content shifted so its top-left (the title) is the origin.
		expect([title.x, title.y]).toEqual([0, 0]);
	});
});
