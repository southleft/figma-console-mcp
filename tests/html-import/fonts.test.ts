/**
 * fonts.ts (html.md §9, §16 fonts.test.ts).
 */
import {
	applyFontPlan,
	collectFontRequests,
	type FigmaFontList,
	normalizeFamily,
	parseStyleName,
	pickStyle,
	planFonts,
	resolveStack,
	textStyleEligible,
} from "../../src/core/html-import/fonts";
import type { FrameSpecRoot, TextSpec } from "../../src/core/html-import/types";

const STD = [
	"Thin",
	"Light",
	"Regular",
	"Medium",
	"Semi Bold",
	"Bold",
	"Black",
	"Italic",
	"Bold Italic",
];
const FONTS: FigmaFontList = [
	["Inter", STD],
	["Roboto", ["Regular", "Bold"]],
	["Helvetica Neue", ["Regular", "Bold"]],
	["Georgia", ["Regular", "Bold", "Italic"]],
	["Geist", ["Regular", "Medium", "Bold"]],
	["SF Mono", ["Regular"]],
	["Barlow", ["Regular", "Condensed Bold", "Bold"]],
];

describe("normalizeFamily", () => {
	it("quotes, escapes, Next.js names and Fallback variants", () => {
		expect(normalizeFamily('"Inter  Var"')).toMatchObject({
			name: "Inter Var",
			key: "intervar",
			skip: false,
		});
		expect(normalizeFamily("Font\\ Awesome")).toMatchObject({
			name: "Font Awesome",
		});
		expect(normalizeFamily("__Inter_d65c78")).toMatchObject({
			name: "Inter",
			skip: false,
		});
		expect(normalizeFamily("__Roboto_Mono_aa11bb")).toMatchObject({
			name: "Roboto Mono",
		});
		expect(normalizeFamily("__Inter_Fallback_d65c78")).toMatchObject({
			name: "Inter",
			skip: true,
		});
		expect(normalizeFamily("Inter Fallback").skip).toBe(true);
		expect(normalizeFamily("メイリオ").key).toBe("メイリオ");
	});
});

describe("resolveStack", () => {
	it("exact > alias > fuzzy, with via recorded", () => {
		expect(resolveStack(["Inter", "sans-serif"], FONTS)).toMatchObject({
			family: "Inter",
			via: "exact",
		});
		expect(resolveStack(["Inter Var"], FONTS)).toMatchObject({
			family: "Inter",
			via: "alias",
		});
		expect(resolveStack(["GeistSans"], FONTS)).toMatchObject({
			family: "Geist",
			via: "alias",
		});
		expect(resolveStack(["Roboto Variable"], FONTS)).toMatchObject({
			family: "Roboto",
			via: "fuzzy",
		});
		expect(resolveStack(["RobotoVF"], FONTS)).toMatchObject({
			family: "Roboto",
			via: "fuzzy",
		});
		expect(resolveStack(["helvetica"], FONTS)).toMatchObject({
			family: "Helvetica Neue",
			via: "alias",
		});
		expect(resolveStack(["sans-serif"], FONTS)).toMatchObject({
			family: "Inter",
			via: "generic",
		});
		expect(resolveStack(["monospace"], FONTS)).toMatchObject({
			family: "SF Mono",
			via: "generic",
		});
	});

	it("fontMap overrides everything (case-insensitive)", () => {
		expect(
			resolveStack(["Söhne", "Inter"], FONTS, {
				fontMap: [{ from: "söhne", to: "Roboto" }],
			}),
		).toMatchObject({
			family: "Roboto",
			via: "mapped",
		});
	});

	it("system-ui → SF Pro when present, else Inter", () => {
		expect(
			resolveStack(["system-ui"], [["SF Pro", ["Regular"]], ...FONTS]),
		).toMatchObject({ family: "SF Pro", via: "alias" });
		expect(resolveStack(["system-ui", "sans-serif"], FONTS)).toMatchObject({
			family: "Inter",
			via: "alias",
		});
		expect(
			resolveStack(["-apple-system", "BlinkMacSystemFont"], FONTS),
		).toMatchObject({ family: "Inter" });
	});

	it("a later family in the stack is a fallback: the page's own font is missing", () => {
		expect(resolveStack(["Söhne", "Inter", "sans-serif"], FONTS)).toMatchObject(
			{ family: "Inter", via: "fallback", requested: "Söhne" },
		);
		expect(resolveStack(["Söhne", "sans-serif"], FONTS)).toMatchObject({
			family: "Inter",
			via: "generic",
		});
		// cursive/fantasy/math are skipped, not substituted.
		expect(resolveStack(["cursive", "Georgia"], FONTS)).toMatchObject({
			family: "Georgia",
			via: "exact",
		});
	});

	it("fallback chain: fontFallback → Inter → Roboto → Arial → Helvetica → first family", () => {
		expect(resolveStack(["Nope"], FONTS)).toMatchObject({
			family: "Inter",
			via: "fallback",
		});
		expect(
			resolveStack(["Nope"], FONTS, { fontFallback: "Georgia" }),
		).toMatchObject({ family: "Georgia" });
		const noInter: FigmaFontList = [
			["Zed", ["Regular"]],
			["Roboto", ["Regular"]],
		];
		expect(resolveStack(["Nope"], noInter)).toMatchObject({
			family: "Roboto",
			via: "fallback",
		});
		expect(resolveStack(["Nope"], [["Zed", ["Regular"]]])).toMatchObject({
			family: "Zed",
			via: "fallback",
		});
	});
});

describe("styles", () => {
	it("parseStyleName weight keywords, italic and width", () => {
		expect(parseStyleName("Semi Bold Italic")).toEqual({
			weight: 600,
			italic: true,
			normalWidth: true,
		});
		expect(parseStyleName("ExtraLight")).toMatchObject({ weight: 200 });
		expect(parseStyleName("Ultra-Black")).toMatchObject({ weight: 950 });
		expect(parseStyleName("Heavy")).toMatchObject({ weight: 900 });
		expect(parseStyleName("Book")).toMatchObject({ weight: 400 });
		expect(parseStyleName("Condensed Bold")).toMatchObject({
			weight: 700,
			normalWidth: false,
		});
		expect(parseStyleName("Oblique")).toMatchObject({
			weight: 400,
			italic: true,
		});
		expect(parseStyleName("500")).toMatchObject({ weight: 500 });
	});

	it("pickStyle follows CSS Fonts 4 §5.2", () => {
		const s = (ws: number[]) =>
			ws.map(
				(w) =>
					({
						300: "Light",
						400: "Regular",
						500: "Medium",
						600: "Semi Bold",
						700: "Bold",
					})[w] as string,
			);
		expect(
			pickStyle(s([400, 600]), { weight: 500, italic: false }),
		).toMatchObject({ style: "Regular", weightApprox: true });
		expect(
			pickStyle(s([400, 700]), { weight: 600, italic: false })?.style,
		).toBe("Bold");
		expect(
			pickStyle(s([400, 700]), { weight: 300, italic: false })?.style,
		).toBe("Regular");
		expect(
			pickStyle(s([300, 500, 700]), { weight: 450, italic: false })?.style,
		).toBe("Medium");
		expect(
			pickStyle(["Regular", "Bold"], { weight: 400, italic: true }),
		).toEqual({ style: "Regular", weightApprox: false, italicMissing: true });
		expect(pickStyle(STD, { weight: 700, italic: true })?.style).toBe(
			"Bold Italic",
		);
		expect(pickStyle([], { weight: 400, italic: false })).toBeNull();
	});

	it("condensed styles are deprioritized", () => {
		expect(
			pickStyle(["Condensed Bold", "Bold", "Regular"], {
				weight: 700,
				italic: false,
			})?.style,
		).toBe("Bold");
		expect(
			pickStyle(["Condensed Bold"], { weight: 700, italic: false })?.style,
		).toBe("Condensed Bold");
	});
});

describe("planFonts", () => {
	it("plans a same-weight fallback for each font, for when that font fails to load in Figma", () => {
		const plan = planFonts(
			[
				{ fontStack: ["system-ui"], weight: 400, italic: false },
				{ fontStack: ["system-ui"], weight: 600, italic: false },
				{ fontStack: ["system-ui"], weight: 700, italic: true },
				{ fontStack: ["Inter"], weight: 700, italic: false },
			],
			[["SF Pro", ["Regular", "Semibold", "Bold", "Bold Italic"]], ...FONTS],
		);
		expect(plan.fallbackFor["SF Pro|Regular"]).toEqual({ family: "Inter", style: "Regular" });
		expect(plan.fallbackFor["SF Pro|Semibold"]).toEqual({ family: "Inter", style: "Semi Bold" });
		expect(plan.fallbackFor["SF Pro|Bold Italic"]?.family).toBe("Inter");
		expect(plan.fallbackFor["SF Pro|Bold Italic"]?.style).toMatch(/Bold Italic/);
		// The fallback family itself needs no fallback.
		expect(plan.fallbackFor["Inter|Bold"]).toBeUndefined();
	});
	it("aggregates substitutions with samples and counts usage", () => {
		const plan = planFonts(
			[
				{
					fontStack: ["Söhne", "sans-serif"],
					weight: 400,
					italic: false,
					sample: "Hello\u0000 world",
				},
				{
					fontStack: ["Söhne", "sans-serif"],
					weight: 400,
					italic: false,
					sample: "Again",
				},
				{ fontStack: ["Inter"], weight: 450, italic: false },
				{ fontStack: ["Inter"], weight: 400, italic: false },
				{ fontStack: ["Georgia"], weight: 700, italic: true },
				{
					fontStack: ["Söhne"],
					weight: 400,
					italic: false,
					sample: "x".repeat(80),
				},
			],
			FONTS,
		);
		const generic = plan.substitutions.find((s) => s.reason === "generic");
		expect(generic).toMatchObject({
			requested: "Söhne",
			used: "Inter Regular",
			count: 2,
			sample: "Hello world",
		});
		expect(
			plan.substitutions.find((s) => s.reason === "weight-approx"),
		).toMatchObject({ requested: "Inter 450", used: "Inter Medium" });
		expect(
			plan.substitutions.find((s) => s.reason === "italic-missing"),
		).toBeUndefined();
		const notInstalled = plan.substitutions.find(
			(s) => s.reason === "not-installed",
		);
		expect(notInstalled?.sample?.length).toBeLessThanOrEqual(40);
		expect(plan.used[0]).toMatchObject({
			family: "Inter",
			style: "Regular",
			count: 4,
		});
		expect(plan.fallback).toEqual({ family: "Inter", style: "Regular" });
	});

	it("records via per resolution and text-style eligibility", () => {
		const plan = planFonts(
			[
				{ fontStack: ["Inter"], weight: 400, italic: false },
				{ fontStack: ["Söhne"], weight: 400, italic: false },
				{ fontStack: ["Inter Var"], weight: 400, italic: false },
				{ fontStack: ["sans-serif"], weight: 400, italic: false },
				{ fontStack: ["Roboto VF"], weight: 400, italic: false },
				{ fontStack: ["Brand"], weight: 400, italic: false },
			],
			FONTS,
			{ fontMap: [{ from: "Brand", to: "Georgia" }] },
		);
		const vias = [...plan.byKey.values()].map((c) => c.via);
		expect(vias).toEqual([
			"exact",
			"fallback",
			"alias",
			"generic",
			"fuzzy",
			"mapped",
		]);
		expect(vias.map(textStyleEligible)).toEqual([
			true,
			false,
			true,
			false,
			true,
			true,
		]);
		expect(plan.substitutions.find((s) => s.reason === "mapped")).toMatchObject(
			{ requested: "Brand", used: "Georgia Regular" },
		);
	});

	it("collects runs from frames and sets run.font", () => {
		const text: TextSpec = {
			type: "TEXT",
			id: "f0:n1",
			name: "t",
			tag: "p",
			box: { x: 0, y: 0, w: 10, h: 10 },
			flow: "in",
			characters: "Hi there",
			align: "LEFT",
			autoResize: "WIDTH_AND_HEIGHT",
			runs: [
				{
					start: 0,
					end: 2,
					fontStack: ["Inter"],
					weight: 700,
					italic: false,
					size: 16,
					lineHeight: { unit: "AUTO" },
					letterSpacing: 0,
					color: { r: 0, g: 0, b: 0, a: 1 },
					decoration: "NONE",
					textCase: "ORIGINAL",
				},
			],
		};
		const frame = {
			root: {
				type: "FRAME",
				id: "f0:n0",
				name: "r",
				tag: "html",
				box: { x: 0, y: 0, w: 1, h: 1 },
				flow: "in",
				fills: [],
				clips: true,
				padding: { top: 0, right: 0, bottom: 0, left: 0 },
				children: [text],
			},
		} as unknown as FrameSpecRoot;
		const reqs = collectFontRequests([frame]);
		expect(reqs).toEqual([
			{ fontStack: ["Inter"], weight: 700, italic: false, sample: "Hi" },
		]);
		applyFontPlan([frame], planFonts(reqs, FONTS));
		expect(text.runs[0]?.font).toEqual({ family: "Inter", style: "Bold" });
	});
});
