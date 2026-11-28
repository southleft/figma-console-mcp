/**
 * Line-oriented helpers shared by the sequence, gantt and architecture
 * parsers: a cursor over one statement whose errors point into the whole
 * document, statement splitting on `;` that leaves entity codes like `#59;`
 * alone, and the accessibility statements every type accepts.
 */

import type { DiagramError } from "../errors.js";
import type { DiagramLimits } from "../limits.js";
import type { Preprocessed } from "./preprocess.js";
import type { Scanner } from "./scanner.js";

/** One statement: its text, where it starts in the cleaned source, and its 1-based line. */
export interface Statement {
	text: string;
	start: number;
	line: number;
	/** 0-based index into pre.lines. */
	lineIndex: number;
}

const ENTITY_AT = /#(\d{1,7}|[A-Za-z][A-Za-z0-9]{0,31});/y;

/**
 * Splits each line after the header into statements. With `semicolons`,
 * a `;` separates statements unless it closes an entity code (`#59;` is how
 * Mermaid writes a literal semicolon), so the entity survives for the label
 * decoder.
 */
export function splitStatements(pre: Preprocessed, semicolons: boolean): Statement[] {
	const out: Statement[] = [];
	const headerIdx = pre.headerLine - 1;
	for (let i = headerIdx; i < pre.lines.length; i++) {
		const line = pre.lines[i];
		let from = i === headerIdx ? pre.headerEnd - pre.lineStarts[i] : 0;
		if (!semicolons) {
			out.push({ text: line.slice(from), start: pre.lineStarts[i] + from, line: i + 1, lineIndex: i });
			continue;
		}
		let p = from;
		while (p < line.length) {
			const c = line[p];
			if (c === "#") {
				ENTITY_AT.lastIndex = p;
				if (ENTITY_AT.test(line)) {
					p = ENTITY_AT.lastIndex;
					continue;
				}
			}
			if (c === ";") {
				out.push({ text: line.slice(from, p), start: pre.lineStarts[i] + from, line: i + 1, lineIndex: i });
				from = p + 1;
			}
			p++;
		}
		out.push({ text: line.slice(from), start: pre.lineStarts[i] + from, line: i + 1, lineIndex: i });
	}
	return out;
}

/** A cursor over one statement; positions in errors are absolute in the document. */
export class LineCursor {
	pos = 0;

	constructor(
		readonly s: Scanner,
		readonly text: string,
		readonly start: number,
		readonly no: number,
	) {
		this.ws();
	}

	static of(s: Scanner, st: Statement): LineCursor {
		return new LineCursor(s, st.text, st.start, st.line);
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

	/** `[A-Za-z]+` at pos, not consumed. */
	word(): string {
		let q = this.pos;
		while (q < this.text.length && /[A-Za-z]/.test(this.text[q])) q++;
		return this.text.slice(this.pos, q);
	}

	/** True when `w` is at pos followed by whitespace or the end of the statement. */
	isWord(w: string, caseInsensitive = false): boolean {
		const here = this.text.slice(this.pos, this.pos + w.length);
		if (caseInsensitive ? here.toLowerCase() !== w.toLowerCase() : here !== w) return false;
		const after = this.text[this.pos + w.length];
		return after === undefined || after === " " || after === "\t";
	}

	/** Consumes `w` and the whitespace after it. */
	eat(w: string): void {
		this.pos += w.length;
		this.ws();
	}

	rest(): string {
		const r = this.text.slice(this.pos);
		this.pos = this.text.length;
		return r;
	}

	trimmed(): string {
		return this.text.trim();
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

export interface AccResult {
	accTitle?: string;
	accDescr?: string;
	/** Last statement index consumed (multi-line accDescr blocks). */
	consumed: number;
}

/**
 * `accTitle: …`, `accDescr: …` and `accDescr { … }` (which may span lines).
 * Returns null when the statement isn't one of them.
 */
export function parseAccStatement(c: LineCursor, statements: readonly Statement[], index: number, limits: DiagramLimits): AccResult | null {
	const w = c.word();
	const after = c.text.slice(c.pos);
	if (w === "accTitle" && /^accTitle[ \t]*:/.test(after)) {
		return { accTitle: after.slice(after.indexOf(":") + 1).trim().slice(0, limits.MAX_TITLE), consumed: index };
	}
	if (w !== "accDescr" || !/^accDescr[ \t]*[:{]/.test(after)) return null;
	const body = after.slice("accDescr".length).trimStart();
	if (body.startsWith(":")) return { accDescr: body.slice(1).trim().slice(0, limits.MAX_NODE_LABEL), consumed: index };
	const inner = body.slice(1);
	const close = inner.indexOf("}");
	if (close >= 0) return { accDescr: inner.slice(0, close).trim().slice(0, limits.MAX_NODE_LABEL), consumed: index };
	const parts: string[] = inner.trim() ? [inner.trim()] : [];
	for (let j = index + 1; j < statements.length; j++) {
		const t = statements[j].text;
		const k = t.indexOf("}");
		if (k >= 0) {
			const before = t.slice(0, k).trim();
			if (before) parts.push(before);
			return { accDescr: parts.join("\n").slice(0, limits.MAX_NODE_LABEL), consumed: j };
		}
		if (t.trim()) parts.push(t.trim());
	}
	throw c.errorMsg(`Line ${c.no}: accDescr { opened here was never closed with '}'.`);
}

/** The header line must carry nothing after the type token. */
export function checkHeaderRest(s: Scanner, pre: Preprocessed): void {
	const idx = pre.headerLine - 1;
	const rest = pre.lines[idx].slice(pre.headerEnd - pre.lineStarts[idx]);
	if (rest.trim()) {
		const p = pre.headerEnd + (rest.length - rest.trimStart().length);
		throw s.error(["end of line"], p);
	}
}
