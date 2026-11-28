/**
 * Layout inference and verification (spec §7). Pure.
 *
 * Geometry is the arbiter: CSS proposes candidates (flex direction, justify/align, grid tracks,
 * block stacking), and a candidate is kept only if simulating Figma's auto layout reproduces every
 * in-flow child's measured box within the tolerance (exact 1 px, relaxed 4 px). Text heights are
 * not compared (font metrics differ between the browser and Figma); text x, y and width are.
 * Containers that fail stay absolute and record a reason code (§7.7).
 *
 * Runs per container, children first (frame-spec.ts drives the post-order walk so simplify can
 * collapse wrappers before their parent is verified). States Figma rejects (HUG with FLEX grid
 * tracks, HUG with a FILL child) are never produced; enforceHugLegality() re-checks a finished
 * tree for the planner.
 */

import { parseGridTrackList, parseLength } from "./css-values.js";
import { isBlockDisplay, overlaps, postOrderFrames, sv } from "./spec-util.js";
import { median } from "./text.js";
import type {
	AutoLayoutSpec,
	Box,
	ChildSizing,
	ConstraintKind,
	CounterAlign,
	FrameSpec,
	GridChildAlign,
	GridLayoutSpec,
	GridTrackSpec,
	LayoutChildSpec,
	LayoutFallbackCode,
	PrimaryAlign,
	Sides,
	SpecNode,
	SpecNodeMeta,
} from "./types.js";

export type AutoLayoutMode = "exact" | "relaxed" | "off";

/** Spec §2.3: exact = within 1 px, relaxed = within 4 px. */
export function toleranceFor(mode: AutoLayoutMode): number {
	return mode === "relaxed" ? 4 : 1;
}

export interface InferOptions {
	autoLayout: AutoLayoutMode;
	/** Children to leave out of the in-flow set (the spacer retry in frame-spec.ts). */
	exclude?: ReadonlySet<string>;
	/** Reason-code counter (FrameSpecRoot.layoutFallbacks). */
	fallbacks?: Record<string, number>;
	/** The page/selector root: FIXED on both axes (spec §7.4). */
	isRoot?: boolean;
}

export type InferOutcome =
	| { ok: true; kind: "stack" | "grid" }
	| { ok: true; kind: "absolute" }
	| { ok: false; reason: LayoutFallbackCode };

type Meta = ReadonlyMap<string, SpecNodeMeta> & Map<string, SpecNodeMeta>;

const ZERO: Sides = { top: 0, right: 0, bottom: 0, left: 0 };
const EPS = 0.5;

// ---------------------------------------------------------------------------------------------
// Simulation (spec §7.6)
// ---------------------------------------------------------------------------------------------

export interface StackSimChild {
	w: number;
	h: number;
	fillMain?: boolean;
	fillCounter?: boolean;
}

export interface StackSimInput {
	mode: "HORIZONTAL" | "VERTICAL";
	/** Container border box. */
	box: Box;
	/** Padding plus strokes included in layout. */
	inset: Sides;
	gap: number;
	counterGap?: number;
	primary: PrimaryAlign;
	counter: CounterAlign;
	wrap?: boolean;
	alignContent?: "AUTO" | "SPACE_BETWEEN";
	/** The container hugs its main / counter axis (sizes come from the children). */
	hugMain?: boolean;
	hugCounter?: boolean;
	children: StackSimChild[];
}

function axisSides(mode: "HORIZONTAL" | "VERTICAL") {
	return mode === "HORIZONTAL"
		? ({ ms: "left", me: "right", cs: "top", ce: "bottom" } as const)
		: ({ ms: "top", me: "bottom", cs: "left", ce: "right" } as const);
}

/** Predicted child boxes for a stack (Figma's algorithm as §7.6 states it). */
export function simulateStack(input: StackSimInput): Box[] {
	const H = input.mode === "HORIZONTAL";
	const s = axisSides(input.mode);
	const n = input.children.length;
	if (!n) return [];
	const mainOf = (c: StackSimChild) => (H ? c.w : c.h);
	const counterOf = (c: StackSimChild) => (H ? c.h : c.w);
	const mainStart = (H ? input.box.x : input.box.y) + input.inset[s.ms];
	const counterStart = (H ? input.box.y : input.box.x) + input.inset[s.cs];
	const gap = input.gap;
	const lines: number[][] = [];
	let availMain: number;
	if (input.hugMain) {
		availMain =
			input.children.reduce((a, c) => a + mainOf(c), 0) +
			gap * Math.max(0, n - 1);
	} else {
		availMain =
			(H ? input.box.w : input.box.h) - input.inset[s.ms] - input.inset[s.me];
	}
	if (input.wrap) {
		let cur: number[] = [];
		let used = 0;
		input.children.forEach((c, i) => {
			const size = mainOf(c);
			if (cur.length && used + gap + size > availMain + EPS) {
				lines.push(cur);
				cur = [];
				used = 0;
			}
			used += (cur.length ? gap : 0) + size;
			cur.push(i);
		});
		if (cur.length) lines.push(cur);
	} else lines.push(input.children.map((_, i) => i));
	const lineCounter = lines.map((l) =>
		Math.max(0, ...l.map((i) => counterOf(input.children[i] as StackSimChild))),
	);
	let availCounter: number;
	if (input.hugCounter) {
		availCounter =
			lineCounter.reduce((a, b) => a + b, 0) +
			(input.counterGap ?? 0) * Math.max(0, lines.length - 1);
	} else {
		availCounter =
			(H ? input.box.h : input.box.w) - input.inset[s.cs] - input.inset[s.ce];
	}
	const out: Box[] = new Array(n);
	let lineOffset = 0;
	let lineGap = input.counterGap ?? 0;
	if (
		input.wrap &&
		input.alignContent === "SPACE_BETWEEN" &&
		lines.length > 1
	) {
		const used = lineCounter.reduce((a, b) => a + b, 0);
		lineGap = (availCounter - used) / (lines.length - 1);
	}
	lines.forEach((line, li) => {
		const kids = line.map((i) => input.children[i] as StackSimChild);
		const nFill = kids.filter((c) => c.fillMain).length;
		const fixedSum = kids
			.filter((c) => !c.fillMain)
			.reduce((a, c) => a + mainOf(c), 0);
		const fillSize =
			nFill > 0
				? Math.max(0, (availMain - fixedSum - gap * (kids.length - 1)) / nFill)
				: 0;
		const sizes = kids.map((c) => (c.fillMain ? fillSize : mainOf(c)));
		const total = sizes.reduce((a, b) => a + b, 0);
		let offset = 0;
		let spacing = gap;
		const free = availMain - total - gap * (kids.length - 1);
		switch (input.primary) {
			case "CENTER":
				offset = free / 2;
				break;
			case "MAX":
				offset = free;
				break;
			case "SPACE_BETWEEN":
				spacing = kids.length > 1 ? (availMain - total) / (kids.length - 1) : 0;
				break;
			case "SPACE_AROUND":
				spacing = (availMain - total) / kids.length;
				offset = spacing / 2;
				break;
			case "SPACE_EVENLY":
				spacing = (availMain - total) / (kids.length + 1);
				offset = spacing;
				break;
			default:
				break;
		}
		const lineSize = input.wrap ? (lineCounter[li] as number) : availCounter;
		let pos = mainStart + offset;
		kids.forEach((c, k) => {
			const size = sizes[k] as number;
			const csz = c.fillCounter ? lineSize : counterOf(c);
			let cpos = counterStart + lineOffset;
			if (!c.fillCounter) {
				if (input.counter === "CENTER") cpos += (lineSize - csz) / 2;
				else if (input.counter === "MAX") cpos += lineSize - csz;
			}
			out[line[k] as number] = H
				? { x: pos, y: cpos, w: size, h: csz }
				: { x: cpos, y: pos, w: csz, h: size };
			pos += size + spacing;
		});
		lineOffset += (lineCounter[li] as number) + lineGap;
	});
	return out;
}

export interface GridSimInput {
	box: Box;
	inset: Sides;
	columns: number[];
	rows: number[];
	columnGap: number;
	rowGap: number;
	children: Array<{
		row: number;
		column: number;
		rowSpan: number;
		columnSpan: number;
		w: number;
		h: number;
		fillH?: boolean;
		fillV?: boolean;
		horizontalAlign: GridChildAlign;
		verticalAlign: GridChildAlign;
	}>;
}

/** Track start positions (absolute), given sizes and a gap. */
function trackStarts(origin: number, sizes: number[], gap: number): number[] {
	const out: number[] = [];
	let p = origin;
	for (const s of sizes) {
		out.push(p);
		p += s + gap;
	}
	return out;
}

/** Predicted child boxes for a grid (spec §7.5): tracks from padding + sizes + gaps, then align. */
export function simulateGrid(input: GridSimInput): Box[] {
	const cx = trackStarts(
		input.box.x + input.inset.left,
		input.columns,
		input.columnGap,
	);
	const ry = trackStarts(
		input.box.y + input.inset.top,
		input.rows,
		input.rowGap,
	);
	const spanSize = (sizes: number[], gap: number, i: number, span: number) => {
		let s = 0;
		for (let k = i; k < Math.min(sizes.length, i + span); k++)
			s += sizes[k] as number;
		return s + gap * Math.max(0, span - 1);
	};
	return input.children.map((c) => {
		const cellX = cx[c.column] ?? cx[cx.length - 1] ?? 0;
		const cellY = ry[c.row] ?? ry[ry.length - 1] ?? 0;
		const cellW = spanSize(
			input.columns,
			input.columnGap,
			c.column,
			c.columnSpan,
		);
		const cellH = spanSize(input.rows, input.rowGap, c.row, c.rowSpan);
		const w = c.fillH ? cellW : c.w;
		const h = c.fillV ? cellH : c.h;
		const place = (
			start: number,
			cell: number,
			size: number,
			a: GridChildAlign,
		) =>
			a === "CENTER"
				? start + (cell - size) / 2
				: a === "MAX"
					? start + cell - size
					: start;
		return {
			x: c.fillH ? cellX : place(cellX, cellW, w, c.horizontalAlign),
			y: c.fillV ? cellY : place(cellY, cellH, h, c.verticalAlign),
			w,
			h,
		};
	});
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

interface Kid {
	node: SpecNode;
	box: Box;
	meta: SpecNodeMeta | undefined;
	isText: boolean;
	/** Can hug its own content on that axis. */
	hugH: boolean;
	hugV: boolean;
}

function kidOf(node: SpecNode, meta: Meta): Kid {
	const m = meta.get(node.id);
	const isText = node.type === "TEXT";
	let hugH = false;
	let hugV = false;
	if (node.type === "TEXT") {
		hugH = node.autoResize === "WIDTH_AND_HEIGHT";
		hugV = node.autoResize !== "NONE";
	} else if (node.type === "FRAME" && node.layout) {
		hugH = node.layout.sizingH === "HUG";
		hugV = node.layout.sizingV === "HUG";
	}
	return { node, box: node.box, meta: m, isText, hugH, hugV };
}

function strokeInset(f: FrameSpec): Sides {
	if (!f.strokes || f.strokes.align !== "INSIDE") return { ...ZERO };
	return { ...f.strokes.weights };
}

function overlayInset(f: FrameSpec): Sides {
	const out: Sides = { ...ZERO };
	for (const o of f.sideOverlays ?? [])
		out[o.side] = Math.max(out[o.side], o.width);
	return out;
}

function addSides(a: Sides, b: Sides): Sides {
	return {
		top: a.top + b.top,
		right: a.right + b.right,
		bottom: a.bottom + b.bottom,
		left: a.left + b.left,
	};
}

function r2(v: number): number {
	const x = Math.round(v * 100) / 100;
	return Object.is(x, -0) ? 0 : x;
}

function roundSides(s: Sides): Sides {
	return {
		top: r2(s.top),
		right: r2(s.right),
		bottom: r2(s.bottom),
		left: r2(s.left),
	};
}

function styleOf(
	m: SpecNodeMeta | undefined,
): Readonly<Record<string, string>> {
	return m?.style ?? {};
}

function childStyleOf(
	m: SpecNodeMeta | undefined,
): Readonly<Record<string, string>> {
	return m?.childStyle ?? {};
}

/** Constraints from CSS insets (spec §7.3): left only MIN, right only MAX, both STRETCH, translate(−50%) CENTER. */
export function constraintsFor(
	node: SpecNode,
	meta: SpecNodeMeta | undefined,
): { horizontal: ConstraintKind; vertical: ConstraintKind } {
	const inset = node.inset ?? {};
	const t = meta?.translate ?? [0, 0];
	// Chrome resolves every inset of a positioned element to px, even the `auto` ones, so "both
	// set" can't mean "both authored": an element anchored to both edges has both near zero,
	// otherwise it follows the nearer edge.
	const axis = (
		start: number | undefined,
		end: number | undefined,
		tr: number,
		size: number,
	): ConstraintKind => {
		if (start !== undefined && end !== undefined) {
			if (Math.abs(start) <= EPS && Math.abs(end) <= EPS) return "STRETCH";
			if (Math.abs(end) < Math.abs(start)) return "MAX";
			if (tr !== 0 && Math.abs(tr + size / 2) <= 1) return "CENTER";
			return "MIN";
		}
		if (end !== undefined) return "MAX";
		if (start !== undefined && tr !== 0 && Math.abs(tr + size / 2) <= 1)
			return "CENTER";
		return "MIN";
	};
	return {
		horizontal: axis(inset.left, inset.right, t[0], node.box.w),
		vertical: axis(inset.top, inset.bottom, t[1], node.box.h),
	};
}

function absoluteChild(
	node: SpecNode,
	meta: Meta,
	parentHasLayout: boolean,
): void {
	const child: LayoutChildSpec = {
		positioning: parentHasLayout ? "ABSOLUTE" : "AUTO",
		sizingH: "FIXED",
		sizingV: "FIXED",
		constraints: constraintsFor(node, meta.get(node.id)),
	};
	node.child = child;
	if (node.type === "FRAME" && node.layout) {
		// An absolute frame can still hug its own content.
		if (node.layout.sizingH === "HUG") child.sizingH = "HUG";
		if (node.layout.sizingV === "HUG") child.sizingV = "HUG";
	}
	if (node.type === "TEXT") {
		if (node.autoResize === "WIDTH_AND_HEIGHT") {
			child.sizingH = "HUG";
			child.sizingV = "HUG";
		} else if (node.autoResize === "HEIGHT") child.sizingV = "HUG";
	}
}

/** Paint-order agreement of overlapping in-flow children with the layout order (spec §8.3 step 2). */
export function paintOrderAgreement(
	order: readonly SpecNode[],
	meta: ReadonlyMap<string, SpecNodeMeta>,
): "normal" | "reverse" | "conflict" {
	const ranked = order
		.map((n, i) => ({
			n,
			i,
			po: meta.get(n.id)?.po ?? 0,
			dom: meta.get(n.id)?.dom ?? i,
		}))
		.sort((a, b) => a.po - b.po || a.dom - b.dom);
	const rank = new Map<string, number>();
	ranked.forEach((r, k) => {
		rank.set(r.n.id, k);
	});
	let forward = 0;
	let backward = 0;
	for (let i = 0; i < order.length; i++) {
		for (let j = i + 1; j < order.length; j++) {
			const a = order[i] as SpecNode;
			const b = order[j] as SpecNode;
			if (!overlaps(a.box, b.box)) continue;
			if ((rank.get(a.id) as number) < (rank.get(b.id) as number)) forward++;
			else backward++;
			if (forward && backward) return "conflict";
		}
	}
	return backward ? "reverse" : "normal";
}

// ---------------------------------------------------------------------------------------------
// Stack verification (spec §7.2–7.4)
// ---------------------------------------------------------------------------------------------

interface StackPlan {
	mode: "HORIZONTAL" | "VERTICAL";
	wrap: boolean;
	source: AutoLayoutSpec["source"];
	primaryCss: PrimaryAlign | null;
	counterCss: CounterAlign | null;
	/** CSS stretch on the counter axis (flex align-items stretch/normal, block auto widths, table cells). */
	stretch: "flex" | "block" | "cells" | "none";
	declaredGap: number | null;
	declaredCounterGap: number | null;
	alignContent: "AUTO" | "SPACE_BETWEEN";
	growFill: boolean;
	/** table-row: cells keep FIXED widths. */
	fixedMain: boolean;
	mixedAlign: boolean;
}

interface StackAccepted {
	layout: AutoLayoutSpec;
	order: Kid[];
	fillMain: boolean[];
	fillCounter: boolean[];
}

function normAlign(v: string): string {
	switch (v) {
		case "stretch":
		case "normal":
			return "stretch";
		case "flex-start":
		case "start":
		case "self-start":
			return "start";
		case "flex-end":
		case "end":
		case "self-end":
			return "end";
		case "center":
			return "center";
		default:
			return /baseline/.test(v) ? "baseline" : v;
	}
}

function flexPrimary(
	jc: string,
	reverse: boolean,
	rtlRow: boolean,
): PrimaryAlign | null {
	const flip = rtlRow !== reverse;
	switch (jc) {
		case "normal":
		case "flex-start":
		case "stretch":
			return flip ? "MAX" : "MIN";
		case "start":
			return rtlRow ? "MAX" : "MIN";
		case "left":
			return "MIN";
		case "right":
			return "MAX";
		case "flex-end":
			return flip ? "MIN" : "MAX";
		case "end":
			return rtlRow ? "MIN" : "MAX";
		case "center":
			return "CENTER";
		case "space-between":
			return "SPACE_BETWEEN";
		case "space-around":
			return "SPACE_AROUND";
		case "space-evenly":
			return "SPACE_EVENLY";
		default:
			return null;
	}
}

function flexCounter(
	ai: string,
	horizontal: boolean,
	rtlColumn: boolean,
): CounterAlign | null {
	switch (normAlign(ai)) {
		case "stretch":
		case "start":
			return rtlColumn ? "MAX" : "MIN";
		case "end":
			return rtlColumn ? "MIN" : "MAX";
		case "center":
			return "CENTER";
		case "baseline":
			return horizontal ? "BASELINE" : "MIN";
		default:
			return null;
	}
}

function gapLength(v: string | undefined): number | null {
	if (!v || v === "normal") return 0;
	return parseLength(v);
}

function verifyStack(
	f: FrameSpec,
	kids: Kid[],
	plan: StackPlan,
	tol: number,
): StackAccepted | { reason: LayoutFallbackCode } {
	const H = plan.mode === "HORIZONTAL";
	const s = axisSides(plan.mode);
	const ms = (b: Box) => (H ? b.x : b.y);
	const mz = (b: Box) => (H ? b.w : b.h);
	const cs = (b: Box) => (H ? b.y : b.x);
	const cz = (b: Box) => (H ? b.h : b.w);
	const B = f.box;
	const strokes = strokeInset(f);
	const basePad = addSides(f.padding, overlayInset(f));

	// Order: by measured main start (absorbs *-reverse, `order`, RTL); wrap: by line, then start.
	let order: Kid[];
	let lines: Kid[][] = [];
	if (plan.wrap) {
		const sorted = [...kids].sort(
			(a, b) => cs(a.box) - cs(b.box) || ms(a.box) - ms(b.box),
		);
		let lineEnd = Number.NEGATIVE_INFINITY;
		for (const k of sorted) {
			const cur = lines[lines.length - 1];
			if (cur && cs(k.box) < lineEnd - EPS) {
				cur.push(k);
				lineEnd = Math.max(lineEnd, cs(k.box) + cz(k.box));
			} else {
				lines.push([k]);
				lineEnd = cs(k.box) + cz(k.box);
			}
		}
		lines = lines.map((l) => [...l].sort((a, b) => ms(a.box) - ms(b.box)));
		order = lines.flat();
	} else {
		order = kids
			.map((k, i) => ({ k, i }))
			.sort((a, b) => ms(a.k.box) - ms(b.k.box) || a.i - b.i)
			.map((x) => x.k);
		lines = [order];
	}
	const n = order.length;
	const spacings: number[] = [];
	for (const line of lines)
		for (let i = 1; i < line.length; i++) {
			const a = line[i - 1] as Kid;
			const b = line[i] as Kid;
			spacings.push(ms(b.box) - (ms(a.box) + mz(a.box)));
		}
	const med = spacings.length ? median(spacings) : 0;
	const uniform = (vals: number[], g: number) =>
		vals.every((v) => Math.abs(v - g) <= tol);
	const gapFor = (primary: PrimaryAlign): number | null => {
		if (primary.startsWith("SPACE_")) return r2(Math.max(0, med));
		if (!spacings.length) return plan.declaredGap ?? 0;
		if (plan.declaredGap !== null && uniform(spacings, plan.declaredGap))
			return plan.declaredGap;
		if (uniform(spacings, med)) return r2(med);
		return null;
	};
	let counterGap = 0;
	if (plan.wrap && lines.length > 1) {
		const lineGaps: number[] = [];
		for (let i = 1; i < lines.length; i++) {
			const prev = lines[i - 1] as Kid[];
			const cur = lines[i] as Kid[];
			const prevEnd = Math.max(...prev.map((k) => cs(k.box) + cz(k.box)));
			const curStart = Math.min(...cur.map((k) => cs(k.box)));
			lineGaps.push(curStart - prevEnd);
		}
		const lm = median(lineGaps);
		if (
			plan.declaredCounterGap !== null &&
			uniform(lineGaps, plan.declaredCounterGap)
		)
			counterGap = plan.declaredCounterGap;
		else if (uniform(lineGaps, lm) || plan.alignContent === "SPACE_BETWEEN")
			counterGap = r2(lm);
		else return { reason: "UNEVEN_SPACING" };
	}

	const mainStartEdge = ms(B) + strokes[s.ms];
	const mainEndEdge = ms(B) + mz(B) - strokes[s.me];
	const counterStartEdge = cs(B) + strokes[s.cs];
	const counterEndEdge = cs(B) + cz(B) - strokes[s.ce];
	const firstStart = Math.min(...lines.map((l) => ms((l[0] as Kid).box)));
	const lastEnd = Math.max(
		...lines.map(
			(l) =>
				ms((l[l.length - 1] as Kid).box) + mz((l[l.length - 1] as Kid).box),
		),
	);
	const minCounter = Math.min(...order.map((k) => cs(k.box)));
	const maxCounter = Math.max(...order.map((k) => cs(k.box) + cz(k.box)));

	const padVariants = (primary: PrimaryAlign): Sides[] => {
		const out: Sides[] = [];
		const main = { ...basePad };
		if (primary === "MIN") {
			const lead = firstStart - mainStartEdge;
			if (lead >= -tol) main[s.ms] = Math.max(0, lead);
		} else if (primary === "MAX") {
			const trail = mainEndEdge - lastEnd;
			if (trail >= -tol) main[s.me] = Math.max(0, trail);
		}
		out.push(main);
		const absorbed = { ...main };
		const cLead = minCounter - counterStartEdge;
		const cTrail = counterEndEdge - maxCounter;
		if (cLead >= 0) absorbed[s.cs] = cLead;
		if (cTrail >= 0) absorbed[s.ce] = cTrail;
		if (
			Math.abs(absorbed[s.cs] - main[s.cs]) > 0.01 ||
			Math.abs(absorbed[s.ce] - main[s.ce]) > 0.01
		)
			out.push(absorbed);
		return out;
	};

	const primaries: PrimaryAlign[] = [];
	const pushP = (p: PrimaryAlign | null) => {
		if (p && !primaries.includes(p)) primaries.push(p);
	};
	if (plan.primaryCss?.startsWith("SPACE_") && n === 1) pushP("MIN");
	// Auto margins (a nav whose links sit at `margin-left: auto`): spacing the declared gap doesn't
	// explain, with the items touching both content edges, reads as SPACE_BETWEEN; a fixed gap
	// equal to today's free space would break as soon as the frame is resized.
	if (
		plan.source === "flex" &&
		!plan.wrap &&
		n >= 2 &&
		plan.declaredGap !== null &&
		!uniform(spacings, plan.declaredGap) &&
		Math.abs(firstStart - (mainStartEdge + basePad[s.ms])) <= tol &&
		Math.abs(mainEndEdge - basePad[s.me] - lastEnd) <= tol
	)
		pushP("SPACE_BETWEEN");
	pushP(plan.primaryCss);
	for (const p of ["MIN", "MAX", "CENTER", "SPACE_BETWEEN"] as PrimaryAlign[]) {
		if (p === "SPACE_BETWEEN" && n < 2) continue;
		pushP(p);
	}
	const counters: CounterAlign[] = [];
	const pushC = (c: CounterAlign | null) => {
		if (c && !counters.includes(c)) counters.push(c);
	};
	pushC(plan.counterCss);
	for (const c of ["MIN", "CENTER", "MAX"] as CounterAlign[]) pushC(c);

	const growers = order.map((k) => {
		const g = Number.parseFloat(sv(childStyleOf(k.meta), "fg"));
		return Number.isFinite(g) && g > 0 ? g : 0;
	});
	const growing = growers.filter((g) => g > 0);
	const equalGrow =
		growing.length > 0 && growing.every((g) => g === growing[0]);
	const fillMainVariants: boolean[][] = [];
	if (plan.growFill && equalGrow && !plan.wrap && !plan.fixedMain)
		fillMainVariants.push(growers.map((g) => g > 0));
	fillMainVariants.push(order.map(() => false));

	const canFillCounter = (k: Kid): boolean => {
		if (k.isText) {
			// Only a text's width may fill (VERTICAL stacks); its height follows its lines.
			if (H || k.node.type !== "TEXT") return false;
			if (k.node.autoResize === "WIDTH_AND_HEIGHT") return false;
		}
		const as = normAlign(sv(childStyleOf(k.meta), "as"));
		switch (plan.stretch) {
			case "flex":
				return as === "auto" || as === "stretch";
			case "block":
				return k.isText || isBlockDisplay(sv(childStyleOf(k.meta), "d"));
			case "cells":
				return true;
			default:
				return as === "stretch";
		}
	};

	let lastReason: LayoutFallbackCode = "SIMULATION_MISMATCH";
	for (const primary of primaries) {
		const gap = gapFor(primary);
		if (gap === null) {
			lastReason = "UNEVEN_SPACING";
			continue;
		}
		for (const pad of padVariants(primary)) {
			const inset = addSides(pad, strokes);
			const availCounter = cz(B) - inset[s.cs] - inset[s.ce];
			const fillCounter = order.map(
				(k) =>
					!plan.wrap &&
					canFillCounter(k) &&
					Math.abs(cz(k.box) - availCounter) <= EPS,
			);
			for (const counter of counters) {
				for (const fillMain of fillMainVariants) {
					const sim = simulateStack({
						mode: plan.mode,
						box: B,
						inset,
						gap,
						counterGap,
						primary,
						counter,
						wrap: plan.wrap,
						alignContent: plan.alignContent,
						children: order.map((k, i) => ({
							w: k.box.w,
							h: k.box.h,
							fillMain: fillMain[i] as boolean,
							fillCounter: fillCounter[i] as boolean,
						})),
					});
					let ok = true;
					for (let i = 0; i < n && ok; i++) {
						const p = sim[i] as Box;
						const k = order[i] as Kid;
						const a = k.box;
						const skipCounterPos = counter === "BASELINE";
						if (Math.abs(ms(p) - ms(a)) > tol) ok = false;
						else if (!skipCounterPos && Math.abs(cs(p) - cs(a)) > tol)
							ok = false;
						else if (Math.abs(p.w - a.w) > tol) ok = false;
						else if (!k.isText && Math.abs(p.h - a.h) > tol) ok = false;
					}
					if (!ok) continue;
					const layout: AutoLayoutSpec = {
						mode: plan.mode,
						wrap: plan.wrap,
						itemSpacing: gap,
						primaryAlign: primary,
						counterAlign: counter,
						padding: roundSides(pad),
						sizingH: "FIXED",
						sizingV: "FIXED",
						strokesIncludedInLayout:
							!!f.strokes && f.strokes.align === "INSIDE",
						source: plan.source,
					};
					if (plan.wrap) {
						layout.counterAxisSpacing = counterGap;
						layout.alignContent = plan.alignContent;
					}
					// Container sizing (spec §7.4): hug when padding + content extent equals the size.
					const anyFillMain = fillMain.some(Boolean);
					const anyFillCounter = fillCounter.some(Boolean);
					if (!plan.wrap && !anyFillMain) {
						const extent =
							order.reduce((acc, k) => acc + mz(k.box), 0) + gap * (n - 1);
						const lead = firstStart - mainStartEdge;
						const trail = mainEndEdge - lastEnd;
						const cssEnd = basePad[s.me];
						const free = mz(B) - inset[s.ms] - inset[s.me] - extent;
						// SPACE_* spacing is free space, not content: those stacks never hug their main axis.
						if (
							primary === "MIN" ||
							primary === "CENTER" ||
							primary === "MAX"
						) {
							if (Math.abs(free) <= EPS) {
								setSizing(layout, H ? "H" : "V", "HUG");
							} else if (
								primary === "MIN" &&
								Math.abs(trail - lead) <= EPS &&
								trail > cssEnd + EPS
							) {
								// Symmetric margins (body 8px, `margin: 16px 0`) were absorbed at the start;
								// absorbing the trailing one too makes the stack hug.
								layout.padding[s.me] = r2(trail);
								setSizing(layout, H ? "H" : "V", "HUG");
							}
						}
					}
					if (!anyFillCounter) {
						const lineSizes = lines.map((l) =>
							Math.max(...l.map((k) => cz(k.box))),
						);
						const extent =
							lineSizes.reduce((a, b) => a + b, 0) +
							counterGap * Math.max(0, lines.length - 1);
						const free = cz(B) - inset[s.cs] - inset[s.ce] - extent;
						if (Math.abs(free) <= EPS) setSizing(layout, H ? "V" : "H", "HUG");
					}
					return { layout, order, fillMain, fillCounter };
				}
			}
		}
	}
	if (lastReason === "SIMULATION_MISMATCH" && plan.mixedAlign)
		return { reason: "MIXED_ALIGN" };
	return { reason: lastReason };
}

function setSizing(
	l: { sizingH: string; sizingV: string },
	axis: "H" | "V",
	v: "FIXED" | "HUG",
): void {
	if (axis === "H") l.sizingH = v;
	else l.sizingV = v;
}

// ---------------------------------------------------------------------------------------------
// Grid verification (spec §7.5)
// ---------------------------------------------------------------------------------------------

interface GridAccepted {
	layout: GridLayoutSpec;
	placements: Array<{
		kid: Kid;
		row: number;
		column: number;
		rowSpan: number;
		columnSpan: number;
		fillH: boolean;
		fillV: boolean;
		h: GridChildAlign;
		v: GridChildAlign;
	}>;
}

function trackIndexAt(starts: number[], sizes: number[], edge: number): number {
	let best = -1;
	let bestDist = Number.POSITIVE_INFINITY;
	for (let i = 0; i < starts.length; i++) {
		const st = starts[i] as number;
		const en = st + (sizes[i] as number);
		if (edge >= st - 1 && edge <= en + 1) {
			const d = Math.abs(edge - st);
			if (d < bestDist) {
				best = i;
				bestDist = d;
			}
		}
	}
	return best;
}

function spanCount(
	starts: number[],
	sizes: number[],
	lo: number,
	hi: number,
): number {
	let n = 0;
	for (let i = 0; i < starts.length; i++) {
		const st = starts[i] as number;
		const en = st + (sizes[i] as number);
		if (st < hi - EPS && en > lo + EPS) n++;
	}
	return Math.max(1, n);
}

function alignIn(
	start: number,
	size: number,
	cellStart: number,
	cellSize: number,
	tol: number,
): GridChildAlign | null {
	if (Math.abs(start - cellStart) <= tol) return "MIN";
	if (Math.abs(start + size / 2 - (cellStart + cellSize / 2)) <= tol)
		return "CENTER";
	if (Math.abs(start + size - (cellStart + cellSize)) <= tol) return "MAX";
	return null;
}

function verifyGridWithStyle(
	f: FrameSpec,
	style: Readonly<Record<string, string>>,
	kids: Kid[],
	tol: number,
): GridAccepted | { reason: LayoutFallbackCode } {
	const gtc = sv(style, "gtc");
	const gtr = sv(style, "gtr");
	if (/subgrid|masonry/.test(gtc) || /subgrid|masonry/.test(gtr))
		return { reason: "UNSUPPORTED_GRID" };
	let cols = parseGridTrackList(gtc);
	let rows = parseGridTrackList(gtr);
	if (cols === null || rows === null) return { reason: "UNSUPPORTED_GRID" };
	const strokes = strokeInset(f);
	const pad = addSides(f.padding, overlayInset(f));
	const inset = addSides(pad, strokes);
	const content: Box = {
		x: f.box.x + inset.left,
		y: f.box.y + inset.top,
		w: f.box.w - inset.left - inset.right,
		h: f.box.h - inset.top - inset.bottom,
	};
	const colGap = gapLength(style.cg) ?? 0;
	const rowGap = gapLength(style.rg) ?? 0;
	if (!cols.length) cols = [content.w];
	if (!rows.length) rows = [content.h];
	const cx = trackStarts(content.x, cols, colGap);
	const ry = trackStarts(content.y, rows, rowGap);
	const placements: GridAccepted["placements"] = [];
	const cells = new Set<string>();
	for (const kid of kids) {
		const b = kid.box;
		const column = trackIndexAt(cx, cols, b.x);
		const row = trackIndexAt(ry, rows, b.y);
		if (column < 0 || row < 0) return { reason: "SIMULATION_MISMATCH" };
		const columnSpan = spanCount(cx, cols, b.x, b.x + b.w);
		const rowSpan = kid.isText ? 1 : spanCount(ry, rows, b.y, b.y + b.h);
		for (let r = row; r < row + rowSpan; r++)
			for (let c = column; c < column + columnSpan; c++) {
				const key = `${r}:${c}`;
				if (cells.has(key)) return { reason: "GRID_OVERLAP" };
				cells.add(key);
			}
		const cellW =
			cols.slice(column, column + columnSpan).reduce((a, x) => a + x, 0) +
			colGap * (columnSpan - 1);
		const cellH =
			rows.slice(row, row + rowSpan).reduce((a, x) => a + x, 0) +
			rowGap * (rowSpan - 1);
		const cellX = cx[column] as number;
		const cellY = ry[row] as number;
		const fillH =
			Math.abs(b.w - cellW) <= EPS &&
			Math.abs(b.x - cellX) <= tol &&
			!(kid.node.type === "TEXT" && kid.node.autoResize === "WIDTH_AND_HEIGHT");
		const fillV =
			!kid.isText &&
			Math.abs(b.h - cellH) <= EPS &&
			Math.abs(b.y - cellY) <= tol;
		const h = fillH ? "AUTO" : alignIn(b.x, b.w, cellX, cellW, tol);
		const v = fillV
			? "AUTO"
			: kid.isText
				? (alignIn(b.y, b.h, cellY, cellH, tol) ?? "MIN")
				: alignIn(b.y, b.h, cellY, cellH, tol);
		if (h === null || v === null) return { reason: "SIMULATION_MISMATCH" };
		placements.push({
			kid,
			row,
			column,
			rowSpan,
			columnSpan,
			fillH,
			fillV,
			h,
			v,
		});
	}
	// Track types (spec §7.5): equal columns that fill the content width are FLEX 1, else FIXED.
	const colTotal = cols.reduce((a, b) => a + b, 0) + colGap * (cols.length - 1);
	const firstCol = cols[0] as number;
	const equalCols = cols.every((c) => Math.abs(c - firstCol) <= EPS);
	const columns: GridTrackSpec[] =
		equalCols && Math.abs(colTotal - content.w) <= 1 && cols.length > 0
			? cols.map(() => ({ type: "FLEX", value: 1 }))
			: cols.map((c) => ({ type: "FIXED", value: r2(c) }));
	// Rows (spec §7.5): a row whose height is its tallest single-span child hugs. Children in a
	// hugging row keep their own height (MIN) rather than FILL it, which would be circular.
	const rowsSpec: GridTrackSpec[] = rows.map((size, r) => {
		const singles = placements.filter(
			(p) => p.row === r && p.rowSpan === 1 && !p.kid.isText,
		);
		const tallest = singles.length
			? Math.max(...singles.map((p) => p.kid.box.h))
			: -1;
		if (!singles.length || Math.abs(size - tallest) > 1)
			return { type: "FIXED", value: r2(size) };
		for (const p of placements) {
			if (p.row !== r || p.rowSpan !== 1 || !p.fillV) continue;
			p.fillV = false;
			p.v = "MIN";
		}
		return { type: "HUG" };
	});
	// Simulate with the Figma track semantics and compare.
	const simCols = columns.map((c, i) =>
		c.type === "FLEX"
			? (content.w - colGap * (cols.length - 1)) / cols.length
			: (cols[i] as number),
	);
	const simRows = rowsSpec.map((r, i) => {
		if (r.type !== "HUG") return rows[i] as number;
		const singles = placements.filter(
			(p) => p.row === i && p.rowSpan === 1 && !p.kid.isText,
		);
		return Math.max(...singles.map((p) => p.kid.box.h));
	});
	const sim = simulateGrid({
		box: f.box,
		inset,
		columns: simCols,
		rows: simRows,
		columnGap: colGap,
		rowGap,
		children: placements.map((p) => ({
			row: p.row,
			column: p.column,
			rowSpan: p.rowSpan,
			columnSpan: p.columnSpan,
			w: p.kid.box.w,
			h: p.kid.box.h,
			fillH: p.fillH,
			fillV: p.fillV,
			horizontalAlign: p.h,
			verticalAlign: p.v,
		})),
	});
	for (let i = 0; i < placements.length; i++) {
		const p = sim[i] as Box;
		const pl = placements[i] as GridAccepted["placements"][number];
		const a = pl.kid.box;
		if (
			Math.abs(p.x - a.x) > tol ||
			Math.abs(p.y - a.y) > tol ||
			Math.abs(p.w - a.w) > tol
		)
			return { reason: "SIMULATION_MISMATCH" };
		if (!pl.kid.isText && Math.abs(p.h - a.h) > tol)
			return { reason: "SIMULATION_MISMATCH" };
	}
	const layout: GridLayoutSpec = {
		mode: "GRID",
		columns,
		rows: rowsSpec,
		columnGap: r2(colGap),
		rowGap: r2(rowGap),
		padding: roundSides(pad),
		sizingH: "FIXED",
		sizingV: "FIXED",
		strokesIncludedInLayout: !!f.strokes && f.strokes.align === "INSIDE",
	};
	// FLEX columns are never HUG (Figma rejects it); otherwise hug when the tracks fill the box.
	if (
		!columns.some((c) => c.type === "FLEX") &&
		Math.abs(colTotal - content.w) <= EPS
	)
		layout.sizingH = "HUG";
	const rowTotal =
		simRows.reduce((a, b) => a + b, 0) + rowGap * (rows.length - 1);
	if (
		!rowsSpec.some((r) => r.type === "FLEX") &&
		Math.abs(rowTotal - content.h) <= EPS
	)
		layout.sizingV = "HUG";
	return { layout, placements };
}

// ---------------------------------------------------------------------------------------------
// One container
// ---------------------------------------------------------------------------------------------

type ChildKind = "block" | "atomic" | "inline-text";

function childKind(k: Kid): ChildKind {
	if (k.node.type === "TEXT")
		return k.meta?.blockText ? "block" : "inline-text";
	return isBlockDisplay(sv(childStyleOf(k.meta), "d")) ? "block" : "atomic";
}

function oneLine(kids: Kid[]): boolean {
	const first = kids[0];
	if (!first) return true;
	return kids.every((k) => {
		const top = Math.max(k.box.y, first.box.y);
		const bottom = Math.min(k.box.y + k.box.h, first.box.y + first.box.h);
		const overlap = bottom - top;
		const minH = Math.min(k.box.h, first.box.h);
		return minH <= 0
			? Math.abs(k.box.y - first.box.y) <= 1
			: overlap >= 0.5 * minH;
	});
}

function oneColumn(kids: Kid[]): boolean {
	const first = kids[0];
	if (!first) return true;
	return kids.every((k) => {
		const l = Math.max(k.box.x, first.box.x);
		const r = Math.min(k.box.x + k.box.w, first.box.x + first.box.w);
		return r - l >= 0.5 * Math.min(k.box.w, first.box.w);
	});
}

function fail(
	f: FrameSpec,
	reason: LayoutFallbackCode,
	opts: InferOptions,
	meta: Meta,
): InferOutcome {
	delete f.layout;
	f.layoutFallback = reason;
	if (opts.fallbacks)
		opts.fallbacks[reason] = (opts.fallbacks[reason] ?? 0) + 1;
	for (const c of f.children) absoluteChild(c, meta, false);
	return { ok: false, reason };
}

function hasNonZeroInset(style: Readonly<Record<string, string>>): boolean {
	for (const k of ["t", "r", "b", "l"]) {
		const v = parseLength(style[k]);
		if (v !== null && Math.abs(v) > 0.01) return true;
	}
	return false;
}

function stackPlanFor(
	style: Readonly<Record<string, string>>,
	kids: Kid[],
	fmeta: SpecNodeMeta | undefined,
): StackPlan | { reason: LayoutFallbackCode } | "grid" {
	const d = sv(style, "d");
	const rtl = sv(style, "dir") === "rtl";
	const base: Omit<StackPlan, "mode" | "source"> = {
		wrap: false,
		primaryCss: null,
		counterCss: null,
		stretch: "none",
		declaredGap: null,
		declaredCounterGap: null,
		alignContent: "AUTO",
		growFill: false,
		fixedMain: false,
		mixedAlign: false,
	};
	if (d === "flex" || d === "inline-flex") {
		const fd = sv(style, "fd");
		const horizontal = fd.startsWith("row");
		const reverse = fd.endsWith("reverse");
		const fw = sv(style, "fw");
		if (fw === "wrap-reverse") return { reason: "WRAP_REVERSE" };
		const ai = sv(style, "ai");
		const containerAlign = normAlign(ai);
		const aligns = new Set(
			kids
				.map((k) => normAlign(sv(childStyleOf(k.meta), "as")))
				.map((a) => (a === "auto" ? containerAlign : a))
				.filter((a) => a !== "stretch"),
		);
		const ac = sv(style, "ac");
		return {
			...base,
			mode: horizontal ? "HORIZONTAL" : "VERTICAL",
			source: "flex",
			wrap: fw === "wrap",
			primaryCss: flexPrimary(sv(style, "jc"), reverse, horizontal && rtl),
			counterCss: flexCounter(ai, horizontal, !horizontal && rtl),
			stretch: containerAlign === "stretch" ? "flex" : "none",
			declaredGap: gapLength(horizontal ? style.cg : style.rg),
			declaredCounterGap: gapLength(horizontal ? style.rg : style.cg),
			alignContent: ac === "space-between" ? "SPACE_BETWEEN" : "AUTO",
			growFill: true,
			mixedAlign: aligns.size > 1,
		};
	}
	if (d === "grid" || d === "inline-grid") return "grid";
	if (
		d === "table" ||
		d === "table-row-group" ||
		d === "table-header-group" ||
		d === "table-footer-group"
	)
		return { ...base, mode: "VERTICAL", source: "table", stretch: "cells" };
	if (d === "table-row")
		return {
			...base,
			mode: "HORIZONTAL",
			source: "table",
			stretch: "cells",
			fixedMain: true,
		};
	const classes = kids.map(childKind);
	const inlineFlow = !!fmeta?.inlineFlow || classes.includes("inline-text");
	// Children stacked top to bottom in DOM order (each top ≥ previous bottom − 0.5). The list
	// itself is in paint order by now, which puts positioned blocks after normal-flow ones.
	const domOrder = [...kids].sort(
		(a, b) => (a.meta?.dom ?? 0) - (b.meta?.dom ?? 0),
	);
	let stacked = true;
	for (let i = 1; i < domOrder.length && stacked; i++) {
		const prev = domOrder[i - 1] as Kid;
		const cur = domOrder[i] as Kid;
		if (cur.box.y < prev.box.y + prev.box.h - EPS) stacked = false;
	}
	if (!inlineFlow && classes.every((c) => c === "block")) {
		if (stacked)
			return { ...base, mode: "VERTICAL", source: "block", stretch: "block" };
		return { reason: "MIXED_FLOW" };
	}
	if (classes.every((c) => c !== "block") && oneLine(kids))
		return { ...base, mode: "HORIZONTAL", source: "inline" };
	// An atomic inline alone on its line (an icon above a heading) stacks like a block.
	if (!inlineFlow && stacked && kids.length > 1)
		return { ...base, mode: "VERTICAL", source: "block", stretch: "block" };
	return { reason: "MIXED_FLOW" };
}

function applyStack(
	f: FrameSpec,
	acc: StackAccepted,
	meta: Meta,
	plan: StackPlan,
): void {
	const H = acc.layout.mode === "HORIZONTAL";
	f.layout = acc.layout;
	delete f.layoutFallback;
	acc.order.forEach((k, i) => {
		const fillMain = acc.fillMain[i] as boolean;
		const fillCounter = acc.fillCounter[i] as boolean;
		const hugMain = H ? k.hugH : k.hugV;
		const hugCounter = H ? k.hugV : k.hugH;
		let main: ChildSizing = fillMain
			? "FILL"
			: hugMain && !plan.fixedMain
				? "HUG"
				: "FIXED";
		let counter: ChildSizing = fillCounter
			? "FILL"
			: hugCounter
				? "HUG"
				: "FIXED";
		const node = k.node;
		if (node.type === "TEXT") {
			// Text sizing follows its auto-resize mode (spec §7.3).
			if (node.autoResize === "HEIGHT") {
				if (H) counter = "HUG";
				else main = "HUG";
			}
			const widthFill = H ? main === "FILL" : counter === "FILL";
			if (widthFill && node.autoResize === "WIDTH_AND_HEIGHT")
				node.autoResize = "HEIGHT";
		}
		const child: LayoutChildSpec = {
			positioning: "AUTO",
			sizingH: H ? main : counter,
			sizingV: H ? counter : main,
		};
		node.child = child;
		const m = meta.get(node.id);
		if (m) {
			m.fillH = child.sizingH === "FILL";
			m.fillV = child.sizingV === "FILL";
		}
		// A frame that fills its parent no longer hugs on that axis.
		if (node.type === "FRAME" && node.layout) {
			if (child.sizingH === "FILL") node.layout.sizingH = "FIXED";
			if (child.sizingV === "FILL") node.layout.sizingV = "FIXED";
		}
	});
	// In-flow children go in layout order; absolute ones are placed by paint order later (zorder).
	const inflow = new Set(acc.order.map((k) => k.node.id));
	const rest = f.children.filter((c) => !inflow.has(c.id));
	f.children = [...acc.order.map((k) => k.node), ...rest];
	for (const c of rest) absoluteChild(c, meta, true);
}

function applyGrid(f: FrameSpec, acc: GridAccepted, meta: Meta): void {
	f.layout = acc.layout;
	delete f.layoutFallback;
	const placed = new Set<string>();
	for (const p of acc.placements) {
		const node = p.kid.node;
		placed.add(node.id);
		let sizingH: ChildSizing = p.fillH ? "FILL" : p.kid.hugH ? "HUG" : "FIXED";
		let sizingV: ChildSizing = p.fillV ? "FILL" : p.kid.hugV ? "HUG" : "FIXED";
		if (node.type === "TEXT") {
			if (node.autoResize === "HEIGHT") sizingV = "HUG";
			if (sizingH === "FILL" && node.autoResize === "WIDTH_AND_HEIGHT")
				node.autoResize = "HEIGHT";
			if (node.autoResize === "NONE") {
				sizingV = p.fillV ? "FILL" : "FIXED";
				if (sizingH === "HUG") sizingH = "FIXED";
			}
		}
		node.child = {
			positioning: "AUTO",
			sizingH,
			sizingV,
			grid: {
				row: p.row,
				column: p.column,
				rowSpan: p.rowSpan,
				columnSpan: p.columnSpan,
				horizontalAlign: p.h,
				verticalAlign: p.v,
			},
		};
		const m = meta.get(node.id);
		if (m) {
			m.fillH = sizingH === "FILL";
			m.fillV = sizingV === "FILL";
		}
		if (node.type === "FRAME" && node.layout) {
			if (sizingH === "FILL") node.layout.sizingH = "FIXED";
			if (sizingV === "FILL") node.layout.sizingV = "FIXED";
		}
	}
	const ordered = [...acc.placements]
		.sort((a, b) => a.row - b.row || a.column - b.column)
		.map((p) => p.kid.node);
	const rest = f.children.filter((c) => !placed.has(c.id));
	f.children = [...ordered, ...rest];
	for (const c of rest) absoluteChild(c, meta, true);
}

/**
 * Infers and verifies one container's layout (spec §7). Children must already be final (their
 * own layouts inferred). Sets `f.layout` or `f.layoutFallback`, and every child's `child` spec.
 */
export function inferContainer(
	f: FrameSpec,
	meta: Map<string, SpecNodeMeta>,
	opts: InferOptions,
): InferOutcome {
	const m = meta as Meta;
	const fmeta = m.get(f.id);
	const style = styleOf(fmeta);
	const tol = toleranceFor(opts.autoLayout);
	const members = f.children.filter((c) => !opts.exclude?.has(c.id));
	const inflowNodes = members.filter((c) => c.flow === "in");
	delete f.layout;
	delete f.layoutFallback;
	if (!inflowNodes.length) {
		for (const c of f.children) absoluteChild(c, m, false);
		return { ok: true, kind: "absolute" };
	}
	if (opts.autoLayout === "off") return fail(f, "DISABLED", opts, m);
	if (sv(style, "wm") !== "horizontal-tb")
		return fail(f, "WRITING_MODE", opts, m);
	const kids = inflowNodes.map((c) => kidOf(c, m));
	for (const k of kids) {
		const cst = childStyleOf(k.meta);
		if (sv(cst, "po") === "relative" && hasNonZeroInset(cst))
			return fail(f, "RELATIVE_OFFSET", opts, m);
	}
	if (kids.some((k) => k.meta?.transformed))
		return fail(f, "TRANSFORMED_CHILD", opts, m);
	if (kids.some((k) => sv(childStyleOf(k.meta), "fl") !== "none"))
		return fail(f, "FLOAT_LAYOUT", opts, m);

	const finishStack = (acc: StackAccepted, plan: StackPlan): InferOutcome => {
		const agreement = paintOrderAgreement(
			acc.order.map((k) => k.node),
			m,
		);
		if (agreement === "conflict")
			return fail(f, "PAINT_ORDER_CONFLICT", opts, m);
		if (agreement === "reverse") acc.layout.itemReverseZIndex = true;
		if (opts.isRoot) {
			acc.layout.sizingH = "FIXED";
			acc.layout.sizingV = "FIXED";
		}
		applyStack(f, acc, m, plan);
		if (!opts.exclude) return { ok: true, kind: "stack" };
		f.children = f.children.filter((c) => !opts.exclude?.has(c.id));
		return { ok: true, kind: "stack" };
	};

	const plan = stackPlanFor(style, kids, fmeta);
	if (plan === "grid") {
		const g = verifyGridWithStyle(f, style, kids, tol);
		if (!("reason" in g)) {
			if (opts.isRoot) {
				g.layout.sizingH = "FIXED";
				g.layout.sizingV = "FIXED";
			}
			applyGrid(f, g, m);
			if (opts.exclude)
				f.children = f.children.filter((c) => !opts.exclude?.has(c.id));
			return { ok: true, kind: "grid" };
		}
		// A grid whose children all share one row (or column) can still be a stack (spec §7.2).
		const row = oneLine(kids);
		const col = !row && oneColumn(kids);
		if (!row && !col) return fail(f, g.reason, opts, m);
		const stackPlan: StackPlan = {
			mode: row ? "HORIZONTAL" : "VERTICAL",
			source: "grid",
			wrap: false,
			primaryCss: null,
			counterCss: null,
			stretch: "flex",
			declaredGap: gapLength(row ? style.cg : style.rg),
			declaredCounterGap: null,
			alignContent: "AUTO",
			growFill: false,
			fixedMain: false,
			mixedAlign: false,
		};
		const acc = verifyStack(f, kids, stackPlan, tol);
		if ("reason" in acc)
			return fail(
				f,
				g.reason === "GRID_OVERLAP" ? g.reason : acc.reason,
				opts,
				m,
			);
		return finishStack(acc, stackPlan);
	}
	if ("reason" in plan) return fail(f, plan.reason, opts, m);
	const acc = verifyStack(f, kids, plan, tol);
	if ("reason" in acc) return fail(f, acc.reason, opts, m);
	return finishStack(acc, plan);
}

/**
 * Spec §7.4 rejected states, re-checked over a finished tree (plan.ts calls it after DS
 * planning): a grid axis with a FLEX track is never HUG; a stack axis that would hug while a child
 * FILLs that axis is FIXED. Returns how many axes were changed.
 */
export function enforceHugLegality(root: FrameSpec): number {
	let changed = 0;
	const fix = (f: FrameSpec, axis: "H" | "V") => {
		const layout = f.layout;
		if (!layout) return;
		if (axis === "H" && layout.sizingH === "HUG") {
			layout.sizingH = "FIXED";
			changed++;
		}
		if (axis === "V" && layout.sizingV === "HUG") {
			layout.sizingV = "FIXED";
			changed++;
		}
		if (f.child) {
			if (axis === "H" && f.child.sizingH === "HUG") f.child.sizingH = "FIXED";
			if (axis === "V" && f.child.sizingV === "HUG") f.child.sizingV = "FIXED";
		}
	};
	postOrderFrames(root, (f) => {
		const layout = f.layout;
		if (!layout) {
			// Without auto layout a frame can't hug.
			if (f.child?.sizingH === "HUG") f.child.sizingH = "FIXED";
			if (f.child?.sizingV === "HUG") f.child.sizingV = "FIXED";
			return;
		}
		const inflow = f.children.filter(
			(c) => c.child?.positioning !== "ABSOLUTE" && c.flow === "in",
		);
		if (layout.mode === "GRID") {
			if (layout.columns.some((t) => t.type === "FLEX")) fix(f, "H");
			if (layout.rows.some((t) => t.type === "FLEX")) fix(f, "V");
		}
		if (inflow.some((c) => c.child?.sizingH === "FILL")) fix(f, "H");
		if (inflow.some((c) => c.child?.sizingV === "FILL")) fix(f, "V");
		// One node has one sizing per axis: its own HUG and its sizing as a child must agree (a
		// table cell its row keeps FIXED, or a frame that FILLs its parent, doesn't hug).
		if (f.child) {
			if (layout.sizingH === "FIXED" && f.child.sizingH === "HUG")
				f.child.sizingH = "FIXED";
			if (layout.sizingV === "FIXED" && f.child.sizingV === "HUG")
				f.child.sizingV = "FIXED";
			if (layout.sizingH === "HUG" && f.child.sizingH !== "HUG") {
				layout.sizingH = "FIXED";
				changed++;
			}
			if (layout.sizingV === "HUG" && f.child.sizingV !== "HUG") {
				layout.sizingV = "FIXED";
				changed++;
			}
		}
	});
	return changed;
}

/**
 * Standalone pass over a tree (no simplification): every container, children first, then the
 * legality check. frame-spec.ts uses inferContainer directly so simplify can run in between.
 */
export function inferLayouts(
	root: FrameSpec,
	meta: Map<string, SpecNodeMeta>,
	opts: InferOptions,
): Record<string, number> {
	const fallbacks: Record<string, number> = opts.fallbacks ?? {};
	postOrderFrames(root, (f) => {
		inferContainer(f, meta, {
			...opts,
			fallbacks,
			isRoot: f === root || !!f.isRoot,
		});
	});
	if (!root.child)
		root.child = { positioning: "AUTO", sizingH: "FIXED", sizingV: "FIXED" };
	enforceHugLegality(root);
	return fallbacks;
}
