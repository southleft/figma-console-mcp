/**
 * State diagram specifics (spec §13.3) on top of the graph engine:
 * fixed pseudo-state sizes, notes placed beside their targets after layout,
 * and concurrent regions set side by side inside their composite.
 */

import type { DGroup, DNode, Direction, GraphModel } from "../model.js";
import { FIXED_SIZES } from "../shape-metrics.js";
import type { ResolvedStyle } from "../style.js";
import { layoutGraph, type DetachedContext, type GraphLayout, type GraphLayoutOptions, type GraphSizes, type LayoutHooks } from "./graph-layout.js";
import { GraphStructure } from "./structure.js";
import { gapX, gapY, type Rect, type Size } from "./types.js";

/** Horizontal gap between a note and its target. */
export const NOTE_GAP = 40;
/** Clearance a note keeps from other rects when it's pushed outward. */
const NOTE_CLEARANCE = 16;

export type PseudoRender = "start" | "bullseye" | "choice" | "bar";

export interface StateDecor {
	render: PseudoRender;
	/** The bullseye is two ellipses in a group: connectors attach to the outer one. */
	group: boolean;
	/** Inner filled ellipse of the bullseye, in diagram space. */
	inner?: Rect;
}

export interface StateLayout extends GraphLayout {
	decor: Map<string, StateDecor>;
}

/** Effective direction for a node: the nearest enclosing group's direction, else the diagram's. */
export function directionAt(graph: GraphModel, st: GraphStructure, nodeId: string): Direction {
	for (const g of st.chain(nodeId)) {
		const d = st.groupsById.get(g)?.direction;
		if (d) return d;
	}
	return graph.direction;
}

/** Fixed sizes for pseudo-states (§12.3); null for ordinary states. */
export function statePseudoSize(node: Pick<DNode, "role">, direction: Direction): Size | null {
	switch (node.role) {
		case "start":
			return { ...FIXED_SIZES.start };
		case "end":
			return { ...FIXED_SIZES.endBullseye };
		case "choice":
			return { ...FIXED_SIZES.choice };
		case "fork":
		case "join":
			return direction === "LR" || direction === "RL" ? { ...FIXED_SIZES.forkLR } : { ...FIXED_SIZES.forkTB };
		default:
			return null;
	}
}

/** Composites made only of regions: their regions go side by side on the cross axis. */
export function regionComposites(graph: GraphModel): Set<string> {
	const st = new GraphStructure(graph);
	const out = new Set<string>();
	const byId = new Map<string, DGroup>(graph.groups.map((g) => [g.id, g]));
	for (const g of graph.groups) {
		if (g.role !== "composite") continue;
		const kids = st.childGroups.get(g.id) ?? [];
		if (!kids.length || !kids.every((k) => byId.get(k)?.role === "region")) continue;
		const directNodes = (st.childNodes.get(g.id) ?? []).filter((n) => !st.nodesById.get(n)?.noteFor);
		if (directNodes.length === 0) out.add(g.id);
	}
	return out;
}

/**
 * Notes beside their targets: left or right (screen space, as Mermaid draws
 * them), vertically centered, 40 px away. A note that collides with another
 * rect is pushed outward in x until clear; graph-layout's overlap sweep for
 * the scope runs right after.
 */
export function placeNotes(ctx: DetachedContext): void {
	const order = [...ctx.ids];
	for (const id of order) {
		const node = ctx.st.nodesById.get(id);
		const size = ctx.sizes.get(id);
		if (!node || !node.noteFor || !size) continue;
		const target = ctx.nodeRects.get(node.noteFor.target) ?? ctx.groupRects.get(node.noteFor.target);
		if (!target) continue;
		const left = node.noteFor.side === "left";
		const y = target.y + target.h / 2 - size.h / 2;
		let x = left ? target.x - NOTE_GAP - size.w : target.x + target.w + NOTE_GAP;
		const others = (): Rect[] => {
			const out: Rect[] = [];
			for (const [k, r] of ctx.nodeRects) if (k !== id && k !== node.noteFor?.target) out.push(r);
			for (const [k, r] of ctx.groupRects) if (k !== node.noteFor?.target && !ctx.st.isInside(k, node.noteFor?.target ?? "")) out.push(r);
			return out;
		};
		const rects = others();
		// Each push clears at least one rect, so this ends within rects.length steps.
		for (let guard = 0; guard <= rects.length; guard++) {
			const me = { x, y, w: size.w, h: size.h };
			const hit = rects.find((r) => gapX(me, r) < NOTE_CLEARANCE && gapY(me, r) < NOTE_CLEARANCE);
			if (!hit) break;
			x = left ? hit.x - NOTE_CLEARANCE - size.w : hit.x + hit.w + NOTE_CLEARANCE;
		}
		ctx.nodeRects.set(id, { x, y, w: size.w, h: size.h });
	}
}

export function stateHooks(graph: GraphModel): LayoutHooks {
	const rows = regionComposites(graph);
	const notes = new Set(graph.nodes.filter((n) => n.noteFor !== undefined).map((n) => n.id));
	return {
		isDetached: (id) => notes.has(id),
		placeDetached: placeNotes,
		isRowScope: (gid) => rows.has(gid),
	};
}

/** Pseudo-state rendering details for the plan: the bullseye group and its inner ellipse. */
export function stateDecorations(graph: GraphModel, nodes: ReadonlyMap<string, Rect>): Map<string, StateDecor> {
	const out = new Map<string, StateDecor>();
	for (const n of graph.nodes) {
		const r = nodes.get(n.id);
		if (!r) continue;
		switch (n.role) {
			case "start":
				out.set(n.id, { render: "start", group: false });
				break;
			case "end": {
				const iw = FIXED_SIZES.endBullseyeInner.w;
				const ih = FIXED_SIZES.endBullseyeInner.h;
				out.set(n.id, {
					render: "bullseye",
					group: true,
					inner: { x: Math.round(r.x + (r.w - iw) / 2), y: Math.round(r.y + (r.h - ih) / 2), w: iw, h: ih },
				});
				break;
			}
			case "choice":
				out.set(n.id, { render: "choice", group: false });
				break;
			case "fork":
			case "join":
				out.set(n.id, { render: "bar", group: false });
				break;
			default:
				break;
		}
	}
	return out;
}

export function layoutState(graph: GraphModel, sizes: GraphSizes, style: ResolvedStyle, opts: GraphLayoutOptions): StateLayout {
	const hooks: LayoutHooks = { ...stateHooks(graph), ...(opts.hooks ?? {}) };
	const layout = layoutGraph(graph, sizes, style, { ...opts, hooks });
	return { ...layout, decor: stateDecorations(graph, layout.nodes) };
}

/** A composite's region rects in source order. */
export function regionRects(layout: GraphLayout, graph: GraphModel, compositeId: string): Rect[] {
	return graph.groups
		.filter((g) => g.parent === compositeId && g.role === "region")
		.map((g) => layout.groups.get(g.id))
		.filter((r): r is Rect => !!r);
}
