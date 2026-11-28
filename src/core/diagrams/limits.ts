/**
 * Every diagram cap as a named constant, with Local and Cloud variants
 * (spec §18). Cloud caps are lower where work runs on Worker CPU.
 *
 * Parsers never check sizes after the fact: they reserve capacity through a
 * LimitCounter before allocating, so no input can build a structure past a cap
 * (an `&` product of 400 × 400 fails before a single edge exists).
 */

import { DiagramError } from "./errors.js";
import type { DiagramModel } from "./model.js";

const LOCAL = {
	MODE: "local" as "local" | "cloud",

	// Mermaid source
	MERMAID_MAX_CHARS: 50_000,
	MERMAID_MAX_LINES: 3_000,
	MERMAID_MAX_LINE_CHARS: 4_000,
	NODE_DATA_MAX_BYTES: 4_096,
	PARTICIPANT_JSON_MAX_BYTES: 1_024,

	// Ids. Source ids (Mermaid node, subgraph, state, entity, service, participant and
	// task ids; JSON ids via GRAPH_ID) are capped at 64 characters. Ids the parsers
	// derive from them (state `__start_<scope>`, `<composite>__region<n>`, notes) stay
	// under MAX_DERIVED_ID_CHARS. With those, every element key (`n:<id>`, `g:<id>`,
	// `x:<kind>:<id>`) stays under MAX_KEY_CHARS and every dgmTag under TAG_MAX_BYTES,
	// which the plan checks again before building.
	MAX_ID_CHARS: 64,
	MAX_DERIVED_ID_CHARS: 100,
	MAX_KEY_CHARS: 300,

	// Labels (characters after decoding)
	MAX_NODE_LABEL: 1_000,
	MAX_EDGE_LABEL: 300,
	MAX_TITLE: 200,
	MAX_GROUP_LABEL: 200,

	// Graph-like diagrams, counted while parsing
	MAX_NODES: 500,
	MAX_EDGES: 1_000,
	MAX_GROUPS: 100,
	MAX_GROUP_DEPTH: 10,

	// JSON graph zod caps (the schema is shared by both modes; GraphBuilder applies the mode caps)
	JSON_MAX_NODES: 500,
	JSON_MAX_EDGES: 1_000,
	JSON_MAX_GROUPS: 100,

	// Density budget (§13.1)
	MAX_LAYERED_SIZE: 10_000,
	EDGE_BACKSTOP_FACTOR: 2.5,
	EDGE_BACKSTOP_CONSTANT: 100,

	// Sequence
	MAX_PARTICIPANTS: 50,
	MAX_EVENTS: 1_500,
	MAX_BLOCK_DEPTH: 10,

	// ER
	MAX_ENTITIES: 150,
	MAX_ATTRIBUTES: 100,
	MAX_CELLS: 6_000,
	MAX_RELATIONSHIPS: 400,

	// Gantt
	MAX_TASKS: 500,
	MAX_SPAN_YEARS: 50,
	MAX_SPAN_DAYS: 50 * 366,
	MAX_TICKS: 400,
	MAX_EXCLUDE_STEPS: 2_000_000,

	// Architecture
	MAX_SERVICES: 300,
	MAX_ARCH_GROUPS: 60,

	// Measure pass
	MAX_MEASURE_TEXTS: 8_000,
	MEASURE_BATCH_TEXTS: 2_000,
	MEASURE_BATCH_BYTES: 800_000,

	// Plan and scripts
	MAX_PLANNED_NODES: 3_000,
	MAX_BUILD_SCRIPT_BYTES: 900_000,
	MAX_ROUTE_CHECKS: 150,
	MAX_ROUTE_SVG_BYTES: 8_192,

	// Plugin data
	META_MAX_BYTES: 95_000,
	META_PLAN_MAX_BYTES: 94_800,
	STORED_SOURCE_MAX_BYTES: 60_000,
	TAG_MAX_BYTES: 1_024,
	DGM_TEXT_MAX_CHARS: 2_000,
	DGM_TEXT_MAX_BYTES: 20_000,

	// Placement
	PLACEMENT_MAX_ABS: 1_000_000,

	// Read tool
	READ_MAX_NODES: 2_000,
	READ_DEFAULT_MAX_NODES: 500,
	READ_MERMAID_MAX_BYTES: 200_000,
	READ_TEXT_MAX_CHARS: 2_000,
	READ_SKIPPED_MAX: 50,
	READ_EDITS_LIST_MAX: 200,
	READ_DGM_SCAN_MAX: 20_000,
	READ_TABLE_MAX_ROWS: 100,
	READ_TABLE_MAX_COLS: 20,
	READ_TABLE_CELL_MAX_CHARS: 500,
	READ_META_MAX_BYTES: 100_000,
};

export type DiagramLimits = Readonly<typeof LOCAL>;

export const LOCAL_LIMITS: DiagramLimits = Object.freeze({ ...LOCAL });

export const CLOUD_LIMITS: DiagramLimits = Object.freeze({
	...LOCAL,
	MODE: "cloud" as const,
	MAX_NODES: 300,
	MAX_EDGES: 600,
	MAX_GROUPS: 60,
	MAX_LAYERED_SIZE: 5_000,
	MAX_ENTITIES: 100,
	MAX_CELLS: 4_000,
	MAX_RELATIONSHIPS: 300,
	MAX_SERVICES: 200,
	MAX_ARCH_GROUPS: 40,
	MAX_PLANNED_NODES: 2_000,
});

/** Named for the spec's references; the values live in the limit objects. */
export const MAX_LAYERED_SIZE_LOCAL = LOCAL_LIMITS.MAX_LAYERED_SIZE;
export const MAX_LAYERED_SIZE_CLOUD = CLOUD_LIMITS.MAX_LAYERED_SIZE;

export function limitsFor(isRemoteMode: boolean | undefined): DiagramLimits {
	return isRemoteMode ? CLOUD_LIMITS : LOCAL_LIMITS;
}

export type CountedKind =
	| "nodes"
	| "edges"
	| "groups"
	| "participants"
	| "events"
	| "entities"
	| "attributes"
	| "cells"
	| "relationships"
	| "tasks"
	| "services"
	| "archGroups";

const KIND_LIMIT: Record<CountedKind, keyof DiagramLimits> = {
	nodes: "MAX_NODES",
	edges: "MAX_EDGES",
	groups: "MAX_GROUPS",
	participants: "MAX_PARTICIPANTS",
	events: "MAX_EVENTS",
	entities: "MAX_ENTITIES",
	attributes: "MAX_ATTRIBUTES",
	cells: "MAX_CELLS",
	relationships: "MAX_RELATIONSHIPS",
	tasks: "MAX_TASKS",
	services: "MAX_SERVICES",
	archGroups: "MAX_ARCH_GROUPS",
};

const NOUNS: Record<CountedKind, [singular: string, plural: string]> = {
	nodes: ["node", "nodes"],
	edges: ["edge", "edges"],
	groups: ["group", "groups"],
	participants: ["participant", "participants"],
	events: ["event", "events"],
	entities: ["entity", "entities"],
	attributes: ["attribute", "attributes"],
	cells: ["table cell", "table cells"],
	relationships: ["relationship", "relationships"],
	tasks: ["task", "tasks"],
	services: ["service", "services"],
	archGroups: ["group", "groups"],
};

/** Thousands separators without Intl, so messages are identical in Node and Workers. */
export function formatCount(n: number): string {
	const s = String(Math.trunc(Math.abs(n)));
	let out = "";
	for (let i = 0; i < s.length; i++) {
		if (i > 0 && (s.length - i) % 3 === 0) out += ",";
		out += s[i];
	}
	return n < 0 ? `-${out}` : out;
}

const fmt = formatCount;

function modeSuffix(limits: DiagramLimits): string {
	return limits.MODE === "cloud" ? " in Cloud Mode" : "";
}

export function limitError(
	limits: DiagramLimits,
	limit: string,
	value: number,
	max: number,
	message: string,
	line?: number,
): DiagramError {
	return new DiagramError({
		code: "LIMIT_EXCEEDED",
		message,
		line,
		details: { limit, value, max, mode: limits.MODE },
	});
}

/** Reserves capacity before anything is allocated; throws LIMIT_EXCEEDED instead of growing past a cap. */
export class LimitCounter {
	private readonly counts = new Map<CountedKind, number>();

	constructor(readonly limits: DiagramLimits) {}

	count(kind: CountedKind): number {
		return this.counts.get(kind) ?? 0;
	}

	max(kind: CountedKind): number {
		return this.limits[KIND_LIMIT[kind]] as number;
	}

	/**
	 * @param detail explains a multi-item reservation, e.g.
	 *   "an & group of 400 times one of 400".
	 */
	reserve(kind: CountedKind, n: number, line?: number, detail?: string): void {
		if (n <= 0) return;
		const current = this.count(kind);
		const total = current + n;
		const max = this.max(kind);
		if (total > max) {
			const [one, many] = NOUNS[kind];
			const where = line !== undefined ? `Line ${line}` : "The input";
			const limitText = `the limit is ${fmt(max)}${modeSuffix(this.limits)}`;
			let message: string;
			if (n === 1) {
				message = `${where} adds ${one} number ${fmt(total)}; the limit is ${fmt(max)} ${many}${modeSuffix(this.limits)}.`;
			} else if (current === 0) {
				message = `${where} would create ${fmt(n)} ${many}${detail ? ` (${detail})` : ""}; ${limitText}.`;
			} else {
				message = `${where} would create ${fmt(n)} ${many}${detail ? ` (${detail})` : ""}, bringing the total to ${fmt(total)}; ${limitText}.`;
			}
			throw limitError(this.limits, kind, total, max, message, line);
		}
		this.counts.set(kind, total);
	}

	/** Gives back capacity, e.g. when a referenced id turns out to be a subgraph rather than a node. */
	release(kind: CountedKind, n = 1): void {
		this.counts.set(kind, Math.max(0, this.count(kind) - n));
	}

	reserveNode(line?: number): void {
		this.reserve("nodes", 1, line);
	}

	reserveEdges(n: number, line?: number, detail?: string): void {
		this.reserve("edges", n, line, detail);
	}

	reserveGroup(line?: number): void {
		this.reserve("groups", 1, line);
	}

	checkDepth(depth: number, line: number | undefined, what = "Groups"): void {
		const max = this.limits.MAX_GROUP_DEPTH;
		if (depth > max) {
			const where = line !== undefined ? `Line ${line}: ` : "";
			throw limitError(
				this.limits,
				"groupDepth",
				depth,
				max,
				`${where}${what} are nested ${depth} deep; the limit is ${max}.`,
				line,
			);
		}
	}
}

export function checkLabelLength(
	limits: DiagramLimits,
	text: string,
	max: number,
	what: string,
	line?: number,
): void {
	if (text.length > max) {
		const where = line !== undefined ? `Line ${line}: this` : "This";
		throw limitError(
			limits,
			"labelLength",
			text.length,
			max,
			`${where} ${what} is ${fmt(text.length)} characters after decoding; the limit is ${fmt(max)}.`,
			line,
		);
	}
}

/**
 * One id against its cap. Every parser's ids pass through here (checkModelLimits
 * runs after every parse, before dryRun returns and before anything is planned),
 * so no parser can let an id through that would overflow an element key, a
 * dgmTag or a result schema.
 */
export function checkIdLength(limits: DiagramLimits, id: string, what: string, line: number | undefined, derived = false): void {
	const max = derived ? limits.MAX_DERIVED_ID_CHARS : limits.MAX_ID_CHARS;
	if (id.length <= max) return;
	const shown = id.length > 40 ? `${id.slice(0, 40)}…` : id;
	const where = line !== undefined && line > 0 ? `Line ${line}: the` : "The";
	throw limitError(limits, "idLength", id.length, max, `${where} ${what} id '${shown}' is ${fmt(id.length)} characters; ids can be at most ${max} characters.`, line !== undefined && line > 0 ? line : undefined);
}

/** Ids the state parser makes up (pseudo-states, notes, regions) rather than ones written in the source. */
function isDerivedNode(n: { role: string }): boolean {
	return n.role === "start" || n.role === "end" || n.role === "note";
}

/**
 * Post-parse check, run again after title/direction overrides. Parsers already
 * enforce counts while parsing; this guards models built any other way, and is
 * where id lengths are enforced for every kind.
 */
export function checkModelLimits(model: DiagramModel, limits: DiagramLimits): void {
	if (model.title !== undefined) checkLabelLength(limits, model.title, limits.MAX_TITLE, "title");
	if (model.kind === "sequence") {
		const seq = model.seq;
		for (const p of seq.participants) checkIdLength(limits, p.id, "participant", p.line);
		if (seq.participants.length > limits.MAX_PARTICIPANTS) {
			throw limitError(
				limits,
				"participants",
				seq.participants.length,
				limits.MAX_PARTICIPANTS,
				`The diagram has ${seq.participants.length} participants; the limit is ${limits.MAX_PARTICIPANTS}.`,
			);
		}
		if (seq.events.length > limits.MAX_EVENTS) {
			throw limitError(
				limits,
				"events",
				seq.events.length,
				limits.MAX_EVENTS,
				`The diagram has ${fmt(seq.events.length)} events; the limit is ${fmt(limits.MAX_EVENTS)}.`,
			);
		}
		return;
	}
	if (model.kind === "gantt") {
		for (const s of model.gantt.sections) for (const t of s.tasks) checkIdLength(limits, t.id, "task", t.line);
		const tasks = model.gantt.sections.reduce((n, s) => n + s.tasks.length, 0);
		if (tasks > limits.MAX_TASKS) {
			throw limitError(
				limits,
				"tasks",
				tasks,
				limits.MAX_TASKS,
				`The chart has ${tasks} tasks; the limit is ${limits.MAX_TASKS}.`,
			);
		}
		return;
	}
	const g = model.graph;
	const checks: Array<[string, number, number]> = [
		["nodes", g.nodes.length, limits.MAX_NODES],
		["edges", g.edges.length, limits.MAX_EDGES],
		["groups", g.groups.length, limits.MAX_GROUPS],
	];
	for (const [what, value, max] of checks) {
		if (value > max) {
			throw limitError(
				limits,
				what,
				value,
				max,
				`The diagram has ${fmt(value)} ${what}; the limit is ${fmt(max)}${modeSuffix(limits)}.`,
			);
		}
	}
	for (const n of g.nodes) {
		checkIdLength(limits, n.id, "node", n.line, isDerivedNode(n));
		checkLabelLength(limits, n.label.text, limits.MAX_NODE_LABEL, "node label", n.line);
	}
	for (const e of g.edges) {
		if (e.label) checkLabelLength(limits, e.label.text, limits.MAX_EDGE_LABEL, "edge label", e.sourceLine);
	}
	const parentOf = new Map<string, string | undefined>();
	for (const grp of g.groups) {
		checkIdLength(limits, grp.id, "group", grp.line, grp.role === "region");
		checkLabelLength(limits, grp.label.text, limits.MAX_GROUP_LABEL, "group label", grp.line);
		parentOf.set(grp.id, grp.parent);
	}
	for (const grp of g.groups) {
		let depth = 1;
		let p = grp.parent;
		// Bounded by the group count, so a malformed cycle can't spin forever.
		while (p !== undefined && depth <= g.groups.length + 1) {
			depth++;
			p = parentOf.get(p);
		}
		if (depth > limits.MAX_GROUP_DEPTH) {
			throw limitError(
				limits,
				"groupDepth",
				depth,
				limits.MAX_GROUP_DEPTH,
				`Group '${grp.id}' is nested ${depth} deep; the limit is ${limits.MAX_GROUP_DEPTH}.`,
				grp.line,
			);
		}
	}
}
