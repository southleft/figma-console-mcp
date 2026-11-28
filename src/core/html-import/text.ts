/**
 * Text helpers shared by the collector and the normalizer (spec §3.1, §5.3.3, §6.3).
 *
 * collapseWhitespace is defined in collector.ts because it ships to the page inside the collector
 * source (it has to be a self-contained declaration there); the normalizer imports it from here
 * so both sides collapse white space identically. The rest maps computed text styles onto Figma's
 * text model: one TextRun per styled range, text case, decorations (Figma has no DASHED), list
 * markers, alignment and the auto-resize mode a paragraph's geometry implies.
 */

import {
	parseBoxShadow,
	parseColor,
	parseFontFamilyList,
	parseFontWeight,
	parseLength,
	type ShadowValue,
} from "./css-values.js";
import { warnSpec } from "./spec-warnings.js";
import type { RGBA, TextRun, TextSpec } from "./types.js";
import type { WarningCollector } from "./warnings.js";

export { collapseWhitespace } from "./collector.js";

const BLACK: RGBA = { r: 0, g: 0, b: 0, a: 1 };

/** text-transform + font-variant-caps → Figma textCase (characters stay as authored). */
export function textCaseFor(
	textTransform: string | undefined,
	fontVariantCaps?: string,
): TextRun["textCase"] {
	const caps = (fontVariantCaps ?? "").toLowerCase();
	if (caps === "small-caps" || caps === "all-small-caps") return "SMALL_CAPS";
	switch ((textTransform ?? "").toLowerCase()) {
		case "uppercase":
			return "UPPER";
		case "lowercase":
			return "LOWER";
		case "capitalize":
			return "TITLE";
		default:
			return "ORIGINAL";
	}
}

/** Only these schemes become hyperlinks (spec §6.3); everything else stays plain text. */
export function allowedHref(href: string | undefined): string | undefined {
	if (!href) return undefined;
	const h = href.trim();
	if (h.length > 2048) return undefined;
	return /^(https?:|mailto:|tel:)/i.test(h) ? h : undefined;
}

export interface DecorationFields {
	decoration: TextRun["decoration"];
	decorationStyle?: TextRun["decorationStyle"];
	decorationColor?: RGBA;
	decorationThickness?: number;
	decorationOffset?: TextRun["decorationOffset"];
	decorationSkipInk?: boolean;
}

/**
 * text-decoration-* → Figma decoration fields (spec §6.3). Figma's TextDecorationStyle is
 * SOLID | WAVY | DOTTED, so dashed becomes DOTTED and double SOLID
 * (DECORATION_STYLE_APPROXIMATED). Overline is ignored.
 */
export function decorationFor(
	s: Readonly<Record<string, string>>,
	color: RGBA,
	warnings?: WarningCollector,
): DecorationFields {
	const line = (s.tdl ?? "none").toLowerCase();
	const decoration: TextRun["decoration"] = /underline/.test(line)
		? "UNDERLINE"
		: /line-through/.test(line)
			? "STRIKETHROUGH"
			: "NONE";
	if (decoration === "NONE") return { decoration };
	const out: DecorationFields = { decoration };
	switch ((s.tds ?? "solid").toLowerCase()) {
		case "wavy":
			out.decorationStyle = "WAVY";
			break;
		case "dotted":
			out.decorationStyle = "DOTTED";
			break;
		case "dashed":
			out.decorationStyle = "DOTTED";
			warnSpec(warnings, "DECORATION_STYLE_APPROXIMATED", {
				example: "dashed",
			});
			break;
		case "double":
			out.decorationStyle = "SOLID";
			warnSpec(warnings, "DECORATION_STYLE_APPROXIMATED", {
				example: "double",
			});
			break;
		default:
			out.decorationStyle = "SOLID";
	}
	const dc = parseColor(s.tdc);
	if (
		dc &&
		(Math.abs(dc.r - color.r) > 0.002 ||
			Math.abs(dc.g - color.g) > 0.002 ||
			Math.abs(dc.b - color.b) > 0.002 ||
			Math.abs(dc.a - color.a) > 0.002)
	)
		out.decorationColor = dc;
	const thick = parseLength(s.tdt);
	if (thick !== null && thick > 0) out.decorationThickness = thick;
	const off = (s.tuo ?? "auto").trim().toLowerCase();
	if (off === "auto" || off === "") out.decorationOffset = { unit: "AUTO" };
	else if (/%$/.test(off)) {
		const n = Number.parseFloat(off);
		if (Number.isFinite(n))
			out.decorationOffset = { unit: "PERCENT", value: n };
	} else {
		const n = parseLength(off);
		if (n !== null) out.decorationOffset = { unit: "PIXELS", value: n };
	}
	if ((s.tdsi ?? "").toLowerCase() === "none") out.decorationSkipInk = false;
	return out;
}

/** The run's paint color: -webkit-text-fill-color when set to a real color, else color. */
export function runColor(s: Readonly<Record<string, string>>): RGBA {
	const c = parseColor(s.c) ?? BLACK;
	const fill = s.tfc ? parseColor(s.tfc) : null;
	return fill ?? c;
}

/** One computed run style → a TextRun for [start, end). */
export function buildRun(
	s: Readonly<Record<string, string>>,
	start: number,
	end: number,
	href: string | undefined,
	warnings?: WarningCollector,
): TextRun {
	const color = runColor(s);
	const size = Math.max(1, parseLength(s.fz) ?? 16);
	const lhRaw = (s.lh ?? "normal").trim().toLowerCase();
	const lhPx = lhRaw === "normal" ? null : parseLength(lhRaw);
	const fst = (s.fst ?? "normal").toLowerCase();
	const run: TextRun = {
		start,
		end,
		fontStack: parseFontFamilyList(s.ff),
		weight: parseFontWeight(s.fwt),
		italic: fst === "italic" || fst.startsWith("oblique"),
		size,
		lineHeight:
			lhPx !== null && lhPx > 0
				? { unit: "PIXELS", value: lhPx }
				: { unit: "AUTO" },
		letterSpacing: parseLength(s.ls) ?? 0,
		color,
		textCase: textCaseFor(s.tt, s.fvc),
		...decorationFor(s, color, warnings),
	};
	if (!run.fontStack.length) run.fontStack = ["sans-serif"];
	const link = allowedHref(href);
	if (link) run.href = link;
	const va = (s.va ?? "").toLowerCase();
	if (va === "sub" || va === "super")
		warnSpec(warnings, "VERTICAL_ALIGN_IGNORED");
	return run;
}

/** The first text-shadow of a run style, when there is one. */
export function runTextShadow(
	s: Readonly<Record<string, string>>,
): ShadowValue | null {
	if (!s.tsh || s.tsh === "none") return null;
	return parseBoxShadow(s.tsh, runColor(s))[0] ?? null;
}

/** -webkit-text-stroke of a run style (width > 0 only). */
export function runTextStroke(
	s: Readonly<Record<string, string>>,
): { color: RGBA; width: number } | null {
	const width = parseLength(s.tsw) ?? 0;
	if (width <= 0) return null;
	return { color: parseColor(s.tsc) ?? runColor(s), width };
}

/** text-align with start/end resolved by direction (spec §6.3). */
export function resolveTextAlign(
	textAlign: string | undefined,
	direction: string | undefined,
): TextSpec["align"] {
	const rtl = (direction ?? "ltr").toLowerCase() === "rtl";
	switch ((textAlign ?? "start").toLowerCase()) {
		case "center":
		case "-webkit-center":
			return "CENTER";
		case "right":
		case "-webkit-right":
			return "RIGHT";
		case "left":
		case "-webkit-left":
			return "LEFT";
		case "justify":
			return "JUSTIFIED";
		case "end":
			return rtl ? "LEFT" : "RIGHT";
		default:
			return rtl ? "RIGHT" : "LEFT";
	}
}

export interface TextGeometryInput {
	lines: number;
	whiteSpace: string;
	align: TextSpec["align"];
	/** Laid out by a block-level box (its width is the containing block's). */
	blockLevel: boolean;
	trunc: boolean;
	clamp: number;
}

/**
 * Auto-resize mode and truncation (spec §6.3): one left-aligned (or nowrap, or inline-level) line
 * hugs; several lines, or a block-level line that is centered/right/justified, keep the block's
 * width; ellipsis truncation is a fixed box with one line; line clamp keeps the width with
 * maxLines.
 */
export function textGeometryMode(g: TextGeometryInput): {
	autoResize: TextSpec["autoResize"];
	truncation?: { maxLines: number };
	widthFromBlock: boolean;
} {
	if (g.trunc)
		return {
			autoResize: "NONE",
			truncation: { maxLines: 1 },
			widthFromBlock: true,
		};
	if (g.clamp > 0)
		return {
			autoResize: "HEIGHT",
			truncation: { maxLines: g.clamp },
			widthFromBlock: true,
		};
	const nowrap = g.whiteSpace === "nowrap" || g.whiteSpace === "pre";
	if (g.lines <= 1 && (nowrap || g.align === "LEFT" || !g.blockLevel))
		return { autoResize: "WIDTH_AND_HEIGHT", widthFromBlock: false };
	return { autoResize: "HEIGHT", widthFromBlock: true };
}

function toRoman(n: number): string {
	if (n <= 0 || n >= 4000) return String(n);
	const table: Array<[number, string]> = [
		[1000, "m"],
		[900, "cm"],
		[500, "d"],
		[400, "cd"],
		[100, "c"],
		[90, "xc"],
		[50, "l"],
		[40, "xl"],
		[10, "x"],
		[9, "ix"],
		[5, "v"],
		[4, "iv"],
		[1, "i"],
	];
	let out = "";
	let v = n;
	for (const [k, s] of table) {
		while (v >= k) {
			out += s;
			v -= k;
		}
	}
	return out;
}

function toAlpha(n: number): string {
	if (n <= 0) return String(n);
	let out = "";
	let v = n;
	while (v > 0) {
		v--;
		out = String.fromCharCode(97 + (v % 26)) + out;
		v = Math.floor(v / 26);
	}
	return out;
}

const KNOWN_MARKERS = new Set([
	"disc",
	"circle",
	"square",
	"decimal",
	"decimal-leading-zero",
	"lower-alpha",
	"lower-latin",
	"upper-alpha",
	"upper-latin",
	"lower-roman",
	"upper-roman",
	"none",
]);

/** True when listMarker() renders this list-style-type exactly. */
export function isKnownListStyle(styleType: string): boolean {
	return KNOWN_MARKERS.has(styleType.toLowerCase());
}

/**
 * The marker text for item number `n` (spec §6.3): "3. ", "iv. ", "• ". Unknown styles fall back
 * to decimal (the caller reports LIST_MARKERS_APPROXIMATED).
 */
export function listMarker(styleType: string, n: number): string {
	switch (styleType.toLowerCase()) {
		case "none":
			return "";
		case "disc":
			return "• ";
		case "circle":
			return "◦ ";
		case "square":
			return "▪ ";
		case "decimal-leading-zero":
			return `${n >= 0 && n < 10 ? `0${n}` : String(n)}. `;
		case "lower-alpha":
		case "lower-latin":
			return `${toAlpha(n)}. `;
		case "upper-alpha":
		case "upper-latin":
			return `${toAlpha(n).toUpperCase()}. `;
		case "lower-roman":
			return `${toRoman(n)}. `;
		case "upper-roman":
			return `${toRoman(n).toUpperCase()}. `;
		default:
			return `${n}. `;
	}
}

/** Item numbers for a list of `count` items (start / reversed, as HTML defines them). */
export function listNumbers(
	count: number,
	start: number,
	reversed: boolean,
): number[] {
	const out: number[] = [];
	for (let i = 0; i < count; i++) out.push(reversed ? start - i : start + i);
	return out;
}

/**
 * A list Figma can show as a native list (spec §6.3): disc bullets or decimal numbers starting at
 * 1, not reversed. Everything else gets its markers written into the characters.
 */
export function isNativeList(list: {
	ordered: boolean;
	start: number;
	reversed: boolean;
	styleType: string;
}): boolean {
	const st = list.styleType.toLowerCase();
	if (list.reversed) return false;
	if (list.ordered) return st === "decimal" && list.start === 1;
	return st === "disc";
}

/** Median of a list (0 for an empty one). */
export function median(values: number[]): number {
	if (!values.length) return 0;
	const s = [...values].sort((a, b) => a - b);
	const m = Math.floor(s.length / 2);
	return s.length % 2
		? (s[m] as number)
		: ((s[m - 1] as number) + (s[m] as number)) / 2;
}

/** Private Use Area code points: icon-font glyphs (spec §6.3). */
export function hasPrivateUseChars(text: string): boolean {
	for (const ch of text) {
		const cp = ch.codePointAt(0) ?? 0;
		if (
			(cp >= 0xe000 && cp <= 0xf8ff) ||
			(cp >= 0xf0000 && cp <= 0xffffd) ||
			(cp >= 0x100000 && cp <= 0x10fffd)
		)
			return true;
	}
	return false;
}
