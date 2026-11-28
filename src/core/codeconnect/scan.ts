/**
 * The static Code Connect index (spec §4.7): a bounded walk of each project,
 * classification of the files its effective include matches, and a token-based
 * parser that turns Code Connect files into `CodeConnectDoc`s.
 *
 * Nothing here executes repo code. The read tools (map, audit) and generate use
 * this index instead of the repo's CLI, which is why it has to agree with the
 * CLI on what is a template, what a directive says, and which imports the CLI
 * would reject (mirrors `raw_templates.js` / `batch_templates.js` in
 * @figma/code-connect 2.1.1).
 */

import * as nodePath from "node:path";
import {
	DEFAULT_PARSERLESS_INCLUDE_GLOBS,
	effectiveDocLabel,
	type LoadedConfig,
	loadConfigs,
} from "./config.js";
import { CcError } from "./errors.js";
import {
	applyDocumentUrlSubstitutions,
	parseFigmaNodeUrl,
} from "./figma-url.js";
import {
	createInlineFsPort,
	type FsDirEntry,
	type FsPort,
	INLINE_ROOT,
} from "./fs-port.js";
import { createMatcher } from "./glob.js";
import { cacheGet, cacheSet, invalidateIndex } from "./index-cache.js";
import { matchBracket, type Token, tokenize } from "./js-tokenizer.js";
import { LIMITS } from "./limits.js";
import { fromRepoRelative, pathFor, resolveInsideRoot } from "./paths.js";
import type {
	CodeConnectDoc,
	DocFormat,
	InlineFile,
	LayerRef,
	LintIssue,
	PropRef,
} from "./types.js";

export { invalidateIndex };

const posix = nodePath.posix;

export type FileKind =
	| "template"
	| "batch"
	| "parser-file"
	| "not-template"
	| "other";

export interface ScanOptions {
	fs: FsPort;
	/** realpath of repoRoot (or INLINE_ROOT). */
	root: string;
	configs: LoadedConfig[];
	/** Keep only docs with this effective label. */
	label?: string;
}

export interface IndexedFile {
	file: string;
	config: string | null;
	kind: FileKind;
	size: number;
	mtimeMs: number;
}

export interface CodeConnectIndex {
	docs: CodeConnectDoc[];
	files: IndexedFile[];
	/** Key "fileKey:nodeId". */
	byNode: Map<string, CodeConnectDoc[]>;
	byId: Map<string, CodeConnectDoc[]>;
	filesScanned: number;
	filesMatched: number;
	truncated: boolean;
	unreadable: Array<{ file: string; message: string }>;
	/**
	 * Scan-level issues: files that aren't templates, configs CLI 2.x would
	 * refuse, batch problems. Config-load issues stay on each LoadedConfig.
	 */
	issues: LintIssue[];
}

export interface ParseContext {
	cfg: LoadedConfig;
	root: string;
	/**
	 * Batch template contents keyed by repo-relative path (from
	 * `batchTemplateRefs`), pre-read by the caller so parsing stays pure. A
	 * `null` value means the file is missing, outside root or not a
	 * .figma.batch.(ts|js) file.
	 */
	batchTemplates?: ReadonlyMap<string, string | null>;
}

export interface ParseResult {
	docs: CodeConnectDoc[];
	kind: FileKind;
	/** File-level issues that don't belong to a doc (e.g. E_NOT_A_TEMPLATE). */
	issues: LintIssue[];
}

// ---------------------------------------------------------------------------
// Directives — copied line for line from the CLI's raw_templates.js so our idea
// of "is a template" and "what the url is" can't drift from the CLI's.
// ---------------------------------------------------------------------------

/** CLI `isRawTemplate`. */
export function isRawTemplate(content: string): boolean {
	for (const line of content.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("//")) {
			if (/^\/\/\s*(url|component|source)=/.test(trimmed)) {
				return true;
			}
			continue;
		}
		break;
	}
	return false;
}

/** CLI `extractMetadataFields`, plus the 1-based line of each field. */
export function extractMetadataFields(content: string): {
	fields: { url?: string; component?: string; source?: string };
	lines: { url?: number; component?: number; source?: number };
	templateStartLine: number;
} {
	const lines = content.split("\n");
	const fields: { url?: string; component?: string; source?: string } = {};
	const fieldLines: { url?: number; component?: number; source?: number } = {};
	let templateStartLine = 0;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trim();
		const match = line.match(/^\/\/\s*(\w+)=(.+)$/);
		if (match) {
			const name = match[1].toLowerCase();
			if (name === "url" || name === "component" || name === "source") {
				fields[name] = match[2].trim();
				fieldLines[name] = i + 1;
			}
			templateStartLine = i + 1;
		} else if (line !== "" && !line.startsWith("//")) {
			// First line that is neither blank nor a comment ends the header.
			break;
		}
	}
	return { fields, lines: fieldLines, templateStartLine };
}

const TEMPLATE_NAME = /\.figma(\.template)?\.(ts|js)$/;
const BATCH_NAME = /\.figma\.batch\.json$/;
const BATCH_TEMPLATE_NAME = /\.figma\.batch\.(ts|js)$/;
const JS_LIKE = /\.(tsx?|jsx?|mjs|cjs)$/;

const ACCESSORS = new Set([
	"getString",
	"getBoolean",
	"getEnum",
	"getInstanceSwap",
	"getSlot",
	"getPropertyValue",
]);
const PARSER_HELPERS = new Set([
	"enum",
	"boolean",
	"string",
	"instance",
	"slot",
	"children",
	"nestedProps",
	"textContent",
	"className",
]);

function isRelativeSpecifier(s: string): boolean {
	return s.startsWith("./") || s.startsWith("../");
}

function docIssue(
	severity: LintIssue["severity"],
	code: string,
	message: string,
	extra: Partial<LintIssue> = {},
): LintIssue {
	return { severity, scope: "doc", code, message, ...extra };
}

// ---------------------------------------------------------------------------
// Token helpers
// ---------------------------------------------------------------------------

/** Bracket depth before each token; a closer gets its opener's depth. */
function depthsOf(tokens: readonly Token[]): number[] {
	const out = new Array<number>(tokens.length);
	let depth = 0;
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		const isCloser =
			(t.type === "punct" &&
				(t.value === "}" || t.value === ")" || t.value === "]")) ||
			t.type === "template-middle" ||
			t.type === "template-end";
		if (isCloser) depth = Math.max(0, depth - 1);
		out[i] = depth;
		const isOpener =
			(t.type === "punct" &&
				(t.value === "{" || t.value === "(" || t.value === "[")) ||
			t.type === "template-start" ||
			t.type === "template-middle";
		if (isOpener) depth++;
	}
	return out;
}

const isPunct = (t: Token | undefined, v: string): boolean =>
	t?.type === "punct" && t.value === v;
const isWord = (t: Token | undefined, v: string): boolean =>
	!!t && (t.type === "ident" || t.type === "keyword") && t.value === v;
const isLiteralString = (t: Token | undefined): boolean =>
	t?.type === "string" || t?.type === "template-full";

/**
 * For every closing bracket, the index of its opener (the same pairing
 * matchBracketBack finds: the nearest unmatched opener of any type, -1 when
 * the types differ or there is none), in one pass. Scanning back per call is
 * quadratic on stray closers, which the tokenizer tolerates.
 */
export function backMatches(tokens: readonly Token[]): Int32Array {
	const out = new Int32Array(tokens.length).fill(-1);
	const stack: number[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const t = tokens[i];
		if (t.type !== "punct") continue;
		if (t.value === "(" || t.value === "[" || t.value === "{") stack.push(i);
		else if (t.value === ")" || t.value === "]" || t.value === "}") {
			const o = stack.pop();
			if (o === undefined) continue;
			const ov = tokens[o].value;
			const want = t.value === ")" ? "(" : t.value === "]" ? "[" : "{";
			out[i] = ov === want ? o : -1;
		}
	}
	return out;
}

/** Index of the opener matching the closer at `closeIndex`, scanning backwards. */
export function matchBracketBack(
	tokens: readonly Token[],
	closeIndex: number,
): number {
	const close = tokens[closeIndex]?.value;
	const open =
		close === ")" ? "(" : close === "]" ? "[" : close === "}" ? "{" : undefined;
	if (!open) return -1;
	let depth = 0;
	for (let k = closeIndex; k >= 0; k--) {
		const t = tokens[k];
		if (t.type !== "punct") continue;
		if (t.value === ")" || t.value === "]" || t.value === "}") depth++;
		else if (t.value === "(" || t.value === "[" || t.value === "{") {
			depth--;
			if (depth === 0) return t.value === open ? k : -1;
		}
	}
	return -1;
}

/**
 * Top-level `key: value` entries of the object literal opened at tokens[open].
 * Keys from identifiers, keywords, strings and numbers; shorthand entries have
 * an empty value range; spreads, methods and computed keys are skipped.
 */
function objectEntries(
	tokens: readonly Token[],
	depths: readonly number[],
	open: number,
): Array<{
	key: string;
	keyIndex: number;
	valueStart: number;
	valueEnd: number;
	shorthand: boolean;
}> {
	const close = matchBracket(tokens, open);
	// An unclosed (or mismatched) object has no entries we can trust; walking to
	// the end of the file for each one would also be quadratic.
	if (close < 0) return [];
	const end = close;
	const level = depths[open] + 1;
	const out: Array<{
		key: string;
		keyIndex: number;
		valueStart: number;
		valueEnd: number;
		shorthand: boolean;
	}> = [];
	let k = open + 1;
	while (k < end) {
		// Find the end of this entry (next top-level comma).
		let e = k;
		while (e < end && !(depths[e] === level && isPunct(tokens[e], ","))) e++;
		const t = tokens[k];
		if (
			t &&
			(t.type === "ident" ||
				t.type === "keyword" ||
				t.type === "string" ||
				t.type === "number" ||
				t.type === "template-full")
		) {
			const key = t.value;
			if (isPunct(tokens[k + 1], ":")) {
				out.push({
					key,
					keyIndex: k,
					valueStart: k + 2,
					valueEnd: e,
					shorthand: false,
				});
			} else if (k + 1 === e) {
				out.push({
					key,
					keyIndex: k,
					valueStart: k + 1,
					valueEnd: k + 1,
					shorthand: true,
				});
			}
		}
		k = e + 1;
	}
	return out;
}

/** Top-level keys of an object literal, e.g. a getEnum value map. */
function objectKeys(
	tokens: readonly Token[],
	depths: readonly number[],
	open: number,
): string[] {
	return objectEntries(tokens, depths, open).map((e) => e.key);
}

/**
 * True for a flag map: every value is the literal `true`, `false` or
 * `undefined`, and at least one is a boolean (`getEnum('State', { Disabled:
 * true })`, Figma's documented pattern and what generate emits for state
 * flags). Options the map leaves out give undefined, which omits the prop:
 * that's the intended result, not missing values.
 */
function isFlagMap(
	tokens: readonly Token[],
	depths: readonly number[],
	open: number,
): boolean {
	const entries = objectEntries(tokens, depths, open);
	if (entries.length === 0) return false;
	let booleans = 0;
	for (const e of entries) {
		if (e.shorthand || e.valueEnd - e.valueStart !== 1) return false;
		const v = tokens[e.valueStart];
		if (isWord(v, "true") || isWord(v, "false")) booleans++;
		else if (!isWord(v, "undefined")) return false;
	}
	return booleans > 0;
}

/** Split tokens[start, end) at top-level commas (depth `level`). */
function splitArgs(
	tokens: readonly Token[],
	depths: readonly number[],
	start: number,
	end: number,
	level: number,
): Array<[number, number]> {
	const out: Array<[number, number]> = [];
	let s = start;
	for (let k = start; k < end; k++) {
		if (depths[k] === level && isPunct(tokens[k], ",")) {
			if (k > s) out.push([s, k]);
			s = k + 1;
		}
	}
	if (end > s) out.push([s, end]);
	return out;
}

// ---------------------------------------------------------------------------
// Template analysis
// ---------------------------------------------------------------------------

interface TemplateAnalysis {
	refs: PropRef[];
	layerRefs: LayerRef[];
	dynamicRefs: number;
	imports?: string[];
	id?: string;
	nestable?: boolean;
	issues: LintIssue[];
	syntaxError?: { line: number; message: string };
}

function analyzeTemplate(content: string, file: string): TemplateAnalysis {
	const result: TemplateAnalysis = {
		refs: [],
		layerRefs: [],
		dynamicRefs: 0,
		issues: [],
	};
	const { tokens, error } = tokenize(content);
	if (error) {
		result.syntaxError = error;
		return result;
	}
	const depths = depthsOf(tokens);
	const figmaNames = new Set<string>();
	const topConsts = new Map<string, string>();

	const importIssue = (code: string, message: string, line: number) =>
		result.issues.push(docIssue("error", code, message, { file, line }));

	for (let k = 0; k < tokens.length; k++) {
		if (depths[k] !== 0) continue;
		const t = tokens[k];
		if (isWord(t, "import")) {
			const next = tokens[k + 1];
			if (!next || isPunct(next, "(") || isPunct(next, ".")) continue; // import() / import.meta
			if (next.type === "string") {
				if (!isRelativeSpecifier(next.value)) {
					importIssue(
						"E_INVALID_IMPORT",
						`Template files can only import 'figma' (default import), types, and relative helpers; found import '${next.value}'.`,
						t.line,
					);
				}
				continue;
			}
			// `import type X from …` is type-only; `import type from 'x'` imports a default named "type".
			if (
				isWord(next, "type") &&
				!isPunct(tokens[k + 2], ",") &&
				!isPunct(tokens[k + 2], "=") &&
				!(isWord(tokens[k + 2], "from") && tokens[k + 3]?.type === "string")
			) {
				continue;
			}
			let j = k + 1;
			let hasDefault = false;
			let hasNamed = false;
			let hasNamespace = false;
			let defaultName: string | undefined;
			for (;;) {
				const c = tokens[j];
				if (isPunct(c, "{")) {
					hasNamed = true;
					const close = matchBracket(tokens, j);
					if (close < 0) break;
					j = close + 1;
				} else if (isPunct(c, "*")) {
					hasNamespace = true;
					j += 3;
				} else if (
					c &&
					(c.type === "ident" || c.type === "keyword") &&
					!(isWord(c, "from") && tokens[j + 1]?.type === "string")
				) {
					// Any identifier is the default binding unless it's the `from`
					// before the specifier (so `import from from 'x'` is handled).
					hasDefault = true;
					defaultName = c.value;
					j++;
				}
				if (isPunct(tokens[j], ",")) {
					j++;
					continue;
				}
				break;
			}
			if (!isWord(tokens[j], "from") || tokens[j + 1]?.type !== "string")
				continue;
			const spec = tokens[j + 1].value;
			if (spec === "figma") {
				if (!hasDefault || hasNamed || hasNamespace) {
					importIssue(
						"E_INVALID_IMPORT",
						"Template files can only import 'figma' as a default import (import figma from 'figma').",
						t.line,
					);
				} else if (defaultName) figmaNames.add(defaultName);
			} else if (!isRelativeSpecifier(spec)) {
				importIssue(
					"E_INVALID_IMPORT",
					`Template files can only import 'figma' (default import), types, and relative helpers; found import from '${spec}'.`,
					t.line,
				);
			}
			continue;
		}
		if (isWord(t, "export")) {
			const next = tokens[k + 1];
			if (isWord(next, "type")) continue;
			let fromIndex = -1;
			if (isPunct(next, "*")) {
				for (let j = k + 2; j < tokens.length && j < k + 6; j++) {
					if (isWord(tokens[j], "from")) {
						fromIndex = j;
						break;
					}
				}
			} else if (isPunct(next, "{")) {
				const close = matchBracket(tokens, k + 1);
				if (close > 0 && isWord(tokens[close + 1], "from"))
					fromIndex = close + 1;
			}
			if (fromIndex > 0 && tokens[fromIndex + 1]?.type === "string") {
				importIssue(
					"E_REEXPORT",
					"Template files do not support re-exports ('export ... from ...'). Import the helper instead (for example: import { helper } from './helpers').",
					t.line,
				);
			}
			continue;
		}
		// Top-level `const NAME = 'literal'` lets shorthand `id,` resolve.
		if (
			(isWord(t, "const") || isWord(t, "let") || isWord(t, "var")) &&
			tokens[k + 1]?.type === "ident" &&
			isPunct(tokens[k + 2], "=")
		) {
			const lit = tokens[k + 3];
			const after = tokens[k + 4];
			if (
				isLiteralString(lit) &&
				(!after ||
					after.type !== "punct" ||
					after.value === ";" ||
					after.value === ",")
			) {
				topConsts.set(tokens[k + 1].value, lit.value);
			}
			// `const figma = require('figma')`
			if (
				isWord(tokens[k + 3], "require") &&
				isPunct(tokens[k + 4], "(") &&
				tokens[k + 5]?.value === "figma" &&
				tokens[k + 5]?.type === "string"
			) {
				figmaNames.add(tokens[k + 1].value);
			}
		}
	}
	if (figmaNames.size === 0) figmaNames.add("figma");

	// require(<string>) anywhere in code, as the CLI's AST walk does. Template
	// text isn't tokenized, so a require() inside a snippet doesn't count.
	for (let k = 0; k < tokens.length; k++) {
		const t = tokens[k];
		if (
			!isWord(t, "require") ||
			!isPunct(tokens[k + 1], "(") ||
			tokens[k + 2]?.type !== "string" ||
			!isPunct(tokens[k + 3], ")")
		)
			continue;
		if (isPunct(tokens[k - 1], ".") || isPunct(tokens[k - 1], "?.")) continue;
		const req = tokens[k + 2].value;
		if (req === "figma") continue;
		if (isRelativeSpecifier(req)) {
			importIssue(
				"E_RELATIVE_REQUIRE",
				`Helper files must be imported, not required (require('${req}')). Use an import statement for helpers.`,
				t.line,
			);
		} else {
			importIssue(
				"E_INVALID_IMPORT",
				`Template files can only import 'figma' (default import), types, and relative helpers; found require('${req}').`,
				t.line,
			);
		}
	}

	// Receivers that are the selected instance, and variables bound to a layer.
	const isSelectedChainAt = (end: number): boolean =>
		// tokens[end] is "selectedInstance"/"currentLayer" in `figma . selectedInstance`
		(isWord(tokens[end], "selectedInstance") ||
			isWord(tokens[end], "currentLayer")) &&
		isPunct(tokens[end - 1], ".") &&
		!!tokens[end - 2] &&
		figmaNames.has(tokens[end - 2].value);
	const selectedAliases = new Set<string>();
	const layerAliases = new Map<string, string>();
	for (let k = 0; k + 3 < tokens.length; k++) {
		if (
			!(
				isWord(tokens[k], "const") ||
				isWord(tokens[k], "let") ||
				isWord(tokens[k], "var")
			)
		)
			continue;
		const name = tokens[k + 1];
		if (name?.type !== "ident" || !isPunct(tokens[k + 2], "=")) continue;
		let j = k + 3;
		let selected = false;
		if (
			tokens[j] &&
			figmaNames.has(tokens[j].value) &&
			isSelectedChainAt(j + 2)
		) {
			selected = true;
			j += 3;
		} else if (
			tokens[j]?.type === "ident" &&
			selectedAliases.has(tokens[j].value)
		) {
			selected = true;
			j += 1;
		}
		if (!selected) continue;
		if (!isPunct(tokens[j], ".") && !isPunct(tokens[j], "?.")) {
			selectedAliases.add(name.value);
			continue;
		}
		if (
			isWord(tokens[j + 1], "findInstance") &&
			isPunct(tokens[j + 2], "(") &&
			isLiteralString(tokens[j + 3])
		) {
			const close = matchBracket(tokens, j + 2);
			if (
				close > 0 &&
				!isPunct(tokens[close + 1], ".") &&
				!isPunct(tokens[close + 1], "?.")
			) {
				layerAliases.set(name.value, tokens[j + 3].value);
			}
		}
	}

	const back = backMatches(tokens);
	const receiverVia = (methodIndex: number): string | undefined => {
		const r = methodIndex - 2;
		const rt = tokens[r];
		if (!rt) return "?";
		if (rt.type === "ident" || rt.type === "keyword") {
			if (isSelectedChainAt(r)) return undefined;
			if (selectedAliases.has(rt.value)) return undefined;
			const layer = layerAliases.get(rt.value);
			return layer ?? "?";
		}
		if (isPunct(rt, ")")) {
			const open = back[r];
			if (
				open > 1 &&
				isWord(tokens[open - 1], "findInstance") &&
				isPunct(tokens[open - 2], ".") &&
				isLiteralString(tokens[open + 1])
			) {
				const inner = open - 3;
				const innerTok = tokens[inner];
				if (
					innerTok &&
					(isSelectedChainAt(inner) ||
						(innerTok.type === "ident" && selectedAliases.has(innerTok.value)))
				) {
					return tokens[open + 1].value;
				}
			}
		}
		return "?";
	};

	for (let k = 1; k < tokens.length; k++) {
		const t = tokens[k];
		if (t.type !== "ident" || !isPunct(tokens[k + 1], "(")) continue;
		if (!isPunct(tokens[k - 1], ".") && !isPunct(tokens[k - 1], "?.")) continue;
		if (ACCESSORS.has(t.value)) {
			const arg = tokens[k + 2];
			const after = tokens[k + 3];
			if (
				!isLiteralString(arg) ||
				!(isPunct(after, ")") || isPunct(after, ","))
			) {
				result.dynamicRefs++;
				continue;
			}
			const ref: PropRef = {
				method: t.value as PropRef["method"],
				prop: arg.value,
				line: t.line,
			};
			if (
				(t.value === "getEnum" || t.value === "getBoolean") &&
				isPunct(after, ",") &&
				isPunct(tokens[k + 4], "{")
			) {
				ref.mapKeys = objectKeys(tokens, depths, k + 4);
				if (isFlagMap(tokens, depths, k + 4)) ref.flagMap = true;
			}
			const via = receiverVia(k);
			if (via !== undefined) ref.via = via;
			result.refs.push(ref);
		} else if (
			(t.value === "findInstance" || t.value === "findText") &&
			isLiteralString(tokens[k + 2])
		) {
			const lr: LayerRef = {
				method: t.value,
				layer: tokens[k + 2].value,
				line: t.line,
			};
			if (isPunct(tokens[k + 3], ",") && isPunct(tokens[k + 4], "{")) {
				const entry = objectEntries(tokens, depths, k + 4).find(
					(e) => e.key === "traverseInstances",
				);
				if (
					entry &&
					!entry.shorthand &&
					isWord(tokens[entry.valueStart], "true") &&
					entry.valueEnd === entry.valueStart + 1
				) {
					lr.traverseInstances = true;
				}
			}
			result.layerRefs.push(lr);
		}
	}

	// export default { … }
	for (let k = 0; k + 2 < tokens.length; k++) {
		if (
			depths[k] !== 0 ||
			!isWord(tokens[k], "export") ||
			!isWord(tokens[k + 1], "default") ||
			!isPunct(tokens[k + 2], "{")
		)
			continue;
		for (const entry of objectEntries(tokens, depths, k + 2)) {
			const single =
				entry.valueEnd - entry.valueStart === 1
					? tokens[entry.valueStart]
					: undefined;
			if (entry.key === "id") {
				if (entry.shorthand) {
					const v = topConsts.get("id");
					if (v !== undefined) result.id = v;
				} else if (single && isLiteralString(single)) {
					result.id = single.value;
				} else if (single?.type === "ident" && topConsts.has(single.value)) {
					result.id = topConsts.get(single.value);
				}
			} else if (
				entry.key === "imports" &&
				isPunct(tokens[entry.valueStart], "[")
			) {
				const close = matchBracket(tokens, entry.valueStart);
				if (close > 0 && close === entry.valueEnd - 1) {
					const list: string[] = [];
					for (const [s, e] of splitArgs(
						tokens,
						depths,
						entry.valueStart + 1,
						close,
						depths[entry.valueStart] + 1,
					)) {
						if (e - s === 1 && isLiteralString(tokens[s]))
							list.push(tokens[s].value);
					}
					result.imports = list;
				}
			} else if (
				entry.key === "metadata" &&
				isPunct(tokens[entry.valueStart], "{")
			) {
				const nest = objectEntries(tokens, depths, entry.valueStart).find(
					(e) => e.key === "nestable",
				);
				if (nest && !nest.shorthand && nest.valueEnd - nest.valueStart === 1) {
					const v = tokens[nest.valueStart];
					if (isWord(v, "true")) result.nestable = true;
					else if (isWord(v, "false")) result.nestable = false;
				}
			}
		}
		break;
	}
	return result;
}

function applyUrl(
	doc: CodeConnectDoc,
	rawUrl: string,
	cfg: LoadedConfig,
): void {
	const url = applyDocumentUrlSubstitutions(rawUrl, cfg.urlSubstitutions);
	doc.url = url;
	const parsed = parseFigmaNodeUrl(url);
	if (!parsed.ok) {
		doc.issues.push(
			docIssue("error", "E_BAD_URL", `The url can't be used: ${parsed.error}`, {
				file: doc.file,
				line: doc.line,
				fix: "Use the component's Figma link, e.g. https://www.figma.com/design/<fileKey>/<name>?node-id=42-100.",
			}),
		);
		return;
	}
	doc.fileKey = parsed.value.fileKey;
	doc.nodeId = parsed.value.nodeId;
	if (parsed.value.hostWarning) {
		doc.issues.push(
			docIssue("warning", "W_URL_HOST", parsed.value.hostWarning.message, {
				file: doc.file,
				line: doc.line,
			}),
		);
	}
}

function baseDoc(
	file: string,
	cfg: LoadedConfig,
	format: DocFormat,
	line: number,
): CodeConnectDoc {
	return {
		file,
		config: cfg.path,
		format,
		url: "",
		fileKey: null,
		nodeId: null,
		imports: [],
		label: effectiveDocLabel(cfg, format),
		refs: [],
		layerRefs: [],
		dynamicRefs: 0,
		issues: [],
		line,
	};
}

function finishDoc(doc: CodeConnectDoc): CodeConnectDoc {
	for (const issue of doc.issues) {
		if (!issue.file) issue.file = doc.file;
		if (doc.nodeId && !issue.nodeId) issue.nodeId = doc.nodeId;
		if (doc.component && !issue.component) issue.component = doc.component;
		if (doc.config && !issue.config) issue.config = doc.config;
	}
	return doc;
}

function parseTemplateFile(
	file: string,
	content: string,
	cfg: LoadedConfig,
): CodeConnectDoc[] {
	const { fields, lines } = extractMetadataFields(content);
	if (!fields.url && content.includes("codeProperties")) {
		// The CLI skips these (e.g. Make's code component property files).
		return [];
	}
	const doc = baseDoc(file, cfg, "template", lines.url ?? 1);
	if (fields.component) doc.component = fields.component;
	if (fields.source) doc.source = fields.source;
	doc.template = content;
	if (!fields.url) {
		doc.issues.push(
			docIssue(
				"error",
				"E_MISSING_URL",
				"This template has no // url= directive, so the CLI can't publish it.",
				{
					line: 1,
					fix: "Add `// url=<Figma node URL>` as the first line.",
				},
			),
		);
	} else {
		applyUrl(doc, fields.url, cfg);
	}
	const a = analyzeTemplate(content, file);
	if (a.syntaxError) {
		doc.issues.push(
			docIssue("error", "E_SYNTAX", `Syntax error: ${a.syntaxError.message}`, {
				line: a.syntaxError.line,
			}),
		);
	}
	doc.refs = a.refs;
	doc.layerRefs = a.layerRefs;
	doc.dynamicRefs = a.dynamicRefs;
	if (a.imports) doc.imports = a.imports;
	if (a.id !== undefined) doc.id = a.id;
	if (a.nestable !== undefined) doc.nestable = a.nestable;
	doc.issues.push(...a.issues);
	return [finishDoc(doc)];
}

/** Repo-relative template paths a batch file references (for pre-reading). */
export function batchTemplateRefs(
	file: string,
	content: string,
): Array<{ templateFile: string; resolved: string | null }> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		return [];
	}
	const groups = Array.isArray(parsed) ? parsed : [parsed];
	const out: Array<{ templateFile: string; resolved: string | null }> = [];
	for (const g of groups) {
		if (
			!g ||
			typeof g !== "object" ||
			typeof (g as { templateFile?: unknown }).templateFile !== "string"
		)
			continue;
		const templateFile = (g as { templateFile: string }).templateFile;
		out.push({
			templateFile,
			resolved: resolveBatchTemplate(file, templateFile),
		});
	}
	return out;
}

function resolveBatchTemplate(
	file: string,
	templateFile: string,
): string | null {
	if (
		templateFile.length === 0 ||
		templateFile.length > LIMITS.pathChars ||
		templateFile.includes("\0")
	)
		return null;
	const slashed = templateFile.replace(/\\/g, "/");
	if (slashed.startsWith("/") || /^[A-Za-z]:\//.test(slashed)) return null;
	const joined = posix.normalize(posix.join(posix.dirname(file), slashed));
	if (joined === ".." || joined.startsWith("../")) return null;
	return joined;
}

function parseBatchFile(
	file: string,
	content: string,
	ctx: ParseContext,
): CodeConnectDoc[] {
	const cfg = ctx.cfg;
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		// No parser message: V8 quotes the input in it.
		const doc = baseDoc(file, cfg, "batch", 1);
		doc.issues.push(docIssue("error", "E_SYNTAX", "Failed to parse JSON: this isn't valid JSON.", { line: 1 }));
		return [finishDoc(doc)];
	}
	const groups = Array.isArray(parsed) ? parsed : [parsed];
	const docs: CodeConnectDoc[] = [];
	const analyzed = new Map<string, TemplateAnalysis>();
	// One budget for the whole file (entries and invalid groups alike), so a
	// file of many groups can't multiply the doc count.
	let budget = LIMITS.batchEntries;
	let cut = false;
	const invalid = (message: string) => {
		if (budget <= 0) {
			cut = true;
			return;
		}
		budget--;
		const doc = baseDoc(file, cfg, "batch", 1);
		doc.issues.push(docIssue("error", "E_BATCH_INVALID", message, { line: 1 }));
		docs.push(finishDoc(doc));
	};
	for (const group of groups) {
		if (budget <= 0) {
			cut = true;
			break;
		}
		if (!group || typeof group !== "object") {
			invalid(
				"Each batch group must be an object with templateFile and components.",
			);
			continue;
		}
		const g = group as { templateFile?: unknown; components?: unknown };
		if (typeof g.templateFile !== "string" || g.templateFile.length === 0) {
			invalid('Missing required field "templateFile".');
			continue;
		}
		if (!Array.isArray(g.components) || g.components.length === 0) {
			invalid('"components" must be a non-empty array.');
			continue;
		}
		const resolved = resolveBatchTemplate(file, g.templateFile);
		const templateContent = resolved ? ctx.batchTemplates?.get(resolved) : null;
		if (
			!resolved ||
			!BATCH_TEMPLATE_NAME.test(resolved) ||
			templateContent === null ||
			templateContent === undefined
		) {
			invalid(
				`templateFile "${g.templateFile.slice(0, 120)}" must be an existing .figma.batch.ts or .figma.batch.js file in the repository (with files passed inline, one of them).`,
			);
			continue;
		}
		let analysis = analyzed.get(resolved);
		if (!analysis) {
			analysis = analyzeTemplate(templateContent, resolved);
			analyzed.set(resolved, analysis);
		}
		const entries = g.components.slice(0, budget);
		if (g.components.length > entries.length) cut = true;
		budget -= entries.length;
		// The analysis is shared by every entry of this template (nothing mutates
		// refs or imports after scanning); copying it per entry multiplied memory.
		const sharedIssues = (analysis as TemplateAnalysis).issues.slice(0, 50);
		entries.forEach((entry: unknown, i: number) => {
			const e = (entry && typeof entry === "object" ? entry : {}) as Record<
				string,
				unknown
			>;
			const doc = baseDoc(file, cfg, "batch", 1);
			if (typeof e.component === "string") doc.component = e.component;
			if (typeof e.source === "string") doc.source = e.source;
			doc.template = templateContent;
			if (typeof e.url !== "string" || e.url.length === 0) {
				const name =
					typeof e.name === "string"
						? e.name
						: typeof e.component === "string"
							? e.component
							: `index ${i}`;
				doc.issues.push(
					docIssue(
						"error",
						"E_MISSING_URL",
						`Batch entry "${String(name).slice(0, 80)}" has no "url".`,
						{
							fix: 'Add "url" to each entry in the .figma.batch.json file.',
						},
					),
				);
			} else {
				applyUrl(doc, e.url, cfg);
			}
			const a = analysis as TemplateAnalysis;
			if (a.syntaxError) {
				doc.issues.push(
					docIssue(
						"error",
						"E_SYNTAX",
						`Syntax error in ${resolved}: ${a.syntaxError.message}`,
						{ line: a.syntaxError.line },
					),
				);
			}
			doc.refs = a.refs;
			doc.layerRefs = a.layerRefs;
			doc.dynamicRefs = a.dynamicRefs;
			if (a.imports) doc.imports = a.imports;
			if (a.id !== undefined) doc.id = a.id;
			if (a.nestable !== undefined) doc.nestable = a.nestable;
			// Issues get per-doc fields (file, nodeId…), so these are copies.
			for (const issue of sharedIssues) doc.issues.push({ ...issue });
			docs.push(finishDoc(doc));
		});
	}
	if (cut) {
		const doc = baseDoc(file, cfg, "batch", 1);
		doc.issues.push(
			docIssue("warning", "E_BATCH_INVALID", `Only the first ${LIMITS.batchEntries} docs of a batch file are indexed; split it into smaller files.`, { line: 1 }),
		);
		docs.push(finishDoc(doc));
	}
	return docs;
}

// ---------------------------------------------------------------------------
// Legacy parser files (figma.connect) and native files
// ---------------------------------------------------------------------------

function figmaConnectNames(tokens: readonly Token[]): Set<string> {
	const names = new Set<string>(["figma"]);
	for (let k = 0; k < tokens.length; k++) {
		if (!isWord(tokens[k], "import")) continue;
		// import X from '@figma/code-connect…' / import { figma } from '…'
		let j = k + 1;
		const locals: string[] = [];
		if (tokens[j]?.type === "ident") {
			locals.push(tokens[j].value);
			j++;
			if (isPunct(tokens[j], ",")) j++;
		}
		if (isPunct(tokens[j], "{")) {
			const close = matchBracket(tokens, j);
			if (close < 0) continue;
			for (let m = j + 1; m < close; m++) {
				if (
					tokens[m].type === "ident" &&
					(isPunct(tokens[m + 1], ",") || m + 1 === close)
				)
					locals.push(tokens[m].value);
			}
			j = close + 1;
		}
		if (
			isWord(tokens[j], "from") &&
			tokens[j + 1]?.type === "string" &&
			tokens[j + 1].value.startsWith("@figma/code-connect")
		) {
			for (const l of locals) names.add(l);
		}
	}
	return names;
}

function hasFigmaConnect(tokens: readonly Token[]): boolean {
	const names = figmaConnectNames(tokens);
	for (let k = 0; k + 3 < tokens.length; k++) {
		if (
			names.has(tokens[k].value) &&
			tokens[k].type === "ident" &&
			isPunct(tokens[k + 1], ".") &&
			isWord(tokens[k + 2], "connect") &&
			isPunct(tokens[k + 3], "(")
		) {
			return true;
		}
	}
	return false;
}

function parseParserFile(
	file: string,
	content: string,
	cfg: LoadedConfig,
	tokensIn?: Token[],
	tokError?: { line: number; message: string },
): CodeConnectDoc[] {
	const tokens =
		tokensIn ?? tokenize(content, { jsx: /\.(tsx|jsx)$/.test(file) }).tokens;
	const depths = depthsOf(tokens);
	const names = figmaConnectNames(tokens);
	const docs: CodeConnectDoc[] = [];
	for (let k = 0; k + 3 < tokens.length; k++) {
		if (
			!(
				tokens[k].type === "ident" &&
				names.has(tokens[k].value) &&
				isPunct(tokens[k + 1], ".") &&
				isWord(tokens[k + 2], "connect") &&
				isPunct(tokens[k + 3], "(")
			)
		)
			continue;
		const open = k + 3;
		const close = matchBracket(tokens, open);
		const end = close < 0 ? tokens.length : close;
		const args = splitArgs(tokens, depths, open + 1, end, depths[open] + 1);
		const first = args[0] ? tokens[args[0][0]] : undefined;
		const format: DocFormat =
			first?.type === "ident" ? "react-parser" : "html-parser";
		const doc = baseDoc(file, cfg, format, tokens[k].line);
		if (format === "react-parser" && args[0]) {
			doc.component = tokens
				.slice(args[0][0], args[0][1])
				.map((t) => t.value)
				.join("");
		}
		// URL = first string argument that parses as a Figma URL, else the first string.
		let urlArg = -1;
		let firstString = -1;
		args.forEach(([s, e], idx) => {
			if (e - s !== 1 || !isLiteralString(tokens[s])) return;
			if (firstString < 0) firstString = idx;
			if (
				urlArg < 0 &&
				parseFigmaNodeUrl(
					applyDocumentUrlSubstitutions(tokens[s].value, cfg.urlSubstitutions),
				).ok
			)
				urlArg = idx;
		});
		const chosen = urlArg >= 0 ? urlArg : firstString;
		if (chosen < 0) {
			doc.issues.push(
				docIssue(
					"error",
					"E_MISSING_URL",
					"This figma.connect call has no Figma URL argument.",
					{
						line: doc.line,
						fix: "Pass the component's Figma URL as the URL argument of figma.connect.",
					},
				),
			);
		} else {
			applyUrl(doc, tokens[args[chosen][0]].value, cfg);
		}
		const optionsArg = args.find(
			([s], idx) => idx > Math.max(chosen, 0) && isPunct(tokens[s], "{"),
		);
		if (optionsArg) {
			const entries = objectEntries(tokens, depths, optionsArg[0]);
			const nestedRanges: Array<{ start: number; end: number; layer: string }> =
				[];
			const refTokens: Array<{ ref: PropRef; index: number }> = [];
			const propsEntry = entries.find((e) => e.key === "props" && !e.shorthand);
			if (propsEntry && isPunct(tokens[propsEntry.valueStart], "{")) {
				const pEnd = propsEntry.valueEnd;
				for (let m = propsEntry.valueStart; m + 3 < pEnd; m++) {
					if (
						!(
							tokens[m].type === "ident" &&
							names.has(tokens[m].value) &&
							isPunct(tokens[m + 1], ".") &&
							PARSER_HELPERS.has(tokens[m + 2].value) &&
							isPunct(tokens[m + 3], "(")
						)
					)
						continue;
					const helper = tokens[m + 2].value;
					const arg = tokens[m + 4];
					const line = tokens[m + 2].line;
					if (
						helper === "enum" ||
						helper === "boolean" ||
						helper === "string" ||
						helper === "instance" ||
						helper === "slot"
					) {
						if (!isLiteralString(arg)) {
							doc.dynamicRefs++;
							continue;
						}
						const ref: PropRef = { method: helper, prop: arg.value, line };
						if (
							(helper === "enum" || helper === "boolean") &&
							isPunct(tokens[m + 5], ",") &&
							isPunct(tokens[m + 6], "{")
						) {
							ref.mapKeys = objectKeys(tokens, depths, m + 6);
							if (isFlagMap(tokens, depths, m + 6)) ref.flagMap = true;
						}
						doc.refs.push(ref);
						refTokens.push({ ref, index: m });
					} else if (helper === "children") {
						if (isLiteralString(arg))
							doc.layerRefs.push({
								method: "children",
								layer: arg.value,
								line,
							});
						else if (isPunct(arg, "[")) {
							const aClose = matchBracket(tokens, m + 4);
							for (let q = m + 5; q > 0 && q < aClose; q++) {
								if (isLiteralString(tokens[q]))
									doc.layerRefs.push({
										method: "children",
										layer: tokens[q].value,
										line: tokens[q].line,
									});
							}
						}
					} else if (helper === "nestedProps") {
						if (!isLiteralString(arg)) continue;
						doc.layerRefs.push({
							method: "nestedProps",
							layer: arg.value,
							line,
						});
						if (isPunct(tokens[m + 5], ",") && isPunct(tokens[m + 6], "{")) {
							const nClose = matchBracket(tokens, m + 6);
							nestedRanges.push({
								start: m + 6,
								end: nClose < 0 ? pEnd : nClose,
								layer: arg.value,
							});
						}
					} else if (helper === "textContent") {
						if (isLiteralString(arg))
							doc.layerRefs.push({
								method: "findText",
								layer: arg.value,
								line,
							});
					}
				}
				// Refs inside figma.nestedProps('Layer', { … }) read the nested instance.
				for (const { ref, index } of refTokens) {
					const range = nestedRanges.find(
						(r) => index > r.start && index < r.end,
					);
					if (range) ref.via = range.layer;
				}
			}
			const variantEntry = entries.find(
				(e) => e.key === "variant" && !e.shorthand,
			);
			if (variantEntry && isPunct(tokens[variantEntry.valueStart], "{")) {
				const restriction: Record<string, string> = {};
				for (const v of objectEntries(
					tokens,
					depths,
					variantEntry.valueStart,
				)) {
					if (v.shorthand || v.valueEnd - v.valueStart !== 1) continue;
					const vt = tokens[v.valueStart];
					let value: string | undefined;
					if (isLiteralString(vt)) value = vt.value;
					else if (isWord(vt, "true") || isWord(vt, "false")) value = vt.value;
					if (value === undefined) continue;
					restriction[v.key] = value;
					doc.refs.push({
						method: "enum",
						prop: v.key,
						mapKeys: [value],
						line: tokens[v.keyIndex].line,
					});
				}
				if (Object.keys(restriction).length > 0)
					doc.variantRestriction = restriction;
			}
			const importsEntry = entries.find(
				(e) => e.key === "imports" && !e.shorthand,
			);
			if (importsEntry && isPunct(tokens[importsEntry.valueStart], "[")) {
				const iClose = matchBracket(tokens, importsEntry.valueStart);
				for (let q = importsEntry.valueStart + 1; q > 0 && q < iClose; q++) {
					if (isLiteralString(tokens[q])) doc.imports.push(tokens[q].value);
				}
			}
		}
		if (tokError) {
			doc.issues.push(
				docIssue("error", "E_SYNTAX", `Syntax error: ${tokError.message}`, {
					line: tokError.line,
				}),
			);
		}
		docs.push(finishDoc(doc));
		if (close > 0) k = close;
	}
	return docs;
}

function parseNativeFile(
	file: string,
	content: string,
	cfg: LoadedConfig,
	format: "swift" | "compose",
): CodeConnectDoc[] {
	const re =
		format === "swift"
			? /figmaNodeUrl\s*(?::\s*\w+\s*)?=\s*"([^"\n]+)"/g
			: /@FigmaConnect\(\s*url\s*=\s*"([^"\n]+)"/g;
	const docs: CodeConnectDoc[] = [];
	for (const m of content.matchAll(re)) {
		const line = content.slice(0, m.index ?? 0).split("\n").length;
		const doc = baseDoc(file, cfg, format, line);
		applyUrl(doc, m[1], cfg);
		doc.issues.push(
			docIssue(
				"info",
				"I_NOT_LINTED",
				`${format === "swift" ? "SwiftUI" : "Compose"} Code Connect files are indexed by URL only; their properties aren't checked.`,
				{ line },
			),
		);
		docs.push(finishDoc(doc));
	}
	return docs;
}

/**
 * Classify one file and parse its docs. Pure: batch templates come in through
 * `ctx.batchTemplates`.
 */
export function parseCodeConnectSource(
	path: string,
	content: string,
	ctx: ParseContext,
): ParseResult {
	const cfg = ctx.cfg;
	const issues: LintIssue[] = [];
	if (BATCH_NAME.test(path)) {
		return { docs: parseBatchFile(path, content, ctx), kind: "batch", issues };
	}
	if (TEMPLATE_NAME.test(path)) {
		if (isRawTemplate(content)) {
			return {
				docs: parseTemplateFile(path, content, cfg),
				kind: "template",
				issues,
			};
		}
		const tok = tokenize(content);
		if (hasFigmaConnect(tok.tokens)) {
			return {
				docs: parseParserFile(path, content, cfg, tok.tokens, tok.error),
				kind: "parser-file",
				issues,
			};
		}
		const issue = docIssue(
			"error",
			"E_NOT_A_TEMPLATE",
			"No leading // url= directive, so the CLI doesn't treat this as a template; with a parser configured, CLI 2.x rejects the whole run.",
			{
				file: path,
				line: 1,
				fix: "Add `// url=<Figma node URL>` as the first line.",
			},
		);
		if (cfg.path) issue.config = cfg.path;
		issues.push(issue);
		return { docs: [], kind: "not-template", issues };
	}
	if (path.endsWith(".swift") && content.includes("FigmaConnect")) {
		return {
			docs: parseNativeFile(path, content, cfg, "swift"),
			kind: "parser-file",
			issues,
		};
	}
	if (path.endsWith(".kt") && content.includes("@FigmaConnect")) {
		return {
			docs: parseNativeFile(path, content, cfg, "compose"),
			kind: "parser-file",
			issues,
		};
	}
	if (
		JS_LIKE.test(path) &&
		content.includes("connect") &&
		content.includes("figma")
	) {
		const tok = tokenize(content, { jsx: /\.(tsx|jsx)$/.test(path) });
		if (hasFigmaConnect(tok.tokens)) {
			return {
				docs: parseParserFile(path, content, cfg, tok.tokens, tok.error),
				kind: "parser-file",
				issues,
			};
		}
	}
	return { docs: [], kind: "other", issues };
}

// ---------------------------------------------------------------------------
// The index
// ---------------------------------------------------------------------------

/**
 * Config issue for a project CLI 2.x would refuse when run directly: a parser
 * applies and the include matches files that aren't parserless templates
 * (mirrors `isTemplateOnlyProject` in commands/connect.js).
 */
export function notTemplateOnlyIssue(
	cfg: LoadedConfig,
	files: readonly IndexedFile[],
): LintIssue | null {
	const include = cfg.effective.include;
	if (!cfg.effective.parser || !include) return null;
	// Only files the CLI itself would match count; the index may also hold
	// templates found through the parserless fallback (see scanRepo).
	const cliMatcher = createMatcher(include, cfg.effective.exclude);
	const bad = files.filter(
		(f) =>
			(f.kind === "other" ||
				f.kind === "parser-file" ||
				f.kind === "not-template") &&
			cliMatcher.test(relToProject(f.file, cfg.projectDir)),
	);
	if (bad.length === 0) return null;
	const issue: LintIssue = {
		severity: "error",
		scope: "config",
		code: "E_CONFIG_NOT_TEMPLATE_ONLY",
		message: `CLI 2.x will refuse this project when run directly: include matches ${bad.length} non-template file${bad.length === 1 ? "" : "s"}, e.g. ${bad[0].file}. Set codeConnect.include to your template files, e.g. ["src/**/*.figma.ts"].`,
		fix: 'Set codeConnect.include to your template files, e.g. ["src/**/*.figma.ts"].',
	};
	if (cfg.path) issue.config = cfg.path;
	return issue;
}

function projectDepth(rel: string): number {
	return rel === "." ? 0 : rel.split("/").length;
}

function joinRel(projectDir: string, rel: string): string {
	return projectDir === "." ? rel : `${projectDir}/${rel}`;
}

function relToProject(file: string, projectDir: string): string {
	return projectDir === "."
		? file
		: file.startsWith(`${projectDir}/`)
			? file.slice(projectDir.length + 1)
			: file;
}

interface Matched {
	abs: string;
	rel: string;
	cfg: LoadedConfig;
}

export async function scanRepo(opts: ScanOptions): Promise<CodeConnectIndex> {
	const { fs, root, configs } = opts;
	const p = pathFor(fs);
	let entriesVisited = 0;
	let filesScanned = 0;
	let truncated = false;
	const matched: Matched[] = [];
	const claimed = new Set<string>();
	const unreadable: Array<{ file: string; message: string }> = [];
	const issues: LintIssue[] = [];

	// Nested projects claim their own files first, and outer walks skip their folders.
	const ordered = [...configs].sort(
		(a, b) => projectDepth(b.projectDir) - projectDepth(a.projectDir),
	);
	walk: for (const cfg of ordered) {
		const cliInclude = cfg.effective.include ?? [];
		// Without codeConnect.include the CLI uses its parser's globs (e.g.
		// **/*.{tsx,jsx}), which miss template files entirely. Index those too, so
		// the tools still find the templates (and the CLI wrapper can run them)
		// while E_CONFIG_NOT_TEMPLATE_ONLY reports what the CLI itself would see.
		const fallback =
			cfg.effective.includeSource === "parser-default"
				? DEFAULT_PARSERLESS_INCLUDE_GLOBS
				: [];
		const include = [...cliInclude, ...fallback];
		if (include.length === 0) continue;
		const matcher = createMatcher(include, cfg.effective.exclude);
		const allowDot = include.some((pat) =>
			pat
				.replace(/^\/+/, "")
				.split("/")
				.some((seg) => seg.startsWith(".") && seg !== "." && seg !== ".."),
		);
		const nestedProjects = new Set(
			configs
				.map((c) => c.projectDir)
				.filter(
					(d) =>
						d !== cfg.projectDir &&
						(cfg.projectDir === "."
							? d !== "."
							: d.startsWith(`${cfg.projectDir}/`)),
				),
		);
		const stack: Array<{ abs: string; rel: string; depth: number }> = [
			{ abs: fromRepoRelative(root, cfg.projectDir, p), rel: "", depth: 0 },
		];
		while (stack.length > 0) {
			const { abs, rel, depth } = stack.pop() as {
				abs: string;
				rel: string;
				depth: number;
			};
			let entries: FsDirEntry[];
			try {
				entries = await fs.readdir(abs);
			} catch {
				continue;
			}
			entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
			const dirs: Array<{ abs: string; rel: string; depth: number }> = [];
			for (const e of entries) {
				if (++entriesVisited > LIMITS.walkEntries) {
					truncated = true;
					break walk;
				}
				// Symlinks are never followed: they could lead outside root or loop.
				if (e.type === "symlink" || e.type === "other") continue;
				const childRel = rel ? `${rel}/${e.name}` : e.name;
				if (e.type === "dir") {
					if (e.name === "node_modules" || e.name === ".git") continue;
					if (e.name.startsWith(".") && !allowDot) continue;
					if (nestedProjects.has(joinRel(cfg.projectDir, childRel))) continue;
					if (depth + 1 > LIMITS.walkDepth) {
						truncated = true;
						continue;
					}
					dirs.push({
						abs: p.join(abs, e.name),
						rel: childRel,
						depth: depth + 1,
					});
					continue;
				}
				filesScanned++;
				if (!matcher.test(childRel)) continue;
				const repoRel = joinRel(cfg.projectDir, childRel);
				if (claimed.has(repoRel)) continue;
				if (matched.length >= LIMITS.walkMatchedFiles) {
					truncated = true;
					continue;
				}
				claimed.add(repoRel);
				matched.push({ abs: p.join(abs, e.name), rel: repoRel, cfg });
			}
			// Reverse so the stack pops folders in name order.
			for (let i = dirs.length - 1; i >= 0; i--) stack.push(dirs[i]);
		}
	}

	const files: Array<IndexedFile & { cfgRef: LoadedConfig }> = [];
	const docs: CodeConnectDoc[] = [];
	const useCache = fs.kind === "node";
	// Bytes read (or held from the cache) in this scan, files and batch
	// templates together: per-file and count caps alone allow gigabytes.
	let bytes = 0;
	const overBudget = (size: number) => bytes + size > LIMITS.scanTotalBytes;
	// Batch templates by realpath, read once per scan however many batch files
	// (or spellings of the path) point at them.
	const templateReads = new Map<string, string | null>();
	for (const m of matched) {
		if (docs.length >= LIMITS.scanDocs) {
			truncated = true;
			unreadable.push({ file: m.rel, message: `not indexed: the index holds at most ${LIMITS.scanDocs} Code Connect docs` });
			continue;
		}
		const st = await fs.lstat(m.abs);
		if (!st?.isFile) continue;
		if (st.size > LIMITS.walkFileBytes) {
			unreadable.push({ file: m.rel, message: "over the 1 MB template limit" });
			continue;
		}
		if (overBudget(st.size)) {
			truncated = true;
			unreadable.push({ file: m.rel, message: "not indexed: this scan reached its total size budget" });
			continue;
		}
		const fingerprint = JSON.stringify([
			m.cfg.path,
			m.cfg.projectDir,
			m.cfg.effective.label,
			m.cfg.urlSubstitutions ?? null,
		]);
		const cacheKey = `${m.abs}\0${st.mtimeMs}\0${st.size}\0${fingerprint}`;
		const isBatch = BATCH_NAME.test(m.rel);
		let result =
			useCache && !isBatch ? cacheGet<ParseResult>(root, cacheKey) : undefined;
		if (!result) {
			let content: string;
			try {
				content = await fs.readText(m.abs, LIMITS.walkFileBytes);
			} catch (e) {
				unreadable.push({
					file: m.rel,
					message: e instanceof CcError ? e.message : "the file can't be read",
				});
				continue;
			}
			let batchTemplates: Map<string, string | null> | undefined;
			if (isBatch) {
				batchTemplates = new Map();
				for (const ref of batchTemplateRefs(m.rel, content)) {
					if (!ref.resolved || batchTemplates.has(ref.resolved)) continue;
					batchTemplates.set(
						ref.resolved,
						await readBatchTemplate(fs, root, ref.resolved, templateReads, (size) => {
							if (overBudget(size)) return false;
							bytes += size;
							return true;
						}),
					);
				}
			}
			result = parseCodeConnectSource(m.rel, content, {
				cfg: m.cfg,
				root,
				batchTemplates,
			});
			if (useCache && !isBatch) cacheSet(root, cacheKey, result, resultWeight(result));
		}
		bytes += st.size;
		files.push({
			file: m.rel,
			config: m.cfg.path,
			kind: result.kind,
			size: st.size,
			mtimeMs: st.mtimeMs,
			cfgRef: m.cfg,
		});
		// Cached results are shared; hand out copies so callers can't mutate the
		// cache. Batch results are never cached, so they go in as they are. A
		// loop, not push(...array): a spread of 100k+ docs overflows the stack.
		for (const d of result.docs) {
			if (docs.length >= LIMITS.scanDocs) {
				truncated = true;
				break;
			}
			docs.push(isBatch ? d : cloneDoc(d));
		}
		for (const i of result.issues) issues.push({ ...i });
	}

	for (const cfg of configs) {
		const issue = notTemplateOnlyIssue(
			cfg,
			files.filter((f) => f.cfgRef === cfg),
		);
		if (issue) issues.push(issue);
	}

	const keptDocs = opts.label
		? docs.filter((d) => d.label === opts.label)
		: docs;
	const byNode = new Map<string, CodeConnectDoc[]>();
	const byId = new Map<string, CodeConnectDoc[]>();
	for (const d of keptDocs) {
		if (d.fileKey && d.nodeId) {
			const key = `${d.fileKey}:${d.nodeId}`;
			const list = byNode.get(key);
			if (list) list.push(d);
			else byNode.set(key, [d]);
		}
		if (d.id !== undefined) {
			const list = byId.get(d.id);
			if (list) list.push(d);
			else byId.set(d.id, [d]);
		}
	}

	const sortedFiles = files
		.map(({ cfgRef: _cfg, ...f }) => f)
		.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
	return {
		docs: keptDocs,
		files: sortedFiles,
		byNode,
		byId,
		filesScanned,
		filesMatched: matched.length,
		truncated,
		unreadable,
		issues,
	};
}

async function readBatchTemplate(
	fs: FsPort,
	root: string,
	rel: string,
	reads: Map<string, string | null>,
	take: (size: number) => boolean,
): Promise<string | null> {
	if (!BATCH_TEMPLATE_NAME.test(rel)) return null;
	try {
		const abs = await resolveInsideRoot(fs, root, rel, {
			mustExist: true,
			field: "templateFile",
		});
		const known = reads.get(abs);
		if (known !== undefined) return known;
		const st = await fs.lstat(abs);
		if (!st?.isFile || st.size > LIMITS.walkFileBytes || !take(st.size)) {
			reads.set(abs, null);
			return null;
		}
		const text = await fs.readText(abs, LIMITS.walkFileBytes);
		reads.set(abs, text);
		return text;
	} catch {
		return null;
	}
}

/** Approximate bytes a parse result holds: its docs' template text (UTF-16). */
function resultWeight(r: ParseResult): number {
	let w = 0;
	const seen = new Set<string>();
	for (const d of r.docs) {
		if (d.template === undefined || seen.has(d.template)) continue;
		seen.add(d.template);
		w += d.template.length * 2;
	}
	return w;
}

function cloneDoc(d: CodeConnectDoc): CodeConnectDoc {
	return {
		...d,
		imports: [...d.imports],
		refs: d.refs.map((r) => ({
			...r,
			...(r.mapKeys ? { mapKeys: [...r.mapKeys] } : {}),
		})),
		layerRefs: d.layerRefs.map((r) => ({ ...r })),
		issues: d.issues.map((i) => ({ ...i })),
		...(d.variantRestriction
			? { variantRestriction: { ...d.variantRestriction } }
			: {}),
	};
}

/**
 * Index files passed by value (Cloud Mode). Same code path as scanRepo over an
 * inline port; configs default to the figma.config.json files among `files`.
 */
export async function indexInlineFiles(
	files: readonly InlineFile[],
	configs?: LoadedConfig[],
	opts: { label?: string } = {},
): Promise<CodeConnectIndex & { configs: LoadedConfig[] }> {
	const fs = createInlineFsPort(files);
	const loaded =
		configs ?? (await loadConfigs(fs, INLINE_ROOT, "auto")).configs;
	const index = await scanRepo({
		fs,
		root: INLINE_ROOT,
		configs: loaded,
		label: opts.label,
	});
	return { ...index, configs: loaded };
}
