/**
 * Reverse conversion (spec §16): READ-script records → Mermaid and a JSON
 * graph that figjam_generate_diagram accepts.
 *
 * Two front ends build one small reverse IR (RevGraph):
 * - generated diagrams rebuild it from their tags (element keys, logical
 *   labels, abstract shapes, roles, edge meta) plus what FigJam holds now;
 * - hand-drawn boards infer it from shapes, sections and attached connectors.
 * Four serializers write it back (flowchart, stateDiagram-v2, erDiagram,
 * architecture-beta), and one writes the JSON graph.
 *
 * Validity is the contract (§16.3): every id that Mermaid or GRAPH_ID can't
 * take is remapped (idMap), labels are escaped with entity codes the parser
 * decodes, labels over the graphSchema caps are truncated in both outputs,
 * and an over-cap graph is omitted rather than emitted invalid. Everything
 * here is pure and Worker-safe, and every id-keyed table is a Map: board
 * labels like `__proto__` are ordinary strings.
 */

import { parseDgmTag, type DgmMeta, type DgmTag, type ReadRecord } from "./board-data.js";
import { WarningSink } from "./errors.js";
import { nullProtoRecord, parseKey, utf8Bytes } from "./ids.js";
import { graphFromJson } from "./json-graph.js";
import { LOCAL_LIMITS } from "./limits.js";
import { parseMermaid } from "./mermaid/index.js";
import { defaultDiagramName } from "./plan.js";
import { CAPS, type Cap, type Direction, type ErAttribute, type GraphKind, type GraphModel, type LineType, type Side } from "./model.js";
import { GRAPH_ID, graphSchema, type GraphInput } from "./schemas.js";
import {
	classicDelimiters,
	FIGJAM_TO_NODE_SHAPE,
	isFigJamShapeType,
	resolveJsonShape,
	shapeInfo,
	type FigJamShapeType,
	type NodeShape,
} from "./shapes.js";
import { parseHex, pickTextColor, STICKY_COLORS, themeConnectorColor, themePaint, themeRoleForNode, toHex, type ColorMode, type ThemeName } from "./style.js";

// ---------------------------------------------------------------------------
// Reverse IR
// ---------------------------------------------------------------------------

export type RevNodeKind = "shape" | "sticky" | "text" | "table";

export interface RevNode {
	/** Output id (after remapping). */
	id: string;
	label: string;
	shape: NodeShape;
	kind: RevNodeKind;
	/** start, end, choice, fork, join, note, entity, junction, … ("node" for a plain one). */
	role: string;
	noteSide?: "left" | "right";
	group?: string;
	fill?: string;
	stroke?: string;
	textColor?: string;
	attributes?: ErAttribute[];
	x: number;
	y: number;
	/** Source order (generated) or geometry order (boards). */
	order: number;
}

export interface RevEdge {
	from: string;
	to: string;
	label?: string;
	line: "solid" | "dotted" | "thick";
	startCap: Cap;
	endCap: Cap;
	minLength: number;
	lineType?: LineType;
	sides?: { from?: Side; to?: Side };
	stroke?: string;
	isNoteLink?: boolean;
	order: number;
}

export interface RevGroup {
	id: string;
	label: string;
	parent?: string;
	role: string;
	direction?: Direction;
	fill?: string;
	order: number;
}

export interface RevGraph {
	kind: GraphKind;
	direction: Direction;
	title?: string;
	nodes: RevNode[];
	edges: RevEdge[];
	groups: RevGroup[];
}

export interface Skipped {
	id: string;
	type: string;
	reason: string;
}

export interface ReverseOutput {
	kind: GraphKind;
	direction: Direction;
	mermaid: string;
	/** Omitted (graphTooLarge) when over the graphSchema caps. */
	graph?: GraphInput;
	idMap?: Record<string, string>;
	graphTooLarge: boolean;
	/** The Mermaid was cut at a statement boundary to stay under the output cap. */
	truncated: boolean;
	/** The graph failed generate's own validation (board data can be anything) and was left out. */
	graphInvalid?: boolean;
	counts: { nodes: number; edges: number; groups: number };
}

/** graphSchema caps (§16.3): labels and sizes the JSON output must stay within. */
export const GRAPH_CAPS = Object.freeze({ nodeLabel: 1_000, edgeLabel: 300, groupLabel: 200, nodes: 500, edges: 1_000, groups: 100 });

const CAP_SET: ReadonlySet<string> = new Set(CAPS);
const ARROW_CAPS: ReadonlySet<string> = new Set(["ARROW_LINES", "ARROW_EQUILATERAL", "TRIANGLE_FILLED", "DIAMOND_FILLED"]);
const ERD_CAPS: ReadonlySet<string> = new Set(["ERD_ZERO_OR_ONE", "ERD_EXACTLY_ONE", "ERD_ZERO_OR_MORE", "ERD_ONE_OR_MORE", "ERD_ONE", "ERD_MANY"]);

/** Flowchart keywords (§16.2 step 4) and the words the other diagram types reserve. */
export const RESERVED_IDS: ReadonlySet<string> = new Set([
	"end",
	"graph",
	"flowchart",
	"subgraph",
	"style",
	"class",
	"classDef",
	"click",
	"linkStyle",
	"direction",
	"default",
	"state",
	"note",
	"erDiagram",
	"group",
	"service",
	"junction",
	"align",
	"title",
	"accTitle",
	"accDescr",
	"in",
]);

function asCap(v: string | undefined): Cap {
	return v !== undefined && CAP_SET.has(v) ? (v as Cap) : "NONE";
}

function sideOf(magnet: string | undefined): Side | undefined {
	return magnet === "TOP" || magnet === "BOTTOM" || magnet === "LEFT" || magnet === "RIGHT" ? magnet : undefined;
}

function normText(s: string): string {
	return s.replace(/\r\n|\r/g, "\n").split(String.fromCharCode(0x2028)).join("\n").split(String.fromCharCode(0x2029)).join("\n");
}

// ---------------------------------------------------------------------------
// Ids (§16.2 step 4, §16.3)
// ---------------------------------------------------------------------------

/** True when Mermaid (every supported type) and GRAPH_ID both take the id as written. */
export function isSafeId(id: string): boolean {
	if (!GRAPH_ID.test(id)) return false;
	if (RESERVED_IDS.has(id)) return false;
	if (/--|-\.|==|\.\.|:/.test(id)) return false;
	if (/[-.]$/.test(id)) return false;
	return true;
}

/** ASCII-folded camelCase slug of a label, up to 24 characters (`n` prefix when it starts with a digit). */
export function slugId(label: string): string {
	const folded = label.normalize("NFKD").replace(/[̀-ͯ]/g, "");
	const words = folded.split(/[^A-Za-z0-9]+/).filter((w) => w.length > 0);
	let out = "";
	words.forEach((w, i) => {
		// An all-caps first word ("API", "DB") lowercases whole, so it reads as a word, not "aPI".
		if (i === 0) out += /^[A-Z0-9]+$/.test(w) ? w.toLowerCase() : w.charAt(0).toLowerCase() + w.slice(1);
		else out += w.charAt(0).toUpperCase() + w.slice(1);
	});
	out = out.slice(0, 24);
	if (/^[0-9]/.test(out)) out = `n${out}`.slice(0, 24);
	return out;
}

/** Hands out unique, safe ids; remapped source ids are recorded in idMap. */
export class IdAllocator {
	private readonly used = new Set<string>();
	readonly idMap = new Map<string, string>();

	constructor(private readonly warnings: WarningSink) {}

	reserve(id: string): void {
		this.used.add(id);
	}

	private unique(base: string): string {
		let id = base;
		let n = 2;
		while (this.used.has(id)) id = `${base}_${n++}`;
		this.used.add(id);
		return id;
	}

	/** A source id: kept when safe and free, otherwise remapped (ID_REMAPPED). */
	source(id: string): string {
		if (isSafeId(id) && !this.used.has(id)) {
			this.used.add(id);
			return id;
		}
		const existing = this.idMap.get(id);
		if (existing !== undefined) return existing;
		let base = id.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 56);
		if (!base || !/^[A-Za-z0-9_]/.test(base)) base = "n";
		if (RESERVED_IDS.has(base)) base = `${base}_1`;
		const out = this.unique(base);
		this.idMap.set(id, out);
		this.warnings.add("ID_REMAPPED", { example: `${id.slice(0, 40)} → ${out}` });
		return out;
	}

	/** A generated id for a hand-drawn node: slug of its label, `n1, n2, …` when empty, reserved words get `_n`. */
	generated(label: string, fallbackIndex: number): string {
		let base = slugId(label);
		if (!base) base = `n${fallbackIndex}`;
		if (RESERVED_IDS.has(base)) base = `${base}_n`;
		return this.unique(base);
	}
}

// ---------------------------------------------------------------------------
// Labels (§16.2 step 5): escapes the Mermaid label decoder turns back into the same text
// ---------------------------------------------------------------------------

const ENTITY_AHEAD = /^(\d{1,7}|[A-Za-z][A-Za-z0-9]{0,31});/;
const ICON_AHEAD = /^fa[a-z]?:fa-/;

/**
 * Escapes text for any Mermaid label position: quotes, line breaks, entity-like
 * `#…;`, tag-like `<`, `\n`, `%%`, brackets, braces, `;`, backticks and
 * Font Awesome tokens become entity codes (rich-text.ts decodes them as
 * literal characters, never as markup). `colon` also escapes `:` (architecture).
 */
export function escapeLabel(text: string, opts: { colon?: boolean } = {}): string {
	const s = normText(text);
	let out = "";
	for (let i = 0; i < s.length; i++) {
		const c = s[i];
		const next = s[i + 1];
		switch (c) {
			case '"':
				out += "#quot;";
				continue;
			case "\n":
				out += "<br>";
				continue;
			case "#":
				out += ENTITY_AHEAD.test(s.slice(i + 1, i + 34)) ? "#35;" : "#";
				continue;
			case "<":
				out += next !== undefined && /[A-Za-z/]/.test(next) ? "#lt;" : "<";
				continue;
			case "\\":
				out += next === "n" ? "#92;" : "\\";
				continue;
			case "%":
				out += next === "%" ? "#37;" : "%";
				continue;
			case "[":
				out += "#91;";
				continue;
			case "]":
				out += "#93;";
				continue;
			case "{":
				out += "#123;";
				continue;
			case "}":
				out += "#125;";
				continue;
			case ";":
				out += "#59;";
				continue;
			case "`":
				out += "#96;";
				continue;
			case ":":
				out += opts.colon ? "#58;" : ":";
				continue;
			case "f":
				out += (i === 0 || !/[A-Za-z0-9_]/.test(s[i - 1])) && ICON_AHEAD.test(s.slice(i, i + 8)) ? "#102;" : "f";
				continue;
			default:
				out += c;
		}
	}
	return out;
}

/** Cuts a label to `max` characters with an ellipsis (LABEL_TRUNCATED). */
function capLabel(text: string, max: number, warnings: WarningSink, example: string): string {
	const chars = Array.from(text);
	if (chars.length <= max) return text;
	warnings.add("LABEL_TRUNCATED", { example: example.slice(0, 40) });
	return `${chars.slice(0, max - 1).join("")}…`;
}

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

/** FigJam-only shapeTypes have no Mermaid name; the Mermaid output uses the nearest one (the JSON graph keeps the FigJam type). */
const FIGJAM_ONLY_TO_MERMAID: Readonly<Partial<Record<FigJamShapeType, NodeShape>>> = {
	SHIELD: "rect",
	CHEVRON: "odd",
	PENTAGON: "notch-pent",
	OCTAGON: "hex",
	STAR: "bang",
	PLUS: "rect",
	ARROW_LEFT: "odd",
	ARROW_RIGHT: "odd",
	OR: "cross-circ",
	SPEECH_BUBBLE: "rounded",
};

function mermaidShape(shape: NodeShape): NodeShape {
	if (isFigJamShapeType(shape)) {
		const m = FIGJAM_TO_NODE_SHAPE[shape];
		if (!isFigJamShapeType(m)) return m;
		return FIGJAM_ONLY_TO_MERMAID[shape] ?? "rect";
	}
	return shape;
}

function inverseShape(shapeType: string | undefined): NodeShape {
	if (shapeType && isFigJamShapeType(shapeType)) return FIGJAM_TO_NODE_SHAPE[shapeType];
	return "rect";
}

// ---------------------------------------------------------------------------
// Records → index
// ---------------------------------------------------------------------------

interface Indexed {
	byId: Map<string, ReadRecord>;
	tags: Map<string, DgmTag>;
}

function indexRecords(records: readonly ReadRecord[], warnings: WarningSink): Indexed {
	const byId = new Map<string, ReadRecord>();
	const tags = new Map<string, DgmTag>();
	for (const r of records) {
		if (byId.has(r.id)) continue;
		byId.set(r.id, r);
		if (r.tags?.dgmTag) {
			const t = parseDgmTag(r.tags.dgmTag, warnings, `${r.id}.dgmTag`);
			if (t) tags.set(r.id, t);
		}
	}
	return { byId, tags };
}

function centerOf(r: ReadRecord): { x: number; y: number } {
	const a = r.abs ?? [r.x ?? 0, r.y ?? 0, r.w ?? 0, r.h ?? 0];
	return { x: a[0] + a[2] / 2, y: a[1] + a[3] / 2 };
}

function median(values: number[]): number {
	if (!values.length) return 0;
	const s = [...values].sort((a, b) => a - b);
	const m = Math.floor(s.length / 2);
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Direction from the mean edge vector between attached node centers (§16.2 step 7). */
function inferDirection(edges: ReadonlyArray<{ a: { x: number; y: number }; b: { x: number; y: number } }>): Direction {
	if (!edges.length) return "TB";
	let dx = 0;
	let dy = 0;
	for (const e of edges) {
		dx += e.b.x - e.a.x;
		dy += e.b.y - e.a.y;
	}
	if (Math.abs(dx) > Math.abs(dy)) return dx < 0 ? "RL" : "LR";
	return dy < 0 ? "BT" : "TB";
}

function lineOf(dash: number[] | undefined, weight: number | undefined, thickAt: number): "solid" | "dotted" | "thick" {
	if (dash && dash.length > 0) return "dotted";
	if (thickAt > 0 && weight !== undefined && weight >= thickAt) return "thick";
	return "solid";
}

// ---------------------------------------------------------------------------
// Hand-drawn boards (§16.2)
// ---------------------------------------------------------------------------

/** FigJam's colors for hand-drawn nodes; a node that differs gets a `style` line. Calibrate with §21.6 #6. */
export const BOARD_DEFAULTS = Object.freeze({
	shapeFill: "#FFFFFF",
	shapeStroke: "#1E1E1E",
	text: "#1E1E1E",
	sticky: toHex(STICKY_COLORS[0].rgba),
	section: "#FFFFFF",
});

export const STICKY_CLASS_FILL = "#FFECBD";

const NODE_TYPES: ReadonlySet<string> = new Set(["SHAPE_WITH_TEXT", "STICKY", "TEXT", "TABLE"]);

export interface BoardOptions {
	as?: "auto" | "flowchart" | "er";
	/** The section/frame/group the read started from: its contents are the diagram, it isn't a subgraph itself. */
	scopeRootId?: string | null;
}

export interface BoardResult {
	rev: RevGraph;
	skipped: Skipped[];
	ids: IdAllocator;
}

export function boardGraph(records: readonly ReadRecord[], opts: BoardOptions, warnings: WarningSink): BoardResult {
	const { byId } = indexRecords(records, warnings);
	const ids = new IdAllocator(warnings);
	const skipped: Skipped[] = [];
	const scopeRoot = opts.scopeRootId ?? null;
	const connectors = records.filter((r) => r.type === "CONNECTOR");

	// Endpoints decide which "other" nodes count and which sections are referenced directly.
	const endpointIds = new Set<string>();
	for (const c of connectors) {
		for (const ep of [c.connector?.start, c.connector?.end]) if (ep?.nodeId) endpointIds.add(ep.nodeId);
	}
	const isNodeRecord = (r: ReadRecord): boolean => {
		if (r.id === scopeRoot) return false;
		if (NODE_TYPES.has(r.type)) return true;
		if (r.type === "CONNECTOR" || r.type === "SECTION") return false;
		return endpointIds.has(r.id) && (!!r.text || !!r.name);
	};
	const nodeRecs = records.filter((r) => isNodeRecord(r) && byId.get(r.id) === r);

	// Sections: a subgraph when it holds nodes (at any depth); an endpoint section without nodes is drawn as a node.
	const sectionOf = (r: ReadRecord): ReadRecord | undefined => {
		let p = r.parentId ? byId.get(r.parentId) : undefined;
		let guard = 0;
		while (p && guard++ < 64) {
			if (p.type === "SECTION" && p.id !== scopeRoot) return p;
			p = p.parentId ? byId.get(p.parentId) : undefined;
		}
		return undefined;
	};
	const holding = new Set<string>();
	for (const n of nodeRecs) {
		let s = sectionOf(n);
		let guard = 0;
		while (s && guard++ < 64) {
			holding.add(s.id);
			s = sectionOf(s);
		}
	}
	for (const r of records) {
		if (r.type === "SECTION" && r.id !== scopeRoot && !holding.has(r.id) && endpointIds.has(r.id)) nodeRecs.push(r);
	}

	// Kind (§16.2 step 3)
	const recKind = new Map<string, string>(nodeRecs.map((r) => [r.id, r.type]));
	let kind: "flowchart" | "er" = "flowchart";
	if (opts.as === "er") kind = "er";
	else if (opts.as !== "flowchart") {
		const erd = connectors.filter((c) => ERD_CAPS.has(c.connector?.startCap ?? "") || ERD_CAPS.has(c.connector?.endCap ?? ""));
		const ok =
			erd.length > 0 &&
			erd.every((c) =>
				[c.connector?.start?.nodeId, c.connector?.end?.nodeId].every((id) => {
					const t = id ? recKind.get(id) : undefined;
					return t === "TABLE" || t === "SHAPE_WITH_TEXT";
				}),
			);
		if (ok) kind = "er";
	}

	// Ids: groups and nodes ordered by (group, y, x) so the output is stable across runs.
	const pos = (r: ReadRecord) => r.abs ?? [r.x ?? 0, r.y ?? 0, r.w ?? 0, r.h ?? 0];
	const byGeometry = (a: ReadRecord, b: ReadRecord) => pos(a)[1] - pos(b)[1] || pos(a)[0] - pos(b)[0] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
	const sections = records.filter((r) => r.type === "SECTION" && holding.has(r.id)).sort(byGeometry);
	const groupId = new Map<string, string>();
	const groups: RevGroup[] = [];
	sections.forEach((s, i) => {
		const label = capLabel((s.name ?? "").trim() || `Group ${i + 1}`, GRAPH_CAPS.groupLabel, warnings, s.id);
		groupId.set(s.id, ids.generated(label, i + 1));
	});
	sections.forEach((s, i) => {
		const parent = sectionOf(s);
		const g: RevGroup = {
			id: groupId.get(s.id) as string,
			label: capLabel((s.name ?? "").trim() || `Group ${i + 1}`, GRAPH_CAPS.groupLabel, warnings, s.id),
			role: kind === "er" ? "er-group" : "subgraph",
			order: i,
		};
		if (parent && groupId.has(parent.id)) g.parent = groupId.get(parent.id);
		const fill = s.fills?.[0];
		if (fill && fill.toUpperCase() !== BOARD_DEFAULTS.section) g.fill = fill.toUpperCase();
		groups.push(g);
	});

	const groupOfRec = (r: ReadRecord): string | undefined => {
		const s = sectionOf(r);
		return s ? groupId.get(s.id) : undefined;
	};
	const sortedNodes = [...nodeRecs].sort((a, b) => {
		const ga = groupOfRec(a) ?? "";
		const gb = groupOfRec(b) ?? "";
		return ga < gb ? -1 : ga > gb ? 1 : byGeometry(a, b);
	});
	const nodeId = new Map<string, string>();
	const nodes: RevNode[] = [];
	let emptyIndex = 0;
	sortedNodes.forEach((r, i) => {
		const isTable = r.type === "TABLE";
		const rawLabel = isTable ? (r.table?.cells[0]?.[0] ?? "") : r.type === "SECTION" ? (r.name ?? "") : (r.text ?? r.name ?? "");
		const label = capLabel(normText(rawLabel).trim(), GRAPH_CAPS.nodeLabel, warnings, r.id);
		const id = ids.generated(label, label ? 0 : ++emptyIndex);
		nodeId.set(r.id, id);
		const node: RevNode = { id, label, shape: "rect", kind: "shape", role: "node", x: pos(r)[0], y: pos(r)[1], order: i };
		const g = groupOfRec(r);
		if (g) node.group = g;
		if (r.type === "STICKY") {
			node.kind = "sticky";
			node.role = "sticky";
			node.shape = "rounded";
			const f = r.fills?.[0]?.toUpperCase();
			if (f && f !== BOARD_DEFAULTS.sticky) node.fill = f;
		} else if (r.type === "TEXT") {
			node.kind = "text";
			node.role = "text";
			node.shape = "text";
			const tc = r.textColor?.toUpperCase();
			if (tc && tc !== BOARD_DEFAULTS.text) node.textColor = tc;
		} else if (isTable) {
			node.kind = "table";
			node.role = kind === "er" ? "entity" : "node";
			node.attributes = tableAttributes(r.table?.cells ?? [], undefined);
		} else if (r.type === "SHAPE_WITH_TEXT") {
			const textLike = (r.fills?.length ?? 0) === 0 && (r.strokes?.length ?? 0) === 0;
			node.shape = textLike ? "text" : inverseShape(r.shapeType);
			if (textLike) node.kind = "text";
			const f = r.fills?.[0]?.toUpperCase();
			const s = r.strokes?.[0]?.toUpperCase();
			const tc = r.textColor?.toUpperCase();
			if (f && f !== BOARD_DEFAULTS.shapeFill) node.fill = f;
			if (s && s !== BOARD_DEFAULTS.shapeStroke) node.stroke = s;
			if (tc && tc !== BOARD_DEFAULTS.text) node.textColor = tc;
			if (kind === "er") node.role = "entity";
		}
		nodes.push(node);
	});

	// Edges (§16.2 step 2): both ends attached to nodes or subgraph sections in scope.
	const weights = connectors.map((c) => c.strokeWeight).filter((w): w is number => typeof w === "number" && w > 0);
	const thickAt = weights.length ? 2 * median(weights) : 0;
	const endOf = (id: string | null | undefined): string | undefined => (id ? (nodeId.get(id) ?? groupId.get(id)) : undefined);
	const vectors: Array<{ a: { x: number; y: number }; b: { x: number; y: number } }> = [];
	const edges: RevEdge[] = [];
	const nodeOrder = new Map(nodes.map((n) => [n.id, n.order]));
	for (const c of connectors) {
		const cs = c.connector;
		if (!cs) continue;
		if (!cs.start.nodeId || !cs.end.nodeId) {
			pushSkipped(skipped, c, "end isn't attached to a node");
			continue;
		}
		const from = endOf(cs.start.nodeId);
		const to = endOf(cs.end.nodeId);
		if (!from || !to) {
			pushSkipped(skipped, c, "end is attached to a node outside the read scope");
			continue;
		}
		if (kind === "er" && (!nodeId.has(cs.start.nodeId) || !nodeId.has(cs.end.nodeId))) {
			pushSkipped(skipped, c, "ER relationships join entities, not sections");
			continue;
		}
		const a = byId.get(cs.start.nodeId);
		const b = byId.get(cs.end.nodeId);
		if (a && b && nodeId.has(a.id) && nodeId.has(b.id)) vectors.push({ a: centerOf(a), b: centerOf(b) });
		const e: RevEdge = {
			from,
			to,
			line: lineOf(c.dash, c.strokeWeight, thickAt),
			startCap: asCap(cs.startCap),
			endCap: asCap(cs.endCap),
			minLength: 1,
			order: edges.length,
		};
		const text = normText(c.text ?? "").trim();
		if (text) e.label = capLabel(text, GRAPH_CAPS.edgeLabel, warnings, c.id);
		const lt = lineTypeOf(cs.lineType);
		if (lt) e.lineType = lt;
		edges.push(e);
	}
	edges.sort((x, y) => (nodeOrder.get(x.from) ?? 1e9) - (nodeOrder.get(y.from) ?? 1e9) || x.order - y.order);
	edges.forEach((e, i) => (e.order = i));

	const rev: RevGraph = { kind: kind === "er" ? "er" : "flowchart", direction: inferDirection(vectors), nodes, edges, groups };
	return { rev, skipped, ids };
}

function pushSkipped(list: Skipped[], r: ReadRecord, reason: string): void {
	if (list.length < LOCAL_LIMITS.READ_SKIPPED_MAX) list.push({ id: r.id, type: r.type, reason });
}

function lineTypeOf(v: string | undefined): LineType | undefined {
	return v === "ELBOWED" ? "elbowed" : v === "STRAIGHT" ? "straight" : v === "CURVED" ? "curved" : undefined;
}

/**
 * ER attributes from table cells (§16.2 step 9): by the build's column layout
 * when known, otherwise by shape (2 columns: type, name; 3: + keys when the
 * values look like keys, else + comment; 4: type, name, keys, comment).
 */
function tableAttributes(cells: readonly string[][], cols: string | undefined): ErAttribute[] {
	const body = cells.slice(1);
	const width = cells[0]?.length ?? 0;
	let layout: string[];
	if (cols) layout = cols.split(",");
	else if (width >= 4) layout = ["type", "name", "keys", "comment"];
	else if (width === 3) {
		const third = body.map((r) => (r[2] ?? "").trim()).filter((v) => v);
		layout = third.length && third.every((v) => /^(PK|FK|UK)(\s*,\s*(PK|FK|UK))*$/.test(v)) ? ["type", "name", "keys"] : ["type", "name", "comment"];
	} else layout = ["type", "name"];
	const out: ErAttribute[] = [];
	for (const row of body) {
		const get = (c: string) => {
			const i = layout.indexOf(c);
			return i >= 0 ? (row[i] ?? "").trim() : "";
		};
		let type = get("type");
		let name = get("name");
		if (!type && !name) continue;
		let nullable = false;
		if (type.endsWith("?")) {
			nullable = true;
			type = type.slice(0, -1);
		}
		let pk = false;
		if (name.startsWith("*")) {
			pk = true;
			name = name.slice(1);
		}
		type = erType(type);
		name = erName(name);
		const keys = new Set<"PK" | "FK" | "UK">(pk ? ["PK"] : []);
		for (const k of get("keys").split(/[\s,]+/)) if (k === "PK" || k === "FK" || k === "UK") keys.add(k);
		const attr: ErAttribute = { type, name, keys: [...keys] };
		const comment = get("comment").replace(/"/g, "'").replace(/[\r\n]+/g, " ");
		if (comment) attr.comment = comment;
		if (nullable) attr.nullable = true;
		out.push(attr);
	}
	return out;
}

/** An attribute type the ER parser takes: a letter, then [A-Za-z0-9_-] and closed bracket groups holding [A-Za-z0-9_, -]. */
function erType(t: string): string {
	let out = "";
	for (let i = 0; i < t.length; i++) {
		const c = t[i];
		if (/[A-Za-z0-9_-]/.test(c)) {
			out += c;
			continue;
		}
		if (c === "(" || c === "[") {
			const close = t.indexOf(c === "(" ? ")" : "]", i + 1);
			const body = close > i ? t.slice(i + 1, close) : "";
			if (close > i && /^[A-Za-z0-9_, -]*$/.test(body)) {
				out += t.slice(i, close + 1);
				i = close;
				continue;
			}
		}
		out += "_";
	}
	if (!/^[A-Za-z]/.test(out)) out = `t${out}`;
	return out;
}

function erName(n: string): string {
	let s = n.replace(/[^A-Za-z0-9_.\-À-￿]/g, "_");
	if (!/^[A-Za-z_À-￿]/.test(s)) s = `_${s}`;
	return s || "_";
}

// ---------------------------------------------------------------------------
// Generated diagrams (§16.1)
// ---------------------------------------------------------------------------

export interface GeneratedInput {
	records: readonly ReadRecord[];
	meta: DgmMeta | null;
	/** The root (or copy root) node id, when the diagram has one. */
	rootId: string | null;
}

interface ThemeInfo {
	theme: ThemeName;
	mode: ColorMode;
}

/** The original model, re-parsed from the stored source under the normal caps (it is board data, §18). */
export function originalModel(meta: DgmMeta | null): GraphModel | null {
	if (!meta || !meta.source.stored || meta.source.text === undefined) return null;
	try {
		if (meta.source.format === "mermaid") {
			const m = parseMermaid(meta.source.text, LOCAL_LIMITS);
			return m.kind === "sequence" || m.kind === "gantt" ? null : m.graph;
		}
		const parsed = graphSchema.safeParse(JSON.parse(meta.source.text));
		if (!parsed.success) return null;
		const m = graphFromJson(parsed.data, LOCAL_LIMITS);
		return m.kind === "sequence" || m.kind === "gantt" ? null : m.graph;
	} catch {
		return null;
	}
}

export function generatedGraph(input: GeneratedInput, warnings: WarningSink): { rev: RevGraph; ids: IdAllocator } {
	const { byId, tags } = indexRecords(input.records, warnings);
	const ids = new IdAllocator(warnings);
	const meta = input.meta;
	const kind: GraphKind = meta && meta.kind !== "sequence" && meta.kind !== "gantt" ? meta.kind : "flowchart";
	const original = originalModel(meta);
	const theme: ThemeInfo = { theme: meta?.options.style?.theme ?? "figjam", mode: meta?.options.style?.colorMode ?? "palette" };
	const keyOrder = new Map<string, number>((meta?.keys ?? []).map((k, i) => [k, i]));

	// Element key → record (genuine only); everything else is something people added.
	const genuineByKey = new Map<string, ReadRecord>();
	const keyOfRec = new Map<string, string>();
	for (const r of input.records) {
		const t = tags.get(r.id);
		if (!t || r.genuine !== true || r.tags?.dgm !== meta?.diagramId) continue;
		if (genuineByKey.has(t.k)) continue;
		genuineByKey.set(t.k, r);
		keyOfRec.set(r.id, t.k);
	}
	// Copies of the original read through their copy root: their tags carry the original keys but aren't genuine.
	if (genuineByKey.size === 0) {
		for (const r of input.records) {
			const t = tags.get(r.id);
			if (!t || genuineByKey.has(t.k) || r.tags?.dgm !== meta?.diagramId) continue;
			genuineByKey.set(t.k, r);
			keyOfRec.set(r.id, t.k);
		}
	}
	const rootRec = input.rootId ? byId.get(input.rootId) : genuineByKey.get("root");
	// The root section shows the title, or the kind's default name when there was none; a renamed root is a new title.
	const defaultName = defaultDiagramName(meta?.kind ?? kind);
	const rootName = rootRec?.type === "SECTION" ? rootRec.name : undefined;
	const title = rootName !== undefined && rootName !== (meta?.title || defaultName) ? rootName : meta?.title;

	// Groups: genuine g: sections, then sections people added inside the root.
	const groupIdOf = new Map<string, string>();
	const groups: RevGroup[] = [];
	const groupRecs = [...genuineByKey.entries()].filter(([k]) => k.startsWith("g:")).sort(([a], [b]) => (keyOrder.get(a) ?? 1e9) - (keyOrder.get(b) ?? 1e9));
	for (const [k, r] of groupRecs) {
		const pk = parseKey(k);
		if (!pk || pk.type !== "group") continue;
		groupIdOf.set(r.id, ids.source(pk.id));
	}
	// The diagram's own node ids are claimed before any id is made up for what people added, so a section
	// people named like one of the diagram's nodes can't take that node's id (spec §16.1: ids come from the tags).
	const nodeIdOf = new Map<string, string>();
	const nodeRoleOf = new Map<string, RevNode["role"]>();
	const nodeRecs = [...genuineByKey.entries()].filter(([k]) => k.startsWith("n:")).sort(([a], [b]) => (keyOrder.get(a) ?? 1e9) - (keyOrder.get(b) ?? 1e9));
	for (const [k, r] of nodeRecs) {
		const pk = parseKey(k);
		if (!pk || pk.type !== "node") continue;
		const t = tags.get(r.id) as DgmTag;
		const role = rolePart(t.ro) ?? (r.type === "STICKY" ? "sticky" : r.type === "TABLE" ? "entity" : "node");
		// Pseudo-states and notes keep internal ids; the serializers write them as [*] and note lines.
		const internal = role === "start" || role === "end" || role === "note";
		if (internal) ids.reserve(pk.id);
		nodeIdOf.set(r.id, internal ? pk.id : ids.source(pk.id));
		nodeRoleOf.set(r.id, role);
	}
	const foreignRecs = input.records.filter((r) => !keyOfRec.has(r.id) && r.id !== rootRec?.id);
	const foreignSections = foreignRecs.filter((r) => r.type === "SECTION");
	foreignSections.forEach((r, i) => groupIdOf.set(r.id, ids.generated(r.name ?? "", i + 1)));

	const enclosingGroup = (r: ReadRecord): string | undefined => {
		let p = r.parentId ? byId.get(r.parentId) : undefined;
		let guard = 0;
		while (p && guard++ < 64) {
			const g = groupIdOf.get(p.id);
			if (g) return g;
			if (p.id === rootRec?.id) return undefined;
			p = p.parentId ? byId.get(p.parentId) : undefined;
		}
		return undefined;
	};
	const originalGroups = new Map((original?.groups ?? []).map((g) => [g.id, g]));
	let order = 0;
	for (const [k, r] of groupRecs) {
		const pk = parseKey(k);
		if (!pk || pk.type !== "group") continue;
		const t = tags.get(r.id) as DgmTag;
		const og = originalGroups.get(pk.id);
		const g: RevGroup = {
			id: groupIdOf.get(r.id) as string,
			label: capLabel((r.name ?? "").trim() || pk.id, GRAPH_CAPS.groupLabel, warnings, pk.id),
			role: t.ro ?? og?.role ?? "subgraph",
			order: order++,
		};
		const parent = enclosingGroup(r);
		if (parent) g.parent = parent;
		if (og?.direction) g.direction = og.direction;
		if (t.s !== undefined && r.fills?.[0] && `f${r.fills[0].toUpperCase()}` !== t.s) g.fill = r.fills[0].toUpperCase();
		groups.push(g);
	}
	for (const r of foreignSections) {
		const g: RevGroup = { id: groupIdOf.get(r.id) as string, label: capLabel((r.name ?? "").trim() || "Group", GRAPH_CAPS.groupLabel, warnings, r.id), role: kind === "er" ? "er-group" : "subgraph", order: order++ };
		const parent = enclosingGroup(r);
		if (parent) g.parent = parent;
		groups.push(g);
	}

	// Nodes (ids already claimed above)
	const nodes: RevNode[] = [];
	const originalNodes = new Map((original?.nodes ?? []).map((n) => [n.id, n]));
	for (const [k, r] of nodeRecs) {
		const pk = parseKey(k);
		const id = nodeIdOf.get(r.id);
		const role = nodeRoleOf.get(r.id);
		if (!pk || pk.type !== "node" || id === undefined || role === undefined) continue;
		const t = tags.get(r.id) as DgmTag;
		const node = genNode(r, t, pk.id, id, role, theme, warnings, order++);
		const on = originalNodes.get(pk.id);
		if (on && on.entity && node.attributes === undefined && r.type !== "TABLE") node.attributes = on.entity.attributes.map((a) => ({ ...a, keys: [...a.keys] }));
		const g = enclosingGroup(r);
		if (g) node.group = g;
		nodes.push(node);
	}
	foreignRecs
		.filter((r) => NODE_TYPES.has(r.type))
		.forEach((r, i) => {
			const label = capLabel(normText(r.type === "TABLE" ? (r.table?.cells[0]?.[0] ?? "") : (r.text ?? "")).trim(), GRAPH_CAPS.nodeLabel, warnings, r.id);
			const id = ids.generated(label, i + 1);
			nodeIdOf.set(r.id, id);
			const node: RevNode = {
				id,
				label,
				shape: r.type === "SHAPE_WITH_TEXT" ? inverseShape(r.shapeType) : r.type === "TEXT" ? "text" : "rounded",
				kind: r.type === "STICKY" ? "sticky" : r.type === "TEXT" ? "text" : r.type === "TABLE" ? "table" : "shape",
				role: r.type === "STICKY" ? "sticky" : r.type === "TABLE" ? "entity" : r.type === "TEXT" ? "text" : kind === "er" ? "entity" : "node",
				x: r.abs?.[0] ?? 0,
				y: r.abs?.[1] ?? 0,
				order: order++,
			};
			if (r.type === "TABLE") node.attributes = tableAttributes(r.table?.cells ?? [], undefined);
			const g = enclosingGroup(r);
			if (g) node.group = g;
			nodes.push(node);
		});

	// Edges: the current connectors, with the tag's semantics and today's caps, dash and label.
	const endOf = (nodeRecId: string | null | undefined): string | undefined => (nodeRecId ? (nodeIdOf.get(nodeRecId) ?? groupIdOf.get(nodeRecId)) : undefined);
	const edges: RevEdge[] = [];
	const connectorDefault = toHex(themeConnectorColor(theme.theme, theme.mode));
	const edgeRecs = input.records
		.filter((r) => r.type === "CONNECTOR")
		.map((r) => ({ r, t: tags.get(r.id), k: keyOfRec.get(r.id) }))
		.sort((a, b) => edgeIndex(a.k) - edgeIndex(b.k));
	const thickAt = (() => {
		const ws = edgeRecs.map((x) => x.r.strokeWeight).filter((w): w is number => typeof w === "number" && w > 0);
		return ws.length ? 2 * median(ws) : 0;
	})();
	for (const { r, t, k } of edgeRecs) {
		const cs = r.connector;
		if (!cs) continue;
		const genuineEdge = k !== undefined && k.startsWith("e:");
		if (k !== undefined && !genuineEdge) continue; // x:… decorations (lifelines, bullseye groups, …)
		const from = endOf(cs.start.nodeId);
		const to = endOf(cs.end.nodeId);
		if (!from || !to) continue;
		const e: RevEdge = { from, to, line: "solid", startCap: asCap(cs.startCap), endCap: asCap(cs.endCap), minLength: 1, order: edges.length };
		const dashed = (r.dash?.length ?? 0) > 0;
		if (genuineEdge && t?.e) {
			e.minLength = t.e.minLength;
			const tagged = t.e.line === "invisible" ? "solid" : t.e.line;
			// The dash is the build's own (a dotted link, or a stroke-dasharray style) unless people toggled it since.
			const taggedDash = typeof t.s === "string" ? /\|d1(\||$)/.test(t.s) : tagged === "dotted";
			if (dashed === taggedDash) e.line = tagged;
			else e.line = dashed ? "dotted" : tagged === "dotted" ? "solid" : tagged;
		} else e.line = lineOf(r.dash, r.strokeWeight, thickAt);
		const lt = lineTypeOf(cs.lineType);
		if (lt) e.lineType = lt;
		if (kind === "architecture") {
			const sides: { from?: Side; to?: Side } = {};
			const fs = sideOf(cs.start.magnet);
			const ts = sideOf(cs.end.magnet);
			if (fs) sides.from = fs;
			if (ts) sides.to = ts;
			e.sides = sides;
		}
		const label = connectorLabel(r);
		if (label) e.label = capLabel(label, GRAPH_CAPS.edgeLabel, warnings, `${from} → ${to}`);
		const stroke = r.strokes?.[0]?.toUpperCase();
		if (stroke && stroke !== connectorDefault) e.stroke = stroke;
		const fromRole = nodes.find((n) => n.id === from)?.role;
		if (fromRole === "note") e.isNoteLink = true;
		edges.push(e);
	}

	// Direction: the one drawn (dgmMeta.direction, written from the model the build drew; a replace's new source can
	// declare one that beats the stored argument). Older metadata without it falls back to the direction argument,
	// then the original source's, then the geometry's.
	let direction: Direction;
	if (meta?.direction) direction = meta.direction;
	else if (meta?.options.direction) direction = meta.options.direction === "TD" ? "TB" : meta.options.direction;
	else if (original) direction = original.direction;
	else {
		const vectors: Array<{ a: { x: number; y: number }; b: { x: number; y: number } }> = [];
		for (const { r } of edgeRecs) {
			const a = r.connector?.start.nodeId ? byId.get(r.connector.start.nodeId) : undefined;
			const b = r.connector?.end.nodeId ? byId.get(r.connector.end.nodeId) : undefined;
			if (a && b) vectors.push({ a: centerOf(a), b: centerOf(b) });
		}
		direction = inferDirection(vectors);
	}
	const rev: RevGraph = { kind, direction, nodes, edges, groups };
	if (title) rev.title = title;
	return { rev, ids };
}

function edgeIndex(k: string | undefined): number {
	if (!k) return 1e9;
	const p = parseKey(k);
	return p && p.type === "edge" ? p.index : 1e9;
}

function rolePart(ro: string | undefined): string | undefined {
	if (!ro) return undefined;
	return ro.startsWith("note-") ? "note" : ro;
}

function unchanged(r: ReadRecord): boolean {
	const stored = r.tags?.dgmText;
	const cur = r.text ?? "";
	if (stored === undefined) return cur === "";
	return normText(cur) === normText(stored);
}

/** Label rule (§16.1): the logical label while the text is unchanged, otherwise what FigJam holds now. */
function nodeLabel(r: ReadRecord, fallback: string): string {
	if (unchanged(r)) {
		const logical = r.tags?.dgmLabel ?? r.tags?.dgmText ?? r.text ?? "";
		return logical === "" ? fallback : logical;
	}
	return r.text ?? "";
}

function connectorLabel(r: ReadRecord): string {
	if (unchanged(r)) return normText(r.tags?.dgmLabel ?? r.tags?.dgmText ?? r.text ?? "");
	const cur = normText(r.text ?? "");
	const logical = r.tags?.dgmLabel ?? r.tags?.dgmText ?? "";
	// Breaks in an edited label whose original had none were server pre-wraps.
	return logical.includes("\n") ? cur : cur.replace(/\n/g, " ");
}

function genNode(r: ReadRecord, t: DgmTag, sourceId: string, id: string, role: string, theme: ThemeInfo, warnings: WarningSink, order: number): RevNode {
	const node: RevNode = { id, label: "", shape: "rounded", kind: "shape", role, x: r.abs?.[0] ?? r.x ?? 0, y: r.abs?.[1] ?? r.y ?? 0, order };
	if (t.ro?.startsWith("note-")) node.noteSide = t.ro === "note-left" ? "left" : "right";
	if (r.type === "TABLE") {
		node.kind = "table";
		node.shape = (t.sh as NodeShape | undefined) && resolveJsonShape(t.sh as string) ? (resolveJsonShape(t.sh as string) as NodeShape) : "rect";
		const cells = r.table?.cells ?? [];
		node.label = capLabel(normText(cells[0]?.[0] ?? sourceId).trim() || sourceId, GRAPH_CAPS.nodeLabel, warnings, sourceId);
		node.attributes = tableAttributes(cells, t.c);
		return node;
	}
	if (r.type === "STICKY") {
		node.kind = "sticky";
		node.shape = "rounded";
		node.label = capLabel(nodeLabel(r, sourceId), GRAPH_CAPS.nodeLabel, warnings, sourceId);
		const f = r.fills?.[0]?.toUpperCase();
		if (f && t.s !== undefined && `f${f}` !== t.s) node.fill = f;
		else if (f && f !== BOARD_DEFAULTS.sticky) node.fill = f;
		return node;
	}
	if (r.type === "TEXT") {
		node.kind = "text";
		node.shape = "text";
		node.label = capLabel(nodeLabel(r, sourceId), GRAPH_CAPS.nodeLabel, warnings, sourceId);
		return node;
	}
	// Shape: the tag's abstract shape while FigJam still holds the shapeType the build drew.
	const built = t.st ?? (t.sh && resolveJsonShape(t.sh) ? shapeInfo(resolveJsonShape(t.sh) as NodeShape).figjam : undefined);
	const sh = t.sh ? resolveJsonShape(t.sh) : undefined;
	node.shape = sh && (built === undefined || built === r.shapeType) ? sh : inverseShape(r.shapeType);
	if (role === "entity") {
		// An entity drawn as a shape: the first line is the name, the rest are attribute lines.
		const lines = normText(nodeLabel(r, sourceId)).split("\n");
		node.label = capLabel(lines[0] || sourceId, GRAPH_CAPS.nodeLabel, warnings, sourceId);
		return node;
	}
	node.label = capLabel(nodeLabel(r, sourceId), GRAPH_CAPS.nodeLabel, warnings, sourceId);
	if (role === "text") node.kind = "text";
	else if (role === "node" && (r.fills?.length ?? 0) + (r.strokes?.length ?? 0) === 0 && shapeInfo(node.shape).render === "shape") {
		// People removed the fill and stroke: it reads as text now.
		node.shape = "text";
	}
	// Colors that differ from what the theme would draw for this node (§16.1: Mermaid for the current state).
	if (role === "node" || role === "text") {
		const paint = themePaint(theme.theme, themeRoleForNode({ shape: node.shape, role: role === "text" ? "text" : "node" }), theme.mode);
		const f = r.fills?.[0]?.toUpperCase();
		const s = r.strokes?.[0]?.toUpperCase();
		const tc = r.textColor?.toUpperCase();
		const df = paint.fill ? toHex(paint.fill) : undefined;
		const ds = paint.stroke ? toHex(paint.stroke) : undefined;
		if (f && f !== df) node.fill = f;
		if (s && s !== ds) node.stroke = s;
		const fillRgba = f ? parseHex(f) : null;
		if (tc && tc !== toHex(pickTextColor(fillRgba))) node.textColor = tc;
	}
	return node;
}

// ---------------------------------------------------------------------------
// Serializers
// ---------------------------------------------------------------------------

function endMark(cap: Cap): "" | ">" | "o" {
	if (ARROW_CAPS.has(cap)) return ">";
	if (cap === "CIRCLE_FILLED") return "o";
	return "";
}

function startMark(cap: Cap): "" | "<" | "o" {
	if (ARROW_CAPS.has(cap)) return "<";
	if (cap === "CIRCLE_FILLED") return "o";
	return "";
}

/** A flowchart link token (§16.2 step 6); callers always put spaces around it. */
export function linkToken(line: "solid" | "dotted" | "thick", startCap: Cap, endCap: Cap, minLength = 1): string {
	const s = startMark(startCap);
	const e = endMark(endCap);
	const n = Math.max(1, Math.min(8, minLength));
	if (line === "dotted") return `${s}-${".".repeat(n)}-${e}`;
	const ch = line === "thick" ? "=" : "-";
	return e ? `${s}${ch.repeat(n + 1)}${e}` : `${s}${ch.repeat(n + 2)}`;
}

interface Lines {
	out: string[];
	/** Subgraph depth after each line, so a cut can close what is open. */
	depth: number[];
	/** Lines the output may not be cut after (a block's opening line, front matter). */
	noCut?: Set<number>;
	/**
	 * Inside a block with its own closer (an ER entity's `{ … }`, a state note's
	 * `note … end note`): the line that closes it, written first if the output is
	 * cut after this line. Subgraph/composite closers follow it.
	 */
	blockClose?: Map<number, string>;
}

/** `opts.opener`: the output can't be cut right after this line. `opts.close`: a cut after it must write this line first. */
function push(l: Lines, line: string, depth: number, opts: { opener?: boolean; close?: string } = {}): void {
	l.out.push(line);
	l.depth.push(depth);
	const i = l.out.length - 1;
	if (opts.opener) (l.noCut ?? (l.noCut = new Set<number>())).add(i);
	if (opts.close !== undefined) (l.blockClose ?? (l.blockClose = new Map<number, string>())).set(i, opts.close);
}

function childrenOf(rev: RevGraph): { groupKids: Map<string | undefined, RevGroup[]>; nodeKids: Map<string | undefined, RevNode[]> } {
	const groupKids = new Map<string | undefined, RevGroup[]>();
	const nodeKids = new Map<string | undefined, RevNode[]>();
	const known = new Set(rev.groups.map((g) => g.id));
	for (const g of rev.groups) {
		const p = g.parent !== undefined && known.has(g.parent) ? g.parent : undefined;
		const list = groupKids.get(p) ?? [];
		list.push(g);
		groupKids.set(p, list);
	}
	for (const n of rev.nodes) {
		const p = n.group !== undefined && known.has(n.group) ? n.group : undefined;
		const list = nodeKids.get(p) ?? [];
		list.push(n);
		nodeKids.set(p, list);
	}
	return { groupKids, nodeKids };
}

function styleLine(id: string, n: { fill?: string; stroke?: string; textColor?: string }): string | null {
	const parts: string[] = [];
	if (n.fill) parts.push(`fill:${n.fill}`);
	if (n.stroke) parts.push(`stroke:${n.stroke}`);
	if (n.textColor) parts.push(`color:${n.textColor}`);
	return parts.length ? `  style ${id} ${parts.join(",")}` : null;
}

function flowNodeDecl(n: RevNode): string {
	const label = escapeLabel(n.label);
	if (n.kind === "sticky") return `${n.id}@{ shape: rounded, label: "${label}" }`;
	if (n.kind === "text") return `${n.id}@{ shape: text, label: "${label}" }`;
	const shape = mermaidShape(n.shape);
	const d = classicDelimiters(shape);
	if (d) return `${n.id}${d.open}"${label}"${d.close}`;
	return `${n.id}@{ shape: ${shape}, label: "${label}" }`;
}

function toFlowchart(rev: RevGraph): Lines {
	const l: Lines = { out: [], depth: [] };
	push(l, `flowchart ${rev.direction}`, 0);
	const { groupKids, nodeKids } = childrenOf(rev);
	const writeScope = (gid: string | undefined, depth: number) => {
		const pad = "  ".repeat(depth + 1);
		for (const n of nodeKids.get(gid) ?? []) push(l, `${pad}${flowNodeDecl(n)}`, depth);
		for (const g of groupKids.get(gid) ?? []) {
			push(l, `${pad}subgraph ${g.id}["${escapeLabel(g.label)}"]`, depth + 1);
			if (g.direction) push(l, `${pad}  direction ${g.direction}`, depth + 1);
			writeScope(g.id, depth + 1);
			push(l, `${pad}end`, depth);
		}
	};
	writeScope(undefined, 0);
	const linkStyles: string[] = [];
	rev.edges.forEach((e, i) => {
		const tok = linkToken(e.line, e.startCap, e.endCap, e.minLength);
		const label = e.label ? `|"${escapeLabel(e.label)}"|` : "";
		push(l, `  ${e.from} ${tok}${label} ${e.to}`, 0);
		if (e.stroke) linkStyles.push(`  linkStyle ${i} stroke:${e.stroke}`);
	});
	for (const n of rev.nodes) {
		const s = n.kind === "sticky" ? styleLine(n.id, { fill: n.fill }) : styleLine(n.id, n);
		if (s) push(l, s, 0);
	}
	for (const g of rev.groups) {
		const s = styleLine(g.id, { fill: g.fill });
		if (s) push(l, s, 0);
	}
	for (const s of linkStyles) push(l, s, 0);
	const stickies = rev.nodes.filter((n) => n.kind === "sticky" && !n.fill).map((n) => n.id);
	if (stickies.length) {
		push(l, `  classDef sticky fill:${STICKY_CLASS_FILL}`, 0);
		for (let i = 0; i < stickies.length; i += 50) push(l, `  class ${stickies.slice(i, i + 50).join(",")} sticky`, 0);
	}
	return l;
}

/** stateDiagram-v2: pseudo-states back to [*], composites to `state X { }`, regions to `--`, notes to `note … of`. */
function toState(rev: RevGraph): Lines {
	const l: Lines = { out: [], depth: [] };
	push(l, "stateDiagram-v2", 0);
	push(l, `  direction ${rev.direction}`, 0);
	const { groupKids, nodeKids } = childrenOf(rev);
	const byId = new Map(rev.nodes.map((n) => [n.id, n]));
	const groupById = new Map(rev.groups.map((g) => [g.id, g]));
	const isPseudo = (id: string) => {
		const r = byId.get(id)?.role;
		return r === "start" || r === "end";
	};
	const chain = (id: string): string[] => {
		const out: string[] = [];
		let g = byId.get(id)?.group ?? groupById.get(id)?.parent;
		let guard = 0;
		while (g !== undefined && guard++ < 64) {
			out.push(g);
			g = groupById.get(g)?.parent;
		}
		return out;
	};
	/** The container an edge must be written in: a pseudo-state's own scope, otherwise the lowest common container. */
	const scopeOfEdge = (e: RevEdge): string | undefined => {
		if (isPseudo(e.from)) return byId.get(e.from)?.group;
		if (isPseudo(e.to)) return byId.get(e.to)?.group;
		const a = chain(e.from);
		const b = new Set(chain(e.to));
		return a.find((g) => b.has(g));
	};
	const edgesByScope = new Map<string | undefined, RevEdge[]>();
	for (const e of rev.edges) {
		if (e.isNoteLink) continue;
		const s = scopeOfEdge(e);
		const list = edgesByScope.get(s) ?? [];
		list.push(e);
		edgesByScope.set(s, list);
	}
	const ref = (id: string) => (isPseudo(id) ? "[*]" : id);
	const notes: RevNode[] = [];
	const writeScope = (gid: string | undefined, depth: number) => {
		const pad = "  ".repeat(depth + 1);
		for (const n of nodeKids.get(gid) ?? []) {
			if (n.role === "start" || n.role === "end") continue;
			if (n.role === "note") {
				notes.push(n);
				continue;
			}
			if (n.role === "choice" || n.role === "fork" || n.role === "join") {
				push(l, `${pad}state ${n.id} <<${n.role}>>`, depth);
				continue;
			}
			const lines = normText(n.label).split("\n");
			const name = lines[0] || n.id;
			push(l, name === n.id ? `${pad}state ${n.id}` : `${pad}state "${escapeLabel(name)}" as ${n.id}`, depth);
			for (const d of lines.slice(1)) if (d.trim()) push(l, `${pad}${n.id} : ${escapeLabel(d)}`, depth);
		}
		for (const g of groupKids.get(gid) ?? []) {
			if (g.role === "region") continue; // written by its composite
			const head = g.label && g.label !== g.id ? `state "${escapeLabel(g.label)}" as ${g.id} {` : `state ${g.id} {`;
			push(l, `${pad}${head}`, depth + 1);
			if (g.direction) push(l, `${pad}  direction ${g.direction}`, depth + 1);
			const regions = (groupKids.get(g.id) ?? []).filter((r) => r.role === "region");
			if (regions.length) {
				regions.forEach((r, i) => {
					if (i > 0) push(l, `${pad}  --`, depth + 1);
					writeScope(r.id, depth + 1);
				});
				// Anything placed directly in the composite (beside its regions) goes in the last region.
				writeScope(g.id, depth + 1);
			} else writeScope(g.id, depth + 1);
			push(l, `${pad}}`, depth);
		}
		for (const e of edgesByScope.get(gid) ?? []) {
			const label = e.label ? ` : ${escapeLabel(e.label)}` : "";
			push(l, `${pad}${ref(e.from)} --> ${ref(e.to)}${label}`, depth);
		}
	};
	writeScope(undefined, 0);
	// Notes after the states they annotate, at the top level (Mermaid resolves the target by id).
	const noteTarget = new Map<string, string>();
	for (const e of rev.edges) if (e.isNoteLink) noteTarget.set(e.from, e.to);
	for (const n of notes) {
		const target = noteTarget.get(n.id);
		if (!target || isPseudo(target) || !byId.has(target)) continue;
		const lines = normText(n.label).split("\n").filter((x) => x.trim());
		const side = n.noteSide ?? "right";
		if (lines.length <= 1) push(l, `  note ${side} of ${target} : ${escapeLabel(lines[0] ?? "")}`, 0);
		else {
			push(l, `  note ${side} of ${target}`, 0, { opener: true });
			for (const x of lines) push(l, `    ${escapeLabel(x)}`, 0, { close: "  end note" });
			push(l, "  end note", 0);
		}
	}
	for (const n of rev.nodes) {
		if (n.role !== "node") continue;
		const s = styleLine(n.id, n);
		if (s) push(l, s, 0);
	}
	return l;
}

const ER_LEFT: Readonly<Record<string, string>> = { ERD_ZERO_OR_ONE: "|o", ERD_EXACTLY_ONE: "||", ERD_ONE: "||", ERD_ZERO_OR_MORE: "}o", ERD_MANY: "}o", ERD_ONE_OR_MORE: "}|" };
const ER_RIGHT: Readonly<Record<string, string>> = { ERD_ZERO_OR_ONE: "o|", ERD_EXACTLY_ONE: "||", ERD_ONE: "||", ERD_ZERO_OR_MORE: "o{", ERD_MANY: "o{", ERD_ONE_OR_MORE: "|{" };

function erAttrLine(a: ErAttribute): string {
	const keys = a.keys.filter((k) => !(k === "PK" && a.name.startsWith("*")));
	let s = `${a.type}${a.nullable ? "?" : ""} ${a.name}`;
	if (keys.length) s += ` ${keys.join(", ")}`;
	if (a.comment) s += ` "${a.comment.replace(/"/g, "'")}"`;
	return s;
}

function toEr(rev: RevGraph): Lines {
	const l: Lines = { out: [], depth: [] };
	push(l, "erDiagram", 0);
	push(l, `  direction ${rev.direction}`, 0);
	const { groupKids, nodeKids } = childrenOf(rev);
	const entityRef = (n: RevNode) => (n.label && n.label !== n.id ? `${n.id}["${escapeLabel(n.label)}"]` : n.id);
	const writeEntities = (gid: string | undefined, depth: number) => {
		const pad = "  ".repeat(depth + 1);
		for (const n of nodeKids.get(gid) ?? []) {
			const attrs = n.attributes ?? [];
			if (!attrs.length) {
				push(l, `${pad}${entityRef(n)}`, depth);
				continue;
			}
			push(l, `${pad}${entityRef(n)} {`, depth, { opener: true });
			for (const a of attrs) push(l, `${pad}  ${erAttrLine(a)}`, depth, { close: `${pad}}` });
			push(l, `${pad}}`, depth);
		}
	};
	// Entities with their attribute blocks at the top level, then subgraphs that name their members.
	writeEntities(undefined, 0);
	const writeGroups = (gid: string | undefined, depth: number) => {
		const pad = "  ".repeat(depth + 1);
		for (const g of groupKids.get(gid) ?? []) {
			push(l, `${pad}subgraph ${g.id} ["${escapeLabel(g.label)}"]`, depth + 1);
			writeEntities(g.id, depth + 1);
			writeGroups(g.id, depth + 1);
			push(l, `${pad}end`, depth);
		}
	};
	writeGroups(undefined, 0);
	const groupIds = new Set(rev.groups.map((g) => g.id));
	for (const e of rev.edges) {
		// Mermaid ER relationships join entities only.
		if (groupIds.has(e.from) || groupIds.has(e.to)) continue;
		const left = ER_LEFT[e.startCap] ?? "||";
		const right = ER_RIGHT[e.endCap] ?? "||";
		const body = e.line === "dotted" ? ".." : "--";
		push(l, `  ${e.from} ${left}${body}${right} ${e.to} : "${escapeLabel(e.label ?? "")}"`, 0);
	}
	for (const n of rev.nodes) {
		const s = styleLine(n.id, { fill: n.fill, stroke: n.stroke });
		if (s) push(l, s, 0);
	}
	return l;
}

const ARCH_ICON_FOR: Readonly<Partial<Record<string, string>>> = { cyl: "database", "lin-cyl": "disk", rect: "server", ELLIPSE: "internet", cloud: "cloud" };
const SIDE_LETTER: Readonly<Record<Side, string>> = { TOP: "T", BOTTOM: "B", LEFT: "L", RIGHT: "R" };

function toArchitecture(rev: RevGraph): Lines {
	const l: Lines = { out: [], depth: [] };
	push(l, "architecture-beta", 0);
	const groupById = new Map(rev.groups.map((g) => [g.id, g]));
	const ordered: RevGroup[] = [];
	const seen = new Set<string>();
	// Parents first: `in PARENT` may come later in Mermaid, but this keeps the output readable.
	const visit = (g: RevGroup, guard: number) => {
		if (seen.has(g.id) || guard > 64) return;
		if (g.parent && groupById.has(g.parent)) visit(groupById.get(g.parent) as RevGroup, guard + 1);
		seen.add(g.id);
		ordered.push(g);
	};
	for (const g of rev.groups) visit(g, 0);
	for (const g of ordered) push(l, `  group ${g.id}[${escapeLabel(g.label, { colon: true })}]${g.parent && groupById.has(g.parent) ? ` in ${g.parent}` : ""}`, 0);
	for (const n of rev.nodes) {
		const where = n.group && groupById.has(n.group) ? ` in ${n.group}` : "";
		if (n.role === "junction") {
			push(l, `  junction ${n.id}${where}`, 0);
			continue;
		}
		const icon = ARCH_ICON_FOR[n.shape];
		push(l, `  service ${n.id}${icon ? `(${icon})` : ""}[${escapeLabel(n.label || n.id, { colon: true })}]${where}`, 0);
	}
	const nodeGroup = new Map(rev.nodes.map((n) => [n.id, n.group]));
	const inGroup = (nodeId: string, gid: string): boolean => {
		let g = nodeGroup.get(nodeId);
		let guard = 0;
		while (g !== undefined && guard++ < 64) {
			if (g === gid) return true;
			g = groupById.get(g)?.parent;
		}
		return false;
	};
	const serviceIn = (gid: string): string | undefined => rev.nodes.find((n) => n.role !== "junction" && inGroup(n.id, gid))?.id;
	for (const e of rev.edges) {
		const end = (id: string): string | undefined => (groupById.has(id) ? (serviceIn(id) !== undefined ? `${serviceIn(id)}{group}` : undefined) : id);
		const a = end(e.from);
		const b = end(e.to);
		if (!a || !b) continue;
		const fs = SIDE_LETTER[e.sides?.from ?? "RIGHT"];
		const ts = SIDE_LETTER[e.sides?.to ?? "LEFT"];
		const s = ARROW_CAPS.has(e.startCap) ? "<" : "";
		const t = ARROW_CAPS.has(e.endCap) ? ">" : "";
		const body = e.label ? `-[${escapeLabel(e.label, { colon: true })}]-` : "--";
		push(l, `  ${a}:${fs} ${s}${body}${t} ${ts}:${b}`, 0);
	}
	return l;
}

// ---------------------------------------------------------------------------
// JSON graph
// ---------------------------------------------------------------------------

function toGraphJson(rev: RevGraph): GraphInput {
	const nodes: GraphInput["nodes"] = rev.nodes
		.filter((n) => !(rev.kind === "state" && (n.role === "start" || n.role === "end")))
		.map((n) => {
			const o: GraphInput["nodes"][number] = { id: n.id };
			if (n.label && n.label !== n.id) o.label = n.label;
			if (n.kind === "sticky") o.kind = "sticky";
			else if (n.kind === "text") o.kind = "text";
			else o.shape = n.kind === "table" ? "rect" : n.shape;
			if (n.group) o.group = n.group;
			if (n.fill && n.kind !== "text") o.color = n.fill;
			if (n.textColor) o.textColor = n.textColor;
			return o;
		});
	const keep = new Set([...nodes.map((n) => n.id), ...rev.groups.map((g) => g.id)]);
	const edges = rev.edges
		.filter((e) => keep.has(e.from) && keep.has(e.to))
		.map((e) => {
			const o: NonNullable<GraphInput["edges"]>[number] = { from: e.from, to: e.to, startCap: e.startCap, endCap: e.endCap };
			if (e.label) o.label = e.label;
			if (e.line !== "solid") o.line = e.line;
			if (e.stroke) o.color = e.stroke;
			if (e.lineType) o.lineType = e.lineType;
			if (e.minLength > 1) o.minLength = e.minLength;
			return o;
		});
	const groups = rev.groups.map((g) => {
		const o: NonNullable<GraphInput["groups"]>[number] = { id: g.id };
		if (g.label && g.label !== g.id) o.label = g.label;
		if (g.parent) o.parent = g.parent;
		if (g.fill) o.color = g.fill;
		if (g.direction) o.direction = g.direction;
		return o;
	});
	const out: GraphInput = { direction: rev.direction, nodes };
	if (edges.length) out.edges = edges;
	if (groups.length) out.groups = groups;
	return out;
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/** The closing lines for `open` nested subgraphs/composites ("  ".repeat(d) + closer, innermost first). */
function closersFor(open: number, closer: string): string[] {
	const out: string[] = [];
	for (let d = open; d > 0; d--) out.push(`${"  ".repeat(d)}${closer}`);
	return out;
}

/**
 * Cuts at a statement boundary and closes what is open, so the cut output
 * still parses: first the block a cut lands in (an ER entity's `}`, a state
 * note's `end note`; never right after the block's opening line), then the
 * open subgraphs/composites. The closers' exact bytes are reserved, so the
 * result stays under maxBytes.
 */
function joinCapped(l: Lines, maxBytes: number, kind: GraphKind): { text: string; truncated: boolean } {
	const full = l.out.join("\n");
	if (utf8Bytes(full) <= maxBytes) return { text: full, truncated: false };
	const closer = kind === "state" ? "}" : "end";
	const closingLines = (i: number): string[] => {
		const block = l.blockClose?.get(i);
		return [...(block !== undefined ? [block] : []), ...closersFor(l.depth[i], closer)];
	};
	const closingBytes = (i: number) => closingLines(i).reduce((n, c) => n + utf8Bytes(c) + 1, 0);
	let bytes = 0;
	let keep = 0;
	for (let i = 0; i < l.out.length; i++) {
		bytes += utf8Bytes(l.out[i]) + 1;
		if (bytes + closingBytes(i) > maxBytes) break;
		if (!l.noCut?.has(i)) keep = i + 1;
	}
	const lines = l.out.slice(0, keep);
	if (keep > 0) lines.push(...closingLines(keep - 1));
	return { text: lines.join("\n"), truncated: true };
}

function sizeOk(g: GraphInput): boolean {
	return g.nodes.length >= 1 && g.nodes.length <= GRAPH_CAPS.nodes && (g.edges?.length ?? 0) <= GRAPH_CAPS.edges && (g.groups?.length ?? 0) <= GRAPH_CAPS.groups;
}

export function serialize(rev: RevGraph, ids: IdAllocator, maxBytes: number = LOCAL_LIMITS.READ_MERMAID_MAX_BYTES): ReverseOutput {
	let lines: Lines;
	switch (rev.kind) {
		case "state":
			lines = toState(rev);
			break;
		case "er":
			lines = toEr(rev);
			break;
		case "architecture":
			lines = toArchitecture(rev);
			break;
		default:
			lines = toFlowchart(rev);
	}
	if (rev.title) {
		const t = rev.title.replace(/[\r\n\t]+/g, " ").replace(/[\\"]/g, (c) => `\\${c}`);
		lines.out.unshift("---", `title: "${t}"`, "---");
		lines.depth.unshift(0, 0, 0);
		// Front matter can't be cut, and every other line index moves down by three.
		const shifted = new Set<number>([0, 1]);
		for (const i of lines.noCut ?? []) shifted.add(i + 3);
		lines.noCut = shifted;
		if (lines.blockClose) lines.blockClose = new Map([...lines.blockClose].map(([i, c]) => [i + 3, c] as [number, string]));
	}
	const { text, truncated } = joinCapped(lines, maxBytes, rev.kind);
	const graph = toGraphJson(rev);
	const out: ReverseOutput = {
		kind: rev.kind,
		direction: rev.direction,
		mermaid: text,
		graphTooLarge: !sizeOk(graph),
		truncated,
		counts: { nodes: rev.nodes.length, edges: rev.edges.length, groups: rev.groups.length },
	};
	// The promise is "passes straight to generate", so the graph is checked with generate's own validation;
	// anything board data could still make invalid is left out rather than returned broken.
	if (!out.graphTooLarge) {
		if (graphIsValid(graph)) out.graph = graph;
		else out.graphInvalid = true;
	}
	if (ids.idMap.size) out.idMap = nullProtoRecord(ids.idMap.entries());
	return out;
}

/** Shared check for tests and callers: does a graph output pass the tool's own validation? */
export function graphIsValid(g: GraphInput): boolean {
	if (!graphSchema.safeParse(g).success) return false;
	try {
		graphFromJson(g, LOCAL_LIMITS);
		return true;
	} catch {
		return false;
	}
}
