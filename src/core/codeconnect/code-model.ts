/**
 * The code side of a mapping (spec §4.10): what props a React component or a
 * web component really declares, so generate never emits an attribute the
 * component doesn't accept.
 *
 * React sources are tokenized first (comments and strings can't confuse the
 * reads), then enum/boolean props come from the adherence module's existing
 * `reactComponentFromSource`, and string/number/node props, children, the
 * native element a component extends and defaults come from the props type the
 * component's own signature names. Web components come from a Custom Elements
 * Manifest. Nothing here executes repo code.
 */

import * as nodePath from "node:path";
import { componentNamesFromFiles } from "../adherence/code-audit.js";
import { type CatalogEntry, pairLibraries } from "../adherence/matching.js";
import { indexCem, parseTypeText } from "../adherence/props-parity.js";
import { cvaProps, reactComponentFromSource } from "../adherence/react-props.js";
import type { LoadedConfig } from "./config.js";
import { CcError } from "./errors.js";
import type { FsPort } from "./fs-port.js";
import { staticPrefix } from "./glob.js";
import { matchBracket, type Token, tokenize } from "./js-tokenizer.js";
import { LIMITS } from "./limits.js";
import { type MappingOptions, planMapping } from "./mapping.js";
import { norm } from "./parity-helpers.js";
import { fromRepoRelative, pathFor, resolveInsideRoot, toRepoRelative } from "./paths.js";
import type { CodeConnectIndex } from "./scan.js";
import type { CodeModel, CodePropModel, FigmaComponentContext } from "./types.js";

const posix = nodePath.posix;

// ---------------------------------------------------------------------------
// Native elements
// ---------------------------------------------------------------------------

/** Boolean props a native element accepts, in React casing (spec §4.10 table). */
const NATIVE_BOOLEANS: Record<string, string[]> = {
	button: ["disabled"],
	fieldset: ["disabled"],
	optgroup: ["disabled"],
	input: ["disabled", "checked", "required", "readOnly"],
	select: ["disabled", "required"],
	textarea: ["disabled", "required", "readOnly"],
	option: ["disabled", "selected"],
	details: ["open"],
	dialog: ["open"],
};
const VOID_ELEMENTS = new Set(["input", "img", "br", "hr"]);

/** ButtonHTMLAttributes → button, TextareaHTMLAttributes → textarea, … */
const ATTRIBUTES_ELEMENT: Record<string, string> = {
	Button: "button",
	Input: "input",
	Textarea: "textarea",
	TextArea: "textarea",
	Select: "select",
	Anchor: "a",
	Img: "img",
	Label: "label",
	Form: "form",
	Option: "option",
	Optgroup: "optgroup",
	Fieldset: "fieldset",
	Details: "details",
	Dialog: "dialog",
	Li: "li",
	Ol: "ol",
	Table: "table",
	Td: "td",
	Th: "th",
	Video: "video",
	Audio: "audio",
	Iframe: "iframe",
	Progress: "progress",
	Meter: "meter",
	Output: "output",
	Blockquote: "blockquote",
};
/** HTMLDivElement → div, … for plain HTMLAttributes<HTMLXElement>. */
const ELEMENT_INTERFACE: Record<string, string> = {
	Div: "div",
	Span: "span",
	Button: "button",
	Input: "input",
	TextArea: "textarea",
	Select: "select",
	Anchor: "a",
	Image: "img",
	Paragraph: "p",
	UList: "ul",
	OList: "ol",
	LI: "li",
	Label: "label",
	Form: "form",
	Table: "table",
	Heading: "h2",
	Dialog: "dialog",
	Details: "details",
	FieldSet: "fieldset",
	Option: "option",
	OptGroup: "optgroup",
	Nav: "nav",
};

export function nativePropsFor(element: string, omitted: ReadonlySet<string> = new Set()): string[] {
	return [...(NATIVE_BOOLEANS[element] ?? []), "aria-invalid"].filter((p) => !omitted.has(p));
}

// ---------------------------------------------------------------------------
// Token helpers
// ---------------------------------------------------------------------------

const isPunct = (t: Token | undefined, v: string): boolean => t?.type === "punct" && t.value === v;
const isWord = (t: Token | undefined, v: string): boolean =>
	!!t && (t.type === "ident" || t.type === "keyword") && t.value === v;
const isIdent = (t: Token | undefined): t is Token => t?.type === "ident";

function depthsOf(tokens: readonly Token[]): number[] {
	const out = new Array<number>(tokens.length);
	let depth = 0;
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		const closer =
			(t.type === "punct" && (t.value === "}" || t.value === ")" || t.value === "]")) ||
			t.type === "template-middle" ||
			t.type === "template-end";
		if (closer) depth = Math.max(0, depth - 1);
		out[i] = depth;
		const opener =
			(t.type === "punct" && (t.value === "{" || t.value === "(" || t.value === "[")) ||
			t.type === "template-start" ||
			t.type === "template-middle";
		if (opener) depth++;
	}
	return out;
}

/** Index after a generic argument list starting at tokens[i] === "<", or -1. */
function skipAngles(tokens: readonly Token[], i: number): number {
	if (!isPunct(tokens[i], "<")) return -1;
	let depth = 0;
	for (let k = i; k < tokens.length; k++) {
		const t = tokens[k];
		if (t.type !== "punct") continue;
		if (t.value === "<") depth++;
		else if (t.value === ">") depth--;
		else if (t.value === ">>") depth -= 2;
		else if (t.value === ">>>") depth -= 3;
		else if (t.value === "{" || t.value === "(" || t.value === "[") {
			const close = matchBracket(tokens, k);
			if (close < 0) return -1;
			k = close;
			continue;
		} else if (t.value === ";") return -1;
		if (depth <= 0) return k + 1;
	}
	return -1;
}

/** Split tokens[start, end) at top-level `sep` (brackets and generics tracked). */
function splitTop(tokens: readonly Token[], start: number, end: number, sep: string): Array<[number, number]> {
	const out: Array<[number, number]> = [];
	let s = start;
	let angle = 0;
	for (let k = start; k < end; k++) {
		const t = tokens[k];
		if (t.type === "punct") {
			if (t.value === "{" || t.value === "(" || t.value === "[") {
				const close = matchBracket(tokens, k);
				if (close > 0 && close < end) k = close;
			} else if (t.value === "<") angle++;
			else if (t.value === ">") angle = Math.max(0, angle - 1);
			else if (t.value === ">>") angle = Math.max(0, angle - 2);
			else if (t.value === sep && angle === 0) {
				if (k > s) out.push([s, k]);
				s = k + 1;
			}
		}
	}
	if (end > s) out.push([s, end]);
	return out;
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

export interface ReactExport {
	name: string;
	local: string;
	kind: "named" | "default";
}

/** Exported names of a module (React components are among them). */
export function reactExports(src: string): ReactExport[] {
	const { tokens } = tokenize(src, { jsx: true });
	return exportsFromTokens(tokens, depthsOf(tokens));
}

function exportsFromTokens(tokens: readonly Token[], depths: readonly number[]): ReactExport[] {
	const out: ReactExport[] = [];
	const add = (e: ReactExport) => {
		if (!out.some((x) => x.name === e.name && x.kind === e.kind)) out.push(e);
	};
	for (let k = 0; k < tokens.length; k++) {
		if (depths[k] !== 0 || !isWord(tokens[k], "export")) continue;
		let j = k + 1;
		if (isWord(tokens[j], "declare")) j++;
		if (isWord(tokens[j], "type") || isWord(tokens[j], "interface") || isWord(tokens[j], "enum")) continue;
		if (isWord(tokens[j], "default")) {
			j++;
			if (isWord(tokens[j], "async")) j++;
			if (isWord(tokens[j], "function") || isWord(tokens[j], "class")) {
				j++;
				if (isPunct(tokens[j], "*")) j++;
				if (isIdent(tokens[j])) add({ name: tokens[j].value, local: tokens[j].value, kind: "default" });
				continue;
			}
			// export default memo(Button) / forwardRef(Button) / React.memo(Button)
			let m = j;
			if (isWord(tokens[m], "React") && isPunct(tokens[m + 1], ".")) m += 2;
			if ((isWord(tokens[m], "memo") || isWord(tokens[m], "forwardRef")) && isPunct(tokens[m + 1], "(") && isIdent(tokens[m + 2])) {
				add({ name: tokens[m + 2].value, local: tokens[m + 2].value, kind: "default" });
				continue;
			}
			if (isIdent(tokens[j]) && !isPunct(tokens[j + 1], "(") && !isPunct(tokens[j + 1], ".")) {
				add({ name: tokens[j].value, local: tokens[j].value, kind: "default" });
			}
			continue;
		}
		if (isWord(tokens[j], "async")) j++;
		if (isWord(tokens[j], "function") || isWord(tokens[j], "class")) {
			j++;
			if (isPunct(tokens[j], "*")) j++;
			if (isIdent(tokens[j])) add({ name: tokens[j].value, local: tokens[j].value, kind: "named" });
			continue;
		}
		if (isWord(tokens[j], "const") || isWord(tokens[j], "let") || isWord(tokens[j], "var")) {
			if (isIdent(tokens[j + 1])) add({ name: tokens[j + 1].value, local: tokens[j + 1].value, kind: "named" });
			continue;
		}
		if (isPunct(tokens[j], "{")) {
			const close = matchBracket(tokens, j);
			if (close < 0) continue;
			// `export { A } from './x'` re-exports a component defined elsewhere.
			if (isWord(tokens[close + 1], "from")) continue;
			for (const [s, e] of splitTop(tokens, j + 1, close, ",")) {
				let a = s;
				if (isWord(tokens[a], "type")) a++;
				const local = tokens[a];
				if (!local || (local.type !== "ident" && local.type !== "keyword")) continue;
				if (isWord(tokens[a + 1], "as") && a + 2 < e) {
					const alias = tokens[a + 2].value;
					add(alias === "default" ? { name: local.value, local: local.value, kind: "default" } : { name: alias, local: local.value, kind: "named" });
				} else add({ name: local.value, local: local.value, kind: "named" });
			}
		}
	}
	return out;
}

// ---------------------------------------------------------------------------
// Type declarations and member parsing
// ---------------------------------------------------------------------------

interface TypeDecl {
	kind: "interface" | "type";
	/** interface: body "{" index; type: first token of the type expression. */
	start: number;
	end: number;
	extendsRanges: Array<[number, number]>;
}

function typeDecls(tokens: readonly Token[]): Map<string, TypeDecl> {
	const out = new Map<string, TypeDecl>();
	for (let k = 0; k + 1 < tokens.length; k++) {
		if (isWord(tokens[k], "interface") && isIdent(tokens[k + 1])) {
			// `interface` can be an identifier elsewhere; require a following { or extends/generics.
			const name = tokens[k + 1].value;
			let j = k + 2;
			if (isPunct(tokens[j], "<")) j = skipAngles(tokens, j);
			if (j < 0) continue;
			const ext: Array<[number, number]> = [];
			if (isWord(tokens[j], "extends")) {
				let b = j + 1;
				while (b < tokens.length && !isPunct(tokens[b], "{")) {
					if (isPunct(tokens[b], "<")) {
						const after = skipAngles(tokens, b);
						if (after < 0) break;
						b = after;
						continue;
					}
					b++;
				}
				ext.push(...splitTop(tokens, j + 1, b, ","));
				j = b;
			}
			if (!isPunct(tokens[j], "{")) continue;
			const close = matchBracket(tokens, j);
			if (close < 0) continue;
			if (!out.has(name)) out.set(name, { kind: "interface", start: j, end: close, extendsRanges: ext });
			continue;
		}
		if (isWord(tokens[k], "type") && isIdent(tokens[k + 1]) && (isPunct(tokens[k + 2], "=") || isPunct(tokens[k + 2], "<"))) {
			const name = tokens[k + 1].value;
			let j = k + 2;
			if (isPunct(tokens[j], "<")) j = skipAngles(tokens, j);
			if (j < 0 || !isPunct(tokens[j], "=")) continue;
			let e = j + 1;
			// The alias ends at `;` or at the next top-level declaration keyword on a new line.
			let angle = 0;
			for (; e < tokens.length; e++) {
				const t = tokens[e];
				if (t.type === "punct") {
					if (t.value === "{" || t.value === "(" || t.value === "[") {
						const close = matchBracket(tokens, e);
						if (close < 0) break;
						e = close;
						continue;
					}
					if (t.value === "<") angle++;
					else if (t.value === ">") angle = Math.max(0, angle - 1);
					else if (t.value === ";" && angle === 0) break;
				}
				if (
					angle === 0 &&
					e > j + 1 &&
					t.line > tokens[e - 1].line &&
					(isWord(t, "export") || isWord(t, "type") || isWord(t, "interface") || isWord(t, "const") || isWord(t, "function") || isWord(t, "import") || isWord(t, "let") || isWord(t, "class"))
				)
					break;
			}
			if (!out.has(name)) out.set(name, { kind: "type", start: j + 1, end: e, extendsRanges: [] });
		}
	}
	return out;
}

interface Member {
	name: string;
	typeText: string;
	optional: boolean;
}

/** Members of an object type literal whose "{" is at tokens[open]. */
function objectTypeMembers(tokens: readonly Token[], src: string, open: number): Member[] {
	const close = matchBracket(tokens, open);
	if (close < 0) return [];
	const out: Member[] = [];
	let k = open + 1;
	while (k < close) {
		let t = tokens[k];
		if (isPunct(t, ";") || isPunct(t, ",")) {
			k++;
			continue;
		}
		if (isWord(t, "readonly") && tokens[k + 1] && !isPunct(tokens[k + 1], ":") && !isPunct(tokens[k + 1], "?")) {
			k++;
			t = tokens[k];
		}
		const nameTok = t;
		if (!nameTok || !(nameTok.type === "ident" || nameTok.type === "keyword" || nameTok.type === "string")) {
			k = skipMember(tokens, k, close);
			continue;
		}
		let j = k + 1;
		let optional = false;
		if (isPunct(tokens[j], "?")) {
			optional = true;
			j++;
		}
		if (!isPunct(tokens[j], ":")) {
			// method signature, call signature or something we don't read
			k = skipMember(tokens, k, close);
			continue;
		}
		const typeStart = j + 1;
		const typeEnd = skipMember(tokens, typeStart, close);
		let last = typeEnd - 1;
		while (last >= typeStart && (isPunct(tokens[last], ";") || isPunct(tokens[last], ","))) last--;
		if (last >= typeStart) {
			out.push({ name: nameTok.value, typeText: src.slice(tokens[typeStart].start, tokens[last].end).trim(), optional });
		}
		k = typeEnd;
	}
	return out;
}

/**
 * End of the member starting at k: the next top-level `;`/`,`, or the next
 * line that starts a new `name:` / `name?:` member (TS allows newline-only
 * separators).
 */
function skipMember(tokens: readonly Token[], k: number, close: number): number {
	let angle = 0;
	for (let e = k; e < close; e++) {
		const t = tokens[e];
		if (t.type === "punct") {
			if (t.value === "{" || t.value === "(" || t.value === "[") {
				const c = matchBracket(tokens, e);
				if (c < 0 || c >= close) return close;
				e = c;
				continue;
			}
			if (t.value === "<") angle++;
			else if (t.value === ">") angle = Math.max(0, angle - 1);
			else if (t.value === ">>") angle = Math.max(0, angle - 2);
			else if ((t.value === ";" || t.value === ",") && angle === 0) return e + 1;
		}
		if (e > k && angle === 0 && t.line > tokens[e - 1].line) {
			const prev = tokens[e - 1];
			const continues = prev.type === "punct" && ["|", "&", "<", ",", ":", "=>", "(", "?", "="].includes(prev.value);
			const startsMember =
				(t.type === "ident" || t.type === "keyword" || t.type === "string") &&
				(isPunct(tokens[e + 1], ":") || (isPunct(tokens[e + 1], "?") && isPunct(tokens[e + 2], ":")) || isPunct(tokens[e + 1], "(") || isWord(t, "readonly"));
			if (!continues && startsMember) return e;
		}
	}
	return close;
}

interface PropsTypeInfo {
	members: Member[];
	nativeElement?: string;
	omitted: Set<string>;
	acceptsChildren: boolean;
	variantPropsFrom: string[];
	resolved: boolean;
}

function resolveTypeExpr(
	tokens: readonly Token[],
	src: string,
	decls: Map<string, TypeDecl>,
	start: number,
	end: number,
	info: PropsTypeInfo,
	depth: number,
	seen: Set<string>,
): void {
	if (depth > 5 || start >= end) return;
	for (const [s, e] of splitTop(tokens, start, end, "&")) {
		for (const [us, ue] of splitTop(tokens, s, e, "|")) resolveTypePart(tokens, src, decls, us, ue, info, depth, seen);
	}
}

function genericArgs(tokens: readonly Token[], lt: number): Array<[number, number]> {
	const after = skipAngles(tokens, lt);
	if (after < 0) return [];
	return splitTop(tokens, lt + 1, after - 1, ",");
}

function resolveTypePart(
	tokens: readonly Token[],
	src: string,
	decls: Map<string, TypeDecl>,
	s: number,
	e: number,
	info: PropsTypeInfo,
	depth: number,
	seen: Set<string>,
): void {
	const t = tokens[s];
	if (!t) return;
	if (isPunct(t, "{")) {
		info.resolved = true;
		for (const m of objectTypeMembers(tokens, src, s)) if (!info.members.some((x) => x.name === m.name)) info.members.push(m);
		return;
	}
	if (isPunct(t, "(")) {
		const close = matchBracket(tokens, s);
		if (close > 0) resolveTypeExpr(tokens, src, decls, s + 1, close, info, depth + 1, seen);
		return;
	}
	if (!isIdent(t)) return;
	// Qualified name: React.ComponentProps → ComponentProps
	let j = s;
	let name = t.value;
	while (j + 2 < e && isPunct(tokens[j + 1], ".") && isIdent(tokens[j + 2])) {
		j += 2;
		name = tokens[j].value;
	}
	const lt = j + 1 < e && isPunct(tokens[j + 1], "<") ? j + 1 : -1;
	const args = lt > 0 ? genericArgs(tokens, lt) : [];
	if (/^ComponentProps(WithoutRef|WithRef)?$/.test(name) || name === "ComponentPropsWithoutRef") {
		info.resolved = true;
		const a = args[0];
		if (a && tokens[a[0]]?.type === "string") info.nativeElement = info.nativeElement ?? tokens[a[0]].value;
		return;
	}
	const attrs = name.match(/^(\w*)HTMLAttributes$/);
	if (attrs) {
		info.resolved = true;
		if (attrs[1] && ATTRIBUTES_ELEMENT[attrs[1]]) info.nativeElement = info.nativeElement ?? ATTRIBUTES_ELEMENT[attrs[1]];
		else if (!attrs[1] || attrs[1] === "All") {
			const a = args[0];
			const el = a ? tokens[a[0]]?.value.match(/^HTML(\w+)Element$/) : null;
			if (el && ELEMENT_INTERFACE[el[1]]) info.nativeElement = info.nativeElement ?? ELEMENT_INTERFACE[el[1]];
		}
		return;
	}
	if (name === "HTMLProps") {
		const a = args[0];
		const el = a ? tokens[a[0]]?.value.match(/^HTML(\w+)Element$/) : null;
		if (el && ELEMENT_INTERFACE[el[1]]) info.nativeElement = info.nativeElement ?? ELEMENT_INTERFACE[el[1]];
		info.resolved = true;
		return;
	}
	if (name === "PropsWithChildren") {
		info.acceptsChildren = true;
		info.resolved = true;
		if (args[0]) resolveTypeExpr(tokens, src, decls, args[0][0], args[0][1], info, depth + 1, seen);
		return;
	}
	if (name === "Omit") {
		if (args[1]) for (let k = args[1][0]; k < args[1][1]; k++) if (tokens[k].type === "string") info.omitted.add(tokens[k].value);
		if (args[0]) resolveTypeExpr(tokens, src, decls, args[0][0], args[0][1], info, depth + 1, seen);
		return;
	}
	if (name === "Partial" || name === "Readonly" || name === "Required") {
		if (args[0]) resolveTypeExpr(tokens, src, decls, args[0][0], args[0][1], info, depth + 1, seen);
		return;
	}
	if (name === "VariantProps") {
		info.resolved = true;
		const a = args[0];
		if (a && isWord(tokens[a[0]], "typeof") && isIdent(tokens[a[0] + 1])) info.variantPropsFrom.push(tokens[a[0] + 1].value);
		return;
	}
	const decl = decls.get(name);
	if (decl && !seen.has(name)) {
		seen.add(name);
		info.resolved = true;
		if (decl.kind === "interface") {
			for (const m of objectTypeMembers(tokens, src, decl.start)) if (!info.members.some((x) => x.name === m.name)) info.members.push(m);
			for (const [es, ee] of decl.extendsRanges) resolveTypePart(tokens, src, decls, es, ee, info, depth + 1, seen);
		} else {
			resolveTypeExpr(tokens, src, decls, decl.start, decl.end, info, depth + 1, seen);
		}
	}
}

const NODE_TYPE = /^(?:React\.)?(?:ReactNode|ReactElement(?:<.*>)?|ReactChild|ReactPortal|ComponentType<.*>|FC<.*>|ElementType(?:<.*>)?)$|^JSX\.Element$/s;

function classifyType(
	typeText: string,
	tokens: readonly Token[],
	src: string,
	decls: Map<string, TypeDecl>,
): Pick<CodePropModel, "kind" | "values"> {
	const parts = splitUnionText(typeText).filter((p) => p !== "undefined" && p !== "null");
	if (parts.length === 0) return { kind: "other" };
	if (parts.length === 1) {
		const p = parts[0];
		if (p === "string") return { kind: "string" };
		if (p === "number") return { kind: "number" };
		if (p === "boolean") return { kind: "boolean" };
		if (NODE_TYPE.test(p)) return { kind: "node" };
	}
	if (parts.every((p) => p === "true" || p === "false")) return { kind: "boolean" };
	const values: string[] = [];
	for (const p of parts) {
		const lit = p.match(/^(['"])(.*)\1$/s);
		if (lit) {
			values.push(lit[2]);
			continue;
		}
		if (/^-?\d+(\.\d+)?$/.test(p)) {
			values.push(p);
			continue;
		}
		const alias = decls.get(p);
		if (alias && alias.kind === "type") {
			const inner = classifyType(src.slice(tokens[alias.start].start, tokens[Math.max(alias.start, alias.end - 1)].end), tokens, src, new Map([...decls].filter(([n]) => n !== p)));
			if (inner.kind === "enum" && inner.values) {
				values.push(...inner.values);
				continue;
			}
		}
		return { kind: parts.every((x) => NODE_TYPE.test(x)) ? "node" : "other" };
	}
	return { kind: "enum", values };
}

/** Top-level `|` split of type text (quotes, brackets and generics respected). */
function splitUnionText(text: string): string[] {
	const out: string[] = [];
	let depth = 0;
	let quote: string | null = null;
	let cur = "";
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (quote) {
			cur += c;
			if (c === "\\") {
				cur += text[++i] ?? "";
				continue;
			}
			if (c === quote) quote = null;
			continue;
		}
		if (c === "'" || c === '"' || c === "`") quote = c;
		else if ("<({[".includes(c)) depth++;
		else if (">)}]".includes(c)) depth--;
		else if (c === "|" && depth === 0) {
			if (cur.trim()) out.push(cur.trim());
			cur = "";
			continue;
		}
		cur += c;
	}
	if (cur.trim()) out.push(cur.trim());
	return out;
}

// ---------------------------------------------------------------------------
// Component signature, defaults
// ---------------------------------------------------------------------------

interface Signature {
	/** Type expression of the first parameter. */
	typeRange?: [number, number];
	/** Destructuring pattern "{" index of the first parameter. */
	pattern?: number;
	/** forwardRef<Ref, Props> props argument. */
	forwardRefProps?: [number, number];
}

function findSignature(tokens: readonly Token[], local: string): Signature {
	const sig: Signature = {};
	const readParams = (open: number) => {
		const close = matchBracket(tokens, open);
		if (close < 0) return;
		const first = splitTop(tokens, open + 1, close, ",")[0];
		if (!first) return;
		let [s, e] = first;
		if (isPunct(tokens[s], "{")) {
			sig.pattern = s;
			const pc = matchBracket(tokens, s);
			if (pc < 0) return;
			s = pc + 1;
		} else if (isIdent(tokens[s])) s++;
		if (isPunct(tokens[s], "?")) s++;
		if (isPunct(tokens[s], ":") && s + 1 < e) {
			// Strip a default value `= {}` after the type.
			const eq = splitTop(tokens, s + 1, e, "=")[0];
			sig.typeRange = eq ? [eq[0], eq[1]] : [s + 1, e];
		}
	};
	for (let k = 0; k < tokens.length; k++) {
		// function Local(…)
		if (isWord(tokens[k], "function") && tokens[k + 1]?.value === local) {
			let j = k + 2;
			if (isPunct(tokens[j], "<")) j = skipAngles(tokens, j);
			if (j > 0 && isPunct(tokens[j], "(")) readParams(j);
			return sig;
		}
		// const Local = (…) => / = forwardRef<…>((…) => / = memo(function (…)
		if ((isWord(tokens[k], "const") || isWord(tokens[k], "let")) && tokens[k + 1]?.value === local) {
			let j = k + 2;
			if (isPunct(tokens[j], ":")) {
				// const Button: React.FC<ButtonProps> = …
				let a = j + 1;
				while (a < tokens.length && !isPunct(tokens[a], "=")) {
					if (isPunct(tokens[a], "<")) {
						const args = genericArgs(tokens, a);
						if (args[0]) sig.forwardRefProps = args[args.length - 1];
						a = skipAngles(tokens, a);
						if (a < 0) return sig;
						continue;
					}
					a++;
				}
				j = a;
			}
			if (!isPunct(tokens[j], "=")) return sig;
			j++;
			for (let guard = 0; guard < 6; guard++) {
				if (isWord(tokens[j], "React") && isPunct(tokens[j + 1], ".")) j += 2;
				if ((isWord(tokens[j], "forwardRef") || isWord(tokens[j], "memo")) && (isPunct(tokens[j + 1], "(") || isPunct(tokens[j + 1], "<"))) {
					const isFwd = isWord(tokens[j], "forwardRef");
					j++;
					if (isPunct(tokens[j], "<")) {
						const args = genericArgs(tokens, j);
						if (isFwd && args[1]) sig.forwardRefProps = args[1];
						j = skipAngles(tokens, j);
						if (j < 0) return sig;
					}
					if (isPunct(tokens[j], "(")) j++;
					continue;
				}
				if (isWord(tokens[j], "function")) {
					j++;
					if (isIdent(tokens[j])) j++;
					continue;
				}
				if (isWord(tokens[j], "async")) {
					j++;
					continue;
				}
				break;
			}
			if (isPunct(tokens[j], "<")) j = skipAngles(tokens, j);
			if (j > 0 && isPunct(tokens[j], "(")) readParams(j);
			else if (isIdent(tokens[j]) && isPunct(tokens[j + 1], "=>")) {
				/* single untyped param */
			}
			return sig;
		}
	}
	return sig;
}

type Literal = string | number | boolean;

function literalAt(t: Token | undefined, next: Token | undefined): Literal | undefined {
	if (!t) return undefined;
	const terminal = !next || isPunct(next, ",") || isPunct(next, "}") || isPunct(next, ";");
	if (!terminal) return undefined;
	if (t.type === "string" || t.type === "template-full") return t.value;
	if (t.type === "number") {
		const n = Number(t.value.replace(/_/g, ""));
		return Number.isFinite(n) ? n : undefined;
	}
	if (isWord(t, "true")) return true;
	if (isWord(t, "false")) return false;
	return undefined;
}

/** `{ a: lit, b: lit }` literal entries of the object at tokens[open]. */
function literalObject(tokens: readonly Token[], open: number): Map<string, Literal> {
	const out = new Map<string, Literal>();
	const close = matchBracket(tokens, open);
	if (close < 0) return out;
	for (const [s, e] of splitTop(tokens, open + 1, close, ",")) {
		const key = tokens[s];
		if (!key || !(key.type === "ident" || key.type === "string" || key.type === "keyword") || !isPunct(tokens[s + 1], ":")) continue;
		if (e - (s + 2) !== 1) continue;
		const v = literalAt(tokens[s + 2], tokens[s + 3]);
		if (v !== undefined) out.set(key.value, v);
	}
	return out;
}

function destructuringDefaults(tokens: readonly Token[], open: number): Map<string, Literal> {
	const out = new Map<string, Literal>();
	const close = matchBracket(tokens, open);
	if (close < 0) return out;
	for (const [s, e] of splitTop(tokens, open + 1, close, ",")) {
		// name = lit  |  name: alias = lit
		let n = s;
		const name = tokens[n];
		if (!isIdent(name)) continue;
		if (isPunct(tokens[n + 1], ":") && isIdent(tokens[n + 2])) n += 2;
		if (!isPunct(tokens[n + 1], "=") || e - (n + 2) !== 1) continue;
		const v = literalAt(tokens[n + 2], tokens[n + 3]);
		if (v !== undefined) out.set(name.value, v);
	}
	return out;
}

/** cva defaultVariants for the cva call assigned to `varName` (or the only one). */
function cvaDefaults(tokens: readonly Token[], varName?: string): Map<string, Literal> {
	const calls: Array<{ name: string; open: number }> = [];
	for (let k = 0; k + 3 < tokens.length; k++) {
		if ((isWord(tokens[k], "const") || isWord(tokens[k], "let")) && isIdent(tokens[k + 1]) && isPunct(tokens[k + 2], "=") && isWord(tokens[k + 3], "cva") && isPunct(tokens[k + 4], "(")) {
			calls.push({ name: tokens[k + 1].value, open: k + 4 });
		}
	}
	const call = (varName ? calls.find((c) => c.name === varName) : undefined) ?? (calls.length === 1 ? calls[0] : undefined);
	if (!call) return new Map();
	const close = matchBracket(tokens, call.open);
	for (let k = call.open; k < close; k++) {
		if (isWord(tokens[k], "defaultVariants") && isPunct(tokens[k + 1], ":") && isPunct(tokens[k + 2], "{")) return literalObject(tokens, k + 2);
	}
	return new Map();
}

function defaultPropsOf(tokens: readonly Token[], local: string): Map<string, Literal> {
	for (let k = 0; k + 4 < tokens.length; k++) {
		if (tokens[k].value === local && isPunct(tokens[k + 1], ".") && isWord(tokens[k + 2], "defaultProps") && isPunct(tokens[k + 3], "=") && isPunct(tokens[k + 4], "{")) {
			return literalObject(tokens, k + 4);
		}
	}
	return new Map();
}

// ---------------------------------------------------------------------------
// React model
// ---------------------------------------------------------------------------

/** Figma's base name for matching: last "/" segment, variant suffix removed. */
export function figmaBaseName(figmaName: string): string {
	let seg = String(figmaName).split("/").pop() ?? "";
	if (seg.includes("=")) seg = seg.split(",")[0];
	return seg.trim();
}

function pascal(s: string): string {
	const out = s
		.replace(/[^A-Za-z0-9]+/g, " ")
		.trim()
		.split(/\s+/)
		.map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
		.join("");
	return /^[A-Za-z_$]/.test(out) ? out : `C${out}`;
}

const SKIP_PROP = /^(on[A-Z].*|className|style|ref|key)$/;

export interface ReactModelOptions {
	exportName?: string;
	figmaName: string;
	/** Repo-relative POSIX source path. */
	path?: string;
}

export function reactCodeModel(src: string, opts: ReactModelOptions): CodeModel {
	if (src.length > LIMITS.codeComponentSourceBytes) {
		throw new CcError("CC_INPUT_TOO_LARGE", `Component sources are limited to ${LIMITS.codeComponentSourceBytes / 1024} KB.`);
	}
	const { tokens } = tokenize(src, { jsx: true });
	const depths = depthsOf(tokens);
	const exports = exportsFromTokens(tokens, depths);
	const base = figmaBaseName(opts.figmaName);
	let chosen: ReactExport | undefined;
	let exportMatched = false;
	if (opts.exportName) {
		chosen = exports.find((e) => e.name === opts.exportName) ?? exports.find((e) => e.local === opts.exportName);
		exportMatched = !!chosen;
		if (!chosen) chosen = { name: opts.exportName, local: opts.exportName, kind: "named" };
	}
	if (!chosen) {
		chosen = exports.find((e) => norm(e.name) === norm(base) || norm(e.local) === norm(base));
		exportMatched = !!chosen;
	}
	if (!chosen) {
		const defaults = exports.filter((e) => e.kind === "default");
		if (defaults.length === 1) {
			chosen = defaults[0];
			exportMatched = true;
		}
	}
	let lowConfidence = false;
	if (!chosen) {
		chosen = exports.find((e) => /^[A-Z]/.test(e.name));
		lowConfidence = true;
	}
	const componentName = chosen ? (chosen.kind === "default" && !/^[A-Z]/.test(chosen.name) ? pascal(base) : chosen.name) : pascal(base);
	const local = chosen?.local ?? componentName;
	const exportKind: CodeModel["exportKind"] = chosen && exports.includes(chosen) ? chosen.kind : "unknown";

	// Props type: <Local>Props, else the forwardRef generic, else the first parameter's annotation.
	const decls = typeDecls(tokens);
	const sig = findSignature(tokens, local);
	const info: PropsTypeInfo = { members: [], omitted: new Set(), acceptsChildren: false, variantPropsFrom: [], resolved: false };
	const namedProps = decls.has(`${local}Props`) ? `${local}Props` : decls.has(`${componentName}Props`) ? `${componentName}Props` : undefined;
	if (sig.typeRange) resolveTypeExpr(tokens, src, decls, sig.typeRange[0], sig.typeRange[1], info, 0, new Set());
	else if (sig.forwardRefProps) resolveTypeExpr(tokens, src, decls, sig.forwardRefProps[0], sig.forwardRefProps[1], info, 0, new Set());
	if (!info.resolved && namedProps) {
		const d = decls.get(namedProps);
		if (d) {
			const seen = new Set<string>([namedProps]);
			info.resolved = true;
			if (d.kind === "interface") {
				info.members.push(...objectTypeMembers(tokens, src, d.start));
				for (const [es, ee] of d.extendsRanges) resolveTypePart(tokens, src, decls, es, ee, info, 1, seen);
			} else resolveTypeExpr(tokens, src, decls, d.start, d.end, info, 1, seen);
		}
	}

	// Enum/boolean props from the adherence module (cva variants + TS literal unions).
	const comp = reactComponentFromSource(src, local);
	const memberNames = new Set(info.members.map((m) => m.name));
	const cvaNames = new Set(info.variantPropsFrom.length ? cvaProps(src).map((p) => p.name) : []);
	const props: CodePropModel[] = [];
	const seenNames = new Set<string>();
	for (const p of comp.props) {
		// With a resolved props type, keep only its own members (other *Props types in the file belong to other components).
		if (info.resolved && !memberNames.has(p.name) && !cvaNames.has(p.name)) continue;
		if (SKIP_PROP.test(p.name) || p.name === "children") continue;
		props.push({ name: p.name, kind: p.kind, ...(p.values ? { values: [...p.values] } : {}), typeText: p.typeText });
		seenNames.add(p.name);
	}
	let acceptsChildren = info.acceptsChildren;
	for (const m of info.members) {
		if (m.name === "children") {
			acceptsChildren = true;
			continue;
		}
		if (seenNames.has(m.name) || SKIP_PROP.test(m.name)) continue;
		const cls = classifyType(m.typeText, tokens, src, decls);
		props.push({ name: m.name, kind: cls.kind, ...(cls.values ? { values: cls.values } : {}), typeText: m.typeText.slice(0, 200) });
		seenNames.add(m.name);
	}

	// Defaults: cva defaultVariants, then destructuring defaults, then defaultProps.
	const cvaVar = info.variantPropsFrom[0] ?? `${local[0].toLowerCase()}${local.slice(1)}Variants`;
	const defaults = new Map<string, Literal>(cvaDefaults(tokens, cvaVar));
	if (sig.pattern !== undefined) for (const [k, v] of destructuringDefaults(tokens, sig.pattern)) defaults.set(k, v);
	for (const [k, v] of defaultPropsOf(tokens, local)) if (!defaults.has(k)) defaults.set(k, v);
	for (const p of props) if (defaults.has(p.name)) p.default = defaults.get(p.name);

	const nativeElement = info.nativeElement;
	if (nativeElement && !VOID_ELEMENTS.has(nativeElement)) acceptsChildren = true;
	const nativeProps = nativeElement ? nativePropsFor(nativeElement, info.omitted) : [];

	let confidence: CodeModel["confidence"] = "low";
	if (!lowConfidence && exportMatched) {
		if (info.resolved && (info.members.length > 0 || nativeElement)) confidence = "high";
		else if (props.length > 0 || info.resolved) confidence = "medium";
	}
	const model: CodeModel = {
		framework: "react",
		componentName,
		exportKind,
		acceptsChildren,
		props,
		slots: [],
		nativeProps,
		confidence,
	};
	if (nativeElement) model.nativeElement = nativeElement;
	if (opts.path) model.sourcePath = opts.path;
	return model;
}

// ---------------------------------------------------------------------------
// Web components (Custom Elements Manifest)
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined);
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function cemDefault(raw: string | undefined): Literal | undefined {
	if (raw === undefined) return undefined;
	const t = raw.trim();
	if (t === "true") return true;
	if (t === "false") return false;
	if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
	const q = t.match(/^(['"`])(.*)\1$/s);
	if (q) return q[2];
	return undefined;
}

function stripNullish(typeText: string): string {
	return splitUnionText(typeText)
		.filter((p) => p !== "undefined" && p !== "null")
		.join(" | ");
}

export interface CemModelOptions {
	tagName?: string;
	className?: string;
	figmaName: string;
}

export function cemCodeModel(cem: unknown, opts: CemModelOptions): CodeModel | null {
	const decls: Obj[] = [];
	for (const mod of asArr(asObj(cem)?.modules)) {
		for (const d of asArr(asObj(mod)?.declarations)) {
			const dec = asObj(d);
			if (dec && (asStr(dec.tagName) || dec.customElement === true)) decls.push(dec);
		}
	}
	let dec: Obj | undefined;
	if (opts.tagName) dec = decls.find((d) => d.tagName === opts.tagName);
	if (!dec && opts.className) dec = decls.find((d) => d.name === opts.className);
	if (!dec) {
		const hit = indexCem(cem).get(norm(figmaBaseName(opts.figmaName)));
		if (hit) dec = decls.find((d) => (hit.tagName && d.tagName === hit.tagName) || (hit.className && d.name === hit.className));
	}
	if (!dec) return null;
	const props: CodePropModel[] = [];
	const add = (name: string, attribute: string | undefined, typeText: string, def: string | undefined) => {
		if (!name || name.startsWith("_") || props.some((p) => p.name === name)) return;
		const clean = stripNullish(typeText);
		const kind = parseTypeText(clean);
		const p: CodePropModel = { name, kind: kind.kind, typeText: typeText.slice(0, 200) };
		if (kind.values) p.values = kind.values;
		if (attribute) p.attribute = attribute;
		const d = cemDefault(def);
		if (d !== undefined) p.default = d;
		props.push(p);
	};
	for (const a of asArr(dec.attributes)) {
		const o = asObj(a);
		if (!o) continue;
		const attr = asStr(o.name);
		add(asStr(o.fieldName) ?? attr ?? "", attr, asStr(asObj(o.type)?.text) ?? "", asStr(o.default));
	}
	for (const m of asArr(dec.members)) {
		const o = asObj(m);
		if (!o || o.kind !== "field" || o.static === true || o.privacy === "private" || o.privacy === "protected") continue;
		const attr = asStr(o.attribute);
		if (!attr) continue;
		add(asStr(o.name) ?? "", attr, asStr(asObj(o.type)?.text) ?? "", asStr(o.default));
	}
	const slots = asArr(dec.slots).map((s) => asStr(asObj(s)?.name) ?? "");
	const tagName = asStr(dec.tagName);
	const className = asStr(dec.name);
	const model: CodeModel = {
		framework: "web-components",
		componentName: className ?? pascal(tagName ?? figmaBaseName(opts.figmaName)),
		exportKind: "named",
		acceptsChildren: slots.includes(""),
		props,
		slots,
		nativeProps: [],
		confidence: props.length > 0 || slots.length > 0 ? "high" : "medium",
		discoveredBy: "cem",
	};
	if (tagName) model.tagName = tagName;
	return model;
}

/**
 * A React component made with @lit/react's `createComponent({ elementClass })`
 * declares no props of its own: they are the custom element's properties. This
 * finds the element class (through an `import { X as Y }` alias) and a literal
 * tagName, so the props can come from the Custom Elements Manifest.
 */
export function litWrapperTarget(src: string, exportName?: string): { className: string; tagName?: string } | null {
	const imp = /import\s*\{([^}]*)\}\s*from\s*["']@lit\/react["']/.exec(src);
	if (!imp) return null;
	// The local name createComponent is imported under (import { createComponent as wrap }).
	let fn = "createComponent";
	for (const part of imp[1].split(",")) {
		const mm = /^\s*createComponent(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(part);
		if (mm) fn = mm[1] ?? "createComponent";
	}
	if (!new RegExp(`\\b${fn.replace(/\$/g, "\\$")}\\s*\\(`).test(src)) return null;
	let block = src;
	if (exportName && /^[A-Za-z_$][\w$]*$/.test(exportName)) {
		const m = new RegExp(`\\b${exportName.replace(/\$/g, "\\$")}\\s*=\\s*${fn.replace(/\$/g, "\\$")}\\s*\\(`).exec(src);
		if (m) block = src.slice(m.index, m.index + 2_000);
	}
	const ec = /\belementClass\s*:\s*([A-Za-z_$][\w$]*)/.exec(block);
	if (!ec) return null;
	const local = ec[1];
	let className = local;
	for (const im of src.matchAll(/import\s*(?:type\s+)?\{([^}]*)\}\s*from\s*["'][^"']+["']/g)) {
		for (const part of im[1].split(",")) {
			const mm = /^\s*([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)\s*$/.exec(part);
			if (mm && mm[2] === local) className = mm[1];
		}
	}
	const tag = /\btagName\s*:\s*["']([a-z][a-z0-9]*-[\w-]*)["']/.exec(block);
	return { className, ...(tag ? { tagName: tag[1] } : {}) };
}

/** The @lit/react wrapper's model with the element's props, slots and children from the CEM, or null. */
export function withLitWrapperProps(model: CodeModel, src: string, cem: unknown, figmaName: string): CodeModel | null {
	const target = litWrapperTarget(src, model.componentName);
	if (!target) return null;
	const wc = cemCodeModel(cem, { className: target.className, ...(target.tagName ? { tagName: target.tagName } : {}), figmaName });
	if (!wc) return null;
	return {
		...model,
		props: wc.props,
		slots: wc.slots,
		acceptsChildren: model.acceptsChildren || wc.acceptsChildren,
		confidence: wc.props.length > 0 ? "high" : model.confidence,
	};
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

const DEFAULT_COMPONENT_DIRS = [
	"src/components",
	"components",
	"src/ui",
	"lib/components",
	"src/lib/components",
	"app/components",
	"packages/*/src/components",
];
const SOURCE_EXT = /\.(tsx|jsx)$/;
const TEST_FILE = /(\.(test|spec|stories)\.[jt]sx?$)|(^|\/)(__tests__|__mocks__|stories)(\/|$)/;

export interface DiscoverOptions {
	/** "fileKey:nodeId" of the Figma component, for the existing-doc lookup. */
	nodeKey?: string;
	label?: string;
	manifestPath?: string;
	manifestJson?: string;
	componentsDir?: string;
	figma?: FigmaComponentContext;
	mappingOptions?: MappingOptions;
}

export interface DiscoverResult {
	model?: CodeModel;
	candidates: Array<{ path: string; name: string; matchedBy: string; score: number }>;
	notes: string[];
}

async function readInside(fs: FsPort, root: string, rel: string, max: number, field: string): Promise<string | null> {
	try {
		const abs = await resolveInsideRoot(fs, root, rel, { mustExist: true, field });
		const st = await fs.lstat(abs);
		if (!st?.isFile) return null;
		return await fs.readText(abs, max);
	} catch (e) {
		if (e instanceof CcError && e.code === "CC_INPUT_TOO_LARGE") throw e;
		return null;
	}
}

/** Path inside the repo a `// source=` value points at (repo-relative or a repo URL). */
export function sourceToRepoPath(source: string, docFile: string): string[] {
	const out: string[] = [];
	const s = source.trim();
	if (/^[a-z][a-z0-9+.-]*:/i.test(s)) {
		let url: URL;
		try {
			url = new URL(s);
		} catch {
			return out;
		}
		const azure = url.searchParams.get("path");
		const m = url.pathname.match(/\/(?:-\/)?(?:blob|tree)\/[^/]+\/(.+)$/) ?? url.pathname.match(/\/src\/[^/]+\/(.+)$/);
		const rel = azure ? azure.replace(/^\/+/, "") : m ? decodeURIComponent(m[1]) : null;
		if (rel) out.push(posix.normalize(rel));
		return out;
	}
	const clean = s.replace(/\\/g, "/");
	if (clean.startsWith("/")) return out;
	out.push(posix.normalize(clean));
	out.push(posix.normalize(posix.join(posix.dirname(docFile), clean)));
	return out.filter((p) => !p.startsWith("../") && p !== "..");
}

async function walkComponentDirs(fs: FsPort, root: string, projectDir: string, dirs: string[]): Promise<string[]> {
	const p = pathFor(fs);
	const files: string[] = [];
	const visit = async (relDir: string, depth: number): Promise<void> => {
		if (files.length >= 5000 || depth > 6) return;
		let entries: Awaited<ReturnType<FsPort["readdir"]>>;
		try {
			entries = await fs.readdir(fromRepoRelative(root, relDir, p));
		} catch {
			return;
		}
		entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const e of entries) {
			if (files.length >= 5000) return;
			if (e.type === "symlink" || e.type === "other") continue;
			const rel = relDir === "." ? e.name : `${relDir}/${e.name}`;
			if (e.type === "dir") {
				if (e.name === "node_modules" || e.name.startsWith(".")) continue;
				await visit(rel, depth + 1);
			} else if (SOURCE_EXT.test(e.name) && !TEST_FILE.test(rel)) files.push(rel);
		}
	};
	const expanded: string[] = [];
	for (const d of dirs) {
		const joined = projectDir === "." ? d : `${projectDir}/${d}`;
		const star = joined.indexOf("*");
		if (star < 0) {
			expanded.push(joined);
			continue;
		}
		// One-level "*": packages/*/src/components
		const before = joined.slice(0, star).replace(/\/$/, "") || ".";
		const after = joined.slice(star + 1).replace(/^\//, "");
		try {
			for (const e of await fs.readdir(fromRepoRelative(root, before, p))) {
				if (e.type === "dir" && !e.name.startsWith(".") && e.name !== "node_modules")
					expanded.push(`${before === "." ? "" : `${before}/`}${e.name}${after ? `/${after}` : ""}`);
			}
		} catch {
			/* missing folder */
		}
	}
	for (const d of expanded) {
		const st = await fs.lstat(fromRepoRelative(root, d, p));
		if (st?.isDirectory) await visit(d, 0);
	}
	return [...new Set(files)];
}

function componentNameForFile(rel: string): string | undefined {
	const baseName = posix.basename(rel);
	if (/^index\.(tsx|jsx)$/.test(baseName)) return componentNamesFromFiles([posix.basename(posix.dirname(rel))])[0];
	return componentNamesFromFiles([baseName])[0];
}

/**
 * Find the code component for a Figma component (Local Mode): an existing doc's
 * `// source=`, then a Custom Elements Manifest, then a bounded walk of common
 * component folders paired by name. Ambiguity returns candidates, not a guess.
 */
export async function discoverCodeComponent(
	fs: FsPort,
	root: string,
	cfg: LoadedConfig,
	index: CodeConnectIndex | null,
	figmaName: string,
	opts: DiscoverOptions = {},
): Promise<DiscoverResult> {
	const notes: string[] = [];
	// An @lit/react wrapper's props are its custom element's: read them from the manifest (loaded once).
	let litCem: unknown | undefined;
	const litEnrich = async (model: CodeModel, src: string): Promise<CodeModel> => {
		if (model.props.length > 0) return model;
		const target = litWrapperTarget(src, model.componentName);
		if (!target) return model;
		if (litCem === undefined) {
			litCem = null;
			const text =
				opts.manifestJson !== undefined
					? opts.manifestJson.length <= LIMITS.cemBytes
						? opts.manifestJson
						: null
					: await readInside(fs, root, opts.manifestPath ?? (cfg.projectDir === "." ? "custom-elements.json" : `${cfg.projectDir}/custom-elements.json`), LIMITS.cemBytes, "manifestPath");
			if (text !== null) {
				try {
					litCem = JSON.parse(text);
				} catch {
					litCem = null;
				}
			}
		}
		const enriched = litCem ? withLitWrapperProps(model, src, litCem, figmaName) : null;
		if (enriched) return enriched;
		const note = `${model.componentName} wraps the custom element ${target.className} with @lit/react, so its props are the element's. Pass manifestPath (the web components' custom-elements.json) or manifestJson to read them.`;
		if (!notes.includes(note)) notes.push(note);
		return model;
	};
	// 1. An existing doc for this node.
	if (index && opts.nodeKey) {
		const docs = (index.byNode.get(opts.nodeKey) ?? []).filter((d) => !opts.label || d.label === opts.label);
		for (const doc of docs) {
			if (!doc.source) continue;
			for (const rel of sourceToRepoPath(doc.source, doc.file)) {
				if (!SOURCE_EXT.test(rel) && !/\.(ts|js)$/.test(rel)) continue;
				const src = await readInside(fs, root, rel, LIMITS.codeComponentSourceBytes, "source");
				if (src === null) continue;
				let model = reactCodeModel(src, { exportName: doc.component && /^[A-Za-z_$][\w$]*$/.test(doc.component) ? doc.component : undefined, figmaName, path: rel });
				model = await litEnrich(model, src);
				model.discoveredBy = "existing-doc";
				return { model, candidates: [], notes };
			}
		}
	}
	// 2. Custom Elements Manifest.
	let cemText: string | null = null;
	if (opts.manifestJson !== undefined) {
		if (opts.manifestJson.length > LIMITS.cemBytes) throw new CcError("CC_INPUT_TOO_LARGE", "manifestJson is limited to 10 MB.");
		cemText = opts.manifestJson;
	} else if (opts.manifestPath) {
		cemText = await readInside(fs, root, opts.manifestPath, LIMITS.cemBytes, "manifestPath");
		if (cemText === null) notes.push(`manifestPath ${opts.manifestPath} couldn't be read.`);
	} else {
		const rel = cfg.projectDir === "." ? "custom-elements.json" : `${cfg.projectDir}/custom-elements.json`;
		cemText = await readInside(fs, root, rel, LIMITS.cemBytes, "manifestPath");
	}
	if (cemText !== null) {
		let cem: unknown;
		try {
			cem = JSON.parse(cemText);
		} catch {
			notes.push("The Custom Elements Manifest isn't valid JSON.");
		}
		const model = cem ? cemCodeModel(cem, { figmaName }) : null;
		if (model) return { model, candidates: [], notes };
	}
	// 3. Candidate folders.
	let dirs: string[];
	if (opts.componentsDir) dirs = [opts.componentsDir.replace(/\/+$/, "")];
	else {
		const prefixes = Object.keys(cfg.cc.importPaths && typeof cfg.cc.importPaths === "object" ? cfg.cc.importPaths : {})
			.map((k) => staticPrefix(k))
			.filter((k) => k.length > 0);
		dirs = prefixes.length ? [...new Set(prefixes)] : DEFAULT_COMPONENT_DIRS;
	}
	const files = await walkComponentDirs(fs, root, cfg.projectDir, dirs);
	const byName = new Map<string, string[]>();
	for (const f of files) {
		const n = componentNameForFile(f);
		if (!n) continue;
		byName.set(n, [...(byName.get(n) ?? []), f]);
	}
	const entry: CatalogEntry = { name: figmaName, key: "figma", type: "COMPONENT_SET", source: "local" };
	const pair = pairLibraries([entry], [...byName.keys()]).pairs[0];
	if (!pair) return { candidates: [], notes };
	const paths = byName.get(pair.code) ?? [];
	const scored: Array<{ path: string; name: string; matchedBy: string; score: number; model: CodeModel }> = [];
	for (const rel of paths.slice(0, 20)) {
		const src = await readInside(fs, root, rel, LIMITS.codeComponentSourceBytes, "source");
		if (src === null) continue;
		const model = await litEnrich(reactCodeModel(src, { figmaName, path: rel }), src);
		let score = model.props.length;
		if (opts.figma && opts.mappingOptions) {
			const plan = planMapping(opts.figma, model, opts.mappingOptions);
			score = plan.bindings.filter((b) => b.kind !== "omitted").length;
		}
		scored.push({ path: rel, name: model.componentName, matchedBy: pair.matchedBy, score, model });
	}
	scored.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1));
	const candidates = scored.map(({ path, name, matchedBy, score }) => ({ path, name, matchedBy, score }));
	if (scored.length === 1) {
		const model = scored[0].model;
		if (model.confidence === "high") model.confidence = "medium";
		model.discoveredBy = pair.matchedBy;
		return { model, candidates: [], notes };
	}
	if (scored.length > 1 && scored[0].score - scored[1].score >= 2) {
		const model = scored[0].model;
		if (model.confidence === "high") model.confidence = "medium";
		model.discoveredBy = pair.matchedBy;
		return { model, candidates, notes };
	}
	if (scored.length > 1) notes.push(`Several components named ${pair.code} were found; pass codeComponent.path to pick one.`);
	return { candidates, notes };
}

/**
 * Component source files in a project's discovery folders (or `componentsDir`)
 * with the component name each is paired by: the same bounded walk discovery
 * uses, done once so audit can suggest counterparts for a whole library.
 */
export async function listComponentFiles(
	fs: FsPort,
	root: string,
	cfg: Pick<LoadedConfig, "projectDir" | "cc">,
	componentsDir?: string,
): Promise<Array<{ path: string; name: string }>> {
	let dirs: string[];
	if (componentsDir) dirs = [componentsDir.replace(/\/+$/, "")];
	else {
		const prefixes = Object.keys(cfg.cc.importPaths && typeof cfg.cc.importPaths === "object" ? cfg.cc.importPaths : {})
			.map((k) => staticPrefix(k))
			.filter((k) => k.length > 0);
		dirs = prefixes.length ? [...new Set(prefixes)] : DEFAULT_COMPONENT_DIRS;
	}
	const out: Array<{ path: string; name: string }> = [];
	for (const f of await walkComponentDirs(fs, root, cfg.projectDir, dirs)) {
		const name = componentNameForFile(f);
		if (name) out.push({ path: f, name });
	}
	return out;
}

// ---------------------------------------------------------------------------
// Import specifier
// ---------------------------------------------------------------------------

/** CLI `mapImportPath`: partial match of importPaths keys from the end of the path. */
export function mapImportPath(filePath: string, importPaths: Record<string, unknown> | undefined): string | null {
	const isMatch = (patternParts: string[], pathParts: string[]): boolean => {
		let pat = patternParts;
		let pth = pathParts;
		if (pat[0] === "*") {
			if (pat.length === 1) return true;
			const index = pth.indexOf(pat[1]);
			if (index === -1) return false;
			pat = pat.slice(1);
			pth = pth.slice(index);
		}
		for (let i = 0; i < pat.length; i++) if (pat[i] !== pth[i]) return false;
		return true;
	};
	for (const [key, value] of Object.entries(importPaths ?? {})) {
		if (typeof value !== "string") continue;
		const patternParts = key.split("/").reverse();
		const pathParts = filePath.split("/").reverse();
		if (pathParts.length < patternParts.length) continue;
		if (isMatch(patternParts, pathParts)) {
			if (value.endsWith("*")) return `${value.slice(0, -1)}${pathParts[0].split(".")[0]}`;
			return value;
		}
	}
	return null;
}

export interface ImportResolution {
	importFrom?: string;
	importSource: NonNullable<CodeModel["importSource"]>;
	warning?: string;
}

function entryPoints(pkg: Obj): string[] {
	const out: string[] = [];
	const main = asStr(pkg.main) ?? asStr(pkg.module);
	if (main) out.push(main);
	const exp = pkg.exports;
	const pick = (v: unknown): void => {
		if (typeof v === "string") out.push(v);
		else if (asObj(v)) for (const k of ["import", "default", "types", "require"]) if (asObj(v)?.[k] !== undefined) pick(asObj(v)?.[k]);
	};
	if (typeof exp === "string") out.push(exp);
	else if (asObj(exp)) pick(asObj(exp)?.["."] ?? exp);
	return out.map((e) => posix.normalize(e.replace(/^\.\//, "")));
}

/**
 * The specifier Dev Mode shows in the import line: explicit → config
 * importPaths → the nearest package.json whose entry point covers the source's
 * folder → a relative path (with a warning).
 */
export async function resolveImportFrom(
	fs: FsPort,
	root: string,
	cfg: LoadedConfig,
	model: CodeModel,
	opts: { importFrom?: string; outputPath?: string } = {},
): Promise<ImportResolution> {
	if (opts.importFrom) return { importFrom: opts.importFrom, importSource: "explicit" };
	if (!model.sourcePath) return { importSource: "none" };
	const src = model.sourcePath;
	const relToProject = cfg.projectDir === "." ? src : src.startsWith(`${cfg.projectDir}/`) ? src.slice(cfg.projectDir.length + 1) : src;
	const importPaths = asObj(cfg.cc.importPaths);
	const mapped = mapImportPath(relToProject, importPaths) ?? mapImportPath(src, importPaths);
	if (mapped) return { importFrom: mapped, importSource: "config" };
	// Nearest package.json above the source, inside root.
	let dir = posix.dirname(src);
	for (let guard = 0; guard < 40; guard++) {
		const pj = dir === "." ? "package.json" : `${dir}/package.json`;
		const text = await readInside(fs, root, pj, LIMITS.packageJsonBytes, "package.json");
		if (text !== null) {
			let pkg: Obj | undefined;
			try {
				pkg = asObj(JSON.parse(text));
			} catch {
				pkg = undefined;
			}
			const name = asStr(pkg?.name);
			if (pkg && name && /^(@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/i.test(name)) {
				const srcDirInPkg = posix.relative(dir === "." ? "" : dir, posix.dirname(src)) || ".";
				const reaches = entryPoints(pkg).some((e) => {
					const eDir = posix.dirname(e);
					return eDir === "." || srcDirInPkg === eDir || srcDirInPkg.startsWith(`${eDir}/`);
				});
				if (reaches) return { importFrom: name, importSource: "package" };
			}
			break;
		}
		if (dir === ".") break;
		dir = posix.dirname(dir);
	}
	if (opts.outputPath) {
		let rel = posix.relative(posix.dirname(opts.outputPath), src).replace(/\.(tsx?|jsx?)$/, "");
		if (posix.basename(rel) === "index") rel = posix.dirname(rel) || ".";
		if (!rel.startsWith(".")) rel = `./${rel}`;
		return {
			importFrom: rel,
			importSource: "relative",
			warning: "Dev Mode will show a relative import; set codeComponent.importFrom or importPaths.",
		};
	}
	return { importSource: "none" };
}

/** The import statement for the template's `imports` array, or undefined. */
export function importStatement(model: CodeModel, importFrom: string | undefined, importSource: CodeModel["importSource"]): string | undefined {
	if (!importFrom) return undefined;
	if (/["'`\\\r\n]/.test(importFrom)) {
		throw new CcError("CC_UNSAFE_NAME", "The import specifier contains a quote, backslash or line break.");
	}
	if (model.framework === "web-components") return importSource === "explicit" ? `import "${importFrom}"` : undefined;
	if (model.framework !== "react") return undefined;
	return model.exportKind === "default" ? `import ${model.componentName} from "${importFrom}"` : `import { ${model.componentName} } from "${importFrom}"`;
}

/** Repo-relative path of a model's source, for callers holding an absolute path. */
export function modelSourceRel(fs: FsPort, root: string, abs: string): string {
	return toRepoRelative(root, abs, pathFor(fs));
}
