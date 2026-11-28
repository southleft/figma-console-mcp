/**
 * Text box → outer shape size per FigJam shapeType (spec §12.3).
 *
 * FigJam lays a ShapeWithText's label out in a text area it doesn't expose. It
 * draws the label at the shape text's own line height (150 %) and letter
 * spacing, wraps it at the area's width and cuts what doesn't fit with "…",
 * always drawing the first line even when it overflows the shape. The area
 * depends on the shapeType and on size regimes: rectangles pad 8 px a side
 * while the smaller side is under 100 px, 16 px up to about 280 px and 32 px
 * from 300 px; rounded rectangles, window panes and subroutines take larger
 * insets from 300 px wide; cylinders, files and folders keep tall caps.
 *
 * AREA_MODEL was fitted on 2026-11-28 from 2,128 live measurements (every
 * shapeType over a grid of sizes, fixture tests/fixtures/diagrams/
 * figjam-text-area-samples.json): per regime, area = a·size + b, the tightest
 * line below every measured lower bound, so the model never promises more
 * room than FigJam gave. Inside the measured uncertainty zones between
 * regimes, textArea() takes the smaller of both. outerSize() then picks the
 * smallest size whose area holds the measured text box (measured with the
 * same line height and letter spacing, see measure.ts).
 */

import type { FigJamShapeType, ShapeRender } from "./shapes.js";
import { FIGJAM_SHAPE_TYPES } from "./shapes.js";

export interface Size {
	w: number;
	h: number;
}

/** Shape roles that ignore the text box (spec §12.3, fixed-size roles). */
export const FIXED_SIZES = {
	start: { w: 24, h: 24 },
	endBullseye: { w: 30, h: 30 },
	endBullseyeInner: { w: 18, h: 18 },
	choice: { w: 32, h: 32 },
	forkTB: { w: 80, h: 8 },
	forkLR: { w: 8, h: 80 },
	junction: { w: 12, h: 12 },
	filledCircle: { w: 14, h: 14 },
	smallCircle: { w: 24, h: 24 },
	sticky: { w: 240, h: 240 },
	stickyWide: { w: 480, h: 240 },
	ganttBarHeight: 28,
	milestone: { w: 22, h: 22 },
	activationWidth: 12,
	/** SUMMING_JUNCTION and OR: FigJam draws no text in them, and never goes below 80 × 80. */
	symbol: { w: 80, h: 80 },
} as const;

/** FigJam shows no label text in these shapeTypes at any size (measured). */
export const TEXTLESS_SHAPE_TYPES: ReadonlySet<FigJamShapeType> = new Set<FigJamShapeType>(["SUMMING_JUNCTION", "OR"]);

/** FigJam's shape text line height, as a multiple of the font size (TextSublayer default 150 %). */
export const SHAPE_LINE_HEIGHT_EM = 1.5;

/** Extra room on both axes beyond the measured text box. */
export const FIT_MARGIN = 2;

/**
 * FigJam draws a connector label (150 % line height, -1.1 % letter spacing,
 * like shape text) inside a box 12 px wider than the text on each side and
 * 41 px tall for one line, 24 px more per extra line, at font sizes 12–16
 * (live probe 2026-11-28).
 */
export const CONNECTOR_LABEL = { padX: 12, oneLine: 41, perLine: 24 } as const;

/** The box FigJam draws for a connector label whose text measures `t` (shape text style). */
export function connectorLabelBox(t: Size, fontSize: number): Size {
	if (t.w <= 0 && t.h <= 0) return { w: 0, h: 0 };
	const pitch = SHAPE_LINE_HEIGHT_EM * fontSize;
	const lines = Math.max(1, Math.round(t.h / pitch));
	const first = Math.max(CONNECTOR_LABEL.oneLine, pitch + CONNECTOR_LABEL.oneLine - CONNECTOR_LABEL.perLine);
	return { w: Math.ceil(t.w + 2 * CONNECTOR_LABEL.padX), h: Math.ceil(first + (lines - 1) * Math.max(CONNECTOR_LABEL.perLine, pitch)) };
}

/**
 * ERD caps (crow's feet, bars, circles) sit on a straight stub FigJam draws
 * about 41.5 px out from each end; a connector whose straight run is shorter
 * than both stubs plus its label shows no line at all (live probe
 * 2026-11-28). ER layouts keep at least this much between ranks.
 */
export const ERD_CAP_STUB = 42;
export const ER_MIN_RANKSEP = 2 * ERD_CAP_STUB + 24;

type Line = readonly [number, number];
type Regime = "S" | "M" | "L" | "SN" | "SB" | "N" | "B";
interface AreaModel {
	w: Partial<Record<Regime, Line>>;
	h: Partial<Record<Regime, Line>>;
}
type TextShapeType = Exclude<FigJamShapeType, "SUMMING_JUNCTION" | "OR">;

/** Shapes whose insets switch on the width (≥ 300 px) instead of the smaller side. */
const WIDE: ReadonlySet<FigJamShapeType> = new Set<FigJamShapeType>(["ROUNDED_RECTANGLE", "INTERNAL_STORAGE", "PREDEFINED_PROCESS"]);

// prettier-ignore
const AREA_MODEL: Record<TextShapeType, AreaModel> = {
	SQUARE: { w: { S: [1, -22.05], M: [1, -38.05], L: [1.05, -91.05] }, h: { S: [0.9231, -18.52], M: [0.9882, -38.87], L: [1.08, -96.05] } },
	ELLIPSE: { w: { S: [0.7, -0.05], M: [0.6786, 2.09], L: [0.7, -0.05] }, h: { S: [0.7059, -9.23], M: [0.7059, -10.64], L: [0.72, -12.05] } },
	ROUNDED_RECTANGLE: { w: { SN: [0.98, -33.65], SB: [0.9917, -66.55], N: [1.0132, -40.94], B: [0.9917, -66.55] }, h: { SN: [0.96, -38.45], SB: [0, -0.05], N: [0.9882, -38.87], B: [1, -72.05] } },
	DIAMOND: { w: { S: [0.49, -9.86], M: [0.5, -14.05], L: [0.5, -14.05] }, h: { S: [0.8571, -48.05], M: [0.5, -18.05], L: [0.6, -48.05] } },
	TRIANGLE_UP: { w: { S: [0.5, -5.05], M: [0.5, -6.05], L: [0.525, -14.05] }, h: { S: [0, -0.05], M: [0.5, -34.05], L: [0.48, -24.05] } },
	TRIANGLE_DOWN: { w: { S: [0.5, -5.05], M: [0.5, -6.05], L: [0.525, -14.05] }, h: { S: [0, -0.05], M: [0.5, -34.05], L: [0.48, -24.05] } },
	PARALLELOGRAM_RIGHT: { w: { S: [0.56, -12.65], M: [0.5833, -18.73], L: [0.56, -8.46] }, h: { S: [0.96, -38.45], M: [0.9882, -38.87], L: [1, -40.05] } },
	PARALLELOGRAM_LEFT: { w: { S: [0.56, -12.65], M: [0.5833, -18.73], L: [0.56, -8.46] }, h: { S: [0.96, -38.45], M: [0.9882, -38.87], L: [1, -40.05] } },
	ENG_DATABASE: { w: { S: [1.015, -41.35], M: [1, -38.05], L: [1.0063, -38.55] }, h: { S: [0, -0.05], M: [1.0737, -118.16], L: [1.08, -120.05] } },
	ENG_QUEUE: { w: { S: [1, -94.05], M: [1, -94.05], L: [1.0063, -94.55] }, h: { S: [2, -136.06], M: [0.9882, -38.87], L: [1, -40.05] } },
	ENG_FILE: { w: { S: [1.05, -56.05], M: [1, -38.05], L: [1.0063, -38.55] }, h: { S: [0, -0.05], M: [1.0154, -142.21], L: [1, -136.06] } },
	ENG_FOLDER: { w: { S: [1.025, -50.55], M: [1, -38.05], L: [1.0063, -38.55] }, h: { S: [0, -0.05], M: [1.0105, -87.21], L: [1.08, -108.05] } },
	TRAPEZOID: { w: { S: [0.7412, -6.64], M: [0.7389, -7.05], L: [0.7318, -3.87] }, h: { S: [0.96, -38.45], M: [0.9882, -38.87], L: [1, -40.05] } },
	PREDEFINED_PROCESS: { w: { SN: [1.05, -77.05], SB: [0.98, -91.05], N: [1, -70.05], B: [1, -102.05] }, h: { SN: [2, -136.06], SB: [1.2, -72.05], N: [0.9882, -38.87], B: [1.04, -68.05] } },
	SHIELD: { w: { S: [1.015, -41.35], M: [1, -38.05], L: [1.0063, -38.55] }, h: { S: [0.75, -12.05], M: [0.75, -15.05], L: [0.8, -32.05] } },
	DOCUMENT_SINGLE: { w: { S: [1.015, -41.35], M: [1, -38.05], L: [1.0063, -38.55] }, h: { S: [1.2, -72.05], M: [0.9882, -50.87], L: [1, -52.05] } },
	DOCUMENT_MULTIPLE: { w: { S: [1, -52.05], M: [1, -54.05], L: [1, -53.05] }, h: { S: [1.2, -72.05], M: [0.9882, -50.87], L: [1, -52.05] } },
	MANUAL_INPUT: { w: { S: [1.015, -41.35], M: [1, -38.05], L: [1.0063, -38.55] }, h: { S: [2.6667, -213.39], M: [1.0105, -51.21], L: [1.08, -72.05] } },
	HEXAGON: { w: { S: [0.8853, -8.71], M: [0.875, -7.05], L: [0.875, -7.05] }, h: { S: [0.96, -38.45], M: [0.9882, -38.87], L: [1, -40.05] } },
	CHEVRON: { w: { S: [1, -92.05], M: [1.0033, -93.38], L: [1.0063, -94.55] }, h: { S: [2, -136.06], M: [0.9882, -38.87], L: [1, -40.05] } },
	PENTAGON: { w: { S: [0.77, -4.25], M: [0.7875, -10.55], L: [0.75, 3.95] }, h: { S: [0.6667, -12.05], M: [0.64, -10.45], L: [0.6, 11.95] } },
	OCTAGON: { w: { S: [0.77, -4.25], M: [0.7875, -10.55], L: [0.75, 3.95] }, h: { S: [0.6923, -3.74], M: [0.7636, -10.96], L: [0.8, -20.05] } },
	STAR: { w: { S: [0.6176, -7.87], M: [0.6125, -7.05], L: [0.6125, -7.05] }, h: { S: [0.5714, -8.06], M: [0.6, -12.05], L: [0.6, -12.05] } },
	PLUS: { w: { S: [1.015, -41.35], M: [1, -38.05], L: [1.0063, -38.55] }, h: { S: [0.6667, -29.38], M: [0.4286, -6.91], L: [0.4, 7.95] } },
	ARROW_LEFT: { w: { S: [1, -76.05], M: [1, -76.05], L: [1, -76.05] }, h: { S: [0.8571, -44.62], M: [0.5, -12.05], L: [0.6, -48.05] } },
	ARROW_RIGHT: { w: { S: [1, -76.05], M: [1, -76.05], L: [1, -76.05] }, h: { S: [0.8571, -44.62], M: [0.5, -12.05], L: [0.6, -48.05] } },
	SPEECH_BUBBLE: { w: { S: [1.015, -41.35], M: [1, -38.05], L: [1.0063, -38.55] }, h: { S: [1, -56.05], M: [0.9, -48.05], L: [1.08, -96.05] } },
	INTERNAL_STORAGE: { w: { SN: [0.98, -40.65], SB: [0.9917, -66.55], N: [1, -46.05], B: [0.9917, -66.55] }, h: { SN: [2.6667, -213.39], SB: [2.4, -192.05], N: [1.0105, -51.21], B: [1, -72.05] } },
};

/**
 * FigJam never lets these shapeTypes go below 80 × 80 (resize clamps each
 * axis; live probe 2026-11-28).
 */
export const FIGJAM_MIN_80: ReadonlySet<FigJamShapeType> = new Set<FigJamShapeType>([
	"ENG_DATABASE", "ENG_QUEUE", "ENG_FILE", "ENG_FOLDER", "PREDEFINED_PROCESS", "DOCUMENT_SINGLE", "DOCUMENT_MULTIPLE", "MANUAL_INPUT",
	"CHEVRON", "PLUS", "ARROW_LEFT", "ARROW_RIGHT", "SUMMING_JUNCTION", "OR", "SPEECH_BUBBLE", "INTERNAL_STORAGE",
]);

/** Smallest sizes per shapeType (look, not text fit), never under FigJam's own floor. */
const MIN_SIZE: Record<FigJamShapeType, Size> = {
	SQUARE: { w: 120, h: 56 },
	ROUNDED_RECTANGLE: { w: 120, h: 56 },
	ENG_FILE: { w: 120, h: 80 },
	INTERNAL_STORAGE: { w: 120, h: 80 },
	PREDEFINED_PROCESS: { w: 140, h: 80 },
	DOCUMENT_SINGLE: { w: 120, h: 80 },
	DOCUMENT_MULTIPLE: { w: 120, h: 80 },
	ENG_FOLDER: { w: 120, h: 80 },
	MANUAL_INPUT: { w: 120, h: 80 },
	ENG_DATABASE: { w: 100, h: 80 },
	ENG_QUEUE: { w: 120, h: 80 },
	ELLIPSE: { w: 100, h: 56 },
	DIAMOND: { w: 120, h: 80 },
	HEXAGON: { w: 120, h: 56 },
	PARALLELOGRAM_RIGHT: { w: 130, h: 56 },
	PARALLELOGRAM_LEFT: { w: 130, h: 56 },
	TRAPEZOID: { w: 130, h: 56 },
	TRIANGLE_UP: { w: 120, h: 100 },
	TRIANGLE_DOWN: { w: 120, h: 100 },
	CHEVRON: { w: 120, h: 80 },
	PENTAGON: { w: 120, h: 72 },
	OCTAGON: { w: 120, h: 72 },
	STAR: { w: 120, h: 72 },
	SHIELD: { w: 120, h: 72 },
	SPEECH_BUBBLE: { w: 120, h: 80 },
	ARROW_LEFT: { w: 120, h: 80 },
	ARROW_RIGHT: { w: 120, h: 80 },
	PLUS: { w: 120, h: 80 },
	SUMMING_JUNCTION: { ...FIXED_SIZES.symbol },
	OR: { ...FIXED_SIZES.symbol },
};

const TEXT_LIKE_MIN: Size = { w: 40, h: 24 };
const CIRCLE_MIN = 64;

export function hasRule(t: string): t is FigJamShapeType {
	return Object.prototype.hasOwnProperty.call(MIN_SIZE, t);
}

function isTextShape(t: FigJamShapeType): t is TextShapeType {
	return !TEXTLESS_SHAPE_TYPES.has(t);
}

/**
 * Regimes a W × H shape may be in. Measured edges: 8 px padding up to a
 * smaller side of 98, 16 px from 100; 16 px up to 280, 32 px from 300; wide
 * shapes switch at a width of 296 → 300. In between, both neighbours apply.
 */
function regimesAt(t: FigJamShapeType, W: number, H: number): Regime[] {
	const m = Math.min(W, H);
	const small: Array<"S" | ""> = m < 98 ? ["S"] : m < 100 ? ["S", ""] : [""];
	const out: Regime[] = [];
	if (WIDE.has(t)) {
		const big: Array<"N" | "B"> = W < 296 ? ["N"] : W < 300 ? ["N", "B"] : ["B"];
		for (const s of small) for (const b of big) out.push(`${s}${b}` as Regime);
		return out;
	}
	for (const s of small) {
		if (s) out.push("S");
		else if (m < 280) out.push("M");
		else if (m < 300) out.push("M", "L");
		else out.push("L");
	}
	return out;
}

function evalAxis(lines: Partial<Record<Regime, Line>>, regs: readonly Regime[], x: number): number {
	let v = Infinity;
	for (const r of regs) {
		const l = lines[r];
		if (l) v = Math.min(v, l[0] * x + l[1]);
	}
	if (v === Infinity) for (const l of Object.values(lines) as Line[]) v = Math.min(v, l[0] * x + l[1]);
	return Math.max(0, v);
}

/**
 * The room FigJam gives a label inside a W × H shape (conservative). Zero for
 * shapeTypes FigJam draws no text in.
 */
export function textArea(t: FigJamShapeType, W: number, H: number): Size {
	if (!isTextShape(t)) return { w: 0, h: 0 };
	const model = AREA_MODEL[t];
	const regs = regimesAt(t, W, H);
	return { w: evalAxis(model.w, regs, W), h: evalAxis(model.h, regs, H) };
}

/** Bounds a regime puts on W and H (lo inclusive, hi exclusive). */
function regimeBox(r: Regime): { minLo: number; minHi: number; wLo: number; wHi: number } {
	const small = r === "S" || r === "SN" || r === "SB";
	const minLo = small ? 0 : r === "L" ? 300 : 100;
	const minHi = small ? 98 : r === "M" ? 280 : Infinity;
	const wLo = r === "B" || r === "SB" ? 300 : 0;
	const wHi = r === "N" || r === "SN" ? 296 : Infinity;
	return { minLo, minHi, wLo, wHi };
}

/** Smallest x with a·x + b ≥ need, or null when the line never gets there. */
function invert(line: Line | undefined, need: number): number | null {
	if (!line) return null;
	if (need <= 0) return 0;
	const [a, b] = line;
	if (b >= need) return 0;
	if (a <= 0) return null;
	return Math.ceil((need - b) / a);
}

const NUDGE_LIMIT = 4_000;

/**
 * Smallest W × H (by area, then width) whose text area holds needW × needH,
 * starting from each regime's inverse and nudging up until textArea() agrees.
 */
function fit(t: TextShapeType, needW: number, needH: number, min: Size, square: boolean): Size {
	const model = AREA_MODEL[t];
	let best: Size | null = null;
	for (const r of Object.keys(model.w) as Regime[]) {
		const iw = invert(model.w[r], needW);
		const ih = invert(model.h[r], needH);
		if (iw === null || ih === null) continue;
		const box = regimeBox(r);
		let W = Math.max(iw, min.w, box.wLo, box.minLo);
		let H = Math.max(ih, min.h, box.minLo);
		if (square) W = H = Math.max(W, H);
		if (W >= box.wHi || Math.min(W, H) >= box.minHi) continue;
		let ok = false;
		for (let i = 0; i < NUDGE_LIMIT; i++) {
			const a = textArea(t, W, H);
			const okW = a.w >= needW;
			const okH = a.h >= needH;
			if (okW && okH) {
				ok = true;
				break;
			}
			if (!okW) W++;
			if (!okH) H++;
			if (square) W = H = Math.max(W, H);
		}
		if (!ok) continue;
		if (!best || W * H < best.w * best.h || (W * H === best.w * best.h && W < best.w)) best = { w: W, h: H };
	}
	if (best) return best;
	// Unreachable for the measured shapes; keep a generous box rather than failing.
	const d = Math.ceil(2 * Math.max(needW, needH) + 160);
	return square ? { w: d, h: d } : { w: Math.ceil(Math.max(min.w, 2 * needW + 160)), h: Math.ceil(Math.max(min.h, 2 * needH + 160)) };
}

/**
 * Outer size for a shape holding a `tw × th` text box, measured with the
 * shape text's own line height and letter spacing. `render` selects the
 * special cases: text-like shapes are borderless squares hugging their text;
 * circles are round; fixed-size renders ignore the text.
 */
export function outerSize(shapeType: FigJamShapeType, tw: number, th: number, render: ShapeRender = "shape"): Size {
	const needW = tw > 0 ? tw + FIT_MARGIN : 0;
	const needH = th > 0 ? th + FIT_MARGIN : 0;
	switch (render) {
		case "text-like":
			return fit("SQUARE", needW, needH, TEXT_LIKE_MIN, false);
		case "filled-circle":
			return { ...FIXED_SIZES.filledCircle };
		case "small-circle":
			return { ...FIXED_SIZES.smallCircle };
		case "bullseye":
			return { ...FIXED_SIZES.endBullseye };
		case "bar":
			return { ...FIXED_SIZES.forkTB };
		case "circle":
		case "double-circle":
			return fit("ELLIPSE", needW, needH, { w: CIRCLE_MIN, h: CIRCLE_MIN }, true);
		default:
			if (!isTextShape(shapeType)) return { ...MIN_SIZE[shapeType] };
			return fit(shapeType, needW, needH, MIN_SIZE[shapeType], false);
	}
}

/**
 * Width a label may wrap to inside a shape whose outer width should stay
 * within `maxNodeWidth` (spec §12.1): the text area at that width for a
 * multi-line label (the regimes a shape of that width and a 100–280 px height
 * can be in), less the fit margin. Diamonds and ellipses keep the spec's
 * explicit fractions, so decisions grow wide rather than tall.
 */
export function textAreaWidth(shapeType: FigJamShapeType, maxNodeWidth: number, render: ShapeRender = "shape"): number {
	if (render === "filled-circle" || render === "small-circle" || render === "bullseye" || render === "bar") return 0;
	const t: FigJamShapeType = render === "text-like" ? "SQUARE" : render === "circle" || render === "double-circle" ? "ELLIPSE" : shapeType;
	if (!isTextShape(t)) return 0;
	if (t === "ELLIPSE") return Math.floor(0.7 * maxNodeWidth);
	if (t === "DIAMOND") return Math.floor(Math.min(160, 0.6 * maxNodeWidth));
	const W = Math.max(maxNodeWidth, MIN_SIZE[t].w);
	const H = render === "circle" || render === "double-circle" ? W : Math.min(W, 150);
	return Math.max(40, Math.floor(textArea(t, W, H).w - FIT_MARGIN));
}

export const ALL_SHAPE_TYPES = FIGJAM_SHAPE_TYPES;

/**
 * ER table geometry (§12.3). Row and line heights come from the table probe
 * (measured with the `medium` font at 14 px on a probe cell); these are the
 * fallbacks when the probe can't run (dryRun). Live probes: a new
 * createTable(2, 2) is 384×128 with Inter Medium 16 cells (2026-11-27); cell
 * text is set at 150 % line height and -1.1 % letter spacing, like shape text,
 * and a cell pads its text 20 px on every side, so a one-line 14 px row is
 * 21 + 2 × 20.5 = 62 and a column needs its text width + 40; FigJam never
 * makes a column narrower than 64 (2026-11-28).
 */
export const TABLE_METRICS = {
	cellPadX: 20,
	minColumnWidth: 64,
	cellPadY: 20.5,
	maxColumnWidth: 320,
	rowHeightFallback: 62,
	lineHeightFallback: 21,
} as const;
