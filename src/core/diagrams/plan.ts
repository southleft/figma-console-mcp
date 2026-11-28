/**
 * DiagramPlan: every FigJam node the build script creates, with final
 * coordinates, colors, fonts and tags (spec §14.1).
 *
 * The plan is pure data. It goes into the build script as one JSON literal,
 * so nothing here is ever interpolated into code. Coordinates of an element
 * are relative to its parent element (or to the root when `parent` is null);
 * floating connector ends and `End.at` stay in diagram space and the script
 * converts them, because only the plugin knows the probed coordinate space.
 *
 * Element order is creation order, and creation order is z-order within each
 * parent: sections, background rects, grid rects and lines, underlay
 * connectors, shapes/tables/stickies, connectors, texts, then groups (built
 * last from existing children).
 */

import type { StoredOptions } from "./board-data.js";
import { DiagramError, type WarningSink } from "./errors.js";
import { FONT_FALLBACKS, FONT_KEYS, FONT_SET, fontKeyFor, type EffectiveFonts, type FontKey, type FontName } from "./fonts.js";
import { extraKey, groupKey, nodeKey, ROOT_KEY, utf8Bytes } from "./ids.js";
import type { Drawing } from "./layout/drawing.js";
import type { EdgeLayout } from "./layout/graph-layout.js";
import type { GraphDiagramLayout } from "./layout/index.js";
import type { Placement } from "./layout/placement.js";
import { edgeLabelRequest, NOTE_FONT_SIZE } from "./layout/sizes.js";
import { GraphStructure } from "./layout/structure.js";
import { fontRuns } from "./layout/text-requests.js";
import type { Magnet, Point, Rect } from "./layout/types.js";
import { formatCount, type DiagramLimits } from "./limits.js";
import { TITLE_FONT, TITLE_FONT_SIZE, TITLE_WRAP } from "./measure.js";
import type { Cap, DiagramKind, DiagramSource, DNode, GraphModel, LineKind, RichText } from "./model.js";
import { FIXED_SIZES } from "./shape-metrics.js";
import { shapeInfo, type FigJamShapeType } from "./shapes.js";
import {
	checkTextContrast,
	DOTTED_DASH,
	finalizeColor,
	parseHex,
	pickTextColor,
	STICKY_COLORS,
	themeConnectorColor,
	themePaint,
	themeRoleForNode,
	themeRootFill,
	themeSectionTint,
	toHex,
	type ResolvedStyle,
} from "./style.js";

// ---------------------------------------------------------------------------
// Plan types
// ---------------------------------------------------------------------------

/** [start, end, font key] of a range in another font. */
export type Run = [number, number, FontKey];

export interface AttachedEnd {
	key: string;
	magnet: Magnet;
	/** Tried after `key` (a group's anchor node when FigJam refuses the section). */
	fallbackKey?: string;
	/** Planned point in diagram space: where a floating end lands when every attachment is refused. */
	at: [number, number];
}

export interface FloatingEnd {
	x: number;
	y: number;
}

export type End = AttachedEnd | FloatingEnd;

export interface EdgeMeta {
	from: string;
	to: string;
	line: LineKind;
	minLength: number;
}

interface Base {
	key: string;
	parent: string | null;
	/** Role written to dgmTag.ro when it isn't a plain node or subgraph, so the reverse direction can rebuild the source (§16.1). */
	ro?: string;
}

export interface SectionElement extends Base {
	t: "section";
	x: number;
	y: number;
	w: number;
	h: number;
	name: string;
	fill?: string;
}

export interface ShapeElement extends Base {
	t: "shape";
	x: number;
	y: number;
	w: number;
	h: number;
	shapeType: FigJamShapeType;
	text: string;
	/** Logical label when it differs from `text` (becomes dgmLabel). */
	label?: string;
	runs?: Run[];
	font: FontKey;
	fontSize: number;
	/** null = no paint; absent = FigJam's default. */
	fill?: string | null;
	fillOpacity?: number;
	stroke?: string | null;
	strokeWeight?: number;
	dash?: number[];
	textColor?: string;
	link?: string;
	opacity?: number;
	/** Abstract NodeShape (dgmTag.sh). */
	sh: string;
	/** Locked after creation (gantt grid and bands drawn as shapes when FigJam refuses rectangles). */
	locked?: boolean;
}

export interface StickyElement extends Base {
	t: "sticky";
	x: number;
	y: number;
	text: string;
	label?: string;
	color: string;
	wide: boolean;
}

export interface TextElement extends Base {
	t: "text";
	x: number;
	y: number;
	/** Fixed width (wraps); absent = hug the text. */
	w?: number;
	text: string;
	label?: string;
	runs?: Run[];
	fontSize: number;
	font: FontKey;
	color?: string;
	align?: "LEFT" | "CENTER" | "RIGHT";
	link?: string;
}

export interface TableElement extends Base {
	t: "table";
	x: number;
	y: number;
	cells: string[][];
	colWidths: number[];
	headerFill?: string;
	fontSize: number;
	/** Column layout, "type,name,keys,comment" (dgmTag.c). */
	cols: string;
	/** Abstract shape for the tag. */
	sh: string;
}

export interface RectElement extends Base {
	t: "rect";
	x: number;
	y: number;
	w: number;
	h: number;
	fill?: string;
	fillOpacity?: number;
	stroke?: string;
	strokeWeight?: number;
	dash?: number[];
	radius?: number;
	locked?: boolean;
	name?: string;
}

export interface LineElement extends Base {
	t: "line";
	x: number;
	y: number;
	length: number;
	stroke: string;
	strokeWeight?: number;
	dash?: number[];
	locked?: boolean;
}

export interface ConnectorElement extends Base {
	t: "connector";
	from: End;
	to: End;
	lineType: "ELBOWED" | "STRAIGHT" | "CURVED";
	startCap: Cap;
	endCap: Cap;
	stroke?: string;
	weight?: "default" | "thick" | number;
	dash?: number[];
	/** Text assigned to the label (pre-wrapped). */
	label?: string;
	/** The logical label when it differs from `label` (becomes dgmLabel). */
	logicalLabel?: string;
	labelRuns?: Run[];
	labelFontSize?: number;
	labelColor?: string;
	edgeMeta?: EdgeMeta;
	/** Locked after creation (lines drawn as connectors when FigJam refuses createLine). */
	locked?: boolean;
}

export interface GroupElement extends Base {
	t: "group";
	name: string;
	children: string[];
}

export type PlanElement =
	| SectionElement
	| ShapeElement
	| StickyElement
	| TextElement
	| TableElement
	| RectElement
	| LineElement
	| ConnectorElement
	| GroupElement;

export interface ReplacePlan {
	/** The old diagram's id (a copy keeps the original's id in its tags). */
	diagramId: string;
	scope: "genuine" | "copy";
	rootId: string | null;
	/** The node carrying the old dgmMeta (root or anchor), or null when it was deleted. */
	metaNodeId: string | null;
	oldRevision: number;
	editsHash: string;
	reserveMs: number;
}

export interface DiagramPlan {
	v: 2;
	diagramId: string;
	revision: number;
	kind: DiagramKind;
	title?: string;
	/** Page-absolute position of diagram space (0, 0): the root's top-left, or the content's with container none. */
	origin: { x: number; y: number };
	parentId?: string;
	insertIndex?: number;
	parentResize?: { id: string; w: number; h: number };
	root: { name: string; w: number; h: number; fill: string } | null;
	/** Effective fonts from the measure pass (the same map the measurements used). */
	fonts: EffectiveFonts;
	/** Font keys the elements use; only these are loaded. */
	usedFonts: FontKey[];
	/** FONT_SET and its fallback chains, for a font that measured fine but fails to load at build. */
	fontSet: Record<FontKey, FontName>;
	fallbacks: Record<FontKey, FontKey[]>;
	floatingSpace: "absolute" | "parent";
	defaultConnectorWeight: number;
	elements: PlanElement[];
	/** dgmMeta JSON without rootId/anchorId (the script adds them). */
	meta: string;
	driftCheck: Array<[string, number, number]>;
	routeCheck: string[];
	replace?: ReplacePlan;
	/**
	 * The board (figma.fileKey) and page the measure pass ran on. The build
	 * returns TARGET_CHANGED before touching anything when either differs, so a
	 * diagram laid out against one board's survey is never drawn into another.
	 */
	expect?: { fileKey: string | null; pageId: string | null };
	view: { zoom: boolean; select: boolean };
	budgetMs: number;
	/** Exported SVGs are cut to this many characters. */
	maxSvgChars: number;
}

/** Server-side facts about a plan that the script doesn't need. */
export interface PlanInfo {
	/** Root plus every element: what MAX_PLANNED_NODES caps. */
	plannedNodes: number;
	tableCells: number;
	/** Every element key the plan creates, root first (dgmMeta.keys). */
	keys: string[];
	/** Diagram-space rect and parent key of positioned elements. */
	placed: Map<string, { parent: string | null; rect: Rect; t: PlanElement["t"] }>;
	/** Connector key → the element keys its ends attach to. */
	connectors: Map<string, { from: string | null; to: string | null; edgeIndex: number }>;
	/** Subtracted from diagram-space coordinates to get plan coordinates (container none). */
	shift: Point;
}

export interface BuildCapabilities {
	floatingSpace: "absolute" | "parent";
	defaultConnectorWeight: number;
	/** Connectors can attach to a shape inside a group (the state end bullseye). */
	connectToGroupChild: boolean;
	/** figma.createRectangle works in this editor; otherwise rects become text-less SQUARE shapes (§13.6). */
	createRectangle?: boolean;
	/** figma.createLine works; otherwise lines become floating STRAIGHT connectors without caps. */
	createLine?: boolean;
}

export const DEFAULT_CAPABILITIES: BuildCapabilities = Object.freeze({
	floatingSpace: "absolute",
	// FigJam's own default (live probe 2026-11-27: a new connector has strokeWeight 4).
	defaultConnectorWeight: 4,
	connectToGroupChild: true,
	createRectangle: true,
	createLine: true,
}) as BuildCapabilities;

export interface PlanContext {
	diagramId: string;
	revision: number;
	kind: DiagramKind;
	title?: string;
	container: "section" | "none";
	style: ResolvedStyle;
	placement: Placement;
	fonts: EffectiveFonts;
	caps: BuildCapabilities;
	view: { zoom: boolean; select: boolean };
	/** dgmMeta.options: the arguments as given. */
	options: StoredOptions;
	source: DiagramSource;
	limits: DiagramLimits;
	warnings: WarningSink;
	createdAt: string;
	updatedAt: string;
	serverVersion: string;
	tool?: string;
	replace?: ReplacePlan;
}

// ---------------------------------------------------------------------------
// Size checks (all UTF-8 bytes, Worker-safe)
// ---------------------------------------------------------------------------

/** The final build script must be ≤ MAX_BUILD_SCRIPT_BYTES (spec §14.1), else PLAN_TOO_LARGE. */
export function checkCodeBytes(code: string, limits: DiagramLimits): number {
	const bytes = utf8Bytes(code);
	if (bytes > limits.MAX_BUILD_SCRIPT_BYTES) {
		throw new DiagramError({
			code: "PLAN_TOO_LARGE",
			message: `The diagram's build script is ${formatCount(bytes)} bytes; the limit is ${formatCount(limits.MAX_BUILD_SCRIPT_BYTES)}.`,
			details: { limit: "buildScriptBytes", value: bytes, max: limits.MAX_BUILD_SCRIPT_BYTES },
		});
	}
	return bytes;
}

export interface MetaInput {
	diagramId: string;
	kind: DiagramKind;
	title?: string;
	revision: number;
	createdAt: string;
	updatedAt: string;
	tool: string;
	serverVersion: string;
	source: DiagramSource;
	options: StoredOptions;
	keys: string[];
	/** The layout direction drawn (graph kinds): what a restyle reproduces, whatever the stored source declares. */
	direction?: string;
}

/**
 * dgmMeta without rootId/anchorId. The source is stored only when ≤ 60,000
 * bytes; if the whole entry is still over 94,800 bytes the source goes first,
 * then the key list (the script adds the ids, keeping the entry ≤ 95,000).
 */
export function buildMeta(m: MetaInput, limits: DiagramLimits): { json: string; sourceStored: boolean; keysStored: boolean } {
	const text = m.source.text;
	let sourceStored = text !== undefined && utf8Bytes(text) <= limits.STORED_SOURCE_MAX_BYTES;
	let keysStored = true;
	const make = () => {
		const source: Record<string, unknown> = { format: m.source.format, hash: m.source.hash, stored: sourceStored };
		if (sourceStored && text !== undefined) source.text = text;
		const meta: Record<string, unknown> = {
			v: 2,
			diagramId: m.diagramId,
			kind: m.kind,
			revision: m.revision,
			createdAt: m.createdAt,
			updatedAt: m.updatedAt,
			tool: m.tool,
			serverVersion: m.serverVersion,
			source,
			options: m.options,
			keysStored,
		};
		if (m.title !== undefined) meta.title = m.title;
		if (m.direction !== undefined) meta.direction = m.direction;
		if (keysStored) meta.keys = m.keys;
		return JSON.stringify(meta);
	};
	let json = make();
	if (utf8Bytes(json) > limits.META_PLAN_MAX_BYTES && sourceStored) {
		sourceStored = false;
		json = make();
	}
	if (utf8Bytes(json) > limits.META_PLAN_MAX_BYTES) {
		keysStored = false;
		json = make();
	}
	return { json, sourceStored, keysStored };
}

/**
 * Longest values the build script fills into a dgmTag from FigJam: a node id, a style string (the longest, a
 * connector's: `s#RRGGBB|cARROW_EQUILATERAL,ARROW_EQUILATERAL|d1|w1000.25|lSTRAIGHT` is 67 characters) and a
 * shapeType name.
 */
const TAG_WORST_NODE_ID = "9999999:99999999";
const TAG_WORST_STYLE = "x".repeat(96);
const TAG_WORST_SHAPE_TYPE = "x".repeat(24);

/**
 * Backstop for the id caps (spec §14.6, §18): every element key must fit the
 * result schemas (≤ MAX_KEY_CHARS) and every dgmTag the build will write must
 * fit TAG_MAX_BYTES in UTF-8 bytes, because a tag over it reads back as foreign
 * (and a key over it can't be returned). Checked with worst-case values for
 * the fields only FigJam knows, before anything is sent to the plugin.
 */
export function checkElementTags(elements: readonly PlanElement[], hasRoot: boolean, limits: DiagramLimits): void {
	const groupOf = new Map<string, string>();
	for (const el of elements) if (el.t === "group") for (const c of el.children) groupOf.set(c, el.key);
	const fail = (key: string, value: number, max: number, what: string) => {
		const shown = key.length > 60 ? `${key.slice(0, 60)}…` : key;
		throw new DiagramError({
			code: "LIMIT_EXCEEDED",
			message: `The diagram element '${shown}' would need ${formatCount(value)} ${what}; the limit is ${formatCount(max)}. Shorten its id.`,
			details: { limit: what === "characters of key" ? "keyLength" : "tagBytes", value, max },
		});
	};
	for (const el of elements) {
		if (el.key.length > limits.MAX_KEY_CHARS) fail(el.key, el.key.length, limits.MAX_KEY_CHARS, "characters of key");
		const parents = [el.parent ?? (hasRoot ? ROOT_KEY : ""), groupOf.get(el.key) ?? ""];
		const pk = parents.reduce((a, b) => (b.length > a.length ? b : a), "");
		const tag: Record<string, unknown> = { k: el.key, i: TAG_WORST_NODE_ID, r: 1_000_000, pk };
		if (el.t !== "connector") tag.p = [-10_000_000, -10_000_000, 10_000_000, 10_000_000];
		tag.s = TAG_WORST_STYLE;
		if ((el.t === "shape" || el.t === "table") && el.sh) tag.sh = el.sh;
		if (el.t === "connector" && el.edgeMeta) tag.e = el.edgeMeta;
		if (el.t === "table" && el.cols) tag.c = el.cols;
		if (el.ro) tag.ro = el.ro;
		if (el.t === "shape") tag.st = TAG_WORST_SHAPE_TYPE;
		const bytes = utf8Bytes(JSON.stringify(tag));
		if (bytes > limits.TAG_MAX_BYTES) fail(el.key, bytes, limits.TAG_MAX_BYTES, "bytes of FigJam plugin data");
	}
}

/** Build budget (§20): min(180 000, 15 000 + 30·nodes + 4·cells + 20·routeChecks + replace reserve) ms. */
export function buildBudgetMs(plannedNodes: number, tableCells: number, routeChecks: number, replaceReserveMs = 0): number {
	return Math.min(180_000, 15_000 + 30 * plannedNodes + 4 * tableCells + 20 * routeChecks + replaceReserveMs);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const KIND_NAMES: Record<DiagramKind, string> = {
	flowchart: "Flowchart",
	state: "State diagram",
	sequence: "Sequence diagram",
	er: "ER diagram",
	gantt: "Gantt chart",
	architecture: "Architecture diagram",
	graph: "Diagram",
};

export function defaultDiagramName(kind: DiagramKind): string {
	return KIND_NAMES[kind];
}

const LINE_TYPES = { elbowed: "ELBOWED", straight: "STRAIGHT", curved: "CURVED" } as const;

function runsFor(label: RichText, base: FontKey): Run[] | undefined {
	const fr = fontRuns(label.runs, base);
	return fr ? fr.map((r) => [r.start, r.end, r.font] as Run) : undefined;
}

/** Rounds to whole pixels; FigJam stores fractional positions, but plan geometry is integral. */
function r0(n: number): number {
	return Math.round(n);
}

interface NodePaint {
	fill: string | null;
	fillOpacity?: number;
	stroke: string | null;
	textColor: string;
}

/** Theme default → explicit style (snapped in palette mode) → text color by contrast (§11.3–11.5). */
function nodePaint(node: DNode, style: ResolvedStyle, sink: WarningSink): NodePaint {
	const theme = themePaint(style.theme, themeRoleForNode(node), style.colorMode);
	let fillRgba = theme.fill;
	let fill: string | null = theme.fill ? toHex(theme.fill) : null;
	let stroke: string | null = theme.stroke ? toHex(theme.stroke) : null;
	let fillOpacity: number | undefined;
	if (node.style.fill) {
		const fc = finalizeColor(node.style.fill, "fill", style.colorMode, sink, `${node.id} fill`);
		if (!fc) {
			fill = null;
			fillRgba = null;
		} else {
			fill = fc.hex;
			fillRgba = parseHex(fc.hex);
			if (fc.opacity !== undefined) fillOpacity = fc.opacity;
			// A snapped fill brings its coordinated stroke unless a stroke is given.
			if (!node.style.stroke && fc.strokeHex) stroke = fc.strokeHex;
		}
	}
	if (node.style.stroke) {
		const sc = finalizeColor(node.style.stroke, "stroke", style.colorMode, sink, `${node.id} stroke`);
		stroke = sc ? sc.hex : null;
	}
	let textColor: string;
	if (node.style.textColor && node.style.textColor.a > 0) {
		// Text colors aren't palette roles: kept as given, with a warning under 3:1.
		checkTextContrast(node.style.textColor, fillRgba, sink, node.id);
		textColor = toHex(node.style.textColor);
	} else {
		textColor = toHex(pickTextColor(fillRgba));
	}
	const out: NodePaint = { fill, stroke, textColor };
	if (fillOpacity !== undefined) out.fillOpacity = fillOpacity;
	return out;
}

/** FigJam's default sticky color, for stickies without a color. */
const DEFAULT_STICKY = toHex((STICKY_COLORS.find((s) => s.name === "YELLOW") ?? STICKY_COLORS[0]).rgba);

/** The predicted route's end (or the rect's center), in diagram space. */
function attachedAt(route: readonly Point[], which: "start" | "end", rect: Rect | undefined): [number, number] {
	const p = route.length ? (which === "start" ? route[0] : route[route.length - 1]) : rect ? { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 } : { x: 0, y: 0 };
	return [r0(p.x), r0(p.y)];
}

/** Where the title TEXT goes with container none: in the band the layout reserved above the content. */
export function titleRectOf(layout: Pick<GraphDiagramLayout, "padding" | "size">): Rect {
	return {
		x: layout.padding.side,
		y: Math.max(0, layout.padding.top - 72),
		w: Math.min(TITLE_WRAP, Math.max(1, layout.size.w - 2 * layout.padding.side)),
		h: Math.ceil(TITLE_FONT_SIZE * 1.21),
	};
}

/**
 * The drawn content's box in diagram space with container none (nodes,
 * sections and the title): its top-left becomes the plan origin, and its size
 * is what placement should find room for.
 */
export function contentBox(layout: Pick<GraphDiagramLayout, "nodes" | "groups" | "padding" | "size">, title?: string): Rect {
	const rects: Rect[] = [...layout.nodes.values(), ...layout.groups.values()];
	if (title) rects.push(titleRectOf(layout));
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const r of rects) {
		if (r.x < minX) minX = r.x;
		if (r.y < minY) minY = r.y;
		if (r.x + r.w > maxX) maxX = r.x + r.w;
		if (r.y + r.h > maxY) maxY = r.y + r.h;
	}
	if (!Number.isFinite(minX)) return { x: 0, y: 0, w: 0, h: 0 };
	return { x: r0(minX), y: r0(minY), w: r0(maxX - minX), h: r0(maxY - minY) };
}

// ---------------------------------------------------------------------------
// Graph-like kinds: flowchart, state, ER, JSON graph
// ---------------------------------------------------------------------------

export function buildGraphPlan(ctx: PlanContext, graph: GraphModel, layout: GraphDiagramLayout): { plan: DiagramPlan; info: PlanInfo } {
	const { style, warnings: sink } = ctx;
	const st = new GraphStructure(graph);
	const hasRoot = ctx.container === "section";

	const sections: SectionElement[] = [];
	const bodies: PlanElement[] = [];
	const connectors: ConnectorElement[] = [];
	const texts: TextElement[] = [];
	const groupsLayer: GroupElement[] = [];
	const placed = new Map<string, { parent: string | null; rect: Rect; t: PlanElement["t"] }>();
	const connectorInfo = new Map<string, { from: string | null; to: string | null; edgeIndex: number }>();
	const usedFonts = new Set<FontKey>();
	let tableCells = 0;

	// With container none there is no root box: diagram space is shifted so the
	// content's top-left (title included) becomes (0, 0), which is what `origin`
	// places. A replace then lands on the old content's top-left exactly.
	const titleText = !hasRoot && ctx.title ? ctx.title : undefined;
	const shift: Point = { x: 0, y: 0 };
	if (!hasRoot) {
		const box = contentBox(layout, titleText);
		shift.x = box.x;
		shift.y = box.y;
	}

	// Section elements in parent-first order, so a parent exists before its children.
	const sectionOrder = [...graph.groups]
		.map((g, i) => ({ g, i, depth: st.depth(g.id) }))
		.sort((a, b) => a.depth - b.depth || a.i - b.i)
		.map((x) => x.g);

	/** Nearest enclosing group that has a section rect. */
	const sectionParent = (id: string): string | null => {
		for (const gid of st.chain(id)) if (layout.groups.has(gid)) return gid;
		return null;
	};
	const parentRectOf = (parentGroup: string | null): Rect => {
		if (parentGroup === null) return { x: 0, y: 0, w: layout.size.w, h: layout.size.h };
		return layout.groups.get(parentGroup) as Rect;
	};
	const rel = (r: Rect, parentGroup: string | null): { x: number; y: number } => {
		const p = parentRectOf(parentGroup);
		return { x: r0(r.x - p.x), y: r0(r.y - p.y) };
	};

	// Sibling index per parent, for tint cycling.
	const siblingIndex = new Map<string, number>();
	{
		const counters = new Map<string | null, number>();
		for (const g of graph.groups) {
			const p = st.parentOfGroup(g.id);
			const n = counters.get(p) ?? 0;
			siblingIndex.set(g.id, n);
			counters.set(p, n + 1);
		}
	}

	for (const g of sectionOrder) {
		const rect = layout.groups.get(g.id);
		if (!rect) continue;
		const parent = sectionParent(g.id);
		const key = groupKey(g.id);
		let fill: string | undefined;
		if (g.style.fill) {
			const fc = finalizeColor(g.style.fill, "section", style.colorMode, sink, `${g.id} fill`);
			fill = fc ? fc.hex : undefined;
		} else {
			fill = toHex(themeSectionTint(style.theme, st.depth(g.id) - 1, siblingIndex.get(g.id) ?? 0, style.colorMode));
		}
		const { x, y } = rel(rect, parent);
		const el: SectionElement = { t: "section", key, parent: parent === null ? null : groupKey(parent), x, y, w: r0(rect.w), h: r0(rect.h), name: g.label.text || g.id };
		if (fill) el.fill = fill;
		if (g.role !== "subgraph") el.ro = g.role;
		sections.push(el);
		placed.set(key, { parent: el.parent, rect, t: "section" });
	}

	const pseudo = themePaint(style.theme, "pseudo", style.colorMode);
	const pseudoFill = pseudo.fill ? toHex(pseudo.fill) : "#1E1E1E";
	const entities = layout.entities;
	const decor = layout.decor;

	for (const n of graph.nodes) {
		const rect = layout.nodes.get(n.id);
		if (!rect) continue;
		const parent = sectionParent(n.id);
		const parentKey = parent === null ? null : groupKey(parent);
		const key = nodeKey(n.id);
		const { x, y } = rel(rect, parent);
		const w = r0(rect.w);
		const h = r0(rect.h);
		const info = shapeInfo(n.shape);
		const ent = entities?.get(n.id);

		if (ent && ent.style === "table" && ent.table) {
			const header = themePaint(style.theme, "erHeader", style.colorMode);
			let headerFill = header.fill ? toHex(header.fill) : undefined;
			if (n.style.fill) {
				const fc = finalizeColor(n.style.fill, "fill", style.colorMode, sink, `${n.id} fill`);
				headerFill = fc ? fc.hex : undefined;
			}
			const el: TableElement = {
				t: "table",
				key,
				parent: parentKey,
				x,
				y,
				cells: ent.table.cells.map((row) => [...row]),
				colWidths: [...ent.table.colWidths],
				fontSize: 14,
				cols: ent.table.cols.join(","),
				sh: n.shape,
				ro: n.role,
			};
			if (headerFill) el.headerFill = headerFill;
			tableCells += el.cells.length * (el.cells[0]?.length ?? 0);
			usedFonts.add("bold").add("medium");
			bodies.push(el);
			placed.set(key, { parent: parentKey, rect, t: "table" });
			continue;
		}

		if (n.role === "sticky") {
			let color = DEFAULT_STICKY;
			if (n.style.fill) {
				const fc = finalizeColor(n.style.fill, "sticky", style.colorMode, sink, `${n.id} color`);
				if (fc) color = fc.hex;
			}
			const el: StickyElement = { t: "sticky", key, parent: parentKey, x, y, text: n.label.text, color, wide: w > FIXED_SIZES.sticky.w, ro: "sticky" };
			bodies.push(el);
			placed.set(key, { parent: parentKey, rect, t: "sticky" });
			continue;
		}

		const paint = nodePaint(n, style, sink);
		// Entity shapes are measured in medium with a bold name run (er-layout), so build them the same way.
		const base: FontKey = ent && ent.style === "shape" ? "medium" : fontKeyFor(n.style.bold, n.style.italic);
		const label: RichText = ent && ent.style === "shape" && ent.shapeLabel ? ent.shapeLabel : n.label;
		const fontSize = n.style.fontSize ?? (n.role === "note" ? NOTE_FONT_SIZE : style.fontSize);
		const el: ShapeElement = {
			t: "shape",
			key,
			parent: parentKey,
			x,
			y,
			w,
			h,
			shapeType: n.role === "note" || (ent && ent.style === "shape") ? "SQUARE" : info.figjam,
			text: label.text,
			font: base,
			fontSize,
			fill: paint.fill,
			stroke: paint.stroke,
			textColor: paint.textColor,
			sh: n.shape,
		};
		if (n.role !== "node") el.ro = n.role === "note" ? `note-${n.noteFor?.side ?? "right"}` : n.role;
		if (paint.fillOpacity !== undefined) el.fillOpacity = paint.fillOpacity;
		const runs = runsFor(label, base);
		if (runs) el.runs = runs;
		if (label.link) el.link = label.link;
		if (n.style.strokeWidth !== undefined) el.strokeWeight = n.style.strokeWidth;
		if (n.style.dash && n.style.dash.length) el.dash = [...n.style.dash];
		if (n.style.opacity !== undefined) el.opacity = n.style.opacity;

		// Fixed renders: no text, special fills (§12.3 fixed-size roles).
		const d = decor?.get(n.id);
		const render = d ? d.render : n.role === "start" ? "start" : n.role === "end" ? "bullseye" : null;
		let inner: Rect | null = null;
		if (render === "start" || info.render === "small-circle" || info.render === "filled-circle") {
			Object.assign(el, { shapeType: "ELLIPSE", text: "", fill: n.style.fill ? el.fill : pseudoFill, stroke: null });
			delete el.runs;
		} else if (render === "bullseye" || info.render === "bullseye") {
			Object.assign(el, { shapeType: "ELLIPSE", text: "", fill: "#FFFFFF", stroke: pseudoFill, strokeWeight: 2 });
			delete el.runs;
			const iw = FIXED_SIZES.endBullseyeInner.w;
			const ih = FIXED_SIZES.endBullseyeInner.h;
			inner = d?.inner ?? { x: Math.round(rect.x + (rect.w - iw) / 2), y: Math.round(rect.y + (rect.h - ih) / 2), w: iw, h: ih };
		} else if (render === "choice") {
			Object.assign(el, { shapeType: "DIAMOND", text: "" });
			delete el.runs;
		} else if (render === "bar" || info.render === "bar" || n.role === "fork" || n.role === "join") {
			Object.assign(el, { shapeType: "SQUARE", text: "", fill: n.style.fill ? el.fill : pseudoFill, stroke: null });
			delete el.runs;
		} else if (info.render === "text-like" || n.role === "text") {
			if (!n.style.fill) el.fill = null;
			if (!n.style.stroke) el.stroke = null;
		} else if (info.render === "double-circle") {
			el.shapeType = "ELLIPSE";
			if (el.strokeWeight === undefined) el.strokeWeight = 4;
		}
		if (el.text) usedFonts.add(base);
		for (const r of el.runs ?? []) usedFonts.add(r[2]);
		if (!el.text) {
			delete el.link;
			delete el.textColor;
		}
		bodies.push(el);
		placed.set(key, { parent: parentKey, rect, t: "shape" });

		if (inner) {
			const innerKey = extraKey("bullseye", n.id);
			const ip = rel(inner, parent);
			const innerEl: ShapeElement = {
				t: "shape",
				key: innerKey,
				parent: parentKey,
				x: ip.x,
				y: ip.y,
				w: inner.w,
				h: inner.h,
				shapeType: "ELLIPSE",
				text: "",
				font: "medium",
				fontSize: style.fontSize,
				fill: pseudoFill,
				stroke: null,
				sh: "f-circ",
			};
			bodies.push(innerEl);
			placed.set(innerKey, { parent: parentKey, rect: inner, t: "shape" });
			// The bullseye is two ellipses in a group; connectors attach to the
			// outer one, so the group is skipped when FigJam refuses group children.
			if (ctx.caps.connectToGroupChild) {
				groupsLayer.push({ t: "group", key: extraKey("endgroup", n.id), parent: parentKey, name: n.id, children: [key, innerKey] });
			}
		}
	}

	// Connectors
	const lca = (a: { id: string; kind: "node" | "group" }, b: { id: string; kind: "node" | "group" }): string | null => {
		const chainA = st.chain(a.id).filter((g) => layout.groups.has(g));
		const chainB = new Set(st.chain(b.id).filter((g) => layout.groups.has(g)));
		for (const g of chainA) if (chainB.has(g)) return g;
		return null;
	};
	const connectorColor = toHex(themeConnectorColor(style.theme, style.colorMode));
	const modelEdges = graph.edges;
	for (const e of layout.edges) {
		if (e.invisible || e.skipped) continue;
		const me = modelEdges[e.index];
		if (!me) continue;
		const fromKey = endKey(e.attachFrom, placed);
		const toKey = endKey(e.attachTo, placed);
		const fromRect = fromKey ? placed.get(fromKey)?.rect : undefined;
		const toRect = toKey ? placed.get(toKey)?.rect : undefined;
		const fromEnd = makeEnd(fromKey, e.fromMagnet, e.attachFrom, st, placed, attachedAt(e.route, "start", fromRect), me.via?.from);
		const toEnd = makeEnd(toKey, e.toMagnet, e.attachTo, st, placed, attachedAt(e.route, "end", toRect), me.via?.to);
		const parentGroup = lca(e.attachFrom, e.attachTo);
		const el: ConnectorElement = {
			t: "connector",
			key: e.key,
			parent: parentGroup === null ? null : groupKey(parentGroup),
			from: fromEnd,
			to: toEnd,
			lineType: LINE_TYPES[e.lineType],
			startCap: me.startCap,
			endCap: me.endCap,
			edgeMeta: { from: me.from, to: me.to, line: me.line, minLength: me.minLength },
		};
		let stroke = connectorColor;
		if (me.style.stroke) {
			const fc = finalizeColor(me.style.stroke, "connector", style.colorMode, sink, `${me.from} → ${me.to}`);
			if (fc) stroke = fc.hex;
		}
		el.stroke = stroke;
		if (me.style.strokeWidth !== undefined) el.weight = me.style.strokeWidth;
		else if (me.line === "thick") el.weight = "thick";
		if (me.style.dash !== undefined) {
			if (me.style.dash.length) el.dash = [...me.style.dash];
		} else if (me.line === "dotted") {
			el.dash = [...DOTTED_DASH];
		}
		const req = edgeLabelRequest(me);
		if (req && me.label) {
			el.label = req.text;
			if (req.text !== me.label.text) el.logicalLabel = me.label.text;
			el.labelFontSize = req.fontSize;
			const runs = runsFor(me.label, "medium");
			if (runs) el.labelRuns = runs;
			usedFonts.add("medium");
			for (const r of runs ?? []) usedFonts.add(r[2]);
			if (me.style.textColor && me.style.textColor.a > 0) el.labelColor = toHex(me.style.textColor);
		}
		connectors.push(el);
		connectorInfo.set(e.key, { from: fromKey, to: toKey, edgeIndex: e.index });
	}

	// Title TEXT (container none only): above the content, in the band the layout reserved.
	if (titleText) {
		const tr = titleRectOf(layout);
		const el: TextElement = { t: "text", key: extraKey("title", 0), parent: null, x: tr.x, y: tr.y, text: titleText, fontSize: TITLE_FONT_SIZE, font: TITLE_FONT };
		texts.push(el);
		usedFonts.add(TITLE_FONT);
	}

	// Container none: shift top-level coordinates so the content's top-left is (0, 0).
	if (!hasRoot) {
		for (const el of [...sections, ...bodies, ...texts]) {
			if (el.parent !== null) continue;
			if ("x" in el && "y" in el) {
				el.x -= shift.x;
				el.y -= shift.y;
			}
		}
		for (const c of connectors) {
			for (const end of [c.from, c.to]) {
				if ("key" in end) {
					end.at = [end.at[0] - shift.x, end.at[1] - shift.y];
				} else {
					end.x -= shift.x;
					end.y -= shift.y;
				}
			}
		}
	}

	const elements: PlanElement[] = [...sections, ...bodies, ...connectors, ...texts, ...groupsLayer];
	checkElementTags(elements, hasRoot, ctx.limits);
	const plannedNodes = elements.length + (hasRoot ? 1 : 0);
	if (plannedNodes > ctx.limits.MAX_PLANNED_NODES) {
		throw new DiagramError({
			code: "LIMIT_EXCEEDED",
			message: `The diagram needs ${formatCount(plannedNodes)} FigJam nodes; the limit is ${formatCount(ctx.limits.MAX_PLANNED_NODES)}${ctx.limits.MODE === "cloud" ? " in Cloud Mode" : ""}.`,
			details: { limit: "plannedNodes", value: plannedNodes, max: ctx.limits.MAX_PLANNED_NODES, mode: ctx.limits.MODE },
		});
	}

	const keys = [...(hasRoot ? [ROOT_KEY] : []), ...elements.map((e) => e.key)];
	const driftCheck: Array<[string, number, number]> = [];
	for (const el of bodies) {
		const p = placed.get(el.key);
		if (p) driftCheck.push([el.key, r0(p.rect.w), r0(p.rect.h)]);
	}
	const routeCheck = riskyConnectors(layout.edges, connectorInfo, ctx.limits.MAX_ROUTE_CHECKS);
	const meta = buildMeta(
		{
			diagramId: ctx.diagramId,
			kind: ctx.kind,
			title: ctx.title,
			revision: ctx.revision,
			createdAt: ctx.createdAt,
			updatedAt: ctx.updatedAt,
			tool: ctx.tool ?? "figjam_generate_diagram",
			serverVersion: ctx.serverVersion,
			source: ctx.source,
			options: ctx.options,
			keys,
			direction: graph.direction,
		},
		ctx.limits,
	);

	// The root's top-left, or with container none the content's top-left, lands on the placement point.
	const placement = ctx.placement;
	const origin = { x: placement.origin.x, y: placement.origin.y };
	const root = hasRoot
		? { name: ctx.title || defaultDiagramName(ctx.kind), w: r0(layout.size.w), h: r0(layout.size.h), fill: toHex(themeRootFill(style.theme)) }
		: null;

	const plan: DiagramPlan = {
		v: 2,
		diagramId: ctx.diagramId,
		revision: ctx.revision,
		kind: ctx.kind,
		origin,
		root,
		fonts: ctx.fonts,
		usedFonts: FONT_KEYS.filter((k) => usedFonts.has(k)),
		fontSet: fontSetCopy(),
		fallbacks: fallbacksCopy(),
		floatingSpace: ctx.caps.floatingSpace,
		defaultConnectorWeight: ctx.caps.defaultConnectorWeight,
		elements,
		meta: meta.json,
		driftCheck,
		routeCheck,
		view: { zoom: ctx.view.zoom, select: ctx.view.select },
		budgetMs: buildBudgetMs(plannedNodes, tableCells, routeCheck.length, ctx.replace?.reserveMs ?? 0),
		maxSvgChars: ctx.limits.MAX_ROUTE_SVG_BYTES,
	};
	if (ctx.title !== undefined) plan.title = ctx.title;
	if (placement.parentId !== undefined) plan.parentId = placement.parentId;
	if (placement.insertIndex !== undefined) plan.insertIndex = placement.insertIndex;
	if (placement.parentResize) plan.parentResize = { ...placement.parentResize };
	if (ctx.replace) plan.replace = { ...ctx.replace };

	return {
		plan,
		info: { plannedNodes, tableCells, keys, placed, connectors: connectorInfo, shift: { ...shift } },
	};
}

/** FONT_SET and its fallback chains as plain JSON for the payload: the build falls back along them if a measured font fails to load. */
function fontSetCopy(): Record<FontKey, FontName> {
	const out = {} as Record<FontKey, FontName>;
	for (const k of FONT_KEYS) out[k] = { family: FONT_SET[k].family, style: FONT_SET[k].style };
	return out;
}

function fallbacksCopy(): Record<FontKey, FontKey[]> {
	const out = {} as Record<FontKey, FontKey[]>;
	for (const k of FONT_KEYS) out[k] = [...FONT_FALLBACKS[k]];
	return out;
}

/** The element a connector end attaches to: the node's shape or the group's section, if it was planned. */
function endKey(end: { id: string; kind: "node" | "group" }, placed: ReadonlyMap<string, unknown>): string | null {
	const key = end.kind === "group" ? groupKey(end.id) : nodeKey(end.id);
	return placed.has(key) ? key : null;
}

function makeEnd(
	key: string | null,
	magnet: Magnet,
	end: { id: string; kind: "node" | "group" },
	st: GraphStructure,
	placed: ReadonlyMap<string, unknown>,
	at: [number, number],
	/** The node the source named for this end (architecture `{group}` edges), preferred over the group's anchor. */
	via?: string,
): End {
	if (key === null) return { x: at[0], y: at[1] };
	const out: AttachedEnd = { key, magnet, at };
	if (end.kind === "group") {
		const anchor = via !== undefined && placed.has(nodeKey(via)) ? via : st.anchor(end.id);
		if (anchor !== null && placed.has(nodeKey(anchor))) out.fallbackKey = nodeKey(anchor);
	}
	return out;
}

/**
 * Connectors worth checking against FigJam's real route (§13.2 step 6):
 * attached, elbowed, and flagged risky by the magnet pass (score above zero,
 * rank span over one, or a back edge). Riskiest first. Curved connectors aren't
 * exported: FigJam's SVG draws them as outlined curves, and the route
 * extractor (svg-path.ts) reconstructs axis-aligned elbow routes only.
 */
function riskyConnectors(
	edges: readonly EdgeLayout[],
	info: ReadonlyMap<string, { from: string | null; to: string | null }>,
	max: number,
): string[] {
	return edges
		.filter((e) => {
			const c = info.get(e.key);
			return !!c && c.from !== null && c.to !== null && e.risky && !e.skipped && !e.invisible && e.lineType === "elbowed";
		})
		.sort((a, b) => b.score - a.score || a.index - b.index)
		.slice(0, max)
		.map((e) => e.key);
}

// ---------------------------------------------------------------------------
// Sequence and gantt: elements already laid out in diagram space
// ---------------------------------------------------------------------------

/** A rect drawn as a text-less shape when FigJam refuses createRectangle (§13.6 step 7). */
function rectAsShape(el: RectElement): ShapeElement {
	const out: ShapeElement = {
		t: "shape",
		key: el.key,
		parent: el.parent,
		x: el.x,
		y: el.y,
		w: Math.max(1, el.w),
		h: Math.max(1, el.h),
		shapeType: el.radius ? "ROUNDED_RECTANGLE" : "SQUARE",
		text: "",
		font: "medium",
		fontSize: 12,
		fill: el.fill ?? null,
		stroke: el.stroke ?? null,
		sh: "rect",
	};
	if (el.fillOpacity !== undefined) out.fillOpacity = el.fillOpacity;
	if (el.strokeWeight !== undefined) out.strokeWeight = el.strokeWeight;
	if (el.dash) out.dash = [...el.dash];
	if (el.locked) out.locked = true;
	return out;
}

/** A horizontal line drawn as a floating STRAIGHT connector without caps when FigJam refuses createLine. */
function lineAsConnector(el: LineElement): ConnectorElement {
	const out: ConnectorElement = {
		t: "connector",
		key: el.key,
		parent: el.parent,
		from: { x: el.x, y: el.y },
		to: { x: el.x + el.length, y: el.y },
		lineType: "STRAIGHT",
		startCap: "NONE",
		endCap: "NONE",
		stroke: el.stroke,
	};
	if (el.strokeWeight !== undefined) out.weight = el.strokeWeight;
	if (el.dash) out.dash = [...el.dash];
	if (el.locked) out.locked = true;
	return out;
}

/**
 * Plan for a kind whose layout already produced positioned elements (sequence,
 * gantt). Everything sits in the root, so parent-relative coordinates equal
 * diagram coordinates; with container none they are shifted so the content's
 * top-left (title included) is (0, 0), exactly like buildGraphPlan.
 *
 * No drift or route checks are requested: these layouts have no relayout
 * path yet, so the build finalizes itself in pass 2.
 */
export function buildDrawingPlan(ctx: PlanContext, drawing: Drawing): { plan: DiagramPlan; info: PlanInfo } {
	const hasRoot = ctx.container === "section";
	const usedFonts = new Set<FontKey>();
	const placed = new Map<string, { parent: string | null; rect: Rect; t: PlanElement["t"] }>();
	const connectorInfo = new Map<string, { from: string | null; to: string | null; edgeIndex: number }>();
	const canRect = ctx.caps.createRectangle !== false;
	const canLine = ctx.caps.createLine !== false;

	const layered: Array<{ layer: number; el: PlanElement; rect: Rect; i: number }> = [];
	drawing.items.forEach((it, i) => {
		let el: PlanElement = structuredCloneElement(it.el);
		// Substitutes keep their layer, so z-order is the same either way.
		if (el.t === "rect" && !canRect) el = rectAsShape(el);
		else if (el.t === "line" && !canLine) el = lineAsConnector(el);
		layered.push({ layer: it.layer, el, rect: it.rect, i });
	});

	const titleText = !hasRoot && ctx.title ? ctx.title : undefined;
	const shift: Point = { x: 0, y: 0 };
	if (!hasRoot) {
		// The same origin drawingContentBox gives and a replace measures: connectors left out.
		const box = drawingContentBox(drawing, titleText, { createLine: canLine });
		shift.x = box.x;
		shift.y = box.y;
	}
	if (titleText) {
		const tr = titleRectOf(drawing);
		layered.push({ layer: 7, el: { t: "text", key: extraKey("title", 0), parent: null, x: tr.x, y: tr.y, text: titleText, fontSize: TITLE_FONT_SIZE, font: TITLE_FONT }, rect: tr, i: layered.length });
	}
	layered.sort((a, b) => a.layer - b.layer || a.i - b.i);

	const elements: PlanElement[] = [];
	let edgeIndex = 0;
	for (const { el, rect } of layered) {
		if (shift.x || shift.y) {
			if (el.t === "connector") {
				for (const end of [el.from, el.to]) {
					if ("key" in end) end.at = [end.at[0] - shift.x, end.at[1] - shift.y];
					else {
						end.x -= shift.x;
						end.y -= shift.y;
					}
				}
			} else if (el.t !== "group") {
				el.x -= shift.x;
				el.y -= shift.y;
			}
		}
		if (el.t === "shape" || el.t === "text") {
			if (el.text) usedFonts.add(el.font);
			for (const r of el.runs ?? []) usedFonts.add(r[2]);
		} else if (el.t === "connector") {
			if (el.label) {
				usedFonts.add("medium");
				for (const r of el.labelRuns ?? []) usedFonts.add(r[2]);
			}
			const from = "key" in el.from ? el.from.key : null;
			const to = "key" in el.to ? el.to.key : null;
			connectorInfo.set(el.key, { from, to, edgeIndex: edgeIndex++ });
		}
		if (el.t !== "group") placed.set(el.key, { parent: null, rect, t: el.t });
		elements.push(el);
	}

	checkElementTags(elements, hasRoot, ctx.limits);
	const plannedNodes = elements.length + (hasRoot ? 1 : 0);
	if (plannedNodes > ctx.limits.MAX_PLANNED_NODES) {
		throw new DiagramError({
			code: "LIMIT_EXCEEDED",
			message: `The diagram needs ${formatCount(plannedNodes)} FigJam nodes; the limit is ${formatCount(ctx.limits.MAX_PLANNED_NODES)}${ctx.limits.MODE === "cloud" ? " in Cloud Mode" : ""}.`,
			details: { limit: "plannedNodes", value: plannedNodes, max: ctx.limits.MAX_PLANNED_NODES, mode: ctx.limits.MODE },
		});
	}
	const keys = [...(hasRoot ? [ROOT_KEY] : []), ...elements.map((e) => e.key)];
	const meta = buildMeta(
		{
			diagramId: ctx.diagramId,
			kind: ctx.kind,
			title: ctx.title,
			revision: ctx.revision,
			createdAt: ctx.createdAt,
			updatedAt: ctx.updatedAt,
			tool: ctx.tool ?? "figjam_generate_diagram",
			serverVersion: ctx.serverVersion,
			source: ctx.source,
			options: ctx.options,
			keys,
		},
		ctx.limits,
	);
	const placement = ctx.placement;
	const plan: DiagramPlan = {
		v: 2,
		diagramId: ctx.diagramId,
		revision: ctx.revision,
		kind: ctx.kind,
		origin: { x: placement.origin.x, y: placement.origin.y },
		root: hasRoot
			? { name: ctx.title || defaultDiagramName(ctx.kind), w: r0(drawing.size.w), h: r0(drawing.size.h), fill: toHex(themeRootFill(ctx.style.theme)) }
			: null,
		fonts: ctx.fonts,
		usedFonts: FONT_KEYS.filter((k) => usedFonts.has(k)),
		fontSet: fontSetCopy(),
		fallbacks: fallbacksCopy(),
		floatingSpace: ctx.caps.floatingSpace,
		defaultConnectorWeight: ctx.caps.defaultConnectorWeight,
		elements,
		meta: meta.json,
		driftCheck: [],
		routeCheck: [],
		view: { zoom: ctx.view.zoom, select: ctx.view.select },
		budgetMs: buildBudgetMs(plannedNodes, 0, 0, ctx.replace?.reserveMs ?? 0),
		maxSvgChars: ctx.limits.MAX_ROUTE_SVG_BYTES,
	};
	if (ctx.title !== undefined) plan.title = ctx.title;
	if (placement.parentId !== undefined) plan.parentId = placement.parentId;
	if (placement.insertIndex !== undefined) plan.insertIndex = placement.insertIndex;
	if (placement.parentResize) plan.parentResize = { ...placement.parentResize };
	if (ctx.replace) plan.replace = { ...ctx.replace };
	return { plan, info: { plannedNodes, tableCells: 0, keys, placed, connectors: connectorInfo, shift: { ...shift } } };
}

/**
 * The drawn content box of a drawing with container none. Its top-left becomes
 * the origin, and it leaves connectors out of that corner (lines drawn as
 * connectors too, when FigJam refuses createLine), because a replace finds the
 * old origin from the diagram's non-connector nodes: a connector's box depends
 * on how FigJam routes it, so counting it would move the diagram on every
 * replace. Connectors still count toward the far edges (the room to find).
 */
export function drawingContentBox(drawing: Drawing, title?: string, opts: { createLine?: boolean } = {}): Rect {
	const canLine = opts.createLine !== false;
	const rects: Array<{ r: Rect; corner: boolean }> = drawing.items.map((it) => ({ r: it.rect, corner: !(it.el.t === "connector" || (it.el.t === "line" && !canLine)) }));
	if (title) rects.push({ r: titleRectOf(drawing), corner: true });
	const cornerRects = rects.some((x) => x.corner) ? rects.filter((x) => x.corner) : rects;
	let minX = Infinity;
	let minY = Infinity;
	let maxX = -Infinity;
	let maxY = -Infinity;
	for (const { r } of cornerRects) {
		minX = Math.min(minX, r.x);
		minY = Math.min(minY, r.y);
	}
	for (const { r } of rects) {
		maxX = Math.max(maxX, r.x + r.w);
		maxY = Math.max(maxY, r.y + r.h);
	}
	if (!Number.isFinite(minX)) return { x: 0, y: 0, w: 0, h: 0 };
	return { x: r0(minX), y: r0(minY), w: r0(maxX - minX), h: r0(maxY - minY) };
}

/** Plan elements are plain JSON, so a JSON round-trip is a faithful deep copy (layouts stay reusable). */
function structuredCloneElement(el: PlanElement): PlanElement {
	return JSON.parse(JSON.stringify(el)) as PlanElement;
}
