/**
 * normalize.ts (html.md §6, §16 normalize.test.ts). Hand-written RawCaptures: JSON fixtures in
 * tests/fixtures/html-import/raw/ and small ones built with RawBuilder.
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { finishFrame } from "../../src/core/html-import/frame-spec";
import {
	mergePseudo,
	normalizeCapture,
} from "../../src/core/html-import/normalize";
import type {
	FrameSpec,
	ImageSpec,
	PaintSpec,
	RawCapture,
	RectSpec,
	SvgSpec,
	TextSpec,
} from "../../src/core/html-import/types";
import { WarningCollector } from "../../src/core/html-import/warnings";
import {
	all,
	BLOCK,
	ctxFor,
	mustFind,
	RawBuilder,
	RUN,
	snapshotOf,
} from "./raw-builder";

const FIXTURES = path.join(__dirname, "..", "fixtures", "html-import", "raw");
function fixture(name: string): RawCapture {
	return JSON.parse(
		readFileSync(path.join(FIXTURES, name), "utf8"),
	) as RawCapture;
}

function solid(p: PaintSpec | undefined) {
	if (!p || p.type !== "SOLID") throw new Error(`not solid: ${p?.type}`);
	return p.color;
}

describe("card fixture (border, radius, shadow, image, text)", () => {
	const raw = fixture("card.json");
	const viewport = {
		width: 800,
		height: 600,
		name: "Desktop",
		deviceScaleFactor: 1,
		mobile: false,
	};
	const ctx = ctxFor({ vw: 800 }, { viewport });
	const res = normalizeCapture(raw, ctx);
	const frame = res.frames[0];
	if (!frame) throw new Error("no frame");
	const root = frame.root;

	it("propagates body's background to the root frame and doesn't repaint it on body", () => {
		const c = solid(root.fills[0]);
		expect(c.r).toBeCloseTo(248 / 255);
		expect(root).toMatchObject({
			isRoot: true,
			clips: true,
			box: { x: 0, y: 0, w: 800, h: 600 },
		});
		expect(root.name).toBe("example.com — Desktop");
		expect(mustFind(root, "f0:n1", "FRAME").fills).toEqual([]);
	});

	it("maps the card's border, radius, shadows (reversed) and clip", () => {
		const card = mustFind(root, "f0:n2", "FRAME");
		expect(card.name).toBe("Article");
		expect(card.strokes).toMatchObject({
			weights: { top: 1, right: 1, bottom: 1, left: 1 },
			align: "INSIDE",
			style: "SOLID",
		});
		expect(card.radius).toEqual({
			topLeft: 12,
			topRight: 12,
			bottomRight: 12,
			bottomLeft: 12,
		});
		expect(card.effects?.map((e) => e.type)).toEqual([
			"DROP_SHADOW",
			"DROP_SHADOW",
		]);
		// CSS lists the top shadow first; Figma's list is reversed.
		expect(card.effects?.[0]).toMatchObject({
			offset: { x: 0, y: 2 },
			radius: 4,
			spread: -2,
		});
		expect(card.clips).toBe(true);
		expect(card.padding).toEqual({ top: 16, right: 16, bottom: 16, left: 16 });
	});

	it("requests the image and fits it (cover → FILL) with its own radius", () => {
		const img = mustFind(root, "f0:n3", "IMAGE");
		expect(img).toMatchObject({
			scaleMode: "FILL",
			name: "Image — Mountains at dawn",
			radius: { topLeft: 8 },
		});
		expect(res.imageRequests).toEqual([
			{
				key: img.image,
				url: "https://example.com/mountains.jpg",
				kind: "img",
				natural: [1200, 800],
				nodes: ["f0:n3"],
			},
		]);
	});

	it("text leaves take the element's place with the element's line box", () => {
		const h3 = mustFind(root, "f0:n4", "TEXT");
		expect(h3).toMatchObject({
			characters: "Card title",
			autoResize: "WIDTH_AND_HEIGHT",
			align: "LEFT",
			box: { x: 57, y: 233, h: 28 },
		});
		expect(h3.runs[0]).toMatchObject({
			size: 20,
			weight: 600,
			lineHeight: { unit: "PIXELS", value: 28 },
		});
		const p = mustFind(root, "f0:n5", "TEXT");
		expect(p).toMatchObject({
			autoResize: "HEIGHT",
			box: { x: 57, y: 277, w: 286, h: 48 },
		});
	});

	it("finishes into a vertical stack that hugs its content", () => {
		const done = finishFrame(
			normalizeCapture(fixture("card.json"), ctxFor({ vw: 800 }, { viewport }))
				.frames[0] as never,
			{
				autoLayout: "exact",
				simplify: "safe",
				maxLayers: 4000,
				rasterMaxCount: 30,
			},
		);
		const card = mustFind(done.root, "f0:n2", "FRAME");
		expect(card.layout).toMatchObject({
			mode: "VERTICAL",
			itemSpacing: 16,
			padding: { top: 16, left: 16 },
			strokesIncludedInLayout: true,
			sizingV: "HUG",
		});
		expect(mustFind(done.root, "f0:n3").child).toMatchObject({
			sizingH: "FILL",
		});
		expect(mustFind(done.root, "f0:n5").child).toMatchObject({
			sizingH: "FILL",
			sizingV: "HUG",
		});
		expect(mustFind(done.root, "f0:n4").child).toMatchObject({
			sizingH: "HUG",
			sizingV: "HUG",
		});
		expect(done.meta).toBeUndefined();
	});
});

describe("paragraph fixture", () => {
	it("strong/a/em → one TEXT with 4 runs and a hyperlink; inline elements are not layers", () => {
		const res = normalizeCapture(
			fixture("paragraph.json"),
			ctxFor({ vw: 800 }),
		);
		const root = res.frames[0]?.root as FrameSpec;
		const texts = all(root).filter((n): n is TextSpec => n.type === "TEXT");
		expect(texts).toHaveLength(1);
		const t = texts[0] as TextSpec;
		expect(t.characters).toBe("Read docs here now");
		expect(t.runs.map((r) => [r.start, r.end])).toEqual([
			[0, 5],
			[5, 9],
			[9, 14],
			[14, 18],
		]);
		expect(t.runs[1]?.weight).toBe(700);
		expect(t.runs[2]).toMatchObject({
			href: "https://example.com/guide",
			decoration: "UNDERLINE",
			decorationStyle: "SOLID",
		});
		expect(t.runs[3]?.italic).toBe(true);
		expect(t.runs[0]?.fontStack).toEqual(["Georgia", "serif"]);
		expect(all(root).some((n) => n.tag === "strong")).toBe(false);
	});
});

describe("paints", () => {
	it("background layers: color at the bottom, CSS-first layer on top (reversed)", () => {
		const b = new RawBuilder();
		b.images.push({ url: "https://example.com/tile.png", kind: "bg" });
		const el = b.box(b.body, [0, 0, 200, 100], {
			bg: "rgb(0, 0, 255)",
			bgi: 'linear-gradient(rgb(255, 0, 0), rgb(0, 0, 0)), url("https://example.com/tile.png")',
			bgs: "cover, auto",
			bgr: "repeat, repeat",
			bgbm: "multiply, normal",
		});
		const f = mustFind(
			normalizeCapture(b.build(), ctxFor(b)).frames[0]?.root as FrameSpec,
			`f0:n${el}`,
			"FRAME",
		);
		expect(f.fills.map((p) => p.type)).toEqual([
			"SOLID",
			"IMAGE",
			"GRADIENT_LINEAR",
		]);
		expect(f.fills[2]?.blendMode).toBe("MULTIPLY");
		expect(f.fills[1]).toMatchObject({ scaleMode: "TILE" });
		// The tile's natural size is unknown until the bytes are read: the fit stays pending.
		expect(
			(f.fills[1] as Extract<PaintSpec, { type: "IMAGE" }>).fit,
		).toMatchObject({ size: "auto", repeat: "repeat" });
	});

	it("an uncovered no-repeat background image with an explicit size gets its own rect", () => {
		const b = new RawBuilder();
		b.images.push({ url: "https://example.com/search.svg", kind: "bg" });
		const el = b.box(b.body, [10, 10, 200, 40], {
			bg: "rgb(255, 255, 255)",
			bgi: 'url("https://example.com/search.svg")',
			bgs: "16px 16px",
			bgr: "no-repeat",
			bgp: "calc(100% - 12px) 50%",
		});
		const f = mustFind(
			normalizeCapture(b.build(), ctxFor(b)).frames[0]?.root as FrameSpec,
			`f0:n${el}`,
			"FRAME",
		);
		expect(f.fills.map((p) => p.type)).toEqual(["SOLID"]);
		const rect = f.children[0] as RectSpec;
		expect(rect).toMatchObject({
			type: "RECT",
			synthetic: "background",
			box: { x: 182, y: 22, w: 16, h: 16 },
		});
	});

	it("background-clip:text → the text node carries the gradient; the element paints nothing", () => {
		const b = new RawBuilder();
		const h = b.leaf(
			b.body,
			{
				tag: "h1",
				r: [0, 0, 400, 48],
				style: {
					d: "block",
					bgi: "linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255))",
					bgc: "text",
					wbgc: "text",
				},
			},
			{
				chars: "Gradient",
				run: { ...RUN, fz: "40px", lh: "48px", tfc: "rgba(0, 0, 0, 0)" },
				rect: [0, 4, 180, 40],
			},
		);
		const root = normalizeCapture(b.build(), ctxFor(b)).frames[0]
			?.root as FrameSpec;
		const t = mustFind(root, `f0:n${h}`, "TEXT");
		expect(t.fills?.[0]?.type).toBe("GRADIENT_LINEAR");
		expect(t.runs[0]?.color.a).toBe(0);
	});

	it("per-side border colors → stroke in the dominant color plus side overlays", () => {
		const b = new RawBuilder();
		const side = (c: string) => ({ w: "2px", s: "solid", c });
		const s = {
			t: side(RED_),
			r: side(RED_),
			b: side("rgb(0, 0, 255)"),
			l: side(RED_),
		};
		const el = b.box(b.body, [0, 0, 100, 50], {
			bg: "rgb(255, 255, 255)",
			btw: s.t.w,
			bts: s.t.s,
			btc: s.t.c,
			brw: s.r.w,
			brs: s.r.s,
			brc: s.r.c,
			bbw: s.b.w,
			bbs: "dashed",
			bbc: s.b.c,
			blw: s.l.w,
			bls: s.l.s,
			blc: s.l.c,
		});
		const f = mustFind(
			normalizeCapture(b.build(), ctxFor(b)).frames[0]?.root as FrameSpec,
			`f0:n${el}`,
			"FRAME",
		);
		expect(f.strokes).toMatchObject({
			color: { r: 1, b: 0 },
			weights: { top: 2, right: 2, bottom: 0, left: 2 },
			style: "SOLID",
		});
		expect(f.sideOverlays).toEqual([
			{ side: "bottom", color: { r: 0, g: 0, b: 1, a: 1 }, width: 2 },
		]);
	});

	it("dashed/dotted/double borders", () => {
		const b = new RawBuilder();
		const border = (st: string) => ({
			btw: "3px",
			brw: "3px",
			bbw: "3px",
			blw: "3px",
			bts: st,
			brs: st,
			bbs: st,
			bls: st,
			btc: RED_,
			brc: RED_,
			bbc: RED_,
			blc: RED_,
		});
		const a = b.box(b.body, [0, 0, 50, 50], border("dashed"));
		const c = b.box(b.body, [0, 60, 50, 50], border("dotted"));
		const d = b.box(b.body, [0, 120, 50, 50], border("double"));
		const ctx = ctxFor(b);
		const root = normalizeCapture(b.build(), ctx).frames[0]?.root as FrameSpec;
		expect(mustFind(root, `f0:n${a}`, "FRAME").strokes).toMatchObject({
			style: "DASHED",
			dash: [6, 6],
		});
		expect(mustFind(root, `f0:n${c}`, "FRAME").strokes).toMatchObject({
			style: "DOTTED",
			dash: [3, 3],
			cap: "ROUND",
		});
		expect(mustFind(root, `f0:n${d}`, "FRAME").strokes?.style).toBe("SOLID");
		expect(ctx.warnings.has("BORDER_STYLE_APPROXIMATED")).toBe(true);
	});

	it("color(display-p3 1 0 0) keeps p3 and css on the paint", () => {
		const b = new RawBuilder();
		const el = b.box(b.body, [0, 0, 10, 10], { bg: "color(display-p3 1 0 0)" });
		const f = mustFind(
			normalizeCapture(b.build(), ctxFor(b)).frames[0]?.root as FrameSpec,
			`f0:n${el}`,
			"FRAME",
		);
		expect(solid(f.fills[0])).toEqual({
			r: 1,
			g: 0,
			b: 0,
			a: 1,
			css: "color(display-p3 1 0 0)",
			p3: { r: 1, g: 0, b: 0 },
		});
	});

	it("opacity, blend mode, blur, backdrop blur, outline and unsupported filters", () => {
		const b = new RawBuilder();
		const el = b.box(b.body, [0, 0, 10, 10], {
			op: "0.5",
			mbm: "plus-lighter",
			fi: "blur(3px) sepia(1)",
			bf: "blur(8px)",
			ols: "solid",
			olw: "2px",
			olc: "rgb(0, 0, 0)",
		});
		const ctx = ctxFor(b, { options: { rasterizeUnsupported: false } });
		const f = mustFind(
			normalizeCapture(b.build(), ctx).frames[0]?.root as FrameSpec,
			`f0:n${el}`,
			"FRAME",
		);
		expect(f).toMatchObject({ opacity: 0.5, blendMode: "LINEAR_DODGE" });
		expect(f.effects).toEqual([
			{ type: "LAYER_BLUR", radius: 6 },
			{ type: "BACKGROUND_BLUR", radius: 16 },
		]);
		expect(f.strokes).toMatchObject({ align: "OUTSIDE", weights: { top: 2 } });
		expect(ctx.warnings.has("FILTER_IGNORED")).toBe(true);
	});

	it("visibility:hidden parent paints nothing; its visible child still paints", () => {
		const b = new RawBuilder();
		const parent = b.box(b.body, [0, 0, 100, 100], {}, { extra: { vh: 1 } });
		const child = b.box(parent, [10, 10, 20, 20], { bg: "rgb(0, 128, 0)" });
		const root = normalizeCapture(b.build(), ctxFor(b)).frames[0]
			?.root as FrameSpec;
		expect(mustFind(root, `f0:n${parent}`, "FRAME").fills).toEqual([]);
		expect(mustFind(root, `f0:n${child}`, "FRAME").fills).toHaveLength(1);
	});
});

const RED_ = "rgb(255, 0, 0)";

describe("spread rule (§6.2)", () => {
	const shadow = "rgba(0, 0, 0, 0.5) 0px 0px 0px 4px";
	it("filled frame, nothing overflowing → clips", () => {
		const b = new RawBuilder();
		const el = b.box(b.body, [0, 0, 100, 100], { sh: shadow });
		b.box(el, [10, 10, 20, 20]);
		const f = mustFind(
			normalizeCapture(b.build(), ctxFor(b)).frames[0]?.root as FrameSpec,
			`f0:n${el}`,
			"FRAME",
		);
		expect(f.clips).toBe(true);
		expect(f.effects?.[0]).toMatchObject({ spread: 4 });
	});

	it("filled frame with an overflowing child → a Shadow rect carries the shadow", () => {
		const b = new RawBuilder();
		const el = b.box(b.body, [0, 0, 100, 100], { sh: shadow });
		b.box(el, [80, 80, 50, 50]);
		const f = mustFind(
			normalizeCapture(b.build(), ctxFor(b)).frames[0]?.root as FrameSpec,
			`f0:n${el}`,
			"FRAME",
		);
		expect(f.clips).toBe(false);
		expect(f.effects).toBeUndefined();
		expect(f.children[0]).toMatchObject({
			type: "RECT",
			name: "Shadow",
			synthetic: "shadow",
			effects: [{ spread: 4 }],
		});
	});

	it("no fill → spread dropped with SPREAD_DROPPED", () => {
		const b = new RawBuilder();
		const el = b.add(b.body, {
			r: [0, 0, 100, 100],
			style: { d: "block", sh: shadow },
		});
		const ctx = ctxFor(b);
		const f = mustFind(
			normalizeCapture(b.build(), ctx).frames[0]?.root as FrameSpec,
			`f0:n${el}`,
			"FRAME",
		);
		expect(f.effects?.[0]).toMatchObject({ spread: 0 });
		expect(ctx.warnings.has("SPREAD_DROPPED")).toBe(true);
	});
});

describe("text", () => {
	it("decorations: dashed → DOTTED and double → SOLID; underline offsets; skip-ink none", () => {
		const b = new RawBuilder();
		const p = b.leaf(
			b.body,
			{ tag: "p", r: [0, 0, 300, 24], style: BLOCK },
			{
				chars: "one two three",
				runs: [
					[
						0,
						4,
						{
							...RUN,
							tdl: "underline",
							tds: "dashed",
							tuo: "3px",
							tdsi: "none",
						},
					],
					[4, 8, { ...RUN, tdl: "underline", tds: "double", tuo: "10%" }],
					[8, 13, { ...RUN, tdl: "line-through", tuo: "auto" }],
				],
				rect: [0, 3, 120, 18],
			},
		);
		const ctx = ctxFor(b);
		const t = mustFind(
			normalizeCapture(b.build(), ctx).frames[0]?.root as FrameSpec,
			`f0:n${p}`,
			"TEXT",
		);
		expect(t.runs[0]).toMatchObject({
			decorationStyle: "DOTTED",
			decorationOffset: { unit: "PIXELS", value: 3 },
			decorationSkipInk: false,
		});
		expect(t.runs[1]).toMatchObject({
			decorationStyle: "SOLID",
			decorationOffset: { unit: "PERCENT", value: 10 },
		});
		expect(t.runs[2]).toMatchObject({
			decoration: "STRIKETHROUGH",
			decorationOffset: { unit: "AUTO" },
		});
		expect(ctx.warnings.count("DECORATION_STYLE_APPROXIMATED")).toBe(2);
	});

	it("a padded leaf becomes a frame holding the text; text-shadow shared by all runs → effect", () => {
		const b = new RawBuilder();
		const btn = b.leaf(
			b.body,
			{
				tag: "button",
				r: [0, 0, 120, 40],
				cr: [16, 8, 88, 24],
				style: {
					d: "inline-block",
					bg: "rgb(37, 99, 235)",
					pt: "8px",
					pb: "8px",
					pl: "16px",
					pr: "16px",
				},
			},
			{
				chars: "Get started",
				run: { ...RUN, tsh: "rgba(0, 0, 0, 0.5) 1px 1px 2px" },
				rect: [16, 11, 88, 18],
				ta: "center",
			},
		);
		const root = normalizeCapture(b.build(), ctxFor(b)).frames[0]
			?.root as FrameSpec;
		const f = mustFind(root, `f0:n${btn}`, "FRAME");
		expect(f.name).toBe("Button — Get started");
		const t = mustFind(root, `f0:n${btn}~text`, "TEXT");
		expect(t).toMatchObject({
			align: "CENTER",
			box: { x: 16, y: 8, w: 88, h: 24 },
		});
		expect(t.effects).toEqual([
			{
				type: "DROP_SHADOW",
				color: expect.objectContaining({ a: 0.5 }),
				offset: { x: 1, y: 1 },
				radius: 2,
				spread: 0,
			},
		]);
	});

	it("truncation and line clamp", () => {
		const b = new RawBuilder();
		const e = b.leaf(
			b.body,
			{
				tag: "p",
				r: [0, 0, 200, 24],
				style: { d: "block", ox: "hidden", oy: "hidden" },
			},
			{
				chars: "long text",
				ws: "nowrap",
				rect: [0, 3, 400, 18],
				extra: { trunc: 1 },
			},
		);
		const c = b.leaf(
			b.body,
			{ tag: "p", r: [0, 30, 200, 48], style: BLOCK },
			{
				chars: "clamped",
				lines: 2,
				rect: [0, 33, 200, 66],
				extra: { clamp: 2 },
			},
		);
		const root = normalizeCapture(b.build(), ctxFor(b)).frames[0]
			?.root as FrameSpec;
		expect(mustFind(root, `f0:n${e}`, "TEXT")).toMatchObject({
			autoResize: "NONE",
			truncation: { maxLines: 1 },
			box: { w: 200, h: 24 },
		});
		expect(mustFind(root, `f0:n${c}`, "TEXT")).toMatchObject({
			autoResize: "HEIGHT",
			truncation: { maxLines: 2 },
			box: { y: 30, h: 48 },
		});
	});

	it("anonymous text grows glyph rects to whole line boxes", () => {
		const b = new RawBuilder();
		const div = b.box(b.body, [0, 0, 300, 100], { bg: "rgba(0, 0, 0, 0)" });
		b.box(div, [0, 0, 300, 40]);
		const t = b.anon(div, [0, 43, 80, 18], {
			chars: "after",
			rect: [0, 43, 80, 18],
		});
		const root = normalizeCapture(b.build(), ctxFor(b)).frames[0]
			?.root as FrameSpec;
		expect(mustFind(root, `f0:n${t}`, "TEXT").box).toEqual({
			x: 0,
			y: 40,
			w: 80,
			h: 24,
		});
	});

	it("inline decoration → wrapper with fragment rects behind the text", () => {
		const b = new RawBuilder();
		const decorStyle = b.style({
			d: "inline",
			bg: "rgb(254, 240, 138)",
			pl: "4px",
			pr: "4px",
			rtl: "3px",
			rtr: "3px",
			rbr: "3px",
			rbl: "3px",
		});
		const p = b.leaf(
			b.body,
			{ tag: "p", r: [0, 0, 200, 48], style: BLOCK },
			{
				chars: "use the code inline here",
				lines: 2,
				rect: [0, 3, 190, 42],
				extra: {
					decor: [
						{
							rects: [
								[120, 2, 70, 20],
								[0, 26, 40, 20],
							],
							s: decorStyle,
						},
					],
				},
			},
		);
		const ctx = ctxFor(b);
		const root = normalizeCapture(b.build(), ctx).frames[0]?.root as FrameSpec;
		const f = mustFind(root, `f0:n${p}`, "FRAME");
		expect(f.children.map((c) => c.type)).toEqual(["RECT", "RECT", "TEXT"]);
		expect(f.children[0]).toMatchObject({
			synthetic: "decor",
			box: { x: 120, y: 2, w: 70, h: 20 },
			radius: { topLeft: 3 },
		});
		expect(ctx.warnings.has("INLINE_DECORATION_APPROXIMATED")).toBe(true);
	});
});

describe("mergePseudo", () => {
	function withPseudo(kind: "before" | "after", content = '"#1 "') {
		const b = new RawBuilder();
		const host = b.leaf(
			b.body,
			{ tag: "li", r: [40, 100, 200, 24], style: BLOCK },
			{ chars: "Item", rect: [70, 103, 30, 18] },
		);
		b.pseudoStyles.push({
			host,
			kind,
			s: b.style({ d: "inline", bg: "rgb(255, 0, 0)" }),
			rs: b.runStyle(),
			content,
		});
		return { b, host };
	}

	it("a ::before with a snapshot box becomes the host's first child with Chrome's generated text", () => {
		const { b, host } = withPseudo("before", "counter(item)");
		// The snapshot box is offset against the host's own snapshot box.
		const snap = snapshotOf(
			[],
			[
				{
					host,
					kind: "before",
					box: [45, 105, 20, 15],
					hostBox: [40, 100, 200, 24],
					text: "#1 ",
					lines: [[45, 105, 20, 15]],
					doc: 0,
				},
			],
		);
		const merged = mergePseudo(b.build(), snap);
		const kids = merged.children[host] as number[];
		const node = merged.nodes[kids[0] as number];
		expect(node).toMatchObject({
			tag: "::before",
			pseudo: "before",
			r: [45, 105, 20, 15],
			text: { chars: "#1 " },
		});
		const root = normalizeCapture(b.build(), ctxFor(b, { snapshot: snap }))
			.frames[0]?.root as FrameSpec;
		const hostFrame = mustFind(root, `f0:n${host}`, "FRAME");
		expect(hostFrame.children[0]?.name).toBe("::before");
		expect(
			all(hostFrame).some((n) => n.type === "TEXT" && n.characters === "#1 "),
		).toBe(true);
	});

	it("without a snapshot box the pseudo is dropped and counted", () => {
		const { b } = withPseudo("after");
		const ctx = ctxFor(b, { snapshot: snapshotOf([]) });
		normalizeCapture(b.build(), ctx);
		expect(ctx.warnings.count("PSEUDO_SKIPPED")).toBe(1);
		const ctx2 = ctxFor(b);
		normalizeCapture(b.build(), ctx2);
		expect(
			ctx2.warnings.list().find((w) => w.code === "PSEUDO_SKIPPED")?.examples,
		).toEqual(["no-snapshot"]);
	});

	it("an icon-font glyph whose family Figma lacks becomes a raster request (ICON_FONT_MISSING)", () => {
		const b = new RawBuilder();
		const host = b.add(b.body, {
			tag: "i",
			r: [0, 0, 16, 16],
			style: { d: "inline-block" },
			a: { cls: "fa fa-user" },
		});
		b.pseudoStyles.push({
			host,
			kind: "before",
			s: b.style({ d: "inline" }),
			rs: b.runStyle({ ...RUN, ff: '"Font Awesome 6 Free"' }),
			content: '"\\f007"',
		});
		const snap = snapshotOf(
			[],
			[{ host, kind: "before", box: [0, 0, 16, 16], text: "", doc: 0 }],
		);
		const ctx = ctxFor(b, {
			snapshot: snap,
			availableFamilies: new Set(["Inter"]),
		});
		const res = normalizeCapture(b.build(), ctx);
		expect(ctx.warnings.has("ICON_FONT_MISSING")).toBe(true);
		expect(res.rasterRequests).toEqual([
			expect.objectContaining({
				reason: "icon-font",
				rect: { x: 0, y: 0, width: 16, height: 16 },
				scale: 2,
			}),
		]);
		const root = res.frames[0]?.root as FrameSpec;
		expect(mustFind(root, `f0:n${host}`, "FRAME").name).toBe("Icon/user");
		// With the family available, the glyph stays text.
		const ctx2 = ctxFor(b, {
			snapshot: snap,
			availableFamilies: new Set(["Font Awesome 6 Free"]),
		});
		expect(normalizeCapture(b.build(), ctx2).rasterRequests).toEqual([]);
	});
});

describe("lists", () => {
	function list(
		tag: "ul" | "ol",
		start: number,
		styleType: string,
		reversed = false,
	) {
		const b = new RawBuilder();
		const ul = b.add(b.body, {
			tag,
			r: [0, 0, 300, 56],
			style: { d: "block", pl: "40px" },
			cr: [40, 0, 260, 56],
		});
		const a = b.leaf(
			ul,
			{ tag: "li", r: [40, 0, 260, 24], style: { d: "list-item" } },
			{ chars: "One", rect: [40, 3, 30, 18] },
		);
		const c = b.leaf(
			ul,
			{ tag: "li", r: [40, 32, 260, 24], style: { d: "list-item" } },
			{ chars: "Two", rect: [40, 35, 30, 18] },
		);
		(b.nodes[ul] as { list?: unknown }).list = {
			ordered: tag === "ol",
			start,
			reversed,
			styleType,
			items: [a, c],
		};
		return { b, ul };
	}

	it("a simple ul → one native UNORDERED list text", () => {
		const { b, ul } = list("ul", 1, "disc");
		const root = normalizeCapture(b.build(), ctxFor(b)).frames[0]
			?.root as FrameSpec;
		const t = mustFind(root, `f0:n${ul}~list`, "TEXT");
		expect(t.characters).toBe("One\nTwo");
		expect(t.list).toEqual({
			type: "UNORDERED",
			spacing: 8,
			ranges: [
				[0, 3],
				[4, 7],
			],
		});
		expect(t.runs.map((r) => [r.start, r.end])).toEqual([
			[0, 4],
			[4, 7],
		]);
		expect(t.box.x).toBeLessThan(40);
	});

	it("ol start=3 → markers written into the characters", () => {
		const { b, ul } = list("ol", 3, "decimal");
		const t = mustFind(
			normalizeCapture(b.build(), ctxFor(b)).frames[0]?.root as FrameSpec,
			`f0:n${ul}~list`,
			"TEXT",
		);
		expect(t.characters).toBe("3. One\n4. Two");
		expect(t.list).toBeUndefined();
		const r = list("ol", 1, "lower-roman", false);
		expect(
			mustFind(
				normalizeCapture(r.b.build(), ctxFor(r.b)).frames[0]?.root as FrameSpec,
				`f0:n${r.ul}~list`,
				"TEXT",
			).characters,
		).toBe("i. One\nii. Two");
		const g = list("ol", 1, "georgian");
		const ctx = ctxFor(g.b);
		normalizeCapture(g.b.build(), ctx);
		expect(ctx.warnings.has("LIST_MARKERS_APPROXIMATED")).toBe(true);
	});
});

describe("images (§6.5)", () => {
	function fitOf(
		of: string,
		natural: [number, number],
		box: [number, number],
		opp?: string,
	) {
		const b = new RawBuilder();
		const i = b.img(
			b.body,
			[0, 0, box[0], box[1]],
			"https://example.com/i.png",
			natural,
			{ style: { d: "block", of, ...(opp ? { opp } : {}) } },
		);
		return mustFind(
			normalizeCapture(b.build(), ctxFor(b)).frames[0]?.root as FrameSpec,
			`f0:n${i}`,
			"IMAGE",
		) as ImageSpec;
	}

	it("object-fit variants → scale modes", () => {
		expect(fitOf("cover", [400, 200], [100, 100]).scaleMode).toBe("FILL");
		expect(fitOf("contain", [400, 200], [100, 100]).scaleMode).toBe("FIT");
		expect(fitOf("fill", [200, 100], [400, 200]).scaleMode).toBe("FILL");
		expect(fitOf("fill", [400, 200], [100, 100])).toMatchObject({
			scaleMode: "CROP",
			imageTransform: [
				[1, 0, 0],
				[0, 1, 0],
			],
		});
		// none: the natural size at object-position (centered): shows the middle 100×100 of 400×200.
		expect(fitOf("none", [400, 200], [100, 100])).toMatchObject({
			scaleMode: "CROP",
			imageTransform: [
				[0.25, 0, 0.375],
				[0, 0.5, 0.25],
			],
		});
		// cover pinned to the top-left: a CROP showing the left part.
		expect(fitOf("cover", [400, 200], [100, 100], "0% 0%")).toMatchObject({
			scaleMode: "CROP",
			imageTransform: [
				[0.5, 0, 0],
				[0, 1, 0],
			],
		});
		expect(fitOf("scale-down", [50, 50], [100, 100]).scaleMode).toBe("CROP");
		expect(fitOf("scale-down", [500, 500], [100, 100]).scaleMode).toBe("FIT");
	});

	it("placeholder and skip modes; <img src=*.svg> requests an SVG with an image fallback", () => {
		const b = new RawBuilder();
		const i = b.img(
			b.body,
			[0, 0, 50, 50],
			"https://example.com/i.png",
			[10, 10],
			{ a: { alt: "Logo" } },
		);
		const placeholder = normalizeCapture(
			b.build(),
			ctxFor(b, { options: { images: "placeholder" } }),
		);
		expect(
			mustFind(placeholder.frames[0]?.root as FrameSpec, `f0:n${i}`, "RECT"),
		).toMatchObject({ name: "Image — Logo", synthetic: "placeholder" });
		expect(placeholder.imageRequests).toEqual([]);
		const skip = normalizeCapture(
			b.build(),
			ctxFor(b, { options: { images: "skip" } }),
		);
		expect(
			all(skip.frames[0]?.root as FrameSpec).some((n) => n.id === `f0:n${i}`),
		).toBe(false);
		const b2 = new RawBuilder();
		b2.images.push({ url: "https://example.com/logo.svg", kind: "svg-img" });
		const s = b2.add(b2.body, {
			k: "img",
			tag: "img",
			r: [0, 0, 32, 32],
			extra: { img: 0 },
		});
		const res = normalizeCapture(b2.build(), ctxFor(b2));
		const svg = mustFind(
			res.frames[0]?.root as FrameSpec,
			`f0:n${s}`,
			"SVG",
		) as SvgSpec;
		expect(svg).toMatchObject({
			svg: -1,
			svgRequest: res.svgImageRequests[0]?.key,
			fallbackImage: res.imageRequests[0]?.key,
		});
	});

	it("collector rasters become raster requests; tall ones are tiled at 4096 px", () => {
		const b = new RawBuilder(1000, 6000);
		const r = b.add(b.body, {
			k: "raster",
			tag: "canvas",
			r: [0, 100, 300, 3000],
			extra: { raster: "canvas" },
		});
		const res = normalizeCapture(b.build(), ctxFor(b));
		const node = mustFind(
			res.frames[0]?.root as FrameSpec,
			`f0:n${r}`,
			"FRAME",
		);
		expect(node.name).toBe("Raster — canvas");
		expect(node.children).toHaveLength(2);
		expect(res.rasterRequests.map((q) => q.rect.height)).toEqual([2048, 952]);
		const ph = new RawBuilder();
		const p = ph.add(ph.body, {
			k: "raster",
			tag: "video",
			r: [0, 0, 10, 10],
			extra: { raster: "video", ph: 1 },
		});
		expect(
			mustFind(
				normalizeCapture(ph.build(), ctxFor(ph)).frames[0]?.root as FrameSpec,
				`f0:n${p}`,
				"RECT",
			).synthetic,
		).toBe("placeholder");
	});
});

describe("roots (§6.7), fixed elements and transforms", () => {
	it("a page-level fixed header moves to the end of the root", () => {
		const b = new RawBuilder();
		const header = b.box(
			b.body,
			[0, 0, 1000, 60],
			{ po: "fixed", t: "0px", l: "0px", r: "0px" },
			{ tag: "header", extra: { fixed: 1 } },
		);
		b.box(b.body, [0, 60, 1000, 400]);
		const root = normalizeCapture(b.build(), ctxFor(b)).frames[0]
			?.root as FrameSpec;
		const last = root.children[root.children.length - 1];
		expect(last).toMatchObject({
			id: `f0:n${header}`,
			flow: "fixed",
			name: "Header",
			inset: { top: 0, left: 0, right: 0 },
		});
		expect(root.fixedChildren).toBe(1);
	});

	it("a selector root is relativized and inherits its first opaque ancestor background", () => {
		const b = new RawBuilder();
		const card = b.add(b.body, {
			r: [100, 200, 300, 150],
			style: BLOCK,
			a: { cls: "card" },
		});
		const child = b.box(card, [120, 220, 50, 50]);
		const raw = b.build({
			roots: [card],
			rootSelectors: [".card"],
			rootBackgrounds: ["rgb(1, 2, 3)"],
		});
		const frame = normalizeCapture(raw, ctxFor(b)).frames[0];
		expect(frame?.selector).toBe(".card");
		expect(frame?.root.box).toEqual({ x: 0, y: 0, w: 300, h: 150 });
		expect(solid(frame?.root.fills[0])).toMatchObject({
			r: 1 / 255,
			g: 2 / 255,
		});
		expect(mustFind(frame?.root as FrameSpec, `f0:n${child}`).box).toEqual({
			x: 20,
			y: 20,
			w: 50,
			h: 50,
		});
		expect(frame?.name).toBe("example.com — Card — Desktop");
	});

	it("height cap and horizontal overflow warnings; content below the cap is cut", () => {
		const b = new RawBuilder(1000, 20000);
		const below = b.box(b.body, [0, 17000, 100, 100]);
		const ctx = ctxFor(b, { options: { maxHeight: 16000 } });
		const res = normalizeCapture(b.build({ doc: { w: 1200, h: 20000 } }), ctx);
		expect(res.frames[0]?.root.box.h).toBe(16000);
		expect(
			all(res.frames[0]?.root as FrameSpec).some(
				(n) => n.id === `f0:n${below}`,
			),
		).toBe(false);
		expect(ctx.warnings.has("HEIGHT_CAPPED")).toBe(true);
		expect(ctx.warnings.has("HORIZONTAL_OVERFLOW")).toBe(true);
	});

	it("rotation is kept, translation folded into the subtree, scale applied with SCALE_APPROXIMATED", () => {
		const b = new RawBuilder();
		const rot = b.box(
			b.body,
			[100, 100, 40, 20],
			{},
			{ extra: { tf: "matrix(0.866025, 0.5, -0.5, 0.866025, 10, 0)|20 10" } },
		);
		const moved = b.box(
			b.body,
			[0, 300, 100, 50],
			{},
			{ extra: { tf: "matrix(1, 0, 0, 1, 5, -7)|50 25" } },
		);
		const inner = b.box(moved, [10, 310, 20, 20]);
		const scaled = b.add(b.body, {
			r: [0, 400, 100, 40],
			style: BLOCK,
			extra: { tf: "matrix(2, 0, 0, 2, 0, 0)|0 0" },
		});
		b.leaf(
			scaled,
			{ tag: "span", r: [0, 400, 50, 20], style: { d: "inline-block" } },
			{ chars: "big", rect: [0, 402, 30, 16] },
		);
		const skewed = b.box(
			b.body,
			[0, 500, 10, 10],
			{},
			{ extra: { tf: "matrix(1, 0, 0.36397, 1, 0, 0)|5 5" } },
		);
		const ctx = ctxFor(b);
		const root = normalizeCapture(b.build(), ctx).frames[0]?.root as FrameSpec;
		expect(mustFind(root, `f0:n${rot}`).transform).toMatchObject({
			rotation: 30,
			originX: 20,
			originY: 10,
			tx: 10,
		});
		expect(mustFind(root, `f0:n${rot}`).box).toMatchObject({ x: 110, y: 100 });
		expect(mustFind(root, `f0:n${moved}`).box).toEqual({
			x: 5,
			y: 293,
			w: 100,
			h: 50,
		});
		expect(mustFind(root, `f0:n${moved}`).transform).toBeUndefined();
		expect(mustFind(root, `f0:n${inner}`).box).toEqual({
			x: 15,
			y: 303,
			w: 20,
			h: 20,
		});
		expect(mustFind(root, `f0:n${scaled}`).box).toEqual({
			x: 0,
			y: 400,
			w: 200,
			h: 80,
		});
		expect(ctx.warnings.has("SCALE_APPROXIMATED")).toBe(true);
		expect(mustFind(root, `f0:n${skewed}`).box.w).toBe(10);
		expect(ctx.warnings.has("SKEW_IGNORED")).toBe(true);
	});

	it("truncated subtrees: the part below the last captured child becomes a raster", () => {
		const b = new RawBuilder();
		const list = b.box(b.body, [0, 0, 500, 600]);
		b.box(list, [0, 0, 500, 100]);
		const res = normalizeCapture(b.build({ truncatedAt: [list] }), ctxFor(b));
		const f = mustFind(
			res.frames[0]?.root as FrameSpec,
			`f0:n${list}`,
			"FRAME",
		);
		expect(f.children[f.children.length - 1]).toMatchObject({
			type: "IMAGE",
			raster: "truncated",
			flow: "abs",
			box: { x: 0, y: 100, w: 500, h: 500 },
		});
		expect(res.rasterRequests[0]).toMatchObject({
			reason: "truncated",
			rect: { y: 100, height: 500 },
		});
		expect(res.frames[0]?.truncated).toBe(true);
	});

	it("opacity-hidden sections → CONTENT_HIDDEN_BY_OPACITY with the count", () => {
		const b = new RawBuilder();
		const ctx = ctxFor(b);
		normalizeCapture(
			b.build({
				opacityHidden: [
					{ name: ".reveal", rect: [0, 0, 1000, 400] },
					{ name: ".reveal", rect: [0, 400, 1000, 400] },
				],
			}),
			ctx,
		);
		const w = ctx.warnings
			.list()
			.find((x) => x.code === "CONTENT_HIDDEN_BY_OPACITY");
		expect(w).toMatchObject({ count: 2, examples: [".reveal"] });
		expect(w?.message).toMatch(/^2 large sections were invisible/);
	});

	it("hints: cascade hints win over page-matcher var refs and reach runs", () => {
		const b = new RawBuilder();
		const p = b.leaf(
			b.body,
			{
				tag: "p",
				r: [0, 0, 100, 24],
				style: BLOCK,
				extra: { vr: { c: ["--old", "rgb(0, 0, 0)"], bg: ["--bg", "red"] } },
			},
			{ chars: "x", rect: [0, 3, 8, 18] },
		);
		const hints = { hints: new Map([[p, { color: "--fg" }]]), partial: false };
		const res = normalizeCapture(
			b.build(),
			ctxFor(b, {
				hints,
				hintValues: new Map([[p, { color: "rgb(17, 24, 39)" }]]),
			}),
		);
		const t = mustFind(res.frames[0]?.root as FrameSpec, `f0:n${p}`, "TEXT");
		expect(t.hints?.varRefs).toEqual({
			c: ["--fg", "rgb(17, 24, 39)"],
			bg: ["--bg", "red"],
		});
		expect(t.runs[0]?.varRefs?.c).toEqual(["--fg", "rgb(17, 24, 39)"]);
	});

	it("warnings collector is optional", () => {
		const b = new RawBuilder();
		const ctx = { ...ctxFor(b) } as Partial<ReturnType<typeof ctxFor>>;
		delete ctx.warnings;
		expect(() => normalizeCapture(b.build(), ctx as never)).not.toThrow();
		expect(new WarningCollector().size).toBe(0);
	});
});
