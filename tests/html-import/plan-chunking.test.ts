/**
 * planBuild / chunkOps / remapFailedParents (html.md §11.2, §16 plan-chunking.test.ts), on
 * hand-built FrameSpecRoots and on the real Chrome kitchen-sink capture.
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import type { FontPlan } from "../../src/core/html-import/fonts";
import {
	buildFrameSpecs,
	computeStats,
} from "../../src/core/html-import/frame-spec";
import { LIMITS } from "../../src/core/html-import/limits";
import {
	chunkOps,
	FRAME_GAP,
	planBuild,
	planFontsForFrames,
	RELAY_OVERHEAD_BYTES,
	remapFailedParents,
	rootLayerNames,
	SECTION_PADDING,
	sentCost,
	splitChunk,
} from "../../src/core/html-import/plan";
import { BUILD_CHUNK_SCRIPT, encodePayload } from "../../src/core/html-import/plugin-scripts";
import type {
	BuildOp,
	DomSnapshotSummary,
	FrameOp,
	FrameSpec,
	FrameSpecRoot,
	ModeLimits,
	RawCapture,
	RectOp,
	SpecNode,
	TextOp,
	TextSpec,
} from "../../src/core/html-import/types";
import { WarningCollector } from "../../src/core/html-import/warnings";

const Z = { top: 0, right: 0, bottom: 0, left: 0 };
const box = (x: number, y: number, w: number, h: number) => ({ x, y, w, h });
const FONT_PLAN: FontPlan = {
	byKey: new Map(),
	substitutions: [],
	used: [],
	fallback: { family: "Inter", style: "Regular" },
};

function fr(
	id: string,
	b: ReturnType<typeof box>,
	children: SpecNode[] = [],
	over: Partial<FrameSpec> = {},
): FrameSpec {
	return {
		type: "FRAME",
		id,
		name: id,
		tag: "div",
		box: b,
		flow: "in",
		fills: [],
		clips: false,
		padding: Z,
		children,
		...over,
	};
}

function txt(
	id: string,
	b: ReturnType<typeof box>,
	chars: string,
	over: Partial<TextSpec> = {},
): TextSpec {
	return {
		type: "TEXT",
		id,
		name: id,
		tag: "p",
		box: b,
		flow: "in",
		characters: chars,
		runs: [
			{
				start: 0,
				end: chars.length,
				fontStack: ["Inter"],
				weight: 400,
				italic: false,
				size: 16,
				lineHeight: { unit: "PIXELS", value: 24 },
				letterSpacing: 0,
				color: { r: 0, g: 0, b: 0, a: 1 },
				decoration: "NONE",
				textCase: "ORIGINAL",
				font: { family: "Inter", style: "Regular" },
			},
		],
		align: "LEFT",
		autoResize: "WIDTH_AND_HEIGHT",
		...over,
	};
}

function rootOf(
	frameIndex: number,
	w: number,
	h: number,
	children: SpecNode[],
	over: Partial<FrameSpec> = {},
): FrameSpecRoot {
	const root = fr(`f${frameIndex}:n0`, box(0, 0, w, h), children, {
		isRoot: true,
		...over,
	});
	return {
		frameIndex,
		name: `example.com — ${w}`,
		viewport: {
			width: w,
			height: 900,
			name: String(w),
			deviceScaleFactor: 1,
			mobile: w < 768,
		},
		root,
		svgs: [],
		zOrder: "chrome",
		layoutFallbacks: {},
		stats: computeStats(root),
		truncated: false,
	};
}

const stack = (
	mode: "HORIZONTAL" | "VERTICAL",
	over: Record<string, unknown> = {},
) => ({
	mode,
	wrap: false,
	itemSpacing: 10,
	primaryAlign: "MIN" as const,
	counterAlign: "MIN" as const,
	padding: { ...Z },
	sizingH: "FIXED" as const,
	sizingV: "FIXED" as const,
	strokesIncludedInLayout: false,
	source: "flex" as const,
	...over,
});

function plan(frames: FrameSpecRoot[], over: Record<string, unknown> = {}) {
	const warnings = new WarningCollector();
	const p = planBuild(frames, {
		req: { placement: { section: true }, limits: LIMITS.local },
		probe: { freeSpace: { x: 500, y: 40 } },
		importId: "abc123",
		images: (k) =>
			k.startsWith("missing")
				? null
				: { hash: `H(${k})`, width: 100, height: 50 },
		fontPlan: FONT_PLAN,
		sourceName: "example.com",
		warnings,
		...over,
	} as Parameters<typeof planBuild>[1]);
	return { p, warnings, ops: p.chunks.flatMap((c) => c.ops) };
}

describe("planBuild", () => {
	it("emits ops in pre-order (every parent before its children) with no ancestor lists", () => {
		const f = rootOf(0, 800, 600, [
			fr("f0:n1", box(0, 0, 800, 100), [
				txt("f0:n2", box(10, 10, 100, 24), "Hi"),
			]),
			fr("f0:n3", box(0, 100, 800, 500)),
		]);
		const { ops } = plan([f]);
		const seen = new Set(["@page", "@parent"]);
		for (const op of ops) {
			expect(seen.has(op.parent)).toBe(true);
			seen.add(op.id);
		}
		const allowed = new Set([
			"op",
			"id",
			"parent",
			"name",
			"rel",
			"tag",
			"keepId",
			"rot",
			"child",
			"opacity",
			"blendMode",
			"effects",
			"effectStyleId",
			"bind",
			"explicitModes",
			"fills",
			"strokes",
			"radius",
			"clips",
			"layout",
			"root",
			"characters",
			"runs",
			"align",
			"autoResize",
			"truncation",
			"paragraphIndent",
			"list",
			"stroke",
			"svg",
		]);
		for (const op of ops)
			for (const k of Object.keys(op)) expect(allowed.has(k)).toBe(true);
	});

	it("places the Section at free space and the frames left to right with 120 px gaps inside 80 px padding", () => {
		const a = rootOf(0, 1440, 900, []);
		const b = rootOf(1, 390, 2000, []);
		const { ops, p } = plan([a, b]);
		const sec = ops[0] as BuildOp;
		expect(sec).toMatchObject({
			op: "container",
			id: "@c",
			parent: "@page",
			name: "HTML import · example.com",
			tag: true,
		});
		expect(sec.rel).toEqual({
			x: 500,
			y: 40,
			w: 80 + 1440 + FRAME_GAP + 390 + SECTION_PADDING,
			h: 80 + 2000 + 80,
		});
		const roots = ops.filter((o) => (o as FrameOp).root);
		expect(roots.map((r) => r.rel)).toEqual([
			box(80, 80, 1440, 900),
			box(80 + 1440 + 120, 80, 390, 2000),
		]);
		expect(roots.every((r) => r.parent === "@c" && !r.tag && r.keepId)).toBe(
			true,
		);
		expect([...p.topLevel]).toEqual(["@c"]);
		expect(p.container).toEqual({
			kind: "section",
			name: "HTML import · example.com",
			parent: "@page",
		});
	});

	it("selector frames wrap every 4", () => {
		const frames = Array.from({ length: 6 }, (_, i) => ({
			...rootOf(i, 100, 50 + i, []),
			selector: ".card",
		}));
		const { ops } = plan(frames);
		const roots = ops
			.filter((o) => (o as FrameOp).root)
			.map((r) => [r.rel.x, r.rel.y]);
		expect(roots).toEqual([
			[80, 80],
			[300, 80],
			[520, 80],
			[740, 80],
			[80, 80 + 53 + 120],
			[300, 80 + 53 + 120],
		]);
	});

	it("section: false tags every root; in a frame parent the Section is skipped with a warning", () => {
		const frames = [rootOf(0, 400, 300, []), rootOf(1, 390, 300, [])];
		const parent = {
			id: "5:5",
			type: "FRAME" as const,
			name: "Board",
			pageId: "0:1",
			x: 0,
			y: 0,
			w: 2000,
			h: 2000,
			layoutMode: "NONE",
			freeSpace: { x: 10, y: 20 },
		};
		const { ops, p, warnings } = plan(frames, {
			req: {
				placement: { section: true, parentId: "5:5", name: "Landing" },
				limits: LIMITS.local,
			},
			probe: { freeSpace: { x: 0, y: 0 }, parent },
		});
		expect(warnings.has("SECTION_SKIPPED")).toBe(true);
		expect(ops.some((o) => o.op === "container")).toBe(false);
		expect(
			ops.filter((o) => o.tag).map((o) => [o.parent, o.rel.x, o.rel.y, o.name]),
		).toEqual([
			["@parent", 10, 20, "Landing — 400"],
			["@parent", 530, 20, "Landing — 390"],
		]);
		expect(p.container).toEqual({ kind: "parent", name: "Board" });
	});

	it("substitutes image hashes; an image that never resolved becomes a placeholder rect", () => {
		const img = {
			type: "IMAGE" as const,
			id: "f0:n1",
			name: "Hero",
			tag: "img",
			box: box(0, 0, 100, 50),
			flow: "in" as const,
			image: "v0:1",
			scaleMode: "FILL" as const,
		};
		const gone = { ...img, id: "f0:n2", name: "Gone", image: "missing:1" };
		const bg = fr("f0:n3", box(0, 60, 100, 100), [], {
			fills: [
				{ type: "IMAGE", image: "v0:2", scaleMode: "FILL" },
				{ type: "IMAGE", image: "missing:2", scaleMode: "FILL" },
			],
		});
		const { ops } = plan([rootOf(0, 400, 400, [img, gone, bg])]);
		const hero = ops.find((o) => o.id === "f0:n1") as RectOp;
		expect(hero.op).toBe("image");
		expect(hero.fills).toEqual([
			{ type: "IMAGE", imageHash: "H(v0:1)", scaleMode: "FILL", opacity: 1 },
		]);
		const ph = ops.find((o) => o.id === "f0:n2") as RectOp;
		expect(ph.op).toBe("rect");
		expect(ph.fills[0]).toMatchObject({ type: "SOLID" });
		expect((ops.find((o) => o.id === "f0:n3") as FrameOp).fills).toEqual([
			{ type: "IMAGE", imageHash: "H(v0:2)", scaleMode: "FILL", opacity: 1 },
		]);
	});

	it("resolves pending background fits with the natural size, and draws uncovered ones as their own rect", () => {
		const fit = {
			size: "50px 25px",
			position: "10px 10px",
			repeat: "no-repeat",
			area: box(0, 0, 200, 100),
			node: { w: 200, h: 100 },
		};
		const f = fr("f0:n1", box(0, 0, 200, 100), [], {
			fills: [{ type: "IMAGE", image: "v0:9", scaleMode: "FILL", fit }],
		});
		const { ops } = plan([rootOf(0, 400, 400, [f])]);
		expect((ops.find((o) => o.id === "f0:n1") as FrameOp).fills).toEqual([]);
		const bgRect = ops.find((o) => o.name === "Background image") as RectOp;
		expect(bgRect).toMatchObject({ parent: "f0:n1", rel: box(10, 10, 50, 25) });
		expect(bgRect.fills[0]).toMatchObject({
			type: "IMAGE",
			imageHash: "H(v0:9)",
		});
	});

	it("side overlays become Border/<side> rects drawn first, absolutely positioned in auto layout", () => {
		const f = fr(
			"f0:n1",
			box(0, 0, 200, 100),
			[txt("f0:n2", box(0, 0, 50, 20), "x")],
			{
				layout: stack("VERTICAL"),
				sideOverlays: [
					{ side: "bottom", color: { r: 1, g: 0, b: 0, a: 1 }, width: 2 },
				],
			},
		);
		const { ops } = plan([rootOf(0, 400, 400, [f])]);
		const kids = ops.filter((o) => o.parent === "f0:n1");
		expect(kids.map((k) => k.name)).toEqual(["Border/bottom", "f0:n2"]);
		expect(kids[0]?.rel).toEqual(box(0, 98, 200, 2));
		expect(kids[0]?.child?.positioning).toBe("ABSOLUTE");
	});

	it("finalize list is post-order with own HUG, child HUG and itemReverseZIndex", () => {
		const inner = fr(
			"f0:n2",
			box(0, 0, 100, 40),
			[txt("f0:n3", box(0, 0, 50, 20), "x")],
			{
				layout: stack("HORIZONTAL", { sizingH: "HUG", sizingV: "HUG" }),
				child: { positioning: "AUTO", sizingH: "HUG", sizingV: "HUG" },
			},
		);
		const outer = fr("f0:n1", box(0, 0, 400, 40), [inner], {
			layout: stack("VERTICAL", { sizingV: "HUG", itemReverseZIndex: true }),
			child: { positioning: "AUTO", sizingH: "FIXED", sizingV: "HUG" },
		});
		const { p } = plan([
			rootOf(0, 400, 400, [outer], { layout: stack("VERTICAL") }),
		]);
		expect(p.finalize.map((e) => e.id)).toEqual(["f0:n2", "f0:n1"]);
		expect(p.finalize[0]).toEqual({
			id: "f0:n2",
			ownH: true,
			ownV: true,
			childH: "HUG",
			childV: "HUG",
		});
		expect(p.finalize[1]).toEqual({
			id: "f0:n1",
			ownV: true,
			childV: "HUG",
			itemReverseZIndex: true,
		});
	});

	it("HUG legality is enforced again: a FLEX grid never hugs that axis; no HUG primary with a FILL child", () => {
		const cell = fr("f0:n2", box(0, 0, 100, 40), [], {
			child: {
				positioning: "AUTO",
				sizingH: "FILL",
				sizingV: "FIXED",
				grid: {
					row: 0,
					column: 0,
					rowSpan: 1,
					columnSpan: 1,
					horizontalAlign: "AUTO",
					verticalAlign: "AUTO",
				},
			},
		});
		const grid = fr("f0:n1", box(0, 0, 300, 40), [cell], {
			layout: {
				mode: "GRID",
				columns: [{ type: "FLEX", value: 1 }],
				rows: [{ type: "HUG" }],
				columnGap: 0,
				rowGap: 0,
				padding: { ...Z },
				sizingH: "HUG",
				sizingV: "HUG",
				strokesIncludedInLayout: false,
			},
		});
		const filler = fr("f0:n4", box(0, 0, 100, 40), [], {
			child: { positioning: "AUTO", sizingH: "FILL", sizingV: "FIXED" },
		});
		const row = fr("f0:n3", box(0, 50, 300, 40), [filler], {
			layout: stack("HORIZONTAL", { sizingH: "HUG", sizingV: "HUG" }),
		});
		const { p } = plan([
			rootOf(0, 400, 400, [grid, row], { layout: stack("VERTICAL") }),
		]);
		const g = p.finalize.find((e) => e.id === "f0:n1");
		expect(g?.ownH).toBeUndefined();
		const r = p.finalize.find((e) => e.id === "f0:n3");
		expect(r?.ownH).toBeUndefined();
		expect(r?.ownV).toBe(true);
	});

	it("SPACE_AROUND / SPACE_EVENLY become SPACE_BETWEEN with the edge space as padding", () => {
		const kids = [
			fr("f0:n2", box(25, 0, 50, 20)),
			fr("f0:n3", box(125, 0, 50, 20)),
		];
		const around = fr("f0:n1", box(0, 0, 200, 20), kids, {
			layout: stack("HORIZONTAL", { primaryAlign: "SPACE_AROUND" }),
		});
		const { ops } = plan([rootOf(0, 400, 400, [around])]);
		expect((ops.find((o) => o.id === "f0:n1") as FrameOp).layout).toMatchObject(
			{ primaryAlign: "SPACE_BETWEEN", padding: { left: 25, right: 25 } },
		);
		const evenly = fr(
			"f1:n1",
			box(0, 0, 210, 20),
			[fr("f1:n2", box(30, 0, 60, 20)), fr("f1:n3", box(120, 0, 60, 20))],
			{ layout: stack("HORIZONTAL", { primaryAlign: "SPACE_EVENLY" }) },
		);
		const r2 = plan([rootOf(1, 400, 400, [evenly])]);
		expect(
			(r2.ops.find((o) => o.id === "f1:n1") as FrameOp).layout,
		).toMatchObject({
			primaryAlign: "SPACE_BETWEEN",
			padding: { left: 30, right: 30 },
		});
	});

	it("text runs carry their planned font, fill and decoration; gradient text uses node fills", () => {
		const t = txt("f0:n1", box(0, 0, 200, 24), "Hello", {
			fills: [
				{
					type: "GRADIENT_LINEAR",
					stops: [
						{ position: 0, color: { r: 1, g: 0, b: 0, a: 1 } },
						{ position: 1, color: { r: 0, g: 0, b: 1, a: 1 } },
					],
					transform: [
						[1, 0, 0],
						[0, 1, 0],
					],
				},
			],
		});
		(t.runs[0] as TextSpec["runs"][number]).decoration = "UNDERLINE";
		(t.runs[0] as TextSpec["runs"][number]).decorationStyle = "DOTTED";
		const { ops } = plan([rootOf(0, 400, 400, [t])]);
		const op = ops.find((o) => o.id === "f0:n1") as TextOp;
		expect(op.fills?.[0]?.type).toBe("GRADIENT_LINEAR");
		expect(op.runs[0]).toMatchObject({
			s: 0,
			e: 5,
			font: { family: "Inter", style: "Regular" },
			deco: "UNDERLINE",
			decoStyle: "DOTTED",
		});
		expect(op.runs[0]?.fill).toBeUndefined();
	});

	it("rotation becomes rot about the transform origin", () => {
		const f = fr("f0:n1", box(10, 10, 40, 20), [], {
			transform: {
				rotation: 30,
				scaleX: 1,
				scaleY: 1,
				tx: 0,
				ty: 0,
				originX: 20,
				originY: 10,
			},
		});
		const { ops } = plan([rootOf(0, 400, 400, [f])]);
		expect(ops.find((o) => o.id === "f0:n1")?.rot).toEqual({
			angle: 30,
			ox: 20,
			oy: 10,
		});
	});

	it("page-level fixed children are listed for FINALIZE and keep their ids", () => {
		const btn = fr("f0:n9", box(1300, 800, 50, 50), [], {
			flow: "fixed",
			child: {
				positioning: "ABSOLUTE",
				sizingH: "FIXED",
				sizingV: "FIXED",
				constraints: { horizontal: "MAX", vertical: "MAX" },
			},
		});
		const { p, ops } = plan([
			rootOf(0, 1440, 900, [fr("f0:n1", box(0, 0, 1440, 900)), btn], {
				layout: stack("VERTICAL"),
				fixedChildren: 1,
			}),
		]);
		expect(p.fixed).toEqual([{ root: "f0:n0", ids: ["f0:n9"] }]);
		expect(ops.find((o) => o.id === "f0:n9")?.keepId).toBe(true);
	});

	it("design-system bindings flow into ops and each chunk lists only its own variables", () => {
		const f = fr("f0:n1", box(0, 0, 100, 100), [], {
			fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 } }],
			bind: {
				fills: ["V:bg"],
				fields: { paddingLeft: "V:sp" },
				effectStyleId: "S:e",
			},
		});
		const t = txt("f0:n2", box(0, 0, 10, 10), "x");
		(t.runs[0] as TextSpec["runs"][number]).bind = {
			textStyleId: "S:t",
			fields: { fill: "V:fg" },
		};
		const { p, ops } = plan([rootOf(0, 400, 400, [f, t])], {
			ds: {
				explicitModes: [{ collectionId: "C:1", modeId: "M:dark" }],
				svgColorBindings: {},
			},
		});
		const op = ops.find((o) => o.id === "f0:n1") as FrameOp;
		expect(op.bind).toEqual({
			fills: ["V:bg"],
			fields: { paddingLeft: "V:sp" },
		});
		expect(op.effectStyleId).toBe("S:e");
		const top = ops.find((o) => (o as FrameOp).root) as FrameOp;
		expect(top.explicitModes).toEqual([
			{ collectionId: "C:1", modeId: "M:dark" },
		]);
		expect((ops.find((o) => o.id === "f0:n2") as TextOp).runs[0]).toMatchObject(
			{ textStyleId: "S:t", bind: { fill: "V:fg" } },
		);
		expect(p.chunks[0]?.vars.sort()).toEqual(["V:bg", "V:fg", "V:sp"]);
		expect(p.chunks[0]?.collections).toEqual(["C:1"]);
	});
});

describe("design-system output through the planner (spec §10.5)", () => {
	it("side-overlay rects carry their fill variable; SVG color bindings go only to chunks with SVGs", () => {
		const f = fr("f0:n1", box(0, 0, 200, 100), [], {
			sideOverlays: [
				{ side: "left", color: { r: 0, g: 0, b: 1, a: 1 }, width: 4 },
			],
			bind: { sideOverlays: { left: "V:accent" } },
		});
		const { p, ops } = plan([rootOf(0, 400, 400, [f])], {
			ds: { explicitModes: [], svgColorBindings: { "#0000ffff": "V:accent" } },
		});
		const side = ops.find((o) => o.id === "f0:n1~border-left") as RectOp;
		expect(side.name).toBe("Border/left");
		expect(side.bind).toEqual({ fills: ["V:accent"] });
		expect(p.chunks[0]?.vars).toContain("V:accent");
		expect(p.svgColorBindings).toEqual({ "#0000ffff": "V:accent" });
	});
});

describe("chunkOps", () => {
	function bigFrame(frameIndex: number, n: number, chars = 400): FrameSpecRoot {
		const kids: SpecNode[] = [];
		for (let i = 0; i < n; i++)
			kids.push(
				txt(
					`f${frameIndex}:n${i + 1}`,
					box(0, i * 30, 300, 24),
					`${"Lorem ipsum ".repeat(chars / 12)}${i}`,
				),
			);
		return rootOf(frameIndex, 1000, n * 30, kids);
	}

	it("respects the byte and weighted-op caps (Cloud 700 KB / 400)", () => {
		const limits: ModeLimits = LIMITS.cloud;
		const { p } = plan([bigFrame(0, 3000)], {
			req: { placement: { section: true }, limits },
		});
		expect(p.chunks.length).toBeGreaterThan(3);
		for (const c of p.chunks) {
			expect(c.weight).toBeLessThanOrEqual(limits.chunkMaxOps);
			expect(c.bytes).toBeLessThanOrEqual(limits.chunkMaxBytes);
			const script = BUILD_CHUNK_SCRIPT({
				fileKey: "k",
				fileName: "F",
				pageId: "0:1",
				importId: "abc123",
				isFirst: false,
				chunk: { i: 1, n: 1 },
				parents: { "@c": "1:1" },
				ops: c.ops,
				svgs: c.svgs,
				fonts: c.fonts,
				fallbackFont: { family: "Inter", style: "Regular" },
				vars: c.vars,
				collections: c.collections,
				svgColorBindings: {},
			});
			expect(Buffer.byteLength(script, "utf8")).toBeLessThanOrEqual(
				limits.chunkMaxBytes,
			);
		}
		const texts = p.chunks.map(
			(c) => c.ops.filter((o) => o.op === "text").length,
		);
		expect(Math.max(...texts)).toBeLessThanOrEqual(Math.floor(400 / 3));
	});

	it("carries each SVG's markup only in the chunks that use it, fonts per chunk", () => {
		const f = rootOf(0, 400, 400, [
			{
				type: "SVG",
				id: "f0:n1",
				name: "Logo",
				tag: "svg",
				box: box(0, 0, 24, 24),
				flow: "in",
				svg: 0,
			},
			...Array.from({ length: 600 }, (_, i) =>
				fr(`f0:n${i + 2}`, box(0, 0, 10, 10)),
			),
			{
				type: "SVG",
				id: "f0:n900",
				name: "Icon",
				tag: "svg",
				box: box(0, 0, 24, 24),
				flow: "in",
				svg: 1,
			},
		]);
		f.svgs = [
			'<svg width="24" height="24"><path d="M0 0"/></svg>',
			'<svg width="24" height="24"><circle r="3"/></svg>',
		];
		const { p } = plan([f]);
		expect(p.chunks.length).toBeGreaterThan(1);
		const withLogo = p.chunks.filter((c) => c.svgs["0:0"]);
		const withIcon = p.chunks.filter((c) => c.svgs["0:1"]);
		expect(withLogo).toHaveLength(1);
		expect(withIcon).toHaveLength(1);
		expect(withLogo[0]).not.toBe(withIcon[0]);
		expect(p.chunks.every((c) => c.fonts.length === 0)).toBe(true);
	});

	it("two viewports forced into separate chunks: both root ops carry explicitModes", () => {
		const a = bigFrame(0, 450, 12);
		const b = bigFrame(1, 450, 12);
		const { p } = plan([a, b], {
			ds: {
				explicitModes: [{ collectionId: "C:theme", modeId: "M:dark" }],
				svgColorBindings: {},
			},
		});
		const chunkOf = (id: string) =>
			p.chunks.findIndex((c) => c.ops.some((o) => o.id === id));
		expect(chunkOf("f0:n0")).not.toBe(chunkOf("f1:n0"));
		for (const id of ["f0:n0", "f1:n0"]) {
			const c = p.chunks[chunkOf(id)];
			expect(
				(c?.ops.find((o) => o.id === id) as FrameOp).explicitModes,
			).toEqual([{ collectionId: "C:theme", modeId: "M:dark" }]);
			expect(c?.collections).toEqual(["C:theme"]);
		}
	});
});

describe("remapFailedParents", () => {
	it("moves a child of a failed frame to the grandparent, recomputes rel, ABSOLUTE in an auto-layout grandparent", () => {
		const leaf = fr("f0:n3", box(30, 140, 50, 20));
		const mid = fr("f0:n2", box(20, 100, 200, 100), [leaf], {
			child: { positioning: "AUTO", sizingH: "FIXED", sizingV: "FIXED" },
		});
		const top = fr("f0:n1", box(0, 50, 400, 300), [mid], {
			layout: stack("VERTICAL"),
		});
		const { p } = plan([rootOf(0, 400, 400, [top])]);
		const chunk = { ...(p.chunks[0] as (typeof p.chunks)[number]) };
		const failed = new Set(["f0:n2"]);
		const { chunk: out, skipped } = remapFailedParents(chunk, failed, p);
		expect(skipped).toEqual([]);
		const moved = out.ops.find((o) => o.id === "f0:n3") as BuildOp;
		expect(moved.parent).toBe("f0:n1");
		expect(moved.rel).toEqual(box(30, 90, 50, 20));
		expect(moved.child).toEqual({
			positioning: "ABSOLUTE",
			sizingH: "FIXED",
			sizingV: "FIXED",
			constraints: { horizontal: "MIN", vertical: "MIN" },
		});
	});

	it("never re-attaches past the import container", () => {
		const kid = fr("f0:n1", box(0, 0, 10, 10));
		const { p } = plan([rootOf(0, 400, 400, [kid])], {
			req: { placement: { section: false }, limits: LIMITS.local },
		});
		const failed = new Set(["f0:n0"]);
		const { chunk, skipped } = remapFailedParents(
			p.chunks[0] as (typeof p.chunks)[number],
			failed,
			p,
		);
		expect(skipped).toEqual(["f0:n1"]);
		expect(chunk.ops.some((o) => o.id === "f0:n1")).toBe(false);
		expect(failed.has("f0:n1")).toBe(true);
	});
});

describe("on the real kitchen-sink capture", () => {
	const DIR = path.join(__dirname, "..", "fixtures", "html-import", "raw");
	const raw = JSON.parse(
		readFileSync(path.join(DIR, "kitchen-sink-1440.json"), "utf8"),
	) as RawCapture;
	const snap = JSON.parse(
		readFileSync(path.join(DIR, "kitchen-sink-1440.snapshot.json"), "utf8"),
	) as { pseudo: DomSnapshotSummary["pseudo"] };

	it("plans every layer, svgs in their chunk, fonts resolved", () => {
		const warnings = new WarningCollector();
		const res = buildFrameSpecs(
			raw,
			{
				options: {
					maxHeight: 16000,
					fullPage: true,
					images: "embed",
					rasterizeUnsupported: true,
					rasterMaxCount: 30,
				},
				warnings,
				viewport: {
					width: 1440,
					height: 900,
					name: "Desktop",
					deviceScaleFactor: 1,
					mobile: false,
				},
				frameIndex: 0,
				snapshot: {
					paintOrder: new Map(),
					pseudo: snap.pseudo,
					backendNodeIds: new Map(),
					documents: 1,
				},
				hints: null,
			},
			{
				autoLayout: "exact",
				simplify: "safe",
				maxLayers: 4000,
				rasterMaxCount: 30,
			},
		);
		const frames = res.frames;
		const fp = planFontsForFrames(
			frames,
			[["Inter", ["Regular", "Medium", "Semi Bold", "Bold"]]],
			{ fontMap: [], fontFallback: "Inter" },
		);
		const { p, ops } = plan(frames, { fontPlan: fp });
		const layers = frames[0]?.stats.layers ?? 0;
		// One op per layer (+ the Section); background-image rects may add a few.
		expect(ops.length).toBeGreaterThanOrEqual(layers + 1);
		expect(p.stats.svgs).toBeGreaterThanOrEqual(4);
		for (const op of ops)
			if (op.op === "text")
				for (const r of op.runs) expect(r.font.family).toBe("Inter");
		for (const op of ops)
			if (op.op === "svg")
				expect(p.chunks.some((c) => c.ops.includes(op) && c.svgs[op.svg])).toBe(
					true,
				);
	});
});


/** What a chunk costs as sent: the built script, and the Cloud relay message carrying it. */
function sentSizes(c: { ops: BuildOp[]; svgs: Record<string, string>; fonts: Array<{ family: string; style: string }>; vars: string[]; collections: string[] }) {
	const script = BUILD_CHUNK_SCRIPT({
		fileKey: "k",
		fileName: "F",
		pageId: "0:1",
		importId: "abc123",
		isFirst: false,
		chunk: { i: 1, n: 1 },
		parents: { "@c": "1:1" },
		ops: c.ops,
		svgs: c.svgs,
		fonts: c.fonts,
		fallbackFont: { family: "Inter", style: "Regular" },
		vars: c.vars,
		collections: c.collections,
		svgColorBindings: {},
	});
	const relay = JSON.stringify({ id: 1, method: "EXECUTE_CODE", params: { code: script, timeout: 60000 } });
	return { script: Buffer.byteLength(script, "utf8"), relay: Buffer.byteLength(relay, "utf8") };
}

describe("chunk sizes as sent (review: double JSON escaping, relay re-encoding)", () => {
	const quoteDense = (n: number) =>
		`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">${'<rect x="1" y="2" width="3" height="4" rx="1" fill="rgb(0, 0, 0)"/>'.repeat(n)}</svg>`;

	it("sentCost counts quotes and backslashes once more in the script, three more in the relay", () => {
		const json = JSON.stringify({ a: 'x"y\\z' });
		const c = sentCost(json);
		// The literal adds its own two quotes; the relay adds two more and escapes the literal's two.
		const script = Buffer.byteLength(JSON.stringify(json), "utf8") - 2;
		expect(c.script).toBe(script);
		expect(c.relay).toBe(Buffer.byteLength(JSON.stringify(JSON.stringify(json)), "utf8") - 6);
	});

	it("sentCost counts the sandbox escapes encodePayload adds ('(' → \\u0028, <!--, -->, import/, eval/) exactly", () => {
		const header = (label: string) => `// HTML import: ${label}\nconst P = JSON.parse(`;
		for (const value of [
			"rgb(0, 0, 0) translate(1 2)",
			"<!-- a --> b <!---->",
			"import(x) import (y) import//z import /* w */ eval(v) EVAL//u",
			"plain \u2028 text \"q\" \\",
		]) {
			const payload = { v: value, list: [value, `(${value})`] };
			const code = encodePayload("x", payload);
			const literal = code.slice(header("x").length, code.length - ");\n".length);
			const c = sentCost(JSON.stringify(payload));
			expect(c.script).toBe(Buffer.byteLength(literal, "utf8") - 2);
			// The relay message JSON-escapes the script: the literal's own two quotes become 4 bytes.
			expect(c.relay).toBe(Buffer.byteLength(JSON.stringify(literal), "utf8") - 6);
		}
		// Every '(' grows by 6 bytes in the script and 8 in the relay.
		const base = sentCost(JSON.stringify("ab"));
		const paren = sentCost(JSON.stringify("a(b"));
		expect([paren.script - base.script, paren.relay - base.relay]).toEqual([7, 9]);
	});

	it("quote-dense SVG chunks reach the byte cap and every Cloud script and relay message stays under it", () => {
		const limits: ModeLimits = LIMITS.cloud;
		const svgs = Array.from({ length: 60 }, (_, i) => `${quoteDense(200)}<!--${i}-->`);
		const kids: SpecNode[] = svgs.map((_, i) => ({
			type: "SVG",
			id: `f0:n${i + 1}`,
			name: `Icon ${i}`,
			tag: "svg",
			box: box(0, i * 12, 10, 10),
			flow: "in",
			svg: i,
		}));
		const f = rootOf(0, 400, 800, kids);
		f.svgs = svgs;
		const { p } = plan([f], { req: { placement: { section: true }, limits } });
		expect(p.chunks.length).toBeGreaterThan(1);
		// The byte cap, not the op cap, cut these chunks.
		expect(Math.max(...p.chunks.map((c) => c.weight))).toBeLessThan(limits.chunkMaxOps / 2);
		for (const c of p.chunks) {
			const sent = sentSizes(c);
			expect(sent.script).toBeLessThanOrEqual(limits.chunkMaxBytes);
			expect(sent.relay).toBeLessThan(limits.relayMessageMaxBytes);
			expect(sent.relay).toBeLessThan(1024 * 1024);
		}
	});

	it("the room left for the script body covers the real body in the relay", () => {
		const empty = sentSizes({ ops: [], svgs: {}, fonts: [{ family: "Inter", style: "Regular" }], vars: [], collections: [] });
		expect(empty.relay).toBeLessThan(RELAY_OVERHEAD_BYTES / 2);
	});

	it("a highlighted code block (thousands of runs) becomes one bounded text op: runs merged, then cut to fit", () => {
		const n = 20000;
		const chars = "ab".repeat(n);
		const t = txt("f0:n1", box(0, 0, 600, 4000), chars);
		const base = t.runs[0] as TextSpec["runs"][number];
		t.runs = Array.from({ length: n * 2 }, (_, i) => ({
			...base,
			start: i,
			end: i + 1,
			color: i % 2 ? { r: 1, g: 0, b: 0, a: 1 } : { r: 0, g: 0, b: 1, a: 1 },
			href: i % 4 < 2 ? `https://example.com/${"x".repeat(60)}/${i}` : undefined,
		}));
		for (const limits of [LIMITS.cloud, LIMITS.local]) {
			const { p, warnings } = plan([rootOf(0, 600, 4000, [JSON.parse(JSON.stringify(t))])], {
				req: { placement: { section: true }, limits },
			});
			for (const c of p.chunks) {
				const sent = sentSizes(c);
				expect(sent.script).toBeLessThanOrEqual(limits.chunkMaxBytes);
				if (Number.isFinite(limits.relayMessageMaxBytes)) expect(sent.relay).toBeLessThan(limits.relayMessageMaxBytes);
			}
			const op = p.chunks.flatMap((c) => c.ops).find((o) => o.id === "f0:n1") as TextOp;
			expect(warnings.has("TEXT_TRUNCATED")).toBe(op.characters.length < chars.length);
			// Runs stay inside the (possibly shorter) text and in order.
			expect(op.runs.every((r) => r.e <= op.characters.length && r.s < r.e)).toBe(true);
		}
		// Identical adjacent runs merge.
		const same = txt("f0:n1", box(0, 0, 600, 40), "abcdef");
		const r0 = same.runs[0] as TextSpec["runs"][number];
		same.runs = [0, 1, 2, 3, 4, 5].map((i) => ({ ...r0, start: i, end: i + 1 }));
		const merged = plan([rootOf(0, 600, 40, [same])]).ops.find((o) => o.id === "f0:n1") as TextOp;
		expect(merged.runs.map((r) => [r.s, r.e])).toEqual([[0, 6]]);
	});

	it("a multi-megabyte single text is cut to what one chunk carries, with TEXT_TRUNCATED", () => {
		const big = txt("f0:n1", box(0, 0, 600, 4000), `"${"q\"".repeat(600_000)}`);
		const { p, warnings } = plan([rootOf(0, 600, 4000, [big])], {
			req: { placement: { section: true }, limits: LIMITS.cloud },
		});
		expect(warnings.has("TEXT_TRUNCATED")).toBe(true);
		for (const c of p.chunks) {
			const sent = sentSizes(c);
			expect(sent.script).toBeLessThanOrEqual(LIMITS.cloud.chunkMaxBytes);
			expect(sent.relay).toBeLessThan(LIMITS.cloud.relayMessageMaxBytes);
		}
	});

	it("splitChunk halves a chunk in order, each half carrying only its own SVGs and fonts", () => {
		const kids: SpecNode[] = [
			{ type: "SVG", id: "f0:n1", name: "a", tag: "svg", box: box(0, 0, 10, 10), flow: "in", svg: 0 },
			txt("f0:n2", box(0, 20, 100, 24), "hi"),
			{ type: "SVG", id: "f0:n3", name: "b", tag: "svg", box: box(0, 50, 10, 10), flow: "in", svg: 1 },
			txt("f0:n4", box(0, 70, 100, 24), "yo"),
		];
		const f = rootOf(0, 400, 400, kids);
		f.svgs = ["<svg>A</svg>", "<svg>B</svg>"];
		const { p } = plan([f]);
		const all = p.chunks[0] as (typeof p.chunks)[number];
		const halves = splitChunk(all, { svgColorBindings: {} });
		expect(halves).not.toBeNull();
		const [a, b] = halves as NonNullable<typeof halves>;
		expect([...a.ops, ...b.ops].map((o) => o.id)).toEqual(all.ops.map((o) => o.id));
		for (const h of [a, b])
			expect(Object.keys(h.svgs).sort()).toEqual(
				[...new Set(h.ops.filter((o) => o.op === "svg").map((o) => (o as { svg: string }).svg))].sort(),
			);
		expect(splitChunk({ ...all, ops: all.ops.slice(0, 1) }, { svgColorBindings: {} })).toBeNull();
		expect(chunkOps([], new Map(), LIMITS.cloud, { svgColorBindings: {} })).toEqual([]);
	});
});

describe("review: names, synthetic boxes and clipped parents", () => {
	it("rootNames give the root layer's real name (placement.name without a Section) and match the ops", () => {
		const f = rootOf(0, 1440, 900, []);
		const placement = { section: false, parentId: "5:5", name: "Pricing" };
		const { p } = plan([f], {
			req: { placement, limits: LIMITS.local },
			probe: { freeSpace: { x: 0, y: 0 }, parent: { id: "5:5", type: "SECTION", name: "S", pageId: "0:1", x: 0, y: 0, w: 0, h: 0, layoutMode: "NONE", freeSpace: { x: 0, y: 0 } } },
		});
		const rootOp = p.chunks[0]?.ops.find((o) => o.id === f.root.id);
		expect(rootOp?.name).toBe("Pricing — 1440");
		expect(p.rootNames.get(f.root.id)).toBe("Pricing — 1440");
		expect(rootLayerNames([f], placement, { type: "SECTION" }).get(f.root.id)).toBe("Pricing — 1440");
		expect(rootLayerNames([f], { section: true, name: "Pricing" }, undefined).get(f.root.id)).toBe("example.com — 1440");
	});

	it("a failed frame's side borders and background rects are re-placed in the surviving ancestor", () => {
		const mid = fr("f0:n2", box(20, 100, 200, 100), [], {
			sideOverlays: [
				{ side: "bottom", color: { r: 1, g: 0, b: 0, a: 1 }, width: 2 },
				{ side: "right", color: { r: 1, g: 0, b: 0, a: 1 }, width: 2 },
			],
		});
		const top = fr("f0:n1", box(0, 50, 400, 300), [mid], { layout: stack("VERTICAL") });
		const { p } = plan([rootOf(0, 400, 400, [top])]);
		const chunk = p.chunks[0] as (typeof p.chunks)[number];
		const failed = new Set(["f0:n2"]);
		const { chunk: out } = remapFailedParents({ ...chunk, ops: chunk.ops.filter((o) => o.id.startsWith("f0:n2~")) }, failed, p);
		const bottom = out.ops.find((o) => o.id === "f0:n2~border-bottom") as BuildOp;
		const right = out.ops.find((o) => o.id === "f0:n2~border-right") as BuildOp;
		expect(bottom.parent).toBe("f0:n1");
		// mid sits at (20, 50) inside top: its bottom border at y 98 inside mid → 148 inside top.
		expect(bottom.rel).toEqual(box(20, 148, 200, 2));
		expect(right.rel).toEqual(box(218, 50, 2, 100));
	});

	it("warns when frames would land outside a clipping, non-auto-layout frame parent", () => {
		const f = rootOf(0, 1440, 900, []);
		const parent = { id: "5:5", type: "FRAME" as const, name: "Desktop", pageId: "0:1", x: 0, y: 0, w: 1440, h: 900, layoutMode: "NONE", clips: true, freeSpace: { x: 1560, y: 0 } };
		const out = plan([f], { req: { placement: { section: false, parentId: "5:5" }, limits: LIMITS.local }, probe: { freeSpace: { x: 0, y: 0 }, parent } });
		expect(out.warnings.has("PLACED_OUTSIDE_PARENT_CLIP")).toBe(true);
		const inside = plan([f], { req: { placement: { section: false, parentId: "5:5", x: 0, y: 0 }, limits: LIMITS.local }, probe: { freeSpace: { x: 0, y: 0 }, parent } });
		expect(inside.warnings.has("PLACED_OUTSIDE_PARENT_CLIP")).toBe(false);
		const unclipped = plan([f], { req: { placement: { section: false, parentId: "5:5" }, limits: LIMITS.local }, probe: { freeSpace: { x: 0, y: 0 }, parent: { ...parent, clips: false } } });
		expect(unclipped.warnings.has("PLACED_OUTSIDE_PARENT_CLIP")).toBe(false);
	});
});
