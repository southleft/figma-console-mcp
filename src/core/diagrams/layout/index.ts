/**
 * One entry point for graph-like diagrams (flowchart, state, ER, JSON,
 * architecture): sizes from a TextSizer, then the kind's layout (dagre for
 * most, the side-constrained grid for architecture). Sequence and gantt have
 * their own layouts (sequence-layout.ts, gantt-layout.ts).
 */

import type { WarningSink } from "../errors.js";
import type { DiagramLimits } from "../limits.js";
import type { GraphModel } from "../model.js";
import type { ResolvedStyle } from "../style.js";
import { layoutArchitecture } from "./architecture-layout.js";
import { layoutEr, type ErEntityRender } from "./er-layout.js";
import { layoutGraph, type GraphLayout, type GraphLayoutOptions, type GraphSizes } from "./graph-layout.js";
import { computeGraphSizes } from "./sizes.js";
import { layoutState, type StateDecor } from "./state-layout.js";
import type { TextSizer } from "./text-requests.js";
import { OPTIMISTIC_PROBES } from "./types.js";

export interface GraphDiagramLayout extends GraphLayout {
	sizes: GraphSizes;
	/** ER: how each entity is drawn. */
	entities?: Map<string, ErEntityRender>;
	/** State: pseudo-state rendering details. */
	decor?: Map<string, StateDecor>;
}

export interface GraphDiagramLayoutOptions extends Omit<GraphLayoutOptions, "limits"> {
	limits: DiagramLimits;
	entityStyle?: "table" | "shape";
	warnings?: WarningSink;
}

export function layoutGraphDiagram(graph: GraphModel, style: ResolvedStyle, sizer: TextSizer, opts: GraphDiagramLayoutOptions): GraphDiagramLayout {
	const probes = opts.probes ?? OPTIMISTIC_PROBES;
	const { sizes, entities } = computeGraphSizes(graph, style, sizer, {
		probes,
		limits: opts.limits,
		entityStyle: opts.entityStyle,
		warnings: opts.warnings,
	});
	return layoutGraphDiagramWithSizes(graph, style, sizes, entities, opts);
}

/**
 * The same layout from sizes already known: the finalize pass re-runs it with
 * the sizes FigJam actually gave shapes (read back after the build), keeping
 * the entity renders the build used.
 */
export function layoutGraphDiagramWithSizes(
	graph: GraphModel,
	style: ResolvedStyle,
	sizes: GraphSizes,
	entities: ReadonlyMap<string, ErEntityRender>,
	opts: GraphDiagramLayoutOptions,
): GraphDiagramLayout {
	const probes = opts.probes ?? OPTIMISTIC_PROBES;
	const stickies = new Set(graph.nodes.filter((n) => n.role === "sticky").map((n) => n.id));
	const lopts: GraphLayoutOptions = {
		...opts,
		probes,
		endpointKind: (id) => (stickies.has(id) ? "sticky" : opts.endpointKind ? opts.endpointKind(id) : "shape"),
	};
	if (graph.kind === "state") {
		const l = layoutState(graph, sizes, style, lopts);
		return { ...l, sizes };
	}
	if (graph.kind === "er") {
		const l = layoutEr(graph, sizes, entities, style, lopts);
		return { ...l, sizes };
	}
	if (graph.kind === "architecture") return { ...layoutArchitecture(graph, sizes, style, lopts), sizes };
	return { ...layoutGraph(graph, sizes, style, lopts), sizes };
}

export { checkDensity, layeredSizeEstimate } from "./density.js";
export { correctLayoutRoutes, dagreEngine, layoutGraph } from "./graph-layout.js";
export { estimateSizer, metricsSizer } from "./text-requests.js";
export { OPTIMISTIC_PROBES } from "./types.js";
