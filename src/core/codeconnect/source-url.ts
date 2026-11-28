/**
 * `// source=` as a repo link (spec §4.15).
 *
 * The CLI publishes a template's `// source=` verbatim, so a relative path
 * shows in Dev Mode as plain text. Generate writes a repo URL instead when it
 * can, built the way the CLI's `getRemoteFileUrl` builds them for parser docs,
 * plus credential stripping the CLI doesn't do (a remote like
 * `https://user:token@github.com/…` must never land in a published file).
 *
 * The git commands only read config and refs: hooks and fsmonitor are
 * disabled, the cwd is an empty temp folder, and the env is a small allowlist.
 */

import * as nodePath from "node:path";
import type { ExecPort } from "./exec-port.js";
import type { FsPort } from "./fs-port.js";
import { pathFor, toRepoRelative } from "./paths.js";
import { directiveValue } from "./text-safety.js";

const posix = nodePath.posix;

export interface SourceUrlOptions {
	mode: "auto" | "repo" | "relative";
	repoUrl?: string;
	defaultBranch?: string;
	cfgDefaultBranch?: string;
	/** Absolute project folder (git -C target); defaults to root. */
	projectDirAbs?: string;
}

export interface SourceUrlResult {
	source: string;
	form: "repo" | "relative";
	note?: string;
}

const BRANCH = /^[\w./-]{1,128}$/;
const GIT_TIMEOUT_MS = 5_000;

/**
 * Normalize a git remote to an https base URL, or null when it isn't an
 * https/ssh remote (local paths, file://, http:// and other forms are refused).
 */
export function normalizeRemoteUrl(remote: string): { base: string; azure?: { org: string; project: string; repo: string } } | null {
	let url = remote.trim();
	if (!url || url.length > 1024 || /[\s"'<>\\]/.test(url)) return null;
	// Azure ssh: git@ssh.dev.azure.com:v3/org/project/repo
	const azSsh = url.match(/^[\w.-]+@ssh\.dev\.azure\.com:v3\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?$/);
	if (azSsh) return { base: `https://dev.azure.com/${azSsh[1]}/${azSsh[2]}/_git/${azSsh[3]}`, azure: { org: azSsh[1], project: azSsh[2], repo: azSsh[3] } };
	// scp-like: git@host:org/repo(.git)
	const scp = url.match(/^[\w.-]+@([\w.-]+):(?!\/)(.+)$/);
	if (scp) url = `https://${scp[1]}/${scp[2]}`;
	else if (/^ssh:\/\//i.test(url)) url = url.replace(/^ssh:\/\//i, "https://");
	else if (/^git\+https:\/\//i.test(url)) url = url.slice(4);
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return null;
	}
	if (parsed.protocol !== "https:") return null;
	// Strip credentials and any explicit ssh port.
	parsed.username = "";
	parsed.password = "";
	if (scp || /^ssh:/i.test(remote.trim())) parsed.port = "";
	parsed.hash = "";
	parsed.search = "";
	let base = parsed.toString().replace(/\/+$/, "").replace(/\.git$/, "");
	const host = parsed.hostname.toLowerCase();
	if (host === "dev.azure.com" || host.endsWith(".visualstudio.com")) {
		const m = parsed.pathname.match(/^\/([^/]+)\/([^/]+)\/_git\/([^/]+?)(?:\.git)?\/?$/);
		if (m) return { base: `https://dev.azure.com/${m[1]}/${m[2]}/_git/${m[3]}`, azure: { org: m[1], project: m[2], repo: m[3] } };
	}
	base = base.replace(/\.git$/, "");
	return { base };
}

/** Repo file URL in the CLI's per-host forms. `path` is relative to the git toplevel. */
export function buildRepoFileUrl(base: string, branch: string, path: string, azure?: { org: string; project: string; repo: string }): string {
	const p = path.replace(/^\/+/, "");
	const host = (() => {
		try {
			return new URL(base).hostname.toLowerCase();
		} catch {
			return "";
		}
	})();
	if (azure) return `https://dev.azure.com/${azure.org}/${azure.project}/_git/${azure.repo}?path=/${p}&branch=${branch}`;
	if (host === "gitlab.com" || host.endsWith(".gitlab.com")) return `${base}/-/blob/${branch}/${p}`;
	if (host === "bitbucket.org") return `${base}/src/${branch}/${p}`;
	// github.com and anything else (GitHub Enterprise form, like the CLI).
	return `${base}/blob/${branch}/${p}`;
}

function gitEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const k of ["PATH", "HOME", "USERPROFILE", "SystemRoot", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL"]) {
		const v = process.env[k];
		if (typeof v === "string") env[k] = v;
	}
	// No prompts, no system/global config side effects beyond reading.
	env.GIT_TERMINAL_PROMPT = "0";
	env.GIT_OPTIONAL_LOCKS = "0";
	return env;
}

/** Run one read-only git command with hooks and fsmonitor disabled. */
async function git(exec: ExecPort, cwd: string, hooksDir: string, dir: string, args: string[], env: Record<string, string>): Promise<string | null> {
	const r = await exec.spawn("git", ["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${hooksDir}`, "-C", dir, ...args], {
		cwd,
		env,
		timeoutMs: GIT_TIMEOUT_MS,
		maxOutputBytes: 64 * 1024,
	});
	if (r.spawnError || r.timedOut || r.exitCode !== 0) return null;
	return r.stdout.trim();
}

async function branchFrom(exec: ExecPort, cwd: string, hooks: string, dir: string, env: Record<string, string>): Promise<string> {
	const sym = await git(exec, cwd, hooks, dir, ["symbolic-ref", "refs/remotes/origin/HEAD"], env);
	const last = sym?.split("/").pop();
	if (last && BRANCH.test(last)) return last;
	const branches = (await git(exec, cwd, hooks, dir, ["branch", "-r"], env))?.split("\n").map((s) => s.trim()) ?? [];
	if (branches.includes("origin/main")) return "main";
	return "master";
}

/**
 * The `// source=` value for a source file: a repo URL (mode repo/auto) or a
 * repo-relative path. The result always passes directiveValue.
 */
export async function resolveSourceUrl(
	exec: ExecPort | null,
	fs: FsPort,
	root: string,
	sourceAbs: string,
	opts: SourceUrlOptions,
): Promise<SourceUrlResult> {
	const p = pathFor(fs);
	const relative = (note?: string): SourceUrlResult => ({ source: directiveValue(toRepoRelative(root, sourceAbs, p)), form: "relative", ...(note ? { note } : {}) });
	if (opts.mode === "relative") return relative();

	const explicitBranch = [opts.defaultBranch, opts.cfgDefaultBranch].find((b): b is string => !!b && BRANCH.test(b));
	if (opts.repoUrl) {
		const norm = normalizeRemoteUrl(opts.repoUrl);
		if (!norm) return relative("repoUrl must be an https URL; using a relative path.");
		let toplevel = root;
		let branch = explicitBranch;
		if (exec && fs.kind === "node" && !branch) {
			const r = await withGit(exec, fs, async (cwd, hooks, env) => {
				const dir = opts.projectDirAbs ?? root;
				const top = await git(exec, cwd, hooks, dir, ["rev-parse", "--show-toplevel"], env);
				return { top, branch: await branchFrom(exec, cwd, hooks, dir, env) };
			});
			if (r?.top) toplevel = r.top;
			branch = r?.branch;
		}
		const rel = posix.normalize(p.relative(toplevel, sourceAbs).split(p.sep).join("/"));
		if (rel.startsWith("..")) return relative("The source file isn't inside the git checkout; using a relative path.");
		return { source: directiveValue(buildRepoFileUrl(norm.base, branch ?? "master", rel, norm.azure)), form: "repo" };
	}

	if (!exec || fs.kind !== "node") {
		return relative("No git remote found; Dev Mode will show this path as text, not a link.");
	}
	const result = await withGit(exec, fs, async (cwd, hooks, env) => {
		const dir = opts.projectDirAbs ?? root;
		const remote = await git(exec, cwd, hooks, dir, ["config", "--get", "remote.origin.url"], env);
		if (!remote) return null;
		const norm = normalizeRemoteUrl(remote);
		if (!norm) return { refused: true as const };
		const top = await git(exec, cwd, hooks, dir, ["rev-parse", "--show-toplevel"], env);
		if (!top) return null;
		const branch = explicitBranch ?? (await branchFrom(exec, cwd, hooks, dir, env));
		return { norm, top, branch };
	});
	if (!result) return relative("No git remote found; Dev Mode will show this path as text, not a link.");
	if ("refused" in result) return relative("The git remote isn't an https or ssh URL; using a relative path. Pass repoUrl to link it.");
	let topReal = result.top;
	try {
		topReal = await fs.realpath(result.top);
	} catch {
		/* keep git's path */
	}
	const rel = p.relative(topReal, sourceAbs).split(p.sep).join("/");
	if (rel.startsWith("..") || p.isAbsolute(rel)) return relative("The source file isn't inside the git checkout; using a relative path.");
	return { source: directiveValue(buildRepoFileUrl(result.norm.base, result.branch, rel, result.norm.azure)), form: "repo" };
}

/** Run git with an empty temp folder as cwd and hooks path, removed afterwards. */
async function withGit<T>(exec: ExecPort, fs: FsPort, fn: (cwd: string, hooks: string, env: Record<string, string>) => Promise<T>): Promise<T | null> {
	let tmp: string | null = null;
	try {
		tmp = await fs.mkdtemp(nodePath.join(exec.host.tmpdir, "figma-cc-git-"));
		return await fn(tmp, tmp, gitEnv());
	} catch {
		return null;
	} finally {
		if (tmp) await fs.rmTree(tmp).catch(() => undefined);
	}
}
