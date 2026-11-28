/**
 * Mermaid stateDiagram / stateDiagram-v2 parser → GraphModel (spec §9.5).
 *
 * Line-based with `{`/`}` composite blocks. Each scope (top level, every
 * composite, every concurrent region) has at most one start and one end
 * pseudo-state. Pseudo-state and note ids are internal and chosen so they can
 * never collide with an id written anywhere in the source. Nodes, edges and
 * groups go through GraphBuilder, so caps hold while parsing.
 */

import { DiagramError, type WarningSink } from "../errors.js";
import { checkLabelLength, limitError, type DiagramLimits } from "../limits.js";
import type { DEdge, DGroup, DNode, Direction, GraphModel, RichText, TextRun } from "../model.js";
import { decodeLabel, shiftRuns, unquoteLabel } from "../rich-text.js";
import { GraphBuilder } from "./graph-builder.js";
import type { Preprocessed } from "./preprocess.js";
import { Scanner } from "./scanner.js";
import { CLASS_NAME_RE, readNameList, StyleCollector } from "./styling.js";

export interface StateResult {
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

const ID_START = /[A-Za-z0-9_À-￿]/;
const ID_CHAR = /[A-Za-z0-9_.À-￿-]/;
const PSEUDO_KINDS: ReadonlyMap<string, "choice" | "fork" | "join"> = new Map([
	["choice", "choice"],
	["fork", "fork"],
	["join", "join"],
]);

interface Frame {
	/** Composite group id (null for the top level). */
	composite: string | null;
	/** Container new states go into: the composite, or its current region. */
	container: string | null;
	/** Scope key for pseudo-state ids: "root", the composite id, or the region id. */
	scope: string;
	line: number;
	regions: string[];
}

/** A cursor over one cleaned line, with errors positioned in the whole document. */
class Line {
	pos: number;
	constructor(
		readonly s: Scanner,
		readonly text: string,
		readonly start: number,
		readonly no: number,
	) {
		this.pos = 0;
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
	/** True when `w` is at pos as a whole word. */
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
	abs(p = this.pos): number {
		return this.start + p;
	}
	error(expected: string[], p = this.pos): DiagramError {
		return this.s.error(expected, this.abs(p));
	}
	errorMsg(message: string, p = this.pos): DiagramError {
		return this.s.errorMsg(message, this.abs(p));
	}
}

export class StateParser {
	private readonly s: Scanner;
	private readonly b: GraphBuilder;
	private readonly styles: StyleCollector;
	private readonly stack: Frame[] = [];
	private direction: Direction = "TB";
	private directionExplicit = false;
	private readonly displayNames = new Map<string, RichText>();
	private readonly descriptions = new Map<string, RichText[]>();
	private readonly pseudo = new Map<string, string>();
	private readonly groupLines = new Map<string, number>();
	private readonly reserved: Set<string>;
	private noteCount = 0;
	private regionCount = 0;
	private accTitle?: string;
	private accDescr?: string;

	constructor(
		private readonly pre: Preprocessed,
		private readonly limits: DiagramLimits,
		private readonly warnings: WarningSink,
	) {
		this.s = new Scanner(pre, pre.headerEnd);
		this.b = new GraphBuilder("state", limits);
		this.styles = new StyleCollector(warnings);
		this.stack.push({ composite: null, container: null, scope: "root", line: pre.headerLine, regions: [] });
		// Every identifier-like token in the source, so internal ids never collide with one.
		this.reserved = new Set(pre.text.match(/__[A-Za-z0-9_.À-￿-]+/g) ?? []);
	}

	private get top(): Frame {
		return this.stack[this.stack.length - 1];
	}

	private internalId(base: string): string {
		let id = base;
		let n = 2;
		while (this.reserved.has(id) || this.b.hasNode(id) || this.b.hasGroup(id)) id = `${base}_${n++}`;
		this.reserved.add(id);
		return id;
	}

	parse(): StateResult {
		const lines = this.pre.lines;
		const headerIdx = this.pre.headerLine - 1;
		const headerRest = lines[headerIdx].slice(this.pre.headerEnd - this.pre.lineStarts[headerIdx]);
		if (headerRest.trim()) {
			const p = this.pre.headerEnd + (headerRest.length - headerRest.trimStart().length);
			throw this.s.error(["end of line"], p);
		}
		for (let i = headerIdx + 1; i < lines.length; i++) {
			const ln = new Line(this.s, lines[i], this.pre.lineStarts[i], i + 1);
			if (ln.eol()) continue;
			i = this.statement(ln, i);
		}
		this.finish();
		const graph = this.b.build(this.direction, this.directionExplicit);
		const out: StateResult = { graph };
		if (this.accTitle !== undefined) out.accTitle = this.accTitle;
		if (this.accDescr !== undefined) out.accDescr = this.accDescr;
		return out;
	}

	/** Parses one statement starting on line index `i`; returns the last line index consumed. */
	private statement(ln: Line, i: number): number {
		if (ln.peek() === "}") {
			ln.pos++;
			ln.ws();
			if (!ln.eol()) throw ln.error(["end of line"]);
			if (this.stack.length === 1) throw ln.errorMsg(`Line ${ln.no}: '}' without an open composite state.`, ln.pos - 1);
			this.stack.pop();
			return i;
		}
		if (ln.text.trim() === "--") {
			this.splitRegion(ln);
			return i;
		}
		const w = ln.word();
		const isKw = (kw: string) => w === kw && ln.isWord(kw) && !this.looksLikeTransition(ln, kw.length);
		if (isKw("direction")) return this.parseDirection(ln), i;
		if (isKw("classDef")) return this.parseClassDef(ln), i;
		if (isKw("class")) return this.parseClass(ln), i;
		if (isKw("style")) return this.parseStyle(ln), i;
		if (isKw("state")) return this.parseState(ln), i;
		if (isKw("hide") || isKw("scale")) {
			this.warnings.add("UNSUPPORTED_STATEMENT", { example: ln.text.trim().slice(0, 60), line: ln.no });
			return i;
		}
		if (w === "end" && /^end[ \t]+note\b/.test(ln.text.slice(ln.pos))) {
			throw ln.errorMsg(`Line ${ln.no}: 'end note' without an open note.`);
		}
		if (w === "note" && ln.isWord("note") && this.isNoteStatement(ln)) return this.parseNote(ln, i);
		if (w === "accTitle" && /^accTitle[ \t]*:/.test(ln.text.slice(ln.pos))) {
			this.accTitle = ln.text.slice(ln.text.indexOf(":", ln.pos) + 1).trim().slice(0, this.limits.MAX_TITLE);
			return i;
		}
		if (w === "accDescr" && /^accDescr[ \t]*[:{]/.test(ln.text.slice(ln.pos))) return this.parseAccDescr(ln, i);
		this.parseTransitionOrState(ln);
		return i;
	}

	/** `state --> x` uses a keyword as a state id; so does `class : desc`. */
	private looksLikeTransition(ln: Line, kwLen: number): boolean {
		const after = ln.text.slice(ln.pos + kwLen).trimStart();
		return after.startsWith("-->") || after.startsWith(":") || after === "";
	}

	private isNoteStatement(ln: Line): boolean {
		const after = ln.text.slice(ln.pos + 4).trimStart();
		return /^(left|right)[ \t]+of\b/.test(after) || after.startsWith('"') || /^(left|right|over)\b/.test(after);
	}

	// -----------------------------------------------------------------------
	// Ids and endpoints
	// -----------------------------------------------------------------------

	private readId(ln: Line): string {
		const start = ln.pos;
		if (!ID_START.test(ln.peek())) return "";
		ln.pos++;
		while (!ln.eol()) {
			const c = ln.peek();
			if (c === "-" && ln.peek(1) === "-") break;
			if (!ID_CHAR.test(c)) break;
			ln.pos++;
		}
		return ln.text.slice(start, ln.pos);
	}

	private readClassSuffix(ln: Line, id: string): void {
		if (!ln.startsWith(":::")) return;
		ln.pos += 3;
		const r = readNameList(ln.text, ln.pos, CLASS_NAME_RE);
		if (!r) throw ln.error(["a class name"]);
		ln.pos = r.end;
		this.styles.assign([id], r.names, ln.no);
	}

	private pseudoId(kind: "start" | "end", line: number): string {
		const key = `${kind}\u0000${this.top.scope}`;
		const existing = this.pseudo.get(key);
		if (existing) return existing;
		const id = this.internalId(`__${kind}_${this.top.scope}`);
		this.pseudo.set(key, id);
		const node: DNode = {
			id,
			label: { text: "" },
			shape: kind === "start" ? "sm-circ" : "fr-circ",
			role: kind,
			style: {},
			classes: [],
			line,
		};
		if (this.top.container !== null) node.group = this.top.container;
		this.b.addNode(node, line);
		return id;
	}

	/** A state by id: a composite's group, or a node created on first mention in the current scope. */
	private mention(id: string, line: number): string {
		if (this.b.hasGroup(id)) return id;
		const { node, created } = this.b.ensureNode(id, line, () => {
			const n: DNode = { id, label: { text: id }, shape: "rounded", role: "node", style: {}, classes: [], line };
			if (this.top.container !== null) n.group = this.top.container;
			return n;
		});
		if (!created && this.top.container !== null) this.updateMembership(node, this.top.container, line);
		return id;
	}

	private updateMembership(node: DNode, groupId: string, line: number): void {
		if (node.role !== "node" || node.group === groupId) return;
		if (node.group === undefined || this.isInsideGroup(groupId, node.group)) {
			node.group = groupId;
			return;
		}
		if (this.isInsideGroup(node.group, groupId)) return;
		this.warnings.add("NODE_IN_MULTIPLE_GROUPS", { example: `${node.id} (kept in ${node.group})`, line });
	}

	/** True when group `inner` is nested at any depth inside `outer`. */
	private isInsideGroup(inner: string, outer: string): boolean {
		let g = this.b.getGroup(inner);
		let guard = 0;
		while (g && g.parent !== undefined && guard++ <= this.limits.MAX_GROUP_DEPTH + 2) {
			if (g.parent === outer) return true;
			g = this.b.getGroup(g.parent);
		}
		return false;
	}

	// -----------------------------------------------------------------------
	// Statements
	// -----------------------------------------------------------------------

	private parseDirection(ln: Line): void {
		ln.pos += "direction".length;
		ln.ws();
		const w = ln.word();
		const d = DIRECTIONS.get(w);
		if (!d) throw ln.error(["a direction (TB, TD, BT, LR, RL)"]);
		ln.pos += w.length;
		ln.ws();
		if (!ln.eol()) throw ln.error(["end of line"]);
		const comp = this.top.composite;
		if (comp !== null) (this.b.getGroup(comp) as DGroup).direction = d;
		else {
			this.direction = d;
			this.directionExplicit = true;
		}
	}

	private parseClassDef(ln: Line): void {
		ln.pos += "classDef".length;
		ln.ws();
		const r = readNameList(ln.text, ln.pos, CLASS_NAME_RE);
		if (!r) throw ln.error(["a class name"]);
		ln.pos = r.end;
		ln.ws();
		this.styles.classDef(r.names, ln.rest(), ln.no);
	}

	private readIdList(ln: Line): string[] {
		const ids: string[] = [];
		for (;;) {
			const p = ln.pos;
			const id = this.readId(ln);
			if (!id) throw ln.error(["a state id"], p);
			ids.push(id);
			ln.ws();
			if (ln.peek() === ",") {
				ln.pos++;
				ln.ws();
				continue;
			}
			return ids;
		}
	}

	private parseClass(ln: Line): void {
		ln.pos += "class".length;
		ln.ws();
		const ids = this.readIdList(ln);
		const r = readNameList(ln.text, ln.pos, CLASS_NAME_RE);
		if (!r) throw ln.error(["a class name"]);
		ln.pos = r.end;
		ln.ws();
		if (!ln.eol()) throw ln.error(["',' or end of line"]);
		this.styles.assign(ids, r.names, ln.no);
	}

	private parseStyle(ln: Line): void {
		ln.pos += "style".length;
		ln.ws();
		const ids = this.readIdList(ln);
		this.styles.style(ids, ln.rest(), ln.no);
	}

	private decode(raw: string, line: number, what: string, max: number, example?: string): RichText {
		const u = unquoteLabel(raw);
		return decodeLabel(u.body, {
			source: "mermaid",
			markdown: u.markdown,
			maxLength: max,
			line,
			what,
			example,
			warnings: this.warnings,
			limits: this.limits,
		});
	}

	private parseState(ln: Line): void {
		const kwPos = ln.pos;
		ln.pos += "state".length;
		ln.ws();
		let id: string;
		let display: RichText | undefined;
		if (ln.peek() === '"') {
			const close = ln.text.indexOf('"', ln.pos + 1);
			if (close < 0) throw ln.error(["'\"'"], ln.text.length);
			const raw = ln.text.slice(ln.pos + 1, close);
			ln.pos = close + 1;
			ln.ws();
			if (!ln.isWord("as")) throw ln.error(["'as' and a state id"]);
			ln.pos += 2;
			ln.ws();
			const p = ln.pos;
			id = this.readId(ln);
			if (!id) throw ln.error(["a state id"], p);
			display = this.decode(raw, ln.no, "state name", this.limits.MAX_NODE_LABEL, id);
		} else {
			const p = ln.pos;
			id = this.readId(ln);
			if (!id) throw ln.error(["a state id or a quoted name"], p);
		}
		this.readClassSuffix(ln, id);
		ln.ws();
		if (ln.peek() === "{") {
			ln.pos++;
			ln.ws();
			if (!ln.eol()) throw ln.error(["end of line (put the composite's states on the following lines)"]);
			this.openComposite(id, display, ln, kwPos);
			return;
		}
		if (display) this.displayNames.set(id, display);
		if (ln.startsWith("<<")) {
			const close = ln.text.indexOf(">>", ln.pos + 2);
			const kindRaw = close < 0 ? "" : ln.text.slice(ln.pos + 2, close).trim();
			const kind = PSEUDO_KINDS.get(kindRaw);
			if (!kind) throw ln.error(["<<choice>>", "<<fork>>", "<<join>>"]);
			ln.pos = close + 2;
			ln.ws();
			if (!ln.eol()) throw ln.error(["end of line"]);
			if (this.b.hasGroup(id)) throw ln.errorMsg(`Line ${ln.no}: '${id}' is a composite state, so it can't be a <<${kind}>>.`, kwPos);
			this.mention(id, ln.no);
			const n = this.b.getNode(id) as DNode;
			n.role = kind;
			n.shape = kind === "choice" ? "diam" : "fork";
			// Pseudo-states draw no text (§9.5); the id stays the key.
			n.label = { text: "" };
			return;
		}
		if (ln.peek() === ":") {
			ln.pos++;
			this.addDescription(id, ln.rest(), ln.no);
			return;
		}
		if (!ln.eol()) throw ln.error(["'{'", "'<<choice>>'", "':'", "end of line"]);
		this.mention(id, ln.no);
	}

	private openComposite(id: string, display: RichText | undefined, ln: Line, kwPos: number): void {
		if (this.b.hasGroup(id)) {
			throw ln.errorMsg(`Line ${ln.no}: composite state '${id}' is already defined on line ${this.groupLines.get(id)}.`, kwPos);
		}
		// A state mentioned before its block (`A --> X` then `state X { … }`) becomes the composite.
		const existing = this.b.getNode(id);
		if (existing) {
			if (existing.role !== "node") throw ln.errorMsg(`Line ${ln.no}: '${id}' is a pseudo-state, so it can't be a composite.`, kwPos);
			this.b.removeNode(id);
		}
		const label = display ?? this.displayNames.get(id) ?? { text: id };
		checkLabelLength(this.limits, label.text, this.limits.MAX_GROUP_LABEL, "composite state name", ln.no);
		const parent = this.top.container;
		const group: DGroup = { id, label, style: {}, role: "composite", line: ln.no };
		if (parent !== null) group.parent = parent;
		this.b.addGroup(group, this.depthOf(parent) + 1, ln.no);
		this.groupLines.set(id, ln.no);
		this.stack.push({ composite: id, container: id, scope: id, line: ln.no, regions: [] });
	}

	private depthOf(groupId: string | null): number {
		let depth = 0;
		let g = groupId !== null ? this.b.getGroup(groupId) : undefined;
		while (g && depth <= this.limits.MAX_GROUP_DEPTH + 2) {
			depth++;
			g = g.parent !== undefined ? this.b.getGroup(g.parent) : undefined;
		}
		return depth;
	}

	private makeRegion(composite: DGroup, n: number, line: number): string {
		const id = this.internalId(`${composite.id}__region${n}`);
		const group: DGroup = {
			id,
			label: { text: `${composite.label.text} · region ${n}` },
			parent: composite.id,
			style: {},
			role: "region",
			line,
		};
		this.b.addGroup(group, this.depthOf(composite.id) + 1, line);
		return id;
	}

	/**
	 * `--` starts a new concurrent region. On the first one, everything the
	 * composite holds so far moves into region 1 (its pseudo-states keep their
	 * ids; region 1 is closed from here on).
	 */
	private splitRegion(ln: Line): void {
		const f = this.top;
		if (f.composite === null) throw ln.errorMsg(`Line ${ln.no}: '--' only works inside a composite state (it starts a concurrent region).`);
		const comp = this.b.getGroup(f.composite) as DGroup;
		if (f.regions.length === 0) {
			const r1 = this.makeRegion(comp, 1, ln.no);
			f.regions.push(r1);
			for (const n of this.b.nodes()) if (n.group === comp.id) n.group = r1;
			for (const g of this.b.groups()) {
				if (g.parent === comp.id && g.id !== r1) {
					g.parent = r1;
					this.checkSubtreeDepth(g, ln.no);
				}
			}
		}
		const next = this.makeRegion(comp, f.regions.length + 1, ln.no);
		f.regions.push(next);
		f.container = next;
		f.scope = next;
		this.regionCount++;
	}

	private checkSubtreeDepth(g: DGroup, line: number): void {
		const depth = this.depthOf(g.id);
		if (depth > this.limits.MAX_GROUP_DEPTH) {
			throw limitError(this.limits, "groupDepth", depth, this.limits.MAX_GROUP_DEPTH, `Line ${line}: states are nested ${depth} deep; the limit is ${this.limits.MAX_GROUP_DEPTH}.`, line);
		}
		for (const c of this.b.groups()) if (c.parent === g.id) this.checkSubtreeDepth(c, line);
	}

	private addDescription(id: string, raw: string, line: number): void {
		if (this.b.hasGroup(id)) {
			this.warnings.add("UNSUPPORTED_STATEMENT", { example: `description on composite '${id}'`, line });
			return;
		}
		this.mention(id, line);
		const d = this.decode(raw.trim(), line, "state description", this.limits.MAX_NODE_LABEL, id);
		if (!d.text) return;
		const list = this.descriptions.get(id) ?? [];
		list.push(d);
		this.descriptions.set(id, list);
	}

	private parseNote(ln: Line, i: number): number {
		const notePos = ln.pos;
		ln.pos += 4;
		ln.ws();
		if (ln.peek() === '"') {
			this.warnings.add("UNSUPPORTED_STATEMENT", { example: "floating note", line: ln.no });
			return i;
		}
		const side = ln.word();
		if (side !== "left" && side !== "right") throw ln.error(["'left of'", "'right of'"]);
		ln.pos += side.length;
		ln.ws();
		if (!ln.isWord("of")) throw ln.error(["'of'"]);
		ln.pos += 2;
		ln.ws();
		const p = ln.pos;
		const target = this.readId(ln);
		if (!target) throw ln.error(["the id of the state the note belongs to"], p);
		ln.ws();
		let raw: string;
		let last = i;
		if (ln.peek() === ":") {
			ln.pos++;
			raw = ln.rest().trim();
		} else if (ln.eol()) {
			const body: string[] = [];
			const lines = this.pre.lines;
			let j = i + 1;
			for (; j < lines.length; j++) {
				if (/^[ \t]*end[ \t]+note[ \t]*$/.test(lines[j])) break;
				body.push(lines[j]);
			}
			if (j >= lines.length) {
				throw new DiagramError({
					code: "MERMAID_PARSE_ERROR",
					message: `Line ${lines.length} (end of input): note opened on line ${ln.no} was never closed with 'end note'.`,
					line: ln.no,
					column: notePos + 1,
					expected: ["'end note'"],
					found: "end of input",
					snippet: `${this.s.sourceLine(ln.no)}\n${" ".repeat(notePos)}^`,
				});
			}
			raw = body.join("\n");
			last = j;
		} else {
			throw ln.error(["':'", "end of line"]);
		}
		const targetId = this.mention(target, ln.no);
		const label = decodeLabel(raw, {
			source: "mermaid",
			maxLength: this.limits.MAX_NODE_LABEL,
			line: ln.no,
			what: "note",
			example: `note on ${target}`,
			warnings: this.warnings,
			limits: this.limits,
		});
		const id = this.internalId(`__note_${++this.noteCount}`);
		const node: DNode = {
			id,
			label,
			shape: "rect",
			role: "note",
			style: {},
			classes: [],
			line: ln.no,
			noteFor: { target: targetId, side },
		};
		this.b.addNode(node, ln.no);
		this.b.addEdge({
			from: id,
			to: targetId,
			line: "dotted",
			startCap: "NONE",
			endCap: "NONE",
			minLength: 1,
			style: {},
			isNoteLink: true,
			sourceLine: ln.no,
		});
		return last;
	}

	private parseAccDescr(ln: Line, i: number): number {
		ln.pos += "accDescr".length;
		ln.ws();
		if (ln.peek() === ":") {
			ln.pos++;
			this.accDescr = ln.rest().trim().slice(0, this.limits.MAX_NODE_LABEL);
			return i;
		}
		const lines = this.pre.lines;
		const after = ln.text.slice(ln.pos + 1);
		const body: string[] = [];
		const inlineClose = after.indexOf("}");
		if (inlineClose >= 0) {
			this.accDescr = after.slice(0, inlineClose).trim().slice(0, this.limits.MAX_NODE_LABEL);
			return i;
		}
		if (after.trim()) body.push(after.trim());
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
		throw ln.errorMsg(`Line ${ln.no}: accDescr { opened here was never closed with '}'.`);
	}

	/** `A --> B [: label]`, `X : description`, or a bare `X` declaration. */
	private parseTransitionOrState(ln: Line): void {
		const start = ln.pos;
		const left = this.readEndpoint(ln, "left");
		ln.ws();
		if (ln.startsWith("-->")) {
			ln.pos += 3;
			ln.ws();
			const right = this.readEndpoint(ln, "right");
			ln.ws();
			let label: RichText | undefined;
			if (ln.peek() === ":") {
				ln.pos++;
				const raw = ln.rest().trim();
				if (raw) label = this.decode(raw, ln.no, "transition label", this.limits.MAX_EDGE_LABEL, `${left.id} → ${right.id}`);
			} else if (!ln.eol()) {
				throw ln.error(["':'", "end of line"]);
			}
			const edge: Omit<DEdge, "key"> = {
				from: left.id,
				to: right.id,
				line: "solid",
				startCap: "NONE",
				endCap: "ARROW_LINES",
				minLength: 1,
				style: {},
				sourceLine: ln.no,
			};
			if (label && label.text) edge.label = label;
			this.b.addEdge(edge, ln.no);
			return;
		}
		if (left.pseudo) throw ln.error(["'-->'"]);
		if (ln.peek() === ":") {
			ln.pos++;
			this.addDescription(left.id, ln.rest(), ln.no);
			return;
		}
		if (!ln.eol()) {
			if (ln.pos === start) throw ln.error(["a state id", "'[*]'", "a statement"]);
			throw ln.error(["'-->'", "':'", "end of line"]);
		}
	}

	private readEndpoint(ln: Line, side: "left" | "right"): { id: string; pseudo: boolean } {
		if (ln.startsWith("[*]")) {
			ln.pos += 3;
			const id = this.pseudoId(side === "left" ? "start" : "end", ln.no);
			return { id, pseudo: true };
		}
		const p = ln.pos;
		const raw = this.readId(ln);
		if (!raw) throw ln.error(side === "left" ? ["a state id", "'[*]'", "a statement"] : ["a state id", "'[*]'"], p);
		if (raw === "end" && side === "left" && /^end[ \t]+note/.test(ln.text.slice(p))) {
			throw ln.errorMsg(`Line ${ln.no}: 'end note' without an open note.`, p);
		}
		const id = this.mention(raw, ln.no);
		this.readClassSuffix(ln, id);
		return { id, pseudo: false };
	}

	// -----------------------------------------------------------------------
	// Finish
	// -----------------------------------------------------------------------

	private finish(): void {
		if (this.stack.length > 1) {
			const open = this.top;
			const lastLine = this.pre.lines.length;
			throw new DiagramError({
				code: "MERMAID_PARSE_ERROR",
				message: `Line ${lastLine} (end of input): composite state '${open.composite}' opened on line ${open.line} was never closed with '}'.`,
				line: open.line,
				column: 1,
				expected: ["'}'"],
				found: "end of input",
				snippet: `${this.s.sourceLine(open.line)}\n^`,
			});
		}

		// Labels: the name (bold when there are description lines), then the descriptions.
		for (const n of this.b.nodes()) {
			if (n.role !== "node") continue;
			const name = this.displayNames.get(n.id) ?? { text: n.id };
			const nameText = name.text || n.id;
			const descs = this.descriptions.get(n.id);
			if (!descs || !descs.length) {
				n.label = name.text ? name : { text: n.id };
				continue;
			}
			const runs: TextRun[] = [{ start: 0, end: nameText.length, bold: true }];
			let text = nameText;
			for (const d of descs) {
				const offset = text.length + 1;
				text += `\n${d.text}`;
				const shifted = shiftRuns(d.runs, offset);
				if (shifted) runs.push(...shifted);
			}
			checkLabelLength(this.limits, text, this.limits.MAX_NODE_LABEL, "state label", n.line);
			n.label = { text, runs };
			if (name.link) n.label.link = name.link;
		}

		// Notes sit in their target's container so they are laid out beside it.
		for (const n of this.b.nodes()) {
			if (!n.noteFor) continue;
			const t = n.noteFor.target;
			const container = this.b.hasGroup(t) ? this.b.getGroup(t)?.parent : this.b.getNode(t)?.group;
			if (container !== undefined) n.group = container;
			else delete n.group;
		}

		// Mermaid forbids transitions between internal states of different composites.
		for (const e of this.b.edges()) {
			if (e.isNoteLink) continue;
			const ga = this.containerOf(e.from);
			const gb = this.containerOf(e.to);
			if (ga === gb || ga === undefined || gb === undefined) continue;
			if (this.isInsideGroup(ga, gb) || this.isInsideGroup(gb, ga)) continue;
			throw new DiagramError({
				code: "MERMAID_PARSE_ERROR",
				message: `Line ${e.sourceLine}: '${e.from}' is inside '${this.compositeName(ga)}' and '${e.to}' is inside '${this.compositeName(gb)}'. Mermaid doesn't allow transitions between internal states of different composite states (or concurrent regions); connect the composites themselves instead.`,
				line: e.sourceLine,
				snippet: `${this.s.sourceLine(e.sourceLine)}\n^`,
			});
		}

		this.styles.apply(this.b, (id) => this.b.getNode(id)?.role !== "node");

		if (this.b.nodeCount === 0 && this.b.groupCount === 0) {
			throw new DiagramError({ code: "EMPTY_DIAGRAM", message: "The state diagram has no states." });
		}
	}

	private containerOf(id: string): string | undefined {
		if (this.b.hasGroup(id)) return this.b.getGroup(id)?.parent;
		return this.b.getNode(id)?.group;
	}

	private compositeName(groupId: string): string {
		const g = this.b.getGroup(groupId);
		if (g && g.role === "region" && g.parent !== undefined) return `${g.parent} (${g.label.text.split(" · ").pop()})`;
		return groupId;
	}
}

export function parseState(pre: Preprocessed, limits: DiagramLimits, warnings: WarningSink): StateResult {
	return new StateParser(pre, limits, warnings).parse();
}
