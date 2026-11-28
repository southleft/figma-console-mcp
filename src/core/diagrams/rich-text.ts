/**
 * Label decoding (spec §9.2): entity codes, line breaks, HTML emphasis tags,
 * Font Awesome tokens, and CommonMark emphasis for Mermaid markdown strings
 * (and JSON labels when `graph.markdown` is on).
 *
 * Everything is decoded in one left-to-right pass into a character list that
 * carries bold/italic flags, then emphasis runs over that list, then lines are
 * trimmed. Working on one list means run offsets always index the final text,
 * and a decoded entity (`#42;` → `*`) can never be mistaken for a delimiter.
 */

import type { WarningSink } from "./errors.js";
import { checkLabelLength, LOCAL_LIMITS, type DiagramLimits } from "./limits.js";
import type { RichText, TextRun } from "./model.js";

interface Ch {
	/** One code point (1 or 2 UTF-16 units). */
	s: string;
	b: boolean;
	i: boolean;
	/** Produced by an escape or an entity: never a delimiter, never trimmed. */
	lit: boolean;
	del: boolean;
}

export interface LabelOptions {
	source: "mermaid" | "json";
	/** Mermaid markdown string (`"`…`"`) or JSON with `graph.markdown: true`. */
	markdown?: boolean;
	maxLength: number;
	line?: number;
	/** "node label", "edge label", "subgraph title", … for error messages. */
	what?: string;
	/** Element id for warning examples. */
	example?: string;
	warnings?: WarningSink;
	limits?: DiagramLimits;
}

const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
	["quot", '"'],
	["amp", "&"],
	["lt", "<"],
	["gt", ">"],
	["nbsp", " "],
	["apos", "'"],
	["copy", "©"],
	["reg", "®"],
	["trade", "™"],
	["hellip", "…"],
	["mdash", "—"],
	["ndash", "–"],
	["larr", "←"],
	["rarr", "→"],
	["uarr", "↑"],
	["darr", "↓"],
	["harr", "↔"],
	["hearts", "♥"],
	["check", "✓"],
	["times", "×"],
	["deg", "°"],
	["infin", "∞"],
]);

// Sticky regexes (lastIndex = position) keep the scan linear: no slicing per character.
const ENTITY_RE = /#(\d{1,7}|[A-Za-z][A-Za-z0-9]{0,31});/y;
// Tag bodies are capped at 200 characters so a label full of '<' can't go quadratic.
const TAG_RE = /<(\/?)([A-Za-z][A-Za-z0-9]{0,15})((?:\s[^<>]{0,200})?)\s*(\/?)\s*>/y;
const ICON_RE = /fa[a-z]?:fa-[a-z0-9-]{1,64}[ \t]*/y;
const ID_CHAR_RE = /[A-Za-z0-9_]/;
const WS_RE = /\s/u;
const PUNCT_RE = /[\p{P}\p{S}]/u;

/** Splits a raw label into its quoted body, if it is a `"…"` or `"`…`"` string. */
export function unquoteLabel(raw: string): { body: string; quoted: boolean; markdown: boolean } {
	const t = raw.trim();
	if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
		const inner = t.slice(1, -1);
		if (inner.length >= 2 && inner.startsWith("`") && inner.endsWith("`")) {
			return { body: inner.slice(1, -1), quoted: true, markdown: true };
		}
		return { body: inner, quoted: true, markdown: false };
	}
	return { body: raw, quoted: false, markdown: false };
}

export function decodeLabel(raw: string, opts: LabelOptions): RichText {
	const chars = opts.source === "mermaid" ? scanMermaid(raw, opts) : scanJson(raw, opts);
	if (opts.markdown) applyEmphasis(chars);
	trimLines(chars);
	const out = compress(chars);
	checkLabelLength(opts.limits ?? LOCAL_LIMITS, out.text, opts.maxLength, opts.what ?? "label", opts.line);
	return out;
}

/** Plain text with no runs; for places that never take emphasis (ER attributes, ids). */
export function plainText(text: string): RichText {
	return { text };
}

function pushStr(chars: Ch[], s: string, b: boolean, i: boolean, lit: boolean): void {
	for (const cp of s) chars.push({ s: cp, b, i, lit, del: false });
}

function scanMermaid(raw: string, opts: LabelOptions): Ch[] {
	const chars: Ch[] = [];
	let bold = 0;
	let italic = 0;
	let i = 0;
	while (i < raw.length) {
		const c = raw[i];
		if (c === "#") {
			ENTITY_RE.lastIndex = i;
			const m = ENTITY_RE.exec(raw);
			if (m) {
				const decoded = decodeEntity(m[1]);
				if (decoded !== undefined) {
					pushStr(chars, decoded, bold > 0, italic > 0, true);
				} else {
					opts.warnings?.add("ENTITY_UNKNOWN", { example: m[0], line: opts.line });
					pushStr(chars, m[0], bold > 0, italic > 0, true);
				}
				i += m[0].length;
				continue;
			}
		} else if (c === "<") {
			TAG_RE.lastIndex = i;
			const m = TAG_RE.exec(raw);
			if (m) {
				const closing = m[1] === "/";
				const name = m[2].toLowerCase();
				if (name === "br") {
					chars.push({ s: "\n", b: false, i: false, lit: true, del: false });
				} else if (name === "b" || name === "strong") {
					bold = closing ? Math.max(0, bold - 1) : bold + 1;
				} else if (name === "i" || name === "em") {
					italic = closing ? Math.max(0, italic - 1) : italic + 1;
				} else {
					opts.warnings?.add("HTML_STRIPPED", { example: `<${m[1]}${m[2]}>`, line: opts.line });
				}
				i += m[0].length;
				continue;
			}
		} else if (c === "\\") {
			const next = raw[i + 1];
			if (next === "n" && raw[i - 1] !== "\\") {
				opts.warnings?.add("NEWLINE_ESCAPE_CONVERTED", { example: opts.example, line: opts.line });
				chars.push({ s: "\n", b: false, i: false, lit: true, del: false });
				i += 2;
				continue;
			}
			if (opts.markdown && (next === "*" || next === "_")) {
				chars.push({ s: next, b: bold > 0, i: italic > 0, lit: true, del: false });
				i += 2;
				continue;
			}
		} else if (c === "f" && (i === 0 || !ID_CHAR_RE.test(raw[i - 1]))) {
			ICON_RE.lastIndex = i;
			const m = ICON_RE.exec(raw);
			if (m) {
				opts.warnings?.add("ICON_IGNORED", { example: m[0].trim(), line: opts.line });
				i += m[0].length;
				continue;
			}
		}
		const cp = raw.codePointAt(i) ?? 0;
		const s = String.fromCodePoint(cp);
		chars.push({ s, b: bold > 0, i: italic > 0, lit: false, del: false });
		i += s.length;
	}
	return chars;
}

/**
 * JSON labels are literal: only `<br>` variants and a literal backslash-n
 * become line breaks (both documented in the schema), plus the markdown
 * escapes when markdown is on.
 */
function scanJson(raw: string, opts: LabelOptions): Ch[] {
	const chars: Ch[] = [];
	const BR_RE = /<br\s*\/?>/iy;
	let i = 0;
	while (i < raw.length) {
		const c = raw[i];
		if (c === "<") {
			BR_RE.lastIndex = i;
			const m = BR_RE.exec(raw);
			if (m) {
				chars.push({ s: "\n", b: false, i: false, lit: true, del: false });
				i += m[0].length;
				continue;
			}
		} else if (c === "\\") {
			const next = raw[i + 1];
			if (next === "n" && raw[i - 1] !== "\\") {
				chars.push({ s: "\n", b: false, i: false, lit: true, del: false });
				i += 2;
				continue;
			}
			if (opts.markdown && (next === "*" || next === "_")) {
				chars.push({ s: next, b: false, i: false, lit: true, del: false });
				i += 2;
				continue;
			}
		}
		const cp = raw.codePointAt(i) ?? 0;
		const s = String.fromCodePoint(cp);
		chars.push({ s, b: false, i: false, lit: false, del: false });
		i += s.length;
	}
	return chars;
}

function decodeEntity(body: string): string | undefined {
	if (/^\d+$/.test(body)) {
		const n = Number(body);
		// Surrogates and out-of-range code points can't be encoded; leave them as typed.
		if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return undefined;
		return String.fromCodePoint(n);
	}
	return NAMED_ENTITIES.get(body);
}

interface Delim {
	ch: string;
	start: number;
	len: number;
	orig: number;
	canOpen: boolean;
	canClose: boolean;
	prev: Delim | null;
	next: Delim | null;
	seq: number;
}

const isWs = (s: string): boolean => WS_RE.test(s);
const isPunct = (s: string): boolean => PUNCT_RE.test(s);

/**
 * CommonMark's "process emphasis" over `*` and `_` delimiter runs, including
 * the flanking rules (no intraword `_`, so snake_case survives), the rule of
 * three, and the openers-bottom table that keeps it linear.
 */
function applyEmphasis(chars: Ch[]): void {
	let head: Delim | null = null;
	let tail: Delim | null = null;
	let seq = 0;
	for (let i = 0; i < chars.length; ) {
		const c = chars[i];
		if (c.lit || (c.s !== "*" && c.s !== "_")) {
			i++;
			continue;
		}
		let j = i;
		while (j < chars.length && !chars[j].lit && chars[j].s === c.s) j++;
		// Line boundaries count as whitespace.
		const before = i > 0 ? chars[i - 1].s : "\n";
		const after = j < chars.length ? chars[j].s : "\n";
		const wsB = isWs(before);
		const wsA = isWs(after);
		const puB = isPunct(before);
		const puA = isPunct(after);
		const left = !wsA && (!puA || wsB || puB);
		const right = !wsB && (!puB || wsA || puA);
		let canOpen: boolean;
		let canClose: boolean;
		if (c.s === "*") {
			canOpen = left;
			canClose = right;
		} else {
			canOpen = left && (!right || puB);
			canClose = right && (!left || puA);
		}
		const d: Delim = { ch: c.s, start: i, len: j - i, orig: j - i, canOpen, canClose, prev: tail, next: null, seq: seq++ };
		if (tail) tail.next = d;
		else head = d;
		tail = d;
		i = j;
	}
	if (!head) return;

	const remove = (d: Delim): void => {
		if (d.prev) d.prev.next = d.next;
		else head = d.next;
		if (d.next) d.next.prev = d.prev;
	};

	const boldD = new Int32Array(chars.length + 1);
	const italD = new Int32Array(chars.length + 1);
	const bottoms = new Map<string, number>();

	let closer: Delim | null = head;
	while (closer) {
		if (!closer.canClose) {
			closer = closer.next;
			continue;
		}
		const key = `${closer.ch}${closer.canOpen ? 1 : 0}${closer.orig % 3}`;
		const bottom = bottoms.get(key) ?? -1;
		let opener: Delim | null = closer.prev;
		let found = false;
		while (opener && opener.seq > bottom) {
			if (opener.ch === closer.ch && opener.canOpen) {
				const odd =
					(closer.canOpen || opener.canClose) && closer.orig % 3 !== 0 && (opener.orig + closer.orig) % 3 === 0;
				if (!odd) {
					found = true;
					break;
				}
			}
			opener = opener.prev;
		}
		if (found && opener) {
			const n = opener.len >= 2 && closer.len >= 2 ? 2 : 1;
			const contentStart = opener.start + opener.len;
			const contentEnd = closer.start;
			for (let k = contentStart - n; k < contentStart; k++) chars[k].del = true;
			for (let k = closer.start; k < closer.start + n; k++) chars[k].del = true;
			opener.len -= n;
			closer.start += n;
			closer.len -= n;
			const diff = n === 2 ? boldD : italD;
			diff[contentStart] += 1;
			diff[contentEnd] -= 1;
			opener.next = closer;
			closer.prev = opener;
			if (opener.len === 0) remove(opener);
			if (closer.len === 0) {
				const nx: Delim | null = closer.next;
				remove(closer);
				closer = nx;
			}
		} else {
			bottoms.set(key, closer.prev ? closer.prev.seq : -1);
			const nx: Delim | null = closer.next;
			if (!closer.canOpen) remove(closer);
			closer = nx;
		}
	}

	let b = 0;
	let it = 0;
	for (let k = 0; k < chars.length; k++) {
		b += boldD[k];
		it += italD[k];
		if (b > 0) chars[k].b = true;
		if (it > 0) chars[k].i = true;
	}
}

/** Trims each line's leading and trailing whitespace; decoded characters (e.g. #nbsp;) are kept. */
function trimLines(chars: Ch[]): void {
	let lineStart = 0;
	const trimRange = (from: number, to: number): void => {
		for (let k = from; k < to; k++) {
			const c = chars[k];
			if (c.del) continue;
			if (!c.lit && isWs(c.s)) c.del = true;
			else break;
		}
		for (let k = to - 1; k >= from; k--) {
			const c = chars[k];
			if (c.del) continue;
			if (!c.lit && isWs(c.s)) c.del = true;
			else break;
		}
	};
	for (let k = 0; k <= chars.length; k++) {
		if (k === chars.length || (!chars[k].del && chars[k].s === "\n")) {
			trimRange(lineStart, k);
			lineStart = k + 1;
		}
	}
}

function compress(chars: Ch[]): RichText {
	let text = "";
	const runs: TextRun[] = [];
	let cur: TextRun | null = null;
	for (const c of chars) {
		if (c.del) continue;
		const start = text.length;
		text += c.s;
		// Line breaks don't carry emphasis; FigJam styles them either way.
		const bold = c.b && c.s !== "\n";
		const italic = c.i && c.s !== "\n";
		if (!bold && !italic) {
			cur = null;
			continue;
		}
		if (cur && cur.end === start && !!cur.bold === bold && !!cur.italic === italic) {
			cur.end = text.length;
		} else {
			cur = { start, end: text.length };
			if (bold) cur.bold = true;
			if (italic) cur.italic = true;
			runs.push(cur);
		}
	}
	return runs.length ? { text, runs } : { text };
}

/** Shifts runs right by `by` UTF-16 units (autonumber prefixes and similar). */
export function shiftRuns(runs: TextRun[] | undefined, by: number): TextRun[] | undefined {
	if (!runs) return undefined;
	return runs.map((r) => ({ ...r, start: r.start + by, end: r.end + by }));
}

/** Allowed hyperlink schemes for labels. */
export function isAllowedLink(url: string): boolean {
	return /^(https?:\/\/[^\s]+|mailto:[^\s]+)$/i.test(url.trim());
}
