/**
 * Glob matching for figma.config.json include/exclude (spec §4.6).
 *
 * The Code Connect CLI matches with node-glob 14 / minimatch 11. We need the
 * same answer without the dependency (and inside a Worker), for two jobs: the
 * static index must see the files the CLI would see, and the sanitized config we
 * hand the CLI must list exactly the files we scanned. The subset below covers
 * what real configs use; anything else is matched literally and reported as
 * `W_GLOB_UNSUPPORTED` rather than guessed at.
 *
 * Patterns come from repos, which aren't trusted, so matching never uses a
 * backtracking regex: a segment with many `*` (`src/********.figma.ts`, or
 * `*-*-*-*…`) would take exponential or high-polynomial time per path. Each
 * segment is matched with the linear two-pointer wildcard algorithm and `**`
 * with a memoized walk over path segments.
 */

import { CcError } from "./errors.js";
import { LIMITS } from "./limits.js";

/** Anything with a `test(path)`: what a compiled glob is used as. */
export interface PathTest {
	test(path: string): boolean;
}

export interface CompiledGlob {
	pattern: string;
	re: PathTest;
	/** Constructs treated literally (each becomes a W_GLOB_UNSUPPORTED issue). */
	unsupported: string[];
}

export interface CompileOptions {
	/**
	 * Let `*`, `**` and `?` match names starting with ".". node-glob leaves this
	 * off for include patterns and always turns it on for ignore patterns.
	 */
	dot?: boolean;
}

/** One position of a segment pattern; each non-star token matches exactly one character. */
type SegTok =
	| { k: "lit"; c: string }
	| { k: "any" }
	| { k: "star" }
	| { k: "cls"; test: (c: string) => boolean };

type PatSeg = { k: "globstar" } | { k: "seg"; toks: SegTok[]; noDot: boolean };

interface CompiledPattern {
	/** A trailing "/" only matches directories; files never match. */
	never: boolean;
	segs: PatSeg[];
	dot: boolean;
}

/**
 * Linear wildcard match of one name (no "/") against single-character tokens
 * and `*`: greedy, backtracking only to the last star, O(name × pattern).
 */
export function matchTokens(toks: readonly SegTok[], s: string): boolean {
	let p = 0;
	let i = 0;
	let starP = -1;
	let starI = 0;
	const one = (t: SegTok, c: string) => (t.k === "lit" ? t.c === c : t.k === "any" ? true : t.k === "cls" ? t.test(c) : false);
	while (i < s.length) {
		const t = toks[p];
		if (t && t.k === "star") {
			starP = p++;
			starI = i;
		} else if (t && one(t, s[i])) {
			p++;
			i++;
		} else if (starP >= 0) {
			p = starP + 1;
			i = ++starI;
		} else return false;
	}
	while (toks[p]?.k === "star") p++;
	return p === toks.length;
}

/** `*` matches any run of characters; everything else is literal (layer-name patterns). */
export function starMatch(pattern: string, s: string): boolean {
	const toks: SegTok[] = [];
	for (let i = 0; i < pattern.length; i++) {
		const c = pattern[i];
		if (c !== "*") toks.push({ k: "lit", c });
		else if (toks[toks.length - 1]?.k !== "star") toks.push({ k: "star" });
	}
	return matchTokens(toks, s);
}

function matchCompiled(cp: CompiledPattern, path: string): boolean {
	if (cp.never) return false;
	const parts = path.split("/");
	const { segs } = cp;
	const m = segs.length;
	const n = parts.length;
	// A segment a `**` may consume: non-empty, and no leading "." unless dot.
	const globOk = (x: string) => x.length > 0 && (cp.dot || !x.startsWith("."));
	const memo = new Map<number, boolean>();
	const go = (pi: number, si: number): boolean => {
		const key = pi * (n + 1) + si;
		const hit = memo.get(key);
		if (hit !== undefined) return hit;
		let r = false;
		if (pi === m) r = si === n;
		else {
			const seg = segs[pi];
			if (seg.k === "globstar") {
				if (pi === m - 1) {
					// A trailing `**` needs at least one more segment.
					r = si < n;
					for (let k = si; r && k < n; k++) if (!globOk(parts[k])) r = false;
				} else {
					for (let k = si; k <= n; k++) {
						if (go(pi + 1, k)) {
							r = true;
							break;
						}
						if (k < n && !globOk(parts[k])) break;
					}
				}
			} else if (si < n) {
				const name = parts[si];
				r = !(seg.noDot && name.startsWith(".")) && matchTokens(seg.toks, name) && go(pi + 1, si + 1);
			}
		}
		memo.set(key, r);
		return r;
	};
	return go(0, 0);
}

/**
 * Expand one level of `{a,b}` alternation. Nested groups and `{1..3}` ranges
 * are escaped so they match literally, and reported.
 */
function expandBraces(pattern: string, unsupported: string[]): string[] {
	const results: string[] = [];
	const queue: string[] = [pattern];
	while (queue.length > 0) {
		const p = queue.shift() as string;
		const group = findBraceGroup(p);
		if (!group) {
			results.push(p);
			continue;
		}
		const { start, end, alternatives, literal, reason } = group;
		if (literal) {
			if (reason) unsupported.push(reason);
			// Escape this group's braces and commas so the next pass skips it.
			const escaped = p
				.slice(start, end + 1)
				.replace(/(?<!\\)([{},])/g, "\\$1");
			queue.unshift(p.slice(0, start) + escaped + p.slice(end + 1));
			continue;
		}
		for (const alt of alternatives) {
			if (results.length + queue.length >= LIMITS.globBraceExpansions) {
				unsupported.push(
					`brace expansion of "${pattern}" stops at ${LIMITS.globBraceExpansions} patterns`,
				);
				return results.concat(queue);
			}
			queue.push(p.slice(0, start) + alt + p.slice(end + 1));
		}
	}
	return results;
}

function findBraceGroup(p: string): {
	start: number;
	end: number;
	alternatives: string[];
	literal: boolean;
	reason?: string;
} | null {
	for (let i = 0; i < p.length; i++) {
		const ch = p[i];
		if (ch === "\\") {
			i++;
			continue;
		}
		if (ch !== "{") continue;
		let depth = 0;
		let nested = false;
		const parts: string[] = [];
		let current = "";
		for (let j = i; j < p.length; j++) {
			const c = p[j];
			if (c === "\\") {
				current += c + (p[j + 1] ?? "");
				j++;
				continue;
			}
			if (c === "{") {
				depth++;
				if (depth > 1) nested = true;
				if (depth === 1) continue;
			} else if (c === "}") {
				depth--;
				if (depth === 0) {
					parts.push(current);
					if (nested) {
						return {
							start: i,
							end: j,
							alternatives: [],
							literal: true,
							reason: `nested braces in "${p}"`,
						};
					}
					if (parts.length < 2) {
						const isRange = /^-?\w+\.\.-?\w+(\.\.\d+)?$/.test(parts[0] ?? "");
						return {
							start: i,
							end: j,
							alternatives: [],
							literal: true,
							reason: isRange ? `brace range "{${parts[0]}}"` : undefined,
						};
					}
					return { start: i, end: j, alternatives: parts, literal: false };
				}
			} else if (c === "," && depth === 1) {
				parts.push(current);
				current = "";
				continue;
			}
			current += c;
		}
		// Unclosed brace: minimatch treats it literally, no warning needed.
		return null;
	}
	return null;
}

function compileSegment(
	seg: string,
	dot: boolean,
	unsupported: string[],
): PatSeg {
	const toks: SegTok[] = [];
	const lit = (str: string) => {
		for (const c of str.split("")) toks.push({ k: "lit", c });
	};
	for (let i = 0; i < seg.length; i++) {
		const ch = seg[i];
		const next = seg[i + 1];
		if (ch === "\\") {
			lit(next === undefined ? "\\" : next);
			i++;
			continue;
		}
		if (
			(ch === "@" || ch === "+" || ch === "!" || ch === "*" || ch === "?") &&
			next === "("
		) {
			unsupported.push(`extglob "${ch}(" in "${seg}"`);
			lit(`${ch}(`);
			i++;
			continue;
		}
		if (ch === "*") {
			// Runs of stars are one star (as in minimatch).
			if (toks[toks.length - 1]?.k !== "star") toks.push({ k: "star" });
			continue;
		}
		if (ch === "?") {
			toks.push({ k: "any" });
			continue;
		}
		if (ch === "[") {
			const cls = compileClass(seg, i, unsupported);
			if (cls) {
				const re = new RegExp(`^${cls.regex}$`);
				toks.push({ k: "cls", test: (c) => re.test(c) });
				i = cls.end;
				continue;
			}
			lit("[");
			continue;
		}
		lit(ch);
	}
	// node-glob's dot rule: a segment pattern that doesn't start with "." never
	// matches a name that does.
	const startsWithDot = seg.startsWith(".") || seg.startsWith("\\.");
	return { k: "seg", toks, noDot: !(dot || startsWithDot) };
}

function compileClass(
	seg: string,
	start: number,
	unsupported: string[],
): { regex: string; end: number } | null {
	let j = start + 1;
	let negate = false;
	if (seg[j] === "!" || seg[j] === "^") {
		negate = true;
		j++;
	}
	const contentStart = j;
	if (seg[j] === "]") j++;
	for (; j < seg.length; j++) {
		if (seg[j] === "\\") {
			j++;
			continue;
		}
		if (seg[j] === "]") break;
	}
	if (j >= seg.length) return null;
	const content = seg.slice(contentStart, j);
	if (content.includes("[:")) {
		unsupported.push(`POSIX character class in "${seg}"`);
		return null;
	}
	let body = "";
	for (let k = 0; k < content.length; k++) {
		const c = content[k];
		if (c === "\\") {
			const n = content[k + 1];
			if (n !== undefined) body += /[\\\]^[-]/.test(n) ? `\\${n}` : n;
			k++;
		} else if (c === "]" || c === "[" || c === "^") {
			body += `\\${c}`;
		} else {
			body += c;
		}
	}
	// Classes never match "/" in minimatch.
	const regex = negate ? `[^/${body}]` : `(?!/)[${body}]`;
	return { regex, end: j };
}

function compileExpanded(
	pattern: string,
	dot: boolean,
	unsupported: string[],
): CompiledPattern {
	let p = pattern.replace(/^\/+/, "");
	while (p.startsWith("./")) p = p.slice(2);
	const segs = p
		.split("/")
		.filter((s, i, arr) => s !== "" || i === arr.length - 1);
	// A trailing "/" (empty last segment) only matches directories; files never match.
	if (segs.length > 0 && segs[segs.length - 1] === "") return { never: true, segs: [], dot };
	const out: PatSeg[] = [];
	for (const s of segs) {
		if (s === "**") {
			if (out[out.length - 1]?.k !== "globstar") out.push({ k: "globstar" });
			continue;
		}
		out.push(compileSegment(s, dot, unsupported));
	}
	return { never: false, segs: out, dot };
}

export function compileGlobDetailed(
	pattern: string,
	opts: CompileOptions = {},
): CompiledGlob {
	if (typeof pattern !== "string" || pattern.length > LIMITS.globPatternChars) {
		throw new CcError(
			"CC_INPUT_TOO_LARGE",
			`Glob patterns are limited to ${LIMITS.globPatternChars} characters.`,
		);
	}
	const unsupported: string[] = [];
	const expanded = expandBraces(pattern, unsupported);
	const compiled = expanded.map((p) =>
		compileExpanded(p, opts.dot === true, unsupported),
	);
	const re: PathTest = { test: (path: string) => compiled.some((c) => matchCompiled(c, path)) };
	return { pattern, re, unsupported: [...new Set(unsupported)] };
}

export function compileGlob(
	pattern: string,
	opts: CompileOptions = {},
): PathTest {
	return compileGlobDetailed(pattern, opts).re;
}

export interface GlobMatcher {
	test(path: string): boolean;
	/** One entry per unsupported construct, for W_GLOB_UNSUPPORTED. */
	unsupported: string[];
}

/**
 * Include/exclude matcher over POSIX paths relative to the project folder.
 * Exclude patterns use node-glob's ignore semantics (dot: true).
 */
export function createMatcher(
	include: readonly string[],
	exclude: readonly string[],
): GlobMatcher {
	if (
		include.length > LIMITS.globIncludePatterns ||
		exclude.length > LIMITS.globExcludePatterns
	) {
		throw new CcError(
			"CC_INPUT_TOO_LARGE",
			`figma.config.json is limited to ${LIMITS.globIncludePatterns} include and ${LIMITS.globExcludePatterns} exclude patterns.`,
		);
	}
	const inc = include.map((p) => compileGlobDetailed(p));
	const exc = exclude.map((p) => compileGlobDetailed(p, { dot: true }));
	const unsupported = [
		...new Set([...inc, ...exc].flatMap((c) => c.unsupported)),
	];
	return {
		unsupported,
		test(path: string): boolean {
			const rel = path.replace(/^\.\//, "");
			return (
				inc.some((c) => c.re.test(rel)) && !exc.some((c) => c.re.test(rel))
			);
		},
	};
}

export function matches(
	path: string,
	include: readonly string[],
	exclude: readonly string[],
): boolean {
	return createMatcher(include, exclude).test(path);
}

/**
 * Escape a literal path so node-glob/minimatch match exactly that path. The CLI
 * doesn't set `windowsPathsNoEscape`, so backslash escaping applies on every OS.
 */
export function escapeGlobLiteral(path: string): string {
	return path.replace(/[*?[\]{}()!+@\\]/g, "\\$&");
}

const MAGIC = /[*?[\]{}()!+@\\]/;

/** Leading path segments before the first one with glob syntax, e.g. "src/**\/*.ts" → "src". */
export function staticPrefix(pattern: string): string {
	let p = pattern.replace(/^\/+/, "");
	while (p.startsWith("./")) p = p.slice(2);
	const out: string[] = [];
	const segs = p.split("/");
	for (let i = 0; i < segs.length - 1; i++) {
		if (MAGIC.test(segs[i]) || segs[i] === "") break;
		out.push(segs[i]);
	}
	return out.join("/");
}
