/**
 * Shared setup for the Code Connect tools (generate, map, audit): which
 * filesystem a call works on, the configs and the static index.
 *
 * A call works either on a repository (Local Mode: one repoRoot bounds every
 * read and write) or on files passed by value (Cloud Mode, or Local without a
 * repo), through the same FsPort, so the scanner and the analysis code can't
 * tell the two apart. The process port is only built for repositories, and
 * only its host facts and read-only git commands are ever used from here.
 */

import { type LoadedConfig, loadConfigs } from "./config.js";
import { CcError } from "./errors.js";
// Type-only: this module is part of the Cloud build, which must never reach
// exec-port.ts (integration §2.2). Local Mode injects the process port.
import type { ExecPort } from "./exec-port.js";
import type { FigmaDeps } from "./figma-context.js";
import { createInlineFsPort, createNodeFsPort, type FsPort, INLINE_ROOT, utf8ByteLength } from "./fs-port.js";
import { resolveInsideRoot, resolveRepoRoot } from "./paths.js";
import { type CodeConnectIndex, scanRepo } from "./scan.js";
import type { InlineFile } from "./types.js";

export interface CodeConnectToolDeps extends FigmaDeps {
	isRemoteMode: boolean;
	/** URL of the file the bridge is on (Local Mode); informational. */
	getCurrentUrl?: () => string | null | undefined;
	/**
	 * Port factories. Local Mode injects the process port
	 * (`exec: createNodeExecPort` from ./codeconnect/exec-port.js); the file
	 * port defaults to the node one. Tests inject fakes.
	 */
	ports?: { fs?: () => Promise<FsPort>; exec?: () => Promise<ExecPort> };
	/** FIGMA_CODE_CONNECT_ROOT; defaults to the server environment in Local Mode. */
	envRoot?: () => string | undefined;
}

export type WorkspaceSource =
	| { kind: "repo"; repoRoot: string }
	| { kind: "inline"; files: InlineFile[] }
	| { kind: "none" };

export interface Ports {
	fs: FsPort;
	exec: ExecPort | null;
	/** realpath of repoRoot, or INLINE_ROOT. */
	root: string;
	mode: "repo" | "inline";
}

export interface IndexedWorkspace {
	configs: LoadedConfig[];
	configsTruncated: boolean;
	index: CodeConnectIndex;
}

export function readEnvRoot(deps: CodeConnectToolDeps): string | undefined {
	if (deps.isRemoteMode) return undefined;
	if (deps.envRoot) return deps.envRoot() || undefined;
	// `process` may be absent in a Worker; Local Mode always has it.
	const env = typeof process !== "undefined" ? process.env : undefined;
	return env?.FIGMA_CODE_CONNECT_ROOT || undefined;
}

/**
 * Where a call reads from. An explicit repoRoot wins, then explicit files, then
 * FIGMA_CODE_CONNECT_ROOT: a caller that passes files means those files even
 * when the server has a default repo configured.
 */
export function pickSource(
	deps: CodeConnectToolDeps,
	args: { repoRoot?: string; files?: InlineFile[] },
	notes: string[],
): WorkspaceSource {
	if (deps.isRemoteMode) {
		if (args.repoRoot !== undefined) {
			throw new CcError(
				"CC_LOCAL_ONLY",
				"repoRoot works in Local Mode only. In Cloud Mode pass files (the Code Connect file contents).",
			);
		}
		return args.files ? { kind: "inline", files: args.files } : { kind: "none" };
	}
	if (args.repoRoot !== undefined) {
		if (args.files?.length) notes.push("files was ignored because repoRoot was given.");
		return { kind: "repo", repoRoot: args.repoRoot };
	}
	if (args.files) return { kind: "inline", files: args.files };
	const env = readEnvRoot(deps);
	if (env) return { kind: "repo", repoRoot: env };
	return { kind: "none" };
}

/** Cloud hint for CC_DOCS_REQUIRED from map and audit: Cloud has no repoRoot field. */
export const CLOUD_FILES_HINT =
	"Cloud Mode can't read your repository: send each Code Connect file and figma.config.json as { path, content }, with repo-relative paths.";

/** Cloud hint for CC_DOCS_REQUIRED from generate. */
export const CLOUD_GENERATE_HINT =
	"Cloud Mode can't read your repository: send the component's source text as codeSource (codeSourcePath names its repo-relative path), and your existing Code Connect files and figma.config.json as files ({ path, content }).";

/** Neither a repository nor files to read Code Connect from (map, audit). */
export function docsRequired(deps: CodeConnectToolDeps): CcError {
	return deps.isRemoteMode
		? new CcError("CC_DOCS_REQUIRED", "Pass files: your Code Connect file contents (and figma.config.json).", CLOUD_FILES_HINT)
		: new CcError(
				"CC_DOCS_REQUIRED",
				"Pass repoRoot (Local) or files (Code Connect file contents).",
				"Or set FIGMA_CODE_CONNECT_ROOT in the server environment to the repository's absolute path.",
			);
}

export async function openPorts(
	deps: CodeConnectToolDeps,
	source: Exclude<WorkspaceSource, { kind: "none" }>,
): Promise<Ports> {
	if (source.kind === "inline") {
		return { fs: createInlineFsPort(source.files), exec: null, root: INLINE_ROOT, mode: "inline" };
	}
	if (deps.isRemoteMode) throw new CcError("CC_LOCAL_ONLY", "Repositories can only be read in Local Mode.");
	if (!deps.ports?.exec) {
		// A wiring bug, not a user error: Local Mode must pass ports.exec.
		throw new CcError(
			"CC_LOCAL_ONLY",
			"This server wasn't set up to read repositories (the Code Connect tools were registered without a process port). Pass files instead, or report this.",
		);
	}
	const fs = await (deps.ports.fs ?? createNodeFsPort)();
	const exec = await deps.ports.exec();
	const root = await resolveRepoRoot(fs, { homedir: exec.host.homedir, platform: exec.host.platform }, source.repoRoot);
	return { fs, exec, root, mode: "repo" };
}

/**
 * Configs per `configs` plus any extra config the caller already loaded (the
 * project config of generate), then the static index over all of them.
 */
export async function buildIndex(
	ports: Ports,
	configsArg: "auto" | readonly string[],
	extra?: LoadedConfig,
): Promise<IndexedWorkspace> {
	const loaded = await loadConfigs(ports.fs, ports.root, configsArg);
	const configs = [...loaded.configs];
	if (extra) {
		const same = configs.findIndex((c) => c.path === extra.path && c.projectDir === extra.projectDir);
		if (same >= 0) configs[same] = extra;
		else if (extra.path !== null || !configs.some((c) => c.projectDir === extra.projectDir)) configs.push(extra);
	}
	const index = await scanRepo({ fs: ports.fs, root: ports.root, configs });
	return { configs, configsTruncated: loaded.truncated, index };
}

/** The config a doc or file belongs to, by its repo-relative config path. */
export function configFor(configs: readonly LoadedConfig[], path: string | null): LoadedConfig | undefined {
	return configs.find((c) => c.path === path);
}

export function configLabel(cfg: LoadedConfig): string {
	return cfg.path ?? (cfg.projectDir === "." ? "(defaults)" : `${cfg.projectDir} (defaults)`);
}

export function jsonBytes(value: unknown): number {
	return utf8ByteLength(JSON.stringify(value));
}

export interface TextResult {
	content: Array<{ type: "text"; text: string }>;
	isError?: true;
}

export function okResult(data: unknown): TextResult {
	return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw new CcError("CC_CLI_CANCELLED", "The operation was cancelled.");
}

/**
 * Read a text file by repo-relative path, contained in root (realpath checked),
 * or null when it is missing, not a file, unreadable or over `maxBytes`.
 */
export async function readInsideRoot(ports: Ports, rel: string, maxBytes: number): Promise<string | null> {
	try {
		const abs = await resolveInsideRoot(ports.fs, ports.root, rel, { mustExist: true });
		const st = await ports.fs.lstat(abs);
		if (!st?.isFile) return null;
		return await ports.fs.readText(abs, maxBytes);
	} catch {
		return null;
	}
}
