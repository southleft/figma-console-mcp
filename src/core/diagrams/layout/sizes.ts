/**
 * Outer sizes for every node and connector label of a graph-like diagram
 * (flowchart, state, ER, JSON), from text boxes a TextSizer supplies
 * (spec §12.1 wrap widths, §12.3 shape metrics).
 *
 * The same requests serve the measure pass (D4's collectTexts can call
 * graphTextRequests) and dryRun (with estimateSizer), so a measured layout and
 * an estimated one differ only in the numbers.
 */

import type { WarningSink } from "../errors.js";
import { fontKeyFor } from "../fonts.js";
import type { DiagramLimits } from "../limits.js";
import type { DEdge, DNode, GraphModel } from "../model.js";
import { connectorLabelBox, FIXED_SIZES, outerSize, TEXTLESS_SHAPE_TYPES, textAreaWidth } from "../shape-metrics.js";
import { shapeInfo } from "../shapes.js";
import type { ResolvedStyle } from "../style.js";
import { preWrap } from "../text-estimate.js";
import { erEntityRenders, type ErEntityRender } from "./er-layout.js";
import type { GraphSizes } from "./graph-layout.js";
import { directionAt, statePseudoSize } from "./state-layout.js";
import { GraphStructure } from "./structure.js";
import { makeRequest, requestForLabel, type TextRequest, type TextSizer } from "./text-requests.js";
import type { LayoutProbes, Size } from "./types.js";

/** Connector labels: Inter Medium 14, pre-wrapped at 220 px by replacing spaces (§12.1). */
export const EDGE_LABEL_FONT_SIZE = 14;
export const EDGE_LABEL_WRAP = 220;
/** State notes: Inter Medium 14, wrapped at 220 px. */
export const NOTE_FONT_SIZE = 14;
export const NOTE_WRAP = 220;
/** Sticky text area: the 240 px sticky less FigJam's padding; text taller than STICKY_TEXT_MAX_H takes the wide sticky. */
export const STICKY_TEXT_WRAP = 200;
export const STICKY_TEXT_MAX_H = 200;

/** The text request for a node's label, or null when the node shows no text (pseudo-states, fixed renders). */
export function nodeTextRequest(node: DNode, style: ResolvedStyle): TextRequest | null {
	if (node.role === "start" || node.role === "end" || node.role === "choice" || node.role === "fork" || node.role === "join") return null;
	if (node.role === "note") {
		return requestForLabel(node.label, fontKeyFor(node.style.bold, node.style.italic), node.style.fontSize ?? NOTE_FONT_SIZE, NOTE_WRAP, "shape");
	}
	if (node.role === "sticky") {
		// Sticky text uses the shape text style too (150 %, -1.1 %; live probe 2026-11-28).
		return requestForLabel(node.label, fontKeyFor(node.style.bold, node.style.italic), node.style.fontSize ?? style.fontSize, STICKY_TEXT_WRAP, "shape");
	}
	const info = shapeInfo(node.shape);
	if (info.render === "filled-circle" || info.render === "small-circle" || info.render === "bullseye" || info.render === "bar") return null;
	if (info.render === "shape" && TEXTLESS_SHAPE_TYPES.has(info.figjam)) return null;
	const wrap = textAreaWidth(info.figjam, style.maxNodeWidth, info.render);
	return requestForLabel(node.label, fontKeyFor(node.style.bold, node.style.italic), node.style.fontSize ?? style.fontSize, wrap, "shape");
}

/** Connector label request: pre-wrapped on the server, measured unwrapped (offsets don't move). */
export function edgeLabelRequest(edge: DEdge): TextRequest | null {
	if (!edge.label || !edge.label.text || edge.line === "invisible") return null;
	const wrapped = preWrap(edge.label.text, EDGE_LABEL_WRAP, EDGE_LABEL_FONT_SIZE, "medium", edge.label.runs);
	// Connector labels use the shape text style (150 % line height, -1.1 % letter spacing).
	return makeRequest(wrapped, "medium", EDGE_LABEL_FONT_SIZE, 0, edge.label.runs, "shape");
}

/** Every distinct text a graph layout will ask for (ER cells excluded; er-layout builds those). */
export function graphTextRequests(graph: GraphModel, style: ResolvedStyle): TextRequest[] {
	const seen = new Map<string, TextRequest>();
	for (const n of graph.nodes) {
		if (n.role === "entity") continue;
		const r = nodeTextRequest(n, style);
		if (r && !seen.has(r.key)) seen.set(r.key, r);
	}
	for (const e of graph.edges) {
		const r = edgeLabelRequest(e);
		if (r && !seen.has(r.key)) seen.set(r.key, r);
	}
	return [...seen.values()];
}

export interface GraphSizeOptions {
	probes: LayoutProbes;
	limits: DiagramLimits;
	entityStyle?: "table" | "shape";
	warnings?: WarningSink;
}

export interface ComputedSizes {
	sizes: GraphSizes;
	/** ER only: how each entity is drawn. */
	entities: Map<string, ErEntityRender>;
}

export function computeGraphSizes(graph: GraphModel, style: ResolvedStyle, sizer: TextSizer, opts: GraphSizeOptions): ComputedSizes {
	const nodes = new Map<string, Size>();
	const edgeLabels = new Map<string, Size>();
	const st = new GraphStructure(graph);
	const entities =
		graph.kind === "er"
			? erEntityRenders(graph, style, sizer, { entityStyle: opts.entityStyle, probes: opts.probes, limits: opts.limits, warnings: opts.warnings })
			: new Map<string, ErEntityRender>();
	for (const n of graph.nodes) {
		const ent = entities.get(n.id);
		if (ent) {
			nodes.set(n.id, ent.size);
			continue;
		}
		const pseudo = statePseudoSize(n, directionAt(graph, st, n.id));
		if (pseudo) {
			nodes.set(n.id, pseudo);
			continue;
		}
		const info = shapeInfo(n.shape);
		const req = nodeTextRequest(n, style);
		const t = req && req.text ? sizer(req) : { w: 0, h: 0 };
		if (n.role === "sticky") {
			// FigJam stickies come in two fixed sizes; long text gets the wide one.
			nodes.set(n.id, t.h > STICKY_TEXT_MAX_H ? { ...FIXED_SIZES.stickyWide } : { ...FIXED_SIZES.sticky });
			continue;
		}
		// Notes and plain states are drawn as their shape; fixed renders ignore the text box.
		if (n.role !== "note" && info.render === "shape" && TEXTLESS_SHAPE_TYPES.has(info.figjam) && n.label.text) {
			opts.warnings?.add("LABEL_HIDDEN", { example: n.label.text.slice(0, 40) });
		}
		nodes.set(n.id, outerSize(n.role === "note" ? "SQUARE" : info.figjam, t.w, t.h, n.role === "note" ? "shape" : info.render));
	}
	for (const e of graph.edges) {
		const req = edgeLabelRequest(e);
		// Layout reserves the box FigJam draws around the label, not just its text.
		if (req) edgeLabels.set(e.key, connectorLabelBox(sizer(req), req.fontSize));
	}
	return { sizes: { nodes, edgeLabels }, entities };
}
