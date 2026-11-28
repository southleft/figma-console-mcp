/**
 * runDiagramPipeline(): parse → measure → layout → plan → build → finalize
 * (spec §5.5), shared by figjam_generate_diagram and figjam_replace_diagram
 * (runReplacePipeline adds the survey, the stored-source and option
 * inheritance, and the edit gate). runReadPipeline serves figjam_read_diagram.
 *
 * This module and diagram-tools.ts are the only diagram modules that talk to
 * the Desktop Bridge. It stays Worker-safe (no node: imports, no process): the
 * logger, clock and connector are injected.
 *
 * Bridge results are untrusted shapes (any plugin could answer), so every
 * script result is parsed with zod before use, and the EXECUTE_CODE envelope
 * is always unwrapped through `.result`.
 */

import { z } from "zod";
import { parseDgmMeta, parseReadRecords, storedSourceView, type DgmMeta, type StoredOptions } from "./board-data.js";
import { bridgeError } from "./bridge-errors.js";
import { DiagramError, PLUGIN_CURRENT_HINT, WARNING_LEVELS, WarningSink, type Warning, type WarningCode } from "./errors.js";
import { FONT_KEYS, resolveEffectiveFonts, type EffectiveFonts, type FontKey } from "./fonts.js";
import { DIAGRAM_ID_RE, edgeKey, groupKey, newDiagramId, nodeKey, nullProtoRecord, parseKey, sourceHash, utf8Bytes } from "./ids.js";
import { graphFromJson } from "./json-graph.js";
import { checkDensity } from "./layout/density.js";
import type { LayoutEngine } from "./layout/graph-layout.js";
import { correctLayoutRoutes } from "./layout/graph-layout.js";
import { layoutGraphDiagram, layoutGraphDiagramWithSizes, type GraphDiagramLayout, type GraphDiagramLayoutOptions } from "./layout/index.js";
import { place, type BoardSurvey, type Placement, type PlacementArg, type ReplaceTarget, type SurveyTarget } from "./layout/placement.js";
import { ROUTE_PARAMS } from "./layout/routes.js";
import type { Drawing } from "./layout/drawing.js";
import { layoutGantt, type GanttLayout } from "./layout/gantt-layout.js";
import { layoutSequence } from "./layout/sequence-layout.js";
import { estimateSizer, metricsSizer, type TextSizer } from "./layout/text-requests.js";
import { OPTIMISTIC_PROBES, rectsOverlap, type LayoutProbes, type Point, type Rect, type Size } from "./layout/types.js";
import { CLOUD_LIMITS, LOCAL_LIMITS, checkLabelLength, checkModelLimits, limitsFor, type DiagramLimits } from "./limits.js";
import { batchTexts, collectTexts, measureTimeoutMs, toMeasureText, toMetrics, type CollectOptions } from "./measure.js";
import { parseMermaid } from "./mermaid/index.js";
import { ganttTasks } from "./mermaid/gantt.js";
import {
	isGraphDiagram,
	type DiagramModel,
	type Direction,
	type GanttDiagramModel,
	type GraphDiagramModel,
	type GraphModel,
	type SequenceDiagramModel,
} from "./model.js";
import {
	buildDrawingPlan,
	buildGraphPlan,
	checkCodeBytes,
	contentBox,
	DEFAULT_CAPABILITIES,
	defaultDiagramName,
	drawingContentBox,
	type BuildCapabilities,
	type DiagramPlan,
	type PlanContext,
	type PlanInfo,
	type ReplacePlan,
} from "./plan.js";
import {
	buildScript,
	buildTimeoutMs,
	finalizeScript,
	finalizeTimeoutMs,
	measurePayload,
	measureScript,
	readScript,
	readTimeoutMs,
	replaceSurveyPayload,
	type FinalizePayload,
	type ReadPayload,
} from "./plugin-scripts.js";
import { FIGMA_NODE_ID, graphSchema, type GraphInput, type StyleOptions } from "./schemas.js";
import { FIXED_SIZES } from "./shape-metrics.js";
import { resolveStyle, type ResolvedStyle } from "./style.js";
import { connectorRouteFromSvg } from "./svg-path.js";
import { boardGraph, generatedGraph, serialize, type ReverseOutput } from "./to-mermaid.js";

// ---------------------------------------------------------------------------
// Dependencies and arguments
// ---------------------------------------------------------------------------

/** The part of the Desktop Bridge connector diagrams use. */
export interface DiagramConnector {
	executeCodeViaUI(code: string, timeoutMs?: number, fileKey?: string): Promise<unknown>;
}

/** Structured logger (pino-compatible). Only counts, codes, stages and timings are ever passed. */
export interface DiagramLog {
	info(obj: Record<string, unknown>, msg?: string): void;
	warn(obj: Record<string, unknown>, msg?: string): void;
}

export interface PipelineDeps {
	getDesktopConnector: () => Promise<DiagramConnector>;
	isRemoteMode?: boolean;
	clock?: () => number;
	probeCache?: ProbeCache;
	getServerVersion?: () => string;
	log?: DiagramLog;
	newDiagramId?: () => string;
	/** Layout engine override (tests). */
	engine?: LayoutEngine;
	/**
	 * State that lives as long as one tool registration (one server, one Cloud
	 * session): the file key the last measure reported, so a call without fileKey
	 * can still use the probe cache. Connectors are built per call, so this can't
	 * hang off the connector.
	 */
	session?: DiagramSession;
}

export interface DiagramSession {
	lastFileKey?: string;
}

export interface DiagramArgs {
	mermaid?: string;
	graph?: GraphInput;
	title?: string;
	direction?: "TB" | "TD" | "BT" | "LR" | "RL";
	container?: "section" | "none";
	style?: StyleOptions;
	sequence?: { mirrorParticipants?: boolean };
	gantt?: { showDependencies?: boolean; today?: string; pixelsPerDay?: number };
	er?: { entityStyle?: "table" | "shape" };
	zoomToFit?: boolean;
	select?: boolean;
	dryRun?: boolean;
	fileKey?: string;
	placement?: { x?: number; y?: number; nearNodeId?: string; insideSectionId?: string };
}

/** Graph-like kinds (dagre, or the grid for architecture); sequence and gantt run through runDrawingPipeline. */
const GRAPH_LAYOUT_KINDS: ReadonlySet<string> = new Set(["flowchart", "state", "er", "graph", "architecture"]);

export const RESULT_ID_CAP = 500;

// ---------------------------------------------------------------------------
// Probe cache (§14.2): per file key, 30-minute TTL, at most 50 files
// ---------------------------------------------------------------------------

/** Everything the measure pass probes; LayoutProbes is the part layout reads. */
export interface ScriptProbes extends LayoutProbes {
	floatingSpace: "absolute" | "parent";
	defaultConnectorWeight: number | null;
	defaultDash?: number[] | null;
	connectToText?: { shape: boolean; text: boolean };
	createRectangle?: boolean;
	createLine?: boolean;
	tableDefaultFont?: { family: string; style: string } | null;
}

export class ProbeCache {
	private readonly entries = new Map<string, { probes: ScriptProbes; at: number }>();

	constructor(
		private readonly ttlMs = 30 * 60 * 1000,
		private readonly max = 50,
		private readonly now: () => number = () => Date.now(),
	) {}

	get(fileKey: string): ScriptProbes | undefined {
		const e = this.entries.get(fileKey);
		if (!e) return undefined;
		if (this.now() - e.at > this.ttlMs) {
			this.entries.delete(fileKey);
			return undefined;
		}
		return e.probes;
	}

	set(fileKey: string, probes: ScriptProbes): void {
		this.entries.delete(fileKey);
		this.entries.set(fileKey, { probes, at: this.now() });
		// Maps iterate in insertion order, so the first key is the oldest.
		while (this.entries.size > this.max) {
			const oldest = this.entries.keys().next().value as string;
			this.entries.delete(oldest);
		}
	}

	delete(fileKey: string): void {
		this.entries.delete(fileKey);
	}

	get size(): number {
		return this.entries.size;
	}
}

export const defaultProbeCache = new ProbeCache();

// ---------------------------------------------------------------------------
// Script result schemas (bounded; anything else is a bridge error)
// ---------------------------------------------------------------------------

const rect4 = z.tuple([z.number(), z.number(), z.number(), z.number()]);
/** An element key in a script result: the plan never makes one longer (checkElementTags), and readTag drops longer ones. */
const KEY = z.string().max(LOCAL_LIMITS.MAX_KEY_CHARS);
const fontNameSchema = z.object({ family: z.string().max(200), style: z.string().max(200) });
const fontsSchema = z.object({ medium: fontNameSchema, bold: fontNameSchema, italic: fontNameSchema, boldItalic: fontNameSchema, regular: fontNameSchema });

const probesSchema = z.object({
	connectToSection: z.object({ auto: z.boolean(), side: z.boolean() }),
	connectToTable: z.object({ auto: z.boolean(), side: z.boolean() }),
	connectToText: z.object({ shape: z.boolean(), text: z.boolean() }).optional(),
	connectToGroupChild: z.boolean(),
	curvedSideMagnets: z.boolean(),
	selfLoop: z.boolean(),
	createRectangle: z.boolean().optional(),
	createLine: z.boolean().optional(),
	floatingSpace: z.enum(["absolute", "parent"]),
	defaultConnectorWeight: z.number().min(0).max(100).nullable(),
	defaultDash: z.array(z.number()).max(8).nullable().optional(),
	tableMetrics: z.object({ rowHeight: z.number().positive().max(2_000), lineHeight: z.number().positive().max(2_000) }).nullable(),
	tableDefaultFont: fontNameSchema.nullable().optional(),
});

const targetSchema = z.object({
	id: z.string().max(64),
	found: z.boolean(),
	type: z.string().max(40).optional(),
	onPage: z.boolean().optional(),
	pageName: z.string().max(500).nullable().optional(),
	rect: rect4.nullable().optional(),
	children: z.array(rect4).max(3_000).optional(),
});

const surveySchema = z.object({
	viewport: rect4,
	items: z.array(rect4).max(3_000),
	truncated: z.boolean(),
	near: targetSchema.nullable().optional(),
	inside: targetSchema.nullable().optional(),
});

const failSchema = z.object({
	ok: z.literal(false),
	code: z.string().max(40),
	editorType: z.string().max(40).optional(),
	fileName: z.string().max(500).optional(),
	stage: z.string().max(40).optional(),
	key: KEY.nullable().optional(),
	message: z.string().max(600).optional(),
	rolledBack: z.boolean().optional(),
	createdBeforeFailure: z.number().optional(),
});

const measureOkSchema = z.object({
	ok: z.literal(true),
	fileName: z.string().max(500).optional(),
	pageName: z.string().max(500).optional(),
	pageId: z.string().max(64).optional(),
	fileKey: z.string().max(200).nullable().optional(),
	fonts: fontsSchema.nullable(),
	fontFallbacks: z.array(z.string().max(32)).max(10).optional(),
	metrics: z.array(z.tuple([z.number(), z.number()]).nullable()).max(LOCAL_LIMITS.MEASURE_BATCH_TEXTS),
	measureFailures: z.number().optional(),
	probes: probesSchema.nullable().optional(),
	survey: surveySchema.nullable().optional(),
});

const warningSchema = z.object({
	code: z.string().max(40),
	count: z.number().min(0).max(1_000_000),
	examples: z.array(KEY).max(10),
	details: z.record(z.string().max(20), z.number()).nullable().optional(),
});

const buildOkSchema = z.object({
	ok: z.literal(true),
	finalized: z.boolean(),
	rootId: z.string().max(64).nullable(),
	anchorId: z.string().max(64).nullable().optional(),
	containerAbs: z.tuple([z.number(), z.number()]),
	ids: z.array(z.tuple([KEY, z.string().max(64)])).max(LOCAL_LIMITS.MAX_PLANNED_NODES + 1),
	sizes: z.array(z.tuple([KEY, z.number(), z.number()])).max(LOCAL_LIMITS.MAX_PLANNED_NODES),
	drift: z.array(KEY).max(LOCAL_LIMITS.MAX_PLANNED_NODES),
	routes: z
		.array(
			z.object({
				key: KEY,
				svg: z.string().max(LOCAL_LIMITS.MAX_ROUTE_SVG_BYTES),
				box: rect4.nullable(),
				render: rect4.nullable(),
				weight: z.number().min(0).max(1_000).nullable().optional(),
				color: z.string().max(16).nullable().optional(),
			}),
		)
		.max(LOCAL_LIMITS.MAX_ROUTE_CHECKS),
	geometry: z.array(z.tuple([KEY, z.number(), z.number(), z.number(), z.number()])).max(3_000),
	bounds: rect4.nullable(),
	counts: z.object({
		shapes: z.number(),
		connectors: z.number(),
		sections: z.number(),
		tables: z.number(),
		texts: z.number(),
		stickies: z.number(),
		other: z.number(),
		total: z.number(),
	}),
	warnings: z.array(warningSchema).max(50),
	fontFallback: z.array(z.string().max(32)).max(10),
	topIds: z.array(z.string().max(64)).max(LOCAL_LIMITS.MAX_PLANNED_NODES + 1),
	replaced: z
		.object({
			previousRootNodeId: z.string().max(64).nullable(),
			removedNodes: z.number().int().min(0),
			staleRemoved: z.number().int().min(0),
			keptUserNodes: z.array(z.string().max(64)).max(200),
			keptUserNodeCount: z.number().int().min(0),
			reattachedConnectors: z.number().int().min(0),
			floatingConnectors: z.number().int().min(0),
			rootGrown: z.boolean(),
			rootSize: z.tuple([z.number(), z.number()]).nullable(),
			incomplete: z.boolean(),
			remaining: z.number().int().min(0),
		})
		.nullable()
		.optional(),
});

const finalizeOkSchema = z.object({
	ok: z.literal(true),
	moved: z.number(),
	resized: z.number(),
	reattached: z.number(),
	failed: z.number(),
});

type MeasureOk = z.infer<typeof measureOkSchema>;
type BuildOk = z.infer<typeof buildOkSchema>;
type ScriptFailure = z.infer<typeof failSchema>;

/** Finalize refused to run (a different board is active): it changed nothing, and the warning says why. */
function finalizeRefused(f: ScriptFailure): DiagramError {
	return f.code === "TARGET_CHANGED" ? new DiagramError({ code: "TARGET_CHANGED", message: "The active board changed before the final adjustment pass." }) : unexpected("finalize");
}

function unexpected(what: string): DiagramError {
	return new DiagramError({
		code: "BRIDGE_ERROR",
		message: `The Figma plugin returned an unexpected ${what} result.`,
		hint: PLUGIN_CURRENT_HINT,
	});
}

/**
 * The build answered ok:true, so the diagram is on the board, but its result
 * couldn't be read. Never reported as retryable: calling generate again would
 * draw a second copy.
 */
function unreadableBuild(diagramId: string, isReplace: boolean): DiagramError {
	return new DiagramError({
		code: "BRIDGE_ERROR",
		message: `The diagram was drawn on the board (diagramId ${diagramId}), but the Figma plugin's answer couldn't be read, so its node ids aren't known.`,
		hint: `Don't call ${isReplace ? "figjam_replace_diagram" : "figjam_generate_diagram"} again, or it's drawn twice. figjam_read_diagram({ diagramId: "${diagramId}" }) shows what's on the board; figjam_replace_diagram changes it.`,
		rolledBack: false,
		details: { diagramId, built: true },
	});
}

function parseResult<T>(
	raw: unknown,
	ok: z.ZodType<T>,
	what: string,
	onOkMismatch?: () => DiagramError,
): { ok: true; value: T } | { ok: false; value: ScriptFailure } {
	if (raw && typeof raw === "object" && (raw as { ok?: unknown }).ok === false) {
		const f = failSchema.safeParse(raw);
		if (f.success) return { ok: false, value: f.data };
		throw unexpected(what);
	}
	const r = ok.safeParse(raw);
	if (!r.success) {
		if (onOkMismatch && raw && typeof raw === "object" && (raw as { ok?: unknown }).ok === true) throw onOkMismatch();
		throw unexpected(what);
	}
	return { ok: true, value: r.data };
}

// ---------------------------------------------------------------------------
// Bridge
// ---------------------------------------------------------------------------

/**
 * Runs one script and unwraps the EXECUTE_CODE envelope (`{ success, result, error }`).
 * `mutating` marks the build: a connection lost after the command was sent then
 * reports an unknown outcome instead of a plain bridge error.
 */
export async function runScript(connector: DiagramConnector, code: string, timeoutMs: number, fileKey: string | undefined, mutating = false): Promise<unknown> {
	let env: unknown;
	try {
		env = fileKey === undefined ? await connector.executeCodeViaUI(code, timeoutMs) : await connector.executeCodeViaUI(code, timeoutMs, fileKey);
	} catch (err) {
		throw bridgeError(err, { mutating });
	}
	if (!env || typeof env !== "object" || (env as { success?: unknown }).success !== true) throw bridgeError(env, { mutating });
	return (env as { result?: unknown }).result;
}

const EDITOR_NAMES: Readonly<Record<string, string>> = { figma: "Figma Design", dev: "Dev Mode", slides: "Figma Slides", buzz: "Figma Buzz" };

function notFigJam(f: ScriptFailure, isRemoteMode: boolean): DiagramError {
	const editor = f.editorType ?? "non-FigJam";
	const label = Object.prototype.hasOwnProperty.call(EDITOR_NAMES, editor) ? EDITOR_NAMES[editor] : editor;
	const file = f.fileName ? `"${f.fileName}"` : "file";
	return new DiagramError({
		code: "NOT_FIGJAM",
		message: `figjam_generate_diagram draws on FigJam boards. The connected file ${file} is a ${label} file (editorType "${editor}"). Open a FigJam board (figma.com/board/…), run the Desktop Bridge plugin in it, and call again.`,
		hint: isRemoteMode
			? "Open a FigJam board and pair the Desktop Bridge plugin in it."
			: "figma_list_open_files shows connected files; pass fileKey to target a board that isn't active.",
		details: { editorType: editor },
	});
}

const KNOWN_FAILURE_CODES: ReadonlySet<string> = new Set(["NOT_FIGJAM", "TIMEOUT", "READ_ONLY", "BUILD_FAILED", "INVALID_INPUT", "EDITS_CHANGED"]);

function buildFailure(f: ScriptFailure, isRemoteMode: boolean, isReplace = false): DiagramError {
	if (f.code === "NOT_FIGJAM") return notFigJam(f, isRemoteMode);
	if (f.code === "TARGET_CHANGED") {
		const what = f.message === "page" ? "page" : "board";
		return new DiagramError({
			code: "TARGET_CHANGED",
			message: `The active FigJam ${what} changed between measuring and drawing, so nothing was drawn${isReplace ? " and the old diagram is untouched" : ""}.`,
			hint: isRemoteMode
				? "Stay on the board and page the diagram should go on, then call again."
				: "Stay on the board and page the diagram should go on (or pass fileKey, or lock the target with figma_navigate), then call again.",
			rolledBack: true,
			details: { stage: f.stage ?? null, changed: what },
		});
	}
	const code = KNOWN_FAILURE_CODES.has(f.code) ? (f.code as "TIMEOUT" | "READ_ONLY" | "BUILD_FAILED" | "INVALID_INPUT" | "EDITS_CHANGED") : "BUILD_FAILED";
	const rolledBack = f.rolledBack === true;
	const details = { stage: f.stage ?? null, elementKey: f.key ?? null, pluginMessage: f.message ?? null, createdBeforeFailure: f.createdBeforeFailure ?? 0 };
	switch (code) {
		case "TIMEOUT":
			return new DiagramError({
				code,
				message: isReplace
					? "The replacement ran out of time in Figma before it started removing the old diagram, so it was rolled back."
					: "The diagram build ran out of time in Figma and was rolled back.",
				hint: isReplace ? "Nothing was left on the board and the old diagram is untouched; split the diagram." : "Nothing was left on the board; split the diagram.",
				rolledBack,
				details,
			});
		case "READ_ONLY":
			return new DiagramError({ code, message: "Figma refused the edit: this board is read-only for you.", rolledBack, details });
		case "INVALID_INPUT":
			return new DiagramError({ code, message: f.message ?? "The placement target is no longer valid.", rolledBack, details });
		case "EDITS_CHANGED":
			return new DiagramError({ code, message: "The diagram changed while you were confirming, so nothing was replaced.", rolledBack, details });
		default:
			return new DiagramError({
				code: "BUILD_FAILED",
				message: `Building the diagram failed in Figma (stage ${f.stage ?? "unknown"}) and everything it created was removed.`,
				hint: isReplace ? "Nothing was left on the board and the old diagram is untouched." : undefined,
				rolledBack,
				details,
			});
	}
}

// ---------------------------------------------------------------------------
// Validation and parsing (§5.3, §5.5 steps 2–5)
// ---------------------------------------------------------------------------

function invalid(message: string, hint?: string): DiagramError {
	return new DiagramError({ code: "INVALID_INPUT", message, hint });
}

/** Static rules beyond zod; returns a copy with node ids normalized ("12-34" → "12:34"). */
export function validateGenerateArgs(args: DiagramArgs): DiagramArgs {
	const hasMermaid = typeof args.mermaid === "string";
	const hasGraph = args.graph !== undefined;
	if (hasMermaid && hasGraph) throw invalid("Pass either mermaid or graph, not both.");
	if (!hasMermaid && !hasGraph) throw invalid("Pass mermaid or graph.");
	const out: DiagramArgs = { ...args };
	if (args.placement) {
		const p = { ...args.placement };
		const hasX = p.x !== undefined;
		const hasY = p.y !== undefined;
		if (hasX !== hasY) throw invalid("placement needs both x and y, or neither.");
		const modes = (hasX ? 1 : 0) + (p.nearNodeId !== undefined ? 1 : 0) + (p.insideSectionId !== undefined ? 1 : 0);
		if (modes > 1) throw invalid("Use one placement: x/y, nearNodeId or insideSectionId.");
		for (const k of ["nearNodeId", "insideSectionId"] as const) {
			const v = p[k];
			if (v === undefined) continue;
			if (!FIGMA_NODE_ID.test(v)) throw invalid(`placement.${k} must be a Figma node id like 12:34.`);
			p[k] = v.replace("-", ":");
		}
		out.placement = p;
	}
	return out;
}

function parseSource(args: DiagramArgs, limits: DiagramLimits): DiagramModel {
	const arrowhead = args.style?.arrowhead;
	if (typeof args.mermaid === "string") return parseMermaid(args.mermaid, limits, { arrowhead });
	return graphFromJson(args.graph as GraphInput, limits, { arrowhead });
}

function normDirection(d: DiagramArgs["direction"]): Direction | undefined {
	if (d === undefined) return undefined;
	return d === "TD" ? "TB" : d;
}

/** args.title and args.direction win over the source's (§5.5 step 5). */
export function applyOverrides(model: DiagramModel, args: Pick<DiagramArgs, "title" | "direction">, limits: DiagramLimits): void {
	if (args.title !== undefined) {
		checkLabelLength(limits, args.title, limits.MAX_TITLE, "title");
		if (args.title === "") delete model.title;
		else model.title = args.title;
	}
	const dir = normDirection(args.direction);
	if (dir && isGraphDiagram(model)) {
		model.graph.direction = dir;
		model.graph.directionExplicit = true;
	}
	checkModelLimits(model, limits);
}

/** dgmMeta.options: the arguments as given (not resolved values), so a replace can inherit them. */
export function storedOptions(args: DiagramArgs): StoredOptions {
	const o: StoredOptions = { container: args.container ?? "section" };
	if (args.title !== undefined) o.title = args.title;
	if (args.direction !== undefined) o.direction = args.direction;
	if (args.style !== undefined) o.style = { ...args.style };
	if (args.sequence !== undefined) o.sequence = { ...args.sequence };
	if (args.gantt !== undefined) o.gantt = { ...args.gantt };
	if (args.er !== undefined) o.er = { ...args.er };
	return o;
}

function graphModelOf(model: DiagramModel): GraphDiagramModel {
	if (!isGraphDiagram(model) || !GRAPH_LAYOUT_KINDS.has(model.kind)) {
		throw new DiagramError({
			code: "UNSUPPORTED_DIAGRAM_TYPE",
			message: `${model.kind} diagrams aren't graph diagrams.`,
		});
	}
	return model;
}

// ---------------------------------------------------------------------------
// Result helpers
// ---------------------------------------------------------------------------

function addScriptWarnings(sink: WarningSink, list: ReadonlyArray<z.infer<typeof warningSchema>>): void {
	for (const w of list) {
		if (!Object.prototype.hasOwnProperty.call(WARNING_LEVELS, w.code)) continue;
		const code = w.code as WarningCode;
		const details = w.details ? remapDetails(code, w.details) : undefined;
		if (w.examples.length === 0) {
			sink.add(code, { count: w.count, details });
			continue;
		}
		w.examples.forEach((ex, i) => sink.add(code, { example: ex, count: i === 0 ? w.count : 0, details: i === 0 ? details : undefined }));
	}
}

/** ENDPOINT_FALLBACK levels as the result names them. */
function remapDetails(code: WarningCode, d: Record<string, number>): Record<string, number> {
	const out: Record<string, number> = Object.create(null) as Record<string, number>;
	const names: Record<string, string> = code === "ENDPOINT_FALLBACK" ? { auto: "auto", node: "fallbackNode", floating: "floating" } : {};
	for (const [k, v] of Object.entries(d)) {
		const name = Object.prototype.hasOwnProperty.call(names, k) ? names[k] : k;
		if (Number.isFinite(v)) out[name] = v;
	}
	return out;
}

export function nextText(diagramId: string, sourceParam: "mermaid" | "graph", isRemoteMode: boolean): string {
	const call = `figjam_replace_diagram({ diagramId: "${diagramId}", ${sourceParam} })`;
	if (isRemoteMode) return `To change it, call ${call}. figjam_read_diagram({ diagramId }) reads it back.`;
	return `To change it, call ${call} by name (figma_call can't run it, because it deletes the old version; if your client doesn't list it, set FIGMA_TOOLSETS to include figjam and restart the client). figjam_read_diagram({ diagramId }) reads it back.`;
}

function toSurvey(s: z.infer<typeof surveySchema> | null | undefined): BoardSurvey {
	const r = (a: readonly number[]): Rect => ({ x: a[0], y: a[1], w: a[2], h: a[3] });
	const target = (t: z.infer<typeof targetSchema> | null | undefined): SurveyTarget | undefined => {
		if (!t) return undefined;
		const out: SurveyTarget = { id: t.id, found: t.found };
		if (t.onPage !== undefined) out.onPage = t.onPage;
		if (t.pageName) out.pageName = t.pageName;
		if (t.type) out.type = t.type;
		if (t.rect) out.rect = r(t.rect);
		if (t.children) out.children = t.children.map(r);
		return out;
	};
	if (!s) return { viewport: { x: 0, y: 0, w: 0, h: 0 }, items: [], truncated: false };
	const out: BoardSurvey = { viewport: r(s.viewport), items: s.items.map(r), truncated: s.truncated };
	const near = target(s.near);
	const inside = target(s.inside);
	if (near) out.near = near;
	if (inside) out.inside = inside;
	return out;
}

function layoutProbesOf(p: ScriptProbes): LayoutProbes {
	return {
		connectToSection: { ...p.connectToSection },
		connectToTable: { ...p.connectToTable },
		connectToGroupChild: p.connectToGroupChild,
		curvedSideMagnets: p.curvedSideMagnets,
		selfLoop: p.selfLoop,
		tableMetrics: p.tableMetrics ? { ...p.tableMetrics } : null,
	};
}

function capsOf(p: ScriptProbes | undefined): BuildCapabilities {
	if (!p) return { ...DEFAULT_CAPABILITIES };
	return {
		floatingSpace: p.floatingSpace,
		defaultConnectorWeight: p.defaultConnectorWeight ?? DEFAULT_CAPABILITIES.defaultConnectorWeight,
		connectToGroupChild: p.connectToGroupChild,
		createRectangle: p.createRectangle !== false,
		createLine: p.createLine !== false,
	};
}

function allFontsLoaded(): EffectiveFonts {
	return resolveEffectiveFonts(new Set<FontKey>(FONT_KEYS)).fonts;
}

const DRY_RUN_ID = "dgm_0000000000";
const SUMMARY_CAP = 200;

function clip(s: string, n = 120): string {
	return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

// ---------------------------------------------------------------------------
// Pass 1: measure (shared by every kind)
// ---------------------------------------------------------------------------

/** Architecture never calls dagre, so it has no layered size to budget. */
const GRID_DENSITY = Object.freeze({ layeredSize: 0, nodes: 0, edges: 0, dummies: 0, ranks: 0 });

interface MeasureInput {
	connector: DiagramConnector;
	model: DiagramModel;
	style: ResolvedStyle;
	limits: DiagramLimits;
	collectOpts: CollectOptions;
	args: DiagramArgs;
	deps: PipelineDeps;
	fileKey: string | undefined;
	isRemoteMode: boolean;
	warnings: WarningSink;
}

interface MeasureOutput {
	metrics: Map<string, Size>;
	/** The first batch's result (fonts, probes, survey, file key). */
	m: MeasureOk;
	/**
	 * The board every later pass must go to (Local Mode): the caller's fileKey, or
	 * the one the first measure ran in. Without it, a pass would follow whichever
	 * file became active meanwhile (websocket-server.ts moves the active file on
	 * selection and page changes).
	 */
	pinned: string | undefined;
	probes: ScriptProbes | undefined;
	layoutProbes: LayoutProbes;
	fonts: EffectiveFonts;
}

/**
 * Measures every text the layout will size, in batches (§12.1). The first
 * batch carries the probes (skipped when cached for this file) and the board
 * survey; a second round measures texts the probes changed (ER entities drawn
 * as shapes when FigJam refuses tables).
 */
async function measurePass(mi: MeasureInput): Promise<MeasureOutput> {
	const { connector, model, style, limits, collectOpts, args, deps, fileKey, isRemoteMode, warnings } = mi;
	const cache = deps.probeCache ?? defaultProbeCache;
	// A wrong hint is harmless: the script runs the probes unless the open file's key equals it.
	const hint = fileKey ?? deps.session?.lastFileKey;
	const cached = hint ? cache.get(hint) : undefined;
	const requests = collectTexts(model, style, limits, { ...collectOpts, probes: cached });
	const first = { probesFor: cached && hint ? hint : null, near: args.placement?.nearNodeId, inside: args.placement?.insideSectionId };
	const baseBytes = (isFirst: boolean) => utf8Bytes(measureScript(measurePayload([], isFirst ? first : null)));
	const batches = batchTexts(requests, limits, baseBytes);
	const metrics = new Map<string, Size>();
	let firstResult: MeasureOk | null = null;
	let pinned = fileKey;
	for (let i = 0; i < batches.length; i++) {
		const batch = batches[i];
		const payload = measurePayload(
			batch.map((r, k) => toMeasureText(r, k)),
			i === 0 ? first : null,
		);
		const raw = await runScript(connector, measureScript(payload), measureTimeoutMs(batch.length), pinned);
		const res = parseResult(raw, measureOkSchema, "measure");
		// The measure script fails only with NOT_FIGJAM; anything else isn't its result.
		if (!res.ok) throw res.value.code === "NOT_FIGJAM" ? notFigJam(res.value, isRemoteMode) : unexpected("measure");
		if (res.value.metrics.length !== batch.length) throw unexpected("measure");
		toMetrics(batch, res.value.metrics, metrics);
		if (i === 0) {
			firstResult = res.value;
			// Cloud pairs with one board and refuses per-file targeting, so only Local Mode pins.
			if (!isRemoteMode && pinned === undefined && typeof res.value.fileKey === "string") pinned = res.value.fileKey;
		}
	}
	const m = firstResult as MeasureOk;
	if (typeof m.fileKey === "string" && deps.session) deps.session.lastFileKey = m.fileKey;
	let probes: ScriptProbes | undefined = cached;
	if (m.probes) {
		probes = m.probes;
		if (typeof m.fileKey === "string") cache.set(m.fileKey, m.probes);
	}
	const layoutProbes = probes ? layoutProbesOf(probes) : OPTIMISTIC_PROBES;

	const extra = collectTexts(model, style, limits, { ...collectOpts, probes: layoutProbes }).filter((r) => !metrics.has(r.key));
	if (extra.length) {
		for (const batch of batchTexts(extra, limits, () => baseBytes(false))) {
			const raw = await runScript(connector, measureScript(measurePayload(batch.map((r, k) => toMeasureText(r, k)), null)), measureTimeoutMs(batch.length), pinned);
			const res = parseResult(raw, measureOkSchema, "measure");
			if (!res.ok) throw res.value.code === "NOT_FIGJAM" ? notFigJam(res.value, isRemoteMode) : unexpected("measure");
			toMetrics(batch, res.value.metrics, metrics);
		}
	}
	const fonts: EffectiveFonts = m.fonts ?? allFontsLoaded();
	for (const k of m.fontFallbacks ?? []) warnings.add("FONT_FALLBACK", { example: k });
	return { metrics, m, pinned, probes, layoutProbes, fonts };
}

/**
 * What the build checks before touching anything: the board the measure pass
 * ran in, and the page it surveyed (on a replace, the page the old diagram was
 * found on, so a page switch after the survey can't draw the new one elsewhere).
 */
function expectOf(m: MeasureOk, rc?: ReplaceContext): DiagramPlan["expect"] {
	const pageId = rc?.pageId ?? (typeof m.pageId === "string" ? m.pageId : null);
	return { fileKey: typeof m.fileKey === "string" ? m.fileKey : null, pageId };
}

// ---------------------------------------------------------------------------
// The pipeline
// ---------------------------------------------------------------------------

interface Stage {
	model: GraphDiagramModel;
	graph: GraphModel;
	style: ResolvedStyle;
	limits: DiagramLimits;
	container: "section" | "none";
	options: StoredOptions;
	layoutOpts: GraphDiagramLayoutOptions;
	warnings: WarningSink;
}

export async function runDiagramPipeline(rawArgs: DiagramArgs, deps: PipelineDeps): Promise<Record<string, unknown>> {
	const clock = deps.clock ?? (() => Date.now());
	const isRemoteMode = deps.isRemoteMode === true;
	const t0 = clock();
	const limits = limitsFor(isRemoteMode);
	const args = validateGenerateArgs(rawArgs);

	const parsed = parseSource(args, limits);
	applyOverrides(parsed, args, limits);
	return runFromModel(parsed, args, deps, { t0, limits, isRemoteMode, clock });
}

/** Everything after parsing, shared by generate and replace (`rc` is present on a replace). */
async function runFromModel(parsed: DiagramModel, args: DiagramArgs, deps: PipelineDeps, dc: DrawingContext, rc?: ReplaceContext): Promise<Record<string, unknown>> {
	const { t0, limits, isRemoteMode, clock } = dc;
	if (parsed.kind === "sequence" || parsed.kind === "gantt") return runDrawingPipeline(parsed, args, deps, dc, rc);
	const model = graphModelOf(parsed);
	const graph = model.graph;
	const style = resolveStyle(args.style, model.kind);
	const warnings = new WarningSink();
	warnings.merge(model.warnings);
	if (rc) warnings.merge(rc.warnings.toArray());
	// Density first: a graph dagre would take seconds on fails before anything else runs.
	// Architecture uses the grid layout, which never calls dagre, so no budget applies.
	const density = model.kind === "architecture" ? GRID_DENSITY : checkDensity(graph, limits);
	const container = args.container ?? "section";
	const tParse = clock();

	const st: Stage = {
		model,
		graph,
		style,
		limits,
		container,
		options: storedOptions(args),
		warnings,
		layoutOpts: {
			limits,
			container,
			hasTitle: container === "none" && !!model.title,
			entityStyle: args.er?.entityStyle,
			clock,
			engine: deps.engine,
		},
	};

	if (args.dryRun) return dryRun(st, density.layeredSize, t0, tParse, clock);

	const connector = rc ? rc.connector : await connect(deps);
	const fileKey = isRemoteMode ? undefined : args.fileKey;
	const cache = deps.probeCache ?? defaultProbeCache;

	// ---- Pass 1: measure (+ probes and survey on the first batch) ----
	const collectOpts = { entityStyle: args.er?.entityStyle, container, title: model.title };
	const mp = await measurePass({ connector, model, style, limits, collectOpts, args, deps, fileKey, isRemoteMode, warnings });
	const { metrics, m, probes, layoutProbes, fonts, pinned } = mp;
	const tMeasure = clock();

	// ---- Layout, placement, plan ----
	const layoutWarnings = new WarningSink();
	const L = layoutGraphDiagram(graph, style, metricsSizer(metrics), { ...st.layoutOpts, probes: layoutProbes, warnings: layoutWarnings });
	warnings.merge(layoutWarnings.toArray());
	const survey = toSurvey(m.survey);
	// With container none only the content is drawn, so that is what needs room.
	const box = container === "none" ? contentBox(L, model.title) : null;
	const size = box ? { w: box.w, h: box.h } : L.size;
	const placement = place(size, survey, args.placement as PlacementArg | undefined, rc?.target, warnings);
	if (rc) replaceOverlaps(size, survey, rc, warnings);
	const diagramId = rc ? rc.diagramId : (deps.newDiagramId ?? newDiagramId)();
	const nowIso = new Date(clock()).toISOString();
	const caps = capsOf(probes);
	const { plan, info } = buildGraphPlan(
		{
			diagramId,
			revision: rc ? rc.revision : 1,
			tool: rc ? "figjam_replace_diagram" : "figjam_generate_diagram",
			replace: rc?.plan,
			kind: model.kind,
			title: model.title,
			container,
			style,
			placement,
			fonts,
			caps,
			view: { zoom: args.zoomToFit !== false, select: args.select === true },
			options: st.options,
			source: model.source,
			limits,
			warnings,
			createdAt: rc?.createdAt ?? nowIso,
			updatedAt: nowIso,
			serverVersion: deps.getServerVersion ? deps.getServerVersion() : "unknown",
		},
		graph,
		L,
	);
	plan.expect = expectOf(m, rc);
	const code = buildScript(plan);
	checkCodeBytes(code, limits);
	const tLayout = clock();

	// ---- Pass 2: build ----
	const rawBuild = await runScript(connector, code, buildTimeoutMs(plan), pinned, true);
	const built = parseResult(rawBuild, buildOkSchema, "build", () => unreadableBuild(diagramId, rc !== undefined));
	if (!built.ok) {
		if (built.value.code === "BUILD_FAILED" && typeof m.fileKey === "string") cache.delete(m.fileKey);
		throw buildFailure(built.value, isRemoteMode, rc !== undefined);
	}
	const b = built.value;
	addScriptWarnings(warnings, b.warnings);
	const ids = new Map<string, string>(b.ids);
	const tBuild = clock();

	// ---- Pass 3: finalize (drift and/or route corrections) ----
	let passes = 2;
	let routeCorrections = 0;
	if (!b.finalized) {
		passes = 3;
		const fin = planFinalize({ st, L, plan, info, b, ids, probes: layoutProbes, warnings, expectFileKey: plan.expect?.fileKey ?? null });
		routeCorrections = fin.routeCorrections;
		try {
			const raw = await runScript(connector, finalizeScript(fin.payload), finalizeTimeoutMs(fin.payload), pinned);
			const res = parseResult(raw, finalizeOkSchema, "finalize");
			if (!res.ok) throw finalizeRefused(res.value);
			if (fin.adjusted > 0) warnings.add("SIZE_DRIFT", { count: fin.adjusted, example: `${fin.adjusted} node${fin.adjusted === 1 ? "" : "s"}` });
			// A partial finalize isn't reported as a full one.
			if (res.value.failed > 0) {
				warnings.add("FINALIZE_FAILED", { example: `${res.value.failed} of ${fin.payload.moves.length + fin.payload.resizes.length + fin.payload.reattach.length} adjustments not applied` });
				routeCorrections = Math.min(routeCorrections, res.value.reattached);
			}
		} catch (err) {
			// The diagram is complete; only the adjustment pass failed.
			const codeName = err instanceof DiagramError ? err.code : "BRIDGE_ERROR";
			warnings.add("FINALIZE_FAILED", { example: codeName });
			routeCorrections = 0;
		}
	}
	const tEnd = clock();

	const result = buildResult({
		model,
		graph,
		diagramId,
		b,
		ids,
		placement,
		L,
		layeredSize: density.layeredSize,
		passes,
		routeCorrections,
		warnings,
		isRemoteMode,
		sourceParam: typeof args.mermaid === "string" ? "mermaid" : "graph",
		timing: {
			parse: tParse - t0,
			measure: tMeasure - tParse,
			layout: tLayout - tMeasure,
			build: tBuild - tLayout,
			finalize: tEnd - tBuild,
			total: tEnd - t0,
		},
	});
	if (rc) result.replaced = replacedResult(rc, b.replaced ?? null);
	deps.log?.info(
		{
			kind: model.kind,
			nodes: graph.nodes.length,
			edges: graph.edges.length,
			groups: graph.groups.length,
			layeredSize: density.layeredSize,
			passes,
			figjamNodes: b.counts.total,
			timingMs: result.timingMs,
			replace: rc !== undefined,
		},
		rc ? "diagram replaced" : "diagram generated",
	);
	return result;
}

// ---------------------------------------------------------------------------
// dryRun (§5.4): estimated sizes, no connection
// ---------------------------------------------------------------------------

function dryRun(st: Stage, layeredSize: number, t0: number, tParse: number, clock: () => number): Record<string, unknown> {
	const { graph, model, style, limits, warnings } = st;
	const layoutWarnings = new WarningSink();
	const L = layoutGraphDiagram(graph, style, estimateSizer, { ...st.layoutOpts, probes: OPTIMISTIC_PROBES, warnings: layoutWarnings });
	warnings.merge(layoutWarnings.toArray());
	const placement: Placement = { mode: "auto-viewport", origin: { x: 0, y: 0 }, movedToAvoidOverlap: false };
	const nowIso = new Date(clock()).toISOString();
	const { plan, info } = buildGraphPlan(
		{
			diagramId: DRY_RUN_ID,
			revision: 1,
			kind: model.kind,
			title: model.title,
			container: st.container,
			style,
			placement,
			fonts: allFontsLoaded(),
			caps: { ...DEFAULT_CAPABILITIES },
			view: { zoom: false, select: false },
			options: st.options,
			source: model.source,
			limits,
			warnings,
			createdAt: nowIso,
			updatedAt: nowIso,
			serverVersion: "dry-run",
		},
		graph,
		L,
	);
	checkCodeBytes(buildScript(plan), limits);
	const tEnd = clock();
	const nodes = graph.nodes.slice(0, SUMMARY_CAP).map((n) => {
		const o: Record<string, unknown> = { id: n.id, label: clip(n.label.text), shape: n.shape };
		if (n.group !== undefined) o.group = n.group;
		return o;
	});
	const edges = graph.edges.slice(0, SUMMARY_CAP).map((e) => {
		const o: Record<string, unknown> = { from: e.from, to: e.to, line: e.line, startCap: e.startCap, endCap: e.endCap };
		if (e.label) o.label = clip(e.label.text);
		return o;
	});
	const groups = graph.groups.slice(0, SUMMARY_CAP).map((g) => {
		const o: Record<string, unknown> = { id: g.id, label: clip(g.label.text) };
		if (g.parent !== undefined) o.parent = g.parent;
		return o;
	});
	const summary: Record<string, unknown> = { nodes, edges, groups };
	if (graph.nodes.length > SUMMARY_CAP || graph.edges.length > SUMMARY_CAP || graph.groups.length > SUMMARY_CAP) summary.truncated = true;
	const out: Record<string, unknown> = {
		success: true,
		dryRun: true,
		kind: model.kind,
		counts: { nodes: graph.nodes.length, edges: graph.edges.length, groups: graph.groups.length, plannedFigJamNodes: info.plannedNodes },
		estimatedSize: { width: L.size.w, height: L.size.h },
		layout: {
			engine: L.kind === "architecture" ? "grid" : "dagre",
			direction: graph.direction,
			fallback: L.fallback,
			layeredSize,
			routeOverlaps: L.routeOverlaps,
			densityBudget: {
				mode: limits.MODE,
				limit: limits.MAX_LAYERED_SIZE,
				fitsLocal: layeredSize <= LOCAL_LIMITS.MAX_LAYERED_SIZE,
				fitsCloud: layeredSize <= CLOUD_LIMITS.MAX_LAYERED_SIZE,
			},
		},
		warnings: warnings.toArray(),
		summary,
		timingMs: { parse: tParse - t0, layout: tEnd - tParse, total: tEnd - t0 },
	};
	if (model.title !== undefined) out.title = model.title;
	return out;
}

// ---------------------------------------------------------------------------
// Finalize planning (§5.5 step 21, §14.4)
// ---------------------------------------------------------------------------

interface FinalizeInput {
	st: Stage;
	L: GraphDiagramLayout;
	plan: DiagramPlan;
	info: PlanInfo;
	b: BuildOk;
	ids: ReadonlyMap<string, string>;
	probes: LayoutProbes;
	warnings: WarningSink;
	/** The board the build ran in (Local Mode). */
	expectFileKey?: string | null;
}

interface FinalizePlan {
	payload: FinalizePayload;
	routeCorrections: number;
	/** Nodes moved or resized for drift (SIZE_DRIFT count). */
	adjusted: number;
}

/** Diagram-space rect of a planned element in a layout (sections, shapes, tables, stickies, bullseye centers). */
function rectIn(L: GraphDiagramLayout, key: string): Rect | undefined {
	const k = parseKey(key);
	if (!k) return undefined;
	if (k.type === "node") return L.nodes.get(k.id);
	if (k.type === "group") return L.groups.get(k.id);
	if (k.type === "extra" && k.kind === "bullseye") {
		const outer = L.nodes.get(k.n);
		if (!outer) return undefined;
		const { w, h } = FIXED_SIZES.endBullseyeInner;
		return { x: Math.round(outer.x + (outer.w - w) / 2), y: Math.round(outer.y + (outer.h - h) / 2), w, h };
	}
	return undefined;
}

export function planFinalize(fi: FinalizeInput): FinalizePlan {
	const { st, L, plan, info, b, ids, warnings } = fi;
	const hasRoot = plan.root !== null;
	const shift = info.shift;
	const containerAbs = { x: b.containerAbs[0], y: b.containerAbs[1] };
	const moves: FinalizePayload["moves"] = [];
	const resizes: FinalizePayload["resizes"] = [];
	const reattach: FinalizePayload["reattach"] = [];
	let adjusted = 0;
	let routeCorrections = 0;

	/** What node.x/node.y must be for a diagram-space rect, as the plan converted it. */
	const apiPos = (layout: GraphDiagramLayout, key: string, parent: string | null): { x: number; y: number } | null => {
		const r = rectIn(layout, key);
		if (!r) return null;
		if (parent !== null) {
			const pr = rectIn(layout, parent);
			if (!pr) return null;
			return { x: Math.round(r.x - pr.x), y: Math.round(r.y - pr.y) };
		}
		if (hasRoot) return { x: Math.round(r.x), y: Math.round(r.y) };
		return { x: Math.round(plan.origin.x + r.x - shift.x - containerAbs.x), y: Math.round(plan.origin.y + r.y - shift.y - containerAbs.y) };
	};

	if (b.drift.length > 0) {
		// Re-run the layout with the sizes FigJam actually gave the drifted nodes.
		const nodeSizes = new Map<string, Size>(L.sizes.nodes);
		for (const [key, w, h] of b.sizes) {
			const k = parseKey(key);
			if (k && k.type === "node" && nodeSizes.has(k.id)) nodeSizes.set(k.id, { w, h });
		}
		const L2 = layoutGraphDiagramWithSizes(
			st.graph,
			st.style,
			{ nodes: nodeSizes, edgeLabels: L.sizes.edgeLabels },
			L.entities ?? new Map(),
			{ ...st.layoutOpts, probes: fi.probes, warnings: new WarningSink() },
		);
		// A replace may have grown the root around nodes people added; never shrink it back past them.
		const grown = b.replaced?.rootSize ?? null;
		const rw = Math.max(Math.round(L2.size.w), grown ? grown[0] : 0);
		const rh = Math.max(Math.round(L2.size.h), grown ? grown[1] : 0);
		if (hasRoot && b.rootId && (rw !== Math.round(L.size.w) || rh !== Math.round(L.size.h))) {
			resizes.push({ id: b.rootId, w: rw, h: rh });
		}
		// Sections outermost first, so a parent has grown before its children move.
		const sectionKeys = [...info.placed.entries()]
			.filter(([, p]) => p.t === "section")
			.map(([k]) => k)
			.sort((a, c) => depthOf(info, a) - depthOf(info, c));
		for (const key of sectionKeys) {
			const id = ids.get(key);
			const before = rectIn(L, key);
			const after = rectIn(L2, key);
			if (!id || !before || !after) continue;
			if (Math.round(after.w) !== Math.round(before.w) || Math.round(after.h) !== Math.round(before.h)) {
				resizes.push({ id, w: Math.round(after.w), h: Math.round(after.h) });
				adjusted++;
			}
		}
		for (const [key, p] of info.placed) {
			const id = ids.get(key);
			if (!id) continue;
			const was = apiPos(L, key, p.parent);
			const now = apiPos(L2, key, p.parent);
			if (!was || !now) continue;
			if (was.x !== now.x || was.y !== now.y) {
				moves.push({ id, x: now.x, y: now.y });
				adjusted++;
			}
		}
		// Edges whose best magnets changed with the new geometry.
		const before = new Map(L.edges.map((e) => [e.key, e]));
		for (const e of L2.edges) {
			const old = before.get(e.key);
			const c = info.connectors.get(e.key);
			if (!old || !c || !c.from || !c.to || e.skipped) continue;
			if (old.fromMagnet === e.fromMagnet && old.toMagnet === e.toMagnet) continue;
			const cid = ids.get(e.key);
			const fromId = ids.get(c.from);
			const toId = ids.get(c.to);
			if (cid && fromId && toId) reattach.push({ id: cid, start: { nodeId: fromId, magnet: e.fromMagnet }, end: { nodeId: toId, magnet: e.toMagnet } });
		}
	} else if (b.routes.length > 0) {
		// Re-score FigJam's real routes against the read-back geometry (one round).
		const diagramOrigin = { x: plan.origin.x - shift.x, y: plan.origin.y - shift.y };
		const nodes = new Map(L.nodes);
		const groups = new Map(L.groups);
		for (const [key, x, y, w, h] of b.geometry) {
			const k = parseKey(key);
			const r = { x: x - diagramOrigin.x, y: y - diagramOrigin.y, w, h };
			if (k && k.type === "node" && nodes.has(k.id)) nodes.set(k.id, r);
			else if (k && k.type === "group" && groups.has(k.id)) groups.set(k.id, r);
		}
		const real = [];
		for (const r of b.routes) {
			const pts = connectorRouteFromSvg(
				r.svg,
				{ box: r.box ? { x: r.box[0], y: r.box[1], w: r.box[2], h: r.box[3] } : null, render: r.render ? { x: r.render[0], y: r.render[1], w: r.render[2], h: r.render[3] } : null },
				ROUTE_PARAMS.svgOrigin,
				diagramOrigin,
				{ strokeWeight: r.weight ?? undefined, strokeHex: r.color ?? undefined },
			);
			if (pts) {
				// An outline has no direction; the route runs from the connector's start node to its end node.
				const c = info.connectors.get(r.key);
				const rectOfKey = (key: string | null | undefined): Rect | undefined => {
					const k = key ? parseKey(key) : null;
					return k?.type === "node" ? nodes.get(k.id) : k?.type === "group" ? groups.get(k.id) : undefined;
				};
				real.push({ key: r.key, points: orientRoute(pts, rectOfKey(c?.from), rectOfKey(c?.to)) });
			} else warnings.add("ROUTE_CHECK_SKIPPED", { example: r.key });
		}
		const fixes = correctLayoutRoutes({ ...L, nodes, groups }, real);
		for (const f of fixes) {
			const c = info.connectors.get(f.key);
			const cid = ids.get(f.key);
			const fromId = c?.from ? ids.get(c.from) : undefined;
			const toId = c?.to ? ids.get(c.to) : undefined;
			if (!cid || !fromId || !toId) continue;
			reattach.push({ id: cid, start: { nodeId: fromId, magnet: f.from }, end: { nodeId: toId, magnet: f.to } });
			routeCorrections++;
		}
	}

	const viewIds = hasRoot && b.rootId ? [b.rootId] : b.topIds;
	return {
		payload: { diagramId: plan.diagramId, expectFileKey: fi.expectFileKey ?? null, moves, resizes, reattach, view: { ...plan.view }, viewIds },
		routeCorrections,
		adjusted,
	};
}

/** The route with its first point at the start node and its last at the end node (reversed when it runs the other way). */
export function orientRoute(pts: Point[], from: Rect | undefined, to: Rect | undefined): Point[] {
	if (!from || !to || pts.length < 2) return pts;
	const gap = (p: Point, r: Rect) => Math.hypot(Math.max(r.x - p.x, 0, p.x - (r.x + r.w)), Math.max(r.y - p.y, 0, p.y - (r.y + r.h)));
	const first = pts[0];
	const last = pts[pts.length - 1];
	return gap(last, from) + gap(first, to) < gap(first, from) + gap(last, to) ? [...pts].reverse() : pts;
}

function depthOf(info: PlanInfo, key: string): number {
	let d = 0;
	let p = info.placed.get(key)?.parent ?? null;
	while (p !== null && d < 100) {
		d++;
		p = info.placed.get(p)?.parent ?? null;
	}
	return d;
}

// ---------------------------------------------------------------------------
// Result (§5.4)
// ---------------------------------------------------------------------------

interface ResultInput {
	model: GraphDiagramModel;
	graph: GraphModel;
	diagramId: string;
	b: BuildOk;
	ids: ReadonlyMap<string, string>;
	placement: Placement;
	L: GraphDiagramLayout;
	layeredSize: number;
	passes: number;
	routeCorrections: number;
	warnings: WarningSink;
	isRemoteMode: boolean;
	sourceParam: "mermaid" | "graph";
	timing: Record<string, number>;
}

export interface ResultIds {
	/** Source id → Figma node id; null-prototype, so `__proto__` is an ordinary own key. */
	nodeIds: Record<string, string>;
	nodeIdsTruncated: boolean;
	edgeIds: Array<{ from: string; to: string; index: number; id: string }>;
	edgeIdsTruncated: boolean;
	groupIds: Record<string, string>;
}

/** The result's id maps from the build's element ids, each list capped (§5.4). */
export function collectResultIds(graph: GraphModel, ids: ReadonlyMap<string, string>, cap = RESULT_ID_CAP): ResultIds {
	const nodeIds = nullProtoRecord<string>();
	let nodeCount = 0;
	let nodeIdsTruncated = false;
	for (const n of graph.nodes) {
		const id = ids.get(nodeKey(n.id));
		if (!id) continue;
		if (nodeCount >= cap) {
			nodeIdsTruncated = true;
			break;
		}
		nodeIds[n.id] = id;
		nodeCount++;
	}
	const edgeIds: ResultIds["edgeIds"] = [];
	let edgeIdsTruncated = false;
	graph.edges.forEach((e, index) => {
		const id = ids.get(e.key);
		if (!id) return;
		if (edgeIds.length >= cap) {
			edgeIdsTruncated = true;
			return;
		}
		edgeIds.push({ from: e.from, to: e.to, index, id });
	});
	const groupIds = nullProtoRecord<string>();
	for (const g of graph.groups) {
		const id = ids.get(groupKey(g.id));
		if (id) groupIds[g.id] = id;
	}
	return { nodeIds, nodeIdsTruncated, edgeIds, edgeIdsTruncated, groupIds };
}

function buildResult(r: ResultInput): Record<string, unknown> & { timingMs: Record<string, number> } {
	const { nodeIds, nodeIdsTruncated, edgeIds, edgeIdsTruncated, groupIds } = collectResultIds(r.graph, r.ids);
	const graph = r.graph;
	const bounds = r.b.bounds ? { x: r.b.bounds[0], y: r.b.bounds[1], width: r.b.bounds[2], height: r.b.bounds[3] } : null;
	const out: Record<string, unknown> & { timingMs: Record<string, number> } = {
		success: true,
		diagramId: r.diagramId,
		rootNodeId: r.b.rootId,
		kind: r.model.kind,
		bounds,
		counts: r.b.counts,
		nodeIds,
		edgeIds,
		groupIds,
		placement: { mode: r.placement.mode, movedToAvoidOverlap: r.placement.movedToAvoidOverlap },
		layout: {
			engine: r.L.kind === "architecture" ? "grid" : "dagre",
			direction: graph.direction,
			fallback: r.L.fallback,
			passes: r.passes,
			sizes: "measured",
			layeredSize: r.layeredSize,
			routeOverlaps: r.L.routeOverlaps,
			routeCorrections: r.routeCorrections,
		},
		warnings: r.warnings.toArray() as Warning[],
		timingMs: r.timing,
		next: nextText(r.diagramId, r.sourceParam, r.isRemoteMode),
	};
	if (r.model.title !== undefined) out.title = r.model.title;
	if (nodeIdsTruncated) out.nodeIdsTruncated = true;
	if (edgeIdsTruncated) out.edgeIdsTruncated = true;
	return out;
}

// ---------------------------------------------------------------------------
// Sequence and gantt (§13.6, §13.7): positioned drawings, no dagre
// ---------------------------------------------------------------------------

type DrawingModel = SequenceDiagramModel | GanttDiagramModel;

interface DrawingContext {
	t0: number;
	limits: DiagramLimits;
	isRemoteMode: boolean;
	clock: () => number;
}

/** "Today" for the gantt marker: gantt.today, or the injected clock's UTC date. */
export function ganttToday(args: DiagramArgs, clock: () => number): number {
	if (args.gantt?.today) {
		const t = Date.parse(`${args.gantt.today}T00:00:00Z`);
		if (Number.isFinite(t)) return t;
		throw invalid(`gantt.today '${args.gantt.today}' isn't a valid date (YYYY-MM-DD).`);
	}
	const now = clock();
	return Math.floor(now / 86_400_000) * 86_400_000;
}

function layoutDrawing(model: DrawingModel, args: DiagramArgs, style: ResolvedStyle, sizer: TextSizer, limits: DiagramLimits, clock: () => number, warnings: WarningSink): Drawing {
	const container = args.container ?? "section";
	const hasTitle = container === "none" && !!model.title;
	if (model.kind === "sequence") {
		return layoutSequence(model.seq, style, sizer, { mirror: args.sequence?.mirrorParticipants !== false, container, hasTitle, warnings });
	}
	return layoutGantt(model.gantt, style, sizer, {
		limits,
		pixelsPerDay: args.gantt?.pixelsPerDay,
		showDependencies: args.gantt?.showDependencies === true,
		todayMs: ganttToday(args, clock),
		container,
		hasTitle,
		warnings,
	});
}

function drawingPlanContext(
	model: DrawingModel,
	args: DiagramArgs,
	style: ResolvedStyle,
	limits: DiagramLimits,
	warnings: WarningSink,
	extra: Pick<PlanContext, "diagramId" | "placement" | "fonts" | "caps" | "view" | "serverVersion"> & { nowIso: string },
): PlanContext {
	return {
		diagramId: extra.diagramId,
		revision: 1,
		kind: model.kind,
		title: model.title,
		container: args.container ?? "section",
		style,
		placement: extra.placement,
		fonts: extra.fonts,
		caps: extra.caps,
		view: extra.view,
		options: storedOptions(args),
		source: model.source,
		limits,
		warnings,
		createdAt: extra.nowIso,
		updatedAt: extra.nowIso,
		serverVersion: extra.serverVersion,
	};
}

/** Result id maps for drawings: participants / tasks to their shapes, messages / dependencies in order. */
export function collectDrawingIds(model: DrawingModel, plan: DiagramPlan, ids: ReadonlyMap<string, string>, cap = RESULT_ID_CAP): ResultIds {
	const nodeIds = nullProtoRecord<string>();
	let nodeIdsTruncated = false;
	let count = 0;
	const sourceIds = model.kind === "sequence" ? model.seq.participants.map((p) => p.id) : ganttTasks(model.gantt).map((t) => t.id);
	for (const id of sourceIds) {
		const fid = ids.get(nodeKey(id));
		if (!fid) continue;
		if (count >= cap) {
			nodeIdsTruncated = true;
			break;
		}
		nodeIds[id] = fid;
		count++;
	}
	const edgeIds: ResultIds["edgeIds"] = [];
	let edgeIdsTruncated = false;
	const add = (from: string, to: string, index: number, key: string) => {
		const fid = ids.get(key);
		if (!fid) return;
		if (edgeIds.length >= cap) {
			edgeIdsTruncated = true;
			return;
		}
		edgeIds.push({ from, to, index, id: fid });
	};
	if (model.kind === "sequence") {
		let m = 0;
		for (const ev of model.seq.events) {
			if (ev.t !== "msg") continue;
			add(ev.from, ev.to, m, edgeKey(m));
			m++;
		}
	} else {
		let k = 0;
		for (const el of plan.elements) {
			if (el.t !== "connector" || !el.edgeMeta || !el.key.startsWith("e:")) continue;
			add(el.edgeMeta.from, el.edgeMeta.to, k++, el.key);
		}
	}
	return { nodeIds, nodeIdsTruncated, edgeIds, edgeIdsTruncated, groupIds: nullProtoRecord<string>() };
}

function drawingCounts(model: DrawingModel, plannedNodes: number): Record<string, number> {
	if (model.kind === "sequence") {
		const ev = model.seq.events;
		return {
			participants: model.seq.participants.length,
			messages: ev.filter((e) => e.t === "msg").length,
			notes: ev.filter((e) => e.t === "note").length,
			blocks: ev.filter((e) => e.t === "block").length,
			plannedFigJamNodes: plannedNodes,
		};
	}
	const tasks = ganttTasks(model.gantt);
	return {
		sections: model.gantt.sections.length,
		tasks: tasks.length,
		milestones: tasks.filter((t) => t.tags.milestone).length,
		plannedFigJamNodes: plannedNodes,
	};
}

function drawingSummary(model: DrawingModel): Record<string, unknown> {
	if (model.kind === "sequence") {
		const participants = model.seq.participants.slice(0, SUMMARY_CAP).map((p) => ({ id: p.id, label: clip(p.label.text), type: p.type }));
		const out: Record<string, unknown> = { participants, messages: model.seq.events.filter((e) => e.t === "msg").length };
		if (model.seq.participants.length > SUMMARY_CAP) out.truncated = true;
		return out;
	}
	const rows: Array<Record<string, unknown>> = [];
	let total = 0;
	for (const s of model.gantt.sections) {
		for (const t of s.tasks) {
			total++;
			if (rows.length >= SUMMARY_CAP) continue;
			const tags = (Object.keys(t.tags) as Array<keyof typeof t.tags>).filter((k) => t.tags[k]);
			const row: Record<string, unknown> = { id: t.id, name: clip(t.name.text), section: clip(s.name), start: new Date(t.startMs).toISOString(), end: new Date(t.endMs).toISOString() };
			if (tags.length) row.tags = tags;
			rows.push(row);
		}
	}
	const out: Record<string, unknown> = { tasks: rows };
	if (total > SUMMARY_CAP) out.truncated = true;
	return out;
}

function drawingLayoutInfo(d: Drawing): Record<string, unknown> {
	if (d.kind === "gantt") {
		const g = d as GanttLayout;
		return { engine: "gantt", tickInterval: `${g.scale.interval.n} ${g.scale.interval.unit}`, pixelsPerDay: Math.round(g.scale.pxPerDay * 100) / 100 };
	}
	return { engine: "sequence" };
}

async function runDrawingPipeline(model: DrawingModel, args: DiagramArgs, deps: PipelineDeps, dc: DrawingContext, rc?: ReplaceContext): Promise<Record<string, unknown>> {
	const { t0, limits, isRemoteMode, clock } = dc;
	const style = resolveStyle(args.style, model.kind);
	const warnings = new WarningSink();
	warnings.merge(model.warnings);
	if (rc) warnings.merge(rc.warnings.toArray());
	const container = args.container ?? "section";
	const tParse = clock();

	if (args.dryRun) {
		const lw = new WarningSink();
		const d = layoutDrawing(model, args, style, estimateSizer, limits, clock, lw);
		warnings.merge(lw.toArray());
		const nowIso = new Date(clock()).toISOString();
		const { plan, info } = buildDrawingPlan(
			drawingPlanContext(model, args, style, limits, warnings, {
				diagramId: DRY_RUN_ID,
				placement: { mode: "auto-viewport", origin: { x: 0, y: 0 }, movedToAvoidOverlap: false },
				fonts: allFontsLoaded(),
				caps: { ...DEFAULT_CAPABILITIES },
				view: { zoom: false, select: false },
				serverVersion: "dry-run",
				nowIso,
			}),
			d,
		);
		checkCodeBytes(buildScript(plan), limits);
		const tEnd = clock();
		const out: Record<string, unknown> = {
			success: true,
			dryRun: true,
			kind: model.kind,
			counts: drawingCounts(model, info.plannedNodes),
			estimatedSize: { width: d.size.w, height: d.size.h },
			layout: drawingLayoutInfo(d),
			warnings: warnings.toArray(),
			summary: drawingSummary(model),
			timingMs: { parse: tParse - t0, layout: tEnd - tParse, total: tEnd - t0 },
		};
		if (model.title !== undefined) out.title = model.title;
		return out;
	}

	const connector = rc ? rc.connector : await connect(deps);
	const fileKey = isRemoteMode ? undefined : args.fileKey;
	const cache = deps.probeCache ?? defaultProbeCache;
	const collectOpts: CollectOptions = { container, title: model.title, pixelsPerDay: args.gantt?.pixelsPerDay };
	const { metrics, m, probes, fonts, pinned } = await measurePass({ connector, model, style, limits, collectOpts, args, deps, fileKey, isRemoteMode, warnings });
	const tMeasure = clock();

	const lw = new WarningSink();
	const d = layoutDrawing(model, args, style, metricsSizer(metrics), limits, clock, lw);
	warnings.merge(lw.toArray());
	const survey = toSurvey(m.survey);
	const box = container === "none" ? drawingContentBox(d, model.title, { createLine: capsOf(probes).createLine }) : null;
	const size = box ? { w: box.w, h: box.h } : d.size;
	const placement = place(size, survey, args.placement as PlacementArg | undefined, rc?.target, warnings);
	if (rc) replaceOverlaps(size, survey, rc, warnings);
	const diagramId = rc ? rc.diagramId : (deps.newDiagramId ?? newDiagramId)();
	const nowIso = new Date(clock()).toISOString();
	const pctx = drawingPlanContext(model, args, style, limits, warnings, {
		diagramId,
		placement,
		fonts,
		caps: capsOf(probes),
		view: { zoom: args.zoomToFit !== false, select: args.select === true },
		serverVersion: deps.getServerVersion ? deps.getServerVersion() : "unknown",
		nowIso,
	});
	if (rc) {
		pctx.revision = rc.revision;
		pctx.createdAt = rc.createdAt;
		pctx.replace = rc.plan;
		pctx.tool = "figjam_replace_diagram";
	}
	const { plan, info } = buildDrawingPlan(pctx, d);
	plan.expect = expectOf(m, rc);
	const code = buildScript(plan);
	checkCodeBytes(code, limits);
	const tLayout = clock();

	const rawBuild = await runScript(connector, code, buildTimeoutMs(plan), pinned, true);
	const built = parseResult(rawBuild, buildOkSchema, "build", () => unreadableBuild(diagramId, rc !== undefined));
	if (!built.ok) {
		if (built.value.code === "BUILD_FAILED" && typeof m.fileKey === "string") cache.delete(m.fileKey);
		throw buildFailure(built.value, isRemoteMode, rc !== undefined);
	}
	const b = built.value;
	addScriptWarnings(warnings, b.warnings);
	const ids = new Map<string, string>(b.ids);
	const tBuild = clock();

	// The plan asks for no drift or route checks, so the build normally finalizes itself.
	// If it didn't (an older plugin answer), finish the undo step and the view here.
	let passes = 2;
	if (!b.finalized) {
		passes = 3;
		const payload: FinalizePayload = {
			diagramId,
			expectFileKey: plan.expect?.fileKey ?? null,
			moves: [],
			resizes: [],
			reattach: [],
			view: { ...plan.view },
			viewIds: b.rootId ? [b.rootId] : b.topIds,
		};
		try {
			const raw = await runScript(connector, finalizeScript(payload), finalizeTimeoutMs(payload), pinned);
			const res = parseResult(raw, finalizeOkSchema, "finalize");
			if (!res.ok) throw finalizeRefused(res.value);
		} catch (err) {
			warnings.add("FINALIZE_FAILED", { example: err instanceof DiagramError ? err.code : "BRIDGE_ERROR" });
		}
	}
	const tEnd = clock();

	const rid = collectDrawingIds(model, plan, ids);
	const bounds = b.bounds ? { x: b.bounds[0], y: b.bounds[1], width: b.bounds[2], height: b.bounds[3] } : null;
	const timingMs = { parse: tParse - t0, measure: tMeasure - tParse, layout: tLayout - tMeasure, build: tBuild - tLayout, finalize: tEnd - tBuild, total: tEnd - t0 };
	const out: Record<string, unknown> = {
		success: true,
		diagramId,
		rootNodeId: b.rootId,
		kind: model.kind,
		bounds,
		counts: b.counts,
		nodeIds: rid.nodeIds,
		edgeIds: rid.edgeIds,
		groupIds: rid.groupIds,
		placement: { mode: placement.mode, movedToAvoidOverlap: placement.movedToAvoidOverlap },
		layout: { ...drawingLayoutInfo(d), passes, sizes: "measured", plannedFigJamNodes: info.plannedNodes },
		warnings: warnings.toArray(),
		timingMs,
		next: nextText(diagramId, typeof args.mermaid === "string" ? "mermaid" : "graph", isRemoteMode),
	};
	if (model.title !== undefined) out.title = model.title;
	if (rid.nodeIdsTruncated) out.nodeIdsTruncated = true;
	if (rid.edgeIdsTruncated) out.edgeIdsTruncated = true;
	if (rc) out.replaced = replacedResult(rc, b.replaced ?? null);
	deps.log?.info({ kind: model.kind, figjamNodes: b.counts.total, passes, timingMs, replace: rc !== undefined }, rc ? "diagram replaced" : "diagram generated");
	return out;
}

// ---------------------------------------------------------------------------
// Shared helpers for replace and read
// ---------------------------------------------------------------------------

async function connect(deps: PipelineDeps): Promise<DiagramConnector> {
	try {
		return await deps.getDesktopConnector();
	} catch (err) {
		throw bridgeError(err, { connecting: true });
	}
}

/** "12-34" → "12:34"; anything that isn't a dgm_ id or a node id is INVALID_INPUT. */
function normalizeDiagramTarget(raw: string, field: string): string {
	const t = raw.trim();
	if (DIAGRAM_ID_RE.test(t)) return t;
	if (FIGMA_NODE_ID.test(t)) return t.replace("-", ":");
	throw invalid(`${field} must be a diagramId from figjam_generate_diagram (dgm_ plus 10 letters or digits) or a node id like 12:34.`);
}

const textChangeSchema = z.object({ key: KEY.min(1), from: z.string().max(200), to: z.string().max(200) });
const addedSchema = z.object({ id: z.string().max(64), type: z.string().max(40), text: z.string().max(200) });

/** What a sanitized edit set looks like (the type the gate and the read tool use). */
const editsSchema = z.object({
	textChanged: z.array(textChangeSchema).max(200),
	moved: z.array(KEY).max(200),
	resized: z.array(KEY).max(200),
	restyled: z.array(KEY).max(200),
	/** Connectors people re-attached to other nodes (or detached). */
	reconnected: z.array(KEY).max(200),
	deleted: z.array(KEY).max(200).nullable(),
	added: z.array(addedSchema).max(200),
	foreignConnectors: z.number().int().min(0),
	staleNodes: z.number().int().min(0),
	deletedUnknown: z.boolean(),
	counts: z.object({
		textChanged: z.number().int().min(0),
		moved: z.number().int().min(0),
		resized: z.number().int().min(0),
		restyled: z.number().int().min(0),
		reconnected: z.number().int().min(0),
		deleted: z.number().int().min(0),
		added: z.number().int().min(0),
	}),
	textChangedCount: z.number().int().optional(),
	movedCount: z.number().int().optional(),
	resizedCount: z.number().int().optional(),
	restyledCount: z.number().int().optional(),
	reconnectedCount: z.number().int().optional(),
	deletedCount: z.number().int().optional(),
	addedCount: z.number().int().optional(),
});

export type SurveyEdits = z.infer<typeof editsSchema>;

/**
 * Edit lists as the plugin sends them: their entries come from board data, so
 * each one is checked on its own (sanitizeEdits) and a bad one is dropped with
 * META_INVALID instead of failing the whole survey or read (§18).
 */
const rawList = z.array(z.unknown()).max(200);
const editsRawSchema = editsSchema.extend({
	textChanged: rawList,
	moved: rawList,
	resized: rawList,
	restyled: rawList,
	reconnected: rawList,
	deleted: rawList.nullable(),
	added: rawList,
});

export function sanitizeEdits(raw: z.infer<typeof editsRawSchema>, warnings: WarningSink): SurveyEdits {
	let dropped = 0;
	const keep = <T>(list: readonly unknown[], schema: z.ZodType<T>): T[] => {
		const out: T[] = [];
		for (const v of list) {
			const r = schema.safeParse(v);
			if (r.success) out.push(r.data);
			else dropped++;
		}
		return out;
	};
	const key = KEY.min(1);
	const out: SurveyEdits = {
		...raw,
		textChanged: keep(raw.textChanged, textChangeSchema),
		moved: keep(raw.moved, key),
		resized: keep(raw.resized, key),
		restyled: keep(raw.restyled, key),
		reconnected: keep(raw.reconnected, key),
		deleted: raw.deleted === null ? null : keep(raw.deleted, key),
		added: keep(raw.added, addedSchema),
	};
	if (dropped > 0) warnings.add("META_INVALID", { example: "edit list", count: dropped });
	return out;
}

const resolveFailSchema = z.object({
	ok: z.literal(false),
	reason: z.enum(["not-found", "only-copies", "off-page", "copy-node", "not-diagram"]),
	copies: z.array(z.string().max(64)).max(20).optional(),
	pageName: z.string().max(500).nullable().optional(),
	copyOf: z.string().max(64).optional(),
});

const nodeIdOrNull = z.string().regex(FIGMA_NODE_ID).nullable();

const surveyOkRawSchema = z.object({
	ok: z.literal(true),
	diagramId: z.string().regex(DIAGRAM_ID_RE),
	scope: z.enum(["genuine", "copy"]),
	copyOf: z.string().regex(DIAGRAM_ID_RE).nullable(),
	rootId: nodeIdOrNull,
	metaNodeId: nodeIdOrNull,
	meta: z.string().max(LOCAL_LIMITS.READ_META_MAX_BYTES).nullable(),
	metaLost: z.boolean(),
	revision: z.number().int().min(-1).max(1_000_000),
	rootAbs: z.tuple([z.number(), z.number()]).nullable(),
	union: rect4.nullable(),
	/** Container none: the top-left of the old diagram's non-connector top-level nodes (where its content box starts). */
	contentOrigin: rect4.nullable().optional(),
	parentId: nodeIdOrNull,
	parentType: z.string().max(40).nullable(),
	index: z.number().int().min(-1),
	editsHash: z.string().regex(/^[0-9a-f]{8}$/),
	edits: editsRawSchema,
	counts: z.object({
		genuine: z.number().int().min(0),
		stale: z.number().int().min(0),
		copies: z.number().int().min(0),
		added: z.number().int().min(0),
		foreignConnectors: z.number().int().min(0),
	}),
});

type DiagramSurvey = Omit<z.infer<typeof surveyOkRawSchema>, "edits"> & { edits: SurveyEdits };

const DRY_RUN_REPLACE_NOTE =
	"dryRun doesn't connect, so this estimate uses only the options passed in this call: the diagram's stored style, container, direction, title and er/sequence/gantt options weren't applied. Pass them explicitly for an exact preview.";

/** The resolver's refusals as tool errors (§6.2, §19.1). */
function resolveFailure(f: z.infer<typeof resolveFailSchema>, target: string, tool: "replace" | "read"): DiagramError {
	switch (f.reason) {
		case "only-copies":
			return new DiagramError({
				code: "DIAGRAM_NOT_FOUND",
				message: `Diagram ${target} isn't on this page, but copies of it are.`,
				hint: `Only copies of that diagram are on this page (sections ${(f.copies ?? []).join(", ")}). Pass one of those ids to ${tool === "replace" ? "replace that copy" : "read that copy"}.`,
				details: { copies: f.copies ?? [] },
			});
		case "off-page":
			return invalid(`node ${target} isn't on the current page (it's on "${f.pageName ?? "another page"}"). Switch to that page or pick a node on this one.`);
		case "copy-node":
			return invalid(`${target} is a copy of a node from diagram ${f.copyOf ?? "unknown"}, not a diagram.`, "Pass the diagramId, or the id of the diagram's section (or of a copy of the whole section).");
		case "not-diagram":
			return invalid(`node ${target} isn't part of a diagram figjam_generate_diagram drew.`, "figjam_read_diagram() lists diagrams on the current page.");
		default:
			return new DiagramError({
				code: "DIAGRAM_NOT_FOUND",
				message: `No diagram ${target} on the current page.`,
				hint: "figjam_read_diagram() lists diagrams on the current page.",
			});
	}
}

// ---------------------------------------------------------------------------
// Replace (§6, §15)
// ---------------------------------------------------------------------------

export interface ReplaceArgs extends Omit<DiagramArgs, "placement"> {
	diagramId: string;
	discardEdits?: boolean;
}

export interface ReplaceGateInput {
	/** The diagram being replaced (the original's id for a copy), for the confirmation fingerprint. */
	diagramId: string;
	editsHash: string;
	title: string;
	/** `2 labels edited ("Pay now", "Retry"), 3 shapes moved, 1 recolored` (§15.2). */
	summary: string;
	/** Items people added inside it, which the replace keeps. */
	kept: number;
	edited: boolean;
	discardEdits: boolean;
	edits: SurveyEdits;
}

export type GateDecision = { action: "proceed"; editsDiscarded: boolean; warn: boolean } | { action: "return"; result: unknown };

/** The edit gate (§15.2). It lives in diagram-tools.ts because it needs the MCP server and request context. */
export type ReplaceGate = (input: ReplaceGateInput) => GateDecision;

interface ReplaceContext {
	connector: DiagramConnector;
	/** The new diagram's id: the old one, or a fresh one when adopting a copy. */
	diagramId: string;
	revision: number;
	createdAt: string;
	target: ReplaceTarget;
	plan: ReplacePlan;
	/** The old diagram's page-absolute bounds: content there is going away, so it isn't an overlap. */
	oldBounds: Rect | null;
	/** The page the survey found the diagram on: the build refuses to draw on any other (TARGET_CHANGED). */
	pageId?: string;
	warnings: WarningSink;
	info: { previousRootNodeId: string | null; adoptedFromCopyOf?: string; editsDiscarded: boolean };
}

/** §15.2 summary text: at most 3 quoted label examples, each up to 40 characters. */
export function replaceSummary(edits: SurveyEdits): string {
	const c = edits.counts;
	const parts: string[] = [];
	const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
	if (c.textChanged) {
		const ex = edits.textChanged.slice(0, 3).map((t) => `"${clip(t.to.replace(/\s+/g, " "), 40)}"`);
		parts.push(`${plural(c.textChanged, "label", "labels")} edited${ex.length ? ` (${ex.join(", ")})` : ""}`);
	}
	if (c.moved) parts.push(`${plural(c.moved, "shape", "shapes")} moved`);
	if (c.resized) parts.push(`${c.resized} resized`);
	// Colors, strokes, a shape's type or a connector's line type.
	if (c.restyled) parts.push(`${c.restyled} restyled`);
	if (c.reconnected) parts.push(`${plural(c.reconnected, "connector", "connectors")} re-attached`);
	return parts.join(", ");
}

/** Whether people edited the diagram in a way a replace overwrites (§15.2); the gate and the read tool agree on it. */
export function editsCount(edits: SurveyEdits): number {
	const c = edits.counts;
	return c.textChanged + c.moved + c.resized + c.restyled + c.reconnected;
}

/** OVERLAPS_EXISTING on a replace: the new size over other content (never moved automatically, §6.3). */
function replaceOverlaps(size: Size, survey: BoardSurvey, rc: ReplaceContext, warnings: WarningSink): void {
	const at = rc.target.rootAbs ?? (rc.target.union ? { x: rc.target.union.x, y: rc.target.union.y } : null);
	if (!at) return;
	const r = { x: at.x, y: at.y, w: size.w, h: size.h };
	const old = rc.oldBounds;
	const inside = (it: Rect) => !!old && it.x >= old.x - 1 && it.y >= old.y - 1 && it.x + it.w <= old.x + old.w + 1 && it.y + it.h <= old.y + old.h + 1;
	const overlaps = survey.items.filter((it) => !inside(it) && rectsOverlap(r, it)).length;
	if (overlaps > 0) warnings.add("OVERLAPS_EXISTING", { example: `${overlaps} item${overlaps === 1 ? "" : "s"}`, count: overlaps });
}

function replacedResult(rc: ReplaceContext, rep: BuildOk["replaced"] | null): Record<string, unknown> {
	const out: Record<string, unknown> = {
		previousRootNodeId: rep ? rep.previousRootNodeId : rc.info.previousRootNodeId,
		removedNodes: rep ? rep.removedNodes : 0,
		staleRemoved: rep ? rep.staleRemoved : 0,
		keptUserNodes: rep ? rep.keptUserNodes : [],
		reattachedConnectors: rep ? rep.reattachedConnectors : 0,
		revision: rc.revision,
	};
	if (rep && rep.keptUserNodeCount > rep.keptUserNodes.length) out.keptUserNodeCount = rep.keptUserNodeCount;
	if (rep && rep.floatingConnectors > 0) out.floatingConnectors = rep.floatingConnectors;
	if (rep?.rootGrown) out.rootGrown = true;
	if (rc.info.adoptedFromCopyOf) out.adoptedFromCopyOf = rc.info.adoptedFromCopyOf;
	if (rc.info.editsDiscarded) out.editsDiscarded = true;
	if (rep?.incomplete) {
		out.incomplete = true;
		out.remaining = rep.remaining;
	}
	return out;
}

function validateReplaceArgs(args: ReplaceArgs): ReplaceArgs {
	if (typeof args.mermaid === "string" && args.graph !== undefined) throw invalid("Pass either mermaid or graph, not both.");
	return { ...args, diagramId: normalizeDiagramTarget(args.diagramId, "diagramId") };
}

/** Stored dgmMeta.options fill in what the call didn't give (§6.3): style field by field; sequence, gantt, er and container whole. */
export function inheritOptions(args: ReplaceArgs, stored: StoredOptions): DiagramArgs {
	const out: DiagramArgs = { ...args };
	delete (out as { diagramId?: string }).diagramId;
	delete (out as { discardEdits?: boolean }).discardEdits;
	if (stored.style || args.style) out.style = { ...(stored.style ?? {}), ...(args.style ?? {}) };
	if (args.sequence === undefined && stored.sequence) out.sequence = { ...stored.sequence };
	if (args.gantt === undefined && stored.gantt) out.gantt = { ...stored.gantt };
	if (args.er === undefined && stored.er) out.er = { ...stored.er };
	if (args.container === undefined && stored.container) out.container = stored.container;
	return out;
}

/** The source to redraw: the call's, or (restyle) the one stored on the board, re-validated like tool input (§18). */
function replaceSource(args: ReplaceArgs, meta: DgmMeta | null): Pick<DiagramArgs, "mermaid" | "graph"> {
	if (typeof args.mermaid === "string") return { mermaid: args.mermaid };
	if (args.graph !== undefined) return { graph: args.graph };
	if (!meta) throw invalid("The diagram's metadata is gone, so there's no stored source to redraw from. Pass mermaid or graph.");
	if (!meta.source.stored || meta.source.text === undefined) {
		throw invalid("The original source wasn't stored (it was over 60,000 bytes). Pass mermaid or graph.");
	}
	if (meta.source.format === "mermaid") {
		if (meta.source.text.length > 50_000) throw invalid("The stored source is over 50,000 characters. Pass mermaid or graph.");
		return { mermaid: meta.source.text };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(meta.source.text);
	} catch {
		throw invalid("The stored JSON graph isn't valid any more. Pass mermaid or graph.");
	}
	const r = graphSchema.safeParse(parsed);
	if (!r.success) throw invalid("The stored JSON graph isn't valid any more. Pass mermaid or graph.");
	return { graph: r.data };
}

export async function runReplacePipeline(rawArgs: ReplaceArgs, deps: PipelineDeps, gate: ReplaceGate): Promise<{ data: Record<string, unknown> } | { raw: unknown }> {
	const clock = deps.clock ?? (() => Date.now());
	const isRemoteMode = deps.isRemoteMode === true;
	const t0 = clock();
	const limits = limitsFor(isRemoteMode);
	const args = validateReplaceArgs(rawArgs);

	// dryRun needs no connection, so it can't see the board: it checks the given source with the given options only.
	if (args.dryRun) {
		if (typeof args.mermaid !== "string" && args.graph === undefined) {
			throw invalid("dryRun on a replace needs mermaid or graph (the stored source is on the board, and dryRun doesn't connect).");
		}
		const genArgs = inheritOptions(args, {});
		const data = await runDiagramPipeline(genArgs, deps);
		// The estimate describes the given source with the given options only: say so, so it isn't read as the replace's.
		data.storedOptionsApplied = false;
		data.note = DRY_RUN_REPLACE_NOTE;
		return { data };
	}

	const connector = await connect(deps);
	const fileKey = isRemoteMode ? undefined : args.fileKey;

	// ---- Survey: resolve the old diagram, classify its nodes, compute its edits ----
	const rawSurvey = await runScript(connector, measureScript(replaceSurveyPayload(args.diagramId)), 30_000, fileKey);
	const surveyed = parseResult(rawSurvey, measureOkSchema.extend({ diagram: z.union([surveyOkRawSchema, resolveFailSchema]) }), "survey");
	if (!surveyed.ok) throw surveyed.value.code === "NOT_FIGJAM" ? notFigJam(surveyed.value, isRemoteMode) : unexpected("survey");
	const sv = surveyed.value.diagram;
	if (!sv.ok) throw resolveFailure(sv, args.diagramId, "replace");
	const rcWarnings = new WarningSink();
	const survey: DiagramSurvey = { ...sv, edits: sanitizeEdits(sv.edits, rcWarnings) };

	const meta = survey.meta ? parseDgmMeta(survey.meta, rcWarnings) : null;
	const stored = meta?.options ?? {};
	const restyle = typeof args.mermaid !== "string" && args.graph === undefined;
	const source = replaceSource(args, meta);
	const effective = inheritOptions(args, stored);
	effective.mermaid = source.mermaid;
	effective.graph = source.graph;
	// Every later pass goes to the board the survey resolved the diagram in (Local Mode).
	if (!isRemoteMode && effective.fileKey === undefined && typeof surveyed.value.fileKey === "string") effective.fileKey = surveyed.value.fileKey;

	// ---- Parse; title and direction precedence (§6.3) ----
	// The stored arguments carry on into the new options as given (§6.3: options are the arguments, not resolved values).
	if (args.title === undefined && stored.title !== undefined) effective.title = stored.title;
	if (args.direction === undefined && stored.direction !== undefined) effective.direction = stored.direction;
	const model = parseSource(effective, limits);
	if (restyle) {
		// A restyle redraws what was drawn: the title and direction the diagram has now (dgmMeta.title and
		// .direction, written from the model the build drew) beat what the stored source declares, as the
		// arguments did when it was drawn. Without them (older metadata), the stored arguments stand in.
		const drawnTitle = meta ? (meta.title ?? "") : stored.title;
		const drawnDirection = meta?.direction ?? stored.direction;
		applyOverrides(model, { title: args.title ?? drawnTitle, direction: args.direction ?? drawnDirection }, limits);
	} else {
		// A new source: args → what the new source declares → the stored argument → the kind's default.
		applyOverrides(model, { title: args.title }, limits);
		if (args.title === undefined && model.title === undefined && stored.title !== undefined && stored.title !== "") model.title = stored.title;
		if (isGraphDiagram(model)) {
			const argDir = normDirection(args.direction);
			const storedDir = normDirection(stored.direction);
			if (argDir) {
				model.graph.direction = argDir;
				model.graph.directionExplicit = true;
			} else if (!model.graph.directionExplicit && storedDir) {
				model.graph.direction = storedDir;
				model.graph.directionExplicit = true;
			}
		}
	}
	checkModelLimits(model, limits);

	// ---- Gate (reads only so far, so an elicitation retry may re-run all of the above) ----
	const c = survey.edits.counts;
	const edited = editsCount(survey.edits) > 0;
	const decision = gate({
		diagramId: survey.diagramId,
		editsHash: survey.editsHash,
		title: meta?.title ?? model.title ?? defaultDiagramName(meta?.kind ?? model.kind),
		summary: replaceSummary(survey.edits),
		kept: c.added,
		edited,
		discardEdits: args.discardEdits === true,
		edits: survey.edits,
	});
	if (decision.action === "return") return { raw: decision.result };
	if (decision.warn) rcWarnings.add("EDITS_DISCARDED", { example: clip(replaceSummary(survey.edits), 200) });

	// ---- Where the new diagram goes and what the build must re-check ----
	const adopt = survey.scope === "copy";
	const nowIso = new Date(clock()).toISOString();
	const target: ReplaceTarget = {};
	const hasRoot = survey.rootId !== null && survey.rootAbs !== null;
	if (hasRoot && survey.rootAbs) target.rootAbs = { x: survey.rootAbs[0], y: survey.rootAbs[1] };
	else {
		// Container none: the new content's top-left lands on the old content's, measured the way the plan defines it
		// (connectors left out: their boxes follow FigJam's routing, so counting them would move the diagram each time).
		const o = survey.contentOrigin ?? survey.union;
		if (o) target.union = { x: o[0], y: o[1], w: o[2], h: o[3] };
	}
	// Groups don't define a coordinate space for their children; the page does.
	if (survey.parentId !== null && survey.parentType !== "GROUP") target.parentId = survey.parentId;
	if (survey.index >= 0 && survey.parentType !== "GROUP") target.index = survey.index;
	const counts = survey.counts;
	const plan: ReplacePlan = {
		diagramId: survey.diagramId,
		scope: survey.scope,
		rootId: survey.rootId,
		metaNodeId: survey.metaNodeId,
		oldRevision: survey.revision,
		editsHash: survey.editsHash,
		// §15.4: 2,000 + 3 × (old nodes + foreign nodes) ms must remain before deleting starts.
		reserveMs: 2_000 + 3 * (counts.genuine + counts.stale + counts.added + counts.foreignConnectors),
	};
	const rc: ReplaceContext = {
		connector,
		diagramId: adopt ? (deps.newDiagramId ?? newDiagramId)() : survey.diagramId,
		revision: adopt ? 1 : Math.max(0, survey.revision) + 1,
		createdAt: !adopt && meta?.createdAt ? meta.createdAt : nowIso,
		target,
		plan,
		oldBounds: survey.union ? { x: survey.union[0], y: survey.union[1], w: survey.union[2], h: survey.union[3] } : null,
		pageId: typeof surveyed.value.pageId === "string" ? surveyed.value.pageId : undefined,
		warnings: rcWarnings,
		info: { previousRootNodeId: survey.rootId, editsDiscarded: edited && decision.editsDiscarded },
	};
	if (adopt && survey.copyOf) rc.info.adoptedFromCopyOf = survey.copyOf;

	// The diagram keeps its id (unless a copy was adopted), so `next` points at the same replace call again.
	return { data: await runFromModel(model, effective, deps, { t0, limits, isRemoteMode, clock }, rc) };
}

// ---------------------------------------------------------------------------
// Read (§7, §16)
// ---------------------------------------------------------------------------

export interface ReadArgs {
	diagramId?: string;
	nodeId?: string;
	selection?: boolean;
	page?: boolean;
	as?: "auto" | "flowchart" | "er";
	format?: "mermaid" | "json" | "both";
	maxNodes?: number;
	fileKey?: string;
}

const recordsSchema = z.array(z.unknown()).max(LOCAL_LIMITS.READ_MAX_NODES + 200);
const readListSchema = z.object({
	diagrams: z
		.array(
			z.object({
				metaNodeId: z.string().regex(FIGMA_NODE_ID),
				rootNodeId: nodeIdOrNull,
				meta: z.string().max(20_000).nullable(),
				bounds: rect4.nullable(),
				nodeCount: z.number().int().min(0),
				edited: z.boolean(),
			}),
		)
		.max(200),
	copies: z.array(z.object({ rootNodeId: z.string().regex(FIGMA_NODE_ID), meta: z.string().max(20_000).nullable(), bounds: rect4.nullable() })).max(200),
	metaLost: z
		.array(z.object({ diagramId: z.string().regex(DIAGRAM_ID_RE), revision: z.number().int(), nodeCount: z.number().int().min(0), bounds: rect4.nullable() }))
		.max(200),
	otherContent: z.object({ shapes: z.number().int(), stickies: z.number().int(), connectors: z.number().int(), sections: z.number().int(), tables: z.number().int() }),
	scanTruncated: z.boolean(),
});
const readDiagramSchema = z.union([
	resolveFailSchema,
	z.object({
		ok: z.literal(true),
		diagramId: z.string().regex(DIAGRAM_ID_RE),
		scope: z.enum(["genuine", "copy"]),
		copyOf: z.string().regex(DIAGRAM_ID_RE).nullable(),
		rootId: nodeIdOrNull,
		metaNodeId: nodeIdOrNull,
		meta: z.string().max(LOCAL_LIMITS.READ_META_MAX_BYTES).nullable(),
		metaLost: z.boolean(),
		revision: z.number().int().min(-1),
		bounds: rect4.nullable(),
		edits: editsRawSchema,
		records: recordsSchema,
		truncated: z.boolean(),
	}),
]);
const readBoardSchema = z.union([
	z.object({ ok: z.literal(false), reason: z.enum(["not-found", "off-page"]), pageName: z.string().max(500).nullable().optional() }),
	z.object({ ok: z.literal(true), scope: z.enum(["section", "selection", "page"]), scopeRootId: nodeIdOrNull, records: recordsSchema, truncated: z.boolean() }),
]);
const readOkSchema = z.object({
	ok: z.literal(true),
	pageName: z.string().max(500),
	fileKey: z.string().max(200).nullable().optional(),
	mode: z.enum(["list", "diagram", "board"]),
	list: readListSchema.optional(),
	diagram: readDiagramSchema.optional(),
	board: readBoardSchema.optional(),
});

function boundsOf(r: readonly number[] | null | undefined): { x: number; y: number; width: number; height: number } | null {
	return r ? { x: r[0], y: r[1], width: r[2], height: r[3] } : null;
}

function validateReadArgs(args: ReadArgs): ReadPayload {
	const chosen = [args.diagramId !== undefined, args.nodeId !== undefined, args.selection === true, args.page === true].filter(Boolean).length;
	if (chosen > 1) throw invalid("Pass at most one of diagramId, nodeId, selection or page.");
	const maxNodes = Math.max(1, Math.min(LOCAL_LIMITS.READ_MAX_NODES, args.maxNodes ?? LOCAL_LIMITS.READ_DEFAULT_MAX_NODES));
	const base = { maxNodes, scanMax: LOCAL_LIMITS.READ_DGM_SCAN_MAX, maxList: LOCAL_LIMITS.READ_EDITS_LIST_MAX };
	if (args.diagramId !== undefined) {
		// A generated diagram is read whole unless the caller set maxNodes: its size is bounded by the build caps.
		return { ...base, mode: "diagram", diagramId: normalizeDiagramTarget(args.diagramId, "diagramId"), maxNodes: args.maxNodes ?? LOCAL_LIMITS.READ_MAX_NODES };
	}
	if (args.nodeId !== undefined) {
		if (!FIGMA_NODE_ID.test(args.nodeId)) throw invalid("nodeId must be a Figma node id like 12:34.");
		return { ...base, mode: "board", nodeId: args.nodeId.replace("-", ":") };
	}
	if (args.selection === true) return { ...base, mode: "board", selection: true };
	if (args.page === true) return { ...base, mode: "board", page: true };
	return { ...base, mode: "list" };
}

function applyFormat(out: Record<string, unknown>, rev: ReverseOutput, format: ReadArgs["format"]): void {
	const f = format ?? "both";
	if (f !== "json") out.mermaid = rev.mermaid;
	if (f !== "mermaid" && rev.graph) out.graph = rev.graph;
	if (rev.idMap) out.idMap = rev.idMap;
	out.graphTooLarge = rev.graphTooLarge;
	if (rev.graphTooLarge) {
		out.graphNote = "The graph is over figjam_generate_diagram's limits (500 nodes, 1,000 edges, 100 groups), so it was left out; the Mermaid can't be passed to generate in one piece either.";
	}
	if (rev.graphInvalid) out.graphNote = "The JSON graph couldn't be made valid figjam_generate_diagram input from this board, so it was left out; the Mermaid is complete.";
	if (rev.truncated) {
		out.truncated = true;
		out.truncatedNote = "The Mermaid was cut at a statement boundary to stay under 200 KB; it still parses.";
	}
}

/** Edits as the read tool reports them (§7.3): lists ≤ 200 with *Count fields, no internal counters. */
function publicEdits(e: SurveyEdits): Record<string, unknown> {
	const { counts: _counts, ...rest } = e;
	void _counts;
	return rest;
}

const SEQ_GANTT_NOTE = "Edits to sequence and gantt diagrams aren't merged into Mermaid. Apply them to the source yourself.";

/** Stored sequence/gantt source still is that diagram: its hash matches and it parses under the normal caps as the same kind. */
function storedSourceParses(text: string, kind: string, hash: string, limits: DiagramLimits): boolean {
	if (sourceHash(text) !== hash) return false;
	try {
		return parseMermaid(text, limits).kind === kind;
	} catch {
		return false;
	}
}

export async function runReadPipeline(args: ReadArgs, deps: PipelineDeps): Promise<Record<string, unknown>> {
	const isRemoteMode = deps.isRemoteMode === true;
	const payload = validateReadArgs(args);
	const connector = await connect(deps);
	const fileKey = isRemoteMode ? undefined : args.fileKey;
	const raw = await runScript(connector, readScript(payload), readTimeoutMs(payload), fileKey);
	const res = parseResult(raw, readOkSchema, "read");
	if (!res.ok) throw res.value.code === "NOT_FIGJAM" ? notFigJam(res.value, isRemoteMode) : unexpected("read");
	const r = res.value;
	const warnings = new WarningSink();

	if (payload.mode === "list") {
		const list = r.list;
		if (!list) throw unexpected("read");
		const diagrams: Array<Record<string, unknown>> = [];
		for (const d of list.diagrams) {
			const meta = d.meta ? parseDgmMeta(d.meta, warnings) : null;
			if (!meta) continue;
			const o: Record<string, unknown> = {
				diagramId: meta.diagramId,
				rootNodeId: d.rootNodeId,
				title: meta.title ?? null,
				kind: meta.kind,
				revision: meta.revision,
				createdAt: meta.createdAt ?? null,
				bounds: boundsOf(d.bounds),
				nodeCount: d.nodeCount,
				edited: d.edited,
			};
			if (d.rootNodeId === null) o.anchorNodeId = d.metaNodeId;
			diagrams.push(o);
		}
		for (const c of list.copies) {
			const meta = c.meta ? parseDgmMeta(c.meta, warnings) : null;
			diagrams.push({
				diagramId: null,
				copyOf: meta?.diagramId ?? null,
				rootNodeId: c.rootNodeId,
				title: meta?.title ?? null,
				kind: meta?.kind ?? null,
				bounds: boundsOf(c.bounds),
				note: `A copy. figjam_replace_diagram({ diagramId: "${c.rootNodeId}" }) gives it its own diagramId.`,
			});
		}
		for (const l of list.metaLost) {
			diagrams.push({
				diagramId: l.diagramId,
				rootNodeId: null,
				metaLost: true,
				nodeCount: l.nodeCount,
				bounds: boundsOf(l.bounds),
				note: "Its metadata node was deleted; replace still works, but the original source is gone.",
			});
		}
		const out: Record<string, unknown> = { page: r.pageName, diagrams, otherContent: list.otherContent };
		if (list.scanTruncated) out.scanTruncated = true;
		if (warnings.size) out.warnings = warnings.toArray();
		return out;
	}

	if (payload.mode === "diagram") {
		const d = r.diagram;
		if (!d) throw unexpected("read");
		if (!d.ok) throw resolveFailure(d, payload.diagramId as string, "read");
		const records = parseReadRecords(d.records, warnings, LOCAL_LIMITS.READ_MAX_NODES + 200);
		const meta = d.meta ? parseDgmMeta(d.meta, warnings) : null;
		const out: Record<string, unknown> = {
			source: "generated",
			diagramId: d.scope === "copy" ? null : d.diagramId,
			copyOf: d.scope === "copy" ? d.diagramId : null,
			kind: meta?.kind ?? null,
			title: meta?.title ?? null,
			rootNodeId: d.rootId,
			bounds: boundsOf(d.bounds),
		};
		if (meta) {
			const sv = storedSourceView(meta);
			const original: Record<string, unknown> = { format: sv.format, hash: sv.hash, provenance: sv.provenance };
			if (sv.sourceStored) original.source = sv.source;
			else original.sourceStored = false;
			out.original = original;
		}
		const edits = sanitizeEdits(d.edits, warnings);
		out.edited = editsCount(edits) > 0;
		out.edits = publicEdits(edits);
		const notes: string[] = [];
		if (d.scope === "copy") notes.push(`A copy. figjam_replace_diagram({ diagramId: "${d.rootId ?? d.metaNodeId ?? ""}" }) gives it its own diagramId.`);
		if (d.metaLost || !meta) notes.push("Its metadata node was deleted, so the original source and options are gone; the Mermaid below is rebuilt from the board.");
		if (meta && (meta.kind === "sequence" || meta.kind === "gantt")) {
			if ((args.format ?? "both") !== "json" && meta.source.stored && meta.source.text !== undefined && meta.source.format === "mermaid") {
				// The stored source is board data: it's returned as `mermaid` only when it still is that diagram's Mermaid.
				if (storedSourceParses(meta.source.text, meta.kind, meta.source.hash, limitsFor(isRemoteMode))) out.mermaid = meta.source.text;
				else {
					warnings.add("META_INVALID", { example: "dgmMeta.source.text" });
					notes.push("The stored source no longer parses as this diagram's Mermaid, so no Mermaid is returned; original.source has it as stored.");
				}
			}
			notes.push(SEQ_GANTT_NOTE);
		} else {
			const { rev, ids } = generatedGraph({ records, meta, rootId: d.rootId }, warnings);
			if (rev.nodes.length === 0) notes.push("No nodes of the diagram are left on the board.");
			else applyFormat(out, serialize(rev, ids), args.format);
		}
		if (d.truncated) {
			out.recordsTruncated = true;
			notes.push(`Only the first ${payload.maxNodes} nodes were read (maxNodes).`);
		}
		if (notes.length) out.note = notes.join(" ");
		if (warnings.size) out.warnings = warnings.toArray();
		return out;
	}

	const b = r.board;
	if (!b) throw unexpected("read");
	if (!b.ok) {
		if (b.reason === "off-page") throw invalid(`node ${payload.nodeId} isn't on the current page (it's on "${b.pageName ?? "another page"}"). Switch to that page or pick a node on this one.`);
		throw invalid(`node ${payload.nodeId} not found.`);
	}
	const records = parseReadRecords(b.records, warnings, LOCAL_LIMITS.READ_MAX_NODES + 200);
	const { rev, skipped, ids } = boardGraph(records, { as: args.as, scopeRootId: b.scopeRootId }, warnings);
	const out: Record<string, unknown> = { source: "board", scope: b.scope, kind: rev.kind, direction: rev.direction };
	if (rev.nodes.length === 0) {
		out.counts = { nodes: 0, edges: 0, groups: 0 };
		out.note = "No shapes, stickies, texts or tables in the read scope.";
	} else {
		const ser = serialize(rev, ids);
		applyFormat(out, ser, args.format);
		out.counts = ser.counts;
	}
	out.skipped = skipped;
	out.warnings = warnings.toArray();
	if (b.truncated) {
		out.truncated = true;
		out.note = `Only the first ${payload.maxNodes} nodes were read (maxNodes).`;
	}
	return out;
}
