/**
 * Server-side text size estimates (spec §12.2). Real builds measure every
 * label in the plugin; this is only for `dryRun`, for pre-wrapping connector
 * labels (connector text can't be width-constrained in FigJam), and as a
 * fallback when a measurement is missing.
 *
 * The advance tables are calibration #1 (§21.6), measured live on 2026-11-27
 * with a TextNode in a FigJam board: each ASCII glyph's width at fontSize 100,
 * divided by 100 (em units), for Inter Medium and Inter Bold. Both fonts
 * measured a 1.21 em line height. See .notes/parity/live-results.md.
 */

import type { TextRun } from "./model.js";

/** Advance widths in em for ASCII 32..126, Inter Medium (measured live). */
const INTER_MEDIUM_EM: readonly number[] = [
	0.26, 0.29, 0.4, 0.64, 0.64, 0.83, 0.65, 0.22, 0.38, 0.38, 0.52, 0.67, 0.29, 0.46, 0.28, 0.37,
	0.64, 0.47, 0.61, 0.64, 0.65, 0.62, 0.64, 0.58, 0.63, 0.64, 0.28, 0.29, 0.67, 0.67, 0.67, 0.52,
	0.97, 0.7, 0.65, 0.73, 0.72, 0.6, 0.59, 0.75, 0.74, 0.27, 0.55, 0.66, 0.56, 0.9, 0.75, 0.77,
	0.64, 0.77, 0.64, 0.64, 0.65, 0.74, 0.7, 0.98, 0.67, 0.68, 0.64, 0.38, 0.37, 0.38, 0.47, 0.49,
	0.5, 0.57, 0.63, 0.57, 0.63, 0.59, 0.37, 0.62, 0.6, 0.25, 0.25, 0.56, 0.25, 0.88, 0.6, 0.6,
	0.62, 0.62, 0.38, 0.54, 0.38, 0.59, 0.57, 0.82, 0.55, 0.57, 0.55, 0.38, 0.34, 0.38, 0.67,
];

/** Advance widths in em for ASCII 32..126, Inter Bold (measured live). */
const INTER_BOLD_EM: readonly number[] = [
	0.23, 0.32, 0.39, 0.65, 0.65, 0.86, 0.67, 0.21, 0.41, 0.41, 0.56, 0.68, 0.3, 0.47, 0.3, 0.39,
	0.69, 0.49, 0.63, 0.66, 0.67, 0.64, 0.66, 0.59, 0.66, 0.66, 0.3, 0.3, 0.68, 0.68, 0.68, 0.56,
	1.03, 0.75, 0.66, 0.75, 0.72, 0.61, 0.58, 0.76, 0.74, 0.28, 0.57, 0.69, 0.56, 0.91, 0.73, 0.78,
	0.64, 0.78, 0.65, 0.65, 0.67, 0.73, 0.75, 1.03, 0.71, 0.72, 0.66, 0.41, 0.39, 0.41, 0.48, 0.51,
	0.49, 0.58, 0.63, 0.58, 0.63, 0.59, 0.38, 0.63, 0.6, 0.27, 0.27, 0.58, 0.27, 0.91, 0.62, 0.61,
	0.63, 0.63, 0.41, 0.56, 0.4, 0.62, 0.58, 0.85, 0.57, 0.58, 0.57, 0.41, 0.37, 0.41, 0.68,
];

export const LINE_HEIGHT_EM = 1.21;
export const CJK_EM = 1.0;
export const EMOJI_EM = 1.25;
export const OTHER_EM = 0.6;

export type EstimateFont = "medium" | "bold";

const PICTO_RE = /\p{Extended_Pictographic}/u;
const MARK_RE = /\p{M}/u;

function isCjkOrFullwidth(cp: number): boolean {
	return (
		(cp >= 0x1100 && cp <= 0x115f) ||
		(cp >= 0x2e80 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe30 && cp <= 0xfe4f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	);
}

/** Width of one code point in em. `afterZwj` makes the second half of a ZWJ emoji sequence free. */
export function charAdvanceEm(cp: number, font: EstimateFont = "medium", afterZwj = false): number {
	if (cp >= 32 && cp <= 126) return (font === "bold" ? INTER_BOLD_EM : INTER_MEDIUM_EM)[cp - 32];
	if (cp === 9) return 4 * INTER_MEDIUM_EM[0];
	if (cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f) || cp < 32) return 0;
	const ch = String.fromCodePoint(cp);
	if (MARK_RE.test(ch)) return 0;
	if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return EMOJI_EM / 2;
	if (PICTO_RE.test(ch)) return afterZwj ? 0 : EMOJI_EM;
	if (isCjkOrFullwidth(cp)) return CJK_EM;
	return OTHER_EM;
}

function boldAt(runs: TextRun[] | undefined, index: number): boolean {
	if (!runs) return false;
	for (const r of runs) if (r.bold && index >= r.start && index < r.end) return true;
	return false;
}

/**
 * Width in px of `text` (no line breaks). `offset` is the UTF-16 index of
 * `text` inside the full label, so runs line up when measuring a slice.
 */
export function measureWidth(
	text: string,
	fontSize: number,
	font: EstimateFont = "medium",
	runs?: TextRun[],
	offset = 0,
): number {
	let em = 0;
	let prevZwj = false;
	for (let i = 0; i < text.length; ) {
		const cp = text.codePointAt(i) ?? 0;
		const f: EstimateFont = font === "bold" || boldAt(runs, offset + i) ? "bold" : "medium";
		em += charAdvanceEm(cp, f, prevZwj);
		prevZwj = cp === 0x200d;
		i += cp > 0xffff ? 2 : 1;
	}
	return em * fontSize;
}

interface Token {
	text: string;
	start: number;
	space: boolean;
}

function tokenize(paragraph: string, base: number): Token[] {
	const out: Token[] = [];
	const re = /( +)|([^ ]+)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(paragraph)) !== null) {
		out.push({ text: m[0], start: base + m.index, space: m[1] !== undefined });
	}
	return out;
}

/**
 * Greedy word wrap for estimates. Words wider than the line are broken by
 * character (the estimate has to fit somewhere; real pre-wrapping never
 * splits words, see `preWrap`).
 */
export function wrapEstimate(
	text: string,
	widthPx: number,
	fontSize: number,
	font: EstimateFont = "medium",
	runs?: TextRun[],
): string[] {
	const lines: string[] = [];
	let base = 0;
	for (const para of text.split("\n")) {
		if (widthPx <= 0) {
			lines.push(para);
			base += para.length + 1;
			continue;
		}
		let line = "";
		let lineW = 0;
		let pendingSpace = "";
		let pendingSpaceW = 0;
		for (const tok of tokenize(para, base)) {
			const w = measureWidth(tok.text, fontSize, font, runs, tok.start);
			if (tok.space) {
				pendingSpace = tok.text;
				pendingSpaceW = w;
				continue;
			}
			if (line && lineW + pendingSpaceW + w <= widthPx) {
				line += pendingSpace + tok.text;
				lineW += pendingSpaceW + w;
			} else {
				if (line) lines.push(line);
				line = "";
				lineW = 0;
				if (w <= widthPx) {
					line = tok.text;
					lineW = w;
				} else {
					// Break an overlong word at character boundaries.
					let chunk = "";
					let chunkW = 0;
					for (let i = 0; i < tok.text.length; ) {
						const cp = tok.text.codePointAt(i) ?? 0;
						const s = String.fromCodePoint(cp);
						const cw = measureWidth(s, fontSize, font, runs, tok.start + i);
						if (chunk && chunkW + cw > widthPx) {
							lines.push(chunk);
							chunk = "";
							chunkW = 0;
						}
						chunk += s;
						chunkW += cw;
						i += s.length;
					}
					line = chunk;
					lineW = chunkW;
				}
			}
			pendingSpace = "";
			pendingSpaceW = 0;
		}
		lines.push(line);
		base += para.length + 1;
	}
	return lines;
}

export interface EstimateOptions {
	fontSize: number;
	font?: EstimateFont;
	/** 0 or absent = no wrapping. */
	wrapWidth?: number;
	runs?: TextRun[];
}

export interface EstimatedSize {
	w: number;
	h: number;
	lines: number;
}

export function estimateSize(text: string, opts: EstimateOptions): EstimatedSize {
	const font = opts.font ?? "medium";
	const lines = wrapEstimate(text, opts.wrapWidth ?? 0, opts.fontSize, font, opts.runs);
	let w = 0;
	let base = 0;
	// Offsets for runs: wrapped lines don't keep exact positions, so measure the
	// paragraph slices with their own offsets when there is no wrapping.
	for (const line of lines) {
		w = Math.max(w, measureWidth(line, opts.fontSize, font, opts.wrapWidth ? undefined : opts.runs, base));
		base += line.length + 1;
	}
	const n = Math.max(1, lines.length);
	return { w: Math.ceil(w), h: Math.ceil(n * LINE_HEIGHT_EM * opts.fontSize), lines: n };
}

/**
 * Pre-wraps a connector label by replacing the space at each break with "\n".
 * No characters are inserted or removed, so run offsets stay valid and the
 * output has exactly the input's length. A word wider than the line stays whole.
 */
export function preWrap(
	text: string,
	widthPx: number,
	fontSize: number,
	font: EstimateFont = "medium",
	runs?: TextRun[],
): string {
	if (widthPx <= 0) return text;
	const out = text.split("");
	let base = 0;
	for (const para of text.split("\n")) {
		let lineW = 0;
		let lineHasWord = false;
		let pendingSpaceAt = -1;
		let pendingSpaceW = 0;
		for (const tok of tokenize(para, base)) {
			const w = measureWidth(tok.text, fontSize, font, runs, tok.start);
			if (tok.space) {
				pendingSpaceAt = tok.start;
				pendingSpaceW = w;
				continue;
			}
			if (lineHasWord && lineW + pendingSpaceW + w > widthPx && pendingSpaceAt >= 0) {
				out[pendingSpaceAt] = "\n";
				lineW = w;
			} else {
				lineW += (lineHasWord ? pendingSpaceW : 0) + w;
			}
			lineHasWord = true;
			pendingSpaceAt = -1;
			pendingSpaceW = 0;
		}
		base += para.length + 1;
	}
	return out.join("");
}
