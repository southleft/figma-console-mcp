/**
 * css-values.ts (html.md §16 css-values.test.ts): computed-value parsers.
 */
import {
	decomposeMatrix,
	parseBoxShadow,
	parseColor,
	parseFilter,
	parseFontFamilyList,
	parseGridTrackList,
	parseLength,
	parsePosition,
	parseRadius,
	parseTransformMatrix,
	splitTopLevel,
} from "../../src/core/html-import/css-values";

const near = (a: number, b: number, tol = 1 / 255) => Math.abs(a - b) <= tol;

function rgb(v: string) {
	const c = parseColor(v);
	if (!c) throw new Error(`unparsed ${v}`);
	return c;
}

describe("parseColor", () => {
	it("rgb/rgba in legacy comma syntax and space syntax, with percentages", () => {
		expect(rgb("rgb(255, 0, 128)")).toEqual({ r: 1, g: 0, b: 128 / 255, a: 1 });
		expect(rgb("rgba(0, 0, 0, 0.1)").a).toBeCloseTo(0.1);
		expect(rgb("rgb(255 0 0 / 50%)")).toEqual({ r: 1, g: 0, b: 0, a: 0.5 });
		expect(rgb("rgb(100% 50% 0%)")).toEqual({ r: 1, g: 0.5, b: 0, a: 1 });
		// Plain sRGB keeps no css string.
		expect(rgb("rgb(1, 2, 3)").css).toBeUndefined();
	});

	it("hex 3/4/6/8 digits", () => {
		expect(rgb("#f00")).toEqual({ r: 1, g: 0, b: 0, a: 1 });
		expect(rgb("#f008").a).toBeCloseTo(0x88 / 255);
		expect(rgb("#336699")).toEqual({ r: 0.2, g: 0.4, b: 0.6, a: 1 });
		expect(rgb("#33669980").a).toBeCloseTo(128 / 255);
		expect(parseColor("#12345")).toBeNull();
	});

	it("hsl and hwb, with the original string kept", () => {
		const h = rgb("hsl(120, 100%, 25%)");
		expect(near(h.r, 0) && near(h.g, 0.5) && near(h.b, 0)).toBe(true);
		expect(h.css).toBe("hsl(120, 100%, 25%)");
		const h2 = rgb("hsl(0.5turn 100% 50% / 0.25)");
		expect(near(h2.r, 0) && near(h2.g, 1) && near(h2.b, 1)).toBe(true);
		expect(h2.a).toBeCloseTo(0.25);
		const w = rgb("hwb(0 0% 0%)");
		expect(near(w.r, 1) && near(w.g, 0) && near(w.b, 0)).toBe(true);
		const gray = rgb("hwb(200 60% 60%)");
		expect(gray.r).toBeCloseTo(0.5);
		expect(gray.g).toBeCloseTo(0.5);
	});

	it("transparent and a named subset; currentcolor and unknown words are null", () => {
		expect(rgb("transparent")).toEqual({ r: 0, g: 0, b: 0, a: 0 });
		expect(rgb("rebeccapurple")).toEqual({
			r: 0x66 / 255,
			g: 0x33 / 255,
			b: 0x99 / 255,
			a: 1,
		});
		expect(rgb("White")).toEqual({ r: 1, g: 1, b: 1, a: 1 });
		expect(parseColor("currentcolor")).toBeNull();
		expect(parseColor("notacolor")).toBeNull();
	});

	it("color(srgb) is plain sRGB; out-of-range channels keep the css string", () => {
		expect(rgb("color(srgb 1 0.5 0)")).toEqual({ r: 1, g: 0.5, b: 0, a: 1 });
		const wide = rgb("color(srgb 1.2 0 0)");
		expect(wide.r).toBe(1);
		expect(wide.css).toBe("color(srgb 1.2 0 0)");
	});

	it("color(display-p3 1 0 0) → clamped sRGB red with css and unclamped p3 kept", () => {
		const c = rgb("color(display-p3 1 0 0)");
		expect(c.r).toBe(1);
		expect(c.g).toBe(0);
		expect(c.b).toBe(0);
		expect(c.css).toBe("color(display-p3 1 0 0)");
		expect(c.p3).toEqual({ r: 1, g: 0, b: 0 });
		const half = rgb("color(display-p3 1 0 0 / 0.5)");
		expect(half.a).toBe(0.5);
	});

	it("oklch(0.628 0.2577 29.23) ≈ #ff0000 within 1/255", () => {
		const c = rgb("oklch(0.628 0.2577 29.23)");
		expect(near(c.r, 1) && near(c.g, 0) && near(c.b, 0)).toBe(true);
		expect(c.css).toBe("oklch(0.628 0.2577 29.23)");
		// Percent forms: 62.8% lightness, chroma 64.4% of 0.4.
		const p = rgb("oklch(62.8% 64.425% 29.23deg)");
		expect(near(p.r, 1, 2 / 255) && near(p.g, 0, 2 / 255)).toBe(true);
	});

	it("oklab, lab and lch reference values for red, white and black", () => {
		const ok = rgb("oklab(0.628 0.2249 0.1258)");
		expect(
			near(ok.r, 1, 2 / 255) &&
				near(ok.g, 0, 2 / 255) &&
				near(ok.b, 0, 2 / 255),
		).toBe(true);
		// CSS lab()/lch() are D50.
		const lab = rgb("lab(54.29 80.82 69.91)");
		expect(
			near(lab.r, 1, 2 / 255) &&
				near(lab.g, 0, 2 / 255) &&
				near(lab.b, 0, 2 / 255),
		).toBe(true);
		const lch = rgb("lch(54.29 106.86 40.86)");
		expect(
			near(lch.r, 1, 2 / 255) &&
				near(lch.g, 0, 2 / 255) &&
				near(lch.b, 0, 2 / 255),
		).toBe(true);
		expect(rgb("lab(100 0 0)")).toMatchObject({ r: expect.any(Number) });
		const white = rgb("lab(100 0 0)");
		expect(near(white.r, 1) && near(white.g, 1) && near(white.b, 1)).toBe(true);
		const black = rgb("lch(0% 0 0)");
		expect(black.r + black.g + black.b).toBeLessThan(0.01);
	});

	it("invalid input → null", () => {
		for (const v of [
			"",
			"rgb(",
			"rgb(a, b, c)",
			"hsl(1)",
			"color(unknown-space 1 0 0)",
			"url(x)",
			"x".repeat(400),
		])
			expect(parseColor(v)).toBeNull();
		expect(parseColor(undefined)).toBeNull();
	});
});

describe("parseLength", () => {
	it("px, 0, normal, auto, %", () => {
		expect(parseLength("12.5px")).toBe(12.5);
		expect(parseLength("-4px")).toBe(-4);
		expect(parseLength("0")).toBe(0);
		expect(parseLength("normal")).toBeNull();
		expect(parseLength("auto")).toBeNull();
		expect(parseLength("50%")).toBeNull();
		expect(parseLength("50%", 200)).toBe(100);
		expect(parseLength("2em")).toBeNull();
	});
});

describe("parseBoxShadow", () => {
	it("multiple shadows in Chrome's color-first computed order", () => {
		const s = parseBoxShadow(
			"rgba(0, 0, 0, 0.1) 0px 1px 3px 0px, rgba(0, 0, 0, 0.06) 0px 1px 2px -1px",
		);
		expect(s).toHaveLength(2);
		expect(s[0]).toMatchObject({
			inset: false,
			x: 0,
			y: 1,
			blur: 3,
			spread: 0,
		});
		expect(s[0]?.color.a).toBeCloseTo(0.1);
		expect(s[1]).toMatchObject({ y: 1, blur: 2, spread: -1 });
	});

	it("inset, negative spread, authored color-last order, none", () => {
		expect(
			parseBoxShadow("rgb(0, 0, 0) 0px 0px 0px 1px inset")[0],
		).toMatchObject({ inset: true, spread: 1 });
		expect(parseBoxShadow("inset 2px 3px 4px -2px red")[0]).toMatchObject({
			inset: true,
			x: 2,
			y: 3,
			blur: 4,
			spread: -2,
			color: { r: 1 },
		});
		expect(parseBoxShadow("none")).toEqual([]);
		expect(parseBoxShadow("")).toEqual([]);
		// Missing color → currentColor (default black).
		expect(parseBoxShadow("1px 1px")[0]?.color).toEqual({
			r: 0,
			g: 0,
			b: 0,
			a: 1,
		});
	});
});

describe("parseRadius", () => {
	it("single, elliptical → min, %, clamp to half the shorter side", () => {
		expect(parseRadius("8px", 100, 50)).toBe(8);
		expect(parseRadius("10px 20px", 100, 100)).toBe(10);
		expect(parseRadius("50%", 100, 40)).toBe(20);
		expect(parseRadius("9999px", 120, 40)).toBe(20);
		expect(parseRadius("0px", 10, 10)).toBe(0);
		expect(parseRadius(undefined, 10, 10)).toBe(0);
	});
});

describe("parseTransformMatrix", () => {
	it("matrix() and an affine matrix3d()", () => {
		expect(parseTransformMatrix("matrix(1, 0, 0, 1, 10, 20)")).toEqual({
			a: 1,
			b: 0,
			c: 0,
			d: 1,
			e: 10,
			f: 20,
		});
		expect(
			parseTransformMatrix(
				"matrix3d(2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 1, 0, 5, 6, 0, 1)",
			),
		).toEqual({ a: 2, b: 0, c: 0, d: 3, e: 5, f: 6 });
		expect(
			parseTransformMatrix(
				"matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0.01, 0, 0, 0, 1)",
			),
		).toBeNull();
		expect(parseTransformMatrix("none")).toBeNull();
		expect(
			parseTransformMatrix("perspective(100px) rotateY(10deg)"),
		).toBeNull();
	});

	it("decomposes rotate(30deg) scale(2) and detects skew", () => {
		const m = parseTransformMatrix("rotate(30deg) scale(2)");
		if (!m) throw new Error("no matrix");
		const d = decomposeMatrix(m);
		expect(d.rotation).toBeCloseTo(30, 6);
		expect(d.scaleX).toBeCloseTo(2, 6);
		expect(d.scaleY).toBeCloseTo(2, 6);
		expect(Math.abs(d.skew)).toBeLessThan(1e-6);
		const sk = parseTransformMatrix("skewX(20deg)");
		if (!sk) throw new Error("no matrix");
		expect(Math.abs(decomposeMatrix(sk).skew)).toBeCloseTo(20, 4);
		const t = parseTransformMatrix("translate(10px, -5px)");
		expect(t && decomposeMatrix(t)).toMatchObject({
			translateX: 10,
			translateY: -5,
			rotation: 0,
			scaleX: 1,
			scaleY: 1,
		});
	});
});

describe("parseFilter", () => {
	it("blur, drop-shadow and the unsupported list", () => {
		const f = parseFilter(
			"blur(4px) drop-shadow(rgba(0, 0, 0, 0.5) 2px 3px 4px) brightness(1.2) grayscale(1)",
		);
		expect(f.blur).toEqual([4]);
		expect(f.dropShadows[0]).toMatchObject({ x: 2, y: 3, blur: 4 });
		expect(f.unsupported).toEqual(["brightness", "grayscale"]);
		expect(parseFilter("none")).toEqual({
			blur: [],
			dropShadows: [],
			unsupported: [],
		});
	});
});

describe("parseFontFamilyList", () => {
	it("quoted names with commas, generics, escapes", () => {
		expect(
			parseFontFamilyList(
				'"Inter Var", Inter, "Comma, Sans", system-ui, sans-serif',
			),
		).toEqual(["Inter Var", "Inter", "Comma, Sans", "system-ui", "sans-serif"]);
		expect(parseFontFamilyList("'Font\\ Awesome\\ 6', monospace")).toEqual([
			"Font Awesome 6",
			"monospace",
		]);
		expect(parseFontFamilyList("\\31 2px")).toEqual(["12px"]);
		expect(parseFontFamilyList("")).toEqual([]);
	});
});

describe("parseGridTrackList", () => {
	it("px lists, line names, none, subgrid → null", () => {
		expect(parseGridTrackList("200px 200px 200px")).toEqual([200, 200, 200]);
		expect(
			parseGridTrackList("[full-start] 100px [content-start] 250.5px [end]"),
		).toEqual([100, 250.5]);
		expect(parseGridTrackList("none")).toEqual([]);
		expect(parseGridTrackList("subgrid")).toBeNull();
		expect(parseGridTrackList("masonry")).toBeNull();
		expect(parseGridTrackList("repeat(3, 1fr)")).toBeNull();
	});
});

describe("helpers", () => {
	it("splitTopLevel keeps commas inside functions and quotes", () => {
		expect(
			splitTopLevel('linear-gradient(red, blue), url("a,b.png"), none'),
		).toEqual(["linear-gradient(red, blue)", 'url("a,b.png")', "none"]);
	});

	it("parsePosition handles computed and edge-offset forms", () => {
		expect(parsePosition("50% 50%")).toEqual({
			x: { frac: 0.5, px: 0 },
			y: { frac: 0.5, px: 0 },
		});
		expect(parsePosition("10px 20%")).toEqual({
			x: { frac: 0, px: 10 },
			y: { frac: 0.2, px: 0 },
		});
		expect(parsePosition("calc(100% - 10px) 0%")).toEqual({
			x: { frac: 1, px: -10 },
			y: { frac: 0, px: 0 },
		});
		expect(parsePosition("right 10px bottom 20px")).toEqual({
			x: { frac: 1, px: -10 },
			y: { frac: 1, px: -20 },
		});
		expect(parsePosition("top")).toEqual({
			x: { frac: 0.5, px: 0 },
			y: { frac: 0, px: 0 },
		});
	});
});
