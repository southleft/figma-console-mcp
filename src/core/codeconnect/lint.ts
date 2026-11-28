/**
 * Drift lint: Code Connect docs × live Figma components (spec §4.16).
 *
 * The CLI doesn't check template property names, so a renamed property or a
 * removed variant value only shows up as a broken snippet in Dev Mode. This
 * checks each doc's refs against the component's definitions, its layer refs
 * against the component's layers, and its directives against the repo.
 * Static doc issues the scanner found (syntax, url, imports) are passed
 * through so callers get one list.
 */

import * as nodePath from "node:path";
import type { LintContext } from "./figma-context.js";
import { type FsPort, INLINE_ROOT } from "./fs-port.js";
import { starMatch } from "./glob.js";
import { tokenize } from "./js-tokenizer.js";
import { bindableNames } from "./mapping.js";
import { BOOLEAN_VALUES, norm } from "./parity-helpers.js";
import { resolveInsideRoot } from "./paths.js";
import type { CodeConnectDoc, CodeModel, FigmaComponentContext, FigmaProp, LintIssue, PropRef } from "./types.js";

const posix = nodePath.posix;

export interface LintCodeInfo {
	model: CodeModel;
	/** Every name the source module exports. */
	exports: string[];
}

export interface LintChecks {
	layers?: boolean;
	codeProps?: boolean;
	publishStatus?: boolean;
}

export interface LintOptions {
	fs?: FsPort;
	root?: string;
	/** Keyed by doc.file. */
	codeModels?: Map<string, LintCodeInfo>;
	checks?: LintChecks;
	/** Docs pointing at another file get I_OTHER_FILE instead of node checks. */
	libraryFileKey?: string;
}

function issue(doc: CodeConnectDoc, severity: LintIssue["severity"], code: string, message: string, extra: Partial<LintIssue> = {}): LintIssue {
	const out: LintIssue = { severity, scope: "doc", code, message, file: doc.file, line: extra.line ?? doc.line };
	if (doc.config) out.config = doc.config;
	if (doc.nodeId) out.nodeId = doc.nodeId;
	if (doc.component) out.component = doc.component;
	return { ...out, ...extra };
}

/** Levenshtein distance, capped (returns cap+1 once exceeded). */
export function levenshtein(a: string, b: string, cap = 3): number {
	if (Math.abs(a.length - b.length) > cap) return cap + 1;
	let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const cur = [i];
		let rowMin = i;
		for (let j = 1; j <= b.length; j++) {
			cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
			rowMin = Math.min(rowMin, cur[j]);
		}
		if (rowMin > cap) return cap + 1;
		prev = cur;
	}
	return prev[b.length];
}

function suggest(name: string, candidates: string[]): string | undefined {
	const ci = candidates.find((c) => c.toLowerCase() === name.toLowerCase());
	if (ci) return ci;
	let best: string | undefined;
	let bestD = 3;
	for (const c of candidates) {
		const d = levenshtein(name, c, 2);
		if (d <= 2 && d < bestD) {
			best = c;
			bestD = d;
		}
	}
	return best;
}

function isBooleanLike(p: FigmaProp): boolean {
	const o = p.options ?? [];
	return o.length === 2 && o.every((x) => BOOLEAN_VALUES.has(norm(x)));
}

/**
 * A wildcard layer name (`Icon*`) as a matcher. Linear, never a regex: the
 * pattern comes from a repo template and the names from the Figma file, and
 * `* * * *…` against long names would make a backtracking regex hang.
 */
function layerPattern(name: string): { test(n: string): boolean } | null {
	if (!name.includes("*")) return null;
	return { test: (n: string) => starMatch(name, n) };
}

function isContext(c: LintContext | undefined): c is FigmaComponentContext {
	return !!c && "properties" in c;
}

/** Attribute names an example passes, from renderProp calls and literal attributes in the example text. */
export function exampleAttributes(template: string): string[] {
	const { tokens } = tokenize(template);
	const out = new Set<string>();
	for (let k = 0; k + 2 < tokens.length; k++) {
		if (tokens[k].value === "renderProp" && tokens[k + 1]?.value === "(" && (tokens[k + 2]?.type === "string" || tokens[k + 2]?.type === "template-full")) out.add(tokens[k + 2].value);
	}
	for (const t of tokens) {
		if (t.type !== "template-full" && t.type !== "template-start" && t.type !== "template-middle" && t.type !== "template-end") continue;
		for (const m of t.value.matchAll(/\s([A-Za-z_][\w:-]*)=["{]/g)) out.add(m[1]);
	}
	return [...out];
}

const ALWAYS_OK_ATTRS = /^(key|ref|className|class|style|id|slot|role|tabIndex|data-.*|aria-(?!invalid$).*)$/;

function checkRef(doc: CodeConnectDoc, ref: PropRef, props: FigmaProp[], where: string, out: LintIssue[]): void {
	const p = props.find((x) => x.base === ref.prop);
	if (!p) {
		const s = suggest(ref.prop, props.map((x) => x.base));
		out.push(
			issue(doc, "error", "E_UNKNOWN_PROPERTY", `'${ref.prop}' isn't a property of ${where}.${s ? ` Did you mean '${s}'?` : ""}`, {
				line: ref.line,
				...(s ? { fix: `Did you mean '${s}'?` } : {}),
			}),
		);
		return;
	}
	const m = ref.method;
	const wrong =
		((m === "getEnum" || m === "enum") && p.type !== "VARIANT") ||
		((m === "getInstanceSwap" || m === "instance") && p.type !== "INSTANCE_SWAP") ||
		((m === "getSlot" || m === "slot") && p.type !== "SLOT") ||
		(m === "getBoolean" && p.type === "VARIANT" && !isBooleanLike(p) && !ref.mapKeys);
	if (wrong) {
		const expected = { VARIANT: "getEnum", BOOLEAN: "getBoolean", TEXT: "getString", INSTANCE_SWAP: "getInstanceSwap", SLOT: "getSlot" }[p.type];
		out.push(issue(doc, "error", "E_WRONG_ACCESSOR", `${m}('${ref.prop}') reads a ${p.type} property; use ${expected}.`, { line: ref.line, fix: `Use ${expected}('${ref.prop}').` }));
		return;
	}
	if (p.type !== "VARIANT" || !ref.mapKeys || (isBooleanLike(p) && (m === "getBoolean" || m === "boolean"))) return;
	if (m !== "getEnum" && m !== "enum" && m !== "getBoolean" && m !== "boolean") return;
	const options = p.options ?? [];
	const restricted = doc.variantRestriction?.[ref.prop] !== undefined && ref.mapKeys.length === 1 && ref.mapKeys[0] === doc.variantRestriction[ref.prop];
	// A flag map (`{ Disabled: true }`) leaves the other options undefined on
	// purpose: the prop is omitted for them. Stale keys are still checked below.
	if (!restricted && !ref.flagMap && (m === "getEnum" || m === "enum")) {
		const missing = options.filter((o) => !ref.mapKeys?.includes(o));
		if (missing.length)
			out.push(
				issue(doc, "warning", "W_ENUM_MISSING_VALUES", `${ref.prop} map is missing ${missing.map((x) => `'${x}'`).join(", ")} — instances with ${missing.map((x) => `${ref.prop}=${x}`).join(", ")} render undefined.`, { line: ref.line }),
			);
	}
	const stale = ref.mapKeys.filter((k) => !options.includes(k));
	for (const k of stale) out.push(issue(doc, "warning", "W_ENUM_STALE_VALUES", `'${k}' is no longer a ${ref.prop} option.`, { line: ref.line }));
}

/**
 * Lint docs against their Figma contexts (keyed "fileKey:nodeId") and the
 * repo. Returns the docs' own static issues plus the context-based ones.
 */
export async function lintDocs(docs: CodeConnectDoc[], contexts: Map<string, LintContext>, opts: LintOptions = {}): Promise<LintIssue[]> {
	const checks = { layers: true, codeProps: true, publishStatus: true, ...(opts.checks ?? {}) };
	const out: LintIssue[] = [];
	for (const doc of docs) {
		out.push(...doc.issues.map((i) => ({ ...i })));
		if (doc.dynamicRefs > 0)
			out.push(
				issue(
					doc,
					"info",
					"I_DYNAMIC_REFS",
					doc.dynamicRefs === 1
						? "1 property name is computed at runtime and wasn't checked."
						: `${doc.dynamicRefs} property names are computed at runtime and weren't checked.`,
				),
			);
		await sourceChecks(doc, opts, out);
		if (!doc.fileKey || !doc.nodeId || doc.format === "swift" || doc.format === "compose") continue;
		if (opts.libraryFileKey && doc.fileKey !== opts.libraryFileKey) {
			out.push(issue(doc, "info", "I_OTHER_FILE", `This doc points at file ${doc.fileKey}, not the audited library ${opts.libraryFileKey}.`));
			continue;
		}
		const ctx = contexts.get(`${doc.fileKey}:${doc.nodeId}`);
		if (!ctx) continue;
		if ("missing" in ctx) {
			out.push(issue(doc, "error", "E_NODE_NOT_FOUND", `Node ${doc.nodeId} isn't in ${doc.fileKey}. It may have been deleted or moved to another file.`));
			continue;
		}
		if ("notComponent" in ctx) {
			out.push(issue(doc, "error", "E_NOT_COMPONENT", `Node ${doc.nodeId} is a ${ctx.notComponent}, not a component or component set.`, { fix: "Point the url at the main component or its component set." }));
			continue;
		}
		if ("variantOf" in ctx) {
			out.push(issue(doc, "error", "E_IS_VARIANT", `Node ${doc.nodeId} is a variant; Code Connect maps component sets.`, { fix: `Point the url at the component set: node-id=${ctx.variantOf.replace(/:/g, "-")}.` }));
			continue;
		}
		if (!isContext(ctx)) continue;
		const where = `${ctx.name}`;
		for (const ref of doc.refs) {
			if (ref.via === "?") continue;
			if (ref.via) {
				const layer = ctx.descendants.find((d) => d.name === ref.via && d.type === "INSTANCE");
				if (layer?.exposedProps?.length) checkRef(doc, ref, layer.exposedProps, `${ref.via} in ${where}`, out);
				continue;
			}
			if (ctx.partial) continue;
			checkRef(doc, ref, ctx.properties, where, out);
		}
		if (checks.layers && !ctx.partial && !ctx.layerNamesTruncated && ctx.layerNames.length) {
			for (const lr of doc.layerRefs) {
				const pat = layerPattern(lr.layer);
				const found = pat ? ctx.layerNames.some((n) => pat.test(n)) : ctx.layerNames.includes(lr.layer);
				if (!found) out.push(issue(doc, "warning", "W_LAYER_NOT_FOUND", `No layer named '${lr.layer}' in ${where}.`, { line: lr.line }));
			}
		}
		if (checks.publishStatus) {
			if (ctx.publishStatus === "UNPUBLISHED") out.push(issue(doc, "warning", "W_UNPUBLISHED", "Dev Mode shows Code Connect only for components published to a team library."));
			else if (ctx.publishStatus === "CHANGED") out.push(issue(doc, "info", "I_UNPUBLISHED_CHANGES", `${where} has unpublished changes; Dev Mode shows the last published version.`));
		}
		if (checks.codeProps) codeChecks(doc, opts.codeModels?.get(doc.file), out);
	}
	out.push(...crossDocChecks(docs));
	return out;
}

async function sourceChecks(doc: CodeConnectDoc, opts: LintOptions, out: LintIssue[]): Promise<void> {
	const src = doc.source?.trim();
	if (!src || /^[a-z][a-z0-9+.-]*:/i.test(src)) return;
	out.push(issue(doc, "info", "I_SOURCE_NOT_URL", "Dev Mode shows this as text, not a link. Regenerate with sourceUrl: 'repo' or use a full URL."));
	// Files passed inline are Code Connect files and configs, not component
	// sources, so a source that isn't among them says nothing about the repo
	// (and Cloud generate writes relative sources unless repoUrl is passed).
	if (!opts.fs || !opts.root || opts.root === INLINE_ROOT) return;
	const clean = src.replace(/\\/g, "/");
	const candidates = clean.startsWith("/") ? [] : [posix.normalize(clean), posix.normalize(posix.join(posix.dirname(doc.file), clean))];
	if (doc.config && doc.config !== "figma.config.json") candidates.push(posix.normalize(posix.join(posix.dirname(doc.config), clean)));
	for (const rel of candidates) {
		if (rel.startsWith("..")) continue;
		try {
			const abs = await resolveInsideRoot(opts.fs, opts.root, rel, { mustExist: true, field: "source" });
			const st = await opts.fs.lstat(abs);
			if (st?.isFile) return;
		} catch {
			/* try the next candidate */
		}
	}
	out.push(issue(doc, "warning", "W_SOURCE_MISSING", `// source=${src.slice(0, 200)} isn't a file under repoRoot.`));
}

function codeChecks(doc: CodeConnectDoc, info: LintCodeInfo | undefined, out: LintIssue[]): void {
	if (!info) return;
	const { model } = info;
	if (model.framework === "react" && doc.component && /^[A-Za-z_$][\w$]*$/.test(doc.component) && model.confidence !== "low" && !info.exports.includes(doc.component)) {
		out.push(issue(doc, "warning", "W_COMPONENT_NOT_EXPORTED", `// component=${doc.component} isn't exported by ${model.sourcePath ?? "the source"}.`));
	}
	// Components that spread native-element props accept every HTML attribute; only check the rest.
	if (model.confidence !== "high" || model.nativeElement || !doc.template) return;
	const bindable = bindableNames(model);
	const attrs = new Set(model.props.map((p) => p.attribute).filter((a): a is string => !!a));
	for (const a of exampleAttributes(doc.template)) {
		if (bindable.has(a) || attrs.has(a) || ALWAYS_OK_ATTRS.test(a)) continue;
		out.push(issue(doc, "warning", "W_UNKNOWN_CODE_PROP", `The example passes ${a}, which ${model.componentName}'s props don't declare.`));
	}
}

function crossDocChecks(docs: CodeConnectDoc[]): LintIssue[] {
	const out: LintIssue[] = [];
	const groups = new Map<string, CodeConnectDoc[]>();
	for (const d of docs) {
		if (!d.fileKey || !d.nodeId) continue;
		const fp = d.variantRestriction
			? JSON.stringify(Object.entries(d.variantRestriction).sort(([a], [b]) => (a < b ? -1 : 1)))
			: "";
		const key = `${d.fileKey}:${d.nodeId}\0${d.label}\0${fp}`;
		groups.set(key, [...(groups.get(key) ?? []), d]);
	}
	for (const list of groups.values()) {
		if (list.length < 2) continue;
		for (const d of list) {
			out.push(
				issue(d, "warning", "W_DUPLICATE_DOC", "Publishing more than one template for the same node and label; which one Dev Mode shows is undefined.", {
					fix: `Other docs: ${list.filter((x) => x !== d).map((x) => x.file).join(", ").slice(0, 300)}`,
				}),
			);
		}
	}
	const ids = new Map<string, CodeConnectDoc[]>();
	for (const d of docs) {
		if (d.id === undefined || !d.fileKey || !d.nodeId) continue;
		const key = `${d.label}\0${d.id}`;
		ids.set(key, [...(ids.get(key) ?? []), d]);
	}
	for (const list of ids.values()) {
		const nodes = new Set(list.map((d) => `${d.fileKey}:${d.nodeId}`));
		if (nodes.size < 2) continue;
		for (const d of list)
			out.push(issue(d, "warning", "W_ID_COLLISION", `Template id '${d.id}' is also used for another component (label ${d.label}); nested lookups by id can pick the wrong one.`));
	}
	return out;
}
