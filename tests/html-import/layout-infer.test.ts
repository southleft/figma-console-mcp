/**
 * layout-infer.ts (html.md §7, §16 layout-infer.test.ts). Each case builds a RawCapture the way
 * the collector would measure the page, normalizes it, and runs inference without simplify.
 */
import {
	enforceHugLegality,
	inferLayouts,
	simulateGrid,
	simulateStack,
} from "../../src/core/html-import/layout-infer";
import { normalizeCapture } from "../../src/core/html-import/normalize";
import type {
	AutoLayoutSpec,
	FrameSpec,
	GridLayoutSpec,
	RawRect,
	SpecNode,
} from "../../src/core/html-import/types";
import { BLOCK, ctxFor, mustFind, RawBuilder, RUN } from "./raw-builder";

type Mode = "exact" | "relaxed" | "off";

function infer(b: RawBuilder, container: number, mode: Mode = "exact") {
	const res = normalizeCapture(b.build(), ctxFor(b));
	const frame = res.frames[0];
	if (!frame?.meta) throw new Error("no frame");
	const fallbacks = inferLayouts(frame.root, frame.meta, { autoLayout: mode });
	const f = mustFind(frame.root, `f0:n${container}`, "FRAME");
	return {
		f,
		fallbacks,
		root: frame.root,
		stack: f.layout as AutoLayoutSpec,
		grid: f.layout as GridLayoutSpec,
	};
}

const ids = (f: FrameSpec) => f.children.map((c) => c.id);
const kid = (root: SpecNode, i: number) => mustFind(root, `f0:n${i}`);

function row(
	b: RawBuilder,
	style: Record<string, string>,
	r: RawRect,
	kids: RawRect[],
	kidStyle: Record<string, string> = {},
) {
	const c = b.add(b.body, { r, style: { d: "flex", ...style } });
	const k = kids.map((kr) => b.box(c, kr, kidStyle));
	return { c, k };
}

describe("flex stacks", () => {
	it("row with gap → HORIZONTAL, itemSpacing = gap, CSS padding", () => {
		const b = new RawBuilder();
		const { c } = row(
			b,
			{
				pt: "10px",
				pr: "10px",
				pb: "10px",
				pl: "10px",
				cg: "16px",
				ai: "flex-start",
			},
			[0, 0, 400, 60],
			[
				[10, 10, 50, 40],
				[76, 10, 50, 40],
				[142, 10, 50, 40],
			],
		);
		const { stack } = infer(b, c);
		expect(stack).toMatchObject({
			mode: "HORIZONTAL",
			itemSpacing: 16,
			padding: { top: 10, right: 10, bottom: 10, left: 10 },
			primaryAlign: "MIN",
			counterAlign: "MIN",
			source: "flex",
			sizingH: "FIXED",
			sizingV: "HUG",
		});
	});

	it("column centered on both axes → CENTER/CENTER", () => {
		const b = new RawBuilder();
		const { c } = row(
			b,
			{ fd: "column", jc: "center", ai: "center", rg: "10px" },
			[0, 0, 300, 300],
			[
				[100, 95, 100, 50],
				[100, 155, 100, 50],
			],
		);
		expect(infer(b, c).stack).toMatchObject({
			mode: "VERTICAL",
			primaryAlign: "CENTER",
			counterAlign: "CENTER",
			itemSpacing: 10,
		});
	});

	it("space-between with 3 children → SPACE_BETWEEN; with 1 child → MIN", () => {
		const b = new RawBuilder();
		const { c } = row(
			b,
			{ jc: "space-between", ai: "flex-start" },
			[0, 0, 300, 50],
			[
				[0, 0, 50, 50],
				[125, 0, 50, 50],
				[250, 0, 50, 50],
			],
		);
		expect(infer(b, c).stack.primaryAlign).toBe("SPACE_BETWEEN");
		const b1 = new RawBuilder();
		const one = row(
			b1,
			{ jc: "space-between", ai: "flex-start" },
			[0, 0, 300, 50],
			[[0, 0, 50, 50]],
		);
		expect(infer(b1, one.c).stack.primaryAlign).toBe("MIN");
	});

	it("row-reverse, `order` and RTL are absorbed by sorting on geometry", () => {
		const b = new RawBuilder();
		const { c, k } = row(
			b,
			{ fd: "row-reverse", ai: "flex-start" },
			[0, 0, 300, 50],
			[
				[250, 0, 50, 50],
				[200, 0, 50, 50],
				[150, 0, 50, 50],
			],
		);
		const { f, stack } = infer(b, c);
		expect(stack.primaryAlign).toBe("MAX");
		expect(ids(f)).toEqual([k[2], k[1], k[0]].map((i) => `f0:n${i}`));
		const r = new RawBuilder();
		const rtl = row(
			r,
			{ dir: "rtl", ai: "flex-start" },
			[0, 0, 300, 50],
			[
				[250, 0, 50, 50],
				[200, 0, 50, 50],
			],
		);
		expect(infer(r, rtl.c).stack.primaryAlign).toBe("MAX");
		const o = new RawBuilder();
		const ord = row(
			o,
			{ ai: "flex-start" },
			[0, 0, 300, 50],
			[
				[60, 0, 50, 50],
				[0, 0, 50, 50],
			],
		);
		expect(ids(infer(o, ord.c).f)).toEqual([
			`f0:n${ord.k[1]}`,
			`f0:n${ord.k[0]}`,
		]);
	});

	it("a nav with margin-left:auto → SPACE_BETWEEN for two groups", () => {
		const b = new RawBuilder();
		const { c } = row(
			b,
			{ ai: "flex-start" },
			[0, 0, 1000, 40],
			[
				[0, 0, 100, 40],
				[700, 0, 300, 40],
			],
		);
		expect(infer(b, c).stack.primaryAlign).toBe("SPACE_BETWEEN");
	});

	it("equal flex-grow → FILL; unequal grow ratios → FIXED", () => {
		const b = new RawBuilder();
		const eq = row(
			b,
			{ ai: "flex-start" },
			[0, 0, 300, 50],
			[
				[0, 0, 150, 50],
				[150, 0, 150, 50],
			],
			{ fg: "1" },
		);
		const { root } = infer(b, eq.c);
		expect(kid(root, eq.k[0] as number).child?.sizingH).toBe("FILL");
		const u = new RawBuilder();
		const c = u.add(u.body, {
			r: [0, 0, 300, 50],
			style: { d: "flex", ai: "flex-start" },
		});
		const a = u.box(c, [0, 0, 100, 50], { fg: "1" });
		const d = u.box(c, [100, 0, 200, 50], { fg: "2" });
		const res = infer(u, c);
		expect(res.f.layout).toBeDefined();
		expect(kid(res.root, a).child?.sizingH).toBe("FIXED");
		expect(kid(res.root, d).child?.sizingH).toBe("FIXED");
	});

	it("stretch → counter FILL; mixed align-self → MIXED_ALIGN", () => {
		const b = new RawBuilder();
		const s = row(
			b,
			{},
			[0, 0, 300, 100],
			[
				[0, 0, 50, 100],
				[50, 0, 50, 100],
			],
		);
		const { root } = infer(b, s.c);
		expect(kid(root, s.k[0] as number).child?.sizingV).toBe("FILL");
		const m = new RawBuilder();
		const c = m.add(m.body, { r: [0, 0, 300, 100], style: { d: "flex" } });
		m.box(c, [0, 0, 50, 30], { as: "flex-start" });
		m.box(c, [50, 70, 50, 30], { as: "flex-end" });
		const res = infer(m, c);
		expect(res.f.layout).toBeUndefined();
		expect(res.f.layoutFallback).toBe("MIXED_ALIGN");
		expect(res.fallbacks.MIXED_ALIGN).toBe(1);
	});

	it("container HUG vs FIXED by geometry", () => {
		const b = new RawBuilder();
		const hug = row(
			b,
			{ cg: "10px", ai: "flex-start", d: "inline-flex" },
			[0, 0, 110, 50],
			[
				[0, 0, 50, 50],
				[60, 0, 50, 50],
			],
		);
		const fixed = row(
			b,
			{ cg: "10px", ai: "flex-start" },
			[0, 60, 400, 50],
			[
				[0, 60, 50, 50],
				[60, 60, 50, 50],
			],
		);
		const res = normalizeCapture(b.build(), ctxFor(b));
		const frame = res.frames[0];
		inferLayouts(frame?.root as FrameSpec, frame?.meta as never, {
			autoLayout: "exact",
		});
		const h = mustFind(frame?.root as FrameSpec, `f0:n${hug.c}`, "FRAME")
			.layout as AutoLayoutSpec;
		const x = mustFind(frame?.root as FrameSpec, `f0:n${fixed.c}`, "FRAME")
			.layout as AutoLayoutSpec;
		expect([h.sizingH, h.sizingV]).toEqual(["HUG", "HUG"]);
		expect([x.sizingH, x.sizingV]).toEqual(["FIXED", "HUG"]);
	});

	it("flex-wrap on two lines → WRAP with counterAxisSpacing", () => {
		const b = new RawBuilder();
		const { c } = row(
			b,
			{ fw: "wrap", cg: "10px", rg: "20px", ai: "flex-start" },
			[0, 0, 220, 100],
			[
				[0, 0, 100, 40],
				[110, 0, 100, 40],
				[0, 60, 100, 40],
			],
		);
		expect(infer(b, c).stack).toMatchObject({
			wrap: true,
			itemSpacing: 10,
			counterAxisSpacing: 20,
			alignContent: "AUTO",
		});
		const r = new RawBuilder();
		const wr = row(
			r,
			{ fw: "wrap-reverse" },
			[0, 0, 220, 100],
			[[0, 60, 100, 40]],
		);
		expect(infer(r, wr.c).f.layoutFallback).toBe("WRAP_REVERSE");
	});

	it("borders keep the CSS padding, with strokesIncludedInLayout", () => {
		const b = new RawBuilder();
		const border = {
			btw: "2px",
			brw: "2px",
			bbw: "2px",
			blw: "2px",
			bts: "solid",
			brs: "solid",
			bbs: "solid",
			bls: "solid",
			btc: "rgb(0, 0, 0)",
			brc: "rgb(0, 0, 0)",
			bbc: "rgb(0, 0, 0)",
			blc: "rgb(0, 0, 0)",
		};
		const { c } = row(
			b,
			{
				...border,
				pt: "8px",
				pr: "8px",
				pb: "8px",
				pl: "8px",
				ai: "flex-start",
			},
			[0, 0, 200, 60],
			[[10, 10, 40, 40]],
		);
		expect(infer(b, c).stack).toMatchObject({
			padding: { top: 8, left: 8 },
			strokesIncludedInLayout: true,
			sizingV: "HUG",
		});
	});
});

describe("block and inline stacks", () => {
	it("equal margins between blocks become the gap; full-width blocks FILL", () => {
		const b = new RawBuilder();
		const c = b.add(b.body, { r: [0, 0, 400, 80], style: BLOCK });
		const k = [
			b.box(c, [0, 0, 400, 20]),
			b.box(c, [0, 30, 400, 20]),
			b.box(c, [0, 60, 400, 20]),
		];
		const { stack, root } = infer(b, c);
		expect(stack).toMatchObject({
			mode: "VERTICAL",
			itemSpacing: 10,
			source: "block",
			sizingV: "HUG",
		});
		expect(kid(root, k[0] as number).child?.sizingH).toBe("FILL");
	});

	it("blocks centered with margin:auto → CENTER", () => {
		const b = new RawBuilder();
		const c = b.add(b.body, { r: [0, 0, 400, 50], style: BLOCK });
		b.box(c, [100, 0, 200, 20]);
		b.box(c, [100, 30, 200, 20]);
		expect(infer(b, c).stack.counterAlign).toBe("CENTER");
	});

	it("a leading margin is absorbed into padding; a symmetric trailing margin makes the stack hug", () => {
		const b = new RawBuilder();
		const wrap = b.add(b.body, { r: [0, 0, 1000, 116], style: BLOCK });
		b.box(wrap, [8, 8, 984, 100]);
		const { stack } = infer(b, wrap);
		expect(stack).toMatchObject({
			mode: "VERTICAL",
			padding: { top: 8, bottom: 8 },
			sizingV: "HUG",
			counterAlign: "CENTER",
		});
	});

	it("uneven margins → absolute in exact mode, accepted within 4 px in relaxed mode", () => {
		const mk = () => {
			const b = new RawBuilder();
			const c = b.add(b.body, { r: [0, 0, 400, 84], style: BLOCK });
			b.box(c, [0, 0, 400, 20]);
			b.box(c, [0, 30, 400, 20]);
			b.box(c, [0, 64, 400, 20]);
			return { b, c };
		};
		const e = mk();
		const exact = infer(e.b, e.c, "exact");
		expect(exact.f.layoutFallback).toBe("UNEVEN_SPACING");
		const r = mk();
		expect(infer(r.b, r.c, "relaxed").stack).toMatchObject({
			mode: "VERTICAL",
			itemSpacing: 12,
		});
	});

	it("inline-block children on one line → HORIZONTAL", () => {
		const b = new RawBuilder();
		const c = b.add(b.body, { r: [0, 0, 400, 30], style: BLOCK });
		for (const x of [0, 110, 220])
			b.box(c, [x, 0, 100, 30], { d: "inline-block" });
		expect(infer(b, c).stack).toMatchObject({
			mode: "HORIZONTAL",
			itemSpacing: 10,
			source: "inline",
		});
	});

	it("mixed block and inline content → MIXED_FLOW; an inline alone on its line stacks", () => {
		const b = new RawBuilder();
		const c = b.add(b.body, { r: [0, 0, 400, 60], style: BLOCK });
		b.box(c, [0, 0, 100, 30], { d: "inline-block" });
		b.box(c, [110, 0, 100, 30], { d: "inline-block" });
		b.box(c, [0, 30, 400, 30]);
		expect(infer(b, c).f.layoutFallback).toBe("MIXED_FLOW");
		const s = new RawBuilder();
		const c2 = s.add(s.body, { r: [0, 0, 400, 70], style: BLOCK });
		s.svg(c2, [0, 0, 32, 32]);
		s.box(c2, [0, 40, 400, 30]);
		expect(infer(s, c2).stack).toMatchObject({
			mode: "VERTICAL",
			itemSpacing: 8,
		});
	});

	it("a table: rows stack vertically, cells keep FIXED widths", () => {
		const b = new RawBuilder();
		const table = b.add(b.body, {
			tag: "table",
			r: [0, 0, 300, 40],
			style: { d: "table" },
		});
		const tbody = b.add(table, {
			tag: "tbody",
			r: [0, 0, 300, 40],
			style: { d: "table-row-group" },
		});
		const tr1 = b.add(tbody, {
			tag: "tr",
			r: [0, 0, 300, 20],
			style: { d: "table-row" },
		});
		const tr2 = b.add(tbody, {
			tag: "tr",
			r: [0, 20, 300, 20],
			style: { d: "table-row" },
		});
		for (const tr of [tr1, tr2]) {
			const y = tr === tr1 ? 0 : 20;
			b.box(tr, [0, y, 100, 20], { d: "table-cell" }, { tag: "td" });
			b.box(tr, [100, y, 200, 20], { d: "table-cell" }, { tag: "td" });
		}
		const res = normalizeCapture(b.build(), ctxFor(b));
		const frame = res.frames[0];
		inferLayouts(frame?.root as FrameSpec, frame?.meta as never, {
			autoLayout: "exact",
		});
		const tb = mustFind(frame?.root as FrameSpec, `f0:n${tbody}`, "FRAME");
		const row1 = mustFind(frame?.root as FrameSpec, `f0:n${tr1}`, "FRAME");
		expect((tb.layout as AutoLayoutSpec).mode).toBe("VERTICAL");
		expect((row1.layout as AutoLayoutSpec).mode).toBe("HORIZONTAL");
		expect(row1.children.map((c) => c.child?.sizingH)).toEqual([
			"FIXED",
			"FIXED",
		]);
		expect(row1.children.map((c) => c.child?.sizingV)).toEqual([
			"FILL",
			"FILL",
		]);
	});
});

describe("immediate fallbacks", () => {
	function withChild(style: Record<string, string>, extra = {}) {
		const b = new RawBuilder();
		const c = b.add(b.body, { r: [0, 0, 400, 60], style: BLOCK });
		b.box(c, [0, 0, 400, 20]);
		b.box(c, [0, 30, 400, 20], style, { extra });
		return infer(b, c);
	}
	it("floats → FLOAT_LAYOUT", () =>
		expect(withChild({ fl: "left" }).f.layoutFallback).toBe("FLOAT_LAYOUT"));
	it("relative offset → RELATIVE_OFFSET", () =>
		expect(
			withChild({ po: "relative", t: "5px", l: "0px", r: "0px", b: "0px" }).f
				.layoutFallback,
		).toBe("RELATIVE_OFFSET"));
	it("relative without an offset is fine", () =>
		expect(
			withChild({ po: "relative", t: "0px", l: "0px" }).f.layout,
		).toBeDefined());
	it("transformed child → TRANSFORMED_CHILD", () =>
		expect(
			withChild({}, { tf: "matrix(1, 0, 0, 1, 5, 0)|0 0" }).f.layoutFallback,
		).toBe("TRANSFORMED_CHILD"));
	it("writing-mode → WRITING_MODE; autoLayout off → DISABLED", () => {
		const b = new RawBuilder();
		const c = b.add(b.body, {
			r: [0, 0, 400, 60],
			style: { d: "block", wm: "vertical-rl" },
		});
		b.box(c, [0, 0, 20, 60]);
		expect(infer(b, c).f.layoutFallback).toBe("WRITING_MODE");
		const d = new RawBuilder();
		const c2 = d.add(d.body, { r: [0, 0, 400, 20], style: BLOCK });
		d.box(c2, [0, 0, 400, 20]);
		const off = infer(d, c2, "off");
		expect(off.f.layoutFallback).toBe("DISABLED");
		expect(off.fallbacks.DISABLED).toBeGreaterThan(0);
	});
});

describe("absolute children", () => {
	it("ABSOLUTE with constraints from insets, including center via translate(−50%)", () => {
		const b = new RawBuilder();
		const c = b.add(b.body, {
			r: [0, 0, 400, 100],
			style: { d: "flex", ai: "flex-start", po: "relative" },
		});
		b.box(c, [0, 0, 100, 50]);
		const tr = b.box(c, [300, 0, 20, 20], {
			po: "absolute",
			t: "0px",
			r: "0px",
		});
		const st = b.box(c, [0, 90, 400, 10], {
			po: "absolute",
			l: "0px",
			r: "0px",
			b: "0px",
		});
		const ce = b.box(
			c,
			[200, 40, 50, 20],
			{ po: "absolute", l: "200px", t: "40px" },
			{ extra: { tf: "matrix(1, 0, 0, 1, -25, 0)|25 10" } },
		);
		const none = b.box(c, [10, 10, 5, 5], { po: "absolute" });
		const { root, f } = infer(b, c);
		expect(f.layout).toBeDefined();
		expect(kid(root, tr).child).toMatchObject({
			positioning: "ABSOLUTE",
			constraints: { horizontal: "MAX", vertical: "MIN" },
		});
		expect(kid(root, st).child?.constraints).toEqual({
			horizontal: "STRETCH",
			vertical: "MAX",
		});
		expect(kid(root, ce).child?.constraints).toEqual({
			horizontal: "CENTER",
			vertical: "MIN",
		});
		expect(kid(root, ce).box.x).toBe(175);
		expect(kid(root, none).child?.constraints).toEqual({
			horizontal: "MIN",
			vertical: "MIN",
		});
	});
});

describe("grid", () => {
	function grid(
		gtc: string,
		kids: RawRect[],
		over: Record<string, string> = {},
	) {
		const b = new RawBuilder();
		const c = b.add(b.body, {
			r: [0, 0, 320, 110],
			style: {
				d: "grid",
				gtc,
				gtr: "50px 50px",
				cg: "10px",
				rg: "10px",
				...over,
			},
		});
		const k = kids.map((r) => b.box(c, r));
		return { ...infer(b, c), k };
	}

	it("3 equal columns → FLEX tracks; spans detected; rows hug", () => {
		const {
			grid: g,
			root,
			k,
		} = grid("100px 100px 100px", [
			[0, 0, 100, 50],
			[110, 0, 210, 50],
			[0, 60, 100, 50],
			[110, 60, 100, 50],
		]);
		expect(g.mode).toBe("GRID");
		expect(g.columns).toEqual([
			{ type: "FLEX", value: 1 },
			{ type: "FLEX", value: 1 },
			{ type: "FLEX", value: 1 },
		]);
		expect(g.rows).toEqual([{ type: "HUG" }, { type: "HUG" }]);
		expect(g.sizingH).toBe("FIXED");
		expect(kid(root, k[1] as number).child?.grid).toMatchObject({
			row: 0,
			column: 1,
			columnSpan: 2,
			rowSpan: 1,
		});
		expect(kid(root, k[1] as number).child?.sizingH).toBe("FILL");
		expect(kid(root, k[3] as number).child?.grid).toMatchObject({
			row: 1,
			column: 1,
		});
	});

	it("a fixed + fr mix → FIXED tracks", () => {
		const { grid: g } = grid("200px 110px", [
			[0, 0, 200, 50],
			[210, 0, 110, 50],
		]);
		expect(g.columns).toEqual([
			{ type: "FIXED", value: 200 },
			{ type: "FIXED", value: 110 },
		]);
	});

	it("two children in one cell → GRID_OVERLAP; subgrid → UNSUPPORTED_GRID", () => {
		expect(
			grid("100px 100px 100px", [
				[0, 0, 100, 50],
				[0, 0, 100, 50],
				[110, 60, 50, 50],
			]).f.layoutFallback,
		).toBe("GRID_OVERLAP");
		expect(
			grid("subgrid", [
				[0, 0, 100, 50],
				[110, 0, 100, 50],
				[0, 60, 100, 50],
			]).f.layoutFallback,
		).toBe("UNSUPPORTED_GRID");
	});

	it("a grid whose children share one row falls back to a stack", () => {
		const b = new RawBuilder();
		const c = b.add(b.body, {
			r: [0, 0, 300, 50],
			style: {
				d: "grid",
				gtc: "repeat(auto-fill, minmax(10px, 1fr))",
				cg: "10px",
			},
		});
		b.box(c, [0, 0, 100, 50]);
		b.box(c, [110, 0, 100, 50]);
		expect(infer(b, c).stack).toMatchObject({
			mode: "HORIZONTAL",
			source: "grid",
			itemSpacing: 10,
		});
	});
});

describe("text children", () => {
	it("multi-line text FILLs the width; single-line text HUGs", () => {
		const b = new RawBuilder();
		const c = b.add(b.body, { r: [0, 0, 400, 96], style: BLOCK });
		const multi = b.leaf(
			c,
			{ tag: "p", r: [0, 0, 400, 48], style: BLOCK },
			{ chars: "A long paragraph", lines: 2, rect: [0, 3, 390, 42] },
		);
		const single = b.leaf(
			c,
			{ tag: "p", r: [0, 72, 400, 24], style: BLOCK },
			{ chars: "Short", rect: [0, 75, 40, 18], run: RUN },
		);
		const { root, stack } = infer(b, c);
		expect(stack.mode).toBe("VERTICAL");
		expect(kid(root, multi).child).toMatchObject({
			sizingH: "FILL",
			sizingV: "HUG",
		});
		expect(kid(root, single).child).toMatchObject({
			sizingH: "HUG",
			sizingV: "HUG",
		});
	});
});

describe("tolerance", () => {
	function offBy(dx: number, mode: Mode) {
		const b = new RawBuilder();
		const { c } = row(
			b,
			{ cg: "10px", ai: "flex-start" },
			[0, 0, 400, 50],
			[
				[0, 0, 50, 50],
				[60, 0, 50, 50],
				[120, 0, 50, 50],
				[180 + dx, 0, 50, 50],
			],
		);
		return infer(b, c, mode).f;
	}
	it("exact: 0.6 px passes, 1.5 px fails; relaxed accepts 1.5 px", () => {
		expect(offBy(0.6, "exact").layout).toBeDefined();
		expect(offBy(1.5, "exact").layout).toBeUndefined();
		expect(offBy(1.5, "relaxed").layout).toBeDefined();
	});
});

describe("simulateStack golden positions", () => {
	const box = { x: 0, y: 0, w: 100, h: 50 };
	const inset = { top: 0, right: 0, bottom: 0, left: 0 };
	const kids = [
		{ w: 20, h: 10 },
		{ w: 20, h: 20 },
	];
	const xs = (primary: Parameters<typeof simulateStack>[0]["primary"]) =>
		simulateStack({
			mode: "HORIZONTAL",
			box,
			inset,
			gap: 10,
			primary,
			counter: "MIN",
			children: kids,
		}).map((b) => b.x);
	it("each primary alignment", () => {
		expect(xs("MIN")).toEqual([0, 30]);
		expect(xs("CENTER")).toEqual([25, 55]);
		expect(xs("MAX")).toEqual([50, 80]);
		expect(xs("SPACE_BETWEEN")).toEqual([0, 80]);
		expect(xs("SPACE_AROUND")).toEqual([15, 65]);
		expect(xs("SPACE_EVENLY")).toEqual([20, 60]);
	});
	it("counter alignment, FILL on both axes, padding", () => {
		const ys = (counter: "MIN" | "CENTER" | "MAX") =>
			simulateStack({
				mode: "HORIZONTAL",
				box,
				inset,
				gap: 0,
				primary: "MIN",
				counter,
				children: kids,
			}).map((b) => b.y);
		expect(ys("MIN")).toEqual([0, 0]);
		expect(ys("CENTER")).toEqual([20, 15]);
		expect(ys("MAX")).toEqual([40, 30]);
		const fill = simulateStack({
			mode: "VERTICAL",
			box,
			inset: { top: 5, right: 5, bottom: 5, left: 5 },
			gap: 0,
			primary: "MIN",
			counter: "MIN",
			children: [
				{ w: 10, h: 10, fillCounter: true },
				{ w: 10, h: 10, fillMain: true },
			],
		});
		expect(fill).toEqual([
			{ x: 5, y: 5, w: 90, h: 10 },
			{ x: 5, y: 15, w: 10, h: 30 },
		]);
	});
	it("wrap lines and SPACE_BETWEEN line distribution", () => {
		const wrap = simulateStack({
			mode: "HORIZONTAL",
			box: { x: 0, y: 0, w: 50, h: 100 },
			inset,
			gap: 10,
			counterGap: 5,
			primary: "MIN",
			counter: "MIN",
			wrap: true,
			children: [
				{ w: 20, h: 10 },
				{ w: 20, h: 20 },
				{ w: 20, h: 10 },
			],
		});
		expect(wrap.map((b) => [b.x, b.y])).toEqual([
			[0, 0],
			[30, 0],
			[0, 25],
		]);
		const spread = simulateStack({
			mode: "HORIZONTAL",
			box: { x: 0, y: 0, w: 30, h: 100 },
			inset,
			gap: 0,
			primary: "MIN",
			counter: "MIN",
			wrap: true,
			alignContent: "SPACE_BETWEEN",
			children: [
				{ w: 20, h: 10 },
				{ w: 20, h: 10 },
			],
		});
		expect(spread.map((b) => b.y)).toEqual([0, 90]);
	});
	it("simulateGrid places tracks and aligns in cells", () => {
		const out = simulateGrid({
			box: { x: 0, y: 0, w: 210, h: 100 },
			inset: { top: 0, right: 0, bottom: 0, left: 0 },
			columns: [100, 100],
			rows: [50],
			columnGap: 10,
			rowGap: 0,
			children: [
				{
					row: 0,
					column: 1,
					rowSpan: 1,
					columnSpan: 1,
					w: 20,
					h: 10,
					horizontalAlign: "CENTER",
					verticalAlign: "MAX",
				},
				{
					row: 0,
					column: 0,
					rowSpan: 1,
					columnSpan: 2,
					w: 0,
					h: 0,
					fillH: true,
					fillV: true,
					horizontalAlign: "AUTO",
					verticalAlign: "AUTO",
				},
			],
		});
		expect(out).toEqual([
			{ x: 150, y: 40, w: 20, h: 10 },
			{ x: 0, y: 0, w: 210, h: 50 },
		]);
	});
});

describe("HUG legality (§7.4)", () => {
	it("a grid whose geometry hugs but has FLEX columns stays FIXED on that axis", () => {
		const b = new RawBuilder();
		const c = b.add(b.body, {
			r: [0, 0, 210, 50],
			style: { d: "inline-grid", gtc: "100px 100px", gtr: "50px", cg: "10px" },
		});
		b.box(c, [0, 0, 100, 50]);
		b.box(c, [110, 0, 100, 50]);
		const g = infer(b, c).grid;
		expect(g.columns.every((t) => t.type === "FLEX")).toBe(true);
		expect(g.sizingH).toBe("FIXED");
		expect(g.sizingV).toBe("HUG");
		// The legality pass also repairs a hand-made illegal state.
		const f = mustFind(infer(b, c).root, `f0:n${c}`, "FRAME");
		(f.layout as GridLayoutSpec).sizingH = "HUG";
		expect(enforceHugLegality(f)).toBe(1);
		expect((f.layout as GridLayoutSpec).sizingH).toBe("FIXED");
	});

	it("a stack that would HUG an axis with a FILL child on it becomes FIXED (both axes)", () => {
		const child: SpecNode = {
			type: "RECT",
			id: "c",
			name: "c",
			tag: "div",
			box: { x: 0, y: 0, w: 10, h: 10 },
			flow: "in",
			fills: [],
			synthetic: "placeholder",
			child: { positioning: "AUTO", sizingH: "FILL", sizingV: "FILL" },
		};
		const f: FrameSpec = {
			type: "FRAME",
			id: "f",
			name: "f",
			tag: "div",
			box: { x: 0, y: 0, w: 10, h: 10 },
			flow: "in",
			fills: [],
			clips: false,
			padding: { top: 0, right: 0, bottom: 0, left: 0 },
			children: [child],
			layout: {
				mode: "HORIZONTAL",
				wrap: false,
				itemSpacing: 0,
				primaryAlign: "MIN",
				counterAlign: "MIN",
				padding: { top: 0, right: 0, bottom: 0, left: 0 },
				sizingH: "HUG",
				sizingV: "HUG",
				strokesIncludedInLayout: false,
				source: "flex",
			},
			child: { positioning: "AUTO", sizingH: "HUG", sizingV: "HUG" },
		};
		expect(enforceHugLegality(f)).toBe(2);
		expect(f.layout).toMatchObject({ sizingH: "FIXED", sizingV: "FIXED" });
		expect(f.child).toMatchObject({ sizingH: "FIXED", sizingV: "FIXED" });
	});
});
