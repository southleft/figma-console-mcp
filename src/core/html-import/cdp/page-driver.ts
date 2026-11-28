/**
 * CdpPageDriver: the CaptureSession every backend shares (spec §4.4). It drives one page target
 * over raw CDP (Local: our pipe connection; Cloud: a puppeteer CDPSession; attach: the person's own
 * Chrome), so Local and Cloud capture behave the same.
 *
 * Rules it keeps:
 * - Every in-page script is synchronous and runs in an isolated world; all waiting happens here,
 *   between evaluate calls, signal-aware (§4.4.0). That keeps pages with JavaScript disabled or
 *   hostile globals from hanging or corrupting a capture.
 * - Setup happens once, lazily, before the first navigation (the backend constructs the driver
 *   synchronously): interception, CSP bypass, guard script, auto-attach (§4.4.1).
 * - Anything that must never reach the person's own browser is gated on backendKind (attach mode):
 *   no certificate override, no CSP bypass, no guard script, no HTML fulfillment, no service-worker
 *   bypass.
 * - A WebSocket to a protected local port (the Desktop Bridge) ends the capture at once:
 *   the page target is closed and every pending and later call fails with BRIDGE_ACCESS_BLOCKED.
 * - Nothing here logs CDP params or results: they carry page content and URLs.
 */

import { anySignal, raceSignal, sleep } from "../async-util.js";
import { base64DecodedLength, base64ToBytes } from "../base64.js";
import {
	BLOB_SOURCE,
	BOT_CHECK_SOURCE,
	GUARD_SOURCE,
	PAGE_INFO_SOURCE,
	SELECTOR_PROBE_SOURCE,
	WAIT_PROBE_SOURCE,
} from "../collector.js";
import {
	abortError,
	browserClosedError,
	HtmlImportError,
	isHtmlImportError,
} from "../errors.js";
import type {
	ActionKey,
	BrowserVersionInfo,
	CaptureSession,
	CaptureStats,
	CascadeHintRequest,
	CascadeHints,
	DomSnapshotOptions,
	DomSnapshotSummary,
	DriverOptions,
	EvaluateOptions,
	InputEvent,
	LoadOptions,
	LoadResult,
	LoadTarget,
	PageCdp,
	UtilityPage,
	ViewportEmulation,
} from "../types.js";
import { isLoopbackHost, redactUrlForLog } from "../url-policy.js";
import { CdpError } from "./cdp-connection.js";
import { AUTO_ATTACH_PARAMS, ChildTargets } from "./child-targets.js";
import {
	collectCascadeHints,
	cascadeAvailable as probeCascade,
} from "./matched-styles.js";
import { NetworkTracker } from "./network-tracker.js";
import {
	blockAllRequests,
	FETCH_ENABLE_PARAMS,
	RequestGate,
} from "./request-policy.js";
import {
	parseSnapshot,
	type RawDomSnapshot,
	snapshotAllowed,
} from "./snapshot.js";

const SETUP_CALL_TIMEOUT_MS = 15_000;
const EMULATION_TIMEOUT_MS = 10_000;
const LIFECYCLE_POLL_MS = 25;
const SELECTOR_POLL_MS = 100;
const WAIT_PROBE_POLL_MS = 100;
/** Fonts and images get at most this long after load (spec §4.4.4). */
const FONT_IMAGE_WAIT_MS = 3_000;
const PROBE_EVAL_TIMEOUT_MS = 5_000;
const BLOB_TIMEOUT_MS = 5_000;
const SNAPSHOT_TIMEOUT_MS = 60_000;
const SCREENSHOT_TIMEOUT_MS = 60_000;
const RESOURCE_TIMEOUT_MS = 15_000;
/** Runtime.evaluate's own timeout stops the script; the CDP reply gets a little longer. */
const EVAL_REPLY_GRACE_MS = 2_000;
const IO_READ_CHUNK = 1024 * 1024;
const LIFECYCLE_LOADERS_KEPT = 16;
const RESPONSES_KEPT = 5_000;
const SHEETS_KEPT = 2_000;
const ISOLATED_WORLD = "fh-import";

/** Key → Input.dispatchKeyEvent fields (spec §4.4.7). */
const KEYS: Record<
	ActionKey,
	{ key: string; code: string; vk: number; text?: string }
> = {
	Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
	Escape: { key: "Escape", code: "Escape", vk: 27 },
	Tab: { key: "Tab", code: "Tab", vk: 9 },
	Space: { key: " ", code: "Space", vk: 32, text: " " },
	ArrowDown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
	ArrowUp: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
	ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
	ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
};

/**
 * Mobile emulation UA (spec §4.4.2): the browser's own UA with its platform section replaced by
 * an Android phone and the Mobile token added, HeadlessChrome kept (no disguise, §13.6), and the
 * complete client-hints metadata Chrome requires (a metadata object with only `mobile` is rejected,
 * verified exp 4).
 */
export function mobileUserAgent(info: BrowserVersionInfo): {
	userAgent: string;
	userAgentMetadata: {
		platform: string;
		platformVersion: string;
		architecture: string;
		model: string;
		mobile: boolean;
		brands: Array<{ brand: string; version: string }>;
	};
} {
	const ua = info.userAgent || "";
	let mobileUa = ua.replace(/\([^)]*\)/, "(Linux; Android 14; Pixel 8)");
	// Real phone UAs read "… Chrome/x Mobile Safari/y"; sites sniff for " Mobile".
	mobileUa = / Safari\//.test(mobileUa)
		? mobileUa.replace(/ Safari\//, " Mobile Safari/")
		: `${mobileUa} Mobile`;
	const major =
		/\/(\d+)\./.exec(info.product || "")?.[1] ??
		/Chrome\/(\d+)/.exec(ua)?.[1] ??
		"0";
	return {
		userAgent: mobileUa,
		userAgentMetadata: {
			platform: "Android",
			platformVersion: "14",
			architecture: "",
			model: "Pixel 8",
			mobile: true,
			brands: [
				{ brand: "Chromium", version: major },
				{ brand: "Not=A?Brand", version: "99" },
			],
		},
	};
}

/** NAVIGATION_FAILED with the spec's hints (§2.5). errorText is Chrome's net error name. */
export function navigationError(
	url: string,
	errorText: string,
	loopback: boolean,
): HtmlImportError {
	const origin = redactUrlForLog(url);
	let hint: string | undefined;
	if (/ERR_CONNECTION_REFUSED/.test(errorText))
		hint = "Is the dev server running on that port?";
	else if (/ERR_NAME_NOT_RESOLVED/.test(errorText))
		hint = "Check the host name.";
	else if (/ERR_CERT_/.test(errorText) && !loopback)
		hint = "The site's HTTPS certificate isn't valid.";
	else if (/ERR_BLOCKED_BY_CLIENT/.test(errorText))
		hint = "The import's URL policy blocked this address.";
	return new HtmlImportError(
		"NAVIGATION_FAILED",
		`Couldn't load ${origin}: ${errorText.slice(0, 120)}.`,
		hint,
	);
}

/** Decodes a data: URL (base64 or percent-encoded) within maxBytes; null when invalid or too large. */
export function decodeDataUrl(
	url: string,
	maxBytes: number,
): { bytes: Uint8Array; mimeType: string } | null {
	const comma = url.indexOf(",");
	if (!url.startsWith("data:") || comma < 0) return null;
	const meta = url.slice(5, comma);
	const data = url.slice(comma + 1);
	const isBase64 = /;base64$/i.test(meta);
	const mimeType = (meta.split(";")[0] || "text/plain").toLowerCase();
	if (isBase64) {
		const clean = data.replace(/\s+/g, "");
		if (base64DecodedLength(clean) > maxBytes) return null;
		try {
			return { bytes: base64ToBytes(clean), mimeType };
		} catch {
			return null;
		}
	}
	const out: number[] = [];
	const encoder = new TextEncoder();
	for (let i = 0; i < data.length; i++) {
		const ch = data.charCodeAt(i);
		if (
			ch === 37 /* % */ &&
			i + 2 < data.length &&
			/^[0-9a-f]{2}$/i.test(data.slice(i + 1, i + 3))
		) {
			out.push(Number.parseInt(data.slice(i + 1, i + 3), 16));
			i += 2;
		} else {
			for (const b of encoder.encode(data[i] as string)) out.push(b);
		}
		if (out.length > maxBytes) return null;
	}
	return { bytes: new Uint8Array(out), mimeType };
}

function hostOf(url: string): string {
	try {
		return new URL(url).hostname;
	} catch {
		return "";
	}
}

function originOf(url: string): string | null {
	try {
		const u = new URL(url);
		return u.origin === "null" ? null : u.origin;
	} catch {
		return null;
	}
}

/** A CDP failure on a session that went away means the browser (or tab) is gone. */
function mapCdpError(err: unknown): unknown {
	if (isHtmlImportError(err)) return err;
	if (err instanceof CdpError && err.sessionClosed) return browserClosedError();
	return err;
}

interface ResponseRecord {
	requestId: string;
	cdp: PageCdp;
	mimeType: string;
}

interface EvaluateReply {
	result?: { value?: unknown };
	exceptionDetails?: { text?: string; exception?: { description?: string } };
}

export class CdpPageDriver implements CaptureSession {
	readonly browserVersion: string;
	private setupPromise: Promise<void> | null = null;
	private mainFrameId: string | null = null;
	private pageOrigin: string | null = null;
	private isolatedContextId: number | null = null;
	private contextPromise: Promise<number> | null = null;
	private readonly lifecycle = new Map<string, Set<string>>();
	private readonly mainStatus = new Map<string, number>();
	private navigations = 0;
	private fatal: HtmlImportError | null = null;
	private readonly fatalController = new AbortController();
	private closing: Promise<void> | null = null;
	private readonly offs: Array<() => void> = [];
	private readonly gate: RequestGate;
	private readonly tracker: NetworkTracker;
	private readonly children: ChildTargets;
	private emulation: ViewportEmulation | null = null;
	private uaOverridden = false;
	private certIgnored = false;
	private navigatedOnce = false;
	private readonly responses = new Map<string, ResponseRecord>();
	/** requestId → the URL it was first requested at (before redirects), for `responses`. */
	private readonly firstUrls = new Map<string, string>();
	/** The main frame's committed URL (frameNavigated). */
	private mainUrl = "";
	/** A beforeunload dialog was answered since the last navigation started. */
	private beforeUnloadSeen = false;
	private dialogWarned = false;
	private readonly sheets = new Map<
		string,
		{
			styleSheetId: string;
			sourceURL?: string;
			isInline?: boolean;
			frameId?: string;
			length?: number;
		}
	>();
	private utility: Promise<UtilityPage> | null = null;
	/** The last snapshot's raw index → backend node id map, for the cascade-hint pass. */
	private lastBackendIds: ReadonlyMap<number, number> | null = null;
	private readonly networkEnableParams: object;
	private readonly guardSource: string | null;

	constructor(
		private readonly page: PageCdp,
		private readonly o: DriverOptions,
	) {
		this.browserVersion = o.versionInfo.product;
		this.networkEnableParams = {
			maxTotalBufferSize: 200_000_000,
			maxResourceBufferSize: o.limits.imageMaxBytes,
		};
		this.guardSource =
			o.backendKind === "local-attach"
				? null
				: GUARD_SOURCE(o.protectedLocalPorts, o.mode);
		this.gate = new RequestGate({
			policy: o.policy,
			limits: o.limits,
			warnings: o.warnings,
			backendKind: o.backendKind,
		});
		this.tracker = new NetworkTracker({
			protectedPorts: o.protectedLocalPorts,
			onProtectedSocket: () => this.failBridgeAccess(),
		});
		this.children = new ChildTargets({
			mode: o.mode,
			backendKind: o.backendKind,
			openChild: (id) => o.openChild(id),
			gate: this.gate,
			tracker: this.tracker,
			networkEnableParams: this.networkEnableParams,
			guardSource: this.guardSource,
			onSession: (cdp) => [this.watchResponses(cdp, false)],
			warnings: o.warnings,
		});
	}

	// ------------------------------------------------------------------------------------------
	// Setup (§4.4.1)
	// ------------------------------------------------------------------------------------------

	private get attachMode(): boolean {
		return this.o.backendKind === "local-attach";
	}

	private ensureSetup(): Promise<void> {
		this.assertUsable();
		this.setupPromise ??= this.runSetup();
		return raceSignal(this.setupPromise, this.fatalController.signal);
	}

	private async runSetup(): Promise<void> {
		const p = this.page;
		this.offs.push(
			p.on(
				"Page.lifecycleEvent",
				(e: { frameId?: string; loaderId?: string; name?: string }) => {
					if (!e?.loaderId || !e.name) return;
					if (this.mainFrameId && e.frameId !== this.mainFrameId) return;
					let set = this.lifecycle.get(e.loaderId);
					if (!set) {
						set = new Set();
						this.lifecycle.set(e.loaderId, set);
						if (this.lifecycle.size > LIFECYCLE_LOADERS_KEPT) {
							const oldest = this.lifecycle.keys().next().value;
							if (oldest !== undefined) this.lifecycle.delete(oldest);
						}
					}
					set.add(e.name);
				},
			),
			p.on(
				"Page.frameNavigated",
				(e: {
					frame?: {
						id?: string;
						parentId?: string;
						securityOrigin?: string;
						url?: string;
					};
				}) => {
					const f = e?.frame;
					if (!f || f.parentId) return;
					if (this.mainFrameId && f.id !== this.mainFrameId) return;
					this.mainUrl = f.url ?? "";
					this.navigations++;
					this.isolatedContextId = null;
					this.pageOrigin =
						f.securityOrigin && f.securityOrigin !== "null"
							? f.securityOrigin
							: originOf(f.url ?? "");
				},
			),
			p.on(
				"Runtime.executionContextDestroyed",
				(e: { executionContextId?: number }) => {
					if (
						e?.executionContextId !== undefined &&
						e.executionContextId === this.isolatedContextId
					)
						this.isolatedContextId = null;
				},
			),
			p.on("Runtime.executionContextsCleared", () => {
				this.isolatedContextId = null;
			}),
			p.on(
				"CSS.styleSheetAdded",
				(e: {
					header?: {
						styleSheetId: string;
						sourceURL?: string;
						isInline?: boolean;
						frameId?: string;
						length?: number;
					};
				}) => {
					const h = e?.header;
					if (!h?.styleSheetId || this.sheets.size >= SHEETS_KEPT) return;
					this.sheets.set(h.styleSheetId, h);
				},
			),
			// alert/confirm/prompt block DOMContentLoaded and every evaluate, and a beforeunload
			// dialog blocks the next viewport's navigation: dismissed at once (beforeunload is
			// accepted so the page can be left). Chrome sends iframes' dialogs to the page session.
			p.on("Page.javascriptDialogOpening", (e: { type?: string }) => {
				if (e?.type === "beforeunload") this.beforeUnloadSeen = true;
				if (!this.dialogWarned) {
					this.dialogWarned = true;
					this.o.warnings.add(
						"DIALOG_DISMISSED",
						"The page opened JavaScript dialogs (alert, confirm, prompt or leave-page); they were dismissed so the capture could go on.",
					);
				}
				p.send(
					"Page.handleJavaScriptDialog",
					{ accept: e?.type === "beforeunload" },
					SETUP_CALL_TIMEOUT_MS,
				).catch(() => undefined);
			}),
			this.watchResponses(p, true),
			...this.tracker.attach(p, "page"),
			this.gate.attach(p, true),
			...this.children.watch(p),
		);

		const send = (method: string, params?: object) =>
			p.send(method, params ?? {}, SETUP_CALL_TIMEOUT_MS);
		try {
			await send("Page.enable");
			await send("Runtime.enable");
			await send("Page.setLifecycleEventsEnabled", { enabled: true });
			// DOM/CSS only feed stylesheet headers and cascade hints; a capture works without them.
			await send("DOM.enable").catch(() => undefined);
			await send("CSS.enable").catch(() => undefined);
			await send("Network.enable", this.networkEnableParams);
			await send("Fetch.enable", FETCH_ENABLE_PARAMS);
			if (!this.attachMode) {
				// Verified exp 3: with a page CSP of style-src 'self', the freeze sheet doesn't apply
				// from any world unless the bypass is on.
				await send("Page.setBypassCSP", { enabled: true });
				await send("Network.setBypassServiceWorker", { bypass: true });
				await send("Page.addScriptToEvaluateOnNewDocument", {
					source: this.guardSource,
					runImmediately: true,
				});
			}
			await send("Target.setAutoAttach", AUTO_ATTACH_PARAMS);
			const tree = await send("Page.getFrameTree");
			const frame = (
				tree as {
					frameTree?: { frame?: { id?: string; securityOrigin?: string } };
				}
			)?.frameTree?.frame;
			this.mainFrameId = frame?.id ?? null;
			this.gate.mainFrameId = this.mainFrameId;
		} catch (err) {
			throw mapCdpError(err);
		}
	}

	private watchResponses(cdp: PageCdp, isPage: boolean): () => void {
		// A redirected request's response arrives under the final URL; the page (and its image
		// requests) know the first one. Recorded under both, so a redirected image resolves from its
		// buffered body without a fresh load (which couldn't re-check the redirect hops).
		const offRequest = cdp.on(
			"Network.requestWillBeSent",
			(e: {
				requestId?: string;
				request?: { url?: string };
				redirectResponse?: unknown;
			}) => {
				const url = e?.request?.url;
				if (!e?.requestId || !url || e.redirectResponse) return;
				if (this.firstUrls.size >= RESPONSES_KEPT) {
					const oldest = this.firstUrls.keys().next().value;
					if (oldest !== undefined) this.firstUrls.delete(oldest);
				}
				this.firstUrls.set(e.requestId, url);
			},
		);
		const offResponse = cdp.on(
			"Network.responseReceived",
			(e: {
				requestId?: string;
				loaderId?: string;
				frameId?: string;
				type?: string;
				response?: { url?: string; status?: number; mimeType?: string };
			}) => {
				const url = e?.response?.url;
				if (!e?.requestId || !url) return;
				if (
					isPage &&
					e.type === "Document" &&
					(!this.mainFrameId || e.frameId === this.mainFrameId)
				) {
					const status = e.response?.status;
					if (typeof status === "number")
						this.mainStatus.set(e.loaderId ?? e.requestId, status);
				}
				if (this.responses.size >= RESPONSES_KEPT) {
					const oldest = this.responses.keys().next().value;
					if (oldest !== undefined) this.responses.delete(oldest);
				}
				const record = {
					requestId: e.requestId,
					cdp,
					mimeType: e.response?.mimeType ?? "",
				};
				this.responses.delete(url);
				this.responses.set(url, record);
				const first = this.firstUrls.get(e.requestId);
				if (first && first !== url && !this.responses.has(first))
					this.responses.set(first, record);
			},
		);
		return () => {
			offRequest();
			offResponse();
		};
	}

	private failBridgeAccess(): void {
		if (this.fatal) return;
		this.fatal = new HtmlImportError(
			"BRIDGE_ACCESS_BLOCKED",
			"The page tried to connect to a protected local port (the Figma Console MCP bridge or its HTTP port), so the capture was stopped.",
		);
		this.fatalController.abort(this.fatal);
		void this.o.closePageTarget().catch(() => undefined);
	}

	private assertUsable(): void {
		if (this.fatal) throw this.fatal;
		if (this.closing) throw browserClosedError();
	}

	/** A promise that settles like `p`, or rejects as soon as the capture hits a fatal error. */
	private guard<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
		return raceSignal(
			p,
			signal
				? anySignal([signal, this.fatalController.signal])
				: this.fatalController.signal,
		);
	}

	private checkAbort(signal: AbortSignal): void {
		if (this.fatal) throw this.fatal;
		if (signal.aborted) throw abortError(signal);
	}

	// ------------------------------------------------------------------------------------------
	// Emulation (§4.4.2)
	// ------------------------------------------------------------------------------------------

	async emulate(v: ViewportEmulation): Promise<void> {
		await this.ensureSetup();
		const send = (method: string, params: object) =>
			this.guard(this.page.send(method, params, EMULATION_TIMEOUT_MS));
		try {
			await send("Emulation.setDeviceMetricsOverride", {
				width: v.width,
				height: v.height,
				deviceScaleFactor: v.deviceScaleFactor,
				mobile: v.mobile,
				screenWidth: v.width,
				screenHeight: v.height,
			});
			// maxTouchPoints is only valid (1–16) with touch on; Chrome rejects 0.
			await send(
				"Emulation.setTouchEmulationEnabled",
				v.mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false },
			);
			await send("Emulation.setEmulatedMedia", {
				media: "screen",
				features: [
					{ name: "prefers-color-scheme", value: v.colorScheme },
					{
						name: "prefers-reduced-motion",
						value: v.reducedMotion ? "reduce" : "no-preference",
					},
				],
			});
			if (v.mobile) {
				await send(
					"Emulation.setUserAgentOverride",
					mobileUserAgent(this.o.versionInfo),
				);
				this.uaOverridden = true;
			} else if (this.uaOverridden) {
				// An empty override restores the browser's own UA (verified on Chrome 158).
				await send("Emulation.setUserAgentOverride", { userAgent: "" });
				this.uaOverridden = false;
			}
			await send("Emulation.setScriptExecutionDisabled", {
				value: !v.javascript,
			});
		} catch (err) {
			throw mapCdpError(err);
		}
		this.emulation = v;
	}

	// ------------------------------------------------------------------------------------------
	// Load (§4.4.4)
	// ------------------------------------------------------------------------------------------

	async load(target: LoadTarget, o: LoadOptions): Promise<LoadResult> {
		await this.ensureSetup();
		this.lastBackendIds = null;
		const signal = anySignal([o.signal, this.fatalController.signal]);
		const started = Date.now();
		const deadline = started + o.timeoutMs;
		const remaining = () => Math.max(1, deadline - Date.now());
		const url = target.kind === "html" ? target.documentUrl : target.url;
		const loopback = target.kind !== "file" && isLoopbackHost(hostOf(url));
		try {
			// A fresh document per viewport: re-navigating to the same URL with a #fragment would be a
			// same-document navigation with no load events at all.
			if (this.navigatedOnce) {
				this.beforeUnloadSeen = false;
				await this.guard(
					this.page.send(
						"Page.navigate",
						{ url: "about:blank" },
						EMULATION_TIMEOUT_MS,
					),
					signal,
				);
				// After an accepted beforeunload dialog, the blank page commits after Page.navigate
				// replies; navigating on before it does gets that navigation aborted (ERR_ABORTED).
				if (this.beforeUnloadSeen) {
					const by = Date.now() + Math.min(5_000, remaining());
					while (this.mainUrl !== "about:blank" && Date.now() < by) {
						this.checkAbort(o.signal);
						await sleep(LIFECYCLE_POLL_MS, signal);
					}
				}
			}
			this.tracker.reset();
			this.gate.resetForLoad(target);
			this.responses.clear();
			this.firstUrls.clear();
			this.sheets.clear();
			if (this.o.backendKind === "local-chrome") {
				// Self-signed certificates are accepted only while the top-level host is loopback
				// (dev servers); never in attach mode or Cloud.
				if (loopback !== this.certIgnored) {
					await this.guard(
						this.page.send(
							"Security.setIgnoreCertificateErrors",
							{ ignore: loopback },
							EMULATION_TIMEOUT_MS,
						),
						signal,
					);
					this.certIgnored = loopback;
				}
			}
			this.checkAbort(o.signal);
			const nav = await this.guard(
				this.page.send<{ loaderId?: string; errorText?: string }>(
					"Page.navigate",
					{ url },
					remaining(),
				),
				signal,
			);
			this.navigatedOnce = true;
			if (nav?.errorText) throw navigationError(url, nav.errorText, loopback);
			const loaderId = nav?.loaderId ?? "";
			const dcl = await this.waitLifecycle(
				loaderId,
				"DOMContentLoaded",
				deadline,
				o.signal,
			);
			if (!dcl) {
				throw new HtmlImportError(
					"TIMEOUT",
					`The page didn't load within ${Math.round(o.timeoutMs / 1000)}s.`,
					"Raise timeoutMs, or use waitForSelector to wait for a specific element.",
				);
			}
			const loadFired = await this.waitLifecycle(
				loaderId,
				"load",
				deadline,
				o.signal,
			);
			const idle =
				loadFired &&
				(await this.waitLifecycle(
					loaderId,
					"networkAlmostIdle",
					deadline,
					o.signal,
				));
			const timedOut = !loadFired || !idle;
			if (timedOut) {
				this.o.warnings.add(
					"PAGE_LOAD_TIMEOUT",
					`The page hadn't finished loading after ${Math.round(o.timeoutMs / 1000)}s; it was captured as it was.`,
				);
			}
			const status = this.mainStatus.get(loaderId) ?? null;
			if (status !== null && status >= 400) {
				const authHint =
					status === 401 || status === 403
						? " This page may need sign-in; see attach mode."
						: "";
				this.o.warnings.add(
					"HTTP_STATUS",
					`The page answered HTTP ${status}; it was captured as it rendered.${authHint}`,
					{ example: String(status) },
				);
			}
			if (o.waitForSelector)
				await this.waitForSelector(o.waitForSelector, deadline, o.signal);
			await this.waitFontsAndImages(o.signal);
			if (o.settleMs > 0) await sleep(o.settleMs, signal);
			await this.botCheck();
			const info = await this.evaluate<{ href: string; title: string }>(
				PAGE_INFO_SOURCE(),
				{
					timeoutMs: PROBE_EVAL_TIMEOUT_MS,
					signal,
				},
			);
			return {
				finalUrl: info?.href ?? url,
				status,
				title: info?.title ?? "",
				domContentLoaded: true,
				loadFired,
				timedOut,
			};
		} catch (err) {
			if (this.fatal) throw this.fatal;
			throw mapCdpError(err);
		}
	}

	private async waitLifecycle(
		loaderId: string,
		name: string,
		deadline: number,
		signal: AbortSignal,
	): Promise<boolean> {
		for (;;) {
			this.checkAbort(signal);
			const set = this.lifecycle.get(loaderId);
			if (set?.has(name)) return true;
			if (Date.now() >= deadline) return false;
			await sleep(
				LIFECYCLE_POLL_MS,
				anySignal([signal, this.fatalController.signal]),
			);
		}
	}

	private async waitForSelector(
		selector: string,
		deadline: number,
		signal: AbortSignal,
	): Promise<void> {
		for (;;) {
			this.checkAbort(signal);
			const state = await this.evaluate<string>(
				SELECTOR_PROBE_SOURCE(selector),
				{
					timeoutMs: PROBE_EVAL_TIMEOUT_MS,
					signal,
				},
			);
			if (state === "found") return;
			if (state === "invalid") {
				throw new HtmlImportError(
					"SELECTOR_INVALID",
					`\`${selector}\` isn't a valid CSS selector.`,
				);
			}
			if (Date.now() >= deadline) {
				throw new HtmlImportError(
					"SELECTOR_NOT_FOUND",
					`No element matches \`${selector}\` at ${this.emulation?.width ?? 0}px.`,
				);
			}
			await sleep(
				SELECTOR_POLL_MS,
				anySignal([signal, this.fatalController.signal]),
			);
		}
	}

	private async waitFontsAndImages(signal: AbortSignal): Promise<void> {
		const until = Date.now() + FONT_IMAGE_WAIT_MS;
		let last: { fonts: string; pendingImages: number } | null = null;
		for (;;) {
			this.checkAbort(signal);
			last = await this.evaluate<{ fonts: string; pendingImages: number }>(
				WAIT_PROBE_SOURCE(),
				{
					timeoutMs: PROBE_EVAL_TIMEOUT_MS,
					signal,
				},
			);
			if (!last || (last.fonts === "loaded" && last.pendingImages === 0))
				return;
			if (Date.now() >= until) break;
			await sleep(
				WAIT_PROBE_POLL_MS,
				anySignal([signal, this.fatalController.signal]),
			);
		}
		if (last.fonts !== "loaded") {
			this.o.warnings.add(
				"FONTS_NOT_READY",
				"Web fonts were still loading after 3 s; some text may show fallback fonts.",
			);
		}
		if (last.pendingImages > 0) {
			this.o.warnings.add(
				"IMAGES_NOT_READY",
				`${last.pendingImages} image(s) were still loading after 3 s and may be missing.`,
			);
		}
	}

	private async botCheck(): Promise<void> {
		try {
			const r = await this.evaluate<{ challenge: boolean }>(
				BOT_CHECK_SOURCE(),
				{
					timeoutMs: PROBE_EVAL_TIMEOUT_MS,
				},
			);
			if (r?.challenge) {
				this.o.warnings.add(
					"BOT_CHALLENGE_DETECTED",
					"The site showed a bot check. It wasn't bypassed; the capture shows the check page. Capture a page you control or use attach mode.",
				);
			}
		} catch (_err) {
			if (this.fatal) throw this.fatal;
			// The check is advisory; a failure here doesn't fail the capture.
		}
	}

	// ------------------------------------------------------------------------------------------
	// Evaluation
	// ------------------------------------------------------------------------------------------

	private async isolatedContext(): Promise<number> {
		if (this.isolatedContextId !== null) return this.isolatedContextId;
		this.contextPromise ??= (async () => {
			try {
				const r = await this.page.send<{ executionContextId: number }>(
					"Page.createIsolatedWorld",
					// sic: "Univeral" is the protocol's spelling.
					{
						frameId: this.mainFrameId,
						worldName: ISOLATED_WORLD,
						grantUniveralAccess: false,
					},
					SETUP_CALL_TIMEOUT_MS,
				);
				this.isolatedContextId = r.executionContextId;
				return r.executionContextId;
			} finally {
				this.contextPromise = null;
			}
		})();
		return this.contextPromise;
	}

	async evaluate<T = unknown>(
		expression: string,
		o: EvaluateOptions,
	): Promise<T> {
		await this.ensureSetup();
		const world = o.world ?? "isolated";
		if (world === "isolated" && o.awaitPromise) {
			throw new Error(
				"Isolated-world capture scripts are synchronous (awaitPromise is main-world only).",
			);
		}
		const run = async (): Promise<EvaluateReply> => {
			const params: Record<string, unknown> = {
				expression,
				returnByValue: true,
				awaitPromise: o.awaitPromise === true,
				// Chrome terminates the script itself after this long (and the context stays usable).
				timeout: o.timeoutMs,
			};
			if (world === "isolated") params.contextId = await this.isolatedContext();
			return this.page.send<EvaluateReply>(
				"Runtime.evaluate",
				params,
				o.timeoutMs + EVAL_REPLY_GRACE_MS,
			);
		};
		let reply: EvaluateReply;
		try {
			try {
				reply = await this.guard(run(), o.signal);
			} catch (err) {
				// A navigation between creating the world and evaluating destroys the context; retry once.
				if (
					err instanceof CdpError &&
					/context/i.test(err.message) &&
					world === "isolated"
				) {
					this.isolatedContextId = null;
					reply = await this.guard(run(), o.signal);
				} else throw err;
			}
		} catch (err) {
			if (this.fatal) throw this.fatal;
			if (err instanceof CdpError && err.timedOut)
				throw this.scriptTimeout(o.timeoutMs);
			throw mapCdpError(err);
		}
		const exc = reply?.exceptionDetails;
		if (exc) {
			const text = String(exc.exception?.description ?? exc.text ?? "error");
			if (/Execution was terminated/i.test(text))
				throw this.scriptTimeout(o.timeoutMs);
			throw new Error(
				`In-page script failed: ${text.split("\n")[0]?.slice(0, 200) ?? "error"}`,
			);
		}
		return reply?.result?.value as T;
	}

	private scriptTimeout(timeoutMs: number): HtmlImportError {
		return new HtmlImportError(
			"TIMEOUT",
			`A capture script didn't finish within ${Math.round(timeoutMs / 1000)}s.`,
			"Lower maxLayers or capture a smaller area with selectors.",
		);
	}

	private utilityPage(): Promise<UtilityPage> {
		this.utility ??= (async () => {
			const util = await this.o.openUtilityPage();
			blockAllRequests(util.cdp);
			await util.cdp
				.send("Fetch.enable", FETCH_ENABLE_PARAMS, SETUP_CALL_TIMEOUT_MS)
				.catch(() => undefined);
			return util;
		})();
		return this.utility;
	}

	async evaluateInUtility<T = unknown>(
		expression: string,
		o: { timeoutMs: number },
	): Promise<T> {
		this.assertUsable();
		let reply: EvaluateReply;
		try {
			const util = await this.guard(this.utilityPage());
			reply = await this.guard(
				util.cdp.send<EvaluateReply>(
					"Runtime.evaluate",
					{
						expression,
						returnByValue: true,
						awaitPromise: true,
						timeout: o.timeoutMs,
					},
					o.timeoutMs + EVAL_REPLY_GRACE_MS,
				),
			);
		} catch (err) {
			if (this.fatal) throw this.fatal;
			if (err instanceof CdpError && err.timedOut)
				throw this.scriptTimeout(o.timeoutMs);
			throw mapCdpError(err);
		}
		const exc = reply?.exceptionDetails;
		if (exc) {
			const text = String(exc.exception?.description ?? exc.text ?? "error");
			throw new Error(
				`Utility page script failed: ${text.split("\n")[0]?.slice(0, 200) ?? "error"}`,
			);
		}
		return reply?.result?.value as T;
	}

	waitForNetworkIdle(o: {
		quietMs: number;
		maxMs: number;
		maxInflight: number;
	}): Promise<boolean> {
		this.assertUsable();
		return this.tracker.waitForIdle({
			...o,
			signal: this.fatalController.signal,
		});
	}

	// ------------------------------------------------------------------------------------------
	// Input (§4.4.7)
	// ------------------------------------------------------------------------------------------

	async dispatch(input: InputEvent): Promise<void> {
		await this.ensureSetup();
		const send = (method: string, params: object) =>
			this.guard(this.page.send(method, params, EMULATION_TIMEOUT_MS));
		try {
			switch (input.type) {
				case "mouseMove":
					await send("Input.dispatchMouseEvent", {
						type: "mouseMoved",
						x: input.x,
						y: input.y,
						button: "none",
					});
					return;
				case "click":
					await send("Input.dispatchMouseEvent", {
						type: "mouseMoved",
						x: input.x,
						y: input.y,
						button: "none",
					});
					await send("Input.dispatchMouseEvent", {
						type: "mousePressed",
						x: input.x,
						y: input.y,
						button: "left",
						buttons: 1,
						clickCount: 1,
					});
					await send("Input.dispatchMouseEvent", {
						type: "mouseReleased",
						x: input.x,
						y: input.y,
						button: "left",
						buttons: 0,
						clickCount: 1,
					});
					return;
				case "insertText":
					await send("Input.insertText", { text: input.text });
					return;
				case "key": {
					const k = KEYS[input.key];
					const base = {
						key: k.key,
						code: k.code,
						windowsVirtualKeyCode: k.vk,
						nativeVirtualKeyCode: k.vk,
					};
					await send(
						"Input.dispatchKeyEvent",
						k.text
							? {
									type: "keyDown",
									...base,
									text: k.text,
									unmodifiedText: k.text,
								}
							: { type: "rawKeyDown", ...base },
					);
					await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
					return;
				}
			}
		} catch (err) {
			if (this.fatal) throw this.fatal;
			throw mapCdpError(err);
		}
	}

	// ------------------------------------------------------------------------------------------
	// Resources (§4.4.8)
	// ------------------------------------------------------------------------------------------

	async getResource(
		url: string,
	): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
		this.assertUsable();
		const max = this.o.limits.imageMaxBytes;
		if (url.startsWith("data:")) return decodeDataUrl(url, max);
		if (url.startsWith("blob:")) return this.blobResource(url, max);
		const decode = (content: string, base64: boolean): Uint8Array | null => {
			if (base64) {
				if (base64DecodedLength(content) > max) return null;
				return base64ToBytes(content);
			}
			const bytes = new TextEncoder().encode(content);
			return bytes.length > max ? null : bytes;
		};
		const fromContent = async (frameId: string): Promise<Uint8Array | null> => {
			try {
				const r = await this.guard(
					this.page.send<{ content: string; base64Encoded: boolean }>(
						"Page.getResourceContent",
						{ frameId, url },
						RESOURCE_TIMEOUT_MS,
					),
				);
				return typeof r?.content === "string"
					? decode(r.content, r.base64Encoded)
					: null;
			} catch (_err) {
				if (this.fatal) throw this.fatal;
				return null;
			}
		};

		let mimeType = this.responses.get(url)?.mimeType ?? "";
		if (this.mainFrameId) {
			const bytes = await fromContent(this.mainFrameId);
			if (bytes) return { bytes, mimeType };
		}
		try {
			const tree = await this.guard(
				this.page.send<{ frameTree: ResourceFrameTree }>(
					"Page.getResourceTree",
					{},
					RESOURCE_TIMEOUT_MS,
				),
			);
			for (const hit of findResourceFrames(tree?.frameTree, url)) {
				if (hit.frameId === this.mainFrameId) continue;
				const bytes = await fromContent(hit.frameId);
				if (bytes) return { bytes, mimeType: mimeType || hit.mimeType };
			}
		} catch (_err) {
			if (this.fatal) throw this.fatal;
		}

		const resp = this.responses.get(url);
		if (resp) {
			try {
				const r = await this.guard(
					resp.cdp.send<{ body: string; base64Encoded: boolean }>(
						"Network.getResponseBody",
						{ requestId: resp.requestId },
						RESOURCE_TIMEOUT_MS,
					),
				);
				const bytes =
					typeof r?.body === "string" ? decode(r.body, r.base64Encoded) : null;
				if (bytes) return { bytes, mimeType: resp.mimeType };
			} catch (_err) {
				if (this.fatal) throw this.fatal;
			}
		}

		// Last resort: a fresh load. It bypasses Fetch interception and follows redirects without
		// reporting the hops, so only the first URL could be checked: a public URL that redirects
		// to a private address would get through. Cloud's SSRF guard must vet every hop, so Cloud
		// never takes this path (the image becomes a placeholder); Local's policy allows every
		// http(s) host anyway, so the policy and the request budget are applied here.
		if (this.o.mode === "cloud") return null;
		const verdict = await this.o.policy.checkSubresource(url);
		if (!verdict.allow) {
			this.gate.recordBlocked(url);
			return null;
		}
		if (!this.gate.take()) return null;
		try {
			const r = await this.guard(
				this.page.send<{
					resource?: {
						success?: boolean;
						stream?: string;
						headers?: Record<string, string>;
					};
				}>(
					"Network.loadNetworkResource",
					{
						frameId: this.mainFrameId,
						url,
						options: { disableCache: false, includeCredentials: false },
					},
					RESOURCE_TIMEOUT_MS,
				),
			);
			const res = r?.resource;
			if (!res?.success || !res.stream) return null;
			const headers = res.headers ?? {};
			const ct = Object.entries(headers).find(
				([k]) => k.toLowerCase() === "content-type",
			)?.[1];
			if (ct)
				mimeType = String(ct).split(";")[0]?.trim().toLowerCase() ?? mimeType;
			const bytes = await this.readStream(res.stream, max);
			return bytes ? { bytes, mimeType } : null;
		} catch (_err) {
			if (this.fatal) throw this.fatal;
			return null;
		}
	}

	private async readStream(
		handle: string,
		max: number,
	): Promise<Uint8Array | null> {
		const chunks: Uint8Array[] = [];
		let total = 0;
		try {
			for (;;) {
				const r = await this.guard(
					this.page.send<{
						data: string;
						base64Encoded?: boolean;
						eof: boolean;
					}>("IO.read", { handle, size: IO_READ_CHUNK }, RESOURCE_TIMEOUT_MS),
				);
				const chunk = r.base64Encoded
					? base64ToBytes(r.data ?? "")
					: new TextEncoder().encode(r.data ?? "");
				total += chunk.length;
				if (total > max) return null;
				chunks.push(chunk);
				if (r.eof) break;
			}
		} finally {
			await this.page
				.send("IO.close", { handle }, RESOURCE_TIMEOUT_MS)
				.catch(() => undefined);
		}
		const out = new Uint8Array(total);
		let at = 0;
		for (const c of chunks) {
			out.set(c, at);
			at += c.length;
		}
		return out;
	}

	private async blobResource(
		url: string,
		max: number,
	): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
		// Only page scripts create blob: URLs, and only the page's own world can read them.
		if (!this.emulation?.javascript) return null;
		try {
			const r = await this.evaluate<{
				b64?: string;
				type?: string;
				tooLarge?: boolean;
			} | null>(BLOB_SOURCE(url, max), {
				timeoutMs: BLOB_TIMEOUT_MS,
				world: "main",
				awaitPromise: true,
			});
			if (!r || r.tooLarge || typeof r.b64 !== "string") return null;
			return { bytes: base64ToBytes(r.b64), mimeType: r.type ?? "" };
		} catch (_err) {
			if (this.fatal) throw this.fatal;
			return null;
		}
	}

	// ------------------------------------------------------------------------------------------
	// DOM snapshot (§4.4.9), cascade hints (§4.4.10), sheets, screenshots
	// ------------------------------------------------------------------------------------------

	async domSnapshot(
		o?: DomSnapshotOptions,
	): Promise<DomSnapshotSummary | null> {
		this.assertUsable();
		if (!snapshotAllowed(this.o.limits, o)) return null;
		try {
			const snap = await this.guard(
				this.page.send<RawDomSnapshot>(
					"DOMSnapshot.captureSnapshot",
					{
						computedStyles: [],
						includePaintOrder: true,
						includeDOMRects: false,
					},
					SNAPSHOT_TIMEOUT_MS,
				),
			);
			const summary = parseSnapshot(snap);
			this.lastBackendIds = summary.backendNodeIds;
			return summary;
		} catch (_err) {
			if (this.fatal) throw this.fatal;
			// The normalizer falls back to its z-order heuristic and skips pseudo-elements.
			return null;
		}
	}

	async cascadeAvailable(): Promise<boolean> {
		this.assertUsable();
		const ok = await this.guard(probeCascade(this.page)).catch((err) => {
			if (this.fatal) throw this.fatal;
			throw err;
		});
		return ok;
	}

	/**
	 * Cascade var() hints from CSS.getMatchedStylesForNode (spec §4.4.10), one call per unique
	 * signature. Node ids come from the last snapshot's backend ids when it has them. A failure
	 * here never fails the capture: matching then works by value alone.
	 */
	async cascadeHints(
		reqs: CascadeHintRequest[],
		o: { maxNodes: number; maxMs: number },
	): Promise<CascadeHints> {
		this.assertUsable();
		try {
			return await this.guard(
				collectCascadeHints(this.page, reqs, {
					maxNodes: o.maxNodes,
					maxMs: o.maxMs,
					...(this.lastBackendIds
						? { backendNodeIds: this.lastBackendIds }
						: {}),
				}),
			);
		} catch (_err) {
			if (this.fatal) throw this.fatal;
			return { hints: new Map(), partial: true };
		}
	}

	async crossOriginSheets(): Promise<Array<{ href: string; text: string }>> {
		this.assertUsable();
		const out: Array<{ href: string; text: string }> = [];
		let total = 0;
		for (const h of [...this.sheets.values()]) {
			if (h.isInline || !h.sourceURL) continue;
			if (this.mainFrameId && h.frameId && h.frameId !== this.mainFrameId)
				continue;
			const origin = originOf(h.sourceURL);
			if (!origin || origin === this.pageOrigin) continue;
			if (
				typeof h.length === "number" &&
				total + h.length > this.o.limits.cssExtraSheetsMaxBytes
			)
				continue;
			try {
				const r = await this.guard(
					this.page.send<{ text: string }>(
						"CSS.getStyleSheetText",
						{ styleSheetId: h.styleSheetId },
						RESOURCE_TIMEOUT_MS,
					),
				);
				const text = typeof r?.text === "string" ? r.text : "";
				if (total + text.length > this.o.limits.cssExtraSheetsMaxBytes)
					continue;
				total += text.length;
				out.push({ href: h.sourceURL, text });
			} catch (_err) {
				if (this.fatal) throw this.fatal;
			}
		}
		return out;
	}

	async screenshot(
		clip: { x: number; y: number; width: number; height: number },
		scale: number,
	): Promise<Uint8Array> {
		this.assertUsable();
		try {
			const r = await this.guard(
				this.page.send<{ data: string }>(
					"Page.captureScreenshot",
					{
						format: "png",
						captureBeyondViewport: true,
						clip: { ...clip, scale },
					},
					SCREENSHOT_TIMEOUT_MS,
				),
			);
			return base64ToBytes(r.data);
		} catch (err) {
			if (this.fatal) throw this.fatal;
			throw mapCdpError(err);
		}
	}

	stats(): CaptureStats {
		return {
			requests: this.gate.totalRequests,
			blocked: this.gate.blocked,
			blockedExamples: [...this.gate.blockedExamples],
			childTargets: this.children.count,
			navigations: this.navigations,
		};
	}

	close(): Promise<void> {
		this.closing ??= (async () => {
			for (const off of this.offs.splice(0)) {
				try {
					off();
				} catch {
					// Unsubscribing can't fail meaningfully.
				}
			}
			await this.children.closeAll().catch(() => undefined);
			if (this.utility) {
				const util = await this.utility.catch(() => null);
				await util?.close().catch(() => undefined);
			}
			await this.page.detach().catch(() => undefined);
			await this.o.extraClose().catch(() => undefined);
		})();
		return this.closing;
	}
}

interface ResourceFrameTree {
	frame?: { id?: string };
	resources?: Array<{ url?: string; mimeType?: string }>;
	childFrames?: ResourceFrameTree[];
}

function findResourceFrames(
	tree: ResourceFrameTree | undefined,
	url: string,
): Array<{ frameId: string; mimeType: string }> {
	const out: Array<{ frameId: string; mimeType: string }> = [];
	const visit = (t: ResourceFrameTree | undefined, depth: number): void => {
		if (!t || depth > 8) return;
		const id = t.frame?.id;
		const hit = t.resources?.find((r) => r.url === url);
		if (id && hit) out.push({ frameId: id, mimeType: hit.mimeType ?? "" });
		for (const c of t.childFrames ?? []) visit(c, depth + 1);
	};
	visit(tree, 0);
	return out;
}

/** DriverFactory for the backends. */
export function createCdpPageDriver(
	page: PageCdp,
	o: DriverOptions,
): CaptureSession {
	return new CdpPageDriver(page, o);
}
