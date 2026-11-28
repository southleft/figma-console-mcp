/**
 * Text size requests for graph layouts.
 *
 * Layout never measures text itself: it asks a TextSizer for the box of each
 * label. The real pipeline answers from the plugin's measure pass (a TextNode
 * in the exact effective font); dryRun and tests answer with the estimator.
 * Requests carry a deterministic key built from everything that changes the
 * measurement (text, font, size, runs, wrap width, text box), so identical
 * labels are measured once (spec §5.5 step 11, §12.1).
 *
 * `box: "shape"` marks text drawn inside a ShapeWithText: FigJam sets shape
 * text at its own line height (150 %) and letter spacing, so the measure pass
 * copies both from a probe shape instead of using a TEXT node's defaults.
 */

import { fontKeyFor, type FontKey } from "../fonts.js";
import type { RichText, TextRun } from "../model.js";
import { SHAPE_LINE_HEIGHT_EM } from "../shape-metrics.js";
import { estimateSize, type EstimateFont } from "../text-estimate.js";
import type { Size } from "./types.js";

export interface FontRun {
	start: number;
	end: number;
	font: FontKey;
}

export interface TextRequest {
	key: string;
	text: string;
	/** Base font of the whole text. */
	font: FontKey;
	fontSize: number;
	/** Ranges in another font (bold/italic runs), offsets into `text`. */
	runs?: FontRun[];
	/** 0 = no wrapping. */
	wrapWidth: number;
	/** Text drawn inside a ShapeWithText (shape line height and letter spacing). */
	box?: "shape";
}

export type TextBox = "shape" | undefined;

export type TextSizer = (req: TextRequest) => Size;

/** Font runs for a label's emphasis runs on top of a base font. */
export function fontRuns(runs: readonly TextRun[] | undefined, base: FontKey): FontRun[] | undefined {
	if (!runs || !runs.length) return undefined;
	const baseBold = base === "bold" || base === "boldItalic";
	const baseItalic = base === "italic" || base === "boldItalic";
	const out: FontRun[] = [];
	for (const r of runs) {
		const font = fontKeyFor(baseBold || r.bold === true, baseItalic || r.italic === true, base === "regular" ? "regular" : "medium");
		if (font !== base && r.end > r.start) out.push({ start: r.start, end: r.end, font });
	}
	return out.length ? out : undefined;
}

export function textRequestKey(text: string, font: FontKey, fontSize: number, wrapWidth: number, runs?: readonly FontRun[], box?: TextBox): string {
	const runPart = runs && runs.length ? runs.map((r) => `${r.start}-${r.end}${r.font}`).join(",") : "";
	return `${font}|${fontSize}|${wrapWidth}|${box === "shape" ? "s" : ""}|${runPart}|${text}`;
}

export function makeRequest(text: string, font: FontKey, fontSize: number, wrapWidth: number, runs?: readonly TextRun[], box?: TextBox): TextRequest {
	const fr = fontRuns(runs, font);
	const req: TextRequest = { key: textRequestKey(text, font, fontSize, wrapWidth, fr, box), text, font, fontSize, wrapWidth };
	if (fr) req.runs = fr;
	if (box) req.box = box;
	return req;
}

export function requestForLabel(label: RichText, font: FontKey, fontSize: number, wrapWidth: number, box?: TextBox): TextRequest {
	return makeRequest(label.text, font, fontSize, wrapWidth, label.runs, box);
}

function estimateFont(f: FontKey): EstimateFont {
	return f === "bold" || f === "boldItalic" ? "bold" : "medium";
}

/** The server-side estimator as a sizer (dryRun, tests, and a fallback when a measurement is missing). */
export const estimateSizer: TextSizer = (req) => {
	const runs = req.runs?.map((r) => ({ start: r.start, end: r.end, bold: r.font === "bold" || r.font === "boldItalic" }));
	const s = estimateSize(req.text, { fontSize: req.fontSize, font: estimateFont(req.font), wrapWidth: req.wrapWidth, runs });
	const h = req.box === "shape" ? Math.ceil(s.lines * SHAPE_LINE_HEIGHT_EM * req.fontSize) : s.h;
	return { w: req.text.length ? s.w : 0, h };
};

/** A sizer backed by measured metrics, falling back to the estimator for anything not measured. */
export function metricsSizer(metrics: ReadonlyMap<string, Size>, fallback: TextSizer = estimateSizer): TextSizer {
	return (req) => metrics.get(req.key) ?? fallback(req);
}
