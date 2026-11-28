/**
 * Intermediate representation shared by every diagram front end (Mermaid
 * parsers, the JSON graph) and every back end (layout, plan, reverse).
 *
 * Arrays carry source order and are the only ordering. Anything keyed by a
 * source id goes through a `Map` built from them, never a plain object, so ids
 * like `__proto__` or `constructor` stay ordinary (spec §8, §18).
 */

import type { Warning } from "./errors.js";
import type { NodeShape } from "./shapes.js";

/** FigJam connector caps, in the order the tool schema lists them. */
export const CAPS = [
	"NONE",
	"ARROW_LINES",
	"ARROW_EQUILATERAL",
	"TRIANGLE_FILLED",
	"DIAMOND_FILLED",
	"CIRCLE_FILLED",
	"ERD_ZERO_OR_ONE",
	"ERD_EXACTLY_ONE",
	"ERD_ZERO_OR_MORE",
	"ERD_ONE_OR_MORE",
	"ERD_ONE",
	"ERD_MANY",
] as const;

export type DiagramKind = "flowchart" | "state" | "sequence" | "er" | "gantt" | "architecture" | "graph";
export type GraphKind = "flowchart" | "state" | "er" | "architecture" | "graph";
export type Direction = "TB" | "BT" | "LR" | "RL";
export type Cap = (typeof CAPS)[number];
export type LineKind = "solid" | "dotted" | "thick" | "invisible";
export type LineType = "elbowed" | "straight" | "curved";
export type Side = "TOP" | "BOTTOM" | "LEFT" | "RIGHT";

/** Channels are 0..1. Alpha 0 means "none" (no paint) in every color mode. */
export interface Rgba {
	r: number;
	g: number;
	b: number;
	a: number;
}

export interface TextRun {
	start: number;
	end: number;
	bold?: boolean;
	italic?: boolean;
}

export interface RichText {
	/** Decoded plain text with "\n" line breaks. */
	text: string;
	/** Offsets into `text` in UTF-16 code units. Omitted when there is no emphasis. */
	runs?: TextRun[];
	/** http(s) or mailto link on the whole label. */
	link?: string;
}

export interface StyleSpec {
	fill?: Rgba;
	stroke?: Rgba;
	strokeWidth?: number;
	dash?: number[];
	textColor?: Rgba;
	bold?: boolean;
	italic?: boolean;
	fontSize?: number;
	opacity?: number;
}

export type NodeRole =
	| "node"
	| "start"
	| "end"
	| "choice"
	| "fork"
	| "join"
	| "note"
	| "entity"
	| "junction"
	| "text"
	| "sticky";

export interface ErAttribute {
	type: string;
	name: string;
	keys: Array<"PK" | "FK" | "UK">;
	comment?: string;
	nullable?: boolean;
}

export interface DNode {
	id: string;
	label: RichText;
	shape: NodeShape;
	role: NodeRole;
	group?: string;
	style: StyleSpec;
	classes: string[];
	line: number;
	entity?: { attributes: ErAttribute[] };
	noteFor?: { target: string; side: "left" | "right" | "over" };
	/** Architecture icon name as written (never fetched; kept for the reverse direction). */
	icon?: string;
}

export interface DEdge {
	/** "e:<index>" in source order (invisible edges included, as Mermaid counts them). */
	key: string;
	from: string;
	to: string;
	label?: RichText;
	line: LineKind;
	startCap: Cap;
	endCap: Cap;
	minLength: number;
	lineType?: LineType;
	style: StyleSpec;
	sides?: { from?: Side; to?: Side };
	crossMarker?: "start" | "end" | "both";
	isNoteLink?: boolean;
	/** Mermaid edge id (`e1@-->`), kept so the reverse direction can restore it. */
	edgeId?: string;
	/**
	 * Architecture `{group}` ends: the service written in the source when
	 * `from`/`to` was lifted to its group, so FigJam can fall back to it.
	 */
	via?: { from?: string; to?: string };
	sourceLine: number;
}

export interface DGroup {
	id: string;
	label: RichText;
	parent?: string;
	direction?: Direction;
	style: StyleSpec;
	role: "subgraph" | "composite" | "region" | "arch-group" | "er-group";
	line: number;
	/** Architecture group icon as written. */
	icon?: string;
}

export interface GraphModel {
	kind: GraphKind;
	direction: Direction;
	directionExplicit: boolean;
	nodes: DNode[];
	edges: DEdge[];
	groups: DGroup[];
	align?: Array<{ axis: "row" | "column"; ids: string[] }>;
}

export interface Participant {
	id: string;
	label: RichText;
	type: "participant" | "actor" | "boundary" | "control" | "entity" | "database" | "collections" | "queue";
	box?: number;
	createdAtEvent?: number;
	destroyedAtEvent?: number;
	link?: string;
	line: number;
}

export interface SeqBox {
	label?: string;
	color?: Rgba;
	participants: string[];
	line: number;
}

export interface SeqArrow {
	line: "solid" | "dotted";
	start: "none" | "filled" | "open";
	end: "none" | "filled" | "open" | "cross";
	half?: boolean;
}

export type SeqEvent =
	| {
			t: "msg";
			from: string;
			to: string;
			arrow: SeqArrow;
			label: RichText;
			activate?: "+" | "-";
			centralFrom?: boolean;
			centralTo?: boolean;
			number?: string;
			line: number;
	  }
	| { t: "note"; placement: "left" | "right" | "over"; on: string[]; text: RichText; line: number }
	| { t: "activate" | "deactivate"; who: string; line: number }
	| { t: "block"; kind: "loop" | "alt" | "opt" | "par" | "critical" | "break" | "rect"; label: string; color?: Rgba; line: number }
	| { t: "branch"; kind: "else" | "and" | "option"; label: string; line: number }
	| { t: "end"; line: number }
	| { t: "create" | "destroy"; who: string; line: number };

export interface SequenceModel {
	participants: Participant[];
	boxes: SeqBox[];
	events: SeqEvent[];
	autonumberUsed: boolean;
}

export interface GanttTask {
	id: string;
	generatedId: boolean;
	name: RichText;
	/** UTC milliseconds; end is exclusive. */
	startMs: number;
	endMs: number;
	/**
	 * Where the bar is drawn to when it differs from endMs: a duration end pushed
	 * past trailing excluded days (Mermaid's renderEndTime). Dependencies and the
	 * scale use endMs.
	 */
	renderEndMs?: number;
	tags: { done: boolean; active: boolean; crit: boolean; milestone: boolean; vert: boolean };
	deps: string[];
	link?: string;
	line: number;
}

export interface GanttModel {
	dateFormat: string;
	axisFormat?: string;
	tickInterval?: { n: number; unit: "millisecond" | "second" | "minute" | "hour" | "day" | "week" | "month" };
	/** weekdays are getUTCDay() numbers (0 = Sunday); dates are ISO yyyy-mm-dd (UTC). */
	excludes: { weekends: boolean; weekdays: number[]; dates: string[] };
	/** `includes` dates (ISO): never excluded. */
	includes?: string[];
	weekend: "saturday" | "friday";
	/** Week start for week ticks, as a getUTCDay() number (default 1, Monday). */
	weekday: number;
	todayMarker: boolean;
	inclusiveEndDates: boolean;
	topAxis: boolean;
	compact: boolean;
	sections: Array<{ name: string; tasks: GanttTask[] }>;
}

export interface DiagramSource {
	format: "mermaid" | "json";
	hash: string;
	text?: string;
}

interface DiagramModelBase {
	title?: string;
	accTitle?: string;
	accDescr?: string;
	warnings: Warning[];
	source: DiagramSource;
}

export type GraphDiagramModel = DiagramModelBase & { kind: GraphKind; graph: GraphModel };
export type SequenceDiagramModel = DiagramModelBase & { kind: "sequence"; seq: SequenceModel };
export type GanttDiagramModel = DiagramModelBase & { kind: "gantt"; gantt: GanttModel };
export type DiagramModel = GraphDiagramModel | SequenceDiagramModel | GanttDiagramModel;

export function isGraphDiagram(model: DiagramModel): model is GraphDiagramModel {
	return model.kind !== "sequence" && model.kind !== "gantt";
}
