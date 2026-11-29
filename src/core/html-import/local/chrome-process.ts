/**
 * Launches and tears down the throwaway headless Chrome used for Local Mode capture (spec §4.2.2).
 *
 * Each call gets a fresh 0700 temp profile (no cookies, extensions, sync or keychain), Chrome talks
 * CDP over --remote-debugging-pipe (no listening port another local process could attach to), and
 * every path ends in close(): Browser.close, then SIGTERM, then SIGKILL, then the profile is
 * removed. If Node itself is SIGKILLed, the pipe's EOF makes Chrome exit on its own; a lazy
 * process "exit" hook and a stale-profile sweep cover the remaining gaps.
 *
 * stdout is never inherited (the MCP stdio transport owns it) and stderr is kept in a small ring
 * buffer that only reaches a BROWSER_LAUNCH_FAILED hint, sanitized. Node-only.
 */

import type { SpawnOptions } from "node:child_process";
import {
	execFile as nodeExecFile,
	spawn as nodeSpawn,
} from "node:child_process";
import { promises as nodeFsp, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Readable, Writable } from "node:stream";
import { CdpConnection } from "../cdp/cdp-connection.js";
import { abortError, HtmlImportError, isHtmlImportError, remoteDebuggingBlockedError } from "../errors.js";
import { redactUrlsInText } from "../redact.js";
import type { BrowserVersionInfo } from "../types.js";
import type { WarningCollector } from "../warnings.js";
import { PipeTransport } from "./pipe-transport.js";

export const PROFILE_PREFIX = "figma-html-import-";
const STDERR_RING_CHARS = 4096;
const STDERR_HINT_CHARS = 600;
const EXTRA_ARGS_MAX = 50;
const EXTRA_ARG_MAX_CHARS = 500;
const STALE_PROFILE_AGE_MS = 60 * 60 * 1000;

/** The child process surface we use; Node's ChildProcess satisfies it. */
export interface ChildProcessLike {
	readonly pid?: number | undefined;
	readonly stdio: ReadonlyArray<unknown>;
	readonly exitCode: number | null;
	readonly signalCode: string | null;
	kill(signal?: NodeJS.Signals): boolean;
	on(
		event: "exit",
		listener: (code: number | null, signal: string | null) => void,
	): unknown;
	on(event: "error", listener: (err: Error) => void): unknown;
}

export type SpawnFn = (
	command: string,
	args: string[],
	options: SpawnOptions,
) => ChildProcessLike;
export type ExecFileFn = (
	file: string,
	args: string[],
	cb: (err: Error | null) => void,
) => unknown;

/** The fs calls used here, injectable so tests never touch real temp dirs unless they mean to. */
export interface ChromeFs {
	mkdir(p: string, o: { recursive: true; mode?: number }): Promise<unknown>;
	mkdtemp(prefix: string): Promise<string>;
	rm(
		p: string,
		o: {
			recursive: true;
			force: true;
			maxRetries?: number;
			retryDelay?: number;
		},
	): Promise<void>;
	readdir(p: string): Promise<string[]>;
	lstat(
		p: string,
	): Promise<{ isDirectory(): boolean; mtimeMs: number; uid: number }>;
	/** Seeds the profile's Preferences (absent in test fakes: nothing is written). */
	writeFile?(p: string, data: string): Promise<void>;
}

const nodeFs: ChromeFs = {
	mkdir: (p, o) => nodeFsp.mkdir(p, o),
	mkdtemp: (prefix) => nodeFsp.mkdtemp(prefix),
	rm: (p, o) => nodeFsp.rm(p, o),
	readdir: (p) => nodeFsp.readdir(p),
	lstat: (p) => nodeFsp.lstat(p),
	writeFile: (p, data) => nodeFsp.writeFile(p, data, { mode: 0o600 }),
};

/**
 * The profile's "Preload pages" setting off (network_prediction_options 2). Speculation-rules
 * prefetch and prerender requests never pause in Fetch (measured on Chrome 158), so they would skip
 * the URL policy and the request budget; no CDP command or --disable-features name stops them,
 * this preference does (verified: no request reaches the server).
 */
export const PROFILE_PREFERENCES = JSON.stringify({
	net: { network_prediction_options: 2 },
});

export interface CloseTimings {
	/** Browser.close reply. */
	browserCloseMs: number;
	/** Each wait for the process to exit (after Browser.close, after SIGTERM, after SIGKILL). */
	exitWaitMs: number;
	/** fs.rm retry delay for the profile (Chrome can hold files for a moment after exit). */
	rmRetryDelayMs: number;
}

const DEFAULT_TIMINGS: CloseTimings = {
	browserCloseMs: 2_000,
	exitWaitMs: 2_000,
	rmRetryDelayMs: 200,
};

export interface LaunchChromeOptions {
	executable: string;
	signal: AbortSignal;
	/** Ready = Browser.getVersion answered within this (LIMITS.browserLaunchTimeoutMs). */
	timeoutMs: number;
	spawnFn?: SpawnFn;
	tmpRoot?: string;
	extraArgs?: string[];
	maxFrameBytes?: number;
	warnings?: WarningCollector;
	platform?: NodeJS.Platform;
	/** Linux root: Chrome refuses to start sandboxed, so --no-sandbox is added (with a warning). */
	isRoot?: boolean;
	homedir?: string;
	fs?: ChromeFs;
	execFileFn?: ExecFileFn;
	timings?: Partial<CloseTimings>;
}

export interface ChromeProcess {
	readonly connection: CdpConnection;
	/** Browser.getVersion `product`, e.g. "HeadlessChrome/158.0.8127.88". */
	readonly version: string;
	readonly versionInfo: BrowserVersionInfo;
	readonly pid: number;
	readonly profileDir: string;
	readonly exited: boolean;
	/** Idempotent; never throws. */
	close(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------

/**
 * Chrome features the capture browser turns off. IsolateSandboxedIframes: Chrome 158 moves a
 * sandboxed iframe (Origin null, which the Desktop Bridge accepts) into its own process and attaches
 * it already running, before the driver can install the bridge-port guard; measured: such an iframe
 * on a loopback page reached a protected port unseen. Kept in-process, it gets the page's guard
 * script like every other frame.
 */
const BASE_DISABLED_FEATURES = [
	"Translate",
	"MediaRouter",
	"OptimizationHints",
	"DialMediaRouteProvider",
	"AutofillServerCommunication",
	"CalculateNativeWinOcclusion",
	"IsolateSandboxedIframes",
];

const BASE_ARGS = [
	"--headless=new",
	"--remote-debugging-pipe",
	"--no-first-run",
	"--no-default-browser-check",
	"--disable-extensions",
	"--disable-component-extensions-with-background-pages",
	"--disable-background-networking",
	"--disable-sync",
	"--disable-default-apps",
	"--disable-client-side-phishing-detection",
	"--metrics-recording-only",
	"--mute-audio",
	"--hide-scrollbars",
	"--password-store=basic",
	"--use-mock-keychain",
	"--force-color-profile=srgb",
	"--disable-background-timer-throttling",
	"--disable-renderer-backgrounding",
	"--disable-backgrounding-occluded-windows",
	`--disable-features=${BASE_DISABLED_FEATURES.join(",")}`,
];

/**
 * Flags a user may not set through FIGMA_HTML_IMPORT_BROWSER_ARGS: they would open a debugging port,
 * swap the transport or profile, change the headless mode, turn off certificate checks for every
 * site (Local ignores cert errors only for loopback hosts, per page), turn off Chrome's sandbox
 * (added by buildChromeArgs itself only for root on Linux, with a warning), site isolation or web
 * security, open file:// to other files, load an extension into the throwaway profile, or map a
 * host name to another address (a public name pointed at a protected bridge port would get past the
 * guard, which matches the URL's port). Bare names: Chromium accepts both `--` and `-` as a switch
 * prefix on POSIX, so the prefix is stripped before matching.
 */
const FORBIDDEN_EXTRA_FLAGS = new Set([
	"remote-debugging-port",
	"remote-debugging-pipe",
	"remote-debugging-address",
	"remote-debugging-io-pipes",
	"user-data-dir",
	"headless",
	"ignore-certificate-errors",
	"ignore-certificate-errors-spki-list",
	"no-sandbox",
	"disable-setuid-sandbox",
	"disable-gpu-sandbox",
	"single-process",
	"disable-web-security",
	"disable-site-isolation-trials",
	"allow-running-insecure-content",
	"allow-file-access-from-files",
	"allow-file-access",
	"load-extension",
	"disable-extensions-except",
	"host-resolver-rules",
]);
/** Features that must stay off whatever the user's own --disable-features/--enable-features say. */
const REQUIRED_DISABLED_FEATURES = new Set(["IsolateSandboxedIframes"]);
/** Features a user's --disable-features may not turn off (site isolation). Compared case-insensitively. */
const PROTECTED_ENABLED_FEATURES = new Set(["siteperprocess", "isolateorigins"]);

/** FIGMA_HTML_IMPORT_BROWSER_ARGS: space-separated, capped. */
export function parseExtraArgs(value: string | undefined): string[] {
	if (!value) return [];
	return value
		.split(/\s+/)
		.filter((a) => a !== "")
		.slice(0, EXTRA_ARGS_MAX)
		.map((a) => a.slice(0, EXTRA_ARG_MAX_CHARS));
}

export function buildChromeArgs(o: {
	profileDir: string;
	platform: NodeJS.Platform;
	isRoot: boolean;
	extraArgs?: string[];
	warnings?: WarningCollector;
}): string[] {
	const args = [...BASE_ARGS, `--user-data-dir=${o.profileDir}`];
	if (o.platform === "linux") args.push("--disable-dev-shm-usage");
	if (o.platform === "linux" && o.isRoot) {
		args.push("--no-sandbox");
		o.warnings?.add(
			"NO_SANDBOX_ROOT",
			"The MCP server runs as root on Linux, so Chrome was started without its sandbox (--no-sandbox). Run the server as a regular user to keep the sandbox on.",
		);
	}
	const ignored = (example: string) =>
		o.warnings?.add(
			"BROWSER_ARG_IGNORED",
			"Some FIGMA_HTML_IMPORT_BROWSER_ARGS entries were ignored because they would change how the capture browser is controlled or isolated.",
			{ example },
		);
	// Chrome keeps only the last value of a repeated switch, so a user's --disable-features would
	// replace the built-in list (turning IsolateSandboxedIframes back on): the lists are merged into
	// the one built-in switch instead.
	const disabled = [...BASE_DISABLED_FEATURES];
	const enabled: string[] = [];
	for (const arg of o.extraArgs ?? []) {
		const eq = arg.indexOf("=");
		const name = (eq >= 0 ? arg.slice(0, eq) : arg).replace(/^-+/, "").toLowerCase();
		// Positional arguments would be opened as URLs; a bare "--" makes every later one positional.
		if (!arg.startsWith("-") || name === "") {
			ignored(arg.startsWith("-") ? arg : "(positional argument)");
			continue;
		}
		if (FORBIDDEN_EXTRA_FLAGS.has(name)) {
			// Root on Linux already has --no-sandbox (with NO_SANDBOX_ROOT); repeating it changes nothing.
			if (name === "no-sandbox" && args.includes("--no-sandbox")) continue;
			ignored(`--${name}`);
			continue;
		}
		if (name === "disable-features" || name === "enable-features") {
			const list = (eq >= 0 ? arg.slice(eq + 1) : "")
				.split(",")
				.map((x) => x.trim())
				.filter((x) => x !== "");
			if (name === "disable-features") {
				for (const f of list) {
					if (PROTECTED_ENABLED_FEATURES.has(f.toLowerCase())) ignored(`--disable-features=${f}`);
					else if (!disabled.includes(f)) disabled.push(f);
				}
			} else {
				for (const f of list) {
					if (REQUIRED_DISABLED_FEATURES.has(f)) ignored(`--enable-features=${f}`);
					else if (!enabled.includes(f)) enabled.push(f);
				}
			}
			continue;
		}
		args.push(arg);
	}
	const at = args.findIndex((a) => a.startsWith("--disable-features="));
	if (at >= 0) args[at] = `--disable-features=${disabled.join(",")}`;
	if (enabled.length) args.push(`--enable-features=${enabled.join(",")}`);
	args.push("about:blank");
	return args;
}

/**
 * Chrome's stderr for a launch-failure hint: URLs are reduced to their origin first (on the whole
 * buffer, so cutting can never leave half a URL with its query behind), the home directory becomes
 * `~`, and only the last 600 characters are kept.
 */
export function sanitizeStderr(
	tail: string,
	homedir: string = os.homedir(),
): string {
	let text = redactUrlsInText(tail);
	if (homedir) text = text.split(homedir).join("~");
	text = text.trim();
	return text.length > STDERR_HINT_CHARS
		? `…${text.slice(-STDERR_HINT_CHARS)}`
		: text;
}

/** Keeps the last N characters of a stream, dropping a partial first line once it wraps. */
/** What Chrome prints on stderr when a managed-browser policy disallows remote debugging. */
const REMOTE_DEBUGGING_BLOCKED = /remote debugging is disallowed/i;

class StderrRing {
	private text = "";
	private wrapped = false;

	push(chunk: Buffer | string): void {
		this.text += typeof chunk === "string" ? chunk : chunk.toString("utf8");
		if (this.text.length > STDERR_RING_CHARS) {
			this.text = this.text.slice(-STDERR_RING_CHARS);
			this.wrapped = true;
		}
	}

	value(): string {
		if (!this.wrapped) return this.text;
		const nl = this.text.indexOf("\n");
		return nl === -1 ? this.text : this.text.slice(nl + 1);
	}
}

// ---------------------------------------------------------------------------------------------
// Process registry and exit safety
// ---------------------------------------------------------------------------------------------

const live = new Set<ChromeProcessImpl>();
let exitHookInstalled = false;

function killAllSync(): void {
	for (const proc of live) proc.killSync();
}

function ensureExitHook(): void {
	if (exitHookInstalled) return;
	exitHookInstalled = true;
	// "exit" handlers must be synchronous: kill what is left and remove its profile.
	process.on("exit", killAllSync);
}

/** Closes every Chrome this process launched (server shutdown). Never throws. */
export async function closeAllChromes(): Promise<void> {
	await Promise.allSettled([...live].map((p) => p.close()));
}

/** Test-only: what the process "exit" hook does. */
export function runExitCleanupForTests(): void {
	killAllSync();
}

/** Test-only. */
export function liveChromeCountForTests(): number {
	return live.size;
}

class ChromeProcessImpl implements ChromeProcess {
	versionInfo: BrowserVersionInfo = {
		protocolVersion: "",
		product: "",
		revision: "",
		userAgent: "",
		jsVersion: "",
	};
	private exitedFlag = false;
	/** Set when the executable couldn't be started at all (ENOENT, EACCES). */
	spawnErrorCode: string | null = null;
	/** How the process ended, for launch-failure messages. */
	exitInfo: { code: number | null; signal: string | null } | null = null;
	private readonly exitWaiters = new Set<() => void>();
	private closing: Promise<void> | null = null;

	constructor(
		private readonly child: ChildProcessLike,
		readonly connection: CdpConnection,
		readonly profileDir: string,
		private readonly o: {
			platform: NodeJS.Platform;
			fs: ChromeFs;
			execFileFn: ExecFileFn;
			timings: CloseTimings;
			warnings?: WarningCollector;
		},
	) {
		this.exitedFlag = child.exitCode !== null || child.signalCode !== null;
		child.on("exit", (code, sig) => this.markExited({ code, signal: sig }));
		// A spawn failure (ENOENT, EACCES) emits "error" and never "exit"; without this, close()
		// would wait out every escalation step for a process that never existed.
		child.on("error", (err: Error) => {
			if (this.child.pid !== undefined) return;
			const code = (err as { code?: unknown }).code;
			this.spawnErrorCode = typeof code === "string" ? code : "spawn error";
			this.markExited(null);
		});
	}

	private markExited(
		info: { code: number | null; signal: string | null } | null,
	): void {
		if (this.exitedFlag && this.exitInfo) return;
		this.exitedFlag = true;
		if (info) this.exitInfo = info;
		for (const w of [...this.exitWaiters]) w();
		this.exitWaiters.clear();
		// Chrome gone means the pipe is gone; fail anything still waiting right away.
		this.connection.close();
	}

	get version(): string {
		return this.versionInfo.product;
	}

	get pid(): number {
		return this.child.pid ?? -1;
	}

	get exited(): boolean {
		return this.exitedFlag;
	}

	waitExit(ms: number): Promise<boolean> {
		if (this.exitedFlag) return Promise.resolve(true);
		return new Promise<boolean>((resolve) => {
			const done = (): void => {
				clearTimeout(timer);
				resolve(true);
			};
			const timer = setTimeout(() => {
				this.exitWaiters.delete(done);
				resolve(this.exitedFlag);
			}, ms);
			this.exitWaiters.add(done);
		});
	}

	/** SIGKILL without touching the profile (close() removes it once the process is gone). */
	forceKill(): void {
		this.signal("SIGKILL");
	}

	private signal(sig: NodeJS.Signals): void {
		try {
			this.child.kill(sig);
		} catch {
			// Already gone.
		}
	}

	private taskkill(): Promise<void> {
		const pid = this.child.pid;
		if (this.o.platform !== "win32" || pid === undefined)
			return Promise.resolve();
		return new Promise<void>((resolve) => {
			try {
				// execFile, not exec: no shell, the pid is the only argument we build.
				this.o.execFileFn("taskkill", ["/pid", String(pid), "/T", "/F"], () =>
					resolve(),
				);
			} catch {
				resolve();
			}
		});
	}

	close(): Promise<void> {
		this.closing ??= this.doClose();
		return this.closing;
	}

	private async doClose(): Promise<void> {
		const t = this.o.timings;
		try {
			if (!this.exitedFlag && !this.connection.isClosed) {
				await this.connection
					.send("Browser.close", {}, { timeoutMs: t.browserCloseMs })
					.catch(() => undefined);
			}
			if (!(await this.waitExit(t.exitWaitMs))) {
				this.signal("SIGTERM");
				if (!(await this.waitExit(t.exitWaitMs))) {
					this.signal("SIGKILL");
					await this.taskkill();
					await this.waitExit(t.exitWaitMs);
				}
			}
		} finally {
			this.connection.close();
			try {
				await this.o.fs.rm(this.profileDir, {
					recursive: true,
					force: true,
					maxRetries: 5,
					retryDelay: t.rmRetryDelayMs,
				});
			} catch {
				this.o.warnings?.add(
					"PROFILE_CLEANUP_FAILED",
					"The temporary browser profile couldn't be removed; it will be swept on a later import.",
				);
			}
			live.delete(this);
		}
	}

	/** Process "exit" hook: synchronous kill + profile removal. */
	killSync(): void {
		this.signal("SIGKILL");
		try {
			rmSync(this.profileDir, { recursive: true, force: true });
		} catch {
			// Best effort; the stale-profile sweep removes it later.
		}
	}
}

// ---------------------------------------------------------------------------------------------
// Launch
// ---------------------------------------------------------------------------------------------

function launchFailed(
	reason: string,
	stderr: string,
	homedir: string,
): HtmlImportError {
	const hint = sanitizeStderr(stderr, homedir);
	return new HtmlImportError(
		"BROWSER_LAUNCH_FAILED",
		`Chrome didn't start: ${reason}.`,
		hint || undefined,
	);
}

function isStream(value: unknown): boolean {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { on?: unknown }).on === "function"
	);
}

export async function launchChrome(
	o: LaunchChromeOptions,
): Promise<ChromeProcess> {
	if (o.signal.aborted) throw abortError(o.signal);
	const platform = o.platform ?? process.platform;
	const fs = o.fs ?? nodeFs;
	const homedir = o.homedir ?? os.homedir();
	const timings: CloseTimings = { ...DEFAULT_TIMINGS, ...o.timings };
	const spawn = o.spawnFn ?? (nodeSpawn as unknown as SpawnFn);
	const execFileFn = o.execFileFn ?? (nodeExecFile as unknown as ExecFileFn);
	const isRoot = o.isRoot ?? (platform === "linux" && process.getuid?.() === 0);
	ensureExitHook();

	const tmpRoot = o.tmpRoot ?? os.tmpdir();
	let profileDir: string;
	try {
		await fs.mkdir(tmpRoot, { recursive: true, mode: 0o700 });
		// mkdtemp creates the directory with mode 0700.
		profileDir = await fs.mkdtemp(path.join(tmpRoot, PROFILE_PREFIX));
	} catch (err) {
		const code = (err as { code?: unknown }).code;
		throw launchFailed(
			`its temporary profile folder couldn't be created${typeof code === "string" ? ` (${code})` : ""}`,
			"",
			homedir,
		);
	}
	if (fs.writeFile) {
		try {
			await fs.mkdir(path.join(profileDir, "Default"), {
				recursive: true,
				mode: 0o700,
			});
			await fs.writeFile(
				path.join(profileDir, "Default", "Preferences"),
				PROFILE_PREFERENCES,
			);
		} catch {
			// Best effort: without it, speculation-rules prefetches can still go out.
		}
	}
	const removeProfile = (): Promise<void> =>
		fs
			.rm(profileDir, {
				recursive: true,
				force: true,
				maxRetries: 5,
				retryDelay: timings.rmRetryDelayMs,
			})
			.catch(() => undefined);

	const args = buildChromeArgs({
		profileDir,
		platform,
		isRoot,
		extraArgs: o.extraArgs,
		warnings: o.warnings,
	});
	let child: ChildProcessLike;
	try {
		child = spawn(o.executable, args, {
			stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
			windowsHide: true,
			detached: false,
		});
	} catch (err) {
		await removeProfile();
		const code = (err as { code?: unknown }).code;
		throw launchFailed(
			`the executable couldn't be started${typeof code === "string" ? ` (${code})` : ""}`,
			"",
			homedir,
		);
	}

	const stderr = new StderrRing();
	const stderrStream = child.stdio[2];
	if (isStream(stderrStream))
		(stderrStream as Readable).on("data", (chunk: Buffer | string) =>
			stderr.push(chunk),
		);

	const toChrome = child.stdio[3];
	const fromChrome = child.stdio[4];
	if (!isStream(toChrome) || !isStream(fromChrome)) {
		try {
			child.kill("SIGKILL");
		} catch {
			// Nothing to kill.
		}
		await removeProfile();
		throw launchFailed(
			"the DevTools pipe couldn't be opened",
			stderr.value(),
			homedir,
		);
	}

	const transport = new PipeTransport(
		toChrome as Writable,
		fromChrome as Readable,
		{
			maxFrameBytes: o.maxFrameBytes ?? 64 * 1024 * 1024,
		},
	);
	const connection = new CdpConnection(transport, {
		closeReason: () => (REMOTE_DEBUGGING_BLOCKED.test(stderr.value()) ? remoteDebuggingBlockedError() : null),
	});
	const proc = new ChromeProcessImpl(child, connection, profileDir, {
		platform,
		fs,
		execFileFn,
		timings,
		warnings: o.warnings,
	});
	live.add(proc);

	// Ready = first Browser.getVersion reply, raced against the process failing to start.
	let detachRace = (): void => undefined;
	const earlyExit = new Promise<never>((_, reject) => {
		const onExit = (code: number | null, sig: string | null): void => {
			reject(
				launchFailed(
					sig
						? `it exited before it was ready (signal ${sig})`
						: `it exited before it was ready (code ${code})`,
					stderr.value(),
					homedir,
				),
			);
		};
		const onError = (err: Error): void => {
			const code = (err as { code?: unknown }).code;
			reject(
				launchFailed(
					`the executable couldn't be started${typeof code === "string" ? ` (${code})` : ""}`,
					stderr.value(),
					homedir,
				),
			);
		};
		child.on("exit", onExit);
		child.on("error", onError);
		detachRace = () => {
			// Node's ChildProcess has removeListener; fakes in tests may not.
			const remover = (
				child as unknown as {
					removeListener?: (e: string, l: (...a: any[]) => void) => void;
				}
			).removeListener;
			remover?.call(child, "exit", onExit);
			remover?.call(child, "error", onError);
		};
	});
	earlyExit.catch(() => undefined);

	try {
		const info = await Promise.race([
			connection.send<BrowserVersionInfo>(
				"Browser.getVersion",
				{},
				{ timeoutMs: o.timeoutMs, signal: o.signal },
			),
			earlyExit,
		]);
		proc.versionInfo = {
			protocolVersion: String(info.protocolVersion ?? ""),
			product: String(info.product ?? ""),
			revision: String(info.revision ?? ""),
			userAgent: String(info.userAgent ?? ""),
			jsVersion: String(info.jsVersion ?? ""),
		};
		detachRace();
		return proc;
	} catch (err) {
		detachRace();
		// The pipe often closes a moment before the exit event; give it a beat so the message can
		// carry the exit code.
		const pipeClosedFirst =
			isHtmlImportError(err) && err.code === "BROWSER_CLOSED";
		if (pipeClosedFirst) await proc.waitExit(500);
		// Not a graceful close: the handshake failed, so skip Browser.close and kill.
		proc.forceKill();
		await proc.waitExit(timings.exitWaitMs);
		await proc.close();
		if (o.signal.aborted) throw abortError(o.signal);
		if (proc.spawnErrorCode !== null) {
			throw launchFailed(
				`the executable couldn't be started (${proc.spawnErrorCode})`,
				stderr.value(),
				homedir,
			);
		}
		if (isHtmlImportError(err) && err.code === "BROWSER_LAUNCH_FAILED")
			throw err;
		if (pipeClosedFirst) {
			const info = proc.exitInfo;
			const reason = info
				? info.signal
					? `it exited before it was ready (signal ${info.signal})`
					: `it exited before it was ready (code ${info.code})`
				: "it closed the DevTools pipe before it was ready";
			throw launchFailed(reason, stderr.value(), homedir);
		}
		if (isHtmlImportError(err) && err.code === "PROTOCOL_ERROR") throw err;
		const timedOut = (err as { timedOut?: unknown }).timedOut === true;
		throw launchFailed(
			timedOut
				? `it didn't answer within ${Math.ceil(o.timeoutMs / 1000)}s`
				: "the DevTools handshake failed",
			stderr.value(),
			homedir,
		);
	}
}

// ---------------------------------------------------------------------------------------------
// Stale profile sweep
// ---------------------------------------------------------------------------------------------

/**
 * Removes `figma-html-import-*` profiles older than an hour that this process isn't using (left by
 * a hard-killed server). Only real directories owned by the current user are touched: a planted
 * symlink with our prefix is skipped, not followed.
 */
export async function sweepStaleProfiles(
	o: {
		tmpRoot?: string;
		maxAgeMs?: number;
		now?: number;
		fs?: ChromeFs;
		uid?: number | null;
	} = {},
): Promise<number> {
	const fs = o.fs ?? nodeFs;
	const root = o.tmpRoot ?? os.tmpdir();
	const maxAge = o.maxAgeMs ?? STALE_PROFILE_AGE_MS;
	const now = o.now ?? Date.now();
	const uid = o.uid !== undefined ? o.uid : (process.getuid?.() ?? null);
	const inUse = new Set([...live].map((p) => p.profileDir));
	let names: string[];
	try {
		names = await fs.readdir(root);
	} catch {
		return 0;
	}
	let removed = 0;
	for (const name of names) {
		if (!name.startsWith(PROFILE_PREFIX)) continue;
		const full = path.join(root, name);
		if (inUse.has(full)) continue;
		try {
			const st = await fs.lstat(full);
			if (!st.isDirectory()) continue;
			if (uid !== null && st.uid !== uid) continue;
			if (now - st.mtimeMs < maxAge) continue;
			await fs.rm(full, {
				recursive: true,
				force: true,
				maxRetries: 2,
				retryDelay: 100,
			});
			removed++;
		} catch {
			// Another process may be removing it, or it isn't ours; skip.
		}
	}
	return removed;
}
