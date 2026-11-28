/**
 * zorder.ts (html.md §8.3, §16 zorder.test.ts). The stacking case uses a real Chrome 158 capture
 * of tests/fixtures/html-import/pages/stacking.html with the paint orders Chrome reported for it.
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { finishFrame } from "../../src/core/html-import/frame-spec";
import { inferContainer } from "../../src/core/html-import/layout-infer";
import { normalizeCapture } from "../../src/core/html-import/normalize";
import type {
	AutoLayoutSpec,
	FrameSpec,
	FrameSpecRoot,
	RawCapture,
} from "../../src/core/html-import/types";
import { WarningCollector } from "../../src/core/html-import/warnings";
import {
	HOIST_CAP,
	hoistOverlays,
	orderChildren,
	sortByPaintOrder,
	synthesizePaintOrder,
} from "../../src/core/html-import/zorder";
import { ctxFor, mustFind, RawBuilder, snapshotOf } from "./raw-builder";

const opts = {
	autoLayout: "exact" as const,
	simplify: "safe" as const,
	maxLayers: 4000,
	rasterMaxCount: 30,
};
const idOf = (i: number) => `f0:n${i}`;

function finished(
	raw: RawCapture,
	snapshot: ReturnType<typeof snapshotOf> | null,
	warnings = new WarningCollector(),
) {
	const ctx = ctxFor({ vw: raw.viewport.w }, { snapshot, warnings });
	const frame = normalizeCapture(raw, ctx).frames[0] as FrameSpecRoot;
	return { frame: finishFrame(frame, { ...opts, warnings }), warnings };
}

describe("Chrome paint order (stacking.html, Chrome 158)", () => {
	const raw = JSON.parse(
		readFileSync(
			path.join(
				__dirname,
				"..",
				"fixtures",
				"html-import",
				"raw",
				"stacking-chrome.json",
			),
			"utf8",
		),
	) as RawCapture;
	// Paint orders Chrome returned for this page: flow 1, .ctx 2, .neg 3, .dropdown 5, .a 6.
	const snap = snapshotOf([
		[0, 1],
		[1, 1],
		[2, 1],
		[3, 6],
		[4, 1],
		[5, 2],
		[7, 3],
		[8, 1],
		[9, 1],
		[10, 5],
		[11, 1],
	]);
	const { frame, warnings } = finished(raw, snap);
	const root = frame.root;

	it("a z-index:2 flex item overlapping a later sibling paints above it (itemReverseZIndex)", () => {
		const rowFrame = mustFind(root, idOf(2), "FRAME");
		const layout = rowFrame.layout as AutoLayoutSpec;
		expect(layout).toMatchObject({
			mode: "HORIZONTAL",
			itemSpacing: -40,
			itemReverseZIndex: true,
		});
		// Layout order is kept: .a first (it is on top because the first child paints on top).
		expect(rowFrame.children.map((c) => c.id)).toEqual([idOf(3), idOf(4)]);
	});

	it("an opacity stacking context keeps its z-index:-1 child above its own fill, below its text", () => {
		const ctxFrame = mustFind(root, idOf(5), "FRAME");
		expect(ctxFrame.children.map((c) => c.id)).toContain(idOf(7));
		expect(ctxFrame.opacity).toBeCloseTo(0.9);
		const ids = ctxFrame.children.map((c) => c.id);
		expect(ids.indexOf(idOf(7))).toBeLessThan(ids.indexOf(idOf(6)));
	});

	it("a positioned dropdown overlapping later content is hoisted above it", () => {
		const body = mustFind(root, idOf(1), "FRAME");
		const ids = body.children.map((c) => c.id);
		expect(ids).toContain(idOf(10));
		expect(ids.indexOf(idOf(10))).toBeGreaterThan(ids.indexOf(idOf(11)));
		// The body itself stays absolute (its children sit at different x offsets).
		expect(mustFind(root, idOf(10)).flow).toBe("abs");
		expect(
			mustFind(root, idOf(8), "FRAME").children.map((c) => c.id),
		).not.toContain(idOf(10));
		expect(warnings.has("OVERLAY_HOISTED")).toBe(true);
		expect(frame.zOrder).toBe("chrome");
	});
});

describe("sorting and hoisting", () => {
	it("siblings sort by snapshot paint order, ties by DOM order", () => {
		const b = new RawBuilder();
		const a = b.box(b.body, [0, 0, 10, 10]);
		const c = b.box(b.body, [0, 20, 10, 10]);
		const d = b.box(b.body, [0, 40, 10, 10]);
		const frame = normalizeCapture(
			b.build(),
			ctxFor(b, {
				snapshot: snapshotOf([
					[a, 3],
					[c, 1],
					[d, 1],
				]),
			}),
		).frames[0] as FrameSpecRoot;
		sortByPaintOrder(frame);
		expect(
			mustFind(frame.root, idOf(b.body), "FRAME").children.map((x) => x.id),
		).toEqual([idOf(c), idOf(d), idOf(a)]);
	});

	it("a negative-z descendant under an ancestor's fill is hoisted below it", () => {
		const b = new RawBuilder();
		const a = b.box(b.body, [0, 0, 200, 200], { bg: "rgb(0, 0, 255)" });
		const neg = b.box(a, [10, 10, 50, 50], {
			po: "absolute",
			zi: "-1",
			t: "10px",
			l: "10px",
		});
		const frame = normalizeCapture(
			b.build(),
			ctxFor(b, {
				snapshot: snapshotOf([
					[b.body, 2],
					[a, 2],
					[neg, 1],
				]),
			}),
		).frames[0] as FrameSpecRoot;
		sortByPaintOrder(frame);
		const stats = hoistOverlays(frame);
		expect(stats.hoisted).toBe(1);
		const body = mustFind(frame.root, idOf(b.body), "FRAME");
		expect(body.children.map((x) => x.id)).toEqual([idOf(neg), idOf(a)]);
		expect(mustFind(frame.root, idOf(neg))).toMatchObject({
			flow: "abs",
			inset: { left: 10, top: 10 },
		});
	});

	function overlapCase(clip: boolean, overlap: boolean) {
		const b = new RawBuilder();
		const a = b.box(
			b.body,
			[0, 0, 200, 100],
			clip ? { ox: "hidden", oy: "hidden" } : {},
		);
		const pos = b.box(a, [10, 50, 50, overlap ? 100 : 40], {
			po: "absolute",
			zi: "1",
		});
		const later = b.box(b.body, [0, 100, 200, 100]);
		const w = new WarningCollector();
		const frame = normalizeCapture(
			b.build(),
			ctxFor(b, {
				snapshot: snapshotOf([
					[a, 1],
					[pos, 5],
					[later, 1],
				]),
			}),
		).frames[0] as FrameSpecRoot;
		sortByPaintOrder(frame);
		const stats = hoistOverlays(frame, w);
		return { b, frame, stats, w, ids: { a, pos, later } };
	}

	it("a positioned descendant overlapping a later sibling of its ancestor is hoisted above it", () => {
		const { frame, stats, ids, b } = overlapCase(false, true);
		expect(stats.hoisted).toBe(1);
		expect(
			mustFind(frame.root, idOf(b.body), "FRAME").children.map((x) => x.id),
		).toEqual([idOf(ids.a), idOf(ids.later), idOf(ids.pos)]);
	});

	it("…but not when an ancestor clips (PAINT_ORDER_CLIPPED)", () => {
		const { stats, w, frame, ids } = overlapCase(true, true);
		expect(stats).toMatchObject({ hoisted: 0, clipped: 1 });
		expect(w.has("PAINT_ORDER_CLIPPED")).toBe(true);
		expect(
			mustFind(frame.root, idOf(ids.a), "FRAME").children.map((x) => x.id),
		).toEqual([idOf(ids.pos)]);
	});

	it("non-overlapping boxes never hoist", () => {
		expect(overlapCase(false, false).stats).toMatchObject({ hoisted: 0, clipped: 0 });
	});

	it("hoists are capped at 200 per frame", () => {
		const b = new RawBuilder(1000, 3000);
		const a = b.box(b.body, [0, 0, 1000, 100]);
		const paint: Array<[number, number]> = [[a, 1]];
		for (let i = 0; i < HOIST_CAP + 10; i++)
			paint.push([
				b.box(a, [i * 4, 50, 4, 100], { po: "absolute", zi: "1" }),
				5,
			]);
		const later = b.box(b.body, [0, 100, 1000, 100]);
		paint.push([later, 1]);
		const w = new WarningCollector();
		const frame = normalizeCapture(
			b.build(),
			ctxFor(b, { snapshot: snapshotOf(paint) }),
		).frames[0] as FrameSpecRoot;
		sortByPaintOrder(frame);
		expect(hoistOverlays(frame, w).hoisted).toBe(HOIST_CAP);
		expect(w.list().find((x) => x.code === "OVERLAY_HOISTED")?.message).toMatch(
			/capped at 200/,
		);
	});
});

describe("hoisting cost (review: a page controls the tree shape)", () => {
	/**
	 * K cards, each with a z-indexed badge that paints above every later card without overlapping
	 * one, then 201 overlays that each overlap the next: the shape that made every hoist rescan all
	 * K cards (≈200 × K²/2 comparisons, minutes for K = 6000).
	 */
	function grid(k: number) {
		const b = new RawBuilder(16000, 12000);
		const paint: Array<[number, number]> = [];
		for (let i = 0; i < k; i++) {
			const card = b.box(b.body, [i * 10, 0, 8, 50]);
			paint.push([card, 1]);
			paint.push([b.box(card, [i * 10, 0, 4, 4], { po: "absolute", zi: "1" }), 5]);
		}
		for (let j = 0; j < HOIST_CAP + 1; j++) {
			const a = b.box(b.body, [0, 200 + j * 50, 100, 50]);
			paint.push([a, 1]);
			paint.push([b.box(a, [0, 240 + j * 50, 100, 20], { po: "absolute", zi: "2" }), 5]);
		}
		const frame = normalizeCapture(b.build(), ctxFor(b, { snapshot: snapshotOf(paint) })).frames[0] as FrameSpecRoot;
		sortByPaintOrder(frame);
		return frame;
	}

	it("resumes after each hoist instead of rescanning: about one pass of comparisons", () => {
		const k = 1500;
		const stats = hoistOverlays(grid(k));
		expect(stats.hoisted).toBe(HOIST_CAP);
		expect(stats.budgetHit).toBeFalsy();
		// One pass is ≈ (k + 201)² / 2; rescanning after each of 200 hoists would be ~200 times that.
		const onePass = ((k + HOIST_CAP + 1) ** 2) / 2;
		expect(stats.work ?? 0).toBeLessThan(onePass * 3);
	});

	it("stops at the comparison budget and says so (PAINT_ORDER_PARTIAL)", () => {
		const w = new WarningCollector();
		const stats = hoistOverlays(grid(300), w, { workMax: 5_000 });
		expect(stats.budgetHit).toBe(true);
		expect(stats.work ?? 0).toBeLessThan(5_000 + 1_000);
		expect(w.has("PAINT_ORDER_PARTIAL")).toBe(true);
	});
});

describe("auto-layout parents", () => {
	function stack(paint: number[], overlap: boolean) {
		const b = new RawBuilder();
		const c = b.add(b.body, {
			r: [0, 0, 400, 50],
			style: { d: "flex", ai: "flex-start" },
		});
		const step = overlap ? 30 : 60;
		const kids = paint.map((_, i) => b.box(c, [i * step, 0, 50, 50]));
		const snap = snapshotOf([
			[c, 1],
			...kids.map((k, i) => [k, paint[i] as number] as [number, number]),
		]);
		const frame = normalizeCapture(b.build(), ctxFor(b, { snapshot: snap }))
			.frames[0] as FrameSpecRoot;
		sortByPaintOrder(frame);
		const f = mustFind(frame.root, idOf(c), "FRAME");
		const out = inferContainer(f, frame.meta as never, { autoLayout: "exact" });
		return { f, out, kids, frame };
	}

	it("in-flow order is kept even when paint order differs, if nothing overlaps", () => {
		const { f, kids } = stack([3, 1, 2], false);
		expect((f.layout as AutoLayoutSpec).itemReverseZIndex).toBeUndefined();
		expect(f.children.map((c) => c.id)).toEqual(kids.map(idOf));
	});

	it("exact-reverse overlap → itemReverseZIndex; conflicting overlap → PAINT_ORDER_CONFLICT", () => {
		expect(
			(stack([3, 2, 1], true).f.layout as AutoLayoutSpec).itemReverseZIndex,
		).toBe(true);
		const conflict = stack([2, 3, 1], true);
		expect(conflict.out).toEqual({ ok: false, reason: "PAINT_ORDER_CONFLICT" });
	});

	it("absolute children are placed by paint order among in-flow children", () => {
		const b = new RawBuilder();
		const c = b.add(b.body, {
			r: [0, 0, 400, 50],
			style: { d: "flex", ai: "flex-start", po: "relative" },
		});
		const k1 = b.box(c, [0, 0, 50, 50]);
		const k2 = b.box(c, [60, 0, 50, 50]);
		const badge = b.box(c, [40, 0, 20, 20], {
			po: "absolute",
			t: "0px",
			l: "40px",
		});
		const snap = snapshotOf([
			[c, 1],
			[badge, 7],
			[k1, 1],
			[k2, 1],
		]);
		const { frame } = finished(b.build(), snap);
		const f = mustFind(frame.root, idOf(c), "FRAME");
		expect(f.children.map((x) => x.id)).toEqual([
			idOf(k1),
			idOf(k2),
			idOf(badge),
		]);
		const under = new RawBuilder();
		const c2 = under.add(under.body, {
			r: [0, 0, 400, 50],
			style: { d: "flex", ai: "flex-start", po: "relative" },
		});
		const bg = under.box(c2, [0, 0, 400, 50], {
			po: "absolute",
			zi: "-1",
			t: "0px",
			l: "0px",
		});
		const j1 = under.box(c2, [0, 0, 50, 50]);
		const { frame: f2 } = finished(
			under.build(),
			snapshotOf([
				[c2, 2],
				[bg, 1],
				[j1, 3],
			]),
		);
		expect(
			mustFind(f2.root, idOf(c2), "FRAME").children.map((x) => x.id),
		).toEqual([idOf(bg), idOf(j1)]);
	});

	it("page-level fixed children stay last on the root", () => {
		const b = new RawBuilder();
		b.box(b.body, [0, 0, 1000, 400]);
		const fixed = b.box(
			b.body,
			[900, 700, 60, 60],
			{ po: "fixed", r: "40px", b: "40px" },
			{ extra: { fixed: 1 } },
		);
		const { frame } = finished(b.build(), snapshotOf([[fixed, 1]]));
		const kids = frame.root.children;
		expect(kids[kids.length - 1]?.id).toBe(idOf(fixed));
		expect(frame.root.fixedChildren).toBe(1);
		expect(mustFind(frame.root, idOf(fixed)).child?.constraints).toEqual({
			horizontal: "MAX",
			vertical: "MAX",
		});
	});
});

describe("after layout", () => {
	it("a positioned descendant that auto layout puts under a later sibling is hoisted on the final order", () => {
		const b = new RawBuilder();
		const col = b.add(b.body, { r: [0, 0, 400, 120], style: { d: "block" } });
		const menu = b.box(col, [0, 0, 200, 20], {
			po: "relative",
			t: "0px",
			l: "0px",
		});
		const dropdown = b.box(menu, [0, 30, 100, 100], {
			po: "absolute",
			t: "30px",
			l: "0px",
		});
		const later = b.box(col, [0, 40, 400, 80]);
		// Chrome paints the positioned menu after the normal-flow block below it.
		const snap = snapshotOf([
			[col, 1],
			[menu, 4],
			[dropdown, 5],
			[later, 1],
		]);
		const w = new WarningCollector();
		const { frame } = finished(b.build(), snap, w);
		const f = mustFind(frame.root, idOf(col), "FRAME");
		expect(f.layout).toMatchObject({ mode: "VERTICAL", itemSpacing: 20 });
		expect(f.children.map((c) => c.id)).toEqual([
			idOf(menu),
			idOf(later),
			idOf(dropdown),
		]);
		expect(mustFind(frame.root, idOf(dropdown)).child).toMatchObject({
			positioning: "ABSOLUTE",
		});
		expect(w.count("OVERLAY_HOISTED")).toBe(1);
	});
});

describe("fallback heuristic", () => {
	it("without a snapshot, CSS 2.1 Appendix E order is synthesized (zOrder approximated)", () => {
		const b = new RawBuilder();
		const pos = b.box(b.body, [0, 0, 100, 100], { po: "relative", zi: "5" });
		const flow = b.box(b.body, [0, 50, 100, 100]);
		const neg = b.box(b.body, [0, 0, 300, 300], {
			po: "absolute",
			zi: "-2",
			t: "0px",
			l: "0px",
		});
		const w = new WarningCollector();
		const ctx = ctxFor(b, { warnings: w });
		const frame = normalizeCapture(b.build(), ctx).frames[0] as FrameSpecRoot;
		expect(frame.zOrder).toBe("approximated");
		expect(w.has("PAINT_ORDER_APPROXIMATED")).toBe(true);
		synthesizePaintOrder(frame);
		sortByPaintOrder(frame);
		orderChildren(frame);
		expect(
			mustFind(frame.root, idOf(b.body), "FRAME").children.map((x) => x.id),
		).toEqual([idOf(neg), idOf(flow), idOf(pos)]);
		const po = (i: number) => frame.meta?.get(idOf(i))?.po as number;
		expect(po(neg)).toBeLessThan(po(flow));
		expect(po(flow)).toBeLessThan(po(pos));
	});

	it("stacking contexts paint their subtree together", () => {
		const b = new RawBuilder();
		const ctxEl = b.box(b.body, [0, 0, 100, 100], { op: "0.5" });
		const inner = b.box(ctxEl, [0, 0, 50, 50], { po: "relative", zi: "100" });
		const after = b.box(b.body, [0, 0, 100, 100], { po: "relative", zi: "1" });
		const frame = normalizeCapture(b.build(), ctxFor(b))
			.frames[0] as FrameSpecRoot;
		synthesizePaintOrder(frame);
		const po = (i: number) => frame.meta?.get(idOf(i))?.po as number;
		// z-index:100 inside an opacity context can't rise above a later z-index:1 sibling of the context.
		expect(po(inner)).toBeLessThan(po(after));
		expect(po(ctxEl)).toBeLessThan(po(inner));
	});
});

describe("finished frames", () => {
	it("FrameSpec children never carry meta after finishFrame", () => {
		const b = new RawBuilder();
		b.box(b.body, [0, 0, 10, 10]);
		const { frame } = finished(b.build(), null);
		expect(frame.meta).toBeUndefined();
		expect((frame.root as FrameSpec).child).toEqual({
			positioning: "AUTO",
			sizingH: "FIXED",
			sizingV: "FIXED",
		});
	});
});
