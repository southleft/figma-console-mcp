/**
 * ER specifics (spec §13.4, §12.3 tables): table geometry from measured cell
 * text and the table probe, conditional key/comment columns, the shape
 * fallback when FigJam refuses table connectors (or when asked), and the
 * graph layout with tables as connector endpoints.
 */

import { DiagramError, type WarningSink } from "../errors.js";
import { erColumns, type ErColumn } from "../er-table.js";
import { formatCount, type DiagramLimits } from "../limits.js";
import type { DNode, ErAttribute, GraphModel, RichText } from "../model.js";
import { SHAPE_LINE_HEIGHT_EM, TABLE_METRICS, outerSize, textAreaWidth } from "../shape-metrics.js";
import type { ResolvedStyle } from "../style.js";
import { layoutGraph, type GraphLayout, type GraphLayoutOptions, type GraphSizes } from "./graph-layout.js";
import { makeRequest, type TextRequest, type TextSizer } from "./text-requests.js";
import type { LayoutProbes, Size } from "./types.js";

export { erColumns, type ErColumn } from "../er-table.js";

/** ER cell font size (§12.1). */
export const ER_CELL_FONT_SIZE = 14;

export interface TableGeometry {
	cols: ErColumn[];
	/** Header row first ([label, "", …]), then one row per attribute. */
	cells: string[][];
	colWidths: number[];
	rowHeights: number[];
	w: number;
	h: number;
}

export interface ErEntityRender {
	style: "table" | "shape";
	size: Size;
	table?: TableGeometry;
	/** Shape fallback label: bold entity name, then one line per attribute. */
	shapeLabel?: RichText;
}

export interface ErLayout extends GraphLayout {
	entities: Map<string, ErEntityRender>;
}

function cellText(a: ErAttribute, col: ErColumn): string {
	switch (col) {
		case "type":
			return a.nullable ? `${a.type}?` : a.type;
		case "name":
			return a.name;
		case "keys":
			return a.keys.join(", ");
		case "comment":
			return a.comment ?? "";
	}
}

export function erCells(node: Pick<DNode, "label" | "entity">): { cols: ErColumn[]; cells: string[][] } {
	const attrs = node.entity?.attributes ?? [];
	const cols = erColumns(attrs);
	const header = cols.map((_, i) => (i === 0 ? node.label.text : ""));
	return { cols, cells: [header, ...attrs.map((a) => cols.map((c) => cellText(a, c)))] };
}

/**
 * Cell text requests in a fixed order: header row in bold, body in medium, all
 * wrapped at the column cap. Table cells use the shape text style (150 % line
 * height, -1.1 % letter spacing), so they are measured as shape text.
 */
export function cellRequests(cells: readonly string[][]): TextRequest[][] {
	return cells.map((row, ri) => row.map((t) => makeRequest(t, ri === 0 ? "bold" : "medium", ER_CELL_FONT_SIZE, TABLE_METRICS.maxColumnWidth, undefined, "shape")));
}

/**
 * Column width = widest cell text (wrapped at 320) + 2 × cellPadX. Row height
 * = lines × lineHeight + 2 × cellPadY, at least the probed single-line row
 * height. Lines come from the measured height at the measurement's line
 * height, so a FigJam table's own line height is what sets the row.
 */
export function tableGeometry(node: Pick<DNode, "label" | "entity">, sizer: TextSizer, probes: Pick<LayoutProbes, "tableMetrics">): TableGeometry {
	const { cols, cells } = erCells(node);
	const reqs = cellRequests(cells);
	const sizes = reqs.map((row) => row.map((r) => (r.text ? sizer(r) : { w: 0, h: 0 })));
	const rowHeight = probes.tableMetrics?.rowHeight ?? TABLE_METRICS.rowHeightFallback;
	const lineHeight = probes.tableMetrics?.lineHeight ?? TABLE_METRICS.lineHeightFallback;
	const padY = probes.tableMetrics ? Math.max(0, (rowHeight - lineHeight) / 2) : TABLE_METRICS.cellPadY;
	const measuredLine = ER_CELL_FONT_SIZE * SHAPE_LINE_HEIGHT_EM;
	const colWidths = cols.map((_, ci) => {
		let w = 0;
		for (const row of sizes) w = Math.max(w, Math.min(TABLE_METRICS.maxColumnWidth, row[ci].w));
		return Math.ceil(Math.max(TABLE_METRICS.minColumnWidth, w + 2 * TABLE_METRICS.cellPadX));
	});
	const rowHeights = sizes.map((row) => {
		let lines = 1;
		for (const s of row) if (s.h > 0) lines = Math.max(lines, Math.round(s.h / measuredLine));
		return Math.ceil(Math.max(rowHeight, lines * lineHeight + 2 * padY));
	});
	return {
		cols,
		cells,
		colWidths,
		rowHeights,
		w: colWidths.reduce((a, b) => a + b, 0),
		h: rowHeights.reduce((a, b) => a + b, 0),
	};
}

/** `PK id: int — comment` (keys omitted when there are none). */
export function attributeLine(a: ErAttribute): string {
	const keys = a.keys.length ? `${a.keys.join(",")} ` : "";
	const type = a.nullable ? `${a.type}?` : a.type;
	return `${keys}${a.name}: ${type}${a.comment ? ` — ${a.comment}` : ""}`;
}

export function entityShapeLabel(node: Pick<DNode, "label" | "entity">): RichText {
	const name = node.label.text;
	const lines = (node.entity?.attributes ?? []).map(attributeLine);
	const text = lines.length ? `${name}\n${lines.join("\n")}` : name;
	return { text, runs: name.length ? [{ start: 0, end: name.length, bold: true }] : undefined };
}

/** Table unless asked for shapes, or unless FigJam refuses connectors on tables entirely. */
export function chooseEntityStyle(requested: "table" | "shape" | undefined, probes: LayoutProbes, warnings?: WarningSink): "table" | "shape" {
	if (requested === "shape") return "shape";
	if (!probes.connectToTable.auto && !probes.connectToTable.side) {
		warnings?.add("ER_TABLES_UNAVAILABLE");
		return "shape";
	}
	return "table";
}

/** Total table cells as drawn (header row included), re-checked against the cap as a guard. */
export function checkTableCells(graph: GraphModel, limits: DiagramLimits): number {
	let cells = 0;
	for (const n of graph.nodes) {
		if (n.role !== "entity") continue;
		const attrs = n.entity?.attributes ?? [];
		cells += (attrs.length + 1) * erColumns(attrs).length;
	}
	if (cells > limits.MAX_CELLS) {
		throw new DiagramError({
			code: "LIMIT_EXCEEDED",
			message: `The ER diagram needs ${formatCount(cells)} table cells; the limit is ${formatCount(limits.MAX_CELLS)}${limits.MODE === "cloud" ? " in Cloud Mode" : ""}.`,
			details: { limit: "cells", value: cells, max: limits.MAX_CELLS, mode: limits.MODE },
		});
	}
	return cells;
}

export interface ErRenderOptions {
	entityStyle?: "table" | "shape";
	probes: LayoutProbes;
	limits: DiagramLimits;
	warnings?: WarningSink;
}

/** How each entity is drawn and its outer size. */
export function erEntityRenders(graph: GraphModel, style: ResolvedStyle, sizer: TextSizer, opts: ErRenderOptions): Map<string, ErEntityRender> {
	checkTableCells(graph, opts.limits);
	const mode = chooseEntityStyle(opts.entityStyle, opts.probes, opts.warnings);
	const out = new Map<string, ErEntityRender>();
	for (const n of graph.nodes) {
		if (n.role !== "entity") continue;
		if (mode === "table") {
			const table = tableGeometry(n, sizer, opts.probes);
			out.set(n.id, { style: "table", size: { w: table.w, h: table.h }, table });
		} else {
			const label = entityShapeLabel(n);
			const req = makeRequest(label.text, "medium", n.style.fontSize ?? style.fontSize, textAreaWidth("SQUARE", style.maxNodeWidth), label.runs, "shape");
			const t = sizer(req);
			out.set(n.id, { style: "shape", size: outerSize("SQUARE", t.w, t.h), shapeLabel: label });
		}
	}
	return out;
}

/** Graph layout with entity tables as connector endpoints (AUTO on tables when only side magnets fail). */
export function layoutEr(graph: GraphModel, sizes: GraphSizes, entities: ReadonlyMap<string, ErEntityRender>, style: ResolvedStyle, opts: GraphLayoutOptions): ErLayout {
	const layout = layoutGraph(graph, sizes, style, {
		...opts,
		endpointKind: (id) => (entities.get(id)?.style === "table" ? "table" : opts.endpointKind ? opts.endpointKind(id) : "shape"),
	});
	return { ...layout, entities: new Map(entities) };
}
