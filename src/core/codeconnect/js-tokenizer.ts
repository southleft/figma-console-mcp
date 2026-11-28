/**
 * A small JavaScript/TypeScript tokenizer (spec §4.7), shared by the static
 * Code Connect scanner and the static template renderer.
 *
 * Regex-over-source scanning breaks on exactly the things templates are full
 * of: apostrophes in comments, `}` inside strings, nested template literals,
 * regex literals. Tokenizing first means comments never produce refs and string
 * contents never unbalance braces. This is deliberately not a parser; it only
 * answers "what are the tokens", with enough context to tell a regex from a
 * division and a template's closing `}` from a block's.
 */

import { LIMITS } from "./limits.js";

// Built from code points so the source never contains invisible separators.
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const NBSP = String.fromCharCode(0x00a0);
const BOM = String.fromCharCode(0xfeff);

export type TokenType =
	| "ident"
	| "keyword"
	| "string"
	| "number"
	| "punct"
	| "regex"
	| "template-start"
	| "template-middle"
	| "template-end"
	| "template-full"
	/** A whole JSX element, skipped as one opaque token (only with `jsx: true`). */
	| "jsx";

export interface Token {
	type: TokenType;
	/** Cooked text for strings and template chunks; source text otherwise. */
	value: string;
	start: number;
	end: number;
	/** 1-based line of the token's first character. */
	line: number;
}

export interface Comment {
	kind: "line" | "block";
	value: string;
	start: number;
	end: number;
	line: number;
}

export interface TokenizeOptions {
	maxTokens?: number;
	maxDepth?: number;
	/** Skip JSX elements (legacy .figma.tsx/.jsx parser files). */
	jsx?: boolean;
}

export interface TokenizeResult {
	/** Tokens up to the error, when there is one. */
	tokens: Token[];
	comments: Comment[];
	error?: { line: number; message: string };
}

export const KEYWORDS: ReadonlySet<string> = new Set([
	"await",
	"break",
	"case",
	"catch",
	"class",
	"const",
	"continue",
	"debugger",
	"default",
	"delete",
	"do",
	"else",
	"enum",
	"export",
	"extends",
	"false",
	"finally",
	"for",
	"function",
	"if",
	"import",
	"in",
	"instanceof",
	"let",
	"new",
	"null",
	"of",
	"return",
	"static",
	"super",
	"switch",
	"this",
	"throw",
	"true",
	"try",
	"typeof",
	"var",
	"void",
	"while",
	"with",
	"yield",
]);

// After these keywords an expression starts, so "/" begins a regex literal.
const REGEX_KEYWORDS: ReadonlySet<string> = new Set([
	"return",
	"typeof",
	"instanceof",
	"in",
	"of",
	"new",
	"delete",
	"void",
	"throw",
	"case",
	"do",
	"else",
	"yield",
	"await",
]);

const PUNCTUATORS = [
	">>>=",
	"...",
	"===",
	"!==",
	"**=",
	"<<=",
	">>=",
	">>>",
	"&&=",
	"||=",
	"??=",
	"=>",
	"==",
	"!=",
	"<=",
	">=",
	"&&",
	"||",
	"??",
	"?.",
	"++",
	"--",
	"+=",
	"-=",
	"*=",
	"/=",
	"%=",
	"&=",
	"|=",
	"^=",
	"**",
	"<<",
	">>",
	"{",
	"}",
	"(",
	")",
	"[",
	"]",
	";",
	",",
	"<",
	">",
	"+",
	"-",
	"*",
	"/",
	"%",
	"&",
	"|",
	"^",
	"!",
	"~",
	"?",
	":",
	"=",
	".",
	"@",
	"#",
];

const NUMBER_RE =
	/^(?:0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)n?/;

function isIdStart(c: string): boolean {
	return /[A-Za-z_$]/.test(c) || c.charCodeAt(0) > 0x7f;
}

function isIdPart(c: string): boolean {
	return /[A-Za-z0-9_$]/.test(c) || c.charCodeAt(0) > 0x7f;
}

function isLineBreak(c: string): boolean {
	return c === "\n" || c === "\r" || c === LS || c === PS;
}

/** Count line breaks in src[from, to), treating \r\n as one. */
function countLines(src: string, from: number, to: number): number {
	let lines = 0;
	for (let k = from; k < to; k++) {
		const c = src[k];
		if (c === "\n" || c === LS || c === PS) lines++;
		else if (c === "\r" && src[k + 1] !== "\n") lines++;
	}
	return lines;
}

class TokenizeError extends Error {
	constructor(
		message: string,
		readonly line: number,
	) {
		super(message);
	}
}

function utf8Length(s: string): number {
	let bytes = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		// Each half of a surrogate pair counts 2, so a pair totals its real 4 bytes.
		bytes += c < 0x80 ? 1 : c < 0x800 ? 2 : c >= 0xd800 && c <= 0xdfff ? 2 : 3;
	}
	return bytes;
}

/** Decode one escape sequence starting at src[j] === "\\". */
function readEscape(src: string, j: number): { text: string; next: number } {
	const c = src[j + 1];
	if (c === undefined) return { text: "\\", next: j + 1 };
	switch (c) {
		case "n":
			return { text: "\n", next: j + 2 };
		case "r":
			return { text: "\r", next: j + 2 };
		case "t":
			return { text: "\t", next: j + 2 };
		case "b":
			return { text: "\b", next: j + 2 };
		case "f":
			return { text: "\f", next: j + 2 };
		case "v":
			return { text: "\v", next: j + 2 };
		case "0":
			if (!/[0-9]/.test(src[j + 2] ?? "")) return { text: "\0", next: j + 2 };
			return { text: "0", next: j + 2 };
		case "x": {
			const hex = src.slice(j + 2, j + 4);
			if (/^[0-9a-fA-F]{2}$/.test(hex))
				return {
					text: String.fromCharCode(Number.parseInt(hex, 16)),
					next: j + 4,
				};
			return { text: "x", next: j + 2 };
		}
		case "u": {
			if (src[j + 2] === "{") {
				const close = src.indexOf("}", j + 3);
				const hex = close > 0 ? src.slice(j + 3, close) : "";
				if (
					/^[0-9a-fA-F]{1,6}$/.test(hex) &&
					Number.parseInt(hex, 16) <= 0x10ffff
				) {
					return {
						text: String.fromCodePoint(Number.parseInt(hex, 16)),
						next: close + 1,
					};
				}
				return { text: "u", next: j + 2 };
			}
			const hex = src.slice(j + 2, j + 6);
			if (/^[0-9a-fA-F]{4}$/.test(hex))
				return {
					text: String.fromCharCode(Number.parseInt(hex, 16)),
					next: j + 6,
				};
			return { text: "u", next: j + 2 };
		}
		case "\r":
			return { text: "", next: src[j + 2] === "\n" ? j + 3 : j + 2 };
		case "\n":
		case LS:
		case PS:
			return { text: "", next: j + 2 };
		default:
			return { text: c, next: j + 2 };
	}
}

/** Skip a balanced `{ … }` (JSX expression container); returns the index after it, or -1. */
function skipBraces(src: string, start: number): number {
	let depth = 0;
	for (let i = start; i < src.length; i++) {
		const c = src[i];
		if (c === "{") depth++;
		else if (c === "}") {
			depth--;
			if (depth === 0) return i + 1;
		} else if (c === '"' || c === "'") {
			let j = i + 1;
			while (j < src.length && src[j] !== c) {
				if (src[j] === "\\") j++;
				else if (isLineBreak(src[j])) return -1;
				j++;
			}
			if (j >= src.length) return -1;
			i = j;
		} else if (c === "`") {
			let j = i + 1;
			while (j < src.length && src[j] !== "`") {
				if (src[j] === "\\") j += 2;
				else if (src[j] === "$" && src[j + 1] === "{") {
					const e = skipBraces(src, j + 1);
					if (e < 0) return -1;
					j = e;
				} else j++;
			}
			if (j >= src.length) return -1;
			i = j;
		} else if (c === "/" && src[i + 1] === "/") {
			while (i < src.length && !isLineBreak(src[i])) i++;
		} else if (c === "/" && src[i + 1] === "*") {
			const e = src.indexOf("*/", i + 2);
			if (e < 0) return -1;
			i = e + 1;
		}
	}
	return -1;
}

/**
 * Skip one JSX element (with children) starting at src[start] === "<".
 * Returns the index after it, or -1 when it isn't well-formed JSX (the caller
 * then treats "<" as an operator).
 */
function skipJsx(src: string, start: number): number {
	let i = start;
	const n = src.length;
	const readTag = (): "open" | "self" | "close" | null => {
		i++;
		let closing = false;
		if (src[i] === "/") {
			closing = true;
			i++;
		}
		while (i < n && /[A-Za-z0-9_.:$-]/.test(src[i])) i++;
		while (i < n) {
			const c = src[i];
			if (c === ">") {
				i++;
				return closing ? "close" : "open";
			}
			if (c === "/" && src[i + 1] === ">") {
				i += 2;
				return "self";
			}
			if (c === '"' || c === "'") {
				const e = src.indexOf(c, i + 1);
				if (e < 0) return null;
				i = e + 1;
				continue;
			}
			if (c === "{") {
				const e = skipBraces(src, i);
				if (e < 0) return null;
				i = e;
				continue;
			}
			if (c === "<") return null;
			i++;
		}
		return null;
	};
	const first = readTag();
	if (first === null || first === "close") return -1;
	if (first === "self") return i;
	let depth = 1;
	while (i < n && depth > 0) {
		const c = src[i];
		if (c === "{") {
			const e = skipBraces(src, i);
			if (e < 0) return -1;
			i = e;
			continue;
		}
		if (c === "<") {
			const t = readTag();
			if (t === null) return -1;
			if (t === "open") depth++;
			else if (t === "close") depth--;
			continue;
		}
		i++;
	}
	return depth === 0 ? i : -1;
}

export function tokenize(
	src: string,
	opts: TokenizeOptions = {},
): TokenizeResult {
	const maxTokens = opts.maxTokens ?? LIMITS.tokenizerMaxTokens;
	const maxDepth = opts.maxDepth ?? LIMITS.tokenizerMaxDepth;
	const tokens: Token[] = [];
	const comments: Comment[] = [];
	if (utf8Length(src) > LIMITS.tokenizerInputBytes) {
		return {
			tokens,
			comments,
			error: {
				line: 1,
				message: "File is larger than the 1 MB tokenizer limit.",
			},
		};
	}

	const n = src.length;
	let i = 0;
	let line = 1;
	// Open brackets and template interpolations, innermost last. A "}" closes a
	// template interpolation only when "template" is on top.
	const stack: Array<"{" | "(" | "[" | "template"> = [];
	let prev: Token | undefined;

	const push = (
		type: TokenType,
		value: string,
		start: number,
		end: number,
		tokLine: number,
	) => {
		const t: Token = { type, value, start, end, line: tokLine };
		tokens.push(t);
		prev = t;
		if (tokens.length > maxTokens)
			throw new TokenizeError(`More than ${maxTokens} tokens.`, tokLine);
	};
	const pushStack = (s: "{" | "(" | "[" | "template") => {
		stack.push(s);
		if (stack.length > maxDepth)
			throw new TokenizeError(`Nesting deeper than ${maxDepth} levels.`, line);
	};
	const regexAllowed = (): boolean => {
		if (!prev) return true;
		if (prev.type === "punct")
			return prev.value !== ")" && prev.value !== "]" && prev.value !== "}";
		if (prev.type === "keyword") return REGEX_KEYWORDS.has(prev.value);
		return prev.type === "template-start" || prev.type === "template-middle";
	};
	const readTemplateChunk = (start: number, from: number, isStart: boolean) => {
		const startLine = line;
		let cooked = "";
		let j = from;
		while (j < n) {
			const c = src[j];
			if (c === "`") {
				line += countLines(src, start, j);
				push(
					isStart ? "template-full" : "template-end",
					cooked,
					start,
					j + 1,
					startLine,
				);
				i = j + 1;
				return;
			}
			if (c === "$" && src[j + 1] === "{") {
				line += countLines(src, start, j);
				push(
					isStart ? "template-start" : "template-middle",
					cooked,
					start,
					j + 2,
					startLine,
				);
				pushStack("template");
				i = j + 2;
				return;
			}
			if (c === "\\") {
				const e = readEscape(src, j);
				cooked += e.text;
				j = e.next;
				continue;
			}
			cooked += c;
			j++;
		}
		throw new TokenizeError("Unterminated template literal.", startLine);
	};

	try {
		while (i < n) {
			const ch = src[i];
			if (ch === "\n" || ch === LS || ch === PS) {
				line++;
				i++;
				continue;
			}
			if (ch === "\r") {
				if (src[i + 1] !== "\n") line++;
				i++;
				continue;
			}
			if (
				ch === " " ||
				ch === "\t" ||
				ch === "\v" ||
				ch === "\f" ||
				ch === NBSP ||
				ch === BOM ||
				/\s/.test(ch)
			) {
				i++;
				continue;
			}
			// Comments (and a leading hashbang, which is a line comment).
			if (
				(ch === "/" && src[i + 1] === "/") ||
				(i === 0 && ch === "#" && src[1] === "!")
			) {
				let j = i + 2;
				while (j < n && !isLineBreak(src[j])) j++;
				comments.push({
					kind: "line",
					value: src.slice(i + 2, j),
					start: i,
					end: j,
					line,
				});
				i = j;
				continue;
			}
			if (ch === "/" && src[i + 1] === "*") {
				const e = src.indexOf("*/", i + 2);
				if (e < 0) throw new TokenizeError("Unterminated comment.", line);
				comments.push({
					kind: "block",
					value: src.slice(i + 2, e),
					start: i,
					end: e + 2,
					line,
				});
				line += countLines(src, i, e + 2);
				i = e + 2;
				continue;
			}
			if (isIdStart(ch)) {
				let j = i + 1;
				while (j < n && isIdPart(src[j])) j++;
				const word = src.slice(i, j);
				const afterDot =
					prev?.type === "punct" && (prev.value === "." || prev.value === "?.");
				push(
					!afterDot && KEYWORDS.has(word) ? "keyword" : "ident",
					word,
					i,
					j,
					line,
				);
				i = j;
				continue;
			}
			if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(src[i + 1] ?? ""))) {
				const m = NUMBER_RE.exec(src.slice(i, i + 400));
				const len = m ? m[0].length : 1;
				push("number", src.slice(i, i + len), i, i + len, line);
				i += len;
				continue;
			}
			if (ch === '"' || ch === "'") {
				const startLine = line;
				let cooked = "";
				let j = i + 1;
				for (;;) {
					if (j >= n)
						throw new TokenizeError("Unterminated string.", startLine);
					const c = src[j];
					if (c === ch) break;
					if (c === "\\") {
						const e = readEscape(src, j);
						line += countLines(src, j, e.next);
						cooked += e.text;
						j = e.next;
						continue;
					}
					if (c === "\n" || c === "\r")
						throw new TokenizeError("Unterminated string.", startLine);
					cooked += c;
					j++;
				}
				push("string", cooked, i, j + 1, startLine);
				i = j + 1;
				continue;
			}
			if (ch === "`") {
				readTemplateChunk(i, i + 1, true);
				continue;
			}
			if (ch === "}" && stack[stack.length - 1] === "template") {
				stack.pop();
				readTemplateChunk(i, i + 1, false);
				continue;
			}
			if (ch === "/" && regexAllowed()) {
				const startLine = line;
				let j = i + 1;
				let inClass = false;
				for (;;) {
					if (j >= n || isLineBreak(src[j]))
						throw new TokenizeError(
							"Unterminated regular expression.",
							startLine,
						);
					const c = src[j];
					if (c === "\\") {
						if (j + 1 >= n || isLineBreak(src[j + 1]))
							throw new TokenizeError(
								"Unterminated regular expression.",
								startLine,
							);
						j += 2;
						continue;
					}
					if (c === "[") inClass = true;
					else if (c === "]") inClass = false;
					else if (c === "/" && !inClass) break;
					j++;
				}
				j++;
				while (j < n && /[A-Za-z]/.test(src[j])) j++;
				push("regex", src.slice(i, j), i, j, startLine);
				i = j;
				continue;
			}
			if (
				opts.jsx &&
				ch === "<" &&
				regexAllowed() &&
				/[A-Za-z>]/.test(src[i + 1] ?? "")
			) {
				const e = skipJsx(src, i);
				if (e > 0) {
					const startLine = line;
					line += countLines(src, i, e);
					push("jsx", src.slice(i, e), i, e, startLine);
					i = e;
					continue;
				}
			}
			let punct: string | undefined;
			for (const p of PUNCTUATORS) {
				if (src.startsWith(p, i)) {
					// "?." followed by a digit is a ternary, not optional chaining.
					if (p === "?." && /[0-9]/.test(src[i + 2] ?? "")) continue;
					punct = p;
					break;
				}
			}
			if (!punct)
				throw new TokenizeError(`Unexpected character "${ch}".`, line);
			push("punct", punct, i, i + punct.length, line);
			if (punct === "{" || punct === "(" || punct === "[") pushStack(punct);
			else if (punct === "}" || punct === ")" || punct === "]") {
				const open = punct === "}" ? "{" : punct === ")" ? "(" : "[";
				if (stack[stack.length - 1] === open) stack.pop();
			}
			i += punct.length;
		}
	} catch (e) {
		if (e instanceof TokenizeError) {
			return { tokens, comments, error: { line: e.line, message: e.message } };
		}
		throw e;
	}
	return { tokens, comments };
}

/** Index of the token closing the bracket opened at tokens[openIndex], or -1. */
export function matchBracket(
	tokens: readonly Token[],
	openIndex: number,
): number {
	const open = tokens[openIndex]?.value;
	const close =
		open === "{" ? "}" : open === "(" ? ")" : open === "[" ? "]" : undefined;
	if (!close || tokens[openIndex].type !== "punct") return -1;
	let depth = 0;
	for (let k = openIndex; k < tokens.length; k++) {
		const t = tokens[k];
		if (t.type === "template-start") depth++;
		else if (t.type === "template-end") depth--;
		if (t.type !== "punct") continue;
		if (t.value === "{" || t.value === "(" || t.value === "[") depth++;
		else if (t.value === "}" || t.value === ")" || t.value === "]") {
			depth--;
			if (depth === 0) return t.value === close ? k : -1;
		}
	}
	return -1;
}
