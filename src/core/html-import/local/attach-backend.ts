/**
 * Attach mode (spec §4.2.6): capture a signed-in page in the person's own Chrome, which they
 * started with --remote-debugging-port on a separate profile and pointed us at with
 * FIGMA_HTML_IMPORT_CDP_URL. Opt-in by that env var; the pipeline also asks for confirmation before
 * opening anything (confirm_attach_<origin>).
 *
 * What it never does in the person's browser:
 * - touch other tabs or close the browser: it opens one background tab (plus a second one for
 *   transcoding, when needed) and closes exactly those;
 * - send the commands that would change their session's security (certificate override, CSP
 *   bypass, guard script, HTML fulfillment, service-worker bypass): the page driver gates those on
 *   backendKind "local-attach" (tested in page-driver.test.ts);
 * - click, type or press unless FIGMA_HTML_IMPORT_CDP_ALLOW_ACTIONS=1 (they would act in their
 *   real signed-in session).
 *
 * Only loopback DevTools addresses are accepted: a remote debugging endpoint would hand the
 * capture (and our commands) to another machine.
 *
 * Node-only (ws); imported only by src/local.ts.
 */

import type { Transport } from "../cdp/cdp-connection.js";
import { CdpConnection } from "../cdp/cdp-connection.js";
import { createCdpPageDriver } from "../cdp/page-driver.js";
import {
	abortError,
	busyError,
	captureUnavailableError,
	HtmlImportError,
	isHtmlImportError,
} from "../errors.js";
import type {
	BrowserVersionInfo,
	CaptureBackend,
	CaptureOpenOptions,
	CaptureSession,
	DriverFactory,
	DriverOptions,
	UtilityPage,
} from "../types.js";
import { isLoopbackHost } from "../url-policy.js";
import { WarningCollector } from "../warnings.js";
import {
	ATTACH_SETUP_HINT,
	connectWsTransport,
	type WsTransportOptions,
} from "./ws-transport.js";

const VERSION_FETCH_TIMEOUT_MS = 5_000;
const VERSION_REPLY_MAX_CHARS = 64 * 1024;
const HANDSHAKE_TIMEOUT_MS = 5_000;
const CALL_TIMEOUT_MS = 10_000;
const CLOSE_TARGET_TIMEOUT_MS = 2_000;

type FetchLike = (
	url: string,
	init: { signal: AbortSignal; redirect: "error" },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface AttachBackendDeps {
	env?: Record<string, string | undefined>;
	/** /json/version lookup (default: global fetch). */
	fetch?: FetchLike;
	/** Tests: the transport to the browser endpoint. */
	connect?: (url: string, o: WsTransportOptions) => Promise<Transport>;
	/** Default CdpPageDriver; `null` answers CAPTURE_UNAVAILABLE before connecting. */
	createDriver?: DriverFactory | null;
}

export type CdpEndpoint = { kind: "http"; url: URL } | { kind: "ws"; url: URL };

function invalid(message: string): HtmlImportError {
	return new HtmlImportError("INVALID_INPUT", message, ATTACH_SETUP_HINT);
}

/**
 * FIGMA_HTML_IMPORT_CDP_URL: `http://127.0.0.1:9222` (the /json/version endpoint names the browser
 * socket) or a `ws://127.0.0.1:…/devtools/browser/…` URL. Loopback hosts only, no credentials.
 */
export function parseCdpEndpoint(raw: string | undefined): CdpEndpoint {
	const text = (raw ?? "").trim();
	if (!text)
		throw invalid(
			"Attach mode needs FIGMA_HTML_IMPORT_CDP_URL, e.g. http://127.0.0.1:9222.",
		);
	let u: URL;
	try {
		u = new URL(text);
	} catch {
		throw invalid(
			"FIGMA_HTML_IMPORT_CDP_URL isn't a valid URL (e.g. http://127.0.0.1:9222).",
		);
	}
	if (u.username || u.password)
		throw invalid(
			"FIGMA_HTML_IMPORT_CDP_URL can't contain a username or password.",
		);
	if (!isLoopbackHost(u.hostname))
		throw invalid(
			"FIGMA_HTML_IMPORT_CDP_URL must point at this computer (127.0.0.1, ::1 or localhost); remote DevTools endpoints aren't accepted.",
		);
	if (u.protocol === "http:" || u.protocol === "https:")
		return { kind: "http", url: u };
	if (u.protocol === "ws:" || u.protocol === "wss:")
		return { kind: "ws", url: u };
	throw invalid("FIGMA_HTML_IMPORT_CDP_URL must be an http:// or ws:// URL.");
}

/** Truthy values of FIGMA_HTML_IMPORT_CDP_ALLOW_ACTIONS. */
export function attachActionsAllowed(
	env: Record<string, string | undefined>,
): boolean {
	return /^(1|true|yes)$/i.test(
		(env.FIGMA_HTML_IMPORT_CDP_ALLOW_ACTIONS ?? "").trim(),
	);
}

/** The browser WebSocket URL: as given, or from /json/version (whose answer must be loopback too). */
async function browserSocketUrl(
	ep: CdpEndpoint,
	fetchFn: FetchLike,
	signal: AbortSignal,
): Promise<string> {
	if (ep.kind === "ws") return ep.url.href;
	const versionUrl = new URL("/json/version", ep.url.origin).href;
	const ctl = new AbortController();
	const timer = setTimeout(() => ctl.abort(), VERSION_FETCH_TIMEOUT_MS);
	const onAbort = () => ctl.abort();
	signal.addEventListener("abort", onAbort, { once: true });
	let body: { webSocketDebuggerUrl?: unknown };
	try {
		const res = await fetchFn(versionUrl, {
			signal: ctl.signal,
			redirect: "error",
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const text = await res.text();
		if (text.length > VERSION_REPLY_MAX_CHARS)
			throw new Error("reply too large");
		body = JSON.parse(text) as { webSocketDebuggerUrl?: unknown };
	} catch {
		if (signal.aborted) throw abortError(signal);
		throw new HtmlImportError(
			"BROWSER_LAUNCH_FAILED",
			`Couldn't reach Chrome's DevTools at ${ep.url.origin} (FIGMA_HTML_IMPORT_CDP_URL).`,
			ATTACH_SETUP_HINT,
		);
	} finally {
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
	}
	const ws =
		typeof body.webSocketDebuggerUrl === "string"
			? body.webSocketDebuggerUrl
			: "";
	let wsUrl: URL;
	try {
		wsUrl = new URL(ws);
	} catch {
		throw new HtmlImportError(
			"BROWSER_LAUNCH_FAILED",
			`Chrome at ${ep.url.origin} didn't report a DevTools socket.`,
			ATTACH_SETUP_HINT,
		);
	}
	if (
		!/^wss?:$/.test(wsUrl.protocol) ||
		!isLoopbackHost(wsUrl.hostname) ||
		wsUrl.username
	)
		throw invalid(
			"The DevTools endpoint reported a socket that isn't on this computer.",
		);
	return wsUrl.href;
}

interface LiveEntry {
	session: CaptureSession | null;
}

// Module scope (integration D8): registerTools() can run once per HTTP request.
const liveSessions = new Set<LiveEntry>();

/** Closes every attach-mode tab this process opened (server shutdown). Never throws. */
export async function closeAllAttachCaptures(): Promise<void> {
	const sessions = [...liveSessions]
		.map((e) => e.session)
		.filter((s): s is CaptureSession => s !== null);
	await Promise.allSettled(sessions.map((s) => s.close()));
}

/** Test-only. */
export function resetAttachBackendForTests(): void {
	liveSessions.clear();
}

/** Delegates to the driver; whatever its close() does, our tabs close and the socket is dropped. */
function guardSession(
	inner: CaptureSession,
	teardown: () => Promise<void>,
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
					// close() never throws; the teardown below still runs.
				} finally {
					await teardown().catch(() => undefined);
					liveSessions.delete(entry);
				}
			})();
			return closing;
		},
	};
}

async function openAttachSession(
	opts: CaptureOpenOptions,
	deps: AttachBackendDeps,
	env: Record<string, string | undefined>,
): Promise<CaptureSession> {
	const { signal, limits } = opts;
	if (signal.aborted) throw abortError(signal);
	const createDriver =
		deps.createDriver === null
			? null
			: (deps.createDriver ?? createCdpPageDriver);
	if (!createDriver) throw captureUnavailableError();
	const endpoint = parseCdpEndpoint(env.FIGMA_HTML_IMPORT_CDP_URL);
	if (liveSessions.size > 0) throw busyError();
	const entry: LiveEntry = { session: null };
	liveSessions.add(entry);
	try {
		const fetchFn: FetchLike =
			deps.fetch ?? ((url, init) => globalThis.fetch(url, init));
		const wsUrl = await browserSocketUrl(endpoint, fetchFn, signal);
		const connect = deps.connect ?? connectWsTransport;
		const transport = await connect(wsUrl, {
			maxPayload: limits.cdpFrameMaxBytes,
			handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
			signal,
		});
		const conn = new CdpConnection(transport, {
			defaultTimeoutMs: CALL_TIMEOUT_MS,
		});
		const tabs: string[] = [];
		let tornDown = false;
		const teardown = async (): Promise<void> => {
			if (tornDown) return;
			tornDown = true;
			// Only the tabs we opened; never Browser.close: it's the person's browser.
			await Promise.allSettled(
				tabs.map((targetId) =>
					conn.send(
						"Target.closeTarget",
						{ targetId },
						{ timeoutMs: CLOSE_TARGET_TIMEOUT_MS },
					),
				),
			);
			conn.close();
		};
		const openTab = async (): Promise<{
			targetId: string;
			sessionId: string;
		}> => {
			const { targetId } = await conn.send<{ targetId: string }>(
				"Target.createTarget",
				{ url: "about:blank", background: true },
				{ timeoutMs: CALL_TIMEOUT_MS, signal },
			);
			tabs.push(targetId);
			const { sessionId } = await conn.send<{ sessionId: string }>(
				"Target.attachToTarget",
				{ targetId, flatten: true },
				{ timeoutMs: CALL_TIMEOUT_MS, signal },
			);
			return { targetId, sessionId };
		};
		try {
			const v = await conn.send<Partial<BrowserVersionInfo>>(
				"Browser.getVersion",
				{},
				{ timeoutMs: CALL_TIMEOUT_MS, signal },
			);
			const versionInfo: BrowserVersionInfo = {
				protocolVersion: String(v?.protocolVersion ?? ""),
				product: String(v?.product ?? ""),
				revision: String(v?.revision ?? ""),
				userAgent: String(v?.userAgent ?? ""),
				jsVersion: String(v?.jsVersion ?? ""),
			};
			const page = await openTab();
			const driverOpts: DriverOptions = {
				mode: "local",
				backendKind: "local-attach",
				policy: opts.policy,
				limits,
				warnings: opts.warnings ?? new WarningCollector(),
				protectedLocalPorts: opts.protectedLocalPorts,
				versionInfo,
				openChild: (childId) => conn.pageSession(childId),
				openUtilityPage: async (): Promise<UtilityPage> => {
					const util = await openTab();
					return {
						cdp: conn.pageSession(util.sessionId),
						close: async () => {
							const i = tabs.indexOf(util.targetId);
							if (i >= 0) tabs.splice(i, 1);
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
							{ targetId: page.targetId },
							{ timeoutMs: CLOSE_TARGET_TIMEOUT_MS },
						)
						.catch(() => undefined);
				},
				extraClose: teardown,
			};
			const session = guardSession(
				createDriver(conn.pageSession(page.sessionId), driverOpts),
				teardown,
				entry,
			);
			entry.session = session;
			return session;
		} catch (err) {
			await teardown();
			if (signal.aborted) throw abortError(signal);
			if (isHtmlImportError(err)) throw err;
			throw new HtmlImportError(
				"BROWSER_LAUNCH_FAILED",
				"Connected to Chrome, but couldn't open a background tab for the capture.",
				ATTACH_SETUP_HINT,
			);
		}
	} catch (err) {
		liveSessions.delete(entry);
		throw err;
	}
}

/**
 * The attach backend (spec §4.2.6). src/local.ts picks it only when FIGMA_HTML_IMPORT_CDP_URL is
 * set and the target is a URL; html and file targets always use the throwaway Chrome.
 */
export function createAttachCaptureBackend(
	deps: AttachBackendDeps = {},
): CaptureBackend {
	const env = deps.env ?? process.env;
	return {
		kind: "local-attach",
		allowStateChangingActions: attachActionsAllowed(env),
		open: (opts) => openAttachSession(opts, deps, env),
	};
}
