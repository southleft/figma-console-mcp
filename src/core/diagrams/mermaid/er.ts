/**
 * Mermaid erDiagram parser → GraphModel with entities (spec §9.7).
 *
 * Entities, attributes, table cells and relationships are counted while
 * parsing, so a huge input fails on the line that crosses a cap. Attribute
 * names, types, keys and comments are kept literally: they are never parsed
 * for emphasis (`customer_id` stays `customer_id`).
 */

import { DiagramError, type WarningSink } from "../errors.js";
import { formatCount, LimitCounter, limitError, type DiagramLimits } from "../limits.js";
import type { Cap, DEdge, DGroup, DNode, Direction, ErAttribute, GraphModel, RichText } from "../model.js";
import { decodeLabel, unquoteLabel } from "../rich-text.js";
import { erColumns } from "../er-table.js";
import { GraphBuilder } from "./graph-builder.js";
import type { Preprocessed } from "./preprocess.js";
import { Scanner } from "./scanner.js";
import { CLASS_NAME_RE, readNameList, StyleCollector } from "./styling.js";

export interface ErResult {
	graph: GraphModel;
	accTitle?: string;
	accDescr?: string;
}

const DIRECTIONS: ReadonlyMap<string, Direction> = new Map([
	["TB", "TB"],
	["TD", "TB"],
	["BT", "BT"],
	["LR", "LR"],
	["RL", "RL"],
]);

/** Left markers (start cap) and right markers (end cap) of the symbolic form. */
export const ER_LEFT_MARKERS: ReadonlyMap<string, Cap> = new Map([
	["|o", "ERD_ZERO_OR_ONE"],
	["||", "ERD_EXACTLY_ONE"],
	["}o", "ERD_ZERO_OR_MORE"],
	["}|", "ERD_ONE_OR_MORE"],
]);
export const ER_RIGHT_MARKERS: ReadonlyMap<string, Cap> = new Map([
	["o|", "ERD_ZERO_OR_ONE"],
	["||", "ERD_EXACTLY_ONE"],
	["o{", "ERD_ZERO_OR_MORE"],
	["|{", "ERD_ONE_OR_MORE"],
]);

/** Word-form cardinalities, longest first so `one or more` wins over `one`. */
export const ER_WORDS: ReadonlyArray<[string, Cap]> = (
	[
		["one or zero", "ERD_ZERO_OR_ONE"],
		["zero or one", "ERD_ZERO_OR_ONE"],
		["only one", "ERD_EXACTLY_ONE"],
		["1", "ERD_EXACTLY_ONE"],
		["one or more", "ERD_ONE_OR_MORE"],
		["one or many", "ERD_ONE_OR_MORE"],
		["many(1)", "ERD_ONE_OR_MORE"],
		["1+", "ERD_ONE_OR_MORE"],
		["zero or more", "ERD_ZERO_OR_MORE"],
		["zero or many", "ERD_ZERO_OR_MORE"],
		["many(0)", "ERD_ZERO_OR_MORE"],
		["0+", "ERD_ZERO_OR_MORE"],
	] as Array<[string, Cap]>
).sort((a, b) => b[0].length - a[0].length);

/** One anchored regex per word form; words may be separated by any run of spaces or tabs. */
const WORD_RES: ReadonlyArray<[RegExp, Cap]> = ER_WORDS.map(([words, cap]) => [
	new RegExp(`^${words.replace(/[()+]/g, "\\$&").replace(/ /g, "[ \\t]+")}(?=[ \\t])`),
	cap,
]);

const NAME_START = /[A-Za-z0-9_À-￿]/;
const NAME_CHAR = /[A-Za-z0-9_À-￿-]/;
const ATTR_NAME_START = /[A-Za-z_À-￿]/;
const ATTR_NAME_CHAR = /[A-Za-z0-9_.À-￿-]/;
const RELATIONSHIP_FORM = "CUSTOMER ||--o{ ORDER : places, or CUSTOMER only one to zero or more ORDER : places";

interface Entity {
	node: DNode;
	cells: number;
}

class Cursor {
	pos = 0;
	constructor(
		readonly s: Scanner,
		readonly text: string,
		readonly start: number,
		readonly no: number,
	) {
		this.ws();
	}
	ws(): void {
		while (this.text[this.pos] === " " || this.text[this.pos] === "\t") this.pos++;
	}
	eol(): boolean {
		return this.pos >= this.text.length;
	}
	peek(n = 0): string {
		return this.text[this.pos + n] ?? "";
	}
	startsWith(t: string): boolean {
		return this.text.startsWith(t, this.pos);
	}
	word(): string {
		let q = this.pos;
		while (q < this.text.length && /[A-Za-z]/.test(this.text[q])) q++;
		return this.text.slice(this.pos, q);
	}
	isWord(w: string): boolean {
		if (!this.startsWith(w)) return false;
		const after = this.text[this.pos + w.length];
		return after === undefined || after === " " || after === "\t";
	}
	rest(): string {
		const r = this.text.slice(this.pos);
		this.pos = this.text.length;
		return r;
	}
	error(expected: string[], p = this.pos, message?: string): DiagramError {
		return this.s.error(expected, this.start + p, message);
	}
	errorMsg(message: string, p = this.pos): DiagramError {
		return this.s.errorMsg(message, this.start + p);
	}
}

export class ErParser {
	private readonly s: Scanner;
	private readonly counter: LimitCounter;
	private readonly b: GraphBuilder;
	private readonly styles: StyleCollector;
	private readonly entities = new Map<string, Entity>();
	private readonly groupStack: Array<{ id: string; line: number }> = [];
	private readonly groupLines = new Map<string, number>();
	private direction: Direction = "TB";
	private directionExplicit = false;
	/** Entity whose `{ … }` block is open, and the line it opened on. */
	private block: { entity: Entity; line: number } | null = null;
	private accTitle?: string;
	private accDescr?: string;

	constructor(
		private readonly pre: Preprocessed,
		private readonly limits: DiagramLimits,
		private readonly warnings: WarningSink,
	) {
		this.s = new Scanner(pre, pre.headerEnd);
		this.counter = new LimitCounter(limits);
		this.b = new GraphBuilder("er", limits, this.counter);
		this.styles = new StyleCollector(warnings);
	}

	parse(): ErResult {
		const lines = this.pre.lines;
		const headerIdx = this.pre.headerLine - 1;
		const headerRest = lines[headerIdx].slice(this.pre.headerEnd - this.pre.lineStarts[headerIdx]);
		if (headerRest.trim()) {
			const p = this.pre.headerEnd + (headerRest.length - headerRest.trimStart().length);
			throw this.s.error(["end of line"], p);
		}
		for (let i = headerIdx + 1; i < lines.length; i++) {
			const c = new Cursor(this.s, lines[i], this.pre.lineStarts[i], i + 1);
			if (c.eol()) continue;
			i = this.statement(c, i);
		}
		this.finish();
		const out: ErResult = { graph: this.b.build(this.direction, this.directionExplicit) };
		if (this.accTitle !== undefined) out.accTitle = this.accTitle;
		if (this.accDescr !== undefined) out.accDescr = this.accDescr;
		return out;
	}

	private statement(c: Cursor, i: number): number {
		if (this.block) {
			if (c.peek() === "}") {
				c.pos++;
				c.ws();
				if (!c.eol()) throw c.error(["end of line"]);
				this.block = null;
				return i;
			}
			this.parseAttribute(c, this.block.entity, false);
			return i;
		}
		const w = c.word();
		const kw = (k: string) => w === k && c.isWord(k);
		if (kw("direction")) return this.parseDirection(c), i;
		if (kw("classDef")) return this.parseClassDef(c), i;
		if (kw("class")) return this.parseClass(c), i;
		if (kw("style")) return this.parseStyle(c), i;
		if (w === "subgraph" && (c.isWord("subgraph") || c.text.slice(c.pos + 8).startsWith("["))) return this.parseSubgraph(c), i;
		if (w === "end" && c.text.trim() === "end") return this.parseEnd(c), i;
		if (w === "accTitle" && /^accTitle[ \t]*:/.test(c.text.slice(c.pos))) {
			this.accTitle = c.text.slice(c.text.indexOf(":", c.pos) + 1).trim().slice(0, this.limits.MAX_TITLE);
			return i;
		}
		if (w === "accDescr" && /^accDescr[ \t]*[:{]/.test(c.text.slice(c.pos))) return this.parseAccDescr(c, i);
		if (c.peek() === "}") throw c.errorMsg(`Line ${c.no}: '}' without an open attribute block.`);
		this.parseEntityStatement(c);
		return i;
	}

	// -----------------------------------------------------------------------
	// Simple statements
	// -----------------------------------------------------------------------

	private parseDirection(c: Cursor): void {
		c.pos += "direction".length;
		c.ws();
		const w = c.word();
		const d = DIRECTIONS.get(w);
		if (!d) throw c.error(["a direction (TB, TD, BT, LR, RL)"]);
		c.pos += w.length;
		c.ws();
		if (!c.eol()) throw c.error(["end of line"]);
		if (this.groupStack.length) (this.b.getGroup(this.groupStack[this.groupStack.length - 1].id) as DGroup).direction = d;
		else {
			this.direction = d;
			this.directionExplicit = true;
		}
	}

	private parseClassDef(c: Cursor): void {
		c.pos += "classDef".length;
		c.ws();
		const r = readNameList(c.text, c.pos, CLASS_NAME_RE);
		if (!r) throw c.error(["a class name"]);
		c.pos = r.end;
		c.ws();
		this.styles.classDef(r.names, c.rest(), c.no);
	}

	private readNameIdList(c: Cursor): string[] {
		const ids: string[] = [];
		for (;;) {
			const p = c.pos;
			const id = this.readName(c);
			if (!id) throw c.error(["an entity name"], p);
			ids.push(id);
			c.ws();
			if (c.peek() === ",") {
				c.pos++;
				c.ws();
				continue;
			}
			return ids;
		}
	}

	private parseClass(c: Cursor): void {
		c.pos += "class".length;
		c.ws();
		const ids = this.readNameIdList(c);
		const r = readNameList(c.text, c.pos, CLASS_NAME_RE);
		if (!r) throw c.error(["a class name"]);
		c.pos = r.end;
		this.styles.assign(ids, r.names, c.no);
	}

	private parseStyle(c: Cursor): void {
		c.pos += "style".length;
		c.ws();
		const ids = this.readNameIdList(c);
		this.styles.style(ids, c.rest(), c.no);
	}

	private parseAccDescr(c: Cursor, i: number): number {
		c.pos += "accDescr".length;
		c.ws();
		if (c.peek() === ":") {
			c.pos++;
			this.accDescr = c.rest().trim().slice(0, this.limits.MAX_NODE_LABEL);
			return i;
		}
		const lines = this.pre.lines;
		const after = c.text.slice(c.pos + 1);
		const inline = after.indexOf("}");
		if (inline >= 0) {
			this.accDescr = after.slice(0, inline).trim().slice(0, this.limits.MAX_NODE_LABEL);
			return i;
		}
		const body: string[] = after.trim() ? [after.trim()] : [];
		for (let j = i + 1; j < lines.length; j++) {
			const close = lines[j].indexOf("}");
			if (close >= 0) {
				const before = lines[j].slice(0, close).trim();
				if (before) body.push(before);
				this.accDescr = body.join("\n").slice(0, this.limits.MAX_NODE_LABEL);
				return j;
			}
			if (lines[j].trim()) body.push(lines[j].trim());
		}
		throw c.errorMsg(`Line ${c.no}: accDescr { opened here was never closed with '}'.`);
	}

	private parseSubgraph(c: Cursor): void {
		const startPos = c.pos;
		c.pos += "subgraph".length;
		c.ws();
		if (c.eol()) throw c.error(["a subgraph id or title"]);
		let id: string;
		let titleRaw: string;
		if (c.peek() === '"') {
			const close = c.text.indexOf('"', c.pos + 1);
			if (close < 0) throw c.error(["'\"'"], c.text.length);
			titleRaw = c.text.slice(c.pos + 1, close);
			id = titleRaw.trim();
			c.pos = close + 1;
		} else {
			const p = c.pos;
			const word = this.readName(c);
			c.ws();
			if (word && c.peek() === "[") {
				const close = c.text.lastIndexOf("]");
				if (close < c.pos) throw c.error(["']'"], c.text.length);
				id = word;
				titleRaw = unquoteLabel(c.text.slice(c.pos + 1, close)).body;
				c.pos = close + 1;
			} else {
				c.pos = p;
				titleRaw = c.rest().trim();
				id = titleRaw;
			}
		}
		c.ws();
		if (!c.eol()) throw c.error(["end of line"]);
		if (!id) throw c.error(["a subgraph id or title"], startPos);
		if (this.b.hasGroup(id)) throw c.errorMsg(`Line ${c.no}: subgraph '${id}' is already defined on line ${this.groupLines.get(id)}.`, startPos);
		if (this.entities.has(id)) throw c.errorMsg(`Line ${c.no}: '${id}' is an entity, so it can't also be a subgraph id.`, startPos);
		let label = decodeLabel(titleRaw, {
			source: "mermaid",
			maxLength: this.limits.MAX_GROUP_LABEL,
			line: c.no,
			what: "subgraph title",
			example: id,
			warnings: this.warnings,
			limits: this.limits,
		});
		if (!label.text) label = { text: id };
		const group: DGroup = { id, label, style: {}, role: "er-group", line: c.no };
		const parent = this.groupStack.length ? this.groupStack[this.groupStack.length - 1].id : undefined;
		if (parent !== undefined) group.parent = parent;
		this.b.addGroup(group, this.groupStack.length + 1, c.no);
		this.groupLines.set(id, c.no);
		this.groupStack.push({ id, line: c.no });
	}

	private parseEnd(c: Cursor): void {
		if (!this.groupStack.length) throw c.errorMsg(`Line ${c.no}: 'end' without an open subgraph.`);
		this.groupStack.pop();
	}

	// -----------------------------------------------------------------------
	// Entities and relationships
	// -----------------------------------------------------------------------

	/** Entity name: quoted ("Name with spaces") or a bare word (letters, digits, _, -). */
	private readName(c: Cursor): string {
		if (c.peek() === '"') {
			const close = c.text.indexOf('"', c.pos + 1);
			if (close < 0) throw c.error(["'\"'"], c.text.length);
			const name = c.text.slice(c.pos + 1, close).trim();
			if (!name) throw c.error(["an entity name inside the quotes"], c.pos + 1);
			c.pos = close + 1;
			return name;
		}
		const start = c.pos;
		if (!NAME_START.test(c.peek())) return "";
		c.pos++;
		while (!c.eol() && NAME_CHAR.test(c.peek())) {
			// `--` and `..` belong to a relationship token, never to a name.
			if (c.peek() === "-" && (c.peek(1) === "-" || c.peek(1) === ".")) break;
			c.pos++;
		}
		return c.text.slice(start, c.pos);
	}

	/** Name, optional alias (`p[Person]`, `a["Customer Account"]`) and optional `:::class`. */
	private readEntityRef(c: Cursor): string {
		const name = this.readName(c);
		if (!name) return "";
		let alias: RichText | undefined;
		if (c.peek() === "[") {
			const close = c.text.indexOf("]", c.pos + 1);
			if (close < 0) throw c.error(["']'"], c.text.length);
			const u = unquoteLabel(c.text.slice(c.pos + 1, close));
			alias = decodeLabel(u.body, {
				source: "mermaid",
				markdown: u.markdown,
				maxLength: this.limits.MAX_NODE_LABEL,
				line: c.no,
				what: "entity label",
				example: name,
				warnings: this.warnings,
				limits: this.limits,
			});
			c.pos = close + 1;
		}
		const ent = this.ensureEntity(name, c.no);
		if (alias && alias.text) ent.node.label = alias;
		if (c.startsWith(":::")) {
			c.pos += 3;
			const r = readNameList(c.text, c.pos, CLASS_NAME_RE);
			if (!r) throw c.error(["a class name"]);
			c.pos = r.end;
			this.styles.assign([name], r.names, c.no);
		}
		return name;
	}

	private ensureEntity(name: string, line: number): Entity {
		const existing = this.entities.get(name);
		const group = this.groupStack.length ? this.groupStack[this.groupStack.length - 1].id : undefined;
		if (existing) {
			if (group !== undefined) this.updateMembership(existing.node, group, line);
			return existing;
		}
		if (this.b.hasGroup(name)) {
			throw new DiagramError({
				code: "MERMAID_PARSE_ERROR",
				message: `Line ${line}: '${name}' is a subgraph id, so it can't also be an entity.`,
				line,
			});
		}
		this.counter.reserve("entities", 1, line);
		// A standalone entity is still a table: one header row over type and name.
		this.counter.reserve("cells", 2, line);
		const node = this.b.addNode(
			{
				id: name,
				label: { text: name },
				shape: "rect",
				role: "entity",
				style: {},
				classes: [],
				line,
				entity: { attributes: [] },
				...(group !== undefined ? { group } : {}),
			},
			line,
		);
		const ent: Entity = { node, cells: 2 };
		this.entities.set(name, ent);
		return ent;
	}

	private updateMembership(node: DNode, groupId: string, line: number): void {
		if (node.group === groupId) return;
		if (node.group === undefined || this.isInsideGroup(groupId, node.group)) {
			node.group = groupId;
			return;
		}
		if (this.isInsideGroup(node.group, groupId)) return;
		this.warnings.add("NODE_IN_MULTIPLE_GROUPS", { example: `${node.id} (kept in ${node.group})`, line });
	}

	private isInsideGroup(inner: string, outer: string): boolean {
		let g = this.b.getGroup(inner);
		let guard = 0;
		while (g && g.parent !== undefined && guard++ <= this.limits.MAX_GROUP_DEPTH + 1) {
			if (g.parent === outer) return true;
			g = this.b.getGroup(g.parent);
		}
		return false;
	}

	private parseEntityStatement(c: Cursor): void {
		const p = c.pos;
		const a = this.readEntityRef(c);
		if (!a) throw c.error(["an entity name", "a statement"], p);
		c.ws();
		if (c.eol()) return;
		if (c.peek() === "{") {
			c.pos++;
			c.ws();
			const ent = this.entities.get(a) as Entity;
			if (c.eol()) {
				this.block = { entity: ent, line: c.no };
				return;
			}
			// Same-line content: `ENTITY { }` or `ENTITY { string name }`.
			const close = c.text.lastIndexOf("}");
			const inner = close >= c.pos ? c.text.slice(c.pos, close) : c.text.slice(c.pos);
			if (inner.trim()) {
				const sub = new Cursor(this.s, c.text.slice(0, c.pos + inner.length), c.start, c.no);
				sub.pos = c.pos;
				sub.ws();
				this.parseAttribute(sub, ent, true);
			}
			if (close < c.pos) this.block = { entity: ent, line: c.no };
			return;
		}
		const rel = this.readCardinality(c);
		c.ws();
		const pb = c.pos;
		const b = this.readEntityRef(c);
		if (!b) throw c.error(["an entity name"], pb);
		c.ws();
		if (c.peek() !== ":") {
			throw c.error([`': label' (relationships need one, e.g. ${RELATIONSHIP_FORM})`], c.pos);
		}
		c.pos++;
		c.ws();
		const raw = c.rest().trim();
		const label = this.decodeRelLabel(raw, c.no, `${a} → ${b}`);
		this.counter.reserve("relationships", 1, c.no);
		const edge: Omit<DEdge, "key"> = {
			from: a,
			to: b,
			line: rel.line,
			startCap: rel.start,
			endCap: rel.end,
			minLength: 1,
			style: {},
			sourceLine: c.no,
		};
		if (label.text) edge.label = label;
		this.b.addEdge(edge, c.no);
	}

	private decodeRelLabel(raw: string, line: number, example: string): RichText {
		let body = raw;
		if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) body = raw.slice(1, -1);
		return decodeLabel(body, {
			source: "mermaid",
			maxLength: this.limits.MAX_EDGE_LABEL,
			line,
			what: "relationship label",
			example,
			warnings: this.warnings,
			limits: this.limits,
		});
	}

	private readCardinality(c: Cursor): { start: Cap; end: Cap; line: "solid" | "dotted" } {
		const p = c.pos;
		const ch = c.peek();
		if (ch === "|" || ch === "}") {
			const tok = c.text.slice(c.pos, c.pos + 6);
			const left = ER_LEFT_MARKERS.get(tok.slice(0, 2));
			const mid = tok.slice(2, 4);
			const right = ER_RIGHT_MARKERS.get(tok.slice(4, 6));
			if (!left || (mid !== "--" && mid !== "..") || !right) {
				const found = tok.split(/[ \t]/)[0] || tok;
				throw c.error(
					[],
					p,
					`Mermaid parse error on line ${c.no}, column ${p + 1}: '${found}' isn't a relationship. Use a left marker (${[...ER_LEFT_MARKERS.keys()].join(" ")}), '--' (identifying) or '..' (non-identifying), then a right marker (${[...ER_RIGHT_MARKERS.keys()].join(" ")}), e.g. ||--o{.`,
				);
			}
			c.pos += 6;
			return { start: left, end: right, line: mid === "--" ? "solid" : "dotted" };
		}
		const startCap = this.readWords(c);
		if (!startCap) {
			throw c.error(
				[],
				p,
				`Mermaid parse error on line ${c.no}, column ${p + 1}: expected a relationship (${RELATIONSHIP_FORM}) but found ${this.s.found(c.start + p)}. Symbolic markers: ${[...ER_LEFT_MARKERS.keys()].join(" ")} / ${[...ER_RIGHT_MARKERS.keys()].join(" ")}; words: ${ER_WORDS.map((w) => w[0]).join(", ")}.`,
			);
		}
		c.ws();
		let line: "solid" | "dotted";
		if (c.isWord("to")) {
			c.pos += 2;
			line = "solid";
		} else if (/^optionally[ \t]+to(?=[ \t]|$)/.test(c.text.slice(c.pos))) {
			c.pos += c.text.slice(c.pos).match(/^optionally[ \t]+to/)?.[0].length ?? 0;
			line = "dotted";
		} else {
			throw c.error(["'to'", "'optionally to'"]);
		}
		c.ws();
		const endCap = this.readWords(c);
		if (!endCap) throw c.error(ER_WORDS.map((w) => `'${w[0]}'`).slice(0, 6).concat(["…"]));
		return { start: startCap, end: endCap, line };
	}

	/** A word-form cardinality at pos, followed by whitespace. */
	private readWords(c: Cursor): Cap | null {
		const rest = c.text.slice(c.pos);
		for (const [re, cap] of WORD_RES) {
			const m = rest.match(re);
			if (m) {
				c.pos += m[0].length;
				return cap;
			}
		}
		return null;
	}

	/** `type name [PK|FK|UK[, …]] ["comment"]`; never parsed for emphasis. */
	private parseAttribute(c: Cursor, ent: Entity, inline: boolean): void {
		const typeStart = c.pos;
		if (!/[A-Za-z]/.test(c.peek())) throw c.error(["an attribute type (a word starting with a letter)", ...(inline ? [] : ["'}'"])]);
		c.pos++;
		while (!c.eol()) {
			const ch = c.peek();
			if (/[A-Za-z0-9_-]/.test(ch)) {
				c.pos++;
				continue;
			}
			if (ch === "(" || ch === "[") {
				const closer = ch === "(" ? ")" : "]";
				const close = c.text.indexOf(closer, c.pos + 1);
				if (close < 0 || !/^[A-Za-z0-9_, -]*$/.test(c.text.slice(c.pos + 1, close))) throw c.error([`'${closer}'`], c.pos);
				c.pos = close + 1;
				continue;
			}
			break;
		}
		const type = c.text.slice(typeStart, c.pos);
		let nullable = false;
		if (c.peek() === "?") {
			nullable = true;
			c.pos++;
		}
		if (c.peek() !== " " && c.peek() !== "\t") throw c.error(["a space and an attribute name"]);
		c.ws();
		let pk = false;
		if (c.peek() === "*") {
			pk = true;
			c.pos++;
		}
		const nameStart = c.pos;
		if (!ATTR_NAME_START.test(c.peek())) throw c.error(["an attribute name"]);
		while (!c.eol() && ATTR_NAME_CHAR.test(c.peek())) c.pos++;
		const name = c.text.slice(nameStart, c.pos);
		c.ws();
		const keys: Array<"PK" | "FK" | "UK"> = pk ? ["PK"] : [];
		while (/^(PK|FK|UK)(?![A-Za-z0-9_])/.test(c.text.slice(c.pos))) {
			const k = c.text.slice(c.pos, c.pos + 2) as "PK" | "FK" | "UK";
			if (!keys.includes(k)) keys.push(k);
			c.pos += 2;
			c.ws();
			if (c.peek() === ",") {
				c.pos++;
				c.ws();
				if (!/^(PK|FK|UK)/.test(c.text.slice(c.pos))) throw c.error(["PK", "FK", "UK"]);
			}
		}
		let comment: string | undefined;
		if (c.peek() === '"') {
			const close = c.text.indexOf('"', c.pos + 1);
			if (close < 0) throw c.error(["'\"' to close the comment"], c.text.length);
			comment = c.text.slice(c.pos + 1, close);
			c.pos = close + 1;
			c.ws();
		}
		if (!c.eol()) throw c.error(["PK", "FK", "UK", "a \"comment\"", "end of line"]);
		const attrs = ent.node.entity?.attributes as ErAttribute[];
		if (attrs.length + 1 > this.limits.MAX_ATTRIBUTES) {
			throw limitError(
				this.limits,
				"attributes",
				attrs.length + 1,
				this.limits.MAX_ATTRIBUTES,
				`Line ${c.no}: entity '${ent.node.id}' has more than ${formatCount(this.limits.MAX_ATTRIBUTES)} attributes; the limit is ${formatCount(this.limits.MAX_ATTRIBUTES)} per entity.`,
				c.no,
			);
		}
		const attr: ErAttribute = { type, name, keys };
		if (comment !== undefined) attr.comment = comment;
		if (nullable) attr.nullable = true;
		const next = [...attrs, attr];
		// Cells as drawn: (attributes + header) × columns; a new key or comment column widens every row.
		const cells = (next.length + 1) * erColumns(next).length;
		this.counter.reserve("cells", cells - ent.cells, c.no, `entity '${ent.node.id}'`);
		ent.cells = cells;
		attrs.push(attr);
	}

	// -----------------------------------------------------------------------
	// Finish
	// -----------------------------------------------------------------------

	private finish(): void {
		if (this.block) {
			const lastLine = this.pre.lines.length;
			throw new DiagramError({
				code: "MERMAID_PARSE_ERROR",
				message: `Line ${lastLine} (end of input): the attribute block of '${this.block.entity.node.id}' opened on line ${this.block.line} was never closed with '}'.`,
				line: this.block.line,
				column: 1,
				expected: ["'}'"],
				found: "end of input",
				snippet: `${this.s.sourceLine(this.block.line)}\n^`,
			});
		}
		if (this.groupStack.length) {
			const open = this.groupStack[this.groupStack.length - 1];
			throw new DiagramError({
				code: "MERMAID_PARSE_ERROR",
				message: `Line ${this.pre.lines.length} (end of input): subgraph '${open.id}' opened on line ${open.line} was never closed with 'end'.`,
				line: open.line,
				column: 1,
				expected: ["'end'"],
				found: "end of input",
				snippet: `${this.s.sourceLine(open.line)}\n^`,
			});
		}
		this.styles.apply(this.b);
		if (this.b.nodeCount === 0) throw new DiagramError({ code: "EMPTY_DIAGRAM", message: "The ER diagram has no entities." });
	}
}

export function parseEr(pre: Preprocessed, limits: DiagramLimits, warnings: WarningSink): ErResult {
	return new ErParser(pre, limits, warnings).parse();
}
