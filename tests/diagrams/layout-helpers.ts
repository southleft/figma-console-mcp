/**
 * Shared helpers for the layout tests (not a test file): parse fixtures,
 * lay them out with the estimator, and check geometric invariants.
 */

import { readFileSync } from "fs";
import { join } from "path";
import { WarningSink } from "../../src/core/diagrams/errors";
import { graphFromJson } from "../../src/core/diagrams/json-graph";
import { layoutGraphDiagram, type GraphDiagramLayout, type GraphDiagramLayoutOptions } from "../../src/core/diagrams/layout/index";
import { estimateSizer } from "../../src/core/diagrams/layout/text-requests";
import { gapX, gapY, type Rect } from "../../src/core/diagrams/layout/types";
import { LOCAL_LIMITS, type DiagramLimits } from "../../src/core/diagrams/limits";
import { parseMermaid } from "../../src/core/diagrams/mermaid/index";
import type { DiagramModel, GraphModel } from "../../src/core/diagrams/model";
import { resolveStyle, type StyleInput } from "../../src/core/diagrams/style";

export const FIX = join(__dirname, "..", "fixtures", "diagrams");
export const fixture = (name: string): string => readFileSync(join(FIX, name), "utf8");

export function graphOf(m: DiagramModel): GraphModel {
	if (m.kind === "sequence" || m.kind === "gantt") throw new Error("not a graph diagram");
	return m.graph;
}

export function fromMermaid(text: string, limits: DiagramLimits = LOCAL_LIMITS): GraphModel {
	return graphOf(parseMermaid(text, limits));
}

export function fromJsonFixture(name: string, limits: DiagramLimits = LOCAL_LIMITS): GraphModel {
	return graphOf(graphFromJson(JSON.parse(fixture(name)), limits));
}

export function graphFixture(name: string, limits: DiagramLimits = LOCAL_LIMITS): GraphModel {
	return name.endsWith(".json") ? fromJsonFixture(name, limits) : fromMermaid(fixture(name), limits);
}

export interface LayOptions extends Partial<GraphDiagramLayoutOptions> {
	style?: StyleInput;
}

export function lay(graph: GraphModel, opts: LayOptions = {}): { layout: GraphDiagramLayout; warnings: WarningSink } {
	const warnings = opts.warnings ?? new WarningSink();
	const { style, ...rest } = opts;
	const layout = layoutGraphDiagram(graph, resolveStyle(style, graph.kind), estimateSizer, { limits: LOCAL_LIMITS, ...rest, warnings });
	return { layout, warnings };
}

/** Pairs of siblings (same container) closer than `gap` on both axes. */
export function siblingOverlaps(graph: GraphModel, layout: { nodes: Map<string, Rect>; groups: Map<string, Rect> }, gap = 16): string[] {
	const containers = new Map<string | null, Array<{ id: string; rect: Rect }>>();
	const push = (c: string | null, id: string, rect: Rect | undefined) => {
		if (!rect) return;
		const list = containers.get(c) ?? [];
		list.push({ id, rect });
		containers.set(c, list);
	};
	for (const n of graph.nodes) push(n.group ?? null, n.id, layout.nodes.get(n.id));
	for (const g of graph.groups) push(g.parent ?? null, g.id, layout.groups.get(g.id));
	const bad: string[] = [];
	for (const [c, items] of containers) {
		for (let i = 0; i < items.length; i++) {
			for (let j = i + 1; j < items.length; j++) {
				const a = items[i].rect;
				const b = items[j].rect;
				if (gapX(a, b) < gap && gapY(a, b) < gap) bad.push(`${c ?? "root"}: ${items[i].id} / ${items[j].id}`);
			}
		}
	}
	return bad;
}

/** Children not inside their group with padding (sides ≥ 24, top ≥ 48, bottom ≥ 24). */
export function paddingViolations(graph: GraphModel, layout: { nodes: Map<string, Rect>; groups: Map<string, Rect> }): string[] {
	const bad: string[] = [];
	const check = (id: string, r: Rect | undefined, groupId: string | undefined) => {
		if (!r || groupId === undefined) return;
		const g = layout.groups.get(groupId);
		if (!g) return bad.push(`${id}: group ${groupId} has no rect`);
		if (r.x - g.x < 24 || g.x + g.w - (r.x + r.w) < 24 || r.y - g.y < 48 || g.y + g.h - (r.y + r.h) < 24) bad.push(`${id} in ${groupId}`);
	};
	for (const n of graph.nodes) check(n.id, layout.nodes.get(n.id), n.group);
	for (const g of graph.groups) check(g.id, layout.groups.get(g.id), g.parent);
	return bad;
}

export const center = (r: Rect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
