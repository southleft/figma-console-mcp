/**
 * figma_audit_code_connect (spec §6.3): Code Connect coverage and drift for a
 * Figma library against the repo, as a pass/fail gate CI can use.
 *
 * Static and read-only: the index comes from the scanner, never from the
 * repo's CLI (D2), and the Figma side is read through the bridge (any plan) or
 * REST (published components only). Coverage is per label and per
 * figma.config.json, so a monorepo with React and SwiftUI projects reports
 * both.
 */

import { type CatalogEntry, pairLibraries } from "../adherence/matching.js";
import { locateCli } from "./cli-locate.js";
import { listComponentFiles, reactCodeModel, reactExports, sourceToRepoPath } from "./code-model.js";
import type { LoadedConfig } from "./config.js";
import { CcError } from "./errors.js";
import { type FigmaSource, getInventory, getLintContexts, type Inventory, type LintContext } from "./figma-context.js";
import { LIMITS } from "./limits.js";
import { type LintCodeInfo, lintDocs } from "./lint.js";
import { fromRepoRelative, pathFor } from "./paths.js";
import {
	buildIndex,
	type CodeConnectToolDeps,
	configLabel,
	docsRequired,
	jsonBytes,
	openPorts,
	pickSource,
	type Ports,
	readInsideRoot,
	throwIfAborted,
} from "./tool-env.js";
import type { CodeConnectDoc, InlineFile, LintIssue } from "./types.js";

export interface AuditArgs {
	repoRoot?: string;
	files?: InlineFile[];
	configs?: "auto" | string[];
	libraryFileKey?: string;
	figmaSource?: FigmaSource;
	label?: string;
	checks?: { layers?: boolean; codeProps?: boolean; publishStatus?: boolean; config?: boolean };
	suggest?: boolean;
	componentsDir?: string;
	failOn?: "error" | "warning" | "never";
	minCoverage?: number;
	maxComponents?: number;
	fileKey?: string;
}

export interface AuditResponse {
	status: "pass" | "fail";
	failedBecause?: string[];
	library: { fileKey: string; name?: string; source: "bridge" | "rest"; publishedOnly: boolean };
	coverage: {
		components: number;
		mapped: number;
		percent: number;
		byLabel: Record<string, { mapped: number; percent: number }>;
		byConfig: Record<string, { label: string; mapped: number; percent: number }>;
	};
	mapped: Array<{ name: string; nodeId: string; labels: string[]; files?: string[] }>;
	unmapped: Array<{
		name: string;
		nodeId: string;
		publishStatus: string;
		suggestion?: { codeComponent: string; path: string; matchedBy: string };
	}>;
	private: Array<{ name: string; nodeId: string }>;
	issues: LintIssue[];
	issueCounts: { errors: number; warnings: number; info: number };
	otherFiles: Array<{ fileKey: string; docs: number }>;
	configs: Array<{
		path: string | null;
		project: string;
		label: string;
		parser: string | null;
		parserSource: string;
		include: string[] | null;
		includeSource: string;
		filesMatched: number;
		docs: number;
		unreadable: Array<{ file: string; message: string }>;
		urlSubstitutions?: Record<string, string>;
	}>;
	notes: string[];
	truncated?: boolean;
	next?: string;
}

const STATIC_NOTE_LOCAL =
	"Static check: the repo's Code Connect CLI wasn't run. For exactly what the CLI would publish, run a figma_publish_code_connect dry run (Local Mode).";
// Cloud Mode text never names a tool Cloud doesn't register (integration D7).
const STATIC_NOTE_CLOUD =
	"Static check: the repo's Code Connect CLI wasn't run. For exactly what it would publish, run `npx figma connect publish --dry-run` in the repository.";
/** Source files read for code-prop lint; enough for large libraries without reading a whole monorepo. */
const MAX_SOURCE_READS = 300;

const SEVERITY_ORDER: Record<LintIssue["severity"], number> = { error: 0, warning: 1, info: 2 };

function percent(mapped: number, total: number): number {
	return total ? Math.round((mapped / total) * 1000) / 10 : 0;
}

export async function runAudit(deps: CodeConnectToolDeps, args: AuditArgs, signal?: AbortSignal): Promise<AuditResponse> {
	const notes: string[] = [deps.isRemoteMode ? STATIC_NOTE_CLOUD : STATIC_NOTE_LOCAL];
	const source = pickSource(deps, args, notes);
	if (source.kind === "none") {
		throw docsRequired(deps);
	}
	const ports = await openPorts(deps, source);
	const { configs, configsTruncated, index } = await buildIndex(ports, args.configs ?? "auto");
	if (configsTruncated) notes.push(`Only the first ${LIMITS.configsIndexed} figma.config.json files were indexed.`);
	if (index.truncated) notes.push("The repo walk hit a size cap; some Code Connect files weren't indexed.");
	const checks = { layers: true, codeProps: true, publishStatus: true, config: true, ...(args.checks ?? {}) };
	const docs = args.label ? index.docs.filter((d) => d.label === args.label) : index.docs;
	throwIfAborted(signal);

	// Library: explicit → the file most docs point at → the active file.
	const refCounts = new Map<string, number>();
	for (const d of docs) if (d.fileKey) refCounts.set(d.fileKey, (refCounts.get(d.fileKey) ?? 0) + 1);
	const mostReferenced = [...refCounts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0]?.[0];
	const requestedKey = args.libraryFileKey ?? mostReferenced ?? args.fileKey;
	const inventory = await getInventory(deps, {
		...(requestedKey ? { fileKey: requestedKey } : {}),
		...(args.figmaSource ? { figmaSource: args.figmaSource } : {}),
		maxComponents: Math.min(args.maxComponents ?? 2000, LIMITS.auditMaxComponents),
		wantPublishStatus: checks.publishStatus,
	});
	const libKey = requestedKey ?? inventory.fileKey;
	if (!libKey) {
		throw new CcError(
			"CC_NOT_CONNECTED",
			"The library's file key isn't known (the plugin didn't report it); pass libraryFileKey.",
			"The file key is the part of the library file's URL after /design/ (figma.com/design/<fileKey>/…).",
		);
	}
	if (args.fileKey && args.fileKey !== libKey) {
		notes.push(
			`fileKey was not used: the audit read ${libKey}, the file the Code Connect files point at. To audit another file, pass it as libraryFileKey.`,
		);
	}
	throwIfAborted(signal);

	// Contexts for the nodes the docs point at, then lint.
	const ids = [
		...new Set(
			docs
				.filter((d) => d.fileKey === libKey && d.nodeId && d.format !== "swift" && d.format !== "compose")
				.map((d) => d.nodeId as string),
		),
	];
	let contexts = new Map<string, LintContext>();
	let fileName = inventory.fileName || undefined;
	if (ids.length) {
		const lc = await getLintContexts(deps, libKey, ids, {
			...(args.figmaSource ? { figmaSource: args.figmaSource } : {}),
			wantPublishStatus: checks.publishStatus,
			...(signal ? { signal } : {}),
		});
		contexts = lc.contexts;
		fileName = fileName ?? lc.fileName;
	}
	throwIfAborted(signal);
	const codeModels = checks.codeProps ? await buildCodeModels(ports, docs, notes, signal) : undefined;
	const lint = await lintDocs(docs, contexts, {
		fs: ports.fs,
		root: ports.root,
		...(codeModels ? { codeModels } : {}),
		checks: { layers: checks.layers, codeProps: checks.codeProps, publishStatus: checks.publishStatus },
		libraryFileKey: libKey,
	});
	const all: LintIssue[] = [...lint];
	// With a label, issues from configs whose Code Connect publishes under other
	// labels don't belong to this gate (each config is its own CLI project).
	const inScope = configsInScope(configs, index.docs, args.label);
	const issueConfig = (i: LintIssue) => i.config ?? (i.file ? index.files.find((f) => f.file === i.file)?.config : undefined) ?? null;
	const scoped = (i: LintIssue) => !inScope || inScope.has(issueConfig(i));
	// E_CONFIG_NOT_TEMPLATE_ONLY is about CLI 2.x; a project whose CLI is 1.x runs parser files fine.
	const cliMajors = checks.config ? await cliMajorsByConfig(ports, configs) : new Map<string | null, number | null>();
	for (const i of index.issues) {
		if (!(i.scope === "doc" || checks.config) || !scoped(i)) continue;
		if (i.code === "E_CONFIG_NOT_TEMPLATE_ONLY" && cliMajors.get(i.config ?? null) === 1) continue;
		all.push({ ...i });
	}
	if (checks.config) for (const cfg of configs) if (!inScope || inScope.has(cfg.path)) all.push(...cfg.issues.map((i) => ({ ...i })));
	const fileConfig = new Map(index.files.map((f) => [f.file, f.config]));
	for (const i of all) {
		if (i.config || !i.file) continue;
		const c = fileConfig.get(i.file);
		if (c) i.config = c;
	}
	all.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
	const issueCounts = {
		errors: all.filter((i) => i.severity === "error").length,
		warnings: all.filter((i) => i.severity === "warning").length,
		info: all.filter((i) => i.severity === "info").length,
	};

	// Coverage.
	const coverage = computeCoverage(inventory, libKey, index.byNode, configs, args.label);
	let truncated = inventory.truncated || index.truncated;
	if (inventory.truncated) notes.push(`Only the first ${inventory.components.length} components were counted (maxComponents).`);
	if (inventory.publishedOnly) notes.push("Read over REST, which lists published components only; unpublished ones aren't counted.");
	else if (checks.publishStatus && !inventory.publishStatusComplete) notes.push("Publish status wasn't read for every component in time; the rest show as unknown.");
	if (coverage.components === 0) notes.push("No components were found in the library file.");

	// Suggestions for unmapped components.
	if (args.suggest !== false && coverage.unmappedItems.length) {
		throwIfAborted(signal);
		// Only docs on live components claim their code component; a doc pointing at
		// a deleted node shouldn't hide its code from the suggestions.
		const mappedIds = new Set(coverage.mappedItems.map((m) => m.nodeId));
		const liveDocs = index.docs.filter((d) => d.fileKey === libKey && d.nodeId && mappedIds.has(d.nodeId));
		await suggest(ports, configs, coverage.unmappedItems, liveDocs, args.componentsDir);
	}

	const otherFiles = [...refCounts.entries()]
		.filter(([k]) => k !== libKey)
		.map(([fileKey, n]) => ({ fileKey, docs: n }))
		.sort((a, b) => b.docs - a.docs);
	if (otherFiles.length) notes.push("Some Code Connect files point at other Figma files (otherFiles); audit those with libraryFileKey.");
	if (index.unreadable.length) notes.push(`${index.unreadable.length} file${index.unreadable.length === 1 ? "" : "s"} couldn't be read (see configs[].unreadable).`);

	// Gate.
	const failOn = args.failOn ?? "error";
	const failedBecause: string[] = [];
	if (failOn === "error" && issueCounts.errors > 0) failedBecause.push(`${issueCounts.errors} error${issueCounts.errors === 1 ? "" : "s"}`);
	if (failOn === "warning" && issueCounts.errors + issueCounts.warnings > 0) {
		failedBecause.push(`${issueCounts.errors} error(s) and ${issueCounts.warnings} warning(s) (failOn: warning)`);
	}
	// Gate on the exact ratio: the rounded percent can equal the threshold when coverage is just below it.
	const belowMin =
		args.minCoverage !== undefined &&
		(coverage.components === 0 ? args.minCoverage > 0 : coverage.mapped * 100 < args.minCoverage * coverage.components);
	if (belowMin) {
		failedBecause.push(
			`coverage ${coverage.mapped}/${coverage.components} (${exactPercent(coverage.mapped, coverage.components)}%) is below minCoverage ${args.minCoverage}%`,
		);
	}

	if (all.length > LIMITS.auditMaxIssues) truncated = true;
	const response: AuditResponse = {
		status: failedBecause.length ? "fail" : "pass",
		...(failedBecause.length ? { failedBecause } : {}),
		library: { fileKey: libKey, ...(fileName ? { name: fileName } : {}), source: inventory.source, publishedOnly: inventory.publishedOnly },
		coverage: {
			components: coverage.components,
			mapped: coverage.mapped,
			percent: coverage.percent,
			byLabel: coverage.byLabel,
			byConfig: coverage.byConfig,
		},
		mapped: coverage.mappedItems.slice(0, LIMITS.auditListItems),
		unmapped: coverage.unmappedItems.slice(0, LIMITS.auditListItems),
		private: coverage.privateItems.slice(0, LIMITS.auditListItems),
		issues: all.slice(0, LIMITS.auditMaxIssues),
		issueCounts,
		otherFiles,
		configs: configs.map((cfg) => configReport(cfg, index, docs)),
		notes,
		next: nextText(failedBecause.length > 0, issueCounts, coverage.unmappedItems.length, deps.isRemoteMode),
	};
	for (const list of [coverage.mappedItems, coverage.unmappedItems, coverage.privateItems]) {
		if (list.length > LIMITS.auditListItems) truncated = true;
	}
	if (truncated) response.truncated = true;
	return trimAudit(response);
}

function nextText(failed: boolean, counts: { errors: number; warnings: number }, unmapped: number, remote: boolean): string {
	const parts: string[] = [];
	if (counts.errors || counts.warnings) parts.push("Fix the issues (errors first) and audit again.");
	if (unmapped) parts.push("Map unmapped components with the figma_generate_code_connect tool (suggestions name likely code counterparts).");
	parts.push(
		failed
			? "The gate fails until then."
			: remote
				? "When it passes, run `npx figma connect publish --dry-run` in the repository to see exactly what the CLI would publish."
				: "When it passes, run a figma_publish_code_connect dry run (Local Mode; call it directly) to see exactly what the CLI would publish.",
	);
	return parts.join(" ");
}

/** Coverage percent shown in a failed gate: one decimal, never rounded up to the threshold. */
function exactPercent(mapped: number, total: number): number {
	return total ? Math.floor((mapped * 1000) / total) / 10 : 0;
}

/**
 * With a label: the configs (by path; null = defaults) whose Code Connect
 * publishes under it, plus configs whose label isn't known (kept, to be safe).
 * Without a label: null (everything is in scope).
 */
function configsInScope(configs: readonly LoadedConfig[], docs: readonly CodeConnectDoc[], label: string | undefined): Set<string | null> | null {
	if (!label) return null;
	const out = new Set<string | null>();
	for (const cfg of configs) {
		if (cfg.effective.label !== null && cfg.effective.label !== undefined) {
			if (cfg.effective.label === label) out.add(cfg.path);
			continue;
		}
		const own = docs.filter((d) => d.config === cfg.path);
		if (own.length === 0 || own.some((d) => d.label === label)) out.add(cfg.path);
	}
	return out;
}

/**
 * The @figma/code-connect major version per config: the installed package
 * (located read-only, never run), else a version range the project's
 * package.json declares, else null (unknown).
 */
async function cliMajorsByConfig(ports: Ports, configs: readonly LoadedConfig[]): Promise<Map<string | null, number | null>> {
	const p = pathFor(ports.fs);
	const out = new Map<string | null, number | null>();
	for (const cfg of configs) {
		if (out.has(cfg.path)) continue;
		let major: number | null = null;
		try {
			major = (await locateCli(ports.fs, fromRepoRelative(ports.root, cfg.projectDir, p), ports.root)).major;
		} catch {
			// Not installed (or outside root): fall back to the declared range.
		}
		if (major === null) {
			for (let rel = cfg.projectDir; ; rel = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : ".") {
				const text = await readInsideRoot(ports, rel === "." ? "package.json" : `${rel}/package.json`, LIMITS.packageJsonBytes);
				major = text === null ? null : declaredCliMajor(text);
				if (major !== null || rel === ".") break;
			}
		}
		out.set(cfg.path, major);
	}
	return out;
}

/** "^1.5.0", "~1.2", "1.x", "1.4.4" → 1; ranges that span majors (">=1") → null. */
function declaredCliMajor(packageJson: string): number | null {
	let o: unknown;
	try {
		o = JSON.parse(packageJson);
	} catch {
		return null;
	}
	if (!o || typeof o !== "object") return null;
	for (const k of ["devDependencies", "dependencies", "peerDependencies"]) {
		const deps = (o as Record<string, unknown>)[k];
		const range = deps && typeof deps === "object" ? (deps as Record<string, unknown>)["@figma/code-connect"] : undefined;
		if (typeof range !== "string") continue;
		const m = range.trim().match(/^(?:[\^~]|=)?v?(\d+)(?:\.(?:\d+|x|\*)){0,2}(?:[-+][\w.-]*)?$/);
		return m ? Number(m[1]) : null;
	}
	return null;
}

// ---------------------------------------------------------------------------
// Coverage
// ---------------------------------------------------------------------------

interface Coverage {
	components: number;
	mapped: number;
	percent: number;
	byLabel: AuditResponse["coverage"]["byLabel"];
	byConfig: AuditResponse["coverage"]["byConfig"];
	mappedItems: AuditResponse["mapped"];
	unmappedItems: AuditResponse["unmapped"];
	privateItems: AuditResponse["private"];
}

function computeCoverage(
	inventory: Inventory,
	libKey: string,
	byNode: Map<string, CodeConnectDoc[]>,
	configs: LoadedConfig[],
	label: string | undefined,
): Coverage {
	const pub = inventory.components.filter((c) => !c.private);
	const docsOf = (id: string) => (byNode.get(`${libKey}:${id}`) ?? []).filter((d) => !label || d.label === label);
	const mappedItems: Coverage["mappedItems"] = [];
	const unmappedItems: Coverage["unmappedItems"] = [];
	const labelCounts = new Map<string, number>();
	const configCounts = new Map<string | null, number>();
	for (const c of pub) {
		const docs = docsOf(c.id);
		if (!docs.length) {
			unmappedItems.push({ name: c.name, nodeId: c.id, publishStatus: c.publishStatus });
			continue;
		}
		const labels = [...new Set(docs.map((d) => d.label))].sort();
		mappedItems.push({ name: c.name, nodeId: c.id, labels, files: [...new Set(docs.map((d) => d.file))].sort() });
		for (const l of labels) labelCounts.set(l, (labelCounts.get(l) ?? 0) + 1);
		for (const cfgPath of new Set(docs.map((d) => d.config))) configCounts.set(cfgPath, (configCounts.get(cfgPath) ?? 0) + 1);
	}
	const total = pub.length;
	const byLabel: Coverage["byLabel"] = {};
	const labels = new Set<string>(label ? [label] : []);
	for (const docs of byNode.values()) for (const d of docs) if (d.fileKey === libKey && (!label || d.label === label)) labels.add(d.label);
	for (const l of [...labels].sort()) {
		const m = labelCounts.get(l) ?? 0;
		byLabel[l] = { mapped: m, percent: percent(m, total) };
	}
	const byConfig: Coverage["byConfig"] = {};
	for (const cfg of configs) {
		const m = configCounts.get(cfg.path) ?? 0;
		byConfig[configLabel(cfg)] = { label: configDocLabel(cfg, byNode), mapped: m, percent: percent(m, total) };
	}
	return {
		components: total,
		mapped: mappedItems.length,
		percent: percent(mappedItems.length, total),
		byLabel,
		byConfig,
		mappedItems,
		unmappedItems,
		privateItems: inventory.components.filter((c) => c.private).map((c) => ({ name: c.name, nodeId: c.id })),
	};
}

/** The label a config's docs publish under (the most common one), else its effective label. */
function configDocLabel(cfg: LoadedConfig, byNode: Map<string, CodeConnectDoc[]>): string {
	const counts = new Map<string, number>();
	for (const docs of byNode.values()) for (const d of docs) if (d.config === cfg.path) counts.set(d.label, (counts.get(d.label) ?? 0) + 1);
	const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
	return top ?? cfg.effective.label ?? "Code";
}

function configReport(cfg: LoadedConfig, index: { files: Array<{ config: string | null }>; docs: CodeConnectDoc[]; unreadable: Array<{ file: string; message: string }> }, docs: CodeConnectDoc[]): AuditResponse["configs"][number] {
	const inProject = (file: string) => cfg.projectDir === "." || file.startsWith(`${cfg.projectDir}/`);
	return {
		path: cfg.path,
		project: cfg.projectDir,
		label: cfg.effective.label ?? "(per format: Code for templates)",
		parser: cfg.effective.parser,
		parserSource: cfg.effective.parserSource,
		include: cfg.effective.include,
		includeSource: cfg.effective.includeSource,
		filesMatched: index.files.filter((f) => f.config === cfg.path).length,
		docs: docs.filter((d) => d.config === cfg.path).length,
		unreadable: index.unreadable.filter((u) => inProject(u.file)).slice(0, 100),
		...(cfg.urlSubstitutions ? { urlSubstitutions: cfg.urlSubstitutions } : {}),
	};
}

// ---------------------------------------------------------------------------
// Code models for code-prop lint, and suggestions
// ---------------------------------------------------------------------------

async function buildCodeModels(ports: Ports, docs: CodeConnectDoc[], notes: string[], signal?: AbortSignal): Promise<Map<string, LintCodeInfo>> {
	const out = new Map<string, LintCodeInfo>();
	const sources = new Map<string, string | null>();
	let capped = false;
	for (const doc of docs) {
		if (!doc.source || doc.format === "swift" || doc.format === "compose") continue;
		for (const rel of sourceToRepoPath(doc.source, doc.file)) {
			if (!/\.(tsx|jsx|ts|js)$/.test(rel)) continue;
			let src = sources.get(rel);
			if (src === undefined) {
				if (sources.size >= MAX_SOURCE_READS) {
					capped = true;
					break;
				}
				throwIfAborted(signal);
				src = await readInsideRoot(ports, rel, LIMITS.codeComponentSourceBytes);
				sources.set(rel, src);
			}
			if (src === null) continue;
			try {
				const exportName = doc.component && /^[A-Za-z_$][\w$]*$/.test(doc.component) ? doc.component : undefined;
				const model = reactCodeModel(src, { ...(exportName ? { exportName } : {}), figmaName: doc.component ?? "", path: rel });
				out.set(doc.file, { model, exports: reactExports(src).map((e) => e.name) });
			} catch {
				// A source the model builder can't read just isn't code-checked.
			}
			break;
		}
	}
	if (capped) notes.push(`Code props were checked for the first ${MAX_SOURCE_READS} source files only.`);
	return out;
}

async function suggest(
	ports: Ports,
	configs: LoadedConfig[],
	unmapped: AuditResponse["unmapped"],
	docs: CodeConnectDoc[],
	componentsDir: string | undefined,
): Promise<void> {
	// A code component that already has working Code Connect belongs to another
	// Figma component; suggesting it again would only invite a duplicate mapping.
	const connectedPaths = new Set(docs.flatMap((d) => (d.source ? sourceToRepoPath(d.source, d.file) : [])));
	const connectedNames = new Set(docs.map((d) => d.component).filter((c): c is string => !!c));
	const byName = new Map<string, string[]>();
	const scopes: Array<Pick<LoadedConfig, "projectDir" | "cc">> = componentsDir
		? [{ projectDir: ".", cc: {} }]
		: configs.filter((c, i) => configs.findIndex((x) => x.projectDir === c.projectDir) === i);
	for (const scope of scopes) {
		for (const f of await listComponentFiles(ports.fs, ports.root, scope, componentsDir)) {
			if (connectedPaths.has(f.path) || connectedNames.has(f.name)) continue;
			byName.set(f.name, [...(byName.get(f.name) ?? []), f.path]);
		}
	}
	if (!byName.size) return;
	const entries: CatalogEntry[] = unmapped.map((u) => ({ name: u.name, key: u.nodeId, nodeId: u.nodeId, type: "COMPONENT_SET", source: "library" }));
	const { pairs } = pairLibraries(entries, [...byName.keys()]);
	const byNodeId = new Map(pairs.map((pr) => [pr.figma.nodeId, pr]));
	for (const u of unmapped) {
		const pr = byNodeId.get(u.nodeId);
		const path = pr ? byName.get(pr.code)?.[0] : undefined;
		if (pr && path) u.suggestion = { codeComponent: pr.code, path, matchedBy: pr.matchedBy };
	}
}

/** Past the 100 KB target: drop per-component file lists, then info issues, then shorten lists. */
function trimAudit(r: AuditResponse): AuditResponse {
	const over = () => jsonBytes(r) > LIMITS.responseIdealBytes;
	if (!over()) return r;
	r.truncated = true;
	for (const m of r.mapped) delete m.files;
	if (!over()) return r;
	r.issues = r.issues.filter((i) => i.severity !== "info");
	if (!over()) return r;
	r.issues = r.issues.slice(0, 300);
	r.mapped = r.mapped.slice(0, 100);
	r.unmapped = r.unmapped.slice(0, 100);
	r.private = r.private.slice(0, 100);
	if (!over()) return r;
	r.issues = r.issues.slice(0, 100);
	for (const c of r.configs) c.unreadable = c.unreadable.slice(0, 10);
	return r;
}
