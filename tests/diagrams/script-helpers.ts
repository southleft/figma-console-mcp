/**
 * Helpers for the plan / plugin-script / tool tests (not a test file): build a
 * plan from a fixture the way the pipeline does, run scripts on a FakeFigJam,
 * and evaluate COMMON's edit detection after a build.
 */

import { WarningSink } from "../../src/core/diagrams/errors";
import { FONT_KEYS, resolveEffectiveFonts, type FontKey } from "../../src/core/diagrams/fonts";
import { graphFromJson } from "../../src/core/diagrams/json-graph";
import { layoutGraphDiagram, type GraphDiagramLayout } from "../../src/core/diagrams/layout/index";
import type { Placement } from "../../src/core/diagrams/layout/placement";
import { estimateSizer } from "../../src/core/diagrams/layout/text-requests";
import { OPTIMISTIC_PROBES, type LayoutProbes } from "../../src/core/diagrams/layout/types";
import { LOCAL_LIMITS, type DiagramLimits } from "../../src/core/diagrams/limits";
import { parseMermaid } from "../../src/core/diagrams/mermaid/index";
import type { DiagramModel, GanttDiagramModel, GraphDiagramModel, SequenceDiagramModel } from "../../src/core/diagrams/model";
import { buildDrawingPlan, buildGraphPlan, DEFAULT_CAPABILITIES, type BuildCapabilities, type DiagramPlan, type PlanInfo } from "../../src/core/diagrams/plan";
import type { Drawing } from "../../src/core/diagrams/layout/drawing";
import { layoutGantt } from "../../src/core/diagrams/layout/gantt-layout";
import { layoutSequence } from "../../src/core/diagrams/layout/sequence-layout";
import { buildScript, COMMON, scriptLiteral } from "../../src/core/diagrams/plugin-scripts";
import type { GraphInput } from "../../src/core/diagrams/schemas";
import { resolveStyle, type ResolvedStyle, type StyleInput } from "../../src/core/diagrams/style";
import type { FakeFigJam } from "./fake-figjam";
import { fixture } from "./layout-helpers";

export const GRAPH_FIXTURES = [
	"flowchart-shapes.mmd",
	"flowchart-edges.mmd",
	"flowchart-subgraphs.mmd",
	"flowchart-styles.mmd",
	"flowchart-long-labels.mmd",
	"flowchart-proto-ids.mmd",
	"state-full.mmd",
	"er-full.mmd",
	"graph-basic.json",
	"graph-groups.json",
	"architecture.mmd",
];

/** Kinds laid out as positioned drawings (no dagre): sequence and gantt. */
export const DRAWING_FIXTURES = ["sequence-full.mmd", "sequence-autonumber.mmd", "gantt-full.mmd"];

export function modelFor(source: string | GraphInput, limits: DiagramLimits = LOCAL_LIMITS): GraphDiagramModel {
	const m: DiagramModel = typeof source === "string" ? parseMermaid(source, limits) : graphFromJson(source, limits);
	if (m.kind === "sequence" || m.kind === "gantt") throw new Error("not a graph diagram");
	return m;
}

export function fixtureModel(name: string): GraphDiagramModel {
	const text = fixture(name);
	return modelFor(name.endsWith(".json") ? (JSON.parse(text) as GraphInput) : text);
}

export interface PlanFor {
	model: GraphDiagramModel;
	layout: GraphDiagramLayout;
	plan: DiagramPlan;
	info: PlanInfo;
	style: ResolvedStyle;
	warnings: WarningSink;
}

export interface PlanOptions {
	style?: StyleInput;
	container?: "section" | "none";
	placement?: Placement;
	probes?: LayoutProbes;
	caps?: BuildCapabilities;
	diagramId?: string;
	limits?: DiagramLimits;
	fontFailures?: FontKey[];
	view?: { zoom: boolean; select: boolean };
	entityStyle?: "table" | "shape";
	/** Reuse a layout already computed for this model (benchmarks). */
	layout?: GraphDiagramLayout;
}

export const TEST_DIAGRAM_ID = "dgm_test000001";

export function planFor(model: GraphDiagramModel, opts: PlanOptions = {}): PlanFor {
	const limits = opts.limits ?? LOCAL_LIMITS;
	const style = resolveStyle(opts.style, model.kind);
	const warnings = new WarningSink();
	const container = opts.container ?? "section";
	const layout = opts.layout ?? layoutGraphDiagram(model.graph, style, estimateSizer, {
		limits,
		probes: opts.probes ?? OPTIMISTIC_PROBES,
		container,
		hasTitle: container === "none" && !!model.title,
		warnings,
		entityStyle: opts.entityStyle,
	});
	const loaded = new Set<FontKey>(FONT_KEYS.filter((k) => !(opts.fontFailures ?? []).includes(k)));
	const { plan, info } = buildGraphPlan(
		{
			diagramId: opts.diagramId ?? TEST_DIAGRAM_ID,
			revision: 1,
			kind: model.kind,
			title: model.title,
			container,
			style,
			placement: opts.placement ?? { mode: "auto-viewport", origin: { x: 1000, y: 2000 }, movedToAvoidOverlap: false },
			fonts: resolveEffectiveFonts(loaded).fonts,
			caps: opts.caps ?? { ...DEFAULT_CAPABILITIES },
			view: opts.view ?? { zoom: true, select: false },
			options: { container },
			source: model.source,
			limits,
			warnings,
			createdAt: "2026-11-27T00:00:00.000Z",
			updatedAt: "2026-11-27T00:00:00.000Z",
			serverVersion: "test",
		},
		model.graph,
		layout,
	);
	return { model, layout, plan, info, style, warnings };
}

export type BuildResult = Record<string, any>;

export async function buildOn(fake: FakeFigJam, plan: DiagramPlan): Promise<BuildResult> {
	return (await fake.run(buildScript(plan))) as BuildResult;
}

/** COMMON's computeEdits over a diagram's genuine set, exactly as measure and read will run it. */
export async function editsOn(fake: FakeFigJam, diagramId: string, revision = 1, rootId: string | null = null): Promise<Record<string, any>> {
	const code =
		"const P = JSON.parse(" +
		scriptLiteral({ diagramId, revision, rootId }) +
		");\nconst NS = 'figmaconsole';\n" +
		COMMON +
		`
const root = P.rootId ? await figma.getNodeByIdAsync(P.rootId) : null;
let meta = null;
const metaNode = root || figma.currentPage.findAll(function (n) { return n.getSharedPluginData(NS, 'dgmMeta') !== ''; })[0];
if (metaNode) meta = JSON.parse(metaNode.getSharedPluginData(NS, 'dgmMeta'));
const scope = diagramScope(P.diagramId, P.revision, root);
const edits = computeEdits(scope, meta);
return { edits: edits, hash: hash32(canonEdits(edits)), genuine: scope.genuine.length, stale: scope.stale.length, copies: scope.copies.length };
`;
	return (await fake.run(code)) as Record<string, any>;
}

export function idsOf(result: BuildResult): Map<string, string> {
	return new Map<string, string>(result.ids as Array<[string, string]>);
}

export type DrawingModel = SequenceDiagramModel | GanttDiagramModel;

export function drawingModel(source: string, limits: DiagramLimits = LOCAL_LIMITS): DrawingModel {
	const m = parseMermaid(source, limits);
	if (m.kind !== "sequence" && m.kind !== "gantt") throw new Error("not a sequence or gantt diagram");
	return m;
}

export interface DrawingPlanOptions extends Omit<PlanOptions, "layout" | "entityStyle" | "probes"> {
	mirror?: boolean;
	todayMs?: number;
	showDependencies?: boolean;
	pixelsPerDay?: number;
}

/** Layout + plan for a sequence or gantt model, the way the pipeline builds them (estimated sizes). */
export function drawingPlanFor(model: DrawingModel, opts: DrawingPlanOptions = {}): { model: DrawingModel; drawing: Drawing; plan: DiagramPlan; info: PlanInfo; warnings: WarningSink } {
	const limits = opts.limits ?? LOCAL_LIMITS;
	const style = resolveStyle(opts.style, model.kind);
	const warnings = new WarningSink();
	const container = opts.container ?? "section";
	const hasTitle = container === "none" && !!model.title;
	const drawing: Drawing =
		model.kind === "sequence"
			? layoutSequence(model.seq, style, estimateSizer, { mirror: opts.mirror, container, hasTitle, warnings })
			: layoutGantt(model.gantt, style, estimateSizer, {
					limits,
					container,
					hasTitle,
					warnings,
					todayMs: opts.todayMs ?? Date.UTC(2024, 0, 20),
					showDependencies: opts.showDependencies ?? true,
					pixelsPerDay: opts.pixelsPerDay,
				});
	const loaded = new Set<FontKey>(FONT_KEYS.filter((k) => !(opts.fontFailures ?? []).includes(k)));
	const { plan, info } = buildDrawingPlan(
		{
			diagramId: opts.diagramId ?? TEST_DIAGRAM_ID,
			revision: 1,
			kind: model.kind,
			title: model.title,
			container,
			style,
			placement: opts.placement ?? { mode: "auto-viewport", origin: { x: 1000, y: 2000 }, movedToAvoidOverlap: false },
			fonts: resolveEffectiveFonts(loaded).fonts,
			caps: opts.caps ?? { ...DEFAULT_CAPABILITIES },
			view: opts.view ?? { zoom: true, select: false },
			options: { container },
			source: model.source,
			limits,
			warnings,
			createdAt: "2026-11-27T00:00:00.000Z",
			updatedAt: "2026-11-27T00:00:00.000Z",
			serverVersion: "test",
		},
		drawing,
	);
	return { model, drawing, plan, info, warnings };
}

export function drawingFixture(name: string): DrawingModel {
	return drawingModel(fixture(name));
}
