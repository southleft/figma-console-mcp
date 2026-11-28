/**
 * Measure requests for the plugin's measure pass (spec §12.1, §5.5 step 11).
 *
 * collectTexts() lists every distinct text the layout and plan will size, with
 * the same deterministic keys layout/text-requests.ts gives them, so a
 * measured result plugs straight into metricsSizer(). batchTexts() splits the
 * list so each generated measure script stays under the text and byte caps.
 */

import { DiagramError } from "./errors.js";
import { utf8Bytes } from "./ids.js";
import { chooseEntityStyle, cellRequests, entityShapeLabel, erCells } from "./layout/er-layout.js";
import { ganttTextRequests } from "./layout/gantt-layout.js";
import { sequenceTextRequests } from "./layout/sequence-layout.js";
import { graphTextRequests } from "./layout/sizes.js";
import { makeRequest, type TextRequest } from "./layout/text-requests.js";
import { OPTIMISTIC_PROBES, type LayoutProbes, type Size } from "./layout/types.js";
import { formatCount, type DiagramLimits } from "./limits.js";
import { isGraphDiagram, type DiagramModel } from "./model.js";
import { sandboxSafeLiteral } from "./plugin-scripts.js";
import { textAreaWidth } from "./shape-metrics.js";
import type { ResolvedStyle } from "./style.js";
import type { FontKey } from "./fonts.js";

/** Title TEXT drawn above the diagram when there is no root section (§12.1 table). */
export const TITLE_FONT_SIZE = 24;
export const TITLE_WRAP = 1_200;
export const TITLE_FONT: FontKey = "bold";

/** One text as the measure script receives it: key, text, font, size, runs, wrap width. */
export interface MeasureText {
	k: string;
	t: string;
	f: FontKey;
	s: number;
	/** [start, end, font] ranges in a different font. */
	r?: Array<[number, number, FontKey]>;
	/** 0 = no wrap. */
	w: number;
	/** 1 = text inside a ShapeWithText: measured with the shape text's line height and letter spacing. */
	b?: 1;
}

export interface CollectOptions {
	/** Probe results when known (cached or measured); decides table vs shape ER entities. */
	probes?: LayoutProbes;
	entityStyle?: "table" | "shape";
	container?: "section" | "none";
	/** Effective title; measured only when it becomes a TEXT (container none). */
	title?: string;
	/** Gantt scale input (tick labels depend on it). */
	pixelsPerDay?: number;
}

export function titleRequest(title: string): TextRequest {
	return makeRequest(title, TITLE_FONT, TITLE_FONT_SIZE, TITLE_WRAP);
}

/** The text request for an ER entity drawn as a shape (must match er-layout's sizing). */
export function entityShapeRequest(node: Parameters<typeof entityShapeLabel>[0] & { style: { fontSize?: number } }, style: ResolvedStyle): TextRequest {
	const label = entityShapeLabel(node);
	return makeRequest(label.text, "medium", node.style.fontSize ?? style.fontSize, textAreaWidth("SQUARE", style.maxNodeWidth), label.runs, "shape");
}

/**
 * Every distinct text the layout and plan will ask a sizer for, deduplicated
 * by key (text, font, size, runs, wrap width). Empty texts are never measured.
 * Throws LIMIT_EXCEEDED past MAX_MEASURE_TEXTS.
 */
export function collectTexts(model: DiagramModel, style: ResolvedStyle, limits: DiagramLimits, opts: CollectOptions = {}): TextRequest[] {
	const seen = new Map<string, TextRequest>();
	const add = (r: TextRequest | null) => {
		if (r && r.text && !seen.has(r.key)) seen.set(r.key, r);
	};
	if (isGraphDiagram(model)) {
		const graph = model.graph;
		for (const r of graphTextRequests(graph, style)) add(r);
		if (graph.kind === "er") {
			// No warnings here: the layout reports ER_TABLES_UNAVAILABLE once it decides.
			const mode = chooseEntityStyle(opts.entityStyle, opts.probes ?? OPTIMISTIC_PROBES);
			for (const n of graph.nodes) {
				if (n.role !== "entity") continue;
				if (mode === "table") {
					for (const row of cellRequests(erCells(n).cells)) for (const r of row) add(r);
				} else {
					add(entityShapeRequest(n, style));
				}
			}
		}
	} else if (model.kind === "sequence") {
		for (const r of sequenceTextRequests(model.seq, style)) add(r);
	} else {
		for (const r of ganttTextRequests(model.gantt, { pixelsPerDay: opts.pixelsPerDay, limits })) add(r);
	}
	if (opts.container === "none" && opts.title) add(titleRequest(opts.title));
	const out = [...seen.values()];
	if (out.length > limits.MAX_MEASURE_TEXTS) {
		throw new DiagramError({
			code: "LIMIT_EXCEEDED",
			message: `The diagram has ${formatCount(out.length)} distinct labels to measure; the limit is ${formatCount(limits.MAX_MEASURE_TEXTS)}.`,
			details: { limit: "measureTexts", value: out.length, max: limits.MAX_MEASURE_TEXTS, mode: limits.MODE },
		});
	}
	return out;
}

/** The wire form of a request. `k` is its index in the batch (results come back in the same order). */
export function toMeasureText(req: TextRequest, index: number): MeasureText {
	const out: MeasureText = { k: String(index), t: req.text, f: req.font, s: req.fontSize, w: req.wrapWidth };
	if (req.runs && req.runs.length) out.r = req.runs.map((r) => [r.start, r.end, r.font]);
	if (req.box === "shape") out.b = 1;
	return out;
}

/** Escapes exactly as the script literal does (scriptLiteral), so per-item byte counts add up to the script's. */
function literalBytes(json: string): number {
	return utf8Bytes(sandboxSafeLiteral(JSON.stringify(json))) - 2;
}

/**
 * Greedy split into batches of at most MEASURE_BATCH_TEXTS texts whose script
 * stays under MEASURE_BATCH_BYTES. `baseBytes(first)` is the size of the
 * script with no texts (the first batch also carries probes and the survey).
 * Each text's share of the double-stringified literal is additive, so the
 * running total equals the final script's size.
 */
export function batchTexts(requests: readonly TextRequest[], limits: DiagramLimits, baseBytes: (first: boolean) => number): TextRequest[][] {
	const batches: TextRequest[][] = [];
	let cur: TextRequest[] = [];
	let bytes = baseBytes(true);
	for (const req of requests) {
		// The comma before every item but the first is part of its share.
		let itemBytes = literalBytes(JSON.stringify(toMeasureText(req, cur.length))) + (cur.length ? 1 : 0);
		if (cur.length > 0 && (cur.length >= limits.MEASURE_BATCH_TEXTS || bytes + itemBytes > limits.MEASURE_BATCH_BYTES)) {
			batches.push(cur);
			cur = [];
			bytes = baseBytes(false);
			itemBytes = literalBytes(JSON.stringify(toMeasureText(req, 0)));
		}
		bytes += itemBytes;
		cur.push(req);
	}
	if (cur.length || batches.length === 0) batches.push(cur);
	return batches;
}

/** Per-batch measure timeout (§20): min(60 000, 10 000 + 4 × texts) ms. */
export function measureTimeoutMs(texts: number): number {
	return Math.min(60_000, 10_000 + 4 * texts);
}

/**
 * Measured sizes by request key. A null entry (that text couldn't be
 * measured) is left out, so the sizer falls back to the estimator for it.
 */
export function toMetrics(requests: readonly TextRequest[], results: ReadonlyArray<readonly [number, number] | null>, into: Map<string, Size> = new Map()): Map<string, Size> {
	for (let i = 0; i < requests.length; i++) {
		const r = results[i];
		if (!r) continue;
		const [w, h] = r;
		if (Number.isFinite(w) && Number.isFinite(h) && w >= 0 && h >= 0) into.set(requests[i].key, { w, h });
	}
	return into;
}
