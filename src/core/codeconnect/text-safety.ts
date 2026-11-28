/**
 * Text sanitizers for everything we write into generated Code Connect files
 * (spec §4.7, used by every emitter).
 *
 * Layer, property and component names come from Figma files and repo paths
 * come from disk; both are attacker-controllable in a shared library. A name
 * containing a line break could end a `//` comment and inject a statement, a
 * comment terminator could close a block comment, and a line break in a
 * directive would add a forged `// url=`. Each helper here closes one of those
 * doors.
 *
 * Non-ASCII code points are built with String.fromCharCode so the source file
 * itself never contains invisible separators or bidi controls.
 */

import { CcError } from "./errors.js";

const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const BOM = String.fromCharCode(0xfeff);
const BIDI_CLASS = `${String.fromCharCode(0x202a)}-${String.fromCharCode(0x202e)}${String.fromCharCode(0x2066)}-${String.fromCharCode(0x2069)}`;

/** Line terminators JavaScript recognises: a raw one inside a `//` comment ends it. */
const LINE_BREAKS = new RegExp(`[\\r\\n${LS}${PS}]`, "g");
const HAS_LINE_BREAK = new RegExp(`[\\r\\n${LS}${PS}]`);
/** C0, DEL and C1 control characters. */
function isControlCode(code: number): boolean {
	return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}
function stripControls(s: string): string {
	let out = "";
	for (const ch of s) if (!isControlCode(ch.charCodeAt(0))) out += ch;
	return out;
}
function hasControl(s: string): boolean {
	for (let i = 0; i < s.length; i++)
		if (isControlCode(s.charCodeAt(i))) return true;
	return false;
}
/**
 * Bidi embedding/override/isolate controls: they can make text display
 * differently from what a parser sees ("Trojan Source").
 */
const BIDI_CONTROL = new RegExp(`[${BIDI_CLASS}]`, "g");
const HAS_BIDI_CONTROL = new RegExp(`[${BIDI_CLASS}]`);

/**
 * Make `s` safe to place inside a `//` or block comment: one line, no comment
 * terminators, no control characters, capped at `max` characters.
 */
export function commentText(s: string, max = 200): string {
	let out = stripControls(
		String(s).replace(LINE_BREAKS, " ").replace(/\t/g, " "),
	)
		.replace(BIDI_CONTROL, "")
		.split(BOM)
		.join("");
	// Repeat until stable so overlapping sequences can't reassemble a terminator.
	let prev: string;
	do {
		prev = out;
		out = out.replace(/\*\//g, "* /").replace(/-->/g, "-- >");
	} while (out !== prev);
	out = out.replace(/\s+/g, " ").trim();
	if (out.length > max)
		out = `${out.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
	return out;
}

/**
 * Validate a value for a `// key=value` directive line. Unlike comments we
 * refuse rather than rewrite: a silently altered URL or source path would
 * publish the wrong mapping.
 */
export function directiveValue(s: string): string {
	const value = String(s).trim();
	if (
		HAS_LINE_BREAK.test(value) ||
		hasControl(value) ||
		HAS_BIDI_CONTROL.test(value)
	) {
		throw new CcError(
			"CC_UNSAFE_NAME",
			"A name or path from Figma or the repo contains a line break or control character, so it can't go into a directive.",
		);
	}
	return value;
}

function unicodeEscape(ch: string): string {
	return `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
}

function needsUnicodeEscape(ch: string): boolean {
	const code = ch.charCodeAt(0);
	return (
		isControlCode(code) ||
		code === 0x2028 ||
		code === 0x2029 ||
		(code >= 0x202a && code <= 0x202e) ||
		(code >= 0x2066 && code <= 0x2069)
	);
}

/** Single-quoted JS string literal with JSON-style escapes. */
export function jsString(s: string): string {
	let out = "'";
	for (const ch of String(s)) {
		if (ch === "\\") out += "\\\\";
		else if (ch === "'") out += "\\'";
		else if (ch === "\n") out += "\\n";
		else if (ch === "\r") out += "\\r";
		else if (ch === "\t") out += "\\t";
		else out += needsUnicodeEscape(ch) ? unicodeEscape(ch) : ch;
	}
	return `${out}'`;
}

/**
 * Escape fixed text for placement inside a template literal: backslash,
 * backtick and `${` would otherwise change the template's structure.
 */
export function templateText(s: string): string {
	let out = "";
	const str = String(s);
	for (let i = 0; i < str.length; i++) {
		const ch = str[i];
		if (ch === "\\") out += "\\\\";
		else if (ch === "`") out += "\\`";
		else if (ch === "$" && str[i + 1] === "{") out += "\\$";
		else out += needsUnicodeEscape(ch) ? unicodeEscape(ch) : ch;
	}
	return out;
}
