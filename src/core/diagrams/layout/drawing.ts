/**
 * The output of the sequence and gantt layouts: plan elements already
 * positioned in diagram space, each with its z-order layer (spec §14.1).
 *
 * Those two kinds have no sections, so every element sits directly in the
 * root and the plan builder only has to shift coordinates (container none),
 * order by layer, and swap rects and lines for shapes and connectors when
 * FigJam refuses createRectangle / createLine.
 */

import type { PlanElement } from "../plan.js";
import type { Rect, Size } from "./types.js";

/**
 * z-order layers (§14.1); fractions order items inside a layer (sequence
 * boxes 2.0, then `rect` backgrounds 2.1 so a box's fill can't hide them,
 * then block frames 2.2; gantt bands 2.0 under excluded-day shading 2.1).
 */
export const LAYER = {
	background: 2,
	grid: 3,
	underlay: 4,
	shapes: 5,
	connectors: 6,
	texts: 7,
	groups: 8,
} as const;

export interface DrawItem {
	layer: number;
	/** Diagram-space element; `parent` is always null (coordinates are absolute in diagram space). */
	el: PlanElement;
	/** Diagram-space bounds, for content boxes and tests. */
	rect: Rect;
}

export interface Drawing {
	kind: "sequence" | "gantt";
	size: Size;
	padding: { side: number; top: number };
	items: DrawItem[];
}

export function unionOf(rects: readonly Rect[]): Rect | null {
	let x0 = Infinity;
	let y0 = Infinity;
	let x1 = -Infinity;
	let y1 = -Infinity;
	for (const r of rects) {
		x0 = Math.min(x0, r.x);
		y0 = Math.min(y0, r.y);
		x1 = Math.max(x1, r.x + r.w);
		y1 = Math.max(y1, r.y + r.h);
	}
	return x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Moves every element and its bounds by (dx, dy), rounding plan coordinates to whole pixels. */
export function translateItems(items: DrawItem[], dx: number, dy: number): void {
	for (const it of items) {
		it.rect = { x: Math.round(it.rect.x + dx), y: Math.round(it.rect.y + dy), w: Math.round(it.rect.w), h: Math.round(it.rect.h) };
		const el = it.el;
		if (el.t === "connector") {
			for (const end of [el.from, el.to]) {
				if ("key" in end) end.at = [Math.round(end.at[0] + dx), Math.round(end.at[1] + dy)];
				else {
					end.x = Math.round(end.x + dx);
					end.y = Math.round(end.y + dy);
				}
			}
		} else if ("x" in el && "y" in el) {
			el.x = Math.round(el.x + dx);
			el.y = Math.round(el.y + dy);
		}
	}
}
