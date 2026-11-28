/**
 * Shared setup for the Local-only CLI tools (preview, publish, unpublish):
 * the repository, the project and its config, the static index, the repo's
 * CLI, the token, and lint of what a run would publish.
 *
 * These tools always work on a repository (never on files passed inline): the
 * CLI reads the files from disk, and repoRoot bounds where it may be found.
 */

import { createChildLogger } from "../logger.js";
import type { CliRunPlan } from "./cli-config.js";
import { repoDisplayPath } from "./cli-trust.js";
import { type CliPorts, locateCli } from "./cli.js";
import { type LoadedConfig, loadConfig } from "./config.js";
import { CcError, toToolError } from "./errors.js";
import { createNodeExecPort, type ExecPort } from "./exec-port.js";
import { getLintContexts, type LintContext } from "./figma-context.js";
import { createNodeFsPort, type FsPort } from "./fs-port.js";
import { lintDocs } from "./lint.js";
import { fromRepoRelative, resolveProject, resolveRepoRoot, toRepoRelative } from "./paths.js";
import { type CodeConnectIndex, scanRepo } from "./scan.js";
import { type CodeConnectToolDeps, okResult, readEnvRoot, type TextResult } from "./tool-env.js";
import type { CliInfo, CodeConnectDoc, LintIssue } from "./types.js";

const logger = createChildLogger({ component: "codeconnect" });

export interface CodeConnectCliToolDeps extends CodeConnectToolDeps {
	/** FIGMA_ACCESS_TOKEN; defaults to the server environment. Never a tool argument (D5). */
	getToken?: () => string | undefined;
	/** The environment the CLI's allowlisted env is built from; defaults to process.env. */
	serverEnv?: () => Readonly<Record<string, string | undefined>>;
}

export interface CliWorkspace {
	fs: FsPort;
	exec: ExecPort;
	cliPorts: CliPorts;
	/** realpath of repoRoot. */
	root: string;
	projectAbs: string;
	projectRel: string;
	cfg: LoadedConfig;
	index: CodeConnectIndex;
	cli: CliInfo;
	/** The repository as confirm dialogs name it (home shown as ~). */
	repoLabel: string;
}

export interface WorkspaceArgs {
	repoRoot?: string;
	project?: string;
	configPath?: string;
}

export async function openCliWorkspace(deps: CodeConnectCliToolDeps, args: WorkspaceArgs): Promise<CliWorkspace> {
	if (deps.isRemoteMode) {
		throw new CcError("CC_LOCAL_ONLY", "This tool runs your repo's Code Connect CLI, which only works in Local Mode.");
	}
	const repoRoot = args.repoRoot ?? readEnvRoot(deps);
	if (!repoRoot) {
		throw new CcError("CC_ROOT_REQUIRED", "repoRoot is required: the absolute path of the repository whose Code Connect CLI should run.");
	}
	const fs = await (deps.ports?.fs ?? createNodeFsPort)();
	const exec = await (deps.ports?.exec ?? createNodeExecPort)();
	const root = await resolveRepoRoot(fs, { homedir: exec.host.homedir, platform: exec.host.platform }, repoRoot);
	const projectAbs = await resolveProject(fs, root, args.project);
	const projectRel = toRepoRelative(root, projectAbs);
	const cfg = await loadConfig(fs, root, projectRel, args.configPath);
	// Only this project's config: the CLI run for this folder sees exactly the
	// files its own config matches, like `npx figma connect` run there would.
	const index = await scanRepo({ fs, root, configs: [cfg] });
	const cli = await locateCli(fs, projectAbs, root);
	const serverEnv = deps.serverEnv?.();
	return {
		fs,
		exec,
		cliPorts: { fs, exec, ...(serverEnv ? { env: serverEnv } : {}) },
		root,
		projectAbs,
		projectRel,
		cfg,
		index,
		cli,
		repoLabel: repoDisplayPath(root, exec.host.homedir),
	};
}

// ---------------------------------------------------------------------------
// Token (spec §6.5 step 6)
// ---------------------------------------------------------------------------

export type TokenCheck = { ok: true; token: string } | { ok: false; error: CcError };

export function checkToken(deps: CodeConnectCliToolDeps): TokenCheck {
	const env = typeof process !== "undefined" ? process.env : undefined;
	const raw = deps.getToken ? deps.getToken() : env?.FIGMA_ACCESS_TOKEN;
	if (!raw) {
		return {
			ok: false,
			error: new CcError("CC_TOKEN_MISSING", "FIGMA_ACCESS_TOKEN isn't set in the MCP server's environment, so the CLI can't reach Figma."),
		};
	}
	if (raw.startsWith("figu_")) {
		return {
			ok: false,
			error: new CcError(
				"CC_TOKEN_OAUTH",
				"The Code Connect CLI needs a personal access token (figd_…) with Code Connect: Write and File content: Read; FIGMA_ACCESS_TOKEN holds an OAuth token.",
			),
		};
	}
	// Whitespace or control characters mean a pasting mistake; a token this
	// short couldn't be reliably scrubbed from the CLI's output.
	// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point
	if (/[\s\u0000-\u001f\u007f]/.test(raw) || raw.length < 8 || raw.length > 512) {
		return {
			ok: false,
			error: new CcError(
				"CC_TOKEN_INVALID",
				"FIGMA_ACCESS_TOKEN doesn't look like a Figma personal access token (it has whitespace or is the wrong length).",
				"Set it to the token exactly as Figma shows it, then restart the client.",
			),
		};
	}
	return { ok: true, token: raw };
}

// ---------------------------------------------------------------------------
// Files a plan covers, and whether they changed
// ---------------------------------------------------------------------------

export interface FileStat {
	file: string;
	size: number;
	mtimeMs: number;
}

export function planFileStats(index: CodeConnectIndex, plan: Pick<CliRunPlan, "files">): FileStat[] {
	const byFile = new Map(index.files.map((f) => [f.file, f]));
	return plan.files.map((file) => {
		const f = byFile.get(file);
		return { file, size: f?.size ?? -1, mtimeMs: f?.mtimeMs ?? -1 };
	});
}

/** True when every file still has the size and mtime the plan was made from. */
export async function filesUnchanged(fs: FsPort, root: string, stats: readonly FileStat[]): Promise<boolean> {
	for (const s of stats) {
		const st = await fs.lstat(fromRepoRelative(root, s.file));
		if (!st?.isFile || st.size !== s.size || st.mtimeMs !== s.mtimeMs) return false;
	}
	return true;
}

// ---------------------------------------------------------------------------
// Lint of what a run would publish (spec §6.5 step 4)
// ---------------------------------------------------------------------------

export type LintReport = { errors: number; warnings: number; issues: LintIssue[] } | { skipped: string };

export interface LintOutcome {
	report: LintReport;
	/** Doc-scope errors on files that would be published: these block a real publish. */
	blocking: LintIssue[];
	/** Library file names by file key, for confirm messages. */
	fileNames: Map<string, string>;
	notes: string[];
	/**
	 * Planned docs with a Figma URL that weren't linted against the live
	 * component (Figma unreadable, past the file cap, or another file than
	 * fileKey). A real publish refuses while this isn't 0 (it would fail open).
	 */
	unlinted: number;
}

const LINT_FILE_KEYS = 10;

export async function lintPlanned(
	deps: CodeConnectCliToolDeps,
	ws: CliWorkspace,
	plan: Pick<CliRunPlan, "files" | "issues">,
	opts: { enabled: boolean; fileKey?: string; signal?: AbortSignal },
): Promise<LintOutcome> {
	const notes: string[] = [];
	const fileNames = new Map<string, string>();
	const planned = new Set(plan.files);
	const docs = ws.index.docs.filter((d) => planned.has(d.file));
	const blockingOf = (issues: LintIssue[]) =>
		issues.filter((i) => i.scope === "doc" && i.severity === "error" && (!i.file || planned.has(i.file)));
	const withUrl = docs.filter((d) => d.fileKey && d.nodeId);
	if (!opts.enabled) return { report: { skipped: "lint: false" }, blocking: [], fileNames, notes, unlinted: withUrl.length };

	const byKey = new Map<string, CodeConnectDoc[]>();
	let excluded = 0;
	for (const d of docs) {
		if (!d.fileKey || !d.nodeId) continue;
		if (opts.fileKey && d.fileKey !== opts.fileKey) {
			excluded++;
			continue;
		}
		const list = byKey.get(d.fileKey) ?? [];
		list.push(d);
		byKey.set(d.fileKey, list);
	}
	const keys = [...byKey.keys()].sort((a, b) => (byKey.get(b)?.length ?? 0) - (byKey.get(a)?.length ?? 0));
	if (keys.length > LINT_FILE_KEYS) notes.push(`Docs point at ${keys.length} Figma files; lint read the first ${LINT_FILE_KEYS}.`);

	const issues: LintIssue[] = [];
	let reached = 0;
	let lastError: string | undefined;
	const linted = new Set<CodeConnectDoc>();
	for (const key of keys.slice(0, LINT_FILE_KEYS)) {
		const group = byKey.get(key) as CodeConnectDoc[];
		let contexts: Map<string, LintContext>;
		try {
			const lc = await getLintContexts(deps, key, group.map((d) => d.nodeId as string), {
				wantPublishStatus: true,
				...(opts.signal ? { signal: opts.signal } : {}),
			});
			contexts = lc.contexts;
			if (lc.fileName) fileNames.set(key, lc.fileName);
			reached++;
		} catch (e) {
			if (e instanceof CcError && e.code === "CC_CLI_CANCELLED") throw e;
			lastError = e instanceof CcError ? e.message : "Figma couldn't be read.";
			notes.push(`Lint couldn't read Figma file ${key}: ${lastError}`);
			continue;
		}
		issues.push(
			...(await lintDocs(group, contexts, {
				fs: ws.fs,
				root: ws.root,
				checks: { layers: true, codeProps: false, publishStatus: true },
				libraryFileKey: key,
			})),
		);
		for (const d of group) linted.add(d);
	}
	if (excluded) {
		notes.push(
			`${excluded} doc${excluded === 1 ? " points" : "s point"} at another Figma file than fileKey and ${excluded === 1 ? "wasn't" : "weren't"} linted against the live component${excluded === 1 ? "" : "s"}.`,
		);
	}
	const unlinted = withUrl.filter((d) => !linted.has(d)).length;
	if (keys.length > 0 && reached === 0) {
		return {
			report: {
				skipped: `Figma couldn't be read (${lastError ?? "no Desktop Bridge on the library file and no FIGMA_ACCESS_TOKEN"}), so the docs weren't linted against the live components.`,
			},
			blocking: [],
			fileNames,
			notes,
			unlinted,
		};
	}
	// Docs not linted against Figma (no url, another file) still carry their static issues.
	for (const d of docs) if (!linted.has(d)) issues.push(...d.issues);
	for (const i of ws.index.issues) if (i.file && planned.has(i.file) && i.scope === "doc") issues.push(i);
	// Config-scope issues are reported under config.issues; they never block.
	issues.push(...plan.issues.filter((i) => i.scope === "doc"));
	const unique = dedupeIssues(issues);
	return {
		report: {
			errors: unique.filter((i) => i.severity === "error").length,
			warnings: unique.filter((i) => i.severity === "warning").length,
			issues: unique,
		},
		blocking: blockingOf(unique),
		fileNames,
		notes,
		unlinted,
	};
}

function dedupeIssues(issues: LintIssue[]): LintIssue[] {
	const seen = new Set<string>();
	const out: LintIssue[] = [];
	const order = { error: 0, warning: 1, info: 2 } as const;
	for (const i of issues) {
		const k = `${i.code}\0${i.file ?? ""}\0${i.line ?? ""}\0${i.message}`;
		if (seen.has(k)) continue;
		seen.add(k);
		out.push(i);
	}
	return out.sort((a, b) => order[a.severity] - order[b.severity]);
}

/** The `config` block of CLI tool results. */
export function configReport(ws: CliWorkspace, plan: Pick<CliRunPlan, "sanitized" | "droppedKeys" | "issues">): {
	path: string | null;
	project: string;
	label?: string;
	parser: string | null;
	droppedKeys: string[];
	urlSubstitutions?: Record<string, string>;
	issues: LintIssue[];
} {
	const label = plan.sanitized.codeConnect.label;
	return {
		path: ws.cfg.path,
		project: ws.projectRel,
		...(typeof label === "string" ? { label } : {}),
		parser: ws.cfg.effective.parser,
		droppedKeys: plan.droppedKeys,
		...(ws.cfg.urlSubstitutions ? { urlSubstitutions: ws.cfg.urlSubstitutions } : {}),
		issues: [...ws.cfg.issues, ...plan.issues.filter((i) => i.scope === "config")],
	};
}

/** Failure log line: tool and error code only (messages can carry repo paths and Figma names). */
export function logToolFailure(tool: string, err: unknown): void {
	logger.warn({ tool, code: err instanceof CcError ? err.code : "CC_INTERNAL" }, "Code Connect CLI tool failed");
}

/**
 * Work that runs inside a task returns a tool result rather than throwing: a
 * thrown error would surface as bare text without the { error, code, hint }
 * structure.
 */
export async function guardedResult(tool: string, work: () => Promise<unknown>): Promise<TextResult> {
	try {
		return okResult(await work());
	} catch (err) {
		logToolFailure(tool, err);
		return toToolError(err);
	}
}
