/**
 * Mermaid architecture-beta parser → GraphModel (spec §9.9).
 *
 * Groups become sections, services and junctions become nodes, and every
 * edge carries its declared sides (the grid layout honors them; magnets are
 * never re-chosen). `{group}` on an endpoint lifts that end to the service's
 * outermost group that doesn't also hold the other end, which is the section
 * the connector attaches to (the service stays on the edge as `via`, the
 * fallback when FigJam refuses sections).
 *
 * Services, groups and edges are reserved against their caps as each line is
 * read. Parents, endpoints and alignments are resolved at the end, so
 * declarations may come in any order.
 */

import { DiagramError, type WarningSink } from "../errors.js";
import { LimitCounter, type DiagramLimits } from "../limits.js";
import type { Cap, DEdge, DGroup, DNode, GraphModel, RichText, Side } from "../model.js";
import { decodeLabel, unquoteLabel } from "../rich-text.js";
import { figjamShapeLabel, shapeInfo, type NodeShape } from "../shapes.js";
import { GraphBuilder } from "./graph-builder.js";
import { checkHeaderRest, LineCursor, parseAccStatement, splitStatements, type Statement } from "./lines.js";
import type { Preprocessed } from "./preprocess.js";
import { Scanner } from "./scanner.js";

export interface ArchitectureResult {
	graph: GraphModel;
	title?: string;
	accTitle?: string;
	accDescr?: string;
}

/** Built-in architecture icons → node shape (spec §9.9). Others (iconify `pack:name`) draw a rounded box. */
export const ARCH_ICON_SHAPES: ReadonlyMap<string, NodeShape> = new Map<string, NodeShape>([
	["database", "cyl"],
	["disk", "lin-cyl"],
	["server", "rect"],
	["internet", "ELLIPSE"],
	["cloud", "cloud"],
]);

const SIDE_OF: Readonly<Record<string, Side>> = { T: "TOP", B: "BOTTOM", L: "LEFT", R: "RIGHT" };
const ID_RE = /[\w-]/;

interface Decl {
	id: string;
	kind: "group" | "service" | "junction";
	icon?: string;
	title?: RichText;
	parent?: string;
	line: number;
	at: number;
}

interface RawEdge {
	from: string;
	fromGroup: boolean;
	fromSide: Side;
	to: string;
	toGroup: boolean;
	toSide: Side;
	startCap: Cap;
	endCap: Cap;
	label?: RichText;
	line: number;
	at: number;
}

export class ArchitectureParser {
	private readonly s: Scanner;
	private readonly counter: LimitCounter;
	private readonly decls = new Map<string, Decl>();
	private readonly order: Decl[] = [];
	private readonly edges: RawEdge[] = [];
	private readonly aligns: Array<{ axis: "row" | "column"; ids: string[]; line: number; at: number }> = [];
	private title?: string;
	private accTitle?: string;
	private accDescr?: string;

	constructor(
		private readonly pre: Preprocessed,
		private readonly limits: DiagramLimits,
		private readonly warnings: WarningSink,
	) {
		this.s = new Scanner(pre, pre.headerEnd);
		this.counter = new LimitCounter(limits);
	}

	parse(): ArchitectureResult {
		checkHeaderRest(this.s, this.pre);
		const statements = splitStatements(this.pre, false);
		for (let i = 1; i < statements.length; i++) {
			const c = LineCursor.of(this.s, statements[i]);
			if (c.eol()) continue;
			i = this.statement(c, statements, i);
		}
		const graph = this.build();
		const out: ArchitectureResult = { graph };
		if (this.title !== undefined) out.title = this.title;
		if (this.accTitle !== undefined) out.accTitle = this.accTitle;
		if (this.accDescr !== undefined) out.accDescr = this.accDescr;
		return out;
	}

	private statement(c: LineCursor, statements: readonly Statement[], i: number): number {
		const word = c.word();
		const acc = parseAccStatement(c, statements, i, this.limits);
		if (acc) {
			if (acc.accTitle !== undefined) this.accTitle = acc.accTitle;
			if (acc.accDescr !== undefined) this.accDescr = acc.accDescr;
			return acc.consumed;
		}
		if (word === "title" && (c.isWord(word) || c.peek(word.length) === ":")) {
			this.title = c.text.slice(c.pos + word.length).replace(/^[ \t]*:?/, "").trim();
			return i;
		}
		if ((word === "group" || word === "service" || word === "junction") && c.isWord(word)) {
			this.declaration(c, word);
			return i;
		}
		if (word === "align" && c.isWord(word)) {
			this.align(c);
			return i;
		}
		this.edge(c);
		return i;
	}

	private readId(c: LineCursor, what = "an id"): string {
		const start = c.pos;
		while (!c.eol() && ID_RE.test(c.peek())) {
			// `a--b` never happens in ids followed by a side, but `--` must still end an id.
			if (c.peek() === "-" && c.peek(1) === "-") break;
			c.pos++;
		}
		const id = c.text.slice(start, c.pos);
		if (!id) throw c.error([what], start);
		return id;
	}

	private declaration(c: LineCursor, kind: Decl["kind"]): void {
		const at = c.abs();
		c.eat(kind);
		const id = this.readId(c);
		const prev = this.decls.get(id);
		if (prev) throw c.errorMsg(`Line ${c.no}: '${id}' is already declared on line ${prev.line}; ids must be unique across groups, services and junctions.`, c.pos - id.length);
		this.counter.reserve(kind === "group" ? "archGroups" : "services", 1, c.no);
		const d: Decl = { id, kind, line: c.no, at };
		if (kind !== "junction" && c.peek() === "(") {
			const close = c.text.indexOf(")", c.pos);
			if (close < 0) throw c.error(["')'"], c.text.length);
			d.icon = c.text.slice(c.pos + 1, close).trim();
			c.pos = close + 1;
		}
		if (kind !== "junction" && c.peek() === "[") {
			const close = c.text.lastIndexOf("]");
			const inPos = c.text.search(/\]\s+in\s+[\w-]+\s*$/);
			const end = inPos >= 0 ? inPos : close;
			if (end < c.pos) throw c.error(["']'"], c.text.length);
			const raw = c.text.slice(c.pos + 1, end);
			const u = unquoteLabel(raw);
			d.title = decodeLabel(u.body, {
				source: "mermaid",
				markdown: u.markdown,
				maxLength: kind === "group" ? this.limits.MAX_GROUP_LABEL : this.limits.MAX_NODE_LABEL,
				line: c.no,
				what: `${kind} title`,
				example: id,
				warnings: this.warnings,
				limits: this.limits,
			});
			c.pos = end + 1;
		}
		c.ws();
		if (c.isWord("in")) {
			c.eat("in");
			d.parent = this.readId(c, "a group id");
			c.ws();
		}
		if (!c.eol()) throw c.error(kind === "junction" ? ["'in'", "end of line"] : ["'('", "'['", "'in'", "end of line"]);
		this.decls.set(id, d);
		this.order.push(d);
	}

	private align(c: LineCursor): void {
		const at = c.abs();
		c.eat("align");
		const axis = c.word();
		if ((axis !== "row" && axis !== "column") || !c.isWord(axis)) throw c.error(["'row'", "'column'"]);
		c.eat(axis);
		const ids: string[] = [];
		while (!c.eol()) {
			const start = c.pos;
			const id = this.readId(c, "a service id");
			const d = this.decls.get(id);
			if (!d) throw c.errorMsg(`Line ${c.no}: align names '${id}', which isn't declared yet; declare services before aligning them.`, start);
			if (d.kind === "group") throw c.errorMsg(`Line ${c.no}: align takes services and junctions; '${id}' is a group.`, start);
			if (ids.includes(id)) throw c.errorMsg(`Line ${c.no}: '${id}' is listed twice.`, start);
			ids.push(id);
			c.ws();
			if (c.peek() === ",") {
				c.pos++;
				c.ws();
			}
		}
		if (ids.length < 2) throw c.errorMsg(`Line ${c.no}: align ${axis} needs at least two services.`);
		this.aligns.push({ axis, ids, line: c.no, at });
	}

	private side(c: LineCursor): Side {
		const ch = c.peek();
		const s = SIDE_OF[ch];
		if (!s || (ID_RE.test(c.peek(1)) && c.peek(1) !== "-")) throw c.error(["a side (T, B, L or R)"]);
		c.pos++;
		return s;
	}

	private edge(c: LineCursor): void {
		const at = c.abs();
		const from = this.readId(c, "a service id, or group / service / junction / align");
		let fromGroup = false;
		if (c.startsWith("{group}")) {
			fromGroup = true;
			c.pos += "{group}".length;
		}
		if (c.peek() !== ":") throw c.error(["':' and a side (db:R -- L:server)"]);
		c.pos++;
		const fromSide = this.side(c);
		c.ws();
		let startCap: Cap = "NONE";
		let endCap: Cap = "NONE";
		if (c.peek() === "<") {
			startCap = "ARROW_LINES";
			c.pos++;
		}
		let label: RichText | undefined;
		if (c.startsWith("--")) c.pos += 2;
		else if (c.startsWith("-[")) {
			const close = c.text.indexOf("]-", c.pos + 2);
			if (close < 0) throw c.error(["']-' to close the edge title"], c.text.length);
			const u = unquoteLabel(c.text.slice(c.pos + 2, close));
			label = decodeLabel(u.body, {
				source: "mermaid",
				markdown: u.markdown,
				maxLength: this.limits.MAX_EDGE_LABEL,
				line: c.no,
				what: "edge label",
				warnings: this.warnings,
				limits: this.limits,
			});
			c.pos = close + 2;
		} else throw c.error(["'--'", "'-[title]-'"]);
		if (c.peek() === ">") {
			endCap = "ARROW_LINES";
			c.pos++;
		}
		c.ws();
		const toSide = this.side(c);
		if (c.peek() !== ":") throw c.error(["':' and a service id"]);
		c.pos++;
		const to = this.readId(c, "a service id");
		let toGroup = false;
		if (c.startsWith("{group}")) {
			toGroup = true;
			c.pos += "{group}".length;
		}
		c.ws();
		if (!c.eol()) throw c.error(["end of line"]);
		this.counter.reserveEdges(1, c.no);
		const e: RawEdge = { from, fromGroup, fromSide, to, toGroup, toSide, startCap, endCap, line: c.no, at };
		if (label && label.text) e.label = label;
		this.edges.push(e);
	}

	// -----------------------------------------------------------------------
	// Resolution
	// -----------------------------------------------------------------------

	private fail(message: string, at: number): never {
		throw this.s.errorMsg(message, at);
	}

	/** Group chain of an id, nearest first. */
	private chain(id: string): string[] {
		const out: string[] = [];
		let p = this.decls.get(id)?.parent;
		while (p !== undefined && out.length <= this.order.length) {
			out.push(p);
			p = this.decls.get(p)?.parent;
		}
		return out;
	}

	private build(): GraphModel {
		// Parents: must be declared groups, without cycles.
		for (const d of this.order) {
			if (d.parent === undefined) continue;
			const p = this.decls.get(d.parent);
			if (!p) this.fail(`Line ${d.line}: '${d.id}' is in '${d.parent}', but no group has that id.`, d.at);
			if (p.kind !== "group") this.fail(`Line ${d.line}: '${d.id}' is in '${d.parent}', which is a ${p.kind}, not a group.`, d.at);
		}
		const depthOf = new Map<string, number>();
		for (const d of this.order) {
			if (d.kind !== "group") continue;
			const seen = new Set<string>([d.id]);
			let depth = 1;
			let p = d.parent;
			while (p !== undefined) {
				if (seen.has(p)) this.fail(`Line ${d.line}: groups '${d.id}' and '${p}' are inside each other.`, d.at);
				seen.add(p);
				depth++;
				p = this.decls.get(p)?.parent;
			}
			depthOf.set(d.id, depth);
		}

		const b = new GraphBuilder("architecture", this.limits, this.counter);
		// Groups parent-first, keeping source order among equals.
		const groups = this.order.filter((d) => d.kind === "group");
		const sorted = groups.map((d, i) => ({ d, i, depth: depthOf.get(d.id) as number })).sort((x, y) => x.depth - y.depth || x.i - y.i);
		for (const { d, depth } of sorted) {
			const g: DGroup = { id: d.id, label: d.title ?? { text: d.id }, style: {}, role: "arch-group", line: d.line };
			if (d.parent !== undefined) g.parent = d.parent;
			if (d.icon !== undefined) g.icon = d.icon;
			if (d.icon && d.icon.includes(":")) this.warnings.add("ICON_IGNORED", { example: d.icon, line: d.line });
			b.addGroup(g, depth, d.line);
		}
		for (const d of this.order) {
			if (d.kind === "group") continue;
			b.addNode(this.nodeOf(d), d.line);
		}

		const edgesOut: Array<Omit<DEdge, "key">> = [];
		for (const e of this.edges) {
			const ends = [
				{ id: e.from, lift: e.fromGroup, other: e.to },
				{ id: e.to, lift: e.toGroup, other: e.from },
			].map((x) => {
				const d = this.decls.get(x.id);
				if (!d) this.fail(`Line ${e.line}: '${x.id}' isn't a declared service or junction.`, e.at);
				if (d.kind === "group") {
					this.fail(`Line ${e.line}: '${x.id}' is a group. Connect a service inside it and add {group}, like service{group}:R -- L:other.`, e.at);
				}
				if (!x.lift) return { id: x.id, via: undefined as string | undefined };
				const mine = this.chain(x.id);
				if (!mine.length) this.fail(`Line ${e.line}: '${x.id}{group}' needs '${x.id}' to be inside a group.`, e.at);
				const theirs = new Set([x.other, ...this.chain(x.other)]);
				let lifted: string | undefined;
				for (const g of mine) {
					if (theirs.has(g)) break;
					lifted = g;
				}
				if (lifted === undefined) {
					this.fail(`Line ${e.line}: '${x.id}{group}': its group also holds '${x.other}', so there is no group border to connect.`, e.at);
				}
				return { id: lifted, via: x.id };
			});
			const edge: Omit<DEdge, "key"> = {
				from: ends[0].id,
				to: ends[1].id,
				line: "solid",
				startCap: e.startCap,
				endCap: e.endCap,
				minLength: 1,
				lineType: "elbowed",
				style: {},
				sides: { from: e.fromSide, to: e.toSide },
				sourceLine: e.line,
			};
			if (e.label) edge.label = e.label;
			if (ends[0].via !== undefined || ends[1].via !== undefined) {
				edge.via = {};
				if (ends[0].via !== undefined) edge.via.from = ends[0].via;
				if (ends[1].via !== undefined) edge.via.to = ends[1].via;
			}
			edgesOut.push(edge);
		}
		// Each edge was reserved on this counter as its line was read (so the error names that line and count);
		// hand those reservations back before the builder takes its own, or every edge counts twice.
		this.counter.release("edges", edgesOut.length);
		for (const e of edgesOut) b.addEdge(e, e.sourceLine);

		for (const a of this.aligns) {
			const parents = new Set(a.ids.map((id) => this.decls.get(id)?.parent ?? null));
			if (parents.size > 1) this.fail(`Line ${a.line}: align ${a.axis} members must be in the same group.`, a.at);
		}
		if (b.nodeCount === 0) {
			throw new DiagramError({ code: "EMPTY_DIAGRAM", message: "The architecture diagram has no services or junctions." });
		}
		return b.build("TB", false, this.aligns.map((a) => ({ axis: a.axis, ids: [...a.ids] })));
	}

	private nodeOf(d: Decl): DNode {
		if (d.kind === "junction") {
			const n: DNode = { id: d.id, label: { text: "" }, shape: "f-circ", role: "junction", style: {}, classes: [], line: d.line };
			if (d.parent !== undefined) n.group = d.parent;
			return n;
		}
		let shape: NodeShape = "rounded";
		if (d.icon !== undefined && d.icon !== "") {
			const builtin = ARCH_ICON_SHAPES.get(d.icon);
			if (builtin) shape = builtin;
			else this.warnings.add("ICON_IGNORED", { example: d.icon, line: d.line });
		}
		const info = shapeInfo(shape);
		if (info.approximated) {
			this.warnings.add("SHAPE_APPROXIMATED", { example: `${d.id}: ${d.icon} icon → ${figjamShapeLabel(info.figjam)}`, line: d.line });
		}
		const n: DNode = { id: d.id, label: d.title ?? { text: d.id }, shape, role: "node", style: {}, classes: [], line: d.line };
		if (d.parent !== undefined) n.group = d.parent;
		if (d.icon !== undefined) n.icon = d.icon;
		return n;
	}
}

export function parseArchitecture(pre: Preprocessed, limits: DiagramLimits, warnings: WarningSink): ArchitectureResult {
	return new ArchitectureParser(pre, limits, warnings).parse();
}
