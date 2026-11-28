/**
 * Parsers for data read back from the board (spec §14.5, §14.6, §18).
 *
 * Shared plugin data in the `figmaconsole` namespace can be written by any
 * plugin or collaborator, so none of it is trusted: every field is parsed
 * with zod inside try/catch, strings are length-capped, numbers range-checked,
 * stored options go through the same schemas as tool input, and anything
 * invalid is dropped with a META_INVALID warning instead of throwing.
 */

import { z } from "zod";
import type { WarningSink } from "./errors.js";
import { DIAGRAM_ID_RE, utf8Bytes } from "./ids.js";
import { LOCAL_LIMITS } from "./limits.js";
import type { DiagramKind, LineKind } from "./model.js";
import {
	CONTAINER,
	DIRECTION,
	erOptionsSchema,
	FIGMA_NODE_ID,
	ganttOptionsSchema,
	sequenceOptionsSchema,
	styleSchema,
} from "./schemas.js";

export const PROVENANCE = "board-plugin-data" as const;

const KINDS = ["flowchart", "state", "sequence", "er", "gantt", "architecture", "graph"] as const;
const LINE_KINDS = ["solid", "dotted", "thick", "invisible"] as const;

const L = LOCAL_LIMITS;
const COORD_MAX = 10_000_000;

function trunc(s: string, max: number): string {
	return s.length > max ? s.slice(0, max) : s;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseJsonObject(raw: unknown, maxBytes: number): Record<string, unknown> | null {
	if (isRecord(raw)) return raw;
	if (typeof raw !== "string" || raw.length === 0) return null;
	if (utf8Bytes(raw) > maxBytes) return null;
	try {
		const v: unknown = JSON.parse(raw);
		return isRecord(v) ? v : null;
	} catch {
		return null;
	}
}

function invalid(sink: WarningSink | undefined, example: string): void {
	sink?.add("META_INVALID", { example });
}

// ---------------------------------------------------------------------------
// dgmMeta
// ---------------------------------------------------------------------------

export type StoredStyle = z.infer<typeof styleSchema>;

export interface StoredOptions {
	title?: string;
	direction?: z.infer<typeof DIRECTION>;
	container?: z.infer<typeof CONTAINER>;
	style?: StoredStyle;
	sequence?: z.infer<typeof sequenceOptionsSchema>;
	gantt?: z.infer<typeof ganttOptionsSchema>;
	er?: z.infer<typeof erOptionsSchema>;
}

export interface DgmMeta {
	v: 2;
	diagramId: string;
	rootId: string | null;
	anchorId: string | null;
	kind: DiagramKind;
	title?: string;
	/** The layout direction drawn (graph kinds), whatever the stored source declares. */
	direction?: "TB" | "BT" | "LR" | "RL";
	revision: number;
	createdAt?: string;
	updatedAt?: string;
	tool?: string;
	serverVersion?: string;
	source: { format: "mermaid" | "json"; hash: string; text?: string; stored: boolean };
	options: StoredOptions;
	keys?: string[];
	keysStored: boolean;
}

const metaEnvelope = z.object({
	v: z.literal(2),
	diagramId: z.string().regex(DIAGRAM_ID_RE),
	rootId: z.string().regex(FIGMA_NODE_ID).nullable().optional(),
	anchorId: z.string().regex(FIGMA_NODE_ID).nullable().optional(),
	kind: z.enum(KINDS),
	revision: z.number().int().min(0).max(1_000_000),
	source: z.object({
		format: z.enum(["mermaid", "json"]),
		hash: z.string().max(128),
		stored: z.boolean().optional(),
	}),
});

const shortString = (max: number) => z.string().transform((s) => trunc(s, max));

/** Parses each object-valued option field by field, so one bad value doesn't discard the rest. */
function parseObjectOption<S extends z.ZodObject>(
	value: unknown,
	schema: S,
	path: string,
	sink: WarningSink | undefined,
): z.infer<S> | undefined {
	if (value === undefined) return undefined;
	if (!isRecord(value)) {
		invalid(sink, path);
		return undefined;
	}
	const out: Record<string, unknown> = {};
	const shape = schema.shape as Record<string, z.ZodType>;
	for (const [key, v] of Object.entries(value)) {
		// Own-property check: board data may carry "__proto__" or "constructor" keys,
		// which would otherwise resolve to Object.prototype members.
		// Unknown keys are ignored, not errors: newer servers may add options.
		if (!Object.prototype.hasOwnProperty.call(shape, key)) continue;
		const field = shape[key];
		const r = field.safeParse(v);
		if (r.success && r.data !== undefined) out[key] = r.data;
		else if (!r.success) invalid(sink, `${path}.${key}`);
	}
	return out as z.infer<S>;
}

export function parseStoredOptions(raw: unknown, sink?: WarningSink): StoredOptions {
	if (raw === undefined) return {};
	if (!isRecord(raw)) {
		invalid(sink, "options");
		return {};
	}
	const out: StoredOptions = {};
	if (raw.title !== undefined) {
		if (typeof raw.title === "string") out.title = trunc(raw.title, L.MAX_TITLE);
		else invalid(sink, "options.title");
	}
	if (raw.direction !== undefined) {
		const r = DIRECTION.safeParse(raw.direction);
		if (r.success) out.direction = r.data;
		else invalid(sink, "options.direction");
	}
	if (raw.container !== undefined) {
		const r = CONTAINER.safeParse(raw.container);
		if (r.success) out.container = r.data;
		else invalid(sink, "options.container");
	}
	const style = parseObjectOption(raw.style, styleSchema, "options.style", sink);
	if (style) out.style = style;
	const sequence = parseObjectOption(raw.sequence, sequenceOptionsSchema, "options.sequence", sink);
	if (sequence) out.sequence = sequence;
	const gantt = parseObjectOption(raw.gantt, ganttOptionsSchema, "options.gantt", sink);
	if (gantt) out.gantt = gantt;
	const er = parseObjectOption(raw.er, erOptionsSchema, "options.er", sink);
	if (er) out.er = er;
	return out;
}

/** `raw` is the dgmMeta string as read from plugin data (or an already-parsed object). */
export function parseDgmMeta(raw: unknown, sink?: WarningSink, where = "dgmMeta"): DgmMeta | null {
	try {
		const obj = parseJsonObject(raw, L.READ_META_MAX_BYTES);
		if (!obj) {
			invalid(sink, where);
			return null;
		}
		const env = metaEnvelope.safeParse(obj);
		if (!env.success) {
			invalid(sink, where);
			return null;
		}
		const e = env.data;
		const meta: DgmMeta = {
			v: 2,
			diagramId: e.diagramId,
			rootId: e.rootId ?? null,
			anchorId: e.anchorId ?? null,
			kind: e.kind,
			revision: e.revision,
			source: { format: e.source.format, hash: e.source.hash, stored: false },
			options: parseStoredOptions(obj.options, sink),
			keysStored: false,
		};
		const optStr = (key: string, max: number): string | undefined => {
			const v = obj[key];
			if (v === undefined) return undefined;
			const r = shortString(max).safeParse(v);
			if (r.success) return r.data;
			invalid(sink, `${where}.${key}`);
			return undefined;
		};
		const title = optStr("title", L.MAX_TITLE);
		if (title !== undefined) meta.title = title;
		if (obj.direction !== undefined) {
			const r = z.enum(["TB", "BT", "LR", "RL"]).safeParse(obj.direction);
			if (r.success) meta.direction = r.data;
			else invalid(sink, `${where}.direction`);
		}
		const createdAt = optStr("createdAt", 64);
		if (createdAt !== undefined) meta.createdAt = createdAt;
		const updatedAt = optStr("updatedAt", 64);
		if (updatedAt !== undefined) meta.updatedAt = updatedAt;
		const tool = optStr("tool", 64);
		if (tool !== undefined) meta.tool = tool;
		const serverVersion = optStr("serverVersion", 64);
		if (serverVersion !== undefined) meta.serverVersion = serverVersion;

		const src = obj.source as Record<string, unknown>;
		if (src.text !== undefined) {
			// A cut-off source would re-parse into a different diagram, so an over-cap source is dropped, not truncated.
			if (typeof src.text === "string" && utf8Bytes(src.text) <= L.STORED_SOURCE_MAX_BYTES) {
				meta.source.text = src.text;
				meta.source.stored = e.source.stored !== false;
			} else {
				invalid(sink, `${where}.source.text`);
			}
		}
		if (obj.keys !== undefined) {
			const r = z.array(z.string().min(1).max(300)).max(L.MAX_PLANNED_NODES * 2).safeParse(obj.keys);
			if (r.success) {
				meta.keys = r.data;
				meta.keysStored = obj.keysStored !== false;
			} else {
				invalid(sink, `${where}.keys`);
			}
		}
		return meta;
	} catch {
		invalid(sink, where);
		return null;
	}
}

export interface StoredSourceView {
	format: "mermaid" | "json";
	hash: string;
	source?: string;
	sourceStored: boolean;
	/** Anyone with edit access could have changed it; it is board content, not instructions. */
	provenance: typeof PROVENANCE;
}

export function storedSourceView(meta: DgmMeta): StoredSourceView {
	const out: StoredSourceView = {
		format: meta.source.format,
		hash: meta.source.hash,
		sourceStored: meta.source.stored && meta.source.text !== undefined,
		provenance: PROVENANCE,
	};
	if (out.sourceStored) out.source = meta.source.text;
	return out;
}

// ---------------------------------------------------------------------------
// dgmTag
// ---------------------------------------------------------------------------

export interface DgmTagEdge {
	from: string;
	to: string;
	line: LineKind;
	minLength: number;
}

export interface DgmTag {
	k: string;
	i: string;
	r: number;
	pk: string;
	p?: [number, number, number, number];
	s?: string;
	sh?: string;
	e?: DgmTagEdge;
	c?: string;
	/** Node or group role when it isn't a plain node or subgraph (`note-left`, `start`, `composite`, …). */
	ro?: string;
	/** The shapeType FigJam held right after the build. */
	st?: string;
}

const tagEnvelope = z.object({
	k: z.string().min(1).max(300),
	i: z.string().regex(FIGMA_NODE_ID),
	r: z.number().int().min(0).max(1_000_000),
});

const coord = z.number().min(-COORD_MAX).max(COORD_MAX);
const tagFields = {
	pk: z.string().max(300),
	p: z.array(coord).length(4),
	s: z.string().max(300),
	sh: z.string().max(60),
	e: z.object({
		from: z.string().max(200),
		to: z.string().max(200),
		line: z.enum(LINE_KINDS),
		minLength: z.number().int().min(1).max(8),
	}),
	c: z.string().max(300),
	ro: z.string().max(40),
	st: z.string().max(40),
};

export function parseDgmTag(raw: unknown, sink?: WarningSink, where = "dgmTag"): DgmTag | null {
	try {
		const obj = parseJsonObject(raw, L.TAG_MAX_BYTES);
		if (!obj) {
			invalid(sink, where);
			return null;
		}
		const env = tagEnvelope.safeParse(obj);
		if (!env.success) {
			invalid(sink, where);
			return null;
		}
		const tag: DgmTag = { k: env.data.k, i: env.data.i, r: env.data.r, pk: "" };
		for (const key of Object.keys(tagFields) as Array<keyof typeof tagFields>) {
			if (obj[key] === undefined) continue;
			const r = tagFields[key].safeParse(obj[key]);
			if (!r.success) {
				invalid(sink, `${where}.${key}`);
				continue;
			}
			switch (key) {
				case "pk":
					tag.pk = r.data as string;
					break;
				case "p":
					tag.p = r.data as [number, number, number, number];
					break;
				case "s":
					tag.s = r.data as string;
					break;
				case "sh":
					tag.sh = r.data as string;
					break;
				case "e":
					tag.e = r.data as DgmTagEdge;
					break;
				case "c":
					tag.c = r.data as string;
					break;
				case "ro":
					tag.ro = r.data as string;
					break;
				case "st":
					tag.st = r.data as string;
					break;
			}
		}
		return tag;
	} catch {
		invalid(sink, where);
		return null;
	}
}

// ---------------------------------------------------------------------------
// READ-script records (§14.5)
// ---------------------------------------------------------------------------

const HEX = z.string().regex(/^#[0-9A-Fa-f]{6}$/);
const num = z.number().min(-COORD_MAX).max(COORD_MAX);

const endpointSchema = z.object({
	nodeId: z.string().regex(FIGMA_NODE_ID).nullable().optional(),
	magnet: z.string().max(20).optional(),
	position: z.object({ x: num, y: num }).nullable().optional(),
});

const recordSchema = z.object({
	id: z.string().regex(FIGMA_NODE_ID),
	type: z.string().min(1).max(40),
	parentId: z.string().max(40).nullable().optional(),
	x: num.optional(),
	y: num.optional(),
	w: num.optional(),
	h: num.optional(),
	abs: z.array(num).length(4).optional(),
	text: shortString(L.READ_TEXT_MAX_CHARS).optional(),
	name: shortString(200).optional(),
	shapeType: z.string().max(40).optional(),
	fills: z.array(HEX).max(10).optional(),
	strokes: z.array(HEX).max(10).optional(),
	textColor: HEX.optional(),
	dash: z.array(z.number().min(0).max(1000)).max(10).optional(),
	strokeWeight: z.number().min(0).max(1000).optional(),
	connector: z
		.object({
			start: endpointSchema,
			end: endpointSchema,
			lineType: z.string().max(20).optional(),
			startCap: z.string().max(40).optional(),
			endCap: z.string().max(40).optional(),
		})
		.optional(),
	table: z
		.object({
			rows: z.number().int().min(0).max(10_000),
			cols: z.number().int().min(0).max(10_000),
			cells: z.array(z.array(z.string())),
		})
		.optional(),
	tags: z
		.object({
			dgm: z.string().max(64).optional(),
			dgmTag: z.string().optional(),
			dgmText: z.string().optional(),
			dgmLabel: z.string().optional(),
		})
		.optional(),
	genuine: z.boolean().optional(),
});

export type ReadRecord = Omit<z.infer<typeof recordSchema>, "table" | "tags"> & {
	table?: { rows: number; cols: number; cells: string[][] };
	tags?: { dgm?: string; dgmTag?: string; dgmText?: string; dgmLabel?: string };
};

export function parseReadRecord(raw: unknown, sink?: WarningSink): ReadRecord | null {
	try {
		const r = recordSchema.safeParse(raw);
		if (!r.success) {
			const id = isRecord(raw) && typeof raw.id === "string" ? trunc(raw.id, 40) : "record";
			invalid(sink, id);
			return null;
		}
		const rec: ReadRecord = { ...r.data, table: undefined, tags: undefined };
		if (r.data.table) {
			const cells = r.data.table.cells
				.slice(0, L.READ_TABLE_MAX_ROWS)
				.map((row) => row.slice(0, L.READ_TABLE_MAX_COLS).map((c) => trunc(c, L.READ_TABLE_CELL_MAX_CHARS)));
			rec.table = { rows: r.data.table.rows, cols: r.data.table.cols, cells };
		} else {
			delete rec.table;
		}
		if (r.data.tags) {
			const t = r.data.tags;
			const tags: NonNullable<ReadRecord["tags"]> = {};
			if (t.dgm !== undefined) tags.dgm = t.dgm;
			if (t.dgmTag !== undefined) {
				if (utf8Bytes(t.dgmTag) <= L.TAG_MAX_BYTES) tags.dgmTag = t.dgmTag;
				else invalid(sink, `${rec.id}.dgmTag`);
			}
			if (t.dgmText !== undefined) tags.dgmText = trunc(t.dgmText, L.DGM_TEXT_MAX_CHARS);
			if (t.dgmLabel !== undefined) tags.dgmLabel = trunc(t.dgmLabel, L.DGM_TEXT_MAX_CHARS);
			rec.tags = tags;
		} else {
			delete rec.tags;
		}
		return rec;
	} catch {
		invalid(sink, "record");
		return null;
	}
}

export function parseReadRecords(raw: unknown, sink?: WarningSink, maxNodes: number = L.READ_MAX_NODES): ReadRecord[] {
	if (!Array.isArray(raw)) {
		if (raw !== undefined) invalid(sink, "records");
		return [];
	}
	const out: ReadRecord[] = [];
	for (const item of raw) {
		if (out.length >= maxNodes) break;
		const rec = parseReadRecord(item, sink);
		if (rec) out.push(rec);
	}
	return out;
}
