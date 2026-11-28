/**
 * Mermaid sequenceDiagram parser → SequenceModel (spec §9.6).
 *
 * Line-based; `;` also separates statements (an entity code like `#59;` is
 * a literal semicolon, not a separator). Keywords are case-insensitive, as in
 * Mermaid's lexer. Participants and events are reserved against their caps as
 * they are added, so no input allocates past MAX_PARTICIPANTS / MAX_EVENTS.
 *
 * Mermaid's own rules are enforced rather than repaired: a created
 * participant must be the target of the next message, a destroyed one must
 * appear in the next message involving it, deactivating with nothing active
 * is an error, and branch keywords must match their block.
 */

import { DiagramError, type WarningSink } from "../errors.js";
import { LimitCounter, limitError, type DiagramLimits } from "../limits.js";
import type { Participant, Rgba, RichText, SeqArrow, SeqBox, SeqEvent, SequenceModel } from "../model.js";
import { decodeLabel, isAllowedLink, shiftRuns } from "../rich-text.js";
import { parseColor } from "../style.js";
import { checkHeaderRest, LineCursor, parseAccStatement, splitStatements, type Statement } from "./lines.js";
import type { Preprocessed } from "./preprocess.js";
import { Scanner } from "./scanner.js";

export interface SequenceResult {
	seq: SequenceModel;
	title?: string;
	accTitle?: string;
	accDescr?: string;
}

type ArrowSpec = SeqArrow & { token: string };

/**
 * Arrow tokens, longest first. The half-arrow spellings are Mermaid v12's
 * lexer rules verbatim (sequenceDiagram.jison): `-|\` / `-|/` are solid half
 * heads, `-\\` / `-//` stick halves, the `/|-`, `\|-`, `//-`, `\\-` forms
 * put the head at the start, and doubling the dash makes any of them dotted.
 */
export const SEQUENCE_ARROWS: readonly ArrowSpec[] = (() => {
	const a = (token: string, line: SeqArrow["line"], start: SeqArrow["start"], end: SeqArrow["end"], half = false): ArrowSpec =>
		half ? { token, line, start, end, half: true } : { token, line, start, end };
	const list: ArrowSpec[] = [
		a("<<-->>", "dotted", "filled", "filled"),
		a("<<->>", "solid", "filled", "filled"),
		a("-->>", "dotted", "none", "filled"),
		a("--|\\", "dotted", "none", "open", true),
		a("--|/", "dotted", "none", "open", true),
		a("--\\\\", "dotted", "none", "open", true),
		a("--//", "dotted", "none", "open", true),
		a("/|--", "dotted", "open", "none", true),
		a("\\|--", "dotted", "open", "none", true),
		a("//--", "dotted", "open", "none", true),
		a("\\\\--", "dotted", "open", "none", true),
		a("->>", "solid", "none", "filled"),
		a("-->", "dotted", "none", "none"),
		a("--x", "dotted", "none", "cross"),
		a("--)", "dotted", "none", "open"),
		a("-|\\", "solid", "none", "open", true),
		a("-|/", "solid", "none", "open", true),
		a("-\\\\", "solid", "none", "open", true),
		a("-//", "solid", "none", "open", true),
		a("/|-", "solid", "open", "none", true),
		a("\\|-", "solid", "open", "none", true),
		a("//-", "solid", "open", "none", true),
		a("\\\\-", "solid", "open", "none", true),
		a("->", "solid", "none", "none"),
		a("-x", "solid", "none", "cross"),
		a("-)", "solid", "none", "open"),
	];
	return list.sort((x, y) => y.token.length - x.token.length);
})();

const PARTICIPANT_TYPES: ReadonlySet<Participant["type"]> = new Set([
	"participant",
	"actor",
	"boundary",
	"control",
	"entity",
	"database",
	"collections",
	"queue",
]);

const BLOCK_KINDS: ReadonlySet<string> = new Set(["loop", "alt", "opt", "par", "critical", "break"]);
const BRANCH_OF: Readonly<Record<"else" | "and" | "option", string>> = { else: "alt", and: "par", option: "critical" };

/** Characters that end a participant id (spec §9.6: `[^\s:,;+\-<>()|\\/]+`). */
const ID_STOP = new Set([" ", "\t", ":", ",", ";", "+", "-", "<", ">", "(", ")", "|", "\\", "/"]);

interface OpenBlock {
	kind: string;
	line: number;
}

/** "1", "2.5", "10.25": hundredths kept exact by working in integers. */
function formatNumber(hundredths: number): string {
	const whole = Math.trunc(hundredths / 100);
	const frac = Math.abs(hundredths % 100);
	if (frac === 0) return String(whole);
	return `${whole}.${String(frac).padStart(2, "0").replace(/0$/, "")}`;
}

function parseHundredths(s: string): number | null {
	const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(s);
	if (!m) return null;
	return Number(m[1]) * 100 + (m[2] ? Number(m[2].padEnd(2, "0")) : 0);
}

/** The message label as drawn: autonumber prefix plus label, runs shifted by the prefix. */
export function numberedLabel(ev: Extract<SeqEvent, { t: "msg" }>): RichText {
	if (ev.number === undefined) return ev.label;
	const prefix = `${ev.number}. `;
	const out: RichText = { text: prefix + ev.label.text };
	const runs = shiftRuns(ev.label.runs, prefix.length);
	if (runs) out.runs = runs;
	if (ev.label.link) out.link = ev.label.link;
	return out;
}

/**
 * Offset of the first character that makes `s` invalid JSON (null if it is
 * valid). Iterative over a small explicit stack, so hostile nesting can't
 * recurse; inputs are capped at 1 KB by the caller anyway.
 */
export function jsonErrorOffset(s: string): number | null {
	let i = 0;
	const ws = () => {
		while (i < s.length && " \t\n\r".includes(s[i])) i++;
	};
	const stack: Array<"{" | "["> = [];
	// States: "value" expects a value; "after" expects , or a closer; "key" expects a string key (or } right after {).
	let state: "value" | "after" | "key" | "keyOrClose" | "valueOrClose" = "value";
	for (;;) {
		ws();
		if (state === "value" || state === "valueOrClose") {
			if (state === "valueOrClose" && s[i] === "]") {
				stack.pop();
				i++;
				state = "after";
			} else if (s[i] === "{") {
				stack.push("{");
				i++;
				state = "keyOrClose";
				continue;
			} else if (s[i] === "[") {
				stack.push("[");
				i++;
				state = "valueOrClose";
				continue;
			} else if (s[i] === '"') {
				const end = scanString(s, i);
				if (end < 0) return s.length;
				i = end;
				state = "after";
			} else {
				const m = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(s.slice(i));
				if (!m) return i;
				i += m[0].length;
				state = "after";
			}
		} else if (state === "key" || state === "keyOrClose") {
			if (state === "keyOrClose" && s[i] === "}") {
				stack.pop();
				i++;
				state = "after";
			} else {
				if (s[i] !== '"') return i;
				const end = scanString(s, i);
				if (end < 0) return s.length;
				i = end;
				ws();
				if (s[i] !== ":") return i;
				i++;
				state = "value";
				continue;
			}
		}
		// state === "after"
		ws();
		const top = stack[stack.length - 1];
		if (!top) return i < s.length ? i : null;
		if (s[i] === ",") {
			i++;
			state = top === "{" ? "key" : "value";
		} else if ((top === "{" && s[i] === "}") || (top === "[" && s[i] === "]")) {
			stack.pop();
			i++;
			state = "after";
			if (!stack.length) {
				ws();
				return i < s.length ? i : null;
			}
		} else return i;
	}
}

/** End offset (exclusive) of the JSON string starting at `i`, or -1 when it never closes. */
function scanString(s: string, i: number): number {
	let q = i + 1;
	while (q < s.length) {
		if (s[q] === "\\") q += 2;
		else if (s[q] === '"') return q + 1;
		else q++;
	}
	return -1;
}

export class SequenceParser {
	private readonly s: Scanner;
	private readonly counter: LimitCounter;
	private readonly byId = new Map<string, Participant>();
	private readonly participants: Participant[] = [];
	private readonly boxes: SeqBox[] = [];
	private readonly events: SeqEvent[] = [];
	private readonly blocks: OpenBlock[] = [];
	private box: { index: number; line: number } | null = null;
	private readonly active = new Map<string, number>();
	/** Participants named by any event so far (create may not reuse them). */
	private readonly used = new Set<string>();
	private numbering: { on: boolean; next: number; step: number } = { on: false, next: 100, step: 100 };
	private autonumberUsed = false;
	private pendingCreate: { id: string; line: number } | null = null;
	private readonly pendingDestroy = new Map<string, number>();
	private readonly destroyed = new Map<string, number>();
	private readonly linked = new Set<string>();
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

	parse(): SequenceResult {
		checkHeaderRest(this.s, this.pre);
		const statements = splitStatements(this.pre, true);
		for (let i = 1; i < statements.length; i++) {
			const st = statements[i];
			const c = LineCursor.of(this.s, st);
			if (c.eol()) continue;
			i = this.statement(c, statements, i);
		}
		this.finish();
		if (this.participants.length === 0) throw new DiagramError({ code: "EMPTY_DIAGRAM", message: "The sequence diagram has no participants or messages." });
		const seq: SequenceModel = {
			participants: this.participants,
			boxes: this.boxes,
			events: this.events,
			autonumberUsed: this.autonumberUsed,
		};
		const out: SequenceResult = { seq };
		if (this.title !== undefined) out.title = this.title;
		if (this.accTitle !== undefined) out.accTitle = this.accTitle;
		if (this.accDescr !== undefined) out.accDescr = this.accDescr;
		return out;
	}

	// -----------------------------------------------------------------------
	// Statements
	// -----------------------------------------------------------------------

	private statement(c: LineCursor, statements: readonly Statement[], i: number): number {
		const word = c.word();
		const kw = word.toLowerCase();
		const isKw = (k: string) => kw === k && c.isWord(word);
		if (this.box && !isKw("participant") && !isKw("actor") && !isKw("end")) {
			throw c.errorMsg(`Line ${c.no}: a box only holds participant and actor declarations (box opened on line ${this.box.line}).`);
		}
		if (kw === "title" && (c.isWord(word) || c.peek(word.length) === ":")) {
			const rest = c.text.slice(c.pos + word.length).replace(/^[ \t]*:?/, "").trim();
			this.title = rest;
			return i;
		}
		const acc = parseAccStatement(c, statements, i, this.limits);
		if (acc) {
			if (acc.accTitle !== undefined) this.accTitle = acc.accTitle;
			if (acc.accDescr !== undefined) this.accDescr = acc.accDescr;
			return acc.consumed;
		}
		if (isKw("participant") || isKw("actor")) {
			c.eat(word);
			this.declare(c, kw as "participant" | "actor", false);
			return i;
		}
		if (isKw("create")) {
			c.eat(word);
			const w2 = c.word();
			const k2 = w2.toLowerCase();
			if ((k2 !== "participant" && k2 !== "actor") || !c.isWord(w2)) throw c.error(["'participant'", "'actor'"]);
			c.eat(w2);
			this.declare(c, k2 as "participant" | "actor", true);
			return i;
		}
		if (isKw("destroy")) {
			c.eat(word);
			const id = this.readId(c);
			this.expectEnd(c);
			this.ensure(id, c.no);
			this.addEvent({ t: "destroy", who: id, line: c.no });
			this.pendingDestroy.set(id, c.no);
			return i;
		}
		if (isKw("box")) {
			this.openBox(c, word);
			return i;
		}
		if (isKw("end")) {
			c.eat(word);
			this.expectEnd(c);
			this.closeBlock(c);
			return i;
		}
		if (BLOCK_KINDS.has(kw) && c.isWord(word)) {
			c.eat(word);
			this.openBlock(c, kw as Extract<SeqEvent, { t: "block" }>["kind"], c.rest().trim());
			return i;
		}
		if (kw === "par_over" && c.isWord(word)) {
			c.eat(word);
			this.openBlock(c, "par", c.rest().trim());
			return i;
		}
		if (isKw("rect")) {
			c.eat(word);
			const colorText = c.rest().trim();
			const color = this.parseBoxColor(colorText);
			if (!color || color.rest.trim()) throw c.errorMsg(`Line ${c.no}: rect needs a color, like rect rgb(200, 220, 255).`);
			this.openBlock(c, "rect", "", color.color);
			return i;
		}
		if ((kw === "else" || kw === "and" || kw === "option") && c.isWord(word)) {
			c.eat(word);
			this.branch(c, kw, c.rest().trim());
			return i;
		}
		if (isKw("activate") || isKw("deactivate")) {
			c.eat(word);
			const id = this.readId(c);
			this.expectEnd(c);
			this.ensure(id, c.no);
			if (kw === "activate") this.active.set(id, (this.active.get(id) ?? 0) + 1);
			else this.deactivate(id, c);
			this.addEvent({ t: kw as "activate" | "deactivate", who: id, line: c.no });
			return i;
		}
		if (isKw("note")) {
			c.eat(word);
			this.note(c);
			return i;
		}
		if (isKw("autonumber")) {
			c.eat(word);
			this.autonumber(c);
			return i;
		}
		if ((kw === "link" || kw === "links") && c.isWord(word)) {
			c.eat(word);
			this.link(c, kw);
			return i;
		}
		if ((kw === "properties" || kw === "details") && c.isWord(word)) {
			this.warnings.add("UNSUPPORTED_STATEMENT", { example: c.trimmed().slice(0, 60), line: c.no });
			return i;
		}
		this.message(c);
		return i;
	}

	private finish(): void {
		if (this.box) {
			throw this.s.errorMsg(
				`Line ${this.pre.lines.length} (end of input): box opened on line ${this.box.line} was never closed with 'end'.`,
				this.pre.text.length,
			);
		}
		const open = this.blocks[this.blocks.length - 1];
		if (open) {
			throw this.s.errorMsg(
				`Line ${this.pre.lines.length} (end of input): '${open.kind}' opened on line ${open.line} was never closed with 'end'.`,
				this.pre.text.length,
			);
		}
		if (this.pendingCreate) {
			throw this.s.errorMsg(
				`Line ${this.pendingCreate.line}: '${this.pendingCreate.id}' is created here but no message targets it afterwards. Mermaid needs the next message to go to the created participant.`,
				this.pre.text.length,
			);
		}
		for (const [id, line] of this.pendingDestroy) {
			throw this.s.errorMsg(
				`Line ${line}: '${id}' is destroyed here but no later message involves it. Mermaid needs the next message to or from it.`,
				this.pre.text.length,
			);
		}
	}

	// -----------------------------------------------------------------------
	// Participants
	// -----------------------------------------------------------------------

	private readId(c: LineCursor): string {
		const start = c.pos;
		while (!c.eol()) {
			const ch = c.peek();
			if (ID_STOP.has(ch)) break;
			if (ch === "@" && c.peek(1) === "{") break;
			c.pos++;
		}
		const id = c.text.slice(start, c.pos);
		if (!id) throw c.error(["a participant id"], start);
		return id;
	}

	private expectEnd(c: LineCursor): void {
		c.ws();
		if (!c.eol()) throw c.error(["end of line"]);
	}

	private label(raw: string, line: number, what: string, example?: string): RichText {
		return decodeLabel(raw, {
			source: "mermaid",
			maxLength: this.limits.MAX_NODE_LABEL,
			line,
			what,
			example,
			warnings: this.warnings,
			limits: this.limits,
		});
	}

	/** The participant with `id`, created (and reserved) on first mention. */
	private ensure(id: string, line: number, type: Participant["type"] = "participant"): Participant {
		const existing = this.byId.get(id);
		if (existing) return existing;
		this.counter.reserve("participants", 1, line);
		const p: Participant = { id, label: { text: id }, type, line };
		this.byId.set(id, p);
		this.participants.push(p);
		if (this.box) {
			p.box = this.box.index;
			this.boxes[this.box.index].participants.push(id);
		}
		return p;
	}

	private declare(c: LineCursor, keyword: "participant" | "actor", create: boolean): void {
		const id = this.readId(c);
		let type: Participant["type"] = keyword;
		let alias: string | undefined;
		if (c.startsWith("@{")) {
			const meta = this.readMeta(c);
			if (meta.type !== undefined) type = meta.type;
			alias = meta.alias;
		}
		c.ws();
		let label: string | undefined;
		if (c.isWord("as")) {
			c.eat("as");
			label = c.rest().trim();
			if (!label) throw c.error(["a label after 'as'"]);
		} else if (!c.eol()) {
			throw c.error(["'as'", "end of line"]);
		}
		if (create) {
			if (this.used.has(id)) {
				throw c.errorMsg(`Line ${c.no}: '${id}' already appears earlier, so it can't be created here. Declare it with create before its first message.`);
			}
			if (this.pendingCreate) {
				throw c.errorMsg(`Line ${c.no}: '${this.pendingCreate.id}' (created on line ${this.pendingCreate.line}) needs a message before another participant is created.`);
			}
		}
		const p = this.ensure(id, c.no, type);
		p.type = type;
		const shown = label ?? alias;
		if (shown !== undefined) p.label = this.label(shown, c.no, "participant label", id);
		if (create) {
			this.addEvent({ t: "create", who: id, line: c.no });
			p.createdAtEvent = this.events.length - 1;
			this.pendingCreate = { id, line: c.no };
			this.used.add(id);
		}
	}

	/** `@{ "type": "database", "alias": "DB" }`: JSON, at most PARTICIPANT_JSON_MAX_BYTES. */
	private readMeta(c: LineCursor): { type?: Participant["type"]; alias?: string } {
		const open = c.pos + 1;
		let depth = 0;
		let inStr = false;
		let q = open;
		for (; q < c.text.length; q++) {
			const ch = c.text[q];
			if (inStr) {
				if (ch === "\\") q++;
				else if (ch === '"') inStr = false;
				continue;
			}
			if (ch === '"') inStr = true;
			else if (ch === "{") depth++;
			else if (ch === "}") {
				depth--;
				if (depth === 0) break;
			}
		}
		if (q >= c.text.length) throw c.error(["'}' to close the participant data"], c.text.length);
		const body = c.text.slice(open, q + 1);
		if (new TextEncoder().encode(body).length > this.limits.PARTICIPANT_JSON_MAX_BYTES) {
			throw limitError(
				this.limits,
				"participantData",
				body.length,
				this.limits.PARTICIPANT_JSON_MAX_BYTES,
				`Line ${c.no}: participant data is over ${this.limits.PARTICIPANT_JSON_MAX_BYTES} bytes.`,
				c.no,
			);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(body);
		} catch (err) {
			// V8's message no longer carries a position, so find the offending character ourselves.
			const off = jsonErrorOffset(body);
			const at = Math.min(open + (off ?? 0), q);
			const column = this.s.lineCol(c.abs(at)).column;
			throw c.errorMsg(`Mermaid parse error on line ${c.no}, column ${column}: the participant data isn't valid JSON.`, at);
		}
		c.pos = q + 1;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw c.errorMsg(`Line ${c.no}: participant data must be a JSON object.`, open);
		const obj = parsed as Record<string, unknown>;
		const out: { type?: Participant["type"]; alias?: string } = {};
		for (const key of Object.keys(obj)) {
			const v = obj[key];
			if (key === "type") {
				if (typeof v !== "string" || !PARTICIPANT_TYPES.has(v as Participant["type"])) {
					throw c.errorMsg(`Line ${c.no}: participant type must be one of ${[...PARTICIPANT_TYPES].join(", ")}.`, open);
				}
				out.type = v as Participant["type"];
			} else if (key === "alias") {
				if (typeof v !== "string") throw c.errorMsg(`Line ${c.no}: participant alias must be a string.`, open);
				out.alias = v;
			} else {
				this.warnings.add("NODE_DATA_KEY_IGNORED", { example: key.slice(0, 40), line: c.no });
			}
		}
		return out;
	}

	// -----------------------------------------------------------------------
	// Boxes and blocks
	// -----------------------------------------------------------------------

	/** A leading color token: rgb()/rgba()/hsl()/hsla(), `transparent`, a CSS name, or (leniently) hex. */
	private parseBoxColor(text: string): { color: Rgba; rest: string } | null {
		const t = text.trimStart();
		const fn = /^(rgba?|hsla?)\(/i.exec(t);
		if (fn) {
			const close = t.indexOf(")");
			if (close < 0) return null;
			const color = parseColor(t.slice(0, close + 1));
			return color ? { color, rest: t.slice(close + 1) } : null;
		}
		const m = /^(#[0-9A-Fa-f]{3,8}|[A-Za-z]+)(?=\s|$)/.exec(t);
		if (!m) return null;
		if (m[1].toLowerCase() === "transparent") return { color: { r: 0, g: 0, b: 0, a: 0 }, rest: t.slice(m[1].length) };
		const color = parseColor(m[1]);
		return color ? { color, rest: t.slice(m[1].length) } : null;
	}

	private openBox(c: LineCursor, word: string): void {
		if (this.box) throw c.errorMsg(`Line ${c.no}: boxes can't be nested (box opened on line ${this.box.line}).`);
		if (this.blocks.length) throw c.errorMsg(`Line ${c.no}: a box can't go inside '${this.blocks[this.blocks.length - 1].kind}'.`);
		c.eat(word);
		const rest = c.rest();
		const color = this.parseBoxColor(rest);
		const labelText = (color ? color.rest : rest).trim();
		const box: SeqBox = { participants: [], line: c.no };
		if (color) box.color = color.color;
		if (labelText) box.label = this.label(labelText, c.no, "box label").text;
		this.boxes.push(box);
		this.box = { index: this.boxes.length - 1, line: c.no };
	}

	private openBlock(c: LineCursor, kind: Extract<SeqEvent, { t: "block" }>["kind"], labelRaw: string, color?: Rgba): void {
		if (this.box) throw c.errorMsg(`Line ${c.no}: '${kind}' can't go inside a box; boxes only hold participant declarations.`);
		const depth = this.blocks.length + 1;
		if (depth > this.limits.MAX_BLOCK_DEPTH) {
			throw limitError(
				this.limits,
				"blockDepth",
				depth,
				this.limits.MAX_BLOCK_DEPTH,
				`Line ${c.no}: blocks are nested ${depth} deep; the limit is ${this.limits.MAX_BLOCK_DEPTH}.`,
				c.no,
			);
		}
		const label = labelRaw ? this.label(labelRaw, c.no, `${kind} label`).text : "";
		const ev: Extract<SeqEvent, { t: "block" }> = { t: "block", kind, label, line: c.no };
		if (color) ev.color = color;
		this.addEvent(ev);
		this.blocks.push({ kind, line: c.no });
	}

	private branch(c: LineCursor, kind: "else" | "and" | "option", labelRaw: string): void {
		const top = this.blocks[this.blocks.length - 1];
		const want = BRANCH_OF[kind];
		if (!top || top.kind !== want) {
			const where = top ? `inside '${top.kind}' (opened on line ${top.line})` : "outside any block";
			throw c.errorMsg(`Line ${c.no}: '${kind}' only works inside '${want}', but it is ${where}.`);
		}
		const label = labelRaw ? this.label(labelRaw, c.no, `${kind} label`).text : "";
		this.addEvent({ t: "branch", kind, label, line: c.no });
	}

	private closeBlock(c: LineCursor): void {
		if (this.box) {
			this.box = null;
			return;
		}
		if (!this.blocks.length) throw c.errorMsg(`Line ${c.no}: 'end' without an open block or box.`);
		this.blocks.pop();
		this.addEvent({ t: "end", line: c.no });
	}

	// -----------------------------------------------------------------------
	// Events
	// -----------------------------------------------------------------------

	private addEvent(ev: SeqEvent): void {
		this.counter.reserve("events", 1, ev.line);
		this.events.push(ev);
	}

	private deactivate(id: string, c: LineCursor): void {
		const n = this.active.get(id) ?? 0;
		if (n <= 0) throw c.errorMsg(`Line ${c.no}: '${id}' is deactivated here but isn't active.`);
		this.active.set(id, n - 1);
	}

	private note(c: LineCursor): void {
		let placement: "left" | "right" | "over";
		const w = c.word().toLowerCase();
		if ((w === "left" || w === "right") && c.isWord(c.word())) {
			c.eat(c.word());
			if (!c.isWord("of", true)) throw c.error(["'of'"]);
			c.eat("of");
			placement = w;
		} else if (w === "over" && c.isWord(c.word())) {
			c.eat(c.word());
			placement = "over";
		} else {
			throw c.error(["'left of'", "'right of'", "'over'"]);
		}
		const on: string[] = [this.readId(c)];
		c.ws();
		while (c.peek() === ",") {
			c.pos++;
			c.ws();
			on.push(this.readId(c));
			c.ws();
		}
		if (placement !== "over" && on.length > 1) throw c.errorMsg(`Line ${c.no}: 'Note ${placement} of' takes one participant.`);
		if (on.length > 2) throw c.errorMsg(`Line ${c.no}: 'Note over' takes one or two participants, not ${on.length}.`);
		if (c.peek() !== ":") throw c.error(["':'"]);
		c.pos++;
		const text = this.label(c.rest().trim(), c.no, "note");
		for (const id of on) {
			this.ensure(id, c.no);
			this.touch(id, c);
		}
		this.addEvent({ t: "note", placement, on, text, line: c.no });
	}

	private autonumber(c: LineCursor): void {
		const rest = c.rest().trim();
		this.autonumberUsed = true;
		if (rest.toLowerCase() === "off") {
			this.numbering.on = false;
			return;
		}
		const parts = rest ? rest.split(/[ \t]+/) : [];
		if (parts.length > 2) throw c.errorMsg(`Line ${c.no}: autonumber takes at most a start and a step, like autonumber 10 5.`);
		const start = parts[0] !== undefined ? parseHundredths(parts[0]) : 100;
		const step = parts[1] !== undefined ? parseHundredths(parts[1]) : 100;
		if (start === null || step === null) {
			throw c.errorMsg(`Line ${c.no}: autonumber start and step must be numbers with at most two decimals, like autonumber 1.5 0.25.`);
		}
		this.numbering = { on: true, next: start, step };
	}

	private link(c: LineCursor, kw: "link" | "links"): void {
		const id = this.readId(c);
		c.ws();
		if (c.peek() !== ":") throw c.error(["':'"]);
		c.pos++;
		const body = c.rest().trim();
		this.ensure(id, c.no);
		const urls: string[] = [];
		if (kw === "link") {
			const at = body.lastIndexOf("@");
			if (at < 0) throw c.errorMsg(`Line ${c.no}: link needs 'Label @ url'.`);
			urls.push(body.slice(at + 1).trim());
		} else {
			let parsed: unknown;
			try {
				parsed = body.length <= this.limits.PARTICIPANT_JSON_MAX_BYTES ? JSON.parse(body) : null;
			} catch (_e) {
				parsed = null;
			}
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw c.errorMsg(`Line ${c.no}: links needs a JSON object like {"Docs": "https://…"}.`);
			for (const v of Object.values(parsed as Record<string, unknown>)) if (typeof v === "string") urls.push(v.trim());
		}
		const p = this.byId.get(id) as Participant;
		for (const url of urls) {
			const http = /^https?:\/\/\S+$/i.test(url);
			if (!http) {
				if (!isAllowedLink(url)) this.warnings.add("LINK_REJECTED", { example: id, line: c.no });
				else this.warnings.add("INTERACTION_IGNORED", { example: `${kw} ${id}`, line: c.no });
				continue;
			}
			if (this.linked.has(id)) {
				this.warnings.add("INTERACTION_IGNORED", { example: `${kw} ${id}`, line: c.no });
				continue;
			}
			this.linked.add(id);
			p.link = url;
			p.label = { ...p.label, link: url };
		}
	}

	/** Records a participant's use by an event, enforcing the destroy rule. */
	private touch(id: string, c: LineCursor): void {
		const gone = this.destroyed.get(id);
		if (gone !== undefined) throw c.errorMsg(`Line ${c.no}: '${id}' was destroyed on line ${gone}, so it can't appear here.`);
		this.used.add(id);
	}

	private readArrow(c: LineCursor): ArrowSpec {
		for (const a of SEQUENCE_ARROWS) if (c.startsWith(a.token)) return a;
		throw c.error(["an arrow (->>, -->>, ->, -->, -x, --x, -), --), <<->>, …)"]);
	}

	private message(c: LineCursor): void {
		const from = this.readId(c);
		c.ws();
		let centralFrom = false;
		let centralTo = false;
		if (c.startsWith("()")) {
			centralFrom = true;
			c.pos += 2;
			c.ws();
		}
		const arrow = this.readArrow(c);
		c.pos += arrow.token.length;
		c.ws();
		let activate: "+" | "-" | undefined;
		for (let k = 0; k < 2; k++) {
			if (!activate && (c.peek() === "+" || c.peek() === "-")) {
				activate = c.peek() as "+" | "-";
				c.pos++;
				c.ws();
			} else if (!centralTo && c.startsWith("()")) {
				centralTo = true;
				c.pos += 2;
				c.ws();
			}
		}
		const to = this.readId(c);
		c.ws();
		let raw = "";
		if (c.peek() === ":") {
			c.pos++;
			raw = c.rest().trim();
		} else if (!c.eol()) {
			throw c.error(["':'", "end of line"]);
		} else {
			this.warnings.add("MESSAGE_WITHOUT_TEXT", { example: `${from} → ${to}`, line: c.no });
		}

		if (this.pendingCreate && to !== this.pendingCreate.id) {
			throw c.errorMsg(
				`Line ${c.no}: '${this.pendingCreate.id}' was created on line ${this.pendingCreate.line}, so this message must go to it (Mermaid's rule for create).`,
			);
		}
		this.ensure(from, c.no);
		this.ensure(to, c.no);
		this.touch(from, c);
		this.touch(to, c);
		if (this.pendingCreate && to === this.pendingCreate.id) this.pendingCreate = null;
		if (arrow.half) this.warnings.add("ARROWHEAD_APPROXIMATED", { example: arrow.token, line: c.no });
		if (centralTo) this.warnings.add("ARROWHEAD_APPROXIMATED", { example: "central connection at the end", line: c.no });

		if (activate === "+") this.active.set(to, (this.active.get(to) ?? 0) + 1);
		else if (activate === "-") this.deactivate(from, c);

		const label = this.label(raw, c.no, "message", `${from} → ${to}`);
		const arrowOnly: SeqArrow = { line: arrow.line, start: arrow.start, end: arrow.end };
		if (arrow.half) arrowOnly.half = true;
		const ev: Extract<SeqEvent, { t: "msg" }> = { t: "msg", from, to, arrow: arrowOnly, label, line: c.no };
		if (activate) ev.activate = activate;
		if (centralFrom) ev.centralFrom = true;
		if (centralTo) ev.centralTo = true;
		if (this.numbering.on) {
			ev.number = formatNumber(this.numbering.next);
			this.numbering.next += this.numbering.step;
		}
		this.addEvent(ev);
		const index = this.events.length - 1;
		for (const id of from === to ? [from] : [from, to]) {
			const line = this.pendingDestroy.get(id);
			if (line === undefined) continue;
			this.pendingDestroy.delete(id);
			(this.byId.get(id) as Participant).destroyedAtEvent = index;
			this.destroyed.set(id, line);
		}
		// Any other destroy still pending must be resolved by this message (Mermaid's rule).
		for (const [id, line] of this.pendingDestroy) {
			throw c.errorMsg(`Line ${c.no}: '${id}' was destroyed on line ${line}, so this message must involve it (Mermaid's rule for destroy).`);
		}
	}
}

export function parseSequence(pre: Preprocessed, limits: DiagramLimits, warnings: WarningSink): SequenceResult {
	return new SequenceParser(pre, limits, warnings).parse();
}
