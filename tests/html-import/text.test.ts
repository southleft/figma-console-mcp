/**
 * text.ts (html.md §5.3.3, §6.3, §16 text.test.ts).
 */
import {
	allowedHref,
	buildRun,
	collapseWhitespace,
	decorationFor,
	isNativeList,
	listMarker,
	listNumbers,
	resolveTextAlign,
	textCaseFor,
	textGeometryMode,
} from "../../src/core/html-import/text";
import { WarningCollector } from "../../src/core/html-import/warnings";
import { RUN } from "./raw-builder";

/** Joins segments the way the collector does across run boundaries. */
function joinSegments(segments: Array<[string, string]>): string {
	let out = "";
	for (const [text, mode] of segments) {
		const collapsing = !(
			mode === "pre" ||
			mode === "pre-wrap" ||
			mode === "break-spaces"
		);
		const prevSpace =
			out.length === 0 || out.endsWith(" ") || out.endsWith("\n");
		out += collapseWhitespace(text, mode, collapsing && prevSpace);
	}
	return out;
}

describe("collapseWhitespace", () => {
	it("normal and nowrap collapse spaces, tabs and newlines, also across run boundaries", () => {
		expect(collapseWhitespace("  a \t\n b  ", "normal", false)).toBe(" a b ");
		expect(collapseWhitespace("a\n\nb", "nowrap", false)).toBe("a b");
		expect(
			joinSegments([
				["Hello ", "normal"],
				[" world", "normal"],
			]),
		).toBe("Hello world");
		expect(
			joinSegments([
				["Hello", "normal"],
				["  world", "nowrap"],
			]),
		).toBe("Hello world");
	});

	it("pre, pre-wrap and break-spaces keep everything", () => {
		for (const mode of ["pre", "pre-wrap", "break-spaces"])
			expect(collapseWhitespace("  a\n\t b ", mode, true)).toBe("  a\n\t b ");
		expect(
			joinSegments([
				["a ", "normal"],
				["  b", "pre"],
			]),
		).toBe("a   b");
	});

	it("pre-line collapses spaces but keeps newlines, trimming spaces around them", () => {
		expect(collapseWhitespace("a   b \n  c", "pre-line", false)).toBe("a b\nc");
		// <br> arrives as "\n" from the collector; a following collapsible space is dropped.
		expect(
			joinSegments([
				["line one", "normal"],
				["\n", "pre"],
				[" line two", "normal"],
			]),
		).toBe("line one\nline two");
	});
});

describe("text styles", () => {
	it("text-transform and font-variant-caps map onto textCase", () => {
		expect(textCaseFor("uppercase")).toBe("UPPER");
		expect(textCaseFor("lowercase")).toBe("LOWER");
		expect(textCaseFor("capitalize")).toBe("TITLE");
		expect(textCaseFor("none")).toBe("ORIGINAL");
		expect(textCaseFor("uppercase", "small-caps")).toBe("SMALL_CAPS");
		expect(textCaseFor("none", "all-small-caps")).toBe("SMALL_CAPS");
	});

	it("decorations: dashed → DOTTED and double → SOLID are reported; offset and skip-ink", () => {
		const w = new WarningCollector();
		const color = { r: 0, g: 0, b: 0, a: 1 };
		expect(
			decorationFor({ tdl: "underline", tds: "dashed" }, color, w),
		).toMatchObject({ decoration: "UNDERLINE", decorationStyle: "DOTTED" });
		expect(
			decorationFor({ tdl: "line-through", tds: "double" }, color, w),
		).toMatchObject({ decoration: "STRIKETHROUGH", decorationStyle: "SOLID" });
		expect(w.count("DECORATION_STYLE_APPROXIMATED")).toBe(2);
		expect(
			decorationFor(
				{ tdl: "underline", tds: "wavy", tuo: "3px", tdt: "2px" },
				color,
			),
		).toMatchObject({
			decorationStyle: "WAVY",
			decorationOffset: { unit: "PIXELS", value: 3 },
			decorationThickness: 2,
		});
		expect(
			decorationFor({ tdl: "underline", tuo: "10%" }, color).decorationOffset,
		).toEqual({ unit: "PERCENT", value: 10 });
		expect(
			decorationFor({ tdl: "underline", tuo: "auto", tdt: "from-font" }, color),
		).toMatchObject({ decorationOffset: { unit: "AUTO" } });
		expect(
			decorationFor({ tdl: "underline", tdt: "auto" }, color)
				.decorationThickness,
		).toBeUndefined();
		expect(
			decorationFor({ tdl: "underline", tdsi: "none" }, color)
				.decorationSkipInk,
		).toBe(false);
		expect(decorationFor({ tdl: "overline" }, color)).toEqual({
			decoration: "NONE",
		});
		// A decoration color equal to the text color is left implicit.
		expect(
			decorationFor({ tdl: "underline", tdc: "rgb(0, 0, 0)" }, color)
				.decorationColor,
		).toBeUndefined();
		expect(
			decorationFor({ tdl: "underline", tdc: "rgb(255, 0, 0)" }, color)
				.decorationColor,
		).toMatchObject({ r: 1 });
	});

	it("buildRun reads font, line height, letter spacing, fill color and links", () => {
		const run = buildRun(
			{
				...RUN,
				ff: '"Inter Var", sans-serif',
				fwt: "600",
				fst: "italic",
				lh: "normal",
				ls: "0.5px",
				tfc: "rgb(255, 0, 0)",
				fz: "0.5px",
			},
			0,
			4,
			"javascript:alert(1)",
		);
		expect(run).toMatchObject({
			fontStack: ["Inter Var", "sans-serif"],
			weight: 600,
			italic: true,
			size: 1,
			lineHeight: { unit: "AUTO" },
			letterSpacing: 0.5,
			color: { r: 1, g: 0, b: 0 },
		});
		expect(run.href).toBeUndefined();
		expect(buildRun(RUN, 0, 1, "https://example.com/a").href).toBe(
			"https://example.com/a",
		);
		expect(buildRun(RUN, 0, 1, undefined).lineHeight).toEqual({
			unit: "PIXELS",
			value: 24,
		});
		const w = new WarningCollector();
		buildRun({ ...RUN, va: "super" }, 0, 1, undefined, w);
		expect(w.has("VERTICAL_ALIGN_IGNORED")).toBe(true);
	});

	it("allowedHref keeps http(s), mailto and tel only", () => {
		expect(allowedHref("mailto:a@b.c")).toBe("mailto:a@b.c");
		expect(allowedHref("tel:+1")).toBe("tel:+1");
		expect(allowedHref("data:text/html,x")).toBeUndefined();
		expect(allowedHref("https://x.y/".padEnd(3000, "a"))).toBeUndefined();
	});

	it("text-align start/end resolve with direction", () => {
		expect(resolveTextAlign("start", "ltr")).toBe("LEFT");
		expect(resolveTextAlign("start", "rtl")).toBe("RIGHT");
		expect(resolveTextAlign("end", "rtl")).toBe("LEFT");
		expect(resolveTextAlign("justify", "ltr")).toBe("JUSTIFIED");
		expect(resolveTextAlign("-webkit-center", "ltr")).toBe("CENTER");
	});
});

describe("geometry, truncation and clamp", () => {
	const base = {
		lines: 1,
		whiteSpace: "normal",
		align: "LEFT" as const,
		blockLevel: true,
		trunc: false,
		clamp: 0,
	};
	it("one left-aligned line hugs; several lines or a centered block line keep the block width", () => {
		expect(textGeometryMode(base)).toMatchObject({
			autoResize: "WIDTH_AND_HEIGHT",
			widthFromBlock: false,
		});
		expect(textGeometryMode({ ...base, lines: 3 })).toMatchObject({
			autoResize: "HEIGHT",
			widthFromBlock: true,
		});
		expect(textGeometryMode({ ...base, align: "CENTER" })).toMatchObject({
			autoResize: "HEIGHT",
		});
		expect(
			textGeometryMode({ ...base, align: "CENTER", whiteSpace: "nowrap" })
				.autoResize,
		).toBe("WIDTH_AND_HEIGHT");
		expect(
			textGeometryMode({ ...base, align: "CENTER", blockLevel: false })
				.autoResize,
		).toBe("WIDTH_AND_HEIGHT");
	});

	it("ellipsis → NONE with maxLines 1; line clamp → HEIGHT with maxLines n", () => {
		expect(textGeometryMode({ ...base, trunc: true })).toEqual({
			autoResize: "NONE",
			truncation: { maxLines: 1 },
			widthFromBlock: true,
		});
		expect(textGeometryMode({ ...base, lines: 2, clamp: 2 })).toEqual({
			autoResize: "HEIGHT",
			truncation: { maxLines: 2 },
			widthFromBlock: true,
		});
	});
});

describe("lists", () => {
	it("listMarker for each style type", () => {
		expect(listMarker("disc", 1)).toBe("• ");
		expect(listMarker("circle", 1)).toBe("◦ ");
		expect(listMarker("square", 1)).toBe("▪ ");
		expect(listMarker("decimal", 3)).toBe("3. ");
		expect(listMarker("decimal-leading-zero", 7)).toBe("07. ");
		expect(listMarker("lower-alpha", 1)).toBe("a. ");
		expect(listMarker("lower-latin", 28)).toBe("ab. ");
		expect(listMarker("upper-alpha", 2)).toBe("B. ");
		expect(listMarker("lower-roman", 4)).toBe("iv. ");
		expect(listMarker("upper-roman", 1994)).toBe("MCMXCIV. ");
		expect(listMarker("none", 1)).toBe("");
		expect(listMarker("georgian", 5)).toBe("5. ");
	});

	it("start and reversed numbering", () => {
		expect(listNumbers(3, 3, false)).toEqual([3, 4, 5]);
		expect(listNumbers(3, 3, true)).toEqual([3, 2, 1]);
	});

	it("native list eligibility: disc bullets or decimal from 1, not reversed", () => {
		expect(
			isNativeList({
				ordered: false,
				start: 1,
				reversed: false,
				styleType: "disc",
			}),
		).toBe(true);
		expect(
			isNativeList({
				ordered: true,
				start: 1,
				reversed: false,
				styleType: "decimal",
			}),
		).toBe(true);
		expect(
			isNativeList({
				ordered: true,
				start: 3,
				reversed: false,
				styleType: "decimal",
			}),
		).toBe(false);
		expect(
			isNativeList({
				ordered: true,
				start: 1,
				reversed: true,
				styleType: "decimal",
			}),
		).toBe(false);
		expect(
			isNativeList({
				ordered: false,
				start: 1,
				reversed: false,
				styleType: "square",
			}),
		).toBe(false);
		expect(
			isNativeList({
				ordered: true,
				start: 1,
				reversed: false,
				styleType: "lower-roman",
			}),
		).toBe(false);
	});
});
