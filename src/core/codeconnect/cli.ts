/**
 * Running the repo's Code Connect CLI (spec §5.1, §5.3, §5.4).
 *
 * Every spawn here is running code from the repo (D2), so the run is boxed in
 * as far as a child process can be:
 *  - cwd is a fresh temp folder outside the repo, so the CLI's dotenv never
 *    loads the repo's .env (which can disable the v2 parser ban, set proxies or
 *    a token);
 *  - the CLI never reads the repo's figma.config.json: it gets the sanitized
 *    config we planned (explicit in-process parser, literal file list, no
 *    apiUrl / parserCommand / native-parser paths), written into that folder;
 *  - the env is an allowlist with pinned values (NODE_OPTIONS, DOTENV_*,
 *    JEST_WORKER_ID and everything else never reach it), and the token is in
 *    it only when the caller passes one;
 *  - stdin is closed (the legacy-config prompt can't hang), there is a timeout
 *    and an output cap, both ending in SIGKILL;
 *  - all output is scrubbed before anything reads it.
 *
 * One run per project folder at a time. killRunningCliChildren() cancels every
 * run in progress; on server shutdown, src/local.ts SIGKILLs every child and
 * its process group with killAllCliChildren() from exec-port.ts.
 */

import * as nodePath from "node:path";
import { createChildLogger } from "../logger.js";
import type { CliRunPlan } from "./cli-config.js";
import { type ScrubContext, scrubText, tailLog } from "./cli-scrub.js";
import { CcError } from "./errors.js";
import type { ExecHost, ExecPort } from "./exec-port.js";
import type { FsPort } from "./fs-port.js";
import { LIMITS } from "./limits.js";
import { isInside } from "./paths.js";
import type { CliInfo } from "./types.js";

export { locateCli } from "./cli-locate.js";

const logger = createChildLogger({ component: "codeconnect" });

export type CliSubcommand = "parse" | "publish" | "unpublish" | "preview";

export interface CliPorts {
	fs: FsPort;
	exec: ExecPort;
	/** Server environment the child env is built from; defaults to process.env. */
	env?: Readonly<Record<string, string | undefined>>;
}

export interface CliArgs {
	sub: CliSubcommand;
	/** Absolute file paths (preview). Placed right after the subcommand. */
	positional?: string[];
	/** Options and their values, e.g. ["--label", "React"]. */
	flags?: string[];
	/** One variadic option and its values (`--props`, `--unique`, `--all`), always last. */
	variadic?: string[];
}

export interface RunCliOptions {
	/** The sanitized config this run uses; omitted only for `--help` probes. */
	plan?: Pick<CliRunPlan, "sanitized">;
	projectDirAbs: string;
	/** realpath of repoRoot. */
	root: string;
	/** Only for preview and the real publish/unpublish (D5). */
	token?: string;
	timeoutMs: number;
	signal?: AbortSignal;
	/** Pass --outFile and read the file back (parse). */
	outFile?: boolean;
}

/** A finished run; every text field is already scrubbed. */
export interface CliRun {
	exitCode: number | null;
	signal: string | null;
	timedOut: boolean;
	cancelled: boolean;
	overflow: boolean;
	spawnError?: string;
	stdout: string;
	stderr: string;
	outFileText?: string;
	/** The out file was over the 64 MiB cap and wasn't read. */
	outFileTooLarge?: boolean;
	durationMs: number;
}

// ---------------------------------------------------------------------------
// Child environment
// ---------------------------------------------------------------------------

/** Forwarded from the server when set: what a Node process needs to run and reach the network. */
const PASS_THROUGH = [
	"PATH",
	"HOME",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
	"SystemRoot",
	"TMPDIR",
	"TEMP",
	"TMP",
	"LANG",
	"LC_ALL",
	"NODE_EXTRA_CA_CERTS",
	"SSL_CERT_FILE",
] as const;

/** Always set, to the server's value or "": a repo .env could otherwise supply them (dotenv only fills unset keys). */
const PROXIES = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy"] as const;

function usable(v: string | undefined): v is string {
	return typeof v === "string" && !v.includes("\0");
}

export function buildCliEnv(
	serverEnv: Readonly<Record<string, string | undefined>>,
	host: Pick<ExecHost, "isElectron">,
	opts: { token?: string; workDir: string },
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const k of PASS_THROUGH) {
		const v = serverEnv[k];
		if (usable(v) && v !== "") env[k] = v;
	}
	for (const k of PROXIES) {
		const v = serverEnv[k];
		env[k] = usable(v) ? v : "";
	}
	// Pinned. Each one closes a hazard reproduced against CLI 2.1.1: an empty
	// token stops the CLI (and dotenv) from finding one; NODE_ENV=production plus
	// an empty CODE_CONNECT_TEST_ALLOW_PARSERS keeps the v2 parser ban on; the
	// mock-create and FILE_URL switches stay off; INIT_CWD can't point at the repo.
	env.FIGMA_ACCESS_TOKEN = opts.token ?? "";
	env.NODE_ENV = "production";
	env.CODE_CONNECT_TEST_ALLOW_PARSERS = "";
	env.CODE_CONNECT_MOCK_CREATE_API_RESPONSE = "";
	env.FILE_URL = "";
	env.INIT_CWD = opts.workDir;
	env.DO_NOT_TRACK = usable(serverEnv.DO_NOT_TRACK) && serverEnv.DO_NOT_TRACK !== "" ? serverEnv.DO_NOT_TRACK : "1";
	env.FORCE_COLOR = "0";
	env.NO_COLOR = "1";
	env.CI = "1";
	// Desktop clients may run this server on Electron's Node binary; without
	// this the child would start a GUI app instead of running cli.js.
	if (host.isElectron) env.ELECTRON_RUN_AS_NODE = "1";
	return env;
}

// ---------------------------------------------------------------------------
// argv
// ---------------------------------------------------------------------------

const OPTION_NAME = /^--[A-Za-z][A-Za-z0-9-]*$/;
/** Longest single argv value the wrapper passes (preview skips longer property values). */
export const MAX_ARG_CHARS = 4096;

function checkValue(v: string, what: string): void {
	if (typeof v !== "string" || v.length === 0 || v.length > MAX_ARG_CHARS || v.includes("\0")) {
		throw new CcError("CC_INPUT_INVALID", `Invalid ${what} for the Code Connect CLI.`);
	}
	// A value that starts with "-" would be read as an option.
	if (v.startsWith("-")) {
		throw new CcError("CC_INPUT_INVALID", `A ${what} for the Code Connect CLI can't start with "-".`);
	}
}

/**
 * [cli.js, "connect", sub, ...positional, our options, ...flags,
 * "--skip-update-check", ...variadic]. Variadic options go last so nothing we
 * add after them can be swallowed as one of their values. `--file` is never
 * used: the sanitized include already lists the files.
 */
export function buildArgv(
	cli: Pick<CliInfo, "cliJs">,
	args: CliArgs,
	ours: { configPath?: string; dir: string; outFile?: string },
): string[] {
	for (const f of args.positional ?? []) checkValue(f, "file argument");
	for (const f of args.flags ?? []) {
		if (f.startsWith("--")) {
			if (!OPTION_NAME.test(f)) throw new CcError("CC_INPUT_INVALID", "Invalid option name for the Code Connect CLI.");
		} else checkValue(f, "option value");
	}
	const variadic = args.variadic ?? [];
	if (variadic.length) {
		if (!OPTION_NAME.test(variadic[0])) throw new CcError("CC_INPUT_INVALID", "Invalid option name for the Code Connect CLI.");
		for (const v of variadic.slice(1)) checkValue(v, "option value");
	}
	return [
		cli.cliJs,
		"connect",
		args.sub,
		...(args.positional ?? []),
		...(ours.configPath ? ["--config", ours.configPath] : []),
		"--dir",
		ours.dir,
		...(ours.outFile ? ["--outFile", ours.outFile] : []),
		...(args.flags ?? []),
		"--skip-update-check",
		...variadic,
	];
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

const RUNNING_PROJECTS = new Set<string>();
const ACTIVE = new Set<AbortController>();

/** True while a CLI run holds this project folder. */
export function isCliBusy(projectDirAbs: string): boolean {
	return RUNNING_PROJECTS.has(projectDirAbs);
}

/**
 * Stop every running Code Connect CLI child (SIGKILL via its abort signal).
 * For server shutdown; returns how many runs were signalled.
 */
export function killRunningCliChildren(): number {
	let n = 0;
	for (const c of ACTIVE) {
		c.abort();
		n++;
	}
	return n;
}

function busyError(): CcError {
	return new CcError(
		"CC_BUSY",
		"Another Code Connect CLI run is already in progress for this project.",
		"Wait for it to finish (or cancel it), then try again.",
	);
}

export async function runCli(ports: CliPorts, cli: CliInfo, args: CliArgs, opts: RunCliOptions): Promise<CliRun> {
	const { fs, exec } = ports;
	const p = nodePath;
	if (RUNNING_PROJECTS.has(opts.projectDirAbs)) throw busyError();
	RUNNING_PROJECTS.add(opts.projectDirAbs);
	const controller = new AbortController();
	const forward = () => controller.abort();
	if (opts.signal?.aborted) controller.abort();
	else opts.signal?.addEventListener("abort", forward, { once: true });
	ACTIVE.add(controller);
	let work: string | undefined;
	try {
		work = await fs.mkdtemp(p.join(exec.host.tmpdir, "figma-cc-"));
		let workReal = work;
		try {
			workReal = await fs.realpath(work);
		} catch {
			// Keep the lexical path; the containment check below uses both.
		}
		if (isInside(opts.root, work) || isInside(opts.root, workReal)) {
			throw new CcError(
				"CC_TMP_INSIDE_ROOT",
				"The system temp folder is inside repoRoot, so the CLI can't be isolated from the repo.",
				"Set TMPDIR (TEMP on Windows) for the MCP server to a folder outside the repository.",
			);
		}
		let configPath: string | undefined;
		if (opts.plan) {
			configPath = p.join(work, "figma.config.json");
			const wrote = await fs.writeExclusive(configPath, `${JSON.stringify(opts.plan.sanitized, null, 2)}\n`, 0o600);
			if (wrote !== "written") throw new CcError("CC_INTERNAL", "The CLI's config file couldn't be created.");
		}
		const outPath = opts.outFile ? p.join(work, "out.json") : undefined;
		const argv = buildArgv(cli, args, { configPath, dir: opts.projectDirAbs, outFile: outPath });
		const serverEnv = ports.env ?? (typeof process !== "undefined" ? process.env : {});
		const env = buildCliEnv(serverEnv, exec.host, { token: opts.token, workDir: work });
		const res = await exec.spawn(exec.host.execPath, argv, {
			cwd: work,
			env,
			timeoutMs: opts.timeoutMs,
			signal: controller.signal,
			maxOutputBytes: LIMITS.cliStreamBytes,
		});

		let rawOut: string | undefined;
		let outFileTooLarge = false;
		if (outPath && !res.timedOut && !res.cancelled) {
			const st = await fs.lstat(outPath);
			// A symlink here would make us read whatever file the CLI points it at.
			if (st?.isFile && !st.isSymbolicLink) {
				try {
					rawOut = await fs.readText(outPath, LIMITS.cliOutFileBytes);
				} catch (e) {
					if (e instanceof CcError && e.code === "CC_INPUT_TOO_LARGE") outFileTooLarge = true;
					else throw e;
				}
			}
		}
		const scrub: ScrubContext = {
			token: opts.token,
			root: opts.root,
			homedir: exec.host.homedir,
			paths: [
				[work, "<work>"],
				[workReal, "<work>"],
			],
		};
		const run: CliRun = {
			exitCode: res.exitCode,
			signal: res.signal,
			timedOut: res.timedOut,
			cancelled: res.cancelled || (controller.signal.aborted && res.exitCode === null),
			overflow: res.overflow,
			...(res.spawnError ? { spawnError: res.spawnError } : {}),
			stdout: scrubText(res.stdout, scrub),
			stderr: scrubText(res.stderr, scrub),
			...(rawOut !== undefined ? { outFileText: scrubText(rawOut, scrub) } : {}),
			...(outFileTooLarge ? { outFileTooLarge: true } : {}),
			durationMs: res.durationMs,
		};
		// Metadata only: never argv beyond the subcommand, env or output text.
		logger.info(
			{
				sub: args.sub,
				project: p.basename(opts.projectDirAbs),
				exitCode: run.exitCode,
				durationMs: run.durationMs,
				timedOut: run.timedOut,
				cancelled: run.cancelled,
				stdoutBytes: run.stdout.length,
				stderrBytes: run.stderr.length,
			},
			"Code Connect CLI run",
		);
		return run;
	} finally {
		ACTIVE.delete(controller);
		opts.signal?.removeEventListener("abort", forward);
		RUNNING_PROJECTS.delete(opts.projectDirAbs);
		if (work) await fs.rmTree(work).catch(() => undefined);
	}
}

/** Throw the §5.4 error for a run that didn't finish on its own. */
export function assertRunFinished(run: CliRun, what: string, timeoutMs?: number): void {
	if (run.cancelled) throw new CcError("CC_CLI_CANCELLED", `${what} was cancelled; the CLI was stopped.`);
	if (run.timedOut) {
		throw new CcError(
			"CC_CLI_TIMEOUT",
			`${what} didn't finish${timeoutMs ? ` within ${Math.round(timeoutMs / 1000)} s` : " in time"}, so the CLI was stopped.`,
		);
	}
	if (run.overflow) throw new CcError("CC_CLI_FAILED", `${what}: the CLI printed more than 16 MiB, so it was stopped.`);
	if (run.spawnError) throw new CcError("CC_CLI_FAILED", `${what}: the CLI couldn't be started (${run.spawnError}).`);
}

/** Scrubbed log of a run (stderr, then stdout when it isn't the JSON result), as returned in tool results. */
export function runLog(run: CliRun, opts: { includeStdout?: boolean } = {}): { log: string; logTruncated?: true } {
	const parts = [run.stderr];
	if (opts.includeStdout && run.stdout.trim()) parts.push(run.stdout);
	return tailLog(parts.filter(Boolean).join("\n"));
}

/** A CC_CLI_FAILED carrying the scrubbed tail of the log. */
export function cliFailed(what: string, run: CliRun): CcError {
	const { log } = tailLog(run.stderr || run.stdout);
	const tail = log.split("\n").slice(-12).join("\n").slice(-2000);
	return new CcError(
		"CC_CLI_FAILED",
		`${what} failed (exit ${run.exitCode ?? run.signal ?? "?"}).${tail ? `\n${tail}` : ""}`,
	);
}

// ---------------------------------------------------------------------------
// --help probes (spec §5.3)
// ---------------------------------------------------------------------------

const PROBES = new Map<string, Set<string>>();
const MAX_PROBES = 200;

export function hasProbedFlags(cli: Pick<CliInfo, "cliId">, sub: CliSubcommand): boolean {
	return PROBES.has(`${cli.cliId}\0${sub}`);
}

/**
 * Long options listed in `--help` output. Only option lines count (not
 * mentions in descriptions), and camelCase is kept: parse's option is
 * --outFile.
 */
export function parseHelpFlags(text: string): Set<string> {
	const out = new Set<string>();
	for (const line of text.split(/\r?\n/)) {
		const m = line.match(/^\s{1,10}(?:-[A-Za-z0-9],?\s+)?(--[A-Za-z][A-Za-z0-9-]*)/);
		if (m) out.add(m[1]);
	}
	return out;
}

export async function probeFlags(
	ports: CliPorts,
	cli: CliInfo,
	sub: CliSubcommand,
	ctx: { projectDirAbs: string; root: string; signal?: AbortSignal },
): Promise<Set<string>> {
	const key = `${cli.cliId}\0${sub}`;
	const cached = PROBES.get(key);
	if (cached) return cached;
	const run = await runCli(
		ports,
		cli,
		{ sub, flags: ["--help"] },
		{ projectDirAbs: ctx.projectDirAbs, root: ctx.root, timeoutMs: LIMITS.cliHelpTimeoutMs, ...(ctx.signal ? { signal: ctx.signal } : {}) },
	);
	assertRunFinished(run, `Reading \`figma connect ${sub} --help\``, LIMITS.cliHelpTimeoutMs);
	const flags = parseHelpFlags(`${run.stdout}\n${run.stderr}`);
	if (run.exitCode !== 0 || flags.size === 0) {
		if (/unknown command/i.test(run.stderr)) {
			throw new CcError(
				"CC_CLI_TOO_OLD",
				`@figma/code-connect ${cli.version} has no \`figma connect ${sub}\` command. Upgrade @figma/code-connect in the repo.`,
			);
		}
		throw cliFailed(`Reading \`figma connect ${sub} --help\``, run);
	}
	if (PROBES.size >= MAX_PROBES) PROBES.delete(PROBES.keys().next().value as string);
	PROBES.set(key, flags);
	return flags;
}

export function requireFlags(flags: ReadonlySet<string>, needed: readonly string[], sub: CliSubcommand, cli: Pick<CliInfo, "version">): void {
	const missing = needed.filter((f) => !flags.has(f));
	if (missing.length) {
		throw new CcError(
			"CC_CLI_TOO_OLD",
			`\`figma connect ${sub}\` in @figma/code-connect ${cli.version} has no ${missing.join(", ")} option. Upgrade @figma/code-connect in the repo.`,
		);
	}
}

export function clearCliStateForTesting(): void {
	PROBES.clear();
	RUNNING_PROJECTS.clear();
	ACTIVE.clear();
}
