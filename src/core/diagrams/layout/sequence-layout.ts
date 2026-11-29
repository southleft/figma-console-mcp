/**
 * Sequence diagram layout (spec §13.6): columns, rows, message labels,
 * activations, blocks, notes, boxes and create/destroy.
 *
 * Message labels are TEXT nodes above floating STRAIGHT arrows (Mermaid's
 * look), measured at their wrap width, rather than connector text, which
 * FigJam centers on the line with a background that hides short arrows.
 * Lifelines are ELBOWED connectors from each top box's BOTTOM magnet to the
 * bottom box's TOP magnet; both boxes share a center x, so FigJam draws a
 * straight vertical line that follows the boxes if people move them.
 *
 * Columns first (every horizontal requirement is known from the measured
 * labels), then one pass over the events for y. Everything is in diagram
 * space and finally shifted so the content starts at the root padding.
 */

import { WarningSink } from "../errors.js";
import { extraKey, nodeKey, edgeKey } from "../ids.js";
import type { Participant, RichText, SeqEvent, SequenceModel, Cap } from "../model.js";
import { numberedLabel } from "../mermaid/sequence.js";
import type { ConnectorElement, Run, PlanElement, ShapeElement, TextElement, RectElement, LineElement, GroupElement, End } from "../plan.js";
import { outerSize, textAreaWidth } from "../shape-metrics.js";
import type { FigJamShapeType } from "../shapes.js";
import {
	DOTTED_DASH,
	finalizeColor,
	pickTextColor,
	themeConnectorColor,
	themePaint,
	toHex,
	type ResolvedStyle,
} from "../style.js";
import { LAYER, translateItems, unionOf, type DrawItem, type Drawing } from "./drawing.js";
import { ROOT_PADDING } from "./graph-layout.js";
import { fontRuns, makeRequest, requestForLabel, type TextRequest, type TextSizer } from "./text-requests.js";
import type { Rect, Size } from "./types.js";

export const SEQ = {
	participantMinW: 120,
	minColumnGap: 48,
	messageFont: 14,
	messageWrap: 280,
	labelGap: 4,
	arrowClearance: 20,
	minRow: 36,
	noteFont: 14,
	noteWrap: 220,
	noteGap: 16,
	noteInset: 8,
	noteOverhang: 60,
	headerPad: 16,
	blockPad: 12,
	/** Space after a block's frame, so a following separator or frame never shares its edge. */
	blockGap: 8,
	blockLevelPad: 10,
	blockSidePad: 60,
	blockLabelWrap: 320,
	activationW: 12,
	activationStep: 6,
	selfLoopW: 40,
	selfLoopMinH: 24,
	selfLabelGap: 8,
	boxPad: 24,
	boxLabelFont: 14,
	topGap: 24,
	mirrorGap: 24,
	crossFont: 16,
} as const;

const LIFELINE_COLOR = "#B3B3B3";
const FRAME_COLOR = "#757575";

/** Participant type → FigJam shape (§13.6 step 7). */
export const PARTICIPANT_SHAPES: Readonly<Record<Participant["type"], FigJamShapeType>> = {
	participant: "ROUNDED_RECTANGLE",
	boundary: "ROUNDED_RECTANGLE",
	control: "ROUNDED_RECTANGLE",
	actor: "ELLIPSE",
	entity: "ELLIPSE",
	database: "ENG_DATABASE",
	queue: "ENG_QUEUE",
	collections: "DOCUMENT_MULTIPLE",
};

/** Abstract shape names for the tags (dgmTag.sh). */
const PARTICIPANT_SH: Readonly<Record<Participant["type"], string>> = {
	participant: "rounded",
	boundary: "rounded",
	control: "rounded",
	actor: "ELLIPSE",
	entity: "ELLIPSE",
	database: "cyl",
	queue: "h-cyl",
	collections: "docs",
};

// ---------------------------------------------------------------------------
// Text requests (shared by measure and layout so keys always agree)
// ---------------------------------------------------------------------------

export function participantRequest(p: Participant, style: ResolvedStyle): TextRequest {
	return requestForLabel(p.label, "bold", style.fontSize, textAreaWidth(PARTICIPANT_SHAPES[p.type], style.maxNodeWidth), "shape");
}

export function messageRequest(ev: Extract<SeqEvent, { t: "msg" }>): TextRequest {
	return requestForLabel(numberedLabel(ev), "medium", SEQ.messageFont, SEQ.messageWrap);
}

export function noteRequest(ev: Extract<SeqEvent, { t: "note" }>): TextRequest {
	return requestForLabel(ev.text, "medium", SEQ.noteFont, SEQ.noteWrap, "shape");
}

/** "loop [every 30 s]" with the keyword bold. */
export function blockLabel(ev: Extract<SeqEvent, { t: "block" }>): RichText {
	const text = ev.label ? `${ev.kind} [${ev.label}]` : ev.kind;
	return { text, runs: [{ start: 0, end: ev.kind.length, bold: true }] };
}

export function blockRequest(ev: Extract<SeqEvent, { t: "block" }>): TextRequest {
	return requestForLabel(blockLabel(ev), "medium", SEQ.messageFont, SEQ.blockLabelWrap);
}

export function branchText(ev: Extract<SeqEvent, { t: "branch" }>): string {
	return ev.label ? `[${ev.label}]` : "";
}

export function branchRequest(ev: Extract<SeqEvent, { t: "branch" }>): TextRequest {
	return makeRequest(branchText(ev), "italic", SEQ.messageFont, SEQ.blockLabelWrap);
}

export function boxLabelRequest(label: string): TextRequest {
	return makeRequest(label, "bold", SEQ.boxLabelFont, SEQ.blockLabelWrap);
}

export const CROSS_TEXT = "×";

export function crossRequest(): TextRequest {
	return makeRequest(CROSS_TEXT, "bold", SEQ.crossFont, 0);
}

/** Every distinct text the sequence layout sizes. */
export function sequenceTextRequests(seq: SequenceModel, style: ResolvedStyle): TextRequest[] {
	const seen = new Map<string, TextRequest>();
	const add = (r: TextRequest) => {
		if (r.text && !seen.has(r.key)) seen.set(r.key, r);
	};
	for (const p of seq.participants) add(participantRequest(p, style));
	let cross = false;
	for (const ev of seq.events) {
		if (ev.t === "msg") {
			add(messageRequest(ev));
			if (ev.arrow.end === "cross") cross = true;
		} else if (ev.t === "note") add(noteRequest(ev));
		else if (ev.t === "block" && ev.kind !== "rect") add(blockRequest(ev));
		else if (ev.t === "branch") add(branchRequest(ev));
	}
	for (const b of seq.boxes) if (b.label) add(boxLabelRequest(b.label));
	if (cross || seq.participants.some((p) => p.destroyedAtEvent !== undefined)) add(crossRequest());
	return [...seen.values()];
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

export interface SequenceLayoutOptions {
	/** Repeat the participant boxes at the bottom (default true). */
	mirror?: boolean;
	container?: "section" | "none";
	hasTitle?: boolean;
	warnings?: WarningSink;
}

export interface SequenceLayout extends Drawing {
	kind: "sequence";
	/** Lifeline x of each participant (after the final shift). */
	columns: Map<string, number>;
	/** Arrow y per message index. */
	messageY: number[];
	finalY: number;
}

const CAP_OF: Readonly<Record<"none" | "filled" | "open" | "cross", Cap>> = {
	none: "NONE",
	// ARROW_EQUILATERAL is FigJam's forward filled arrowhead; TRIANGLE_FILLED draws pointing back at the line.
	filled: "ARROW_EQUILATERAL",
	open: "ARROW_LINES",
	cross: "NONE",
};

function runsOf(label: RichText, base: "medium" | "bold" | "italic"): Run[] | undefined {
	const fr = fontRuns(label.runs, base);
	return fr ? fr.map((r) => [r.start, r.end, r.font] as Run) : undefined;
}

interface OpenBlock {
	index: number;
	ev: Extract<SeqEvent, { t: "block" }>;
	startY: number;
	labelSize: Size;
	touched: Set<number>;
	content: Rect[];
	branches: Array<{ y: number; ev: Extract<SeqEvent, { t: "branch" }>; size: Size }>;
	innerLevels: number;
}

export function layoutSequence(seq: SequenceModel, style: ResolvedStyle, sizer: TextSizer, opts: SequenceLayoutOptions = {}): SequenceLayout {
	const mirror = opts.mirror !== false;
	const parts = seq.participants;
	const n = parts.length;
	const idx = new Map<string, number>(parts.map((p, i) => [p.id, i]));
	const size = (r: TextRequest): Size => (r.text ? sizer(r) : { w: 0, h: 0 });

	// ---- participant boxes ----
	const labelSizes = parts.map((p) => size(participantRequest(p, style)));
	const boxSize: Size[] = parts.map((p, i) => {
		const ls = labelSizes[i];
		// FigJam's own text insets per shape decide the size (shape-metrics).
		const o = outerSize(PARTICIPANT_SHAPES[p.type], ls.w, ls.h);
		return { w: Math.ceil(Math.max(SEQ.participantMinW, o.w)), h: Math.ceil(o.h) };
	});

	// ---- columns ----
	const c: number[] = new Array<number>(n).fill(0);
	for (let i = 1; i < n; i++) c[i] = c[i - 1] + Math.max(SEQ.minColumnGap, (boxSize[i - 1].w + boxSize[i].w) / 2 + SEQ.minColumnGap);
	interface Req {
		i: number;
		j: number;
		need: number;
		order: number;
	}
	const reqs: Req[] = [];
	const msgSizes = new Map<number, Size>();
	const noteSizes = new Map<number, Size>();
	seq.events.forEach((ev, k) => {
		if (ev.t === "msg") {
			const s = size(messageRequest(ev));
			msgSizes.set(k, s);
			const a = idx.get(ev.from) as number;
			const b = idx.get(ev.to) as number;
			if (a === b) {
				if (a < n - 1) reqs.push({ i: a, j: a + 1, need: SEQ.selfLoopW + s.w + SEQ.noteGap + SEQ.activationW, order: k });
			} else reqs.push({ i: Math.min(a, b), j: Math.max(a, b), need: s.w + 32, order: k });
		} else if (ev.t === "note") {
			const t = size(noteRequest(ev));
			const o = outerSize("SQUARE", t.w, t.h);
			noteSizes.set(k, o);
			const ids = ev.on.map((id) => idx.get(id) as number);
			const a = Math.min(...ids);
			const b = Math.max(...ids);
			if (ev.placement === "left" && a > 0) reqs.push({ i: a - 1, j: a, need: o.w + SEQ.noteGap, order: k });
			else if (ev.placement === "right" && a < n - 1) reqs.push({ i: a, j: a + 1, need: o.w + SEQ.noteGap, order: k });
			else if (ev.placement === "over" && b > a) reqs.push({ i: a, j: b, need: o.w - 2 * SEQ.noteOverhang, order: k });
		}
	});
	reqs.sort((x, y) => x.j - x.i - (y.j - y.i) || x.order - y.order);
	// One pass in span order, then one verification pass.
	for (let pass = 0; pass < 2; pass++) {
		for (const r of reqs) {
			const deficit = r.need - (c[r.j] - c[r.i]);
			if (deficit <= 0.5) continue;
			// Each gap between i and j grows in proportion to its size; later columns move by the running total.
			const gaps: number[] = [];
			for (let k = r.i; k < r.j; k++) gaps.push(c[k + 1] - c[k]);
			const total = gaps.reduce((sum, g) => sum + g, 0);
			let acc = 0;
			for (let k = r.i; k < r.j; k++) {
				acc += total > 0 ? (deficit * gaps[k - r.i]) / total : deficit / (r.j - r.i);
				c[k + 1] += acc;
			}
			for (let m = r.j + 1; m < n; m++) c[m] += acc;
		}
	}

	// ---- rows ----
	const items: DrawItem[] = [];
	const push = (layer: number, el: PlanElement, rect: Rect) => items.push({ layer, el, rect });
	const hasBoxLabel = seq.boxes.some((b) => !!b.label);
	const boxLabelSizes = seq.boxes.map((b) => (b.label ? size(boxLabelRequest(b.label)) : { w: 0, h: 0 }));
	const band = hasBoxLabel ? Math.max(...boxLabelSizes.map((s) => s.h)) + 16 : 0;
	const topY = band;
	const created = new Set(parts.filter((p) => p.createdAtEvent !== undefined).map((p) => p.id));
	const topBoxes = parts.filter((p) => !created.has(p.id));
	const hMax = topBoxes.length ? Math.max(...topBoxes.map((p) => boxSize[idx.get(p.id) as number].h)) : 0;
	let cursor = topY + hMax + SEQ.topGap;

	const theme = style.theme;
	const mode = style.colorMode;
	const sink = opts.warnings ?? new WarningSink();
	const connectorColor = toHex(themeConnectorColor(theme, mode));
	const participantPaint = themePaint(theme, "participant", mode);
	const activationPaint = themePaint(theme, "activation", mode);
	const notePaint = themePaint(theme, "note", mode);
	const headRect = new Map<string, Rect>();

	const participantShape = (p: Participant, key: string, rect: Rect): ShapeElement => {
		const fill = participantPaint.fill;
		const el: ShapeElement = {
			t: "shape",
			key,
			parent: null,
			x: rect.x,
			y: rect.y,
			w: rect.w,
			h: rect.h,
			shapeType: PARTICIPANT_SHAPES[p.type],
			text: p.label.text,
			font: "bold",
			fontSize: style.fontSize,
			fill: fill ? toHex(fill) : null,
			stroke: participantPaint.stroke ? toHex(participantPaint.stroke) : null,
			textColor: toHex(pickTextColor(fill)),
			sh: PARTICIPANT_SH[p.type],
		};
		const runs = runsOf(p.label, "bold");
		if (runs) el.runs = runs;
		if (p.label.link) el.link = p.label.link;
		return el;
	};
	const boxRect = (i: number, y: number): Rect => ({ x: Math.round(c[i] - boxSize[i].w / 2), y: Math.round(y), w: boxSize[i].w, h: boxSize[i].h });
	for (const p of topBoxes) {
		const i = idx.get(p.id) as number;
		const r = boxRect(i, topY);
		headRect.set(p.id, r);
		push(LAYER.shapes, participantShape(p, nodeKey(p.id), r), r);
	}

	// Activation stacks: start y of each open bar.
	const stacks = new Map<string, number[]>();
	const bars: Array<{ pid: string; depth: number; y0: number; y1: number }> = [];
	const stackOf = (id: string) => stacks.get(id) ?? (stacks.set(id, []).get(id) as number[]);
	const openBar = (id: string, y: number) => stackOf(id).push(y);
	const closeBar = (id: string, y: number) => {
		const s = stackOf(id);
		const y0 = s.pop();
		if (y0 !== undefined) bars.push({ pid: id, depth: s.length, y0, y1: Math.max(y, y0 + 8) });
	};
	/** Where a message meets participant `id`: its lifeline, or the edge of its innermost bar facing the other end. */
	const edgeX = (id: string, towardRight: boolean): number => {
		const i = idx.get(id) as number;
		const d = stackOf(id).length;
		if (d === 0) return c[i];
		const bx = c[i] - SEQ.activationW / 2 + SEQ.activationStep * (d - 1);
		return towardRight ? bx + SEQ.activationW : bx;
	};

	const blocks: OpenBlock[] = [];
	const blockItems: Array<{ ev: OpenBlock; frame: Rect }> = [];
	let blockCount = 0;
	const noteContent = (r: Rect) => {
		for (const b of blocks) b.content.push(r);
	};
	const touch = (ids: string[]) => {
		for (const b of blocks) for (const id of ids) b.touched.add(idx.get(id) as number);
	};
	const destroyY = new Map<string, number>();
	const messageY: number[] = [];
	let lastMsgY: number | null = null;
	let msgIndex = 0;
	let noteIndex = 0;

	const floatEnd = (x: number, y: number): End => ({ x: Math.round(x), y: Math.round(y) });
	const arrow = (key: string, x0: number, y0: number, x1: number, y1: number, startCap: Cap, endCap: Cap, dotted: boolean): ConnectorElement => {
		const el: ConnectorElement = {
			t: "connector",
			key,
			parent: null,
			from: floatEnd(x0, y0),
			to: floatEnd(x1, y1),
			lineType: "STRAIGHT",
			startCap,
			endCap,
			stroke: connectorColor,
		};
		if (dotted) el.dash = [...DOTTED_DASH];
		return el;
	};
	const segRect = (x0: number, y0: number, x1: number, y1: number): Rect => ({ x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) });
	const textEl = (key: string, label: RichText, base: "medium" | "bold" | "italic", fontSize: number, x: number, y: number, s: Size, align?: "LEFT" | "CENTER"): TextElement => {
		const el: TextElement = { t: "text", key, parent: null, x: Math.round(x), y: Math.round(y), w: Math.max(1, Math.ceil(s.w)), text: label.text, fontSize, font: base, color: "#1E1E1E" };
		const runs = runsOf(label, base);
		if (runs) el.runs = runs;
		if (align) el.align = align;
		if (label.link) el.link = label.link;
		return el;
	};

	seq.events.forEach((ev, k) => {
		switch (ev.t) {
			case "msg": {
				const m = msgIndex++;
				const s = msgSizes.get(k) as Size;
				const label = numberedLabel(ev);
				const self = ev.from === ev.to;
				const dotted = ev.arrow.line === "dotted";
				const startCap: Cap = ev.centralFrom ? "CIRCLE_FILLED" : CAP_OF[ev.arrow.start];
				const endCap = CAP_OF[ev.arrow.end];
				touch(self ? [ev.from] : [ev.from, ev.to]);
				if (self) {
					const x0 = edgeX(ev.from, true);
					const loopTop = cursor + SEQ.labelGap;
					const loopH = Math.max(SEQ.selfLoopMinH, s.h);
					if (ev.activate === "+") openBar(ev.to, loopTop + loopH);
					const xEnd = edgeX(ev.to, true);
					if (ev.activate === "-") closeBar(ev.from, loopTop + loopH);
					const xr = x0 + SEQ.selfLoopW;
					const y1 = loopTop + loopH;
					const a = arrow(extraKey("selfa", m), x0, loopTop, xr, loopTop, startCap, "NONE", dotted);
					const b = arrow(extraKey("selfb", m), xr, loopTop, xr, y1, "NONE", "NONE", dotted);
					const e = arrow(edgeKey(m), xr, y1, xEnd, y1, "NONE", endCap, dotted);
					push(LAYER.connectors, a, segRect(x0, loopTop, xr, loopTop));
					push(LAYER.connectors, b, segRect(xr, loopTop, xr, y1));
					push(LAYER.connectors, e, segRect(xr, y1, xEnd, y1));
					const loopRect = segRect(x0, loopTop, xr, y1);
					noteContent(loopRect);
					push(LAYER.groups, { t: "group", key: extraKey("selfgroup", m), parent: null, name: `self: ${ev.from}`, children: [a.key, b.key, e.key] } as GroupElement, loopRect);
					if (s.w > 0) {
						const lx = xr + SEQ.selfLabelGap;
						const t = textEl(extraKey("msglabel", m), label, "medium", SEQ.messageFont, lx, cursor, s, "LEFT");
						if (ev.number !== undefined) t.label = ev.label.text;
						const lr = { x: lx, y: cursor, w: s.w, h: s.h };
						push(LAYER.texts, t, lr);
						noteContent(lr);
					}
					if (ev.arrow.end === "cross") pushCross(m, xEnd, y1);
					messageY.push(y1);
					lastMsgY = y1;
					cursor = cursor + loopH + SEQ.arrowClearance;
				} else {
					const fi = idx.get(ev.from) as number;
					const ti = idx.get(ev.to) as number;
					const right = ti > fi;
					const arrowY = cursor + Math.max(s.h + SEQ.labelGap, SEQ.minRow - SEQ.arrowClearance);
					if (ev.activate === "+") openBar(ev.to, arrowY);
					const xFrom = edgeX(ev.from, right);
					const xTo = edgeX(ev.to, !right);
					if (ev.activate === "-") closeBar(ev.from, arrowY);
					const e = arrow(edgeKey(m), xFrom, arrowY, xTo, arrowY, startCap, endCap, dotted);
					e.edgeMeta = { from: ev.from, to: ev.to, line: dotted ? "dotted" : "solid", minLength: 1 };
					push(LAYER.connectors, e, segRect(xFrom, arrowY, xTo, arrowY));
					if (s.w > 0) {
						const mid = (xFrom + xTo) / 2;
						const t = textEl(extraKey("msglabel", m), label, "medium", SEQ.messageFont, mid - s.w / 2, cursor, s, "CENTER");
						if (ev.number !== undefined) t.label = ev.label.text;
						const lr = { x: Math.round(mid - s.w / 2), y: cursor, w: s.w, h: s.h };
						push(LAYER.texts, t, lr);
						noteContent(lr);
					}
					noteContent(segRect(xFrom, arrowY, xTo, arrowY));
					if (ev.arrow.end === "cross") pushCross(m, xTo, arrowY);
					messageY.push(arrowY);
					lastMsgY = arrowY;
					cursor = arrowY + SEQ.arrowClearance;
				}
				for (const p of parts) if (p.destroyedAtEvent === k) destroyY.set(p.id, messageY[messageY.length - 1]);
				break;
			}
			case "note": {
				const s = noteSizes.get(k) as Size;
				const ids = ev.on.map((id) => idx.get(id) as number);
				const a = Math.min(...ids);
				const b = Math.max(...ids);
				let x: number;
				let w = s.w;
				if (ev.placement === "left") x = c[a] - SEQ.noteInset - w;
				else if (ev.placement === "right") x = c[a] + SEQ.noteInset;
				else if (b > a) {
					const left = c[a] - SEQ.noteOverhang;
					const rightX = c[b] + SEQ.noteOverhang;
					w = Math.max(w, rightX - left);
					x = (c[a] + c[b]) / 2 - w / 2;
				} else x = c[a] - w / 2;
				const r: Rect = { x: Math.round(x), y: Math.round(cursor), w: Math.round(w), h: Math.round(s.h) };
				const el: ShapeElement = {
					t: "shape",
					key: extraKey("note", noteIndex++),
					parent: null,
					x: r.x,
					y: r.y,
					w: r.w,
					h: r.h,
					shapeType: "SQUARE",
					text: ev.text.text,
					font: "medium",
					fontSize: SEQ.noteFont,
					fill: notePaint.fill ? toHex(notePaint.fill) : null,
					stroke: notePaint.stroke ? toHex(notePaint.stroke) : null,
					textColor: toHex(pickTextColor(notePaint.fill)),
					sh: "note",
				};
				const runs = runsOf(ev.text, "medium");
				if (runs) el.runs = runs;
				push(LAYER.shapes, el, r);
				touch(ev.on);
				noteContent(r);
				cursor += s.h + SEQ.noteGap;
				break;
			}
			case "activate":
				openBar(ev.who, lastMsgY ?? cursor);
				break;
			case "deactivate":
				closeBar(ev.who, lastMsgY ?? cursor);
				break;
			case "block": {
				const labelSize = ev.kind === "rect" ? { w: 0, h: 0 } : size(blockRequest(ev));
				blocks.push({ index: blockCount++, ev, startY: cursor, labelSize, touched: new Set(), content: [], branches: [], innerLevels: 0 });
				cursor += ev.kind === "rect" ? SEQ.blockPad : labelSize.h + SEQ.headerPad;
				break;
			}
			case "branch": {
				const b = blocks[blocks.length - 1];
				if (!b) break;
				const s = branchText(ev) ? size(branchRequest(ev)) : { w: 0, h: 0 };
				b.branches.push({ y: cursor, ev, size: s });
				cursor += s.h + SEQ.blockPad;
				break;
			}
			case "end": {
				const b = blocks.pop();
				if (!b) break;
				cursor += SEQ.blockPad;
				const pad = SEQ.blockSidePad + SEQ.blockLevelPad * b.innerLevels;
				const touched = b.touched.size ? [...b.touched] : [0];
				let x0 = Math.min(...touched.map((i) => c[i])) - pad;
				let x1 = Math.max(...touched.map((i) => c[i])) + pad;
				const content = unionOf(b.content);
				if (content) {
					x0 = Math.min(x0, content.x - SEQ.blockPad);
					x1 = Math.max(x1, content.x + content.w + SEQ.blockPad);
				}
				if (b.ev.kind !== "rect") x1 = Math.max(x1, x0 + b.labelSize.w + 2 * SEQ.noteInset);
				const frame: Rect = { x: Math.round(x0), y: Math.round(b.startY), w: Math.round(x1 - x0), h: Math.round(cursor - b.startY) };
				blockItems.push({ ev: b, frame });
				cursor += SEQ.blockGap;
				const parent = blocks[blocks.length - 1];
				if (parent) {
					parent.innerLevels = Math.max(parent.innerLevels, b.innerLevels + 1);
					parent.content.push(frame);
					for (const t of b.touched) parent.touched.add(t);
				}
				break;
			}
			case "create": {
				const i = idx.get(ev.who) as number;
				const p = parts[i];
				const r = boxRect(i, cursor);
				headRect.set(p.id, r);
				push(LAYER.shapes, participantShape(p, nodeKey(p.id), r), r);
				noteContent(r);
				cursor += r.h + SEQ.noteGap;
				break;
			}
			case "destroy":
				break;
		}
	});

	function pushCross(m: number, x: number, y: number): void {
		const s = size(crossRequest());
		const r = { x: Math.round(x - s.w / 2), y: Math.round(y - s.h / 2), w: Math.ceil(s.w), h: Math.ceil(s.h) };
		push(LAYER.texts, textEl(extraKey("cross", m), { text: CROSS_TEXT }, "bold", SEQ.crossFont, r.x, r.y, s), r);
	}

	const finalY = cursor;
	for (const [id, s] of stacks) while (s.length) closeBar(id, finalY);

	// Activation bars (rects in the shapes layer).
	bars.sort((a, b) => a.y0 - b.y0 || a.depth - b.depth);
	bars.forEach((bar, k) => {
		const i = idx.get(bar.pid) as number;
		const r: Rect = { x: Math.round(c[i] - SEQ.activationW / 2 + SEQ.activationStep * bar.depth), y: Math.round(bar.y0), w: SEQ.activationW, h: Math.round(bar.y1 - bar.y0) };
		const el: RectElement = { t: "rect", key: extraKey("act", k), parent: null, x: r.x, y: r.y, w: r.w, h: r.h, name: `activation: ${bar.pid}` };
		if (activationPaint.fill) el.fill = toHex(activationPaint.fill);
		if (activationPaint.stroke) el.stroke = toHex(activationPaint.stroke);
		push(LAYER.shapes, el, r);
	});

	// Block frames, labels and branch separators.
	blockItems.sort((a, b) => a.ev.index - b.ev.index);
	for (const { ev: b, frame } of blockItems) {
		if (b.ev.kind === "rect") {
			const el: RectElement = { t: "rect", key: extraKey("rectbg", b.index), parent: null, x: frame.x, y: frame.y, w: frame.w, h: frame.h, name: "rect" };
			const col = b.ev.color ? finalizeColor(b.ev.color, "section", mode, sink, "rect") : null;
			if (col) {
				el.fill = col.hex;
				if (col.opacity !== undefined) el.fillOpacity = col.opacity;
			}
			push(LAYER.background + 0.1, el, frame);
			continue;
		}
		const frameEl: RectElement = { t: "rect", key: extraKey("block", b.index), parent: null, x: frame.x, y: frame.y, w: frame.w, h: frame.h, stroke: FRAME_COLOR, name: `${b.ev.kind} frame` };
		push(LAYER.background + 0.2, frameEl, frame);
		const children: string[] = [frameEl.key];
		const label = blockLabel(b.ev);
		const lr = { x: frame.x + SEQ.noteInset, y: frame.y + SEQ.noteInset, w: b.labelSize.w, h: b.labelSize.h };
		const lt = textEl(extraKey("blocklabel", b.index), label, "medium", SEQ.messageFont, lr.x, lr.y, b.labelSize, "LEFT");
		push(LAYER.texts, lt, lr);
		children.push(lt.key);
		b.branches.forEach((br, j) => {
			const line: LineElement = { t: "line", key: extraKey("branch", `${b.index}-${j}`), parent: null, x: frame.x, y: Math.round(br.y), length: frame.w, stroke: FRAME_COLOR, dash: [...DOTTED_DASH] };
			push(LAYER.grid, line, { x: frame.x, y: Math.round(br.y), w: frame.w, h: 0 });
			children.push(line.key);
			if (br.size.w > 0) {
				const r = { x: frame.x + SEQ.noteInset, y: Math.round(br.y + SEQ.labelGap), w: br.size.w, h: br.size.h };
				const t = textEl(extraKey("branchlabel", `${b.index}-${j}`), { text: branchText(br.ev) }, "italic", SEQ.messageFont, r.x, r.y, br.size, "LEFT");
				push(LAYER.texts, t, r);
				children.push(t.key);
			}
		});
		push(LAYER.groups, { t: "group", key: extraKey("blockgroup", b.index), parent: null, name: `${b.ev.kind}: ${b.ev.label}`.slice(0, 200), children } as GroupElement, frame);
	}

	// Bottom boxes and lifelines.
	const bottomTop = finalY + SEQ.mirrorGap;
	let bottomMax = 0;
	for (const p of parts) {
		const i = idx.get(p.id) as number;
		const head = headRect.get(p.id) as Rect;
		const lifeKey = extraKey("lifeline", p.id);
		const from: End = { key: nodeKey(p.id), magnet: "BOTTOM", at: [Math.round(c[i]), head.y + head.h] };
		let to: End;
		let endY: number;
		const dy = destroyY.get(p.id);
		if (dy !== undefined) {
			to = floatEnd(c[i], dy);
			endY = dy;
			pushCrossAt(p.id, c[i], dy);
		} else if (mirror) {
			const r = boxRect(i, bottomTop);
			bottomMax = Math.max(bottomMax, r.h);
			push(LAYER.shapes, participantShape(p, extraKey("pbottom", p.id), r), r);
			to = { key: extraKey("pbottom", p.id), magnet: "TOP", at: [Math.round(c[i]), r.y] };
			endY = r.y;
		} else {
			to = floatEnd(c[i], finalY);
			endY = finalY;
		}
		const el: ConnectorElement = { t: "connector", key: lifeKey, parent: null, from, to, lineType: "ELBOWED", startCap: "NONE", endCap: "NONE", stroke: LIFELINE_COLOR, dash: [...DOTTED_DASH] };
		push(LAYER.underlay, el, { x: Math.round(c[i]), y: head.y + head.h, w: 0, h: Math.max(0, Math.round(endY - head.y - head.h)) });
	}
	function pushCrossAt(pid: string, x: number, y: number): void {
		const s = size(crossRequest());
		const r = { x: Math.round(x - s.w / 2), y: Math.round(y - s.h / 2), w: Math.ceil(s.w), h: Math.ceil(s.h) };
		push(LAYER.texts, textEl(extraKey("destroy", pid), { text: CROSS_TEXT }, "bold", SEQ.crossFont, r.x, r.y, s), r);
	}

	// Boxes: behind blocks, spanning their columns from the top band to the bottom row.
	const yBottom = mirror ? bottomTop + bottomMax + SEQ.blockPad : finalY + SEQ.blockPad;
	seq.boxes.forEach((b, k) => {
		const members = b.participants.map((id) => idx.get(id)).filter((i): i is number => i !== undefined);
		if (!members.length) return;
		const x0 = Math.min(...members.map((i) => c[i] - boxSize[i].w / 2)) - SEQ.boxPad;
		const x1 = Math.max(...members.map((i) => c[i] + boxSize[i].w / 2)) + SEQ.boxPad;
		const r: Rect = { x: Math.round(x0), y: 0, w: Math.round(x1 - x0), h: Math.round(yBottom) };
		const el: RectElement = { t: "rect", key: extraKey("box", k), parent: null, x: r.x, y: r.y, w: r.w, h: r.h, name: b.label ? `box: ${b.label}`.slice(0, 200) : "box" };
		const col = b.color && b.color.a > 0 ? finalizeColor(b.color, "section", mode, sink, "box") : null;
		if (col) {
			el.fill = col.hex;
			if (col.opacity !== undefined) el.fillOpacity = col.opacity;
		} else el.stroke = LIFELINE_COLOR;
		push(LAYER.background, el, r);
		if (b.label) {
			const s = boxLabelSizes[k];
			const lr = { x: r.x + SEQ.noteInset, y: r.y + SEQ.noteInset, w: s.w, h: s.h };
			push(LAYER.texts, textEl(extraKey("boxlabel", k), { text: b.label }, "bold", SEQ.boxLabelFont, lr.x, lr.y, s, "LEFT"), lr);
		}
	});

	// Shift so the content starts at the root padding.
	const top = opts.container === "none" && opts.hasTitle ? ROOT_PADDING.titledTop : ROOT_PADDING.top;
	const side = ROOT_PADDING.side;
	const content = unionOf(items.map((it) => it.rect)) ?? { x: 0, y: 0, w: 0, h: 0 };
	const dx = side - content.x;
	const dy = top - content.y;
	translateItems(items, dx, dy);
	const columns = new Map<string, number>(parts.map((p, i) => [p.id, Math.round(c[i] + dx)]));
	return {
		kind: "sequence",
		size: { w: Math.round(content.w + 2 * side), h: Math.round(content.h + top + ROOT_PADDING.top) },
		padding: { side, top },
		items: items.map((it, i) => ({ it, i })).sort((a, b) => a.it.layer - b.it.layer || a.i - b.i).map((x) => x.it),
		columns,
		messageY: messageY.map((y) => Math.round(y + dy)),
		finalY: Math.round(finalY + dy),
	};
}
