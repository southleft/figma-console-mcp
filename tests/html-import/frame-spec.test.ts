/**
 * The whole H3 chain (normalize → z-order → simplify + layout inference → layer budget → order)
 * on real Chrome 158 captures of tests/fixtures/html-import/pages/kitchen-sink.html, recorded by
 * the page-driver milestone (1440 desktop, 390 mobile dark, and a selector capture). The
 * snapshot file holds the ::before/::marker boxes Chrome returned; paint orders weren't recorded,
 * so siblings fall back to DOM order. These mirror the spec's e2e assertions (§16 e2e-chrome).
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import {
	buildFrameSpecs,
	computeStats,
	cutToMaxLayers,
	finishFrame,
} from "../../src/core/html-import/frame-spec";
import {
	type NormalizeContext,
	normalizeCapture,
} from "../../src/core/html-import/normalize";
import { layerCount } from "../../src/core/html-import/spec-util";
import type {
	AutoLayoutSpec,
	DomSnapshotSummary,
	FrameSpec,
	FrameSpecRoot,
	GridLayoutSpec,
	RasterRequest,
	RawCapture,
	SpecNode,
	TextSpec,
} from "../../src/core/html-import/types";
import { WarningCollector } from "../../src/core/html-import/warnings";
import { all, mustFind, RawBuilder } from "./raw-builder";

const DIR = path.join(__dirname, "..", "fixtures", "html-import", "raw");
const load = <T>(name: string): T =>
	JSON.parse(readFileSync(path.join(DIR, name), "utf8")) as T;
const snapFile = load<{
	pseudo: DomSnapshotSummary["pseudo"];
	pseudo390: DomSnapshotSummary["pseudo"];
}>("kitchen-sink-1440.snapshot.json");

function ctx(
	width: number,
	pseudo: DomSnapshotSummary["pseudo"] | null,
	over: Partial<NormalizeContext> = {},
) {
	const warnings = new WarningCollector();
	const c: NormalizeContext & { warnings: WarningCollector } = {
		options: {
			maxHeight: 16000,
			fullPage: true,
			images: "embed",
			rasterizeUnsupported: true,
			rasterMaxCount: 30,
		},
		warnings,
		viewport: {
			width,
			height: 900,
			name: `${width}`,
			deviceScaleFactor: 1,
			mobile: width < 768,
		},
		frameIndex: 0,
		snapshot: pseudo
			? {
					paintOrder: new Map(),
					pseudo,
					backendNodeIds: new Map(),
					documents: 1,
				}
			: null,
		hints: null,
		...over,
	};
	return c;
}

const FINISH = {
	autoLayout: "exact" as const,
	simplify: "safe" as const,
	maxLayers: 4000,
	rasterMaxCount: 30,
};

function desktop() {
	const c = ctx(1440, snapFile.pseudo);
	const res = buildFrameSpecs(
		load<RawCapture>("kitchen-sink-1440.json"),
		c,
		FINISH,
	);
	return { res, frame: res.frames[0] as FrameSpecRoot, warnings: c.warnings };
}

const byName = (root: SpecNode, re: RegExp) =>
	all(root).filter((n) => re.test(n.name));

describe("kitchen-sink at 1440", () => {
	const { res, frame, warnings } = desktop();
	const root = frame.root;

	it("one page frame, named after the page, with Chrome's paint order", () => {
		expect(res.frames).toHaveLength(1);
		expect(frame.name).toBe("Kitchen Sink — HTML import fixture — 1440");
		expect(frame.zOrder).toBe("chrome");
		expect(root.box).toEqual({ x: 0, y: 0, w: 1440, h: 1920 });
		expect(frame.meta).toBeUndefined();
	});

	it("the header is a HORIZONTAL SPACE_BETWEEN stack that doesn't hug its width", () => {
		const header = byName(root, /^Header$/)[0] as FrameSpec;
		expect(header.layout).toMatchObject({
			mode: "HORIZONTAL",
			primaryAlign: "SPACE_BETWEEN",
			counterAlign: "CENTER",
			sizingH: "FIXED",
		});
		const nav = byName(root, /^Navigation$/)[0] as FrameSpec;
		expect(nav.layout).toMatchObject({ mode: "HORIZONTAL", itemSpacing: 16 });
	});

	it("the feature cards are a GRID with 3 FLEX columns", () => {
		const grids = all(root).filter(
			(n): n is FrameSpec => n.type === "FRAME" && n.layout?.mode === "GRID",
		);
		const features = grids.find(
			(g) =>
				(g.layout as GridLayoutSpec).columns.length === 3 &&
				g.children.every((c) => c.name === "Card"),
		);
		expect(features).toBeDefined();
		expect(
			(features?.layout as GridLayoutSpec).columns.every(
				(c) => c.type === "FLEX",
			),
		).toBe(true);
		expect(features?.children.map((c) => c.child?.grid?.column)).toEqual([
			0, 1, 2,
		]);
	});

	it("the hero paragraph is one TEXT with several runs, a hyperlink and inline decoration", () => {
		const hero = all(root).find(
			(n): n is TextSpec =>
				n.type === "TEXT" && n.characters.startsWith("Capture any page"),
		) as TextSpec;
		expect(hero.runs.length).toBeGreaterThanOrEqual(3);
		expect(hero.runs.some((r) => r.href)).toBe(true);
		expect(hero.runs.some((r) => r.weight >= 600)).toBe(true);
		expect(hero.runs.some((r) => r.italic)).toBe(true);
		expect(warnings.has("INLINE_DECORATION_APPROXIMATED")).toBe(true);
	});

	it("SVGs, the svg <img> request and the native checkbox raster", () => {
		expect(
			all(root).filter((n) => n.type === "SVG").length,
		).toBeGreaterThanOrEqual(4);
		expect(res.svgImageRequests).toHaveLength(1);
		expect(res.rasterRequests.map((r) => r.reason)).toEqual(["native-control"]);
	});

	it("::before counter text comes from the snapshot; lists are native or have written markers", () => {
		expect(
			all(root).some(
				(n) =>
					n.type === "TEXT" && n.characters === "#1 " && n.name === "::before",
			),
		).toBe(true);
		const texts = all(root).filter((n): n is TextSpec => n.type === "TEXT");
		const ul = texts.find((t) => t.list?.type === "UNORDERED");
		expect(ul?.characters).toBe("Alpha\nBeta\nGamma");
		// The ::marker boxes put the text where the bullets start (18 px before the items).
		expect(ul?.box.x).toBe(46);
		expect(texts.find((t) => t.characters.startsWith("3. "))?.characters).toBe(
			"3. Third\n4. Fourth",
		);
	});

	it("truncation and clamp; table rows and cells", () => {
		const texts = all(root).filter((n): n is TextSpec => n.type === "TEXT");
		expect(texts.find((t) => t.truncation?.maxLines === 1)?.autoResize).toBe(
			"NONE",
		);
		expect(texts.find((t) => t.truncation?.maxLines === 2)?.autoResize).toBe(
			"HEIGHT",
		);
		const rows = byName(root, /^Row$/) as FrameSpec[];
		expect(rows.length).toBe(2);
		expect(
			rows.every((r) => (r.layout as AutoLayoutSpec).mode === "HORIZONTAL"),
		).toBe(true);
	});

	it("the fixed back-to-top button is the root's last child, anchored bottom-right", () => {
		const last = root.children[root.children.length - 1] as SpecNode;
		expect(last.name).toBe("Back to top");
		expect(last.flow).toBe("fixed");
		expect(root.fixedChildren).toBe(1);
		expect(last.child).toMatchObject({
			positioning: "ABSOLUTE",
			constraints: { horizontal: "MAX", vertical: "MAX" },
		});
	});

	it("stats and fallback reasons describe the tree", () => {
		expect(frame.stats).toEqual(computeStats(root));
		expect(frame.stats.layers).toBe(layerCount(root));
		expect(frame.stats.autoLayoutFrames).toBeGreaterThan(20);
		expect(frame.stats.gridFrames).toBe(4);
		expect(
			Object.keys(frame.layoutFallbacks).every((k) => /^[A-Z_]+$/.test(k)),
		).toBe(true);
	});

	it("every node has a box, a name ≤ 60 chars, and no HUG on a frame without auto layout", () => {
		for (const n of all(root)) {
			expect(n.name.length).toBeLessThanOrEqual(n === root ? 120 : 60);
			expect(Number.isFinite(n.box.x + n.box.y + n.box.w + n.box.h)).toBe(true);
			if (n.type === "FRAME" && !n.layout && n.child) {
				expect(n.child.sizingH).not.toBe("HUG");
				expect(n.child.sizingV).not.toBe("HUG");
			}
			if (
				n.type === "FRAME" &&
				n.layout?.mode === "GRID" &&
				n.layout.columns.some((c) => c.type === "FLEX")
			)
				expect(n.layout.sizingH).not.toBe("HUG");
		}
	});

	it("is deterministic", () => {
		expect(JSON.stringify(desktop().res)).toBe(JSON.stringify(res));
	});
});

describe("kitchen-sink at 390, dark", () => {
	it("the root takes the dark canvas; the frame uses the requested width", () => {
		const c = ctx(390, snapFile.pseudo390);
		const res = buildFrameSpecs(
			load<RawCapture>("kitchen-sink-390-dark.json"),
			c,
			FINISH,
		);
		const root = res.frames[0]?.root as FrameSpec;
		const fill = root.fills[0];
		expect(fill?.type === "SOLID" && fill.color.r).toBeCloseTo(11 / 255);
		expect(root.box.w).toBe(390);
		expect(c.warnings.has("HORIZONTAL_OVERFLOW")).toBe(true);
	});
});

describe("selector capture", () => {
	it("each match becomes its own frame, relativized, with ids prefixed per frame", () => {
		const raw = load<RawCapture>("kitchen-sink-selectors.json");
		const c = ctx(1440, null, { frameIndex: 3 });
		const res = buildFrameSpecs(raw, c, FINISH);
		expect(res.frames.map((f) => f.selector)).toEqual([
			".card",
			".card",
			".card",
			".hero h1",
		]);
		expect(res.frames.map((f) => f.frameIndex)).toEqual([3, 4, 5, 6]);
		for (const f of res.frames) {
			expect(f.root.box.x).toBe(0);
			expect(f.root.box.y).toBe(0);
			expect(
				all(f.root).every((n) => n.id.startsWith(`f${f.frameIndex}:`)),
			).toBe(true);
			expect(f.zOrder).toBe("approximated");
		}
		expect(c.warnings.has("PAINT_ORDER_APPROXIMATED")).toBe(true);
	});
});

describe("layer budget (§6.7)", () => {
	it("past maxLayers the largest subtrees (≤ half the budget each) become rasters", () => {
		const c = ctx(1440, snapFile.pseudo);
		const frame = normalizeCapture(
			load<RawCapture>("kitchen-sink-1440.json"),
			c,
		).frames[0] as FrameSpecRoot;
		const rasterRequests: RasterRequest[] = [];
		finishFrame(frame, {
			...FINISH,
			maxLayers: 40,
			warnings: c.warnings,
			rasterRequests,
			keyPrefix: "v0:",
		});
		expect(layerCount(frame.root)).toBeLessThanOrEqual(40);
		expect(frame.truncated).toBe(true);
		expect(c.warnings.has("TRUNCATED_LAYERS")).toBe(true);
		const cuts = rasterRequests.filter((r) => r.reason === "layer-budget");
		expect(cuts.length).toBeGreaterThan(0);
		for (const r of cuts) {
			const node = mustFind(frame.root, r.nodeId, "IMAGE");
			expect(node.image).toBe(r.key);
			expect(node.box).toMatchObject({ w: r.rect.width, h: r.rect.height });
		}
		// The page frame itself is never rasterized.
		expect(frame.root.type).toBe("FRAME");
	});

	it("past the raster cap the remaining tails become placeholders, and the frame still fits", () => {
		const c = ctx(1440, snapFile.pseudo);
		const frame = normalizeCapture(
			load<RawCapture>("kitchen-sink-1440.json"),
			c,
		).frames[0] as FrameSpecRoot;
		const rasterRequests: RasterRequest[] = [];
		const cuts = cutToMaxLayers(frame, {
			...FINISH,
			maxLayers: 10,
			rasterMaxCount: 2,
			warnings: c.warnings,
			rasterRequests,
		});
		expect(cuts).toBeGreaterThan(1);
		expect(layerCount(frame.root)).toBeLessThanOrEqual(10);
		// One raster was already used by the native checkbox; one more is allowed.
		expect(rasterRequests).toHaveLength(1);
		expect(c.warnings.has("RASTER_CAP")).toBe(true);
		expect(
			all(frame.root).some(
				(n) => n.type === "RECT" && n.name === "Raster — layer budget",
			),
		).toBe(true);
	});

	it("a flat page (many small siblings) is cut in document order, one raster per level", () => {
		const b = new RawBuilder(1000, 20000);
		for (let i = 0; i < 300; i++) {
			const card = b.box(b.body, [0, i * 50, 1000, 40]);
			b.box(card, [10, i * 50 + 10, 20, 20], { bg: "rgb(0, 0, 255)" });
		}
		const c = ctx(1000, null);
		const frame = normalizeCapture(b.build(), c).frames[0] as FrameSpecRoot;
		const rasterRequests: RasterRequest[] = [];
		finishFrame(frame, {
			...FINISH,
			maxLayers: 100,
			warnings: c.warnings,
			rasterRequests,
			keyPrefix: "v0:",
		});
		expect(layerCount(frame.root)).toBeLessThanOrEqual(100);
		expect(rasterRequests.length).toBeLessThanOrEqual(30);
		const tail = all(frame.root).find(
			(n) => n.name === "Raster — layer budget",
		);
		expect(tail?.child?.positioning).toBe("ABSOLUTE");
		const body = mustFind(frame.root, "f0:n1", "FRAME");
		expect(body.layout).toMatchObject({ mode: "VERTICAL", sizingV: "FIXED" });
	});
});
