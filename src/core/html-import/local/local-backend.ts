/**
 * Local Mode capture backend (spec §4.2.5): discovers the installed browser, launches a throwaway
 * headless Chrome over the DevTools pipe, opens one page target and hands it to the page driver.
 *
 * One import runs at a time per process (BUSY otherwise): a capture drives a whole browser and
 * holds a large raw capture in memory, and two at once would also race for the person's CPU.
 * Module state lives at module scope, not in the register function, because registerTools() runs
 * once per HTTP request in HTTP mode (integration D8).
 *
 * Node-only; imported only by src/local.ts.
 */

import * as os from "node:os";
import * as path from "node:path";
import { createCdpPageDriver } from "../cdp/page-driver.js";
import {
	abortError,
	busyError,
	captureUnavailableError,
	HtmlImportError,
	isHtmlImportError,
} from "../errors.js";
import type {
	CaptureBackend,
	CaptureOpenOptions,
	CaptureSession,
	DriverFactory,
	DriverOptions,
	UtilityPage,
} from "../types.js";
import { WarningCollector } from "../warnings.js";
import { closeAllAttachCaptures } from "./attach-backend.js";
import {
	type DiscoverResult,
	discoverBrowserCached,
	nodeDiscoverDeps,
} from "./browser-discovery.js";
import {
	type ChromeProcess,
	closeAllChromes,
	type LaunchChromeOptions,
	launchChrome,
	parseExtraArgs,
	sweepStaleProfiles,
} from "./chrome-process.js";
import { createFileRootsCheck, parseFileRoots } from "./file-roots.js";

const TARGET_TIMEOUT_MS = 10_000;
const CLOSE_TARGET_TIMEOUT_MS = 2_000;

export interface LocalBackendDeps {
	/**
	 * Builds the CaptureSession over the page target. Default: CdpPageDriver. `null` means no
	 * driver: open() answers CAPTURE_UNAVAILABLE before launching anything.
	 */
	createDriver?: DriverFactory | null;
	env?: Record<string, string | undefined>;
	discover?: () => DiscoverResult;
	launch?: (o: LaunchChromeOptions) => Promise<ChromeProcess>;
	sweep?: (o: { tmpRoot?: string }) => Promise<number>;
	homedir?: string;
}

interface LiveEntry {
	session: CaptureSession | null;
}

// The pipeline's own lock (pipeline.ts, taken before the Figma probe) makes a second import fail
// fast with BUSY; `liveSessions` is this backend's backstop for a caller that opens directly.
const liveSessions = new Set<LiveEntry>();
let swept = false;

/**
 * Closes every live capture, every Chrome this process launched and every attach-mode tab it
 * opened in the person's own Chrome (server shutdown). Never throws.
 */
export async function closeAllLocalCaptures(): Promise<void> {
	const sessions = [...liveSessions]
		.map((e) => e.session)
		.filter((s): s is CaptureSession => s !== null);
	await Promise.allSettled([
		...sessions.map((s) => s.close()),
		closeAllAttachCaptures(),
	]);
	// Backstop for a browser still launching (no session yet) or a driver whose close() failed.
	await closeAllChromes().catch(() => undefined);
}

/** Test-only. */
export function resetLocalBackendForTests(): void {
	liveSessions.clear();
	swept = false;
}

/** Test-only. */
export function liveLocalSessionCountForTests(): number {
	return liveSessions.size;
}

/**
 * Delegates to the driver, but owns teardown: whatever the driver's close() does, the browser is
 * closed and the profile removed, and the session leaves the registry.
 */
function guardSession(
	inner: CaptureSession,
	chrome: ChromeProcess,
	entry: LiveEntry,
): CaptureSession {
	let closing: Promise<void> | null = null;
	return {
		get browserVersion() {
			return inner.browserVersion;
		},
		emulate: (v) => inner.emulate(v),
		load: (t, o) => inner.load(t, o),
		evaluate: (expression, o) => inner.evaluate(expression, o),
		evaluateInUtility: (expression, o) =>
			inner.evaluateInUtility(expression, o),
		waitForNetworkIdle: (o) => inner.waitForNetworkIdle(o),
		dispatch: (input) => inner.dispatch(input),
		getResource: (url) => inner.getResource(url),
		domSnapshot: (o) => inner.domSnapshot(o),
		// Optional on the interface; a driver without it is treated as having the CSS domain.
		cascadeAvailable: () =>
			inner.cascadeAvailable ? inner.cascadeAvailable() : Promise.resolve(true),
		cascadeHints: (reqs, o) => inner.cascadeHints(reqs, o),
		crossOriginSheets: () => inner.crossOriginSheets(),
		screenshot: (clip, scale) => inner.screenshot(clip, scale),
		stats: () => inner.stats(),
		close(): Promise<void> {
			closing ??= (async () => {
				try {
					await inner.close();
				} catch {
					// close() must never throw; the browser teardown below still runs.
				} finally {
					await chrome.close().catch(() => undefined);
					liveSessions.delete(entry);
				}
			})();
			return closing;
		},
	};
}

/**
 * Browser-wide auto-attach, every new target paused at start (spec §13.7 hardening). A page with
 * an opener (window.open, target=_blank — noopener still reports the opener — or a popup from an
 * iframe) is closed while it is still paused: it would load outside the capture page's Fetch
 * interception, URL policy and bridge-port guard (measured: a popup's sandboxed iframe reached a
 * protected port). Every other target, our own capture and utility pages included, is resumed.
 * Not used in attach mode: there the browser is the person's own.
 */
async function guardNewTargets(
	chrome: ChromeProcess,
	warnings: WarningCollector,
	signal: AbortSignal,
): Promise<() => void> {
	const conn = chrome.connection;
	const off = conn.on(
		"Target.attachedToTarget",
		(e: {
			sessionId?: string;
			targetInfo?: {
				targetId?: string;
				type?: string;
				openerId?: string;
				openerFrameId?: string;
				canAccessOpener?: boolean;
			};
			waitingForDebugger?: boolean;
		}) => {
			const info = e?.targetInfo;
			const sessionId = e?.sessionId;
			if (!info?.targetId || !sessionId) return;
			// Only targets this auto-attach paused. Our own Target.attachToTarget is reported here
			// too (not waiting), and detaching that session would take the capture page away.
			if (e.waitingForDebugger !== true) return;
			if (info.type === "page" && (info.openerId || info.openerFrameId)) {
				warnings.add(
					"POPUP_BLOCKED",
					"The page opened a new window or tab during the capture; it was closed before it loaded.",
				);
				const targetId = info.targetId;
				const close = () =>
					conn
						.send(
							"Target.closeTarget",
							{ targetId },
							{ timeoutMs: CLOSE_TARGET_TIMEOUT_MS },
						)
						.catch(() => undefined);
				if (!info.canAccessOpener) {
					close();
					return;
				}
				// A popup that can script its opener (window.open, rel=opener, named targets; the
				// guard script stops these, but not with JavaScript off) holds the opener blocked
				// until it starts: closed while paused, the opener never answers input again
				// (measured). So every request it makes fails, its scripts are off, and only then
				// is it let go and closed.
				const offPaused = conn.on(
					"Fetch.requestPaused",
					(p: { requestId?: string }) => {
						if (!p?.requestId) return;
						conn
							.send(
								"Fetch.failRequest",
								{ requestId: p.requestId, errorReason: "BlockedByClient" },
								{ sessionId, timeoutMs: TARGET_TIMEOUT_MS },
							)
							.catch(() => undefined);
					},
					sessionId,
				);
				void (async () => {
					try {
						await conn.send(
							"Fetch.enable",
							{ patterns: [{ urlPattern: "*", requestStage: "Request" }] },
							{ sessionId, timeoutMs: TARGET_TIMEOUT_MS },
						);
						await conn
							.send(
								"Emulation.setScriptExecutionDisabled",
								{ value: true },
								{ sessionId, timeoutMs: TARGET_TIMEOUT_MS },
							)
							.catch(() => undefined);
						await conn.send(
							"Runtime.runIfWaitingForDebugger",
							{},
							{ sessionId, timeoutMs: TARGET_TIMEOUT_MS },
						);
					} catch {
						// Interception couldn't be set up: it stays paused and is closed unrun.
					} finally {
						await close();
						offPaused();
					}
				})();
				return;
			}
			conn
				.send(
					"Runtime.runIfWaitingForDebugger",
					{},
					{ sessionId, timeoutMs: TARGET_TIMEOUT_MS },
				)
				.catch(() => undefined)
				.then(() =>
					conn.send(
						"Target.detachFromTarget",
						{ sessionId },
						{ timeoutMs: TARGET_TIMEOUT_MS },
					),
				)
				.catch(() => undefined);
		},
	);
	await conn.send(
		"Target.setAutoAttach",
		{ autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
		{ timeoutMs: TARGET_TIMEOUT_MS, signal },
	);
	return off;
}

/**
 * Every download refused, browser-wide (spec §13.1: nothing a captured page does may leave the
 * temporary profile). Fails closed: a Chrome that won't take the setting captures nothing. Not
 * used in attach mode: there the browser and its download settings are the person's own.
 */
async function denyDownloads(
	chrome: ChromeProcess,
	signal: AbortSignal,
): Promise<void> {
	try {
		await chrome.connection.send(
			"Browser.setDownloadBehavior",
			{ behavior: "deny" },
			{ timeoutMs: TARGET_TIMEOUT_MS, signal },
		);
	} catch (err) {
		if (signal.aborted) throw abortError(signal);
		throw new HtmlImportError(
			"BROWSER_LAUNCH_FAILED",
			`Chrome started but wouldn't turn downloads off (${clipMessage(err)}), so nothing was captured: a page could otherwise save files to your disk.`,
		);
	}
}

function clipMessage(err: unknown): string {
	const m = err instanceof Error ? err.message : String(err);
	return (m || "no reason given").replace(/\s+/g, " ").slice(0, 160);
}

async function openPageTarget(
	chrome: ChromeProcess,
	signal: AbortSignal,
): Promise<{ targetId: string; sessionId: string }> {
	const conn = chrome.connection;
	const { targetId } = await conn.send<{ targetId: string }>(
		"Target.createTarget",
		{ url: "about:blank" },
		{ timeoutMs: TARGET_TIMEOUT_MS, signal },
	);
	const { sessionId } = await conn.send<{ sessionId: string }>(
		"Target.attachToTarget",
		{ targetId, flatten: true },
		{ timeoutMs: TARGET_TIMEOUT_MS, signal },
	);
	return { targetId, sessionId };
}

async function openLocalSession(
	opts: CaptureOpenOptions,
	deps: LocalBackendDeps,
	env: Record<string, string | undefined>,
): Promise<CaptureSession> {
	if (opts.signal.aborted) throw abortError(opts.signal);
	const createDriver =
		deps.createDriver === null
			? null
			: (deps.createDriver ?? createCdpPageDriver);
	if (!createDriver) throw captureUnavailableError();
	if (liveSessions.size > 0) throw busyError();
	// Reserved before the first await so two concurrent opens can't both pass the check above.
	const entry: LiveEntry = { session: null };
	liveSessions.add(entry);

	try {
		const discover =
			deps.discover ?? (() => discoverBrowserCached(nodeDiscoverDeps(env)));
		const found = discover();
		if ("error" in found) throw found.error;
		const homedir = deps.homedir ?? os.homedir();
		const tmpRoot = found.snap
			? path.join(homedir, ".cache", "figma-console-mcp", "html-import")
			: undefined;

		if (!swept) {
			swept = true;
			const sweep = deps.sweep ?? sweepStaleProfiles;
			await sweep({}).catch(() => 0);
			if (tmpRoot) await sweep({ tmpRoot }).catch(() => 0);
		}

		const warnings = opts.warnings ?? new WarningCollector();
		const launch = deps.launch ?? launchChrome;
		const launchOpts: LaunchChromeOptions = {
			executable: found.path,
			signal: opts.signal,
			timeoutMs: opts.limits.browserLaunchTimeoutMs,
			extraArgs: parseExtraArgs(env.FIGMA_HTML_IMPORT_BROWSER_ARGS),
			maxFrameBytes: opts.limits.cdpFrameMaxBytes,
			warnings,
		};
		if (tmpRoot) launchOpts.tmpRoot = tmpRoot;
		const chrome = await launch(launchOpts);

		try {
			if (opts.signal.aborted) throw abortError(opts.signal);
			const conn = chrome.connection;
			// Before any page exists: headless Chrome saves downloads to the person's own Downloads
			// folder, outside the throwaway profile (measured: an `<a download>` click, an attachment
			// response and a meta refresh to one each wrote a file there, scripts on or off).
			await denyDownloads(chrome, opts.signal);
			// Before the capture page exists, so no popup can ever run unwatched.
			await guardNewTargets(chrome, warnings, opts.signal);
			const { targetId, sessionId } = await openPageTarget(chrome, opts.signal);
			const driverOpts: DriverOptions = {
				mode: "local",
				backendKind: "local-chrome",
				policy: opts.policy,
				limits: opts.limits,
				warnings,
				protectedLocalPorts: opts.protectedLocalPorts,
				versionInfo: chrome.versionInfo,
				openChild: (childSessionId) => conn.pageSession(childSessionId),
				openUtilityPage: async (): Promise<UtilityPage> => {
					const util = await openPageTarget(chrome, opts.signal);
					return {
						cdp: conn.pageSession(util.sessionId),
						close: async () => {
							await conn
								.send(
									"Target.closeTarget",
									{ targetId: util.targetId },
									{ timeoutMs: CLOSE_TARGET_TIMEOUT_MS },
								)
								.catch(() => undefined);
						},
					};
				},
				closePageTarget: async () => {
					await conn
						.send(
							"Target.closeTarget",
							{ targetId },
							{ timeoutMs: CLOSE_TARGET_TIMEOUT_MS },
						)
						.catch(() => undefined);
				},
				extraClose: () => chrome.close(),
			};
			const session = guardSession(
				createDriver(conn.pageSession(sessionId), driverOpts),
				chrome,
				entry,
			);
			entry.session = session;
			return session;
		} catch (err) {
			await chrome.close().catch(() => undefined);
			if (opts.signal.aborted) throw abortError(opts.signal);
			if (isHtmlImportError(err)) throw err;
			throw new HtmlImportError(
				"BROWSER_LAUNCH_FAILED",
				"Chrome didn't start: it launched but couldn't open a page.",
			);
		}
	} catch (err) {
		liveSessions.delete(entry);
		throw err;
	}
}

export function createLocalCaptureBackend(
	deps: LocalBackendDeps = {},
): CaptureBackend {
	const env = deps.env ?? process.env;
	const checkFile = createFileRootsCheck(
		parseFileRoots(env.FIGMA_HTML_IMPORT_FILE_ROOTS),
	);
	const backend: CaptureBackend = {
		kind: "local-chrome",
		open: (opts) => openLocalSession(opts, deps, env),
	};
	return checkFile ? { ...backend, checkFile } : backend;
}
