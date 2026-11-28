/**
 * CdpPageDriver over a scripted fake PageCdp (html.md §4.4): setup order, emulation, interception,
 * child targets, the bridge-port watcher, load and its waits, isolated-world evaluation, resources,
 * snapshots and teardown. Real-Chrome behavior was checked separately with scratch scripts (see the
 * H2 report).
 */
import { captureViewport } from "../../src/core/html-import/capture-viewport";
import { CdpError } from "../../src/core/html-import/cdp/cdp-connection";
import {
	CdpPageDriver,
	createCdpPageDriver,
	decodeDataUrl,
	mobileUserAgent,
	navigationError,
} from "../../src/core/html-import/cdp/page-driver";
import { HtmlImportError } from "../../src/core/html-import/errors";
import {
	DEFAULT_DOCUMENT_URL,
	LIMITS,
} from "../../src/core/html-import/limits";
import type {
	BackendKind,
	BrowserVersionInfo,
	ImportMode,
	LoadTarget,
	ModeLimits,
	UrlPolicy,
} from "../../src/core/html-import/types";
import { createUrlPolicy } from "../../src/core/html-import/url-policy";
import { WarningCollector } from "../../src/core/html-import/warnings";
import { FakeCdp, flush } from "./fake-cdp";

// biome-ignore lint/suspicious/noExplicitAny: CDP params are untyped JSON.
type Any = any;

const VERSION: BrowserVersionInfo = {
	protocolVersion: "1.3",
	product: "Chrome/158.0.8127.88",
	revision: "@abc",
	userAgent:
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36",
	jsVersion: "15.8",
};

const ATTACH_FORBIDDEN = [
	"Security.setIgnoreCertificateErrors",
	"Page.setBypassCSP",
	"Page.addScriptToEvaluateOnNewDocument",
	"Fetch.fulfillRequest",
	"Network.setBypassServiceWorker",
];

interface HarnessOptions {
	mode?: ImportMode;
	backendKind?: BackendKind;
	policy?: UrlPolicy;
	limits?: ModeLimits;
	ports?: number[];
	/** Lifecycle events the fake page fires after a navigation. */
	lifecycle?: string[];
	status?: number;
	navError?: string;
	evaluate?: (expression: string, params: Any) => unknown;
}

function harness(o: HarnessOptions = {}) {
	const page = new FakeCdp("page");
	const children = new Map<string, FakeCdp>();
	const util = new FakeCdp("util");
	const utilClose = jest.fn(async () => undefined);
	const closePageTarget = jest.fn(async () => undefined);
	const extraClose = jest.fn(async () => undefined);
	const openUtilityPage = jest.fn(async () => ({
		cdp: util,
		close: utilClose,
	}));
	const warnings = new WarningCollector();
	const mode = o.mode ?? "local";
	let navCount = 0;
	let worlds = 0;
	let currentUrl = "about:blank";

	page.responders["Page.getFrameTree"] = () => ({
		frameTree: { frame: { id: "MAIN" } },
	});
	page.responders["Page.createIsolatedWorld"] = () => ({
		executionContextId: 100 + ++worlds,
	});
	page.responders["Page.navigate"] = (p: { url: string }) => {
		currentUrl = p.url;
		if (p.url === "about:blank")
			return { frameId: "MAIN", loaderId: `blank${navCount}` };
		const loaderId = `L${++navCount}`;
		if (o.navError) return { frameId: "MAIN", loaderId, errorText: o.navError };
		setImmediate(() => {
			// Like Chrome: the document request pauses first, then the lifecycle unfolds.
			page.emit("Fetch.requestPaused", {
				requestId: `nav${navCount}`,
				request: { url: p.url },
				resourceType: "Document",
				frameId: "MAIN",
			});
			page.emit("Network.responseReceived", {
				requestId: loaderId,
				loaderId,
				frameId: "MAIN",
				type: "Document",
				response: {
					url: p.url,
					status: o.status ?? 200,
					mimeType: "text/html",
				},
			});
			let origin = "null";
			try {
				origin = new URL(p.url).origin;
			} catch {
				// keep "null"
			}
			page.emit("Page.frameNavigated", {
				frame: { id: "MAIN", url: p.url, securityOrigin: origin },
			});
			for (const name of o.lifecycle ?? [
				"DOMContentLoaded",
				"load",
				"networkAlmostIdle",
			]) {
				page.emit("Page.lifecycleEvent", { frameId: "MAIN", loaderId, name });
			}
		});
		return { frameId: "MAIN", loaderId };
	};
	page.responders["Runtime.evaluate"] = (p: Any) => {
		const custom = o.evaluate?.(p.expression, p);
		if (custom !== undefined) return custom;
		const e = String(p.expression);
		let value: unknown = null;
		if (e.includes("pageInfoMain"))
			value = {
				href: currentUrl,
				title: "Fixture",
				isSecureContext: currentUrl.startsWith("https:"),
			};
		else if (e.includes("waitProbeMain"))
			value = { fonts: "loaded", pendingImages: 0 };
		else if (e.includes("botCheckMain")) value = { challenge: false };
		else if (e.includes("selectorProbeMain")) value = "found";
		return { result: { value } };
	};
	page.responders["Page.captureScreenshot"] = () => ({ data: "iVBORw0KGgo=" });

	const driver = new CdpPageDriver(page, {
		mode,
		backendKind:
			o.backendKind ??
			(mode === "cloud" ? "cloud-browser-rendering" : "local-chrome"),
		policy: o.policy ?? createUrlPolicy({ mode }),
		limits: o.limits ?? LIMITS[mode],
		warnings,
		protectedLocalPorts: o.ports ?? (mode === "local" ? [9223, 9224] : []),
		versionInfo: VERSION,
		openChild: (id) => {
			let c = children.get(id);
			if (!c) {
				c = new FakeCdp(id);
				children.set(id, c);
			}
			return c;
		},
		openUtilityPage,
		closePageTarget,
		extraClose,
	});
	return {
		page,
		children,
		util,
		utilClose,
		driver,
		warnings,
		closePageTarget,
		extraClose,
		openUtilityPage,
	};
}

const signal = () => new AbortController().signal;
const loadOpts = (
	over: Partial<{
		timeoutMs: number;
		settleMs: number;
		waitForSelector: string;
	}> = {},
) => ({
	timeoutMs: 5_000,
	settleMs: 0,
	signal: signal(),
	...over,
});
const htmlTarget = (html = "<p>hi</p>"): LoadTarget => ({
	kind: "html",
	html,
	documentUrl: DEFAULT_DOCUMENT_URL,
});
const desktop = {
	width: 1440,
	height: 900,
	deviceScaleFactor: 1,
	mobile: false,
	colorScheme: "light" as const,
	reducedMotion: true,
	javascript: true,
};
const phone = {
	width: 390,
	height: 844,
	deviceScaleFactor: 2,
	mobile: true,
	colorScheme: "dark" as const,
	reducedMotion: false,
	javascript: false,
};

async function errorOf(p: Promise<unknown>): Promise<HtmlImportError> {
	const e = await p.then(
		() => null,
		(err: unknown) => err,
	);
	if (!(e instanceof HtmlImportError))
		throw new Error(`expected HtmlImportError, got ${String(e)}`);
	return e;
}

describe("setup (§4.4.1)", () => {
	it("enables domains with buffer sizes and installs CSP bypass, guard and SW bypass before navigating", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		await h.driver.load(
			{ kind: "url", url: "https://example.com/" },
			loadOpts(),
		);
		const net = h.page.callsOf("Network.enable")[0];
		expect(net).toEqual({
			maxTotalBufferSize: 200_000_000,
			maxResourceBufferSize: LIMITS.local.imageMaxBytes,
		});
		expect(h.page.callsOf("Fetch.enable")[0]).toEqual({
			patterns: [{ urlPattern: "*", requestStage: "Request" }],
		});
		const nav = h.page.indexOf("Page.navigate");
		for (const m of [
			"Page.setBypassCSP",
			"Network.setBypassServiceWorker",
			"Page.addScriptToEvaluateOnNewDocument",
			"Target.setAutoAttach",
			"Fetch.enable",
		]) {
			expect({
				m,
				before: h.page.indexOf(m) >= 0 && h.page.indexOf(m) < nav,
			}).toEqual({ m, before: true });
		}
		const guard = h.page.callsOf("Page.addScriptToEvaluateOnNewDocument")[0];
		expect(guard.runImmediately).toBe(true);
		expect(guard.source).toContain("guardMain");
		expect(guard.source).toContain("9224");
		expect(h.page.callsOf("Target.setAutoAttach")[0]).toEqual({
			autoAttach: true,
			waitForDebuggerOnStart: true,
			flatten: true,
		});
		expect(h.page.callsOf("Page.setLifecycleEventsEnabled")[0]).toEqual({
			enabled: true,
		});
	});

	it("attach mode never sends cert overrides, CSP bypass, guard, HTML fulfillment or SW bypass", async () => {
		const h = harness({ backendKind: "local-attach" });
		await h.driver.emulate(desktop);
		await h.driver.load(
			{ kind: "url", url: "http://localhost:3000/" },
			loadOpts(),
		);
		await h.driver.load(htmlTarget(), loadOpts());
		h.page.emit("Target.attachedToTarget", {
			sessionId: "C1",
			targetInfo: { type: "iframe", targetId: "T1" },
		});
		await flush(8);
		const all = [
			...h.page.methods(),
			...[...h.children.values()].flatMap((c) => c.methods()),
		];
		for (const m of ATTACH_FORBIDDEN)
			expect({ m, sent: all.includes(m) }).toEqual({ m, sent: false });
		// Interception still runs in our own tab (request budget).
		expect(all).toContain("Fetch.enable");
	});

	it("is created synchronously and sets up once, lazily", async () => {
		const h = harness();
		expect(h.page.calls).toEqual([]);
		await Promise.all([h.driver.emulate(desktop), h.driver.emulate(desktop)]);
		expect(h.page.callsOf("Page.enable").length).toBe(1);
		expect(
			createCdpPageDriver(new FakeCdp("x"), {
				mode: "local",
				backendKind: "local-chrome",
				policy: createUrlPolicy({ mode: "local" }),
				limits: LIMITS.local,
				warnings: new WarningCollector(),
				protectedLocalPorts: [],
				versionInfo: VERSION,
				openChild: () => new FakeCdp("c"),
				openUtilityPage: async () => ({
					cdp: new FakeCdp("u"),
					close: async () => undefined,
				}),
				closePageTarget: async () => undefined,
				extraClose: async () => undefined,
			}).browserVersion,
		).toBe("Chrome/158.0.8127.88");
	});
});

describe("emulation (§4.4.2)", () => {
	it("emulates the phone before navigating: metrics, touch, media, full UA metadata, JS off", async () => {
		const h = harness();
		await h.driver.emulate(phone);
		await h.driver.load(htmlTarget(), loadOpts());
		expect(h.page.indexOf("Emulation.setScriptExecutionDisabled")).toBeLessThan(
			h.page.indexOf("Page.navigate"),
		);
		expect(h.page.callsOf("Emulation.setDeviceMetricsOverride")[0]).toEqual({
			width: 390,
			height: 844,
			deviceScaleFactor: 2,
			mobile: true,
			screenWidth: 390,
			screenHeight: 844,
		});
		expect(h.page.callsOf("Emulation.setTouchEmulationEnabled")[0]).toEqual({
			enabled: true,
			maxTouchPoints: 5,
		});
		expect(h.page.callsOf("Emulation.setEmulatedMedia")[0]).toEqual({
			media: "screen",
			features: [
				{ name: "prefers-color-scheme", value: "dark" },
				{ name: "prefers-reduced-motion", value: "no-preference" },
			],
		});
		const ua = h.page.callsOf("Emulation.setUserAgentOverride")[0];
		expect(ua.userAgent).toBe(
			"Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Mobile Safari/537.36",
		);
		expect(ua.userAgentMetadata).toEqual({
			platform: "Android",
			platformVersion: "14",
			architecture: "",
			model: "Pixel 8",
			mobile: true,
			brands: [
				{ brand: "Chromium", version: "158" },
				{ brand: "Not=A?Brand", version: "99" },
			],
		});
		expect(h.page.callsOf("Emulation.setScriptExecutionDisabled")[0]).toEqual({
			value: true,
		});
	});

	it("goes back to the browser's own UA and no touch for a desktop viewport after a phone", async () => {
		const h = harness();
		await h.driver.emulate(phone);
		await h.driver.emulate(desktop);
		expect(h.page.callsOf("Emulation.setTouchEmulationEnabled")[1]).toEqual({
			enabled: false,
		});
		expect(h.page.callsOf("Emulation.setUserAgentOverride")[1]).toEqual({
			userAgent: "",
		});
		expect(h.page.callsOf("Emulation.setScriptExecutionDisabled")[1]).toEqual({
			value: false,
		});
		// A desktop viewport first never overrides the UA.
		const fresh = harness();
		await fresh.driver.emulate(desktop);
		expect(fresh.page.callsOf("Emulation.setUserAgentOverride")).toEqual([]);
	});

	it("mobileUserAgent appends Mobile when the UA has no Safari token", () => {
		expect(
			mobileUserAgent({
				...VERSION,
				userAgent: "Foo (X11) Bar",
				product: "HeadlessChrome/120.0.1",
			}).userAgent,
		).toBe("Foo (Linux; Android 14; Pixel 8) Bar Mobile");
	});
});

describe("request policy (§4.4.3)", () => {
	it("fulfills only the first main-frame Document request of an html load, at the synthetic origin", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		await h.driver.load(htmlTarget("<h1>héllo</h1>"), loadOpts());
		const fulfilled = h.page.callsOf("Fetch.fulfillRequest");
		expect(fulfilled.length).toBe(1);
		expect(h.page.callsOf("Page.navigate").at(-1).url).toBe(
			"https://html-import.invalid/",
		);
		expect(Buffer.from(fulfilled[0].body, "base64").toString("utf8")).toBe(
			"<h1>héllo</h1>",
		);
		expect(fulfilled[0].responseHeaders).toEqual([
			{ name: "Content-Type", value: "text/html; charset=utf-8" },
		]);
		// A later request for the same document is never fulfilled with the HTML again.
		h.page.emit("Fetch.requestPaused", {
			requestId: "again",
			request: { url: DEFAULT_DOCUMENT_URL },
			resourceType: "Other",
			frameId: "MAIN",
		});
		await flush();
		expect(h.page.callsOf("Fetch.fulfillRequest").length).toBe(1);
		expect(h.page.callsOf("Fetch.failRequest").at(-1)).toEqual({
			requestId: "again",
			errorReason: "NameNotResolved",
		});
	});

	it.each([
		["no trailing slash", "http://127.0.0.1:4000", "http://127.0.0.1:4000/"],
		["a mixed-case host", "https://Example.com/", "https://example.com/"],
		["dot segments", "https://example.com/a/../b/", "https://example.com/b/"],
	])("fulfills the provided HTML when baseUrl has %s (Chrome pauses the canonical URL)", async (_l, documentUrl, paused) => {
		const h = harness();
		await h.driver.emulate(desktop);
		const nav = h.page.responders["Page.navigate"] as (p: { url: string }) => unknown;
		// Like Chrome: the paused request carries the canonical form of the navigated URL.
		h.page.responders["Page.navigate"] = (p: { url: string }) =>
			nav({ url: p.url === "about:blank" ? p.url : paused });
		await h.driver.load({ kind: "html", html: "<title>PROVIDED</title>", documentUrl }, loadOpts());
		const fulfilled = h.page.callsOf("Fetch.fulfillRequest");
		expect(fulfilled.length).toBe(1);
		expect(Buffer.from(fulfilled[0].body, "base64").toString("utf8")).toBe("<title>PROVIDED</title>");
		expect(h.page.callsOf("Fetch.continueRequest")).toEqual([]);
	});

	it("fails *.invalid subresources at once without DNS and counts relative URLs (not the favicon)", async () => {
		const resolveHost = jest.fn(async () => ["93.184.216.34"]);
		const h = harness({
			mode: "cloud",
			policy: createUrlPolicy({ mode: "cloud", resolveHost }),
		});
		await h.driver.emulate(desktop);
		await h.driver.load(htmlTarget(), loadOpts());
		h.page.emit("Fetch.requestPaused", {
			requestId: "r1",
			request: { url: "https://html-import.invalid/img/logo.png" },
			resourceType: "Image",
			frameId: "MAIN",
		});
		h.page.emit("Fetch.requestPaused", {
			requestId: "r2",
			request: { url: "https://html-import.invalid/favicon.ico" },
			resourceType: "Other",
			frameId: "MAIN",
		});
		await flush();
		expect(h.page.callsOf("Fetch.failRequest")).toEqual(
			expect.arrayContaining([
				{ requestId: "r1", errorReason: "NameNotResolved" },
				{ requestId: "r2", errorReason: "NameNotResolved" },
			]),
		);
		expect(resolveHost).not.toHaveBeenCalled();
		const w = h.warnings
			.list()
			.find((x) => x.code === "RELATIVE_URL_UNRESOLVED");
		expect(w).toMatchObject({ count: 1, examples: ["/img/logo.png"] });
	});

	it("Cloud blocks private addresses, including a redirect hop to the metadata IP, and counts them", async () => {
		const resolveHost = jest.fn(async (host: string) =>
			host === "evil.example" ? ["10.0.0.5"] : ["93.184.216.34"],
		);
		const h = harness({
			mode: "cloud",
			policy: createUrlPolicy({ mode: "cloud", resolveHost }),
		});
		await h.driver.emulate(desktop);
		await h.driver.load(
			{ kind: "url", url: "https://example.com/" },
			loadOpts(),
		);
		// The 302 target arrives as its own paused request.
		h.page.emit("Fetch.requestPaused", {
			requestId: "hop",
			request: { url: "http://169.254.169.254/latest/meta-data" },
			resourceType: "Image",
			frameId: "MAIN",
		});
		h.page.emit("Fetch.requestPaused", {
			requestId: "dns",
			request: { url: "https://evil.example/a.png" },
			resourceType: "Image",
			frameId: "MAIN",
		});
		h.page.emit("Fetch.requestPaused", {
			requestId: "ok",
			request: { url: "https://cdn.example.org/a.png" },
			resourceType: "Image",
			frameId: "MAIN",
		});
		await flush(8);
		const fails = h.page.callsOf("Fetch.failRequest");
		expect(fails).toEqual(
			expect.arrayContaining([
				{ requestId: "hop", errorReason: "BlockedByClient" },
				{ requestId: "dns", errorReason: "BlockedByClient" },
			]),
		);
		expect(
			h.page.callsOf("Fetch.continueRequest").map((p) => p.requestId),
		).toEqual(expect.arrayContaining(["nav1", "ok"]));
		const stats = h.driver.stats();
		expect(stats.blocked).toBe(2);
		expect(stats.blockedExamples).toEqual([
			"http://169.254.169.254",
			"https://evil.example",
		]);
	});

	it("shares one request budget across the page and child sessions, per viewport", async () => {
		const h = harness({ limits: { ...LIMITS.local, requestBudget: 2 } });
		await h.driver.emulate(desktop);
		await h.driver.load(
			{ kind: "url", url: "https://example.com/" },
			loadOpts(),
		);
		h.page.emit("Target.attachedToTarget", {
			sessionId: "C1",
			targetInfo: { type: "iframe", targetId: "T1" },
		});
		await flush(8);
		const child = h.children.get("C1") as FakeCdp;
		child.emit("Fetch.requestPaused", {
			requestId: "c1",
			request: { url: "https://frame.example/a.js" },
			resourceType: "Script",
			frameId: "F2",
		});
		await flush();
		h.page.emit("Fetch.requestPaused", {
			requestId: "p2",
			request: { url: "https://example.com/b.css" },
			resourceType: "Stylesheet",
			frameId: "MAIN",
		});
		await flush();
		expect(child.callsOf("Fetch.continueRequest")).toEqual([
			{ requestId: "c1" },
		]);
		expect(h.page.callsOf("Fetch.failRequest")).toEqual([
			{ requestId: "p2", errorReason: "BlockedByClient" },
		]);
		expect(h.warnings.has("REQUEST_BUDGET_EXCEEDED")).toBe(true);
		// The next viewport starts with a fresh budget.
		await h.driver.load(
			{ kind: "url", url: "https://example.com/" },
			loadOpts(),
		);
		expect(h.page.callsOf("Fetch.continueRequest").at(-1)).toEqual({
			requestId: "nav2",
		});
	});
});

describe("child targets (§4.4.1 step 4)", () => {
	it("an iframe child gets Fetch, Network, the guard and auto-attach before it resumes", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		h.page.emit("Target.attachedToTarget", {
			sessionId: "C1",
			targetInfo: { type: "iframe", targetId: "T1" },
			waitingForDebugger: true,
		});
		await flush(8);
		const c = h.children.get("C1") as FakeCdp;
		expect(c.methods()).toEqual([
			"Fetch.enable",
			"Network.enable",
			"Page.enable",
			"Page.addScriptToEvaluateOnNewDocument",
			"Target.setAutoAttach",
			"Runtime.runIfWaitingForDebugger",
		]);
		expect(h.driver.stats().childTargets).toBe(1);
	});

	it("Cloud polices an iframe child's requests with the same policy", async () => {
		const h = harness({
			mode: "cloud",
			policy: createUrlPolicy({
				mode: "cloud",
				resolveHost: async () => ["93.184.216.34"],
			}),
		});
		await h.driver.emulate(desktop);
		h.page.emit("Target.attachedToTarget", {
			sessionId: "C1",
			targetInfo: { type: "iframe", targetId: "T1" },
		});
		await flush(8);
		const c = h.children.get("C1") as FakeCdp;
		c.emit("Fetch.requestPaused", {
			requestId: "x",
			request: { url: "http://192.168.1.1/admin" },
			resourceType: "Document",
			frameId: "F2",
		});
		await flush();
		expect(c.callsOf("Fetch.failRequest")).toEqual([
			{ requestId: "x", errorReason: "BlockedByClient" },
		]);
	});

	it("a worker gets Network (for the watcher) and the guard while paused, then resumes, without Fetch", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		h.page.emit("Target.attachedToTarget", {
			sessionId: "W1",
			targetInfo: { type: "worker", targetId: "TW" },
		});
		await flush(8);
		const w = h.children.get("W1") as FakeCdp;
		expect(w.methods()).toEqual([
			"Network.enable",
			"Runtime.evaluate",
			"Runtime.runIfWaitingForDebugger",
		]);
		expect(w.callsOf("Runtime.evaluate")[0].expression).toContain("guardMain");
		// Attach mode never injects it.
		const attach = harness({ backendKind: "local-attach" });
		await attach.driver.emulate(desktop);
		attach.page.emit("Target.attachedToTarget", {
			sessionId: "W1",
			targetInfo: { type: "worker", targetId: "TW" },
		});
		await flush(8);
		expect((attach.children.get("W1") as FakeCdp).methods()).toEqual([
			"Network.enable",
			"Runtime.runIfWaitingForDebugger",
		]);
	});

	it("Cloud closes service and shared workers; Local lets them run", async () => {
		const cloud = harness({ mode: "cloud" });
		await cloud.driver.emulate(desktop);
		cloud.page.emit("Target.attachedToTarget", {
			sessionId: "S1",
			targetInfo: { type: "service_worker", targetId: "TS" },
		});
		cloud.page.emit("Target.attachedToTarget", {
			sessionId: "S2",
			targetInfo: { type: "shared_worker", targetId: "TS2" },
		});
		await flush(8);
		expect(cloud.page.callsOf("Target.closeTarget")).toEqual([
			{ targetId: "TS" },
			{ targetId: "TS2" },
		]);
		expect((cloud.children.get("S1") as FakeCdp).methods()).toEqual([]);
		const local = harness();
		await local.driver.emulate(desktop);
		local.page.emit("Target.attachedToTarget", {
			sessionId: "S1",
			targetInfo: { type: "service_worker", targetId: "TS" },
		});
		await flush(8);
		expect((local.children.get("S1") as FakeCdp).methods()).toEqual([
			"Runtime.runIfWaitingForDebugger",
		]);
		expect(local.page.callsOf("Target.closeTarget")).toEqual([]);
	});

	it("child sessions are detached on close", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		h.page.emit("Target.attachedToTarget", {
			sessionId: "C1",
			targetInfo: { type: "iframe", targetId: "T1" },
		});
		await flush(8);
		await h.driver.close();
		expect((h.children.get("C1") as FakeCdp).detached).toBe(true);
	});
});

describe("bridge-port watcher (§13.7)", () => {
	it("a WebSocket to a protected loopback port closes the page and fails every call after", async () => {
		const h = harness({ lifecycle: [] });
		await h.driver.emulate(desktop);
		const pending = h.driver.load(
			{ kind: "url", url: "http://localhost:3000/" },
			loadOpts({ timeoutMs: 10_000 }),
		);
		await flush();
		h.page.emit("Network.webSocketCreated", {
			requestId: "ws1",
			url: "ws://127.0.0.1:9224/",
		});
		const err = await errorOf(pending);
		expect(err.code).toBe("BRIDGE_ACCESS_BLOCKED");
		expect(err.message).toBe(
			"The page tried to connect to a protected local port (the Figma Console MCP bridge or its HTTP port), so the capture was stopped.",
		);
		expect(h.closePageTarget).toHaveBeenCalledTimes(1);
		expect(
			(await errorOf(h.driver.evaluate("1", { timeoutMs: 1000 }))).code,
		).toBe("BRIDGE_ACCESS_BLOCKED");
		expect(
			(await errorOf(h.driver.getResource("https://x.example/a.png"))).code,
		).toBe("BRIDGE_ACCESS_BLOCKED");
	});

	it("an iframe whose Fetch interception can't be turned on stays paused and unloaded (fail closed)", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		const bad = new FakeCdp("C9");
		bad.responders["Fetch.enable"] = () => {
			throw new Error("Internal error");
		};
		h.children.set("C9", bad);
		h.page.emit("Target.attachedToTarget", {
			sessionId: "C9",
			targetInfo: { type: "iframe", targetId: "T9" },
			waitingForDebugger: true,
		});
		await flush(8);
		expect(bad.callsOf("Runtime.runIfWaitingForDebugger")).toEqual([]);
		expect(h.warnings.has("CHILD_TARGET_BLOCKED")).toBe(true);
		// A healthy iframe is still resumed.
		h.page.emit("Target.attachedToTarget", {
			sessionId: "C10",
			targetInfo: { type: "iframe", targetId: "T10" },
			waitingForDebugger: true,
		});
		await flush(8);
		expect((h.children.get("C10") as FakeCdp).callsOf("Runtime.runIfWaitingForDebugger")).toHaveLength(1);
	});

	it("a host name that resolves to loopback is no way around it: the port decides", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		h.page.emit("Network.webSocketCreated", { url: "ws://localtest.me:9224/" });
		expect(h.closePageTarget).toHaveBeenCalledTimes(1);
		expect(
			(await errorOf(h.driver.evaluate("1", { timeoutMs: 1000 }))).code,
		).toBe("BRIDGE_ACCESS_BLOCKED");
	});

	it("ignores unprotected ports; also watches child sessions", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		h.page.emit("Network.webSocketCreated", { url: "wss://example.com/" });
		h.page.emit("Network.webSocketCreated", { url: "ws://127.0.0.1:3000/" });
		await h.driver.load(
			{ kind: "url", url: "https://example.com/" },
			loadOpts(),
		);
		expect(h.closePageTarget).not.toHaveBeenCalled();
		h.page.emit("Target.attachedToTarget", {
			sessionId: "C1",
			targetInfo: { type: "iframe", targetId: "T1" },
		});
		await flush(8);
		(h.children.get("C1") as FakeCdp).emit("Network.webSocketCreated", {
			url: "ws://localhost:9223",
		});
		expect(h.closePageTarget).toHaveBeenCalledTimes(1);
		expect(
			(await errorOf(h.driver.evaluate("1", { timeoutMs: 1000 }))).code,
		).toBe("BRIDGE_ACCESS_BLOCKED");
	});
});

describe("load (§4.4.4)", () => {
	it("url load waits for load and networkAlmostIdle and returns status, title and final URL", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		const r = await h.driver.load(
			{ kind: "url", url: "https://example.com/a" },
			loadOpts(),
		);
		expect(r).toEqual({
			finalUrl: "https://example.com/a",
			status: 200,
			title: "Fixture",
			domContentLoaded: true,
			loadFired: true,
			timedOut: false,
		});
	});

	it("isSecureContext holds for the default synthetic https origin (as Chrome reported)", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		await h.driver.load(htmlTarget(), loadOpts());
		expect(
			await h.driver.evaluate(" pageInfoMain ", { timeoutMs: 1000 }),
		).toMatchObject({ isSecureContext: true });
	});

	it("goes through about:blank between viewports so every load is a fresh document", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		await h.driver.load(
			{ kind: "url", url: "https://example.com/#top" },
			loadOpts(),
		);
		await h.driver.load(
			{ kind: "url", url: "https://example.com/#top" },
			loadOpts(),
		);
		expect(h.page.callsOf("Page.navigate").map((p) => p.url)).toEqual([
			"https://example.com/#top",
			"about:blank",
			"https://example.com/#top",
		]);
	});

	it("maps navigation errors to NAVIGATION_FAILED with hints", async () => {
		const refused = harness({ navError: "net::ERR_CONNECTION_REFUSED" });
		await refused.driver.emulate(desktop);
		const e = await errorOf(
			refused.driver.load(
				{ kind: "url", url: "http://localhost:5173/app?token=SECRET" },
				loadOpts(),
			),
		);
		expect(e.code).toBe("NAVIGATION_FAILED");
		expect(e.message).toBe(
			"Couldn't load http://localhost:5173: net::ERR_CONNECTION_REFUSED.",
		);
		expect(e.message).not.toContain("SECRET");
		expect(e.hint).toBe("Is the dev server running on that port?");
		expect(
			navigationError(
				"https://nope.example/",
				"net::ERR_NAME_NOT_RESOLVED",
				false,
			).hint,
		).toBe("Check the host name.");
		expect(
			navigationError(
				"https://bad.example/",
				"net::ERR_CERT_DATE_INVALID",
				false,
			).hint,
		).toBe("The site's HTTPS certificate isn't valid.");
		expect(
			navigationError("https://localhost/", "net::ERR_CERT_DATE_INVALID", true)
				.hint,
		).toBeUndefined();
	});

	it("continues with PAGE_LOAD_TIMEOUT when DOMContentLoaded fired but load didn't; TIMEOUT otherwise", async () => {
		const partial = harness({ lifecycle: ["DOMContentLoaded"] });
		await partial.driver.emulate(desktop);
		const r = await partial.driver.load(
			{ kind: "url", url: "https://example.com/" },
			loadOpts({ timeoutMs: 300 }),
		);
		expect(r).toMatchObject({
			domContentLoaded: true,
			loadFired: false,
			timedOut: true,
		});
		expect(partial.warnings.has("PAGE_LOAD_TIMEOUT")).toBe(true);
		const none = harness({ lifecycle: [] });
		await none.driver.emulate(desktop);
		const e = await errorOf(
			none.driver.load(
				{ kind: "url", url: "https://example.com/" },
				loadOpts({ timeoutMs: 200 }),
			),
		);
		expect(e.code).toBe("TIMEOUT");
		expect(e.message).toBe("The page didn't load within 0s.");
	});

	it("reports 4xx/5xx as HTTP_STATUS (sign-in hint for 401/403) and still captures", async () => {
		const h = harness({ status: 403 });
		await h.driver.emulate(desktop);
		const r = await h.driver.load(
			{ kind: "url", url: "https://example.com/private" },
			loadOpts(),
		);
		expect(r.status).toBe(403);
		expect(
			h.warnings.list().find((w) => w.code === "HTTP_STATUS")?.message,
		).toContain("may need sign-in");
	});

	it("ignores certificate errors only while the top-level host is loopback, in launched Local Chrome", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		await h.driver.load(
			{ kind: "url", url: "https://localhost:8443/" },
			loadOpts(),
		);
		await h.driver.load(
			{ kind: "url", url: "https://example.com/" },
			loadOpts(),
		);
		await h.driver.load(
			{ kind: "url", url: "https://example.com/b" },
			loadOpts(),
		);
		expect(h.page.callsOf("Security.setIgnoreCertificateErrors")).toEqual([
			{ ignore: true },
			{ ignore: false },
		]);
		expect(h.page.indexOf("Security.setIgnoreCertificateErrors")).toBeLessThan(
			h.page.indexOf("Page.navigate"),
		);
		const cloud = harness({
			mode: "cloud",
			policy: createUrlPolicy({
				mode: "cloud",
				resolveHost: async () => ["93.184.216.34"],
			}),
		});
		await cloud.driver.emulate(desktop);
		await cloud.driver.load(
			{ kind: "url", url: "https://example.com/" },
			loadOpts(),
		);
		expect(cloud.page.callsOf("Security.setIgnoreCertificateErrors")).toEqual(
			[],
		);
	});

	it("waitForSelector polls until found, and fails SELECTOR_NOT_FOUND / SELECTOR_INVALID", async () => {
		let polls = 0;
		const found = harness({
			evaluate: (e) =>
				e.includes("selectorProbeMain")
					? { result: { value: ++polls >= 3 ? "found" : "missing" } }
					: undefined,
		});
		await found.driver.emulate(desktop);
		await found.driver.load(
			{ kind: "url", url: "https://example.com/" },
			loadOpts({ waitForSelector: ".app" }),
		);
		expect(polls).toBe(3);
		const missing = harness({
			evaluate: (e) =>
				e.includes("selectorProbeMain")
					? { result: { value: "missing" } }
					: undefined,
		});
		await missing.driver.emulate(desktop);
		const e = await errorOf(
			missing.driver.load(
				{ kind: "url", url: "https://example.com/" },
				loadOpts({ timeoutMs: 400, waitForSelector: ".app" }),
			),
		);
		expect(e.code).toBe("SELECTOR_NOT_FOUND");
		expect(e.message).toBe("No element matches `.app` at 1440px.");
		const invalid = harness({
			evaluate: (e2) =>
				e2.includes("selectorProbeMain")
					? { result: { value: "invalid" } }
					: undefined,
		});
		await invalid.driver.emulate(desktop);
		expect(
			(
				await errorOf(
					invalid.driver.load(
						{ kind: "url", url: "https://example.com/" },
						loadOpts({ waitForSelector: "[[" }),
					),
				)
			).code,
		).toBe("SELECTOR_INVALID");
	});

	it("polls fonts and images and gives up after 3 s with warnings", async () => {
		let probes = 0;
		const h = harness({
			evaluate: (e) => {
				if (!e.includes("waitProbeMain")) return undefined;
				probes++;
				return { result: { value: { fonts: "loading", pendingImages: 2 } } };
			},
		});
		await h.driver.emulate(desktop);
		const t0 = Date.now();
		await h.driver.load(
			{ kind: "url", url: "https://example.com/" },
			loadOpts(),
		);
		expect(Date.now() - t0).toBeGreaterThanOrEqual(2_900);
		expect(probes).toBeGreaterThan(10);
		expect(h.warnings.has("FONTS_NOT_READY")).toBe(true);
		expect(
			h.warnings.list().find((w) => w.code === "IMAGES_NOT_READY")?.message,
		).toContain("2 image(s)");
	}, 10_000);

	it("warns when the page shows a bot check (no evasion)", async () => {
		const h = harness({
			evaluate: (e) =>
				e.includes("botCheckMain")
					? { result: { value: { challenge: true } } }
					: undefined,
		});
		await h.driver.emulate(desktop);
		await h.driver.load(
			{ kind: "url", url: "https://example.com/" },
			loadOpts(),
		);
		expect(h.warnings.has("BOT_CHALLENGE_DETECTED")).toBe(true);
	});

	it("stops waiting as soon as the call is cancelled", async () => {
		const h = harness({ lifecycle: [] });
		await h.driver.emulate(desktop);
		const ac = new AbortController();
		const p = h.driver.load(
			{ kind: "url", url: "https://example.com/" },
			{ timeoutMs: 10_000, settleMs: 0, signal: ac.signal },
		);
		setTimeout(() => ac.abort(), 50);
		const t0 = Date.now();
		expect((await errorOf(p)).code).toBe("CANCELLED");
		// Not waiting would mean the 10 s load timeout; measured ~50 ms, generous for load.
		expect(Date.now() - t0).toBeLessThan(5_000);
	});
});

describe("isolated-world evaluation (§4.4.1 step 7)", () => {
	it("creates the world after each main-frame navigation; capture evaluates carry its context and never await", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		await h.driver.load(htmlTarget(), loadOpts());
		await h.driver.evaluate("1", { timeoutMs: 1000 });
		const worlds = h.page.callsOf("Page.createIsolatedWorld");
		expect(worlds.at(-1)).toEqual({
			frameId: "MAIN",
			worldName: "fh-import",
			grantUniveralAccess: false,
		});
		const evals = h.page.callsOf("Runtime.evaluate");
		expect(
			evals.every(
				(p) =>
					p.awaitPromise === false &&
					p.returnByValue === true &&
					typeof p.contextId === "number",
			),
		).toBe(true);
		const ctx = evals.at(-1).contextId;
		// A child frame navigating keeps the world; the main frame navigating replaces it.
		h.page.emit("Page.frameNavigated", {
			frame: { id: "CHILD", parentId: "MAIN", url: "https://x.example/" },
		});
		await h.driver.evaluate("2", { timeoutMs: 1000 });
		expect(h.page.callsOf("Runtime.evaluate").at(-1).contextId).toBe(ctx);
		h.page.emit("Page.frameNavigated", {
			frame: { id: "MAIN", url: "https://html-import.invalid/next" },
		});
		await h.driver.evaluate("3", { timeoutMs: 1000 });
		expect(h.page.callsOf("Runtime.evaluate").at(-1).contextId).not.toBe(ctx);
		expect(h.driver.stats().navigations).toBeGreaterThanOrEqual(2);
	});

	it("passes timeoutMs to Chrome and maps a terminated script to TIMEOUT", async () => {
		const h = harness({
			evaluate: (e) =>
				e === "spin"
					? {
							exceptionDetails: {
								text: "Uncaught",
								exception: { description: "Error: Execution was terminated" },
							},
						}
					: undefined,
		});
		const e = await errorOf(h.driver.evaluate("spin", { timeoutMs: 1234 }));
		expect(e.code).toBe("TIMEOUT");
		expect(h.page.callsOf("Runtime.evaluate").at(-1).timeout).toBe(1234);
	});

	it("reports other in-page exceptions as errors and retries once when the context vanished", async () => {
		let first = true;
		const h = harness({
			evaluate: (e) => {
				if (e === "boom")
					return {
						exceptionDetails: {
							exception: {
								description: "TypeError: x is not a function\n    at y",
							},
						},
					};
				if (e === "flaky" && first) {
					first = false;
					throw new CdpError(
						"Runtime.evaluate",
						"Runtime.evaluate: Cannot find context with specified id",
						{ code: -32000 },
					);
				}
				return undefined;
			},
		});
		await expect(
			h.driver.evaluate("boom", { timeoutMs: 1000 }),
		).rejects.toThrow("In-page script failed: TypeError: x is not a function");
		await h.driver.evaluate("flaky", { timeoutMs: 1000 });
		expect(h.page.callsOf("Page.createIsolatedWorld").length).toBe(2);
	});

	it("main-world scripts may await (blob only); the isolated world may not", async () => {
		const h = harness();
		await h.driver.evaluate("x", {
			timeoutMs: 1000,
			world: "main",
			awaitPromise: true,
		});
		expect(h.page.callsOf("Runtime.evaluate").at(-1)).toMatchObject({
			awaitPromise: true,
		});
		expect(h.page.callsOf("Runtime.evaluate").at(-1).contextId).toBeUndefined();
		await expect(
			h.driver.evaluate("x", { timeoutMs: 1000, awaitPromise: true }),
		).rejects.toThrow(/synchronous/);
	});
});

describe("input (§4.4.7)", () => {
	it("dispatches clicks, text and keys", async () => {
		const h = harness();
		await h.driver.dispatch({ type: "click", x: 10, y: 20 });
		await h.driver.dispatch({ type: "insertText", text: "hello" });
		await h.driver.dispatch({ type: "key", key: "Enter" });
		await h.driver.dispatch({ type: "key", key: "ArrowDown" });
		const mouse = h.page.callsOf("Input.dispatchMouseEvent");
		expect(mouse.map((m) => m.type)).toEqual([
			"mouseMoved",
			"mousePressed",
			"mouseReleased",
		]);
		expect(mouse[1]).toMatchObject({
			x: 10,
			y: 20,
			button: "left",
			clickCount: 1,
		});
		expect(h.page.callsOf("Input.insertText")).toEqual([{ text: "hello" }]);
		const keys = h.page.callsOf("Input.dispatchKeyEvent");
		expect(keys[0]).toMatchObject({
			type: "keyDown",
			key: "Enter",
			code: "Enter",
			windowsVirtualKeyCode: 13,
			text: "\r",
		});
		expect(keys[1]).toMatchObject({ type: "keyUp", key: "Enter" });
		expect(keys[2]).toMatchObject({
			type: "rawKeyDown",
			key: "ArrowDown",
			windowsVirtualKeyCode: 40,
		});
	});
});

describe("resources (§4.4.8)", () => {
	it("decodes data: URLs locally, base64 and percent-encoded, within the cap", async () => {
		const h = harness();
		const r = await h.driver.getResource("data:image/png;base64,iVBORw0KGgo=");
		expect(r?.mimeType).toBe("image/png");
		expect(Array.from(r?.bytes.slice(0, 4) ?? [])).toEqual([
			0x89, 0x50, 0x4e, 0x47,
		]);
		expect(h.page.calls).toEqual([]);
		expect(
			new TextDecoder().decode(
				decodeDataUrl("data:image/svg+xml,%3Csvg%3E%C3%A9", 100)?.bytes,
			),
		).toBe("<svg>é");
		expect(decodeDataUrl("data:image/png;base64,AAAAAAAA", 2)).toBeNull();
	});

	it("reads blob: URLs in the main world only when page JavaScript is on", async () => {
		const h = harness({
			evaluate: (e) =>
				e.includes("blobMain")
					? { result: { value: { b64: "AQID", type: "image/png" } } }
					: undefined,
		});
		await h.driver.emulate({ ...desktop, javascript: false });
		expect(await h.driver.getResource("blob:https://x/1")).toBeNull();
		expect(h.page.callsOf("Runtime.evaluate")).toEqual([]);
		await h.driver.emulate(desktop);
		const r = await h.driver.getResource("blob:https://x/1");
		expect(Array.from(r?.bytes ?? [])).toEqual([1, 2, 3]);
		const call = h.page.callsOf("Runtime.evaluate").at(-1);
		expect(call).toMatchObject({ awaitPromise: true });
		expect(call.contextId).toBeUndefined();
	});

	it("tries getResourceContent (main frame, then frames holding it) before getResponseBody", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		const url = "https://example.com/a.png";
		h.page.responders["Page.getResourceContent"] = (p: Any) => {
			if (p.frameId === "MAIN")
				throw new Error("No resource with given URL found");
			return { content: "iVBORw0KGgo=", base64Encoded: true };
		};
		h.page.responders["Page.getResourceTree"] = () => ({
			frameTree: {
				frame: { id: "MAIN" },
				resources: [],
				childFrames: [
					{ frame: { id: "F2" }, resources: [{ url, mimeType: "image/png" }] },
				],
			},
		});
		const r = await h.driver.getResource(url);
		expect(r?.mimeType).toBe("image/png");
		expect(
			h.page.callsOf("Page.getResourceContent").map((p) => p.frameId),
		).toEqual(["MAIN", "F2"]);
		expect(h.page.callsOf("Network.getResponseBody")).toEqual([]);
	});

	it("falls back to the remembered response body", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		await h.driver.load(
			{ kind: "url", url: "https://example.com/" },
			loadOpts(),
		);
		h.page.responders["Page.getResourceContent"] = () => {
			throw new Error("gone");
		};
		h.page.responders["Page.getResourceTree"] = () => ({
			frameTree: { frame: { id: "MAIN" } },
		});
		h.page.responders["Network.getResponseBody"] = () => ({
			body: "R0lGODlh",
			base64Encoded: true,
		});
		h.page.emit("Network.responseReceived", {
			requestId: "R9",
			frameId: "MAIN",
			type: "Image",
			response: {
				url: "https://example.com/a.gif",
				status: 200,
				mimeType: "image/gif",
			},
		});
		const r = await h.driver.getResource("https://example.com/a.gif");
		expect(h.page.callsOf("Network.getResponseBody")).toEqual([
			{ requestId: "R9" },
		]);
		expect(r?.mimeType).toBe("image/gif");
		expect(h.page.callsOf("Network.loadNetworkResource")).toEqual([]);
	});

	it("Cloud: a redirected image resolves from its buffered body under the URL the page asked for, never by a fresh load", async () => {
		const h = harness({
			mode: "cloud",
			policy: createUrlPolicy({
				mode: "cloud",
				resolveHost: async () => ["93.184.216.34"],
			}),
		});
		await h.driver.emulate(desktop);
		await h.driver.load(
			{ kind: "url", url: "https://example.com/" },
			loadOpts(),
		);
		h.page.responders["Page.getResourceContent"] = () => {
			throw new Error("gone");
		};
		h.page.responders["Page.getResourceTree"] = () => ({
			frameTree: { frame: { id: "MAIN" } },
		});
		h.page.responders["Network.getResponseBody"] = () => ({
			body: "PHN2Zy8+",
			base64Encoded: true,
		});
		h.page.emit("Network.requestWillBeSent", {
			requestId: "R7",
			request: { url: "https://cdn.example.com/logo.svg" },
		});
		h.page.emit("Network.requestWillBeSent", {
			requestId: "R7",
			request: { url: "https://img.example.net/v2/logo.svg" },
			redirectResponse: { status: 302 },
		});
		h.page.emit("Network.responseReceived", {
			requestId: "R7",
			frameId: "MAIN",
			type: "Image",
			response: {
				url: "https://img.example.net/v2/logo.svg",
				status: 200,
				mimeType: "image/svg+xml",
			},
		});
		const r = await h.driver.getResource("https://cdn.example.com/logo.svg");
		expect(r?.mimeType).toBe("image/svg+xml");
		expect(h.page.callsOf("Network.getResponseBody")).toEqual([
			{ requestId: "R7" },
		]);
		// An image with no buffered body (blocked at a redirect hop) is a placeholder in Cloud.
		expect(
			await h.driver.getResource("https://attacker.example/r.png"),
		).toBeNull();
		expect(h.page.callsOf("Network.loadNetworkResource")).toEqual([]);
	});

	it("dismisses JavaScript dialogs (beforeunload accepted) and warns once", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		h.page.emit("Page.javascriptDialogOpening", { type: "alert", message: "hi" });
		h.page.emit("Page.javascriptDialogOpening", { type: "confirm", message: "ok?" });
		h.page.emit("Page.javascriptDialogOpening", { type: "beforeunload", message: "" });
		await flush(4);
		expect(h.page.callsOf("Page.handleJavaScriptDialog")).toEqual([
			{ accept: false },
			{ accept: false },
			{ accept: true },
		]);
		expect(h.warnings.count("DIALOG_DISMISSED")).toBe(1);
	});

	it("loads through loadNetworkResource + IO.read last, policy-checked and budget-counted", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		await h.driver.load(
			{ kind: "url", url: "https://example.com/" },
			loadOpts(),
		);
		h.page.responders["Page.getResourceContent"] = () => {
			throw new Error("gone");
		};
		h.page.responders["Page.getResourceTree"] = () => ({
			frameTree: { frame: { id: "MAIN" } },
		});
		h.page.responders["Network.loadNetworkResource"] = () => ({
			resource: {
				success: true,
				stream: "S1",
				headers: { "Content-Type": "image/png; x=1" },
			},
		});
		const chunks = [
			{ data: "AQID", base64Encoded: true, eof: false },
			{ data: "BAU=", base64Encoded: true, eof: true },
		];
		h.page.responders["IO.read"] = () => chunks.shift();
		const before = h.driver.stats().requests;
		const r = await h.driver.getResource("https://cdn.example.com/x.png");
		expect(Array.from(r?.bytes ?? [])).toEqual([1, 2, 3, 4, 5]);
		expect(r?.mimeType).toBe("image/png");
		expect(h.page.callsOf("Network.loadNetworkResource")[0]).toEqual({
			frameId: "MAIN",
			url: "https://cdn.example.com/x.png",
			options: { disableCache: false, includeCredentials: false },
		});
		expect(h.page.callsOf("IO.close")).toEqual([{ handle: "S1" }]);
		expect(h.driver.stats().requests).toBe(before + 1);
	});

	it("never fetches a blocked URL and stops streams over the image cap", async () => {
		const cloud = harness({
			mode: "cloud",
			policy: createUrlPolicy({
				mode: "cloud",
				resolveHost: async () => ["10.1.1.1"],
			}),
		});
		cloud.page.responders["Page.getResourceContent"] = () => {
			throw new Error("gone");
		};
		expect(
			await cloud.driver.getResource("https://internal.example/a.png"),
		).toBeNull();
		// Cloud never loads afresh: loadNetworkResource follows redirects without showing the hops,
		// so a public URL redirecting to a private address couldn't be stopped.
		expect(cloud.page.callsOf("Network.loadNetworkResource")).toEqual([]);
		const local = harness();
		local.page.responders["Page.getResourceContent"] = () => {
			throw new Error("gone");
		};
		expect(await local.driver.getResource("file:///etc/passwd")).toBeNull();
		expect(local.page.callsOf("Network.loadNetworkResource")).toEqual([]);
		expect(local.driver.stats().blocked).toBe(1);

		const big = harness({ limits: { ...LIMITS.local, imageMaxBytes: 4 } });
		big.page.responders["Page.getResourceContent"] = () => {
			throw new Error("gone");
		};
		big.page.responders["Network.loadNetworkResource"] = () => ({
			resource: { success: true, stream: "S2" },
		});
		big.page.responders["IO.read"] = () => ({
			data: "AQIDBAUG",
			base64Encoded: true,
			eof: false,
		});
		expect(
			await big.driver.getResource("https://cdn.example.com/huge.png"),
		).toBeNull();
		expect(big.page.callsOf("IO.close")).toEqual([{ handle: "S2" }]);
	});

	it("transcodes in one utility page that loads nothing, closed with the session", async () => {
		const h = harness();
		h.util.responders["Runtime.evaluate"] = () => ({
			result: { value: { b64: "x", w: 1, h: 1, downscaled: false } },
		});
		await h.driver.evaluateInUtility("transcode()", { timeoutMs: 3000 });
		await h.driver.evaluateInUtility("transcode()", { timeoutMs: 3000 });
		expect(h.openUtilityPage).toHaveBeenCalledTimes(1);
		expect(h.util.methods()).toEqual([
			"Fetch.enable",
			"Runtime.evaluate",
			"Runtime.evaluate",
		]);
		expect(h.util.callsOf("Runtime.evaluate")[0]).toMatchObject({
			awaitPromise: true,
			returnByValue: true,
			timeout: 3000,
		});
		h.util.emit("Fetch.requestPaused", {
			requestId: "u1",
			request: { url: "https://x.example/" },
		});
		await flush();
		expect(h.util.callsOf("Fetch.failRequest")).toEqual([
			{ requestId: "u1", errorReason: "BlockedByClient" },
		]);
		await h.driver.close();
		expect(h.utilClose).toHaveBeenCalledTimes(1);
	});

	it("takes screenshots beyond the viewport as PNG bytes", async () => {
		const h = harness();
		const png = await h.driver.screenshot(
			{ x: 0, y: 100, width: 300, height: 200 },
			2,
		);
		expect(Array.from(png.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
		expect(h.page.callsOf("Page.captureScreenshot")[0]).toEqual({
			format: "png",
			captureBeyondViewport: true,
			clip: { x: 0, y: 100, width: 300, height: 200, scale: 2 },
		});
	});

	it("returns cross-origin stylesheet texts within the byte cap", async () => {
		const h = harness({
			limits: { ...LIMITS.local, cssExtraSheetsMaxBytes: 10 },
		});
		await h.driver.emulate(desktop);
		await h.driver.load(
			{ kind: "url", url: "https://example.com/" },
			loadOpts(),
		);
		h.page.emit("CSS.styleSheetAdded", {
			header: {
				styleSheetId: "same",
				sourceURL: "https://example.com/a.css",
				frameId: "MAIN",
			},
		});
		h.page.emit("CSS.styleSheetAdded", {
			header: {
				styleSheetId: "inline",
				sourceURL: "https://example.com/",
				isInline: true,
				frameId: "MAIN",
			},
		});
		h.page.emit("CSS.styleSheetAdded", {
			header: {
				styleSheetId: "cdn",
				sourceURL: "https://cdn.example.org/b.css",
				frameId: "MAIN",
			},
		});
		h.page.emit("CSS.styleSheetAdded", {
			header: {
				styleSheetId: "huge",
				sourceURL: "https://cdn.example.org/c.css",
				frameId: "MAIN",
			},
		});
		h.page.responders["CSS.getStyleSheetText"] = (p: Any) => ({
			text: p.styleSheetId === "cdn" ? ".a{}" : "x".repeat(50),
		});
		const sheets = await h.driver.crossOriginSheets();
		expect(sheets).toEqual([
			{ href: "https://cdn.example.org/b.css", text: ".a{}" },
		]);
		expect(
			h.page.callsOf("CSS.getStyleSheetText").map((p) => p.styleSheetId),
		).toEqual(["cdn", "huge"]);
	});
});

describe("DOM snapshot (§4.4.9)", () => {
	const snap = {
		strings: ["data-fh-i", "0"],
		documents: [
			{
				nodes: {
					parentIndex: [-1],
					nodeType: [1],
					backendNodeId: [7],
					attributes: [[0, 1]],
				},
				layout: { nodeIndex: [0], bounds: [[0, 0, 10, 10]], paintOrders: [4] },
			},
		],
	};

	it("Local always captures with paint order and no computed styles", async () => {
		const h = harness();
		h.page.responders["DOMSnapshot.captureSnapshot"] = () => snap;
		const s = await h.driver.domSnapshot();
		expect(h.page.callsOf("DOMSnapshot.captureSnapshot")[0]).toEqual({
			computedStyles: [],
			includePaintOrder: true,
			includeDOMRects: false,
		});
		expect(s?.paintOrder.get(0)).toBe(4);
		expect(s?.backendNodeIds.get(0)).toBe(7);
	});

	it("Cloud skips it (no CDP call) over the caps or without sizes; failures return null", async () => {
		const h = harness({ mode: "cloud" });
		h.page.responders["DOMSnapshot.captureSnapshot"] = () => snap;
		expect(
			await h.driver.domSnapshot({ elementsVisited: 9000, htmlChars: 10 }),
		).toBeNull();
		expect(
			await h.driver.domSnapshot({ elementsVisited: 10, htmlChars: 5_000_000 }),
		).toBeNull();
		expect(await h.driver.domSnapshot()).toBeNull();
		expect(h.page.callsOf("DOMSnapshot.captureSnapshot")).toEqual([]);
		expect(
			await h.driver.domSnapshot({ elementsVisited: 10, htmlChars: 10 }),
		).not.toBeNull();
		const failing = harness();
		failing.page.responders["DOMSnapshot.captureSnapshot"] = () => {
			throw new Error("Out of memory");
		};
		expect(await failing.driver.domSnapshot()).toBeNull();
	});

	it("cascade hints: availability on documentElement, then CSS.getMatchedStylesForNode per signature (§4.4.10)", async () => {
		const h = harness();
		h.page.responders["DOM.getDocument"] = () => ({ root: { nodeId: 1 } });
		h.page.responders["DOM.querySelector"] = (p: { selector: string }) => ({
			nodeId:
				p.selector === ":root" ? 2 : p.selector === '[data-fh-i="4"]' ? 40 : 0,
		});
		h.page.responders["CSS.getMatchedStylesForNode"] = (p: {
			nodeId: number;
		}) =>
			p.nodeId === 2
				? {}
				: {
						matchedCSSRules: [
							{
								rule: {
									style: {
										cssProperties: [{ name: "color", value: "var(--fg)" }],
									},
								},
								matchingSelectors: [0],
							},
						],
					};
		expect(await h.driver.cascadeAvailable()).toBe(true);
		const r = await h.driver.cascadeHints(
			[
				{ index: 4, sig: "1", props: ["color"] },
				{ index: 5, sig: "1", props: ["color"] },
			],
			{ maxNodes: 10, maxMs: 1000 },
		);
		expect([...r.hints.entries()]).toEqual([
			[4, { color: "--fg" }],
			[5, { color: "--fg" }],
		]);
		expect(h.page.callsOf("CSS.getMatchedStylesForNode").length).toBe(2);
	});

	it("cascade hints: a CSS domain that can't answer reports unavailable; a failing pass is partial, never fatal", async () => {
		const h = harness();
		h.page.responders["DOM.getDocument"] = () => ({ root: { nodeId: 1 } });
		h.page.responders["DOM.querySelector"] = () => ({ nodeId: 2 });
		h.page.responders["CSS.getMatchedStylesForNode"] = () => {
			throw new Error("CSS agent was not enabled");
		};
		expect(await h.driver.cascadeAvailable()).toBe(false);
		h.page.responders["DOM.getDocument"] = () => {
			throw new Error("gone");
		};
		expect(
			await h.driver.cascadeHints([{ index: 0, sig: "1", props: ["color"] }], {
				maxNodes: 10,
				maxMs: 100,
			}),
		).toEqual({ hints: new Map(), partial: true });
	});
});

describe("close()", () => {
	it("is idempotent, never throws, and tears everything down once", async () => {
		const h = harness();
		await h.driver.emulate(desktop);
		h.page.detach = async () => {
			throw new Error("already gone");
		};
		h.extraClose.mockRejectedValueOnce(new Error("browser gone"));
		await expect(
			Promise.all([h.driver.close(), h.driver.close()]),
		).resolves.toBeDefined();
		await h.driver.close();
		expect(h.extraClose).toHaveBeenCalledTimes(1);
		expect(h.page.listenerCount("Fetch.requestPaused")).toBe(0);
		expect(
			(await errorOf(h.driver.evaluate("1", { timeoutMs: 100 }))).code,
		).toBe("BROWSER_CLOSED");
	});
});

describe("captureViewport through the driver", () => {
	it("JavaScript off: completes with synchronous isolated-world scripts and driver-side waits only", async () => {
		const raw = {
			v: 1,
			url: DEFAULT_DOCUMENT_URL,
			title: "T",
			lang: "",
			viewport: { w: 390, h: 844, dpr: 2 },
			doc: { w: 390, h: 2000 },
			canvas: { bg: "rgb(255, 255, 255)", from: "html" },
			roots: [0],
			nodes: [
				{
					i: 0,
					p: -1,
					k: "el",
					tag: "html",
					r: [0, 0, 390, 2000],
					s: 0,
					sig: "1",
				},
			],
			styles: [{}],
			runStyles: [],
			svgs: [],
			images: [],
			palette: { root: [], scopes: [] },
			truncatedAt: [],
			overlaysHidden: [],
			counts: { visited: 1 },
			warnings: [],
			pseudoStyles: [],
			opacityHidden: [],
		};
		const h = harness({
			evaluate: (e) => {
				const value = e.includes("function scrollMain")
					? { scrollHeight: 2000, y: 0 }
					: e.includes("function eagerMain")
						? { images: 0 }
						: e.includes("function scrollContainerMain")
							? { found: false, expanded: false, docHeight: 2000 }
							: e.includes("function prepareMain")
								? {
										docWidth: 390,
										docHeight: 2000,
										scrollX: 0,
										scrollY: 0,
										htmlChars: -1,
										counts: {},
										overlaysHidden: [],
										freezeSheet: true,
									}
								: e.includes("function collectMain")
									? JSON.stringify(raw)
									: undefined;
				return value === undefined ? undefined : { result: { value } };
			},
		});
		h.page.responders["DOMSnapshot.captureSnapshot"] = () => ({
			strings: [],
			documents: [],
		});
		const cap = await captureViewport({
			session: h.driver,
			request: {
				mode: "local",
				limits: LIMITS.local,
				fullPage: true,
				expandScrollContainers: false,
				maxHeight: 16_000,
				colorScheme: "light",
				selectors: [],
				selectorAll: false,
				exclude: [],
				hideOverlays: true,
				settleMs: 0,
				actions: [],
				javascript: false,
				freezeAnimations: true,
				rasterizeUnsupported: true,
				images: "embed",
				timeoutMs: 10_000,
			},
			viewport: {
				width: 390,
				height: 844,
				name: "Phone",
				deviceScaleFactor: 2,
				mobile: true,
			},
			target: htmlTarget(),
			backendKind: "local-chrome",
			signal: signal(),
			warnings: h.warnings,
		});
		expect(cap.raw.nodes.length).toBe(1);
		expect(cap.snapshot?.documents).toBe(0);
		expect(h.page.callsOf("Emulation.setScriptExecutionDisabled")).toEqual([
			{ value: true },
		]);
		const evals = h.page.callsOf("Runtime.evaluate");
		expect(evals.length).toBeGreaterThan(6);
		expect(
			evals.every(
				(p) => p.awaitPromise === false && typeof p.contextId === "number",
			),
		).toBe(true);
	});
});
