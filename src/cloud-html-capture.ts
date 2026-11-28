/**
 * Cloud Mode capture backend for figma_import_html (spec §4.3): Cloudflare Browser Rendering
 * through @cloudflare/puppeteer, driven over raw CDP (`page.createCDPSession()`) by the same
 * CdpPageDriver Local Mode uses, so both modes capture the same way.
 *
 * What only Cloud needs:
 * - SSRF guard: every host name the page loads is resolved over DNS-over-HTTPS and refused when
 *   any answer is a private, loopback, link-local or reserved address (the URL policy does the
 *   checking; this module supplies the resolver). Browser Rendering's egress is the backstop for
 *   what Fetch interception can't see (WebSocket, WebRTC) and for DNS rebinding.
 * - Cost control: a kill switch, a daily quota per signed-in user (KV, keyed by a hash of the
 *   token, never the token), and one import at a time per user in this isolate.
 * - One browser per call, closed when the session closes; a launch that finishes after we gave up
 *   is closed too, so no Browser Rendering session is left running.
 *
 * Worker-only: src/index.ts imports this; src/local.ts must never reach it
 * (@cloudflare/puppeteer is a dev dependency, tests/html-import/import-graph.test.ts).
 * Large imports need `limits.cpu_ms: 120000` in wrangler.jsonc (Workers default to 30 s of CPU).
 */

import puppeteer from "@cloudflare/puppeteer";
import { CdpError } from "./core/html-import/cdp/cdp-connection.js";
import { createCdpPageDriver } from "./core/html-import/cdp/page-driver.js";
import {
	abortError,
	busyError,
	HtmlImportError,
	isHtmlImportError,
} from "./core/html-import/errors.js";
import { sha256Hex } from "./core/html-import/hash.js";
import { redactUrlsInText } from "./core/html-import/redact.js";
import type {
	BrowserVersionInfo,
	CaptureBackend,
	CaptureOpenOptions,
	CaptureSession,
	DohResolver,
	DriverFactory,
	DriverOptions,
	PageCdp,
	UtilityPage,
} from "./core/html-import/types.js";
import {
	isInvalidTldHost,
	normalizeHostname,
} from "./core/html-import/url-policy.js";
import { WarningCollector } from "./core/html-import/warnings.js";

// ---------------------------------------------------------------------------------------------
// Environment and the puppeteer surface we use
// ---------------------------------------------------------------------------------------------

/** The part of Workers KV the quota uses (src/browser-manager.ts Env.OAUTH_TOKENS is one). */
export interface CloudKv {
	get(key: string): Promise<string | null>;
	put(
		key: string,
		value: string,
		options?: { expirationTtl?: number },
	): Promise<void>;
}

/**
 * The Worker bindings HTML import reads. Structural, so src/index.ts passes its `Env` as is;
 * HTML_IMPORT_CLOUD / HTML_IMPORT_DAILY_LIMIT are plain vars (wrangler.jsonc or the dashboard).
 */
export interface HtmlImportCloudEnv {
	/** Browser Rendering binding, handed to puppeteer.launch unchanged. */
	BROWSER: unknown;
	OAUTH_TOKENS: CloudKv;
	/** "off" turns HTML import off on this server. */
	HTML_IMPORT_CLOUD?: string;
	/** Imports per signed-in user per UTC day. Default 25. */
	HTML_IMPORT_DAILY_LIMIT?: string;
}

/** A puppeteer CDPSession, as far as the adapter uses it. */
export interface CloudCdpSession {
	send(method: string, params?: object): Promise<unknown>;
	on(event: string, handler: (params: unknown) => void): unknown;
	off(event: string, handler: (params: unknown) => void): unknown;
	detach(): Promise<void>;
	connection?():
		| { session(sessionId: string): CloudCdpSession | null }
		| undefined;
}

export interface CloudPage {
	createCDPSession(): Promise<CloudCdpSession>;
	close(): Promise<void>;
}

/** A puppeteer Target, as far as the popup guard uses it. */
export interface CloudTarget {
	type(): string;
	opener(): unknown;
	page(): Promise<CloudPage | null>;
}

export interface CloudBrowser {
	newPage(): Promise<CloudPage>;
	close(): Promise<void>;
	version(): Promise<string>;
	userAgent(): Promise<string>;
	/** puppeteer's EventEmitter ("targetcreated"); optional for test fakes. */
	on?(event: "targetcreated", handler: (t: CloudTarget) => void): unknown;
	off?(event: "targetcreated", handler: (t: CloudTarget) => void): unknown;
}

export type CloudLaunch = (
	endpoint: unknown,
	options: { keep_alive: number },
) => Promise<CloudBrowser>;

const defaultLaunch: CloudLaunch = (endpoint, options) =>
	puppeteer.launch(
		endpoint as Parameters<typeof puppeteer.launch>[0],
		options,
	) as unknown as Promise<CloudBrowser>;

// ---------------------------------------------------------------------------------------------
// CDP adapter: puppeteer CDPSession → PageCdp
// ---------------------------------------------------------------------------------------------

const DEFAULT_CDP_TIMEOUT_MS = 30_000;
const PAGE_OPEN_TIMEOUT_MS = 15_000;
const VERSION_TIMEOUT_MS = 5_000;

/**
 * puppeteer rejects with ProtocolError / TargetCloseError; the driver understands CdpError
 * (sessionClosed → BROWSER_CLOSED, timedOut → script timeout). Messages are redacted and capped:
 * a protocol error can quote the URL being loaded.
 */
function toCdpError(method: string, err: unknown): Error {
	if (isHtmlImportError(err) || err instanceof CdpError) return err;
	const e = (err ?? {}) as {
		message?: unknown;
		code?: unknown;
		name?: unknown;
	};
	const msg = typeof e.message === "string" ? e.message : String(err);
	const closed =
		e.name === "TargetCloseError" ||
		/target closed|session closed|connection closed|has been closed|detached/i.test(
			msg,
		);
	return new CdpError(
		method,
		`${method}: ${redactUrlsInText(msg).slice(0, 300)}`,
		{
			...(typeof e.code === "number" ? { code: e.code } : {}),
			...(closed ? { sessionClosed: true } : {}),
		},
	);
}

/** PageCdp over a puppeteer CDPSession (spec §4.3 step 2). */
export function adaptCdpSession(session: CloudCdpSession): PageCdp {
	return {
		send<T = unknown>(
			method: string,
			params?: object,
			timeoutMs?: number,
		): Promise<T> {
			const ms =
				timeoutMs && timeoutMs > 0 ? timeoutMs : DEFAULT_CDP_TIMEOUT_MS;
			return new Promise<T>((resolve, reject) => {
				const timer = setTimeout(
					() =>
						reject(
							new CdpError(method, `${method} timed out after ${ms}ms`, {
								timedOut: true,
							}),
						),
					ms,
				);
				let call: Promise<unknown>;
				try {
					call = session.send(method, params ?? {});
				} catch (err) {
					clearTimeout(timer);
					reject(toCdpError(method, err));
					return;
				}
				call.then(
					(v) => {
						clearTimeout(timer);
						resolve(v as T);
					},
					(err: unknown) => {
						clearTimeout(timer);
						reject(toCdpError(method, err));
					},
				);
			});
		},
		on(event: string, handler: (params: unknown) => void): () => void {
			// A throwing handler must not break puppeteer's event dispatch for everyone else.
			const wrapped = (p: unknown): void => {
				try {
					handler(p);
				} catch {
					// The driver's handlers never throw on purpose.
				}
			};
			session.on(event, wrapped);
			return () => {
				session.off(event, wrapped);
			};
		},
		async detach(): Promise<void> {
			await session.detach().catch(() => undefined);
		},
	};
}

/**
 * A child target puppeteer doesn't know: every call fails, so the child is never resumed and stays
 * paused before its first request. That fails closed: an iframe or worker we can't police never
 * loads anything.
 */
function unreachableChild(sessionId: string): PageCdp {
	return {
		send: (method: string) =>
			Promise.reject(
				new CdpError(
					method,
					`${method}: child session ${sessionId} unavailable`,
					{
						sessionClosed: true,
					},
				),
			),
		on: () => () => undefined,
		detach: async () => undefined,
	};
}

function withTimeout<T>(
	p: Promise<T>,
	ms: number,
	signal: AbortSignal,
	onTimeout: () => Error,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			reject(onTimeout());
		}, ms);
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(abortError(signal));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		p.then(
			(v) => {
				clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
				resolve(v);
			},
			(e: unknown) => {
				clearTimeout(timer);
				signal.removeEventListener("abort", onAbort);
				reject(e);
			},
		);
	});
}

function launchError(err: unknown, timeoutMs: number): HtmlImportError {
	if (isHtmlImportError(err)) return err;
	const msg = err instanceof Error ? err.message : String(err);
	if (/concurren|too many|rate.?limit|limit.*(reached|exceeded)|429/i.test(msg))
		return new HtmlImportError(
			"BUSY",
			"Cloud browser limit reached; try again shortly.",
		);
	if (msg === "__timeout__")
		return new HtmlImportError(
			"BROWSER_LAUNCH_FAILED",
			`The cloud browser didn't start within ${Math.round(timeoutMs / 1000)}s.`,
		);
	const why = redactUrlsInText(msg).replace(/\s+/g, " ").trim().slice(0, 200);
	return new HtmlImportError(
		"BROWSER_LAUNCH_FAILED",
		`The cloud browser didn't start: ${why || "unknown error"}.`,
	);
}

async function versionInfoOf(
	browser: CloudBrowser,
	cdp: PageCdp,
): Promise<BrowserVersionInfo> {
	const [product, userAgent] = await Promise.all([
		browser.version().catch(() => ""),
		browser.userAgent().catch(() => ""),
	]);
	if (product && userAgent)
		return {
			protocolVersion: "",
			product,
			revision: "",
			userAgent,
			jsVersion: "",
		};
	try {
		const v = await cdp.send<Partial<BrowserVersionInfo>>(
			"Browser.getVersion",
			{},
			VERSION_TIMEOUT_MS,
		);
		return {
			protocolVersion: String(v?.protocolVersion ?? ""),
			product: String(v?.product ?? product),
			revision: String(v?.revision ?? ""),
			userAgent: String(v?.userAgent ?? userAgent),
			jsVersion: String(v?.jsVersion ?? ""),
		};
	} catch {
		// Mobile emulation then keeps a generic UA; the capture itself doesn't depend on it.
		return {
			protocolVersion: "",
			product,
			revision: "",
			userAgent,
			jsVersion: "",
		};
	}
}

/** Delegates to the driver, but whatever its close() does, the browser session is closed. */
function withTeardown(
	inner: CaptureSession,
	teardown: () => Promise<void>,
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
				}
			})();
			return closing;
		},
	};
}

// ---------------------------------------------------------------------------------------------
// DNS over HTTPS (spec §4.3)
// ---------------------------------------------------------------------------------------------

export const DOH_ENDPOINT = "https://cloudflare-dns.com/dns-query";
const DOH_TIMEOUT_MS = 3_000;
const DOH_REPLY_MAX_CHARS = 64 * 1024;
const DOH_CNAME_HOPS_MAX = 4;
const DOH_CACHE_MAX = 64;

export interface DohResolverOptions {
	fetch?: (
		url: string,
		init: { headers: Record<string, string>; signal: AbortSignal },
	) => Promise<{
		ok: boolean;
		status: number;
		text(): Promise<string>;
	}>;
	endpoint?: string;
	timeoutMs?: number;
}

interface DohAnswer {
	addresses: string[];
	cnames: string[];
}

/**
 * Resolves A and AAAA records over DoH (JSON API) and returns every address in the answers. An
 * empty list means the name doesn't exist (NXDOMAIN) or has no addresses; anything we can't read
 * throws, and the URL policy fails closed on a throw (DNS_UNVERIFIED / blocked request). A CNAME
 * chain without addresses in the same reply is followed with a new query, at most 4 hops.
 * `.invalid` names are never looked up.
 */
export function createDohResolver(o: DohResolverOptions = {}): DohResolver {
	const doFetch =
		o.fetch ??
		((
			url: string,
			init: { headers: Record<string, string>; signal: AbortSignal },
		) => globalThis.fetch(url, init));
	const endpoint = o.endpoint ?? DOH_ENDPOINT;
	const timeoutMs = o.timeoutMs ?? DOH_TIMEOUT_MS;
	const cache = new Map<string, Promise<string[]>>();

	async function query(name: string, type: "A" | "AAAA"): Promise<DohAnswer> {
		const ctl = new AbortController();
		const timer = setTimeout(() => ctl.abort(), timeoutMs);
		try {
			const res = await doFetch(
				`${endpoint}?name=${encodeURIComponent(name)}&type=${type}`,
				{ headers: { accept: "application/dns-json" }, signal: ctl.signal },
			);
			if (!res.ok) throw new Error(`DoH answered HTTP ${res.status}`);
			const text = await res.text();
			if (text.length > DOH_REPLY_MAX_CHARS)
				throw new Error("DoH reply too large");
			const body = JSON.parse(text) as {
				Status?: unknown;
				Answer?: Array<{ type?: unknown; data?: unknown }>;
			};
			// NXDOMAIN: the name doesn't exist. Any other non-zero status (SERVFAIL, REFUSED…) is
			// an answer we can't trust.
			if (body.Status === 3) return { addresses: [], cnames: [] };
			if (body.Status !== 0) throw new Error("DoH lookup failed");
			const out: DohAnswer = { addresses: [], cnames: [] };
			for (const a of Array.isArray(body.Answer) ? body.Answer : []) {
				if (typeof a?.data !== "string") continue;
				if (a.type === 1 || a.type === 28) out.addresses.push(a.data.trim());
				else if (a.type === 5)
					out.cnames.push(normalizeHostname(a.data.trim()));
			}
			return out;
		} finally {
			clearTimeout(timer);
		}
	}

	async function resolve(host: string): Promise<string[]> {
		let name = host;
		for (let hop = 0; hop <= DOH_CNAME_HOPS_MAX; hop++) {
			const [a, aaaa] = await Promise.all([
				query(name, "A"),
				query(name, "AAAA"),
			]);
			// Every address in the replies is vetted, whichever name it belongs to: extra
			// addresses can only make the check stricter.
			const addresses = [...new Set([...a.addresses, ...aaaa.addresses])];
			if (addresses.length) return addresses;
			const next =
				a.cnames[a.cnames.length - 1] ?? aaaa.cnames[aaaa.cnames.length - 1];
			if (!next || next === name) return [];
			name = next;
		}
		throw new Error("DoH CNAME chain too long");
	}

	return (host: string) => {
		const h = normalizeHostname(host);
		if (!h || h.length > 253 || isInvalidTldHost(h)) return Promise.resolve([]);
		const hit = cache.get(h);
		if (hit) return hit;
		const p = resolve(h);
		if (cache.size < DOH_CACHE_MAX) cache.set(h, p);
		// A failed lookup isn't cached: the policy already fails closed for this capture.
		p.catch(() => cache.delete(h));
		return p;
	};
}

// ---------------------------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------------------------

export interface CloudCaptureOptions {
	resolveHost?: DohResolver;
	/** Tests: a fake puppeteer. */
	launch?: CloudLaunch;
	/** Tests: the driver over the page's CDP session (default CdpPageDriver). */
	createDriver?: DriverFactory;
}

async function openCloudSession(
	env: HtmlImportCloudEnv,
	opts: CaptureOpenOptions,
	o: CloudCaptureOptions,
): Promise<CaptureSession> {
	const { signal, limits } = opts;
	if (signal.aborted) throw abortError(signal);
	const launch = o.launch ?? defaultLaunch;
	const warnings = opts.warnings ?? new WarningCollector();
	const launching = launch(env.BROWSER, {
		keep_alive: limits.cloudKeepAliveMs,
	});
	let browser: CloudBrowser;
	try {
		browser = await withTimeout(
			launching,
			limits.browserLaunchTimeoutMs,
			signal,
			() => new Error("__timeout__"),
		);
	} catch (err) {
		// A launch that completes after we gave up would hold a Browser Rendering session.
		launching.then(
			(b) => b.close().catch(() => undefined),
			() => undefined,
		);
		if (signal.aborted) throw abortError(signal);
		throw launchError(err, limits.browserLaunchTimeoutMs);
	}

	const pages: CloudPage[] = [];
	// Popups (window.open, target=_blank after a click action) load outside the capture page's
	// Fetch interception, so its URL policy and request budget don't see them. Closed as soon as
	// puppeteer reports them; unlike Local (paused before they run), this is best effort, with
	// Browser Rendering's egress as the backstop.
	const onTarget = (t: CloudTarget): void => {
		try {
			if (t.type() !== "page" || !t.opener()) return;
			warnings.add(
				"POPUP_BLOCKED",
				"The page opened a new window or tab during the capture; it was closed.",
			);
			t.page()
				.then((pg) => pg?.close())
				.catch(() => undefined);
		} catch {
			// A target that went away needs no closing.
		}
	};
	browser.on?.("targetcreated", onTarget);
	let tornDown = false;
	const teardown = async (): Promise<void> => {
		if (tornDown) return;
		tornDown = true;
		try {
			browser.off?.("targetcreated", onTarget);
		} catch {
			// Nothing to unsubscribe.
		}
		await Promise.allSettled(pages.map((p) => p.close()));
		await browser.close().catch(() => undefined);
	};
	const step = <T>(p: Promise<T>): Promise<T> =>
		withTimeout(
			p,
			PAGE_OPEN_TIMEOUT_MS,
			signal,
			() => new Error("__timeout__"),
		);
	try {
		const page = await step(browser.newPage());
		pages.push(page);
		const session = await step(page.createCDPSession());
		const cdp = adaptCdpSession(session);
		const versionInfo = await versionInfoOf(browser, cdp);
		let unreachable = 0;
		const driverOpts: DriverOptions = {
			mode: "cloud",
			backendKind: "cloud-browser-rendering",
			policy: opts.policy,
			limits,
			warnings,
			protectedLocalPorts: opts.protectedLocalPorts,
			versionInfo,
			// Flattened child sessions of our own auto-attach (spec §4.3 step 2; VERIFY live).
			openChild: (childId) => {
				const child = session.connection?.()?.session(childId);
				if (child) return adaptCdpSession(child);
				if (unreachable++ === 0)
					warnings.add(
						"CHILD_TARGET_BLOCKED",
						"An embedded frame or worker couldn't be inspected in the cloud browser, so it was left unloaded.",
					);
				return unreachableChild(childId);
			},
			openUtilityPage: async (): Promise<UtilityPage> => {
				const util = await step(browser.newPage());
				pages.push(util);
				const utilSession = await step(util.createCDPSession());
				return {
					cdp: adaptCdpSession(utilSession),
					close: async () => {
						await utilSession.detach().catch(() => undefined);
						await util.close().catch(() => undefined);
					},
				};
			},
			closePageTarget: async () => {
				await page.close().catch(() => undefined);
			},
			extraClose: teardown,
		};
		const createDriver = o.createDriver ?? createCdpPageDriver;
		return withTeardown(createDriver(cdp, driverOpts), teardown);
	} catch (err) {
		await teardown();
		if (signal.aborted) throw abortError(signal);
		if (isHtmlImportError(err)) throw err;
		throw new HtmlImportError(
			"BROWSER_LAUNCH_FAILED",
			"The cloud browser started but couldn't open a page.",
		);
	}
}

/**
 * The Browser Rendering backend (spec §4.3). One per call: src/index.ts passes
 * `getCaptureBackend: () => createCloudCaptureBackend(env)`.
 */
export function createCloudCaptureBackend(
	env: HtmlImportCloudEnv,
	o: CloudCaptureOptions = {},
): CaptureBackend {
	return {
		kind: "cloud-browser-rendering",
		resolveHost: o.resolveHost ?? createDohResolver(),
		open: (opts) => openCloudSession(env, opts, o),
	};
}

// ---------------------------------------------------------------------------------------------
// Quota (spec §4.3)
// ---------------------------------------------------------------------------------------------

const DEFAULT_DAILY_LIMIT = 25;
const DAILY_LIMIT_MAX = 1_000_000;
/** Two days: the key outlives its UTC day wherever the request runs. */
const QUOTA_TTL_SECONDS = 172_800;

// Module scope (integration D8): one isolate serves many requests and Durable Objects.
const activeImports = new Set<string>();

/** Test-only. */
export function resetCloudHtmlImportForTests(): void {
	activeImports.clear();
}

function dailyLimit(raw: string | undefined): number {
	if (raw === undefined || raw.trim() === "") return DEFAULT_DAILY_LIMIT;
	const n = Number(raw);
	// A typo falls back to the default rather than to "unlimited".
	if (!Number.isFinite(n) || n < 0) return DEFAULT_DAILY_LIMIT;
	return Math.min(DAILY_LIMIT_MAX, Math.floor(n));
}

function quotaUnavailable(): HtmlImportError {
	return new HtmlImportError(
		"BUSY",
		"Couldn't check the daily HTML import limit; try again shortly.",
	);
}

/**
 * Takes one import from the signed-in user's daily quota and marks them busy in this isolate.
 * Called after a good probe (so a failed probe never uses up an import), right before the browser
 * launches. Resolves the release function; throws CLOUD_IMPORT_DISABLED, CLOUD_AUTH_REQUIRED,
 * BUSY or QUOTA_EXCEEDED. KV is eventually consistent, so this is best-effort cost control.
 */
export async function acquireCloudImportSlot(
	env: HtmlImportCloudEnv,
	token: string | undefined,
	o: { now?: () => number } = {},
): Promise<() => void> {
	if ((env.HTML_IMPORT_CLOUD ?? "").trim().toLowerCase() === "off")
		throw new HtmlImportError(
			"CLOUD_IMPORT_DISABLED",
			"HTML import is turned off on this server.",
		);
	// The deprecated server-wide FIGMA_ACCESS_TOKEN fallback has no per-user identity, so there is
	// no bucket to charge; there's no shared or anonymous one.
	if (typeof token !== "string" || token.length === 0)
		throw new HtmlImportError(
			"CLOUD_AUTH_REQUIRED",
			"HTML import in Cloud Mode needs a per-user sign-in (OAuth or a personal access token).",
		);
	const id = (await sha256Hex(new TextEncoder().encode(token))).slice(0, 16);
	if (activeImports.has(id)) throw busyError();
	activeImports.add(id);
	let released = false;
	const release = (): void => {
		if (released) return;
		released = true;
		activeImports.delete(id);
	};
	try {
		const limit = dailyLimit(env.HTML_IMPORT_DAILY_LIMIT);
		const day = new Date((o.now ?? Date.now)()).toISOString().slice(0, 10);
		const key = `htmlimport:${id}:${day}`;
		let raw: string | null;
		try {
			raw = await env.OAUTH_TOKENS.get(key);
		} catch {
			throw quotaUnavailable();
		}
		const used = Math.max(0, Math.floor(Number(raw ?? 0)) || 0);
		if (used >= limit)
			throw new HtmlImportError(
				"QUOTA_EXCEEDED",
				`Daily HTML import limit reached (${limit}). Try tomorrow or use Local Mode.`,
			);
		try {
			await env.OAUTH_TOKENS.put(key, String(used + 1), {
				expirationTtl: QUOTA_TTL_SECONDS,
			});
		} catch {
			throw quotaUnavailable();
		}
		return release;
	} catch (err) {
		release();
		throw err;
	}
}
