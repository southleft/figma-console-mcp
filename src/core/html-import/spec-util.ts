/**
 * Small helpers the LayerSpec stages share (normalize, layout inference, simplify, z-order).
 */

import { ELEMENT_STYLE_DEFAULTS } from "./style-keys.js";
import type { Box, FrameSpec, SpecNode } from "./types.js";

/** Reads a captured element style key, falling back to the STYLE_KEYS default. */
export function sv(
	style: Readonly<Record<string, string>>,
	key: string,
): string {
	const v = style[key];
	if (v !== undefined) return v;
	return ELEMENT_STYLE_DEFAULTS[key] ?? "";
}

const BLOCK_DISPLAYS = new Set([
	"block",
	"flow-root",
	"list-item",
	"flex",
	"grid",
	"table",
	"table-row-group",
	"table-header-group",
	"table-footer-group",
	"table-row",
	"table-cell",
	"table-caption",
	"-webkit-box",
]);

/** Block-level outer display (computed values are the legacy single keywords). */
export function isBlockDisplay(display: string): boolean {
	return (
		BLOCK_DISPLAYS.has(display) ||
		display.startsWith("block ") ||
		display.endsWith(" flow-root")
	);
}

export function isFlexOrGrid(display: string): boolean {
	return /(^|-)(flex|grid|box)$/.test(display);
}

export function unionBox(boxes: readonly Box[]): Box | null {
	if (!boxes.length) return null;
	let l = Number.POSITIVE_INFINITY;
	let t = Number.POSITIVE_INFINITY;
	let r = Number.NEGATIVE_INFINITY;
	let b = Number.NEGATIVE_INFINITY;
	for (const x of boxes) {
		l = Math.min(l, x.x);
		t = Math.min(t, x.y);
		r = Math.max(r, x.x + x.w);
		b = Math.max(b, x.y + x.h);
	}
	return { x: l, y: t, w: r - l, h: b - t };
}

/** True when two boxes overlap by more than `min` px on both axes. */
export function overlaps(a: Box, b: Box, min = 0.5): boolean {
	const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
	const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
	return w > min && h > min;
}

export function sameBox(a: Box, b: Box, tol = 0.5): boolean {
	return (
		Math.abs(a.x - b.x) <= tol &&
		Math.abs(a.y - b.y) <= tol &&
		Math.abs(a.w - b.w) <= tol &&
		Math.abs(a.h - b.h) <= tol
	);
}

/** Pre-order walk; return false from `fn` to skip a node's children. */
export function walkSpec(
	node: SpecNode,
	fn: (
		n: SpecNode,
		parent: FrameSpec | null,
		depth: number,
	) => boolean | undefined,
	parent: FrameSpec | null = null,
	depth = 0,
): void {
	if (fn(node, parent, depth) === false) return;
	if (node.type === "FRAME")
		for (const c of node.children) walkSpec(c, fn, node, depth + 1);
}

/** Post-order over frames (children before parents). */
export function postOrderFrames(
	node: SpecNode,
	fn: (f: FrameSpec) => void,
): void {
	if (node.type !== "FRAME") return;
	for (const c of [...node.children]) postOrderFrames(c, fn);
	fn(node);
}

/** Number of layers a node becomes (side overlays are rects of their own). */
export function layerCount(node: SpecNode): number {
	let n = 0;
	walkSpec(node, (x) => {
		n += 1;
		if (x.type === "FRAME" && x.sideOverlays) n += x.sideOverlays.length;
		return true;
	});
	return n;
}

/** A frame with nothing visible of its own. */
export function framePaintsNothing(f: FrameSpec): boolean {
	return (
		!f.fills.length &&
		!f.strokes &&
		!f.sideOverlays?.length &&
		!f.effects?.length
	);
}
