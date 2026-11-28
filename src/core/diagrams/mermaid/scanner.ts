/**
 * A small character scanner over preprocessed Mermaid text, with line/column
 * positions for errors, quoted and markdown string reading, and an explicit
 * bracket stack (no recursion, no backtracking regexes), so every scan is
 * linear in the input.
 */

import { DiagramError, describeFound, parseError } from "../errors.js";
import type { Preprocessed } from "./preprocess.js";

export interface LineCol {
	line: number;
	column: number;
}

export class Scanner {
	readonly text: string;
	pos: number;
	private readonly lineStarts: number[];
	private readonly original: string[];

	constructor(pre: Pick<Preprocessed, "text" | "lineStarts" | "original">, start = 0) {
		this.text = pre.text;
		this.lineStarts = pre.lineStarts;
		this.original = pre.original;
		this.pos = start;
	}

	eof(p = this.pos): boolean {
		return p >= this.text.length;
	}

	peek(offset = 0): string {
		return this.text[this.pos + offset] ?? "";
	}

	startsWith(s: string, p = this.pos): boolean {
		return this.text.startsWith(s, p);
	}

	/** At a newline or the end of input. */
	atEol(p = this.pos): boolean {
		return p >= this.text.length || this.text[p] === "\n";
	}

	/** At a statement end: newline, `;` or end of input. */
	atStatementEnd(p = this.pos): boolean {
		return this.atEol(p) || this.text[p] === ";";
	}

	skipInlineSpace(): void {
		while (this.pos < this.text.length) {
			const c = this.text[this.pos];
			if (c === " " || c === "\t") this.pos++;
			else break;
		}
	}

	/** Skips whitespace, newlines and (optionally) `;` statement separators. */
	skipBlank(semicolons = true): void {
		while (this.pos < this.text.length) {
			const c = this.text[this.pos];
			if (c === " " || c === "\t" || c === "\n" || (semicolons && c === ";")) this.pos++;
			else break;
		}
	}

	lineCol(p = this.pos): LineCol {
		let lo = 0;
		let hi = this.lineStarts.length - 1;
		while (lo < hi) {
			const mid = (lo + hi + 1) >> 1;
			if (this.lineStarts[mid] <= p) lo = mid;
			else hi = mid - 1;
		}
		return { line: lo + 1, column: p - this.lineStarts[lo] + 1 };
	}

	lineOf(p = this.pos): number {
		return this.lineCol(p).line;
	}

	sourceLine(line: number): string {
		return this.original[line - 1] ?? "";
	}

	/** Index of the end of the current line (the "\n" or the end of input). */
	lineEnd(p = this.pos): number {
		const nl = this.text.indexOf("\n", p);
		return nl < 0 ? this.text.length : nl;
	}

	/** Reads `[A-Za-z]+` at pos without consuming. */
	peekWord(p = this.pos): string {
		let q = p;
		while (q < this.text.length && /[A-Za-z]/.test(this.text[q])) q++;
		return this.text.slice(p, q);
	}

	found(p = this.pos): string {
		if (p >= this.text.length) return describeFound(undefined, "eof");
		if (this.text[p] === "\n") return describeFound(undefined, "eol");
		const cp = this.text.codePointAt(p) ?? 0;
		return describeFound(String.fromCodePoint(cp), "char");
	}

	error(expected: string[], p = this.pos, message?: string): DiagramError {
		const { line, column } = this.lineCol(p);
		return parseError({ line, column, sourceLine: this.sourceLine(line), expected, found: this.found(p), message });
	}

	/** An error with a custom message (still carrying line, column and snippet). */
	errorMsg(message: string, p = this.pos): DiagramError {
		const { line, column } = this.lineCol(p);
		return parseError({ line, column, sourceLine: this.sourceLine(line), message });
	}

	/**
	 * Reads a `"…"` string at pos (Mermaid has no backslash escapes) or a
	 * markdown string `"`…`"`, which may span lines. Returns the body.
	 */
	readQuoted(): { body: string; markdown: boolean; start: number } {
		const start = this.pos;
		if (this.text[this.pos] !== '"') throw this.error(["'\"'"]);
		if (this.text[this.pos + 1] === "`") {
			const close = this.text.indexOf('`"', this.pos + 2);
			if (close < 0) throw this.error(["'`\"' to close the markdown string"], this.text.length);
			const body = this.text.slice(this.pos + 2, close);
			this.pos = close + 2;
			return { body, markdown: true, start };
		}
		let q = this.pos + 1;
		while (q < this.text.length && this.text[q] !== '"' && this.text[q] !== "\n") q++;
		if (q >= this.text.length || this.text[q] === "\n") throw this.error(["'\"'"], q);
		const body = this.text.slice(this.pos + 1, q);
		this.pos = q + 1;
		return { body, markdown: false, start };
	}

	/** Position just after the quoted string starting at `p` (same rules as readQuoted), or -1 if unclosed. */
	skipQuotedFrom(p: number): number {
		if (this.text[p + 1] === "`") {
			const close = this.text.indexOf('`"', p + 2);
			return close < 0 ? -1 : close + 2;
		}
		let q = p + 1;
		while (q < this.text.length && this.text[q] !== '"' && this.text[q] !== "\n") q++;
		return q < this.text.length && this.text[q] === '"' ? q + 1 : -1;
	}

	/**
	 * Finds the end of delimited text starting at pos: the first position where
	 * the bracket stack is empty and one of `closers` starts. Closers inside
	 * quoted strings are ignored; unmatched closing brackets are plain text
	 * (more lenient than Mermaid). Stops at the end of the line unless a
	 * markdown string carries over.
	 * Returns the closer index and position, or null at end of line.
	 */
	findCloser(closers: readonly string[]): { index: number; at: number } | null {
		const stack: string[] = [];
		let p = this.pos;
		while (p < this.text.length) {
			const c = this.text[p];
			if (c === "\n") return null;
			if (c === '"') {
				const after = this.skipQuotedFrom(p);
				if (after < 0) return null;
				p = after;
				continue;
			}
			if (stack.length === 0) {
				for (let i = 0; i < closers.length; i++) {
					if (this.text.startsWith(closers[i], p)) return { index: i, at: p };
				}
			}
			if (c === "(" || c === "[" || c === "{") stack.push(c);
			else if (stack.length > 0) {
				const top = stack[stack.length - 1];
				if ((c === ")" && top === "(") || (c === "]" && top === "[") || (c === "}" && top === "{")) stack.pop();
			}
			p++;
		}
		return null;
	}

	/** Reads to the end of the statement (newline or `;` outside quotes and parentheses). */
	readStatementRest(): string {
		const start = this.pos;
		let depth = 0;
		while (this.pos < this.text.length) {
			const c = this.text[this.pos];
			if (c === "\n") break;
			if (c === '"') {
				const after = this.skipQuotedFrom(this.pos);
				if (after < 0) {
					this.pos = this.lineEnd();
					break;
				}
				this.pos = after;
				continue;
			}
			if (c === "(") depth++;
			else if (c === ")") depth = Math.max(0, depth - 1);
			else if (c === ";" && depth === 0) break;
			this.pos++;
		}
		return this.text.slice(start, this.pos);
	}

	/** Reads to the end of the line, consuming it (not the newline). */
	readLineRest(): string {
		const end = this.lineEnd();
		const s = this.text.slice(this.pos, end);
		this.pos = end;
		return s;
	}
}
