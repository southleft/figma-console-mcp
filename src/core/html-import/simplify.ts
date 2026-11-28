/**
 * Simplify (spec §8.1): fewer, more meaningful layers without changing what the frame looks like.
 *
 * - safe: a wrapper that paints nothing and has exactly one child with the same box collapses
 *   into that child (the child keeps the better name, §8.2); empty frames are dropped unless
 *   they hold space in an auto-layout parent (then they stay, named "Spacer", frame-spec.ts).
 * - aggressive: also a non-painting wrapper whose single non-painting frame child has a smaller
 *   box absorbs that child (the offset becomes padding), and non-painting absolute containers
 *   inside an absolute parent are flattened into it.
 * - none: 1:1 with the captured DOM.
 *
 * Each function works on one parent whose children are final, so it can run right before that
 * parent's layout is verified (spec: "verification sees the final tree").
 */

import { framePaintsNothing, sameBox } from "./spec-util.js";
import type { FrameSpec, SpecNode, SpecNodeMeta } from "./types.js";

export type SimplifyLevel = "none" | "safe" | "aggressive";

type MetaMap = Map<string, SpecNodeMeta>;

function zeroPadding(f: FrameSpec): boolean {
	const p = f.padding;
	return p.top === 0 && p.right === 0 && p.bottom === 0 && p.left === 0;
}

/** Paints nothing and has nothing that changes how its content renders. */
function isInert(f: FrameSpec): boolean {
	return (
		!f.isRoot &&
		framePaintsNothing(f) &&
		f.opacity === undefined &&
		f.blendMode === undefined &&
		f.transform === undefined
	);
}

/** An empty frame: no paints, no children (spec §8.1). */
export function isEmptyFrame(n: SpecNode): n is FrameSpec {
	return (
		n.type === "FRAME" &&
		!n.isRoot &&
		!n.children.length &&
		framePaintsNothing(n)
	);
}

/** Spec §8.1 safe collapse test for wrapper W around its single child. */
export function canCollapse(w: SpecNode, meta: MetaMap): w is FrameSpec {
	if (w.type !== "FRAME" || !isInert(w) || !zeroPadding(w)) return false;
	if (w.children.length !== 1) return false;
	const x = w.children[0] as SpecNode;
	const xm = meta.get(x.id);
	if (xm?.pin || x.flow === "fixed") return false;
	// Radius only matters with a clip; a clip only survives when the child is a frame.
	if (w.clips && (w.radius || x.type !== "FRAME")) return false;
	return sameBox(w.box, x.box);
}

/** Moves W's role in its parent onto its child X (place, flow, insets, CSS as a child, name). */
function promote(w: FrameSpec, x: SpecNode, meta: MetaMap): void {
	const wm = meta.get(w.id);
	const xm = meta.get(x.id);
	x.flow = w.flow;
	if (w.inset) x.inset = { ...w.inset };
	else delete x.inset;
	if (!x.role && w.role) x.role = w.role;
	if (x.type === "FRAME" && w.clips) x.clips = true;
	if (wm && xm) {
		if (wm.nameRank < xm.nameRank) {
			x.name = w.name;
			xm.nameRank = wm.nameRank;
		}
		xm.childStyle = wm.childStyle;
		xm.po = wm.po;
		xm.dom = wm.dom;
		if (wm.transformed) xm.transformed = true;
	}
}

/**
 * Collapses every collapsible wrapper among `parent.children` (safe and aggressive). Returns the
 * number of layers removed.
 */
export function collapseChildren(
	parent: FrameSpec,
	level: SimplifyLevel,
	meta: MetaMap,
): number {
	if (level === "none") return 0;
	let removed = 0;
	parent.children = parent.children.map((c) => {
		let cur = c;
		let guard = 0;
		while (guard++ < 50 && canCollapse(cur, meta)) {
			const x = cur.children[0] as SpecNode;
			promote(cur, x, meta);
			meta.delete(cur.id);
			cur = x;
			removed++;
		}
		return cur;
	});
	return removed;
}

/**
 * Aggressive (spec §8.1): a non-painting wrapper N whose single child is a non-painting frame X
 * takes X's children; the offset between the boxes becomes padding and X's CSS drives N's layout.
 * Runs before N's layout is inferred.
 */
export function absorbSingleChild(n: FrameSpec, meta: MetaMap): number {
	let removed = 0;
	let guard = 0;
	while (
		guard++ < 50 &&
		!n.isRoot &&
		isInert(n) &&
		!n.clips &&
		n.children.length === 1
	) {
		const x = n.children[0] as SpecNode;
		if (
			x.type !== "FRAME" ||
			!isInert(x) ||
			x.clips ||
			x.flow !== "in" ||
			meta.get(x.id)?.pin
		)
			break;
		if (
			x.box.x < n.box.x - 0.5 ||
			x.box.y < n.box.y - 0.5 ||
			x.box.x + x.box.w > n.box.x + n.box.w + 0.5 ||
			x.box.y + x.box.h > n.box.y + n.box.h + 0.5
		)
			break;
		const nm = meta.get(n.id);
		const xm = meta.get(x.id);
		n.padding = {
			top: n.padding.top + (x.box.y - n.box.y) + x.padding.top,
			left: n.padding.left + (x.box.x - n.box.x) + x.padding.left,
			right:
				n.padding.right +
				(n.box.x + n.box.w - (x.box.x + x.box.w)) +
				x.padding.right,
			bottom:
				n.padding.bottom +
				(n.box.y + n.box.h - (x.box.y + x.box.h)) +
				x.padding.bottom,
		};
		n.children = x.children;
		if (nm && xm) {
			// X's display/flex/grid settings now lay out N's children; N keeps its role as a child.
			nm.style = xm.style;
			nm.inlineFlow = xm.inlineFlow;
			if (xm.nameRank < nm.nameRank) {
				n.name = x.name;
				nm.nameRank = xm.nameRank;
			}
		}
		meta.delete(x.id);
		removed++;
	}
	return removed;
}

/**
 * Aggressive (spec §8.1): non-painting absolute containers inside an absolute parent are
 * flattened into it. Boxes are document-space, so re-parenting needs no coordinate change.
 */
export function flattenAbsoluteChildren(
	parent: FrameSpec,
	meta: MetaMap,
): number {
	if (parent.layout) return 0;
	let removed = 0;
	const out: SpecNode[] = [];
	for (const c of parent.children) {
		if (
			c.type === "FRAME" &&
			!c.layout &&
			isInert(c) &&
			!c.clips &&
			c.children.length > 0 &&
			!meta.get(c.id)?.pin &&
			c.flow !== "fixed"
		) {
			for (const g of c.children) {
				if (g.flow === "in") g.flow = "abs";
				out.push(g);
			}
			meta.delete(c.id);
			removed++;
		} else out.push(c);
	}
	parent.children = out;
	return removed;
}

/** True when the spacer `e` takes room on the parent stack's main axis. */
export function occupiesMainAxis(parent: FrameSpec, e: SpecNode): boolean {
	if (!parent.layout || parent.layout.mode === "GRID") return false;
	return parent.layout.mode === "HORIZONTAL" ? e.box.w > 0.5 : e.box.h > 0.5;
}

/**
 * Standalone pass (spec §3.1 simplifyTree): collapse wrappers and drop empty frames bottom-up,
 * keeping empties that hold main-axis space in an already-inferred stack as "Spacer". The
 * pipeline interleaves these steps with layout inference instead (frame-spec.ts).
 */
export function simplifyTree(
	root: FrameSpec,
	level: SimplifyLevel,
	meta: MetaMap,
): number {
	if (level === "none") return 0;
	let removed = 0;
	const visit = (f: FrameSpec) => {
		for (const c of f.children) if (c.type === "FRAME") visit(c);
		if (level === "aggressive") removed += absorbSingleChild(f, meta);
		removed += collapseChildren(f, level, meta);
		f.children = f.children.filter((c) => {
			if (!isEmptyFrame(c)) return true;
			if (occupiesMainAxis(f, c) && c.flow === "in") {
				c.name = "Spacer";
				return true;
			}
			meta.delete(c.id);
			removed++;
			return false;
		});
		if (level === "aggressive") removed += flattenAbsoluteChildren(f, meta);
	};
	visit(root);
	return removed;
}
