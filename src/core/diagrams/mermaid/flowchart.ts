/**
 * Mermaid flowchart / graph parser → GraphModel (spec §9.4).
 *
 * A hand-written recursive-descent parser over the whole cleaned document, so
 * constructs that may span lines (`@{ … }` node data, markdown strings,
 * `accDescr { … }`) need no special casing. It stops at the first error with
 * line, column, what was expected and what was found.
 */

import { DiagramError, type WarningSink } from "../errors.js";
import { limitError, type DiagramLimits } from "../limits.js";
import type { Cap, DEdge, DGroup, DNode, Direction, GraphModel, LineKind, LineType, RichText, StyleSpec } from "../model.js";
import { decodeLabel, isAllowedLink, unquoteLabel } from "../rich-text.js";
import {
	CLASSIC_SHAPES,
	figjamShapeLabel,
	MERMAID_SHAPE_NAMES,
	resolveMermaidShape,
	shapeInfo,
	type NodeShape,
} from "../shapes.js";
import { mergeStyles, parseMermaidCss } from "../style.js";
import { utf8Bytes } from "../ids.js";
import { GraphBuilder } from "./graph-builder.js";
import type { Preprocessed } from "./preprocess.js";
import { Scanner } from "./scanner.js";

export interface FlowchartOptions {
	arrowhead?: "open" | "filled";
}

export interface FlowchartResult {
	graph: GraphModel;
	accTitle?: string;
	accDescr?: string;
}

type Marker = "none" | "arrow" | "circle" | "cross";

interface LinkToken {
	len: number;
	line: LineKind;
	start: Marker;
	end: Marker;
	minLength: number;
}

interface LinkInfo extends LinkToken {
	text: string;
	label?: { raw: string; line: number };
	edgeId?: string;
	/** Position right after the token (for LINK_CAP_LETTER). */
	endPos: number;
}

const MAX_MIN_LENGTH = 8;
const DIRECTIONS: ReadonlyMap<string, Direction> = new Map([
	["TB", "TB"],
	["TD", "TB"],
	["BT", "BT"],
	["LR", "LR"],
	["RL", "RL"],
]);

const ID_START = /[A-Za-z0-9_À-￿]/;
const ID_CHAR = /[A-Za-z0-9_.\-À-￿]/;
const CLASS_NAME = /[A-Za-z0-9_-]/;
const KEYWORDS = new Set(["subgraph", "end", "direction", "classDef", "class", "style", "linkStyle", "click", "accTitle", "accDescr"]);

const ICON_KEYS = new Set(["icon", "img"]);
const ICON_COMPANION_KEYS = new Set(["form", "pos", "h", "w", "constraint"]);

function isHead(c: string | undefined): c is ">" | "x" | "o" {
	return c === ">" || c === "x" || c === "o";
}

function headMarker(c: string): Marker {
	return c === ">" ? "arrow" : c === "o" ? "circle" : "cross";
}

function startMarker(c: string): Marker {
	return c === "<" ? "arrow" : c === "o" ? "circle" : "cross";
}

function count(t: string, p: number, ch: string): number {
	let n = 0;
	while (t[p + n] === ch) n++;
	return n;
}

/** A link body (`--`, `==`, `-.`) starts at p. */
function isBodyStart(t: string, p: number): boolean {
	return (t[p] === "-" && (t[p + 1] === "-" || t[p + 1] === ".")) || (t[p] === "=" && t[p + 1] === "=");
}

/**
 * Link token at p, longest match (spec §9.4 table). Manual scanning keeps it
 * linear; a 4,000-dash line is one pass.
 */
export function matchLinkToken(t: string, p0: number): LinkToken | null {
	let p = p0;
	let start: Marker = "none";
	if ((t[p] === "<" || t[p] === "o" || t[p] === "x") && isBodyStart(t, p + 1)) {
		start = startMarker(t[p]);
		p++;
	}
	const c = t[p];
	if (c === "~") {
		if (start !== "none") return null;
		const n = count(t, p, "~");
		return n >= 3 ? { len: n, line: "invisible", start: "none", end: "none", minLength: n - 2 } : null;
	}
	if (c === "=") {
		const n = count(t, p, "=");
		if (n < 2) return null;
		const e = t[p + n];
		if (isHead(e)) return { len: p + n + 1 - p0, line: "thick", start, end: headMarker(e), minLength: n - 1 };
		if (n >= 3) return { len: p + n - p0, line: "thick", start, end: "none", minLength: n - 2 };
		return null;
	}
	if (c === "-") {
		if (t[p + 1] === ".") {
			const d = count(t, p + 1, ".");
			if (t[p + 1 + d] !== "-") return null;
			const q = p + 2 + d;
			const e = t[q];
			if (isHead(e)) return { len: q + 1 - p0, line: "dotted", start, end: headMarker(e), minLength: d };
			return { len: q - p0, line: "dotted", start, end: "none", minLength: d };
		}
		if (t[p + 1] === "-") {
			const n = count(t, p, "-");
			const e = t[p + n];
			if (isHead(e)) return { len: p + n + 1 - p0, line: "solid", start, end: headMarker(e), minLength: n - 1 };
			if (n >= 3) return { len: p + n - p0, line: "solid", start, end: "none", minLength: n - 2 };
		}
	}
	return null;
}

/** Closing token of a text-form link (`-- text -->`), by family. */
function matchClosing(t: string, i: number, family: "solid" | "thick" | "dotted"): { len: number; end: Marker; minLength: number } | null {
	if (family === "dotted") {
		let p = i;
		if (t[p] === "-" && t[p + 1] === ".") p++; // also accept "-. text -.->"
		if (t[p] !== ".") return null;
		const d = count(t, p, ".");
		if (t[p + d] !== "-") return null;
		const q = p + d + 1;
		if (isHead(t[q])) return { len: q + 1 - i, end: headMarker(t[q]), minLength: d };
		return { len: q - i, end: "none", minLength: d };
	}
	const ch = family === "thick" ? "=" : "-";
	if (t[i] !== ch) return null;
	const n = count(t, i, ch);
	const e = t[i + n];
	if (n >= 2 && isHead(e)) return { len: n + 1, end: headMarker(e), minLength: n - 1 };
	if (n >= 3) return { len: n, end: "none", minLength: n - 2 };
	return null;
}

function clampLength(n: number): number {
	return Math.max(1, Math.min(MAX_MIN_LENGTH, n));
}

interface GroupFrame {
	id: string;
	line: number;
	group: DGroup;
}

interface NodeRef {
	id: string;
	isGroup: boolean;
}

export class FlowchartParser {
	private readonly s: Scanner;
	private readonly b: GraphBuilder;
	private readonly arrowCap: Cap;
	private direction: Direction = "TB";
	private directionExplicit = false;
	private readonly stack: GroupFrame[] = [];
	private readonly explicit = new Set<string>();
	private readonly classDefs = new Map<string, { style: StyleSpec; line: number }>();
	private readonly classAssign: Array<{ id: string; classes: string[]; line: number }> = [];
	private readonly styleStmts: Array<{ id: string; style: StyleSpec; line: number }> = [];
	private readonly linkStyles: Array<{ indexes: number[] | "default"; style: StyleSpec; lineType?: LineType; line: number; pos: number }> = [];
	private readonly clicks: Array<{ id: string; url: string; line: number }> = [];
	private readonly edgeIds = new Map<string, DEdge>();
	private readonly groupLines = new Map<string, number>();
	private accTitle?: string;
	private accDescr?: string;

	constructor(
		private readonly pre: Preprocessed,
		private readonly limits: DiagramLimits,
		private readonly warnings: WarningSink,
		opts: FlowchartOptions = {},
	) {
		this.s = new Scanner(pre, pre.headerEnd);
		this.b = new GraphBuilder("flowchart", limits);
		this.arrowCap = opts.arrowhead === "filled" ? "ARROW_EQUILATERAL" : "ARROW_LINES";
	}

	parse(): FlowchartResult {
		this.parseHeader();
		for (;;) {
			this.s.skipBlank();
			if (this.s.eof()) break;
			this.parseStatement();
			this.s.skipInlineSpace();
			if (!this.s.atStatementEnd()) {
				throw this.s.error(["a link", "'&'", "';'", "end of line"]);
			}
		}
		this.finish();
		const graph = this.b.build(this.direction, this.directionExplicit);
		const out: FlowchartResult = { graph };
		if (this.accTitle !== undefined) out.accTitle = this.accTitle;
		if (this.accDescr !== undefined) out.accDescr = this.accDescr;
		return out;
	}

	// -----------------------------------------------------------------------
	// Header and statements
	// -----------------------------------------------------------------------

	private parseHeader(): void {
		const s = this.s;
		s.skipInlineSpace();
		if (s.atStatementEnd()) return;
		const p = s.pos;
		let q = p;
		while (q < s.text.length && /[A-Za-z]/.test(s.text[q])) q++;
		const word = s.text.slice(p, q);
		const dir = DIRECTIONS.get(word);
		if (!dir) throw s.error(["a direction (TB, TD, BT, LR, RL)", "end of line"]);
		s.pos = q;
		this.direction = dir;
		this.directionExplicit = true;
		s.skipInlineSpace();
		if (!s.atStatementEnd()) throw s.error(["end of line"]);
	}

	private keywordAt(): string | null {
		const word = this.s.peekWord();
		if (!KEYWORDS.has(word)) return null;
		const after = this.s.text[this.s.pos + word.length];
		if (word === "accTitle" || word === "accDescr") {
			let q = this.s.pos + word.length;
			while (this.s.text[q] === " " || this.s.text[q] === "\t") q++;
			const c = this.s.text[q];
			return c === ":" || (word === "accDescr" && c === "{") ? word : null;
		}
		// A keyword must stand alone; `endpoint` or `classes` are ordinary ids.
		return after === undefined || after === " " || after === "\t" || after === "\n" || after === ";" ? word : null;
	}

	private parseStatement(): void {
		const kw = this.keywordAt();
		switch (kw) {
			case "subgraph":
				return this.parseSubgraph();
			case "end":
				return this.parseEnd();
			case "direction":
				return this.parseDirection();
			case "classDef":
				return this.parseClassDef();
			case "class":
				return this.parseClass();
			case "style":
				return this.parseStyle();
			case "linkStyle":
				return this.parseLinkStyle();
			case "click":
				return this.parseClick();
			case "accTitle":
				return this.parseAccTitle();
			case "accDescr":
				return this.parseAccDescr();
			default:
				return this.parseChain();
		}
	}

	private lineNow(): number {
		return this.s.lineOf();
	}

	private endAsIdError(p: number): DiagramError {
		const line = this.s.lineOf(p);
		return this.s.errorMsg(
			`Line ${line}: 'end' closes a subgraph, so it can't be a node id. Capitalize it (End) or put it in a label.`,
			p,
		);
	}

	// -----------------------------------------------------------------------
	// Subgraphs
	// -----------------------------------------------------------------------

	private parseSubgraph(): void {
		const s = this.s;
		const startPos = s.pos;
		const line = this.lineNow();
		s.pos += "subgraph".length;
		s.skipInlineSpace();
		if (s.atStatementEnd()) throw s.error(["a subgraph id or title"]);
		let id: string;
		let titleRaw: string;
		let markdown = false;
		if (s.peek() === '"') {
			const q = s.readQuoted();
			id = q.body.trim();
			titleRaw = q.body;
			markdown = q.markdown;
		} else {
			const idStart = s.pos;
			const word = this.readId();
			s.skipInlineSpace();
			if (word && s.peek() === "[") {
				id = word;
				s.pos++;
				const close = s.findCloser(["]"]);
				if (!close) throw s.error(["']'"], s.lineEnd());
				const raw = s.text.slice(s.pos, close.at);
				s.pos = close.at + 1;
				const u = unquoteLabel(raw);
				titleRaw = u.body;
				markdown = u.markdown;
			} else {
				s.pos = idStart;
				const rest = s.readStatementRest().trim();
				if (!rest) throw s.error(["a subgraph id or title"], idStart);
				id = rest;
				titleRaw = rest;
			}
		}
		if (!id) throw s.error(["a subgraph id or title"], startPos);
		if (id === "end") throw this.endAsIdError(startPos);
		if (this.b.hasGroup(id)) {
			throw s.errorMsg(`Line ${line}: subgraph '${id}' is already defined on line ${this.groupLines.get(id)}.`, startPos);
		}
		const existingNode = this.b.getNode(id);
		if (existingNode && this.explicit.has(id)) {
			throw s.errorMsg(`Line ${line}: '${id}' is already a node with its own label or shape, so it can't also be a subgraph id.`, startPos);
		}
		let label = decodeLabel(titleRaw, {
			source: "mermaid",
			markdown,
			maxLength: this.limits.MAX_GROUP_LABEL,
			line,
			what: "subgraph title",
			example: id,
			warnings: this.warnings,
			limits: this.limits,
		});
		if (!label.text) label = { text: id };
		const parent = this.stack.length ? this.stack[this.stack.length - 1].id : undefined;
		const group: DGroup = { id, label, style: {}, role: "subgraph", line };
		if (parent !== undefined) group.parent = parent;
		this.b.addGroup(group, this.stack.length + 1, line);
		this.groupLines.set(id, line);
		this.stack.push({ id, line, group });
	}

	private parseEnd(): void {
		const s = this.s;
		const p = s.pos;
		s.pos += 3;
		s.skipInlineSpace();
		// `end --> B` or `end;x`: lowercase end used as a node id.
		if (!s.atStatementEnd()) throw this.endAsIdError(p);
		if (this.stack.length === 0) {
			throw s.errorMsg(`Line ${s.lineOf(p)}: 'end' without an open subgraph.`, p);
		}
		this.stack.pop();
	}

	private parseDirection(): void {
		const s = this.s;
		s.pos += "direction".length;
		s.skipInlineSpace();
		const word = s.peekWord();
		const dir = DIRECTIONS.get(word);
		if (!dir) throw s.error(["a direction (TB, TD, BT, LR, RL)"]);
		s.pos += word.length;
		if (this.stack.length) this.stack[this.stack.length - 1].group.direction = dir;
		else {
			this.direction = dir;
			this.directionExplicit = true;
		}
	}

	// -----------------------------------------------------------------------
	// Styling and interaction statements
	// -----------------------------------------------------------------------

	private readNameList(re: RegExp, what: string): string[] {
		const s = this.s;
		const names: string[] = [];
		for (;;) {
			const start = s.pos;
			while (s.pos < s.text.length && re.test(s.text[s.pos])) s.pos++;
			if (s.pos === start) throw s.error([what]);
			names.push(s.text.slice(start, s.pos));
			if (s.peek() === ",") {
				s.pos++;
				s.skipInlineSpace();
				continue;
			}
			return names;
		}
	}

	private parseClassDef(): void {
		const s = this.s;
		const line = this.lineNow();
		s.pos += "classDef".length;
		s.skipInlineSpace();
		const names = this.readNameList(CLASS_NAME, "a class name");
		s.skipInlineSpace();
		const css = s.readStatementRest();
		const style = parseMermaidCss(css, { warnings: this.warnings, line, example: `classDef ${names.join(",")}` });
		for (const n of names) this.classDefs.set(n, { style, line });
	}

	private parseClass(): void {
		const s = this.s;
		const line = this.lineNow();
		s.pos += "class".length;
		s.skipInlineSpace();
		const ids = this.readIdList();
		s.skipInlineSpace();
		const classes = this.readNameList(CLASS_NAME, "a class name");
		for (const id of ids) this.classAssign.push({ id, classes, line });
	}

	private readIdList(): string[] {
		const s = this.s;
		const ids: string[] = [];
		for (;;) {
			const p = s.pos;
			const id = this.readId();
			if (!id) throw s.error(["a node id"], p);
			ids.push(id);
			if (s.peek() === ",") {
				s.pos++;
				s.skipInlineSpace();
				continue;
			}
			return ids;
		}
	}

	private parseStyle(): void {
		const s = this.s;
		const line = this.lineNow();
		s.pos += "style".length;
		s.skipInlineSpace();
		const ids = this.readIdList();
		s.skipInlineSpace();
		const css = s.readStatementRest();
		const style = parseMermaidCss(css, { warnings: this.warnings, line, example: `style ${ids.join(",")}` });
		for (const id of ids) this.styleStmts.push({ id, style, line });
	}

	private parseLinkStyle(): void {
		const s = this.s;
		const line = this.lineNow();
		const pos = s.pos;
		s.pos += "linkStyle".length;
		s.skipInlineSpace();
		let indexes: number[] | "default";
		if (s.peekWord() === "default") {
			s.pos += "default".length;
			indexes = "default";
		} else {
			indexes = [];
			for (;;) {
				const start = s.pos;
				while (/[0-9]/.test(s.peek())) s.pos++;
				if (s.pos === start) throw s.error(["a link index (0, 1, …) or 'default'"]);
				indexes.push(Number(s.text.slice(start, s.pos)));
				if (s.peek() === ",") {
					s.pos++;
					continue;
				}
				break;
			}
		}
		s.skipInlineSpace();
		let lineType: LineType | undefined;
		if (s.peekWord() === "interpolate") {
			s.pos += "interpolate".length;
			s.skipInlineSpace();
			const word = s.peekWord();
			if (!word) throw s.error(["a curve name"]);
			s.pos += word.length;
			lineType = curveToLineType(word);
			s.skipInlineSpace();
		}
		const css = s.readStatementRest();
		const style = css.trim() ? parseMermaidCss(css, { warnings: this.warnings, line, example: "linkStyle" }) : {};
		this.linkStyles.push({ indexes, style, lineType, line, pos });
	}

	private parseClick(): void {
		const s = this.s;
		const line = this.lineNow();
		s.pos += "click".length;
		s.skipInlineSpace();
		const p = s.pos;
		const id = this.readId();
		if (!id) throw s.error(["a node id"], p);
		s.skipInlineSpace();
		let url: string | undefined;
		if (s.peekWord() === "href") {
			s.pos += 4;
			s.skipInlineSpace();
			if (s.peek() !== '"') throw s.error(["a quoted URL"]);
			url = s.readQuoted().body;
		} else if (s.peek() === '"') {
			url = s.readQuoted().body;
		}
		// Tooltip and target (_blank) are ignored; callbacks can't run in FigJam.
		s.readStatementRest();
		if (url === undefined) {
			this.warnings.add("INTERACTION_IGNORED", { example: `click ${id}`, line });
			return;
		}
		if (!isAllowedLink(url)) {
			this.warnings.add("LINK_REJECTED", { example: id, line });
			return;
		}
		this.clicks.push({ id, url: url.trim(), line });
	}

	private parseAccTitle(): void {
		const s = this.s;
		s.pos += "accTitle".length;
		s.skipInlineSpace();
		s.pos++; // ':'
		this.accTitle = s.readLineRest().trim().slice(0, this.limits.MAX_TITLE);
	}

	private parseAccDescr(): void {
		const s = this.s;
		s.pos += "accDescr".length;
		s.skipInlineSpace();
		if (s.peek() === ":") {
			s.pos++;
			this.accDescr = s.readLineRest().trim().slice(0, this.limits.MAX_NODE_LABEL);
			return;
		}
		const open = s.pos;
		s.pos++; // '{'
		const close = s.text.indexOf("}", s.pos);
		if (close < 0) {
			const line = s.lineOf(open);
			throw s.errorMsg(`Line ${line}: accDescr { opened here was never closed with '}'.`, open);
		}
		const body = s.text
			.slice(s.pos, close)
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l.length > 0)
			.join("\n");
		this.accDescr = body.slice(0, this.limits.MAX_NODE_LABEL);
		s.pos = close + 1;
	}

	// -----------------------------------------------------------------------
	// Chains: group (link group)*
	// -----------------------------------------------------------------------

	private parseChain(): void {
		const s = this.s;
		const line = this.lineNow();
		const first = this.parseGroup(true);
		if (first === "edge-data") return;
		let left = first;
		for (;;) {
			s.skipInlineSpace();
			if (s.atStatementEnd()) return;
			const linkPos = s.pos;
			const link = this.parseLink();
			if (!link) {
				throw s.error(["a link", "'&'", "';'", "end of line"], linkPos);
			}
			s.skipInlineSpace();
			if (s.atStatementEnd()) {
				throw s.error([`a node id after '${link.text}'`]);
			}
			const right = this.parseGroup(false);
			if (right === "edge-data") throw s.error([`a node id after '${link.text}'`]);
			const product = left.length * right.length;
			if (link.edgeId !== undefined && product !== 1) {
				throw s.errorMsg(`Line ${line}: edge id '${link.edgeId}' would name ${product} edges; an edge id names one edge.`, linkPos);
			}
			const detail =
				product > 1 ? `an & group of ${left.length} times one of ${right.length}` : undefined;
			this.b.reserveEdges(product, line, detail);
			const label = link.label ? this.decodeEdgeLabel(link.label.raw, link.label.line) : undefined;
			for (const a of left) {
				for (const b of right) {
					this.addEdge(a.id, b.id, link, label, line);
				}
			}
			left = right;
		}
	}

	private decodeEdgeLabel(raw: string, line: number): RichText | undefined {
		const u = unquoteLabel(raw);
		const label = decodeLabel(u.body, {
			source: "mermaid",
			markdown: u.markdown,
			maxLength: this.limits.MAX_EDGE_LABEL,
			line,
			what: "edge label",
			warnings: this.warnings,
			limits: this.limits,
		});
		return label.text ? label : undefined;
	}

	private addEdge(from: string, to: string, link: LinkInfo, label: RichText | undefined, line: number): void {
		const capFor = (m: Marker): Cap => (m === "arrow" ? this.arrowCap : m === "circle" ? "CIRCLE_FILLED" : "NONE");
		const edge: Omit<DEdge, "key"> = {
			from,
			to,
			line: link.line,
			startCap: link.line === "invisible" ? "NONE" : capFor(link.start),
			endCap: link.line === "invisible" ? "NONE" : capFor(link.end),
			minLength: clampLength(link.minLength),
			style: {},
			sourceLine: line,
		};
		if (label) edge.label = { ...label, runs: label.runs ? label.runs.map((r) => ({ ...r })) : undefined };
		if (edge.label && !edge.label.runs) delete edge.label.runs;
		const cross =
			link.start === "cross" && link.end === "cross" ? "both" : link.start === "cross" ? "start" : link.end === "cross" ? "end" : undefined;
		if (cross) {
			edge.crossMarker = cross;
			this.warnings.add("ARROWHEAD_APPROXIMATED", {
				message: "FigJam has no cross (x) arrowhead; drew the link without that head.",
				example: `${from} → ${to}`,
				line,
			});
		}
		if (link.edgeId !== undefined) edge.edgeId = link.edgeId;
		const full = this.b.addEdge(edge, line);
		if (link.edgeId !== undefined) this.edgeIds.set(link.edgeId, full);
	}

	private parseGroup(statementStart: boolean): NodeRef[] | "edge-data" {
		const s = this.s;
		const refs: NodeRef[] = [];
		for (;;) {
			const r = this.parseNode(statementStart && refs.length === 0);
			if (r === "edge-data") {
				if (refs.length) throw s.error(["a node id"]);
				return "edge-data";
			}
			refs.push(r);
			const save = s.pos;
			s.skipInlineSpace();
			if (s.peek() === "&") {
				s.pos++;
				s.skipInlineSpace();
				continue;
			}
			s.pos = save;
			return refs;
		}
	}

	/**
	 * Reads an id per §9.4: stops before link-token starts (`--`, `-.`, `->`),
	 * `&`, `:::`, `@`, whitespace and shape openers.
	 */
	private readId(): string {
		const s = this.s;
		const t = s.text;
		const start = s.pos;
		let p = s.pos;
		if (p >= t.length || !ID_START.test(t[p])) return "";
		p++;
		while (p < t.length && ID_CHAR.test(t[p])) {
			if (t[p] === "-" && (t[p + 1] === "-" || t[p + 1] === "." || t[p + 1] === ">")) break;
			p++;
		}
		s.pos = p;
		return t.slice(start, p);
	}

	private parseNode(allowEdgeData: boolean): NodeRef | "edge-data" {
		const s = this.s;
		const p0 = s.pos;
		const line = s.lineOf(p0);
		const id = this.readId();
		if (!id) throw s.error(["a node id"], p0);
		if (id === "end") throw this.endAsIdError(p0);

		// Node data / edge data: id@{ … }
		const afterId = s.pos;
		s.skipInlineSpace();
		if (s.startsWith("@{")) {
			const data = this.readDataBlock();
			if (this.edgeIds.has(id)) {
				if (!allowEdgeData) throw s.errorMsg(`Line ${line}: edge data '${id}@{…}' must be its own statement.`, p0);
				this.applyEdgeData(this.edgeIds.get(id) as DEdge, data, line);
				return "edge-data";
			}
			const ref = this.mention(id, line, p0, true);
			this.applyNodeData(id, data, line);
			this.readClassSuffix(id);
			return ref;
		}

		// Classic shape: openers may follow after spaces, except '>' which must touch the id.
		const c = s.peek();
		if (c === "[" || c === "(" || c === "{" || (c === ">" && s.pos === afterId)) {
			const opener = CLASSIC_SHAPES.find((sh) => s.startsWith(sh.open));
			if (opener) {
				const ref = this.mention(id, line, p0, true);
				s.pos += opener.open.length;
				const close = s.findCloser(opener.closers.map((cl) => cl.close));
				if (!close) {
					throw s.error(
						opener.closers.map((cl) => `'${cl.close}'`),
						s.lineEnd(),
					);
				}
				const raw = s.text.slice(s.pos, close.at);
				const shape = opener.closers[close.index].shape;
				s.pos = close.at + opener.closers[close.index].close.length;
				this.setLabelAndShape(id, raw, shape, line);
				this.readClassSuffix(id);
				return ref;
			}
		}
		s.pos = afterId;
		const ref = this.mention(id, line, p0, false);
		this.readClassSuffix(id);
		return ref;
	}

	private readClassSuffix(id: string): void {
		const s = this.s;
		while (s.startsWith(":::")) {
			s.pos += 3;
			const names = this.readNameList(CLASS_NAME, "a class name");
			this.classAssign.push({ id, classes: names, line: s.lineOf() });
		}
	}

	/** Records a mention of `id` (node or subgraph) and updates subgraph membership. */
	private mention(id: string, line: number, pos: number, defining: boolean): NodeRef {
		if (this.b.hasGroup(id)) {
			if (defining) {
				throw this.s.errorMsg(`Line ${line}: '${id}' is a subgraph id, so it can't have a shape or node data.`, pos);
			}
			return { id, isGroup: true };
		}
		const { node } = this.b.ensureNode(id, line, () => ({
			id,
			label: { text: id },
			shape: "rect",
			role: "node",
			style: {},
			classes: [],
			line,
		}));
		const inner = this.stack.length ? this.stack[this.stack.length - 1].id : undefined;
		if (inner !== undefined) this.updateMembership(node, inner, line);
		return { id, isGroup: false };
	}

	/** Innermost mention wins; unrelated subgraphs keep the first one, with a warning. */
	private updateMembership(node: DNode, groupId: string, line: number): void {
		if (node.group === undefined) {
			node.group = groupId;
			return;
		}
		if (node.group === groupId) return;
		if (this.isDescendant(groupId, node.group)) {
			node.group = groupId;
			return;
		}
		if (this.isDescendant(node.group, groupId)) return;
		this.warnings.add("NODE_IN_MULTIPLE_GROUPS", { example: `${node.id} (kept in ${node.group})`, line });
	}

	/** True when `inner` is nested (at any depth) inside `outer`. */
	private isDescendant(inner: string, outer: string): boolean {
		let g = this.b.getGroup(inner);
		let guard = 0;
		while (g && g.parent !== undefined && guard++ <= this.limits.MAX_GROUP_DEPTH + 1) {
			if (g.parent === outer) return true;
			g = this.b.getGroup(g.parent);
		}
		return false;
	}

	private setLabelAndShape(id: string, raw: string, shape: NodeShape | undefined, line: number): void {
		const node = this.b.getNode(id) as DNode;
		const u = unquoteLabel(raw);
		const label = decodeLabel(u.body, {
			source: "mermaid",
			markdown: u.markdown,
			maxLength: this.limits.MAX_NODE_LABEL,
			line,
			what: "node label",
			example: id,
			warnings: this.warnings,
			limits: this.limits,
		});
		const link = node.label.link;
		node.label = label.text ? label : { text: id };
		if (link) node.label.link = link;
		if (shape !== undefined) node.shape = shape;
		this.explicit.add(id);
	}

	// -----------------------------------------------------------------------
	// @{ … } data blocks
	// -----------------------------------------------------------------------

	/** Reads `@{ … }` (quote-aware brace depth, may span lines) into key/value entries. */
	private readDataBlock(): Array<{ key: string; value: string; quoted: boolean; markdown: boolean; pos: number }> {
		const s = this.s;
		const open = s.pos;
		s.pos += 2;
		const t = s.text;
		let depth = 1;
		let p = s.pos;
		let quote: string | null = null;
		while (p < t.length) {
			const c = t[p];
			if (quote) {
				if (c === quote) quote = null;
			} else if (c === '"' || c === "'") quote = c;
			else if (c === "{") depth++;
			else if (c === "}") {
				depth--;
				if (depth === 0) break;
			}
			p++;
		}
		if (p >= t.length) {
			const line = s.lineOf(open);
			throw s.errorMsg(`Line ${line}: '@{' opened here was never closed with '}'.`, open);
		}
		const body = t.slice(s.pos, p);
		const bytes = utf8Bytes(body);
		if (bytes > this.limits.NODE_DATA_MAX_BYTES) {
			const line = s.lineOf(open);
			throw limitError(
				this.limits,
				"nodeData",
				bytes,
				this.limits.NODE_DATA_MAX_BYTES,
				`Line ${line}: the @{ … } block is ${bytes} bytes; the limit is ${this.limits.NODE_DATA_MAX_BYTES}.`,
				line,
			);
		}
		const bodyStart = s.pos;
		s.pos = p + 1;
		// Split on ',' or newline outside quotes.
		const entries: Array<{ key: string; value: string; quoted: boolean; markdown: boolean; pos: number }> = [];
		let segStart = 0;
		quote = null;
		const flush = (end: number): void => {
			const seg = body.slice(segStart, end);
			if (seg.trim()) {
				const colon = seg.indexOf(":");
				const segPos = bodyStart + segStart + (seg.length - seg.trimStart().length);
				if (colon <= 0) throw s.error(["'key: value' inside @{ … }"], segPos);
				const key = seg.slice(0, colon).trim();
				let value = seg.slice(colon + 1).trim();
				let quoted = false;
				let markdown = false;
				if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
					const u = unquoteLabel(value);
					value = u.body;
					quoted = true;
					markdown = u.markdown;
				} else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
					value = value.slice(1, -1).replace(/''/g, "'");
					quoted = true;
				}
				entries.push({ key, value, quoted, markdown, pos: segPos });
			}
			segStart = end + 1;
		};
		for (let i = 0; i < body.length; i++) {
			const c = body[i];
			if (quote) {
				if (c === quote) quote = null;
				continue;
			}
			if (c === '"' || c === "'") quote = c;
			else if (c === "," || c === "\n") flush(i);
		}
		flush(body.length);
		return entries;
	}

	private applyNodeData(
		id: string,
		entries: Array<{ key: string; value: string; quoted: boolean; markdown: boolean; pos: number }>,
		line: number,
	): void {
		const node = this.b.getNode(id) as DNode;
		let shape: NodeShape | undefined;
		let labelEntry: { value: string; markdown: boolean } | undefined;
		let iconLike = false;
		for (const e of entries) {
			const key = e.key;
			if (key === "shape") {
				const v = e.value.trim();
				if (v === "icon" || v === "image") {
					iconLike = true;
					continue;
				}
				const resolved = resolveMermaidShape(v);
				if (!resolved) {
					const l = this.s.lineOf(e.pos);
					throw this.s.errorMsg(
						`Line ${l}: unknown shape '${v}'. Use one of: ${MERMAID_SHAPE_NAMES.join(", ")}.`,
						e.pos,
					);
				}
				shape = resolved;
			} else if (key === "label") {
				labelEntry = { value: e.value, markdown: e.markdown };
			} else if (ICON_KEYS.has(key)) {
				iconLike = true;
			} else if (ICON_COMPANION_KEYS.has(key)) {
				// Only meaningful for icon/image nodes, which are drawn as labelled rounded rects.
			} else {
				this.warnings.add("NODE_DATA_KEY_IGNORED", { example: `${id}: ${key}`, line });
			}
		}
		if (iconLike) {
			this.warnings.add("ICON_IGNORED", { example: id, line });
			if (shape === undefined) shape = "rounded";
		}
		if (labelEntry !== undefined) {
			const label = decodeLabel(labelEntry.value, {
				source: "mermaid",
				markdown: labelEntry.markdown,
				maxLength: this.limits.MAX_NODE_LABEL,
				line,
				what: "node label",
				example: id,
				warnings: this.warnings,
				limits: this.limits,
			});
			const link = node.label.link;
			node.label = label.text ? label : { text: id };
			if (link) node.label.link = link;
			this.explicit.add(id);
		}
		if (shape !== undefined) {
			node.shape = shape;
			this.explicit.add(id);
		}
	}

	private applyEdgeData(
		edge: DEdge,
		entries: Array<{ key: string; value: string; quoted: boolean; markdown: boolean; pos: number }>,
		line: number,
	): void {
		for (const e of entries) {
			if (e.key === "curve") edge.lineType = curveToLineType(e.value.trim());
			else if (e.key === "animate" || e.key === "animation") {
				this.warnings.add("ANIMATION_IGNORED", { example: edge.edgeId, line });
			} else {
				this.warnings.add("NODE_DATA_KEY_IGNORED", { example: `${edge.edgeId}: ${e.key}`, line });
			}
		}
	}

	// -----------------------------------------------------------------------
	// Links
	// -----------------------------------------------------------------------

	private parseLink(): LinkInfo | null {
		const s = this.s;
		const t = s.text;
		const p0 = s.pos;
		let edgeId: string | undefined;
		// `e1@-->`: an edge id directly before a link token.
		{
			const id = this.readId();
			if (id && t[s.pos] === "@" && t[s.pos + 1] !== "{") {
				const q = s.pos + 1;
				if (matchLinkToken(t, q) || isTextLinkStart(t, q)) {
					edgeId = id;
					s.pos = q;
				} else {
					s.pos = p0;
				}
			} else {
				s.pos = p0;
			}
		}
		if (edgeId !== undefined && this.edgeIds.has(edgeId)) {
			const line = s.lineOf(p0);
			throw s.errorMsg(`Line ${line}: edge id '${edgeId}' is already used.`, p0);
		}
		const tokStart = s.pos;
		const tok = matchLinkToken(t, tokStart);
		if (tok) {
			s.pos = tokStart + tok.len;
			const endPos = s.pos;
			const info: LinkInfo = { ...tok, text: t.slice(tokStart, endPos), endPos, edgeId };
			this.capLetterCheck(info);
			const save = s.pos;
			s.skipInlineSpace();
			if (s.peek() === "|") {
				const line = s.lineOf();
				s.pos++;
				const start = s.pos;
				let p = s.pos;
				while (p < t.length && t[p] !== "|" && t[p] !== "\n") {
					if (t[p] === '"') {
						const after = s.skipQuotedFrom(p);
						if (after < 0) break;
						p = after;
						continue;
					}
					p++;
				}
				if (t[p] !== "|") throw s.error(["'|' to close the link text"], p);
				info.label = { raw: t.slice(start, p), line };
				s.pos = p + 1;
			} else {
				s.pos = save;
			}
			return info;
		}
		const tf = this.parseTextLink(tokStart);
		if (tf) {
			tf.edgeId = edgeId;
			return tf;
		}
		if (edgeId !== undefined) throw s.error(["a link after the edge id"], tokStart);
		return null;
	}

	/** `-- text -->`, `== text ==>`, `-. text .->` (and their start-marker forms). */
	private parseTextLink(p0: number): LinkInfo | null {
		const s = this.s;
		const t = s.text;
		let p = p0;
		let start: Marker = "none";
		if ((t[p] === "<" || t[p] === "o" || t[p] === "x") && isBodyStart(t, p + 1)) {
			start = startMarker(t[p]);
			p++;
		}
		let family: "solid" | "thick" | "dotted";
		if (t[p] === "-" && t[p + 1] === "-") family = "solid";
		else if (t[p] === "=" && t[p + 1] === "=") family = "thick";
		else if (t[p] === "-" && t[p + 1] === ".") family = "dotted";
		else return null;
		const opener = t.slice(p0, p + 2);
		p += 2;
		if (t[p] !== " " && t[p] !== "\t") return null;
		const textStart = p;
		const lineEnd = s.lineEnd(p);
		let i = p;
		while (i < lineEnd) {
			if (t[i] === '"') {
				const after = s.skipQuotedFrom(i);
				if (after < 0) break;
				i = after;
				continue;
			}
			if (i > textStart && (t[i - 1] === " " || t[i - 1] === "\t")) {
				const close = matchClosing(t, i, family);
				if (close) {
					const raw = t.slice(textStart, i);
					const line = s.lineOf(p0);
					s.pos = i + close.len;
					const info: LinkInfo = {
						len: s.pos - p0,
						line: family,
						start,
						end: close.end,
						minLength: close.minLength,
						text: t.slice(i, s.pos),
						endPos: s.pos,
					};
					if (raw.trim()) info.label = { raw: raw.trim(), line };
					this.capLetterCheck(info);
					return info;
				}
			}
			i++;
		}
		const expected =
			family === "solid" ? ["'-->'", "'---'"] : family === "thick" ? ["'==>'", "'==='"] : ["'.->'", "'.-'"];
		throw s.error(expected.map((e) => `${e} to close the link text after '${opener}'`), lineEnd);
	}

	private capLetterCheck(info: LinkInfo): void {
		const t = this.s.text;
		const last = t[info.endPos - 1];
		if ((last === "o" || last === "x") && info.end !== "none" && ID_CHAR.test(t[info.endPos] ?? "")) {
			const word = t.slice(info.endPos - 1, Math.min(t.length, info.endPos + 12)).split(/[^A-Za-z0-9_.\-À-￿]/)[0];
			this.warnings.add("LINK_CAP_LETTER", {
				message: `Treated '${last}' as a ${last === "o" ? "circle" : "cross"} head; add a space if '${word}' was the node id.`,
				example: info.text + t.slice(info.endPos, info.endPos + word.length - 1),
				line: this.s.lineOf(info.endPos),
			});
		}
	}

	// -----------------------------------------------------------------------
	// Finish: subgraph closure, id conversions, styles, links, approximations
	// -----------------------------------------------------------------------

	private finish(): void {
		const s = this.s;
		if (this.stack.length) {
			const open = this.stack[this.stack.length - 1];
			const lastLine = this.pre.lines.length;
			throw new DiagramError({
				code: "MERMAID_PARSE_ERROR",
				message: `Line ${lastLine} (end of input): subgraph '${open.id}' opened on line ${open.line} was never closed with 'end'.`,
				line: open.line,
				column: 1,
				expected: ["'end'"],
				found: "end of input",
				snippet: `${s.sourceLine(open.line)}\n^`,
			});
		}

		// A node mentioned before a subgraph with the same id was declared is an
		// edge endpoint for that subgraph (`A --> S` then `subgraph S`).
		for (const g of this.b.groups()) {
			if (this.b.hasNode(g.id)) {
				if (this.explicit.has(g.id)) {
					throw new DiagramError({
						code: "MERMAID_PARSE_ERROR",
						message: `Line ${g.line}: '${g.id}' is both a node with its own label or shape and a subgraph id. Rename one of them.`,
						line: g.line,
					});
				}
				this.b.removeNode(g.id);
			}
		}

		// Styles: classDef default (nodes without a class) → classes in order → style statements.
		const nodeClasses = new Map<string, string[]>();
		for (const a of this.classAssign) {
			if (!this.b.hasNode(a.id) && !this.b.hasGroup(a.id)) {
				this.warnings.add("STYLE_IGNORED", { example: `class on unknown id '${a.id}'`, line: a.line });
				continue;
			}
			const list = nodeClasses.get(a.id) ?? [];
			for (const c of a.classes) if (!list.includes(c)) list.push(c);
			nodeClasses.set(a.id, list);
		}
		const styleFor = new Map<string, StyleSpec[]>();
		for (const st of this.styleStmts) {
			if (!this.b.hasNode(st.id) && !this.b.hasGroup(st.id)) {
				this.warnings.add("STYLE_IGNORED", { example: `style on unknown id '${st.id}'`, line: st.line });
				continue;
			}
			const list = styleFor.get(st.id) ?? [];
			list.push(st.style);
			styleFor.set(st.id, list);
		}
		const classStyles = (id: string, classes: string[]): StyleSpec[] =>
			classes.map((c) => {
				const def = this.classDefs.get(c);
				if (!def) {
					this.warnings.add("STYLE_IGNORED", { example: `class '${c}' (on ${id}) has no classDef` });
					return {};
				}
				return def.style;
			});
		const defaultStyle = this.classDefs.get("default")?.style;
		for (const n of this.b.nodes()) {
			const classes = nodeClasses.get(n.id) ?? [];
			n.classes = classes;
			n.style = mergeStyles(
				classes.length === 0 ? defaultStyle : undefined,
				...classStyles(n.id, classes),
				...(styleFor.get(n.id) ?? []),
			);
		}
		for (const g of this.b.groups()) {
			const classes = nodeClasses.get(g.id) ?? [];
			g.style = mergeStyles(...classStyles(g.id, classes), ...(styleFor.get(g.id) ?? []));
		}

		// linkStyle by index in source order, invisible links included (Mermaid counts them).
		const edges = this.b.edges();
		const defaults = this.linkStyles.filter((l) => l.indexes === "default");
		for (const e of edges) {
			for (const d of defaults) {
				e.style = mergeStyles(e.style, d.style);
				if (d.lineType) e.lineType = d.lineType;
			}
		}
		for (const ls of this.linkStyles) {
			if (ls.indexes === "default") continue;
			for (const i of ls.indexes) {
				const e = this.b.edgeAt(i);
				if (!e) {
					throw s.errorMsg(
						`Line ${ls.line}: linkStyle index ${i} doesn't exist (the diagram has ${edges.length} link${edges.length === 1 ? "" : "s"}; indexes start at 0).`,
						ls.pos,
					);
				}
				e.style = mergeStyles(e.style, ls.style);
				if (ls.lineType) e.lineType = ls.lineType;
			}
		}

		for (const c of this.clicks) {
			const node = this.b.getNode(c.id);
			if (!node) {
				this.warnings.add("INTERACTION_IGNORED", { example: `click on unknown id '${c.id}'`, line: c.line });
				continue;
			}
			node.label.link = c.url;
		}

		for (const n of this.b.nodes()) {
			const info = shapeInfo(n.shape);
			if (info.approximated) {
				this.warnings.add("SHAPE_APPROXIMATED", {
					example: `${n.id}: ${info.label} → ${figjamShapeLabel(info.figjam)}`,
					line: n.line,
				});
			}
		}

		if (this.b.nodeCount === 0) {
			throw new DiagramError({ code: "EMPTY_DIAGRAM", message: "The flowchart has no nodes." });
		}
	}
}

function isTextLinkStart(t: string, p: number): boolean {
	let q = p;
	if ((t[q] === "<" || t[q] === "o" || t[q] === "x") && isBodyStart(t, q + 1)) q++;
	return isBodyStart(t, q) && (t[q + 2] === " " || t[q + 2] === "\t");
}

/** Mermaid curve names → FigJam line types. */
export function curveToLineType(curve: string): LineType {
	const c = curve.toLowerCase();
	if (c === "linear") return "straight";
	if (c === "step" || c === "stepbefore" || c === "stepafter") return "elbowed";
	return "curved";
}

export function parseFlowchart(
	pre: Preprocessed,
	limits: DiagramLimits,
	warnings: WarningSink,
	opts: FlowchartOptions = {},
): FlowchartResult {
	return new FlowchartParser(pre, limits, warnings, opts).parse();
}
