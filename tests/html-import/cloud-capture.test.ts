/**
 * src/cloud-html-capture.ts (html.md §16 cloud-capture.test.ts): the Browser Rendering backend over
 * a mock puppeteer, the DoH resolver over a mock fetch, the per-user quota over a mock KV, and the
 * Cloud pipeline's per-viewport image release.
 */
import {
	acquireCloudImportSlot,
	adaptCdpSession,
	type CloudBrowser,
	type CloudCdpSession,
	type CloudPage,
	createCloudCaptureBackend,
	createDohResolver,
	DOH_ENDPOINT,
	type DohResolverOptions,
	type HtmlImportCloudEnv,
	resetCloudHtmlImportForTests,
} from "../../src/cloud-html-capture";
import { CdpError } from "../../src/core/html-import/cdp/cdp-connection";
import { limitsFor } from "../../src/core/html-import/limits";
import { resetPipelineStateForTests } from "../../src/core/html-import/pipeline";
import type {
	CaptureOpenOptions,
	DriverOptions,
	PageCdp,
} from "../../src/core/html-import/types";
import { createUrlPolicy } from "../../src/core/html-import/url-policy";
import { WarningCollector } from "../../src/core/html-import/warnings";
import { registerHtmlImportTools } from "../../src/core/html-import-tools";
import { FakeBackend, paragraphsRaw, pngBytes } from "./fake-backend";
import { FakeBridge, MockFigma } from "./mock-figma";

// biome-ignore lint/suspicious/noExplicitAny: CDP params and tool results are untyped JSON.
type Any = any;

class MockSession implements CloudCdpSession {
	readonly calls: Array<{ method: string; params: Any }> = [];
	readonly responders: Record<string, (p: Any) => unknown> = {};
	readonly children = new Map<string, MockSession>();
	readonly handlers = new Map<string, Set<(p: unknown) => void>>();
	detached = false;
	async send(method: string, params?: object): Promise<unknown> {
		this.calls.push({ method, params });
		const r = this.responders[method];
		return r ? r(params) : {};
	}
	on(event: string, handler: (p: unknown) => void): this {
		const set = this.handlers.get(event) ?? new Set();
		set.add(handler);
		this.handlers.set(event, set);
		return this;
	}
	off(event: string, handler: (p: unknown) => void): this {
		this.handlers.get(event)?.delete(handler);
		return this;
	}
	emit(event: string, p: unknown): void {
		for (const h of [...(this.handlers.get(event) ?? [])]) h(p);
	}
	async detach(): Promise<void> {
		this.detached = true;
	}
	connection() {
		return { session: (id: string) => this.children.get(id) ?? null };
	}
	methods(): string[] {
		return this.calls.map((c) => c.method);
	}
}

class MockPage implements CloudPage {
	readonly session = new MockSession();
	closed = false;
	async createCDPSession(): Promise<MockSession> {
		return this.session;
	}
	async close(): Promise<void> {
		this.closed = true;
	}
}

class MockBrowser implements CloudBrowser {
	readonly pages: MockPage[] = [];
	closed = false;
	newPageError?: Error;
	async newPage(): Promise<MockPage> {
		if (this.newPageError) throw this.newPageError;
		const p = new MockPage();
		this.pages.push(p);
		return p;
	}
	async close(): Promise<void> {
		this.closed = true;
	}
	async version(): Promise<string> {
		return "HeadlessChrome/140.0.7339.0";
	}
	async userAgent(): Promise<string> {
		return "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/140.0.7339.0 Safari/537.36";
	}
}

class MockKv {
	readonly store = new Map<string, string>();
	readonly puts: Array<{ key: string; value: string; options?: Any }> = [];
	failGet = false;
	async get(key: string): Promise<string | null> {
		if (this.failGet) throw new Error("KV unavailable");
		return this.store.get(key) ?? null;
	}
	async put(key: string, value: string, options?: Any): Promise<void> {
		this.puts.push({ key, value, options });
		this.store.set(key, value);
	}
}

const BINDING = { fetch: () => undefined, marker: "browser-binding" };

function env(o: Partial<HtmlImportCloudEnv> = {}): HtmlImportCloudEnv & { OAUTH_TOKENS: MockKv } {
	return { BROWSER: BINDING, OAUTH_TOKENS: new MockKv(), ...o } as HtmlImportCloudEnv & {
		OAUTH_TOKENS: MockKv;
	};
}

function openOptions(signal = new AbortController().signal): CaptureOpenOptions & {
	warnings: WarningCollector;
} {
	return {
		signal,
		mode: "cloud",
		policy: createUrlPolicy({ mode: "cloud", resolveHost: async () => ["93.184.216.34"] }),
		limits: limitsFor("cloud"),
		protectedLocalPorts: [],
		warnings: new WarningCollector(),
	};
}

beforeEach(() => {
	resetCloudHtmlImportForTests();
	resetPipelineStateForTests();
});

describe("Browser Rendering backend", () => {
	it("launches with env.BROWSER and keep_alive 120000; page and browser close with the session", async () => {
		const browser = new MockBrowser();
		const launch = jest.fn(async () => browser);
		let driverOpts: DriverOptions | undefined;
		const backend = createCloudCaptureBackend(env(), {
			launch,
			createDriver: (page, o) => {
				driverOpts = o;
				return {
					browserVersion: o.versionInfo.product,
					close: async () => {
						await o.extraClose();
					},
				} as Any;
			},
		});
		expect(backend.kind).toBe("cloud-browser-rendering");
		expect(typeof backend.resolveHost).toBe("function");
		const session = await backend.open(openOptions());
		expect(launch).toHaveBeenCalledWith(BINDING, { keep_alive: 120_000 });
		expect(driverOpts).toMatchObject({
			mode: "cloud",
			backendKind: "cloud-browser-rendering",
		});
		expect(driverOpts?.versionInfo.product).toBe("HeadlessChrome/140.0.7339.0");
		expect(driverOpts?.versionInfo.userAgent).toContain("Linux x86_64");
		expect(browser.closed).toBe(false);
		await session.close();
		await session.close();
		expect(browser.pages[0]?.closed).toBe(true);
		expect(browser.closed).toBe(true);
	});

	it("closes the browser even when the driver's close() throws", async () => {
		const browser = new MockBrowser();
		const backend = createCloudCaptureBackend(env(), {
			launch: async () => browser,
			createDriver: () =>
				({
					close: async () => {
						throw new Error("boom");
					},
				}) as Any,
		});
		const session = await backend.open(openOptions());
		await expect(session.close()).resolves.toBeUndefined();
		expect(browser.closed).toBe(true);
	});

	it("openChild uses connection().session(id); an unknown child fails closed with a warning", async () => {
		const browser = new MockBrowser();
		let driverOpts: DriverOptions | undefined;
		const backend = createCloudCaptureBackend(env(), {
			launch: async () => browser,
			createDriver: (_page, o) => {
				driverOpts = o;
				return { close: async () => o.extraClose() } as Any;
			},
		});
		const opts = openOptions();
		await backend.open(opts);
		const pageSession = browser.pages[0]?.session as MockSession;
		const child = new MockSession();
		child.responders["Fetch.enable"] = () => ({ ok: 1 });
		pageSession.children.set("child-1", child);
		const cdp = driverOpts?.openChild("child-1") as PageCdp;
		await expect(cdp.send("Fetch.enable", { patterns: [] })).resolves.toEqual({ ok: 1 });
		expect(child.methods()).toEqual(["Fetch.enable"]);
		const ghost = driverOpts?.openChild("nope") as PageCdp;
		await expect(ghost.send("Runtime.runIfWaitingForDebugger")).rejects.toMatchObject({
			name: "CdpError",
			sessionClosed: true,
		});
		expect(opts.warnings.list().map((w) => w.code)).toContain("CHILD_TARGET_BLOCKED");
	});

	it("the utility page is a second page, closed with the session", async () => {
		const browser = new MockBrowser();
		let driverOpts: DriverOptions | undefined;
		const backend = createCloudCaptureBackend(env(), {
			launch: async () => browser,
			createDriver: (_p, o) => {
				driverOpts = o;
				return { close: async () => o.extraClose() } as Any;
			},
		});
		const session = await backend.open(openOptions());
		const util = await driverOpts?.openUtilityPage();
		expect(browser.pages).toHaveLength(2);
		await util?.close();
		expect(browser.pages[1]?.closed).toBe(true);
		expect(browser.pages[1]?.session.detached).toBe(true);
		await session.close();
		expect(browser.closed).toBe(true);
	});

	it("launch errors: concurrency limit → BUSY, others → BROWSER_LAUNCH_FAILED with URLs redacted", async () => {
		const busy = createCloudCaptureBackend(env(), {
			launch: async () => {
				throw new Error("Unable to create new browser: code: 429: concurrency limit reached");
			},
		});
		await expect(busy.open(openOptions())).rejects.toMatchObject({
			code: "BUSY",
			message: "Cloud browser limit reached; try again shortly.",
		});
		const other = createCloudCaptureBackend(env(), {
			launch: async () => {
				throw new Error("fetch https://internal.test/start?token=SECRET failed");
			},
		});
		const err = await other.open(openOptions()).catch((e) => e);
		expect(err.code).toBe("BROWSER_LAUNCH_FAILED");
		expect(err.message).not.toContain("SECRET");
		expect(err.message).toContain("https://internal.test");
	});

	it("a launch that finishes after the timeout or an abort is closed, never leaked", async () => {
		jest.useFakeTimers();
		try {
			const late = new MockBrowser();
			let finish: (b: CloudBrowser) => void = () => undefined;
			const backend = createCloudCaptureBackend(env(), {
				launch: () => new Promise((res) => (finish = res)),
			});
			const p = backend.open(openOptions()).catch((e) => e);
			jest.advanceTimersByTime(limitsFor("cloud").browserLaunchTimeoutMs + 10);
			const err = await p;
			expect(err.code).toBe("BROWSER_LAUNCH_FAILED");
			expect(err.message).toContain("within 30s");
			finish(late);
			await Promise.resolve();
			await Promise.resolve();
			expect(late.closed).toBe(true);
		} finally {
			jest.useRealTimers();
		}
		const late2 = new MockBrowser();
		let finish2: (b: CloudBrowser) => void = () => undefined;
		const backend2 = createCloudCaptureBackend(env(), {
			launch: () => new Promise((res) => (finish2 = res)),
		});
		const ctl = new AbortController();
		const p2 = backend2.open(openOptions(ctl.signal)).catch((e) => e);
		ctl.abort();
		expect((await p2).code).toBe("CANCELLED");
		finish2(late2);
		await new Promise((r) => setTimeout(r, 0));
		expect(late2.closed).toBe(true);
	});

	it("a page that can't be opened closes the browser", async () => {
		const browser = new MockBrowser();
		browser.newPageError = new Error("Target.createTarget failed");
		const backend = createCloudCaptureBackend(env(), { launch: async () => browser });
		await expect(backend.open(openOptions())).rejects.toMatchObject({
			code: "BROWSER_LAUNCH_FAILED",
		});
		expect(browser.closed).toBe(true);
	});

	it("the real page driver runs over the adapter: snapshot gating is honored", async () => {
		const browser = new MockBrowser();
		const backend = createCloudCaptureBackend(env(), { launch: async () => browser });
		const session = await backend.open(openOptions());
		const cdp = browser.pages[0]?.session as MockSession;
		expect(
			await session.domSnapshot({ elementsVisited: 9_000, htmlChars: 100 }),
		).toBeNull();
		expect(
			await session.domSnapshot({ elementsVisited: 100, htmlChars: 5_000_000 }),
		).toBeNull();
		expect(cdp.methods()).not.toContain("DOMSnapshot.captureSnapshot");
		await session.domSnapshot({ elementsVisited: 100, htmlChars: 100 });
		expect(cdp.methods()).toContain("DOMSnapshot.captureSnapshot");
		await session.close();
		expect(browser.closed).toBe(true);
	});
});

describe("adaptCdpSession", () => {
	it("forwards send/on/off/detach", async () => {
		const s = new MockSession();
		s.responders["Runtime.evaluate"] = (p) => ({ result: { value: p.expression } });
		const cdp = adaptCdpSession(s);
		await expect(cdp.send("Runtime.evaluate", { expression: "1" })).resolves.toEqual({
			result: { value: "1" },
		});
		const seen: unknown[] = [];
		const off = cdp.on("Page.lifecycleEvent", (p) => seen.push(p));
		s.emit("Page.lifecycleEvent", { name: "load" });
		off();
		s.emit("Page.lifecycleEvent", { name: "again" });
		expect(seen).toEqual([{ name: "load" }]);
		expect(s.handlers.get("Page.lifecycleEvent")?.size).toBe(0);
		// A throwing handler doesn't break the emitter.
		cdp.on("X", () => {
			throw new Error("handler bug");
		});
		expect(() => s.emit("X", {})).not.toThrow();
		await cdp.detach();
		expect(s.detached).toBe(true);
	});

	it("maps puppeteer errors to CdpError: protocol code, closed session, timeout", async () => {
		const s = new MockSession();
		s.responders["Page.navigate"] = () => {
			throw Object.assign(new Error("Protocol error (Page.navigate): Cannot navigate"), {
				code: -32000,
			});
		};
		s.responders["Fetch.enable"] = () => {
			throw Object.assign(new Error("Protocol error: Target closed"), {
				name: "TargetCloseError",
			});
		};
		s.responders["DOM.getDocument"] = () => new Promise(() => undefined);
		const cdp = adaptCdpSession(s);
		const nav = await cdp.send("Page.navigate", {}).catch((e) => e);
		expect(nav).toBeInstanceOf(CdpError);
		expect(nav.code).toBe(-32000);
		const closed = await cdp.send("Fetch.enable", {}).catch((e) => e);
		expect(closed.sessionClosed).toBe(true);
		const slow = await cdp.send("DOM.getDocument", {}, 20).catch((e) => e);
		expect(slow.timedOut).toBe(true);
	});
});

describe("DoH resolver", () => {
	type Reply = { Status: number; Answer?: Array<{ name?: string; type: number; data: string }> };
	function mockFetch(answers: Record<string, Reply | Error | number>) {
		const calls: Array<{ url: string; headers: Record<string, string> }> = [];
		const fetch: NonNullable<DohResolverOptions["fetch"]> = async (url, init) => {
			calls.push({ url, headers: init.headers });
			const u = new URL(url);
			const key = `${u.searchParams.get("name")}/${u.searchParams.get("type")}`;
			const a = answers[key] ?? { Status: 0, Answer: [] };
			if (a instanceof Error) throw a;
			if (typeof a === "number") return { ok: false, status: a, text: async () => "" };
			return { ok: true, status: 200, text: async () => JSON.stringify(a) };
		};
		return { fetch, calls };
	}

	it("asks cloudflare-dns.com for A and AAAA with the JSON accept header, and caches per host", async () => {
		const { fetch, calls } = mockFetch({
			"example.com/A": { Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] },
			"example.com/AAAA": {
				Status: 0,
				Answer: [{ type: 28, data: "2606:2800:220:1:248:1893:25c8:1946" }],
			},
		});
		const resolve = createDohResolver({ fetch });
		expect(await resolve("Example.COM.")).toEqual([
			"93.184.216.34",
			"2606:2800:220:1:248:1893:25c8:1946",
		]);
		expect(calls).toHaveLength(2);
		expect(calls[0]?.url.startsWith(`${DOH_ENDPOINT}?name=example.com&type=`)).toBe(true);
		expect(calls[0]?.headers.accept).toBe("application/dns-json");
		await resolve("example.com");
		expect(calls).toHaveLength(2);
	});

	it("follows a CNAME chain that has no addresses in the same reply", async () => {
		const { fetch } = mockFetch({
			"www.shop.test/A": { Status: 0, Answer: [{ type: 5, data: "edge.cdn.test." }] },
			"edge.cdn.test/A": { Status: 0, Answer: [{ type: 1, data: "10.1.2.3" }] },
		});
		expect(await createDohResolver({ fetch })("www.shop.test")).toEqual(["10.1.2.3"]);
	});

	it("NXDOMAIN → no addresses; SERVFAIL, HTTP errors and network errors throw", async () => {
		const { fetch } = mockFetch({
			"gone.test/A": { Status: 3 },
			"gone.test/AAAA": { Status: 3 },
			"bad.test/A": { Status: 2 },
			"http.test/A": 500,
			"net.test/A": new Error("network down"),
		});
		const resolve = createDohResolver({ fetch });
		expect(await resolve("gone.test")).toEqual([]);
		for (const h of ["bad.test", "http.test", "net.test"])
			await expect(resolve(h)).rejects.toThrow();
	});

	it("times out after 3 s by default (the policy then fails closed)", async () => {
		const resolve = createDohResolver({
			timeoutMs: 20,
			fetch: (_url, init) =>
				new Promise((_res, rej) =>
					init.signal.addEventListener("abort", () => rej(new Error("aborted"))),
				),
		});
		await expect(resolve("slow.test")).rejects.toThrow("aborted");
	});

	it("never looks up .invalid names", async () => {
		const { fetch, calls } = mockFetch({});
		const resolve = createDohResolver({ fetch });
		expect(await resolve("html-import.invalid")).toEqual([]);
		expect(await resolve("x.INVALID.")).toEqual([]);
		const policy = createUrlPolicy({ mode: "cloud", resolveHost: resolve });
		expect(await policy.checkSubresource("https://html-import.invalid/logo.png")).toEqual({
			allow: false,
			reason: "invalid-host",
		});
		expect(calls).toHaveLength(0);
	});

	it("through the URL policy: private answers are blocked, failures fail closed", async () => {
		const { fetch } = mockFetch({
			"evil.example/A": {
				Status: 0,
				Answer: [
					{ type: 1, data: "93.184.216.34" },
					{ type: 1, data: "169.254.169.254" },
				],
			},
			"10.0.0.1.nip.io/A": { Status: 0, Answer: [{ type: 1, data: "10.0.0.1" }] },
			"down.example/A": new Error("network down"),
			"ok.example/A": { Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] },
		});
		const backend = createCloudCaptureBackend(env(), {
			resolveHost: createDohResolver({ fetch }),
		});
		const policy = createUrlPolicy({
			mode: "cloud",
			resolveHost: backend.resolveHost as NonNullable<typeof backend.resolveHost>,
		});
		await expect(policy.checkTarget("https://evil.example/")).rejects.toMatchObject({
			code: "PRIVATE_ADDRESS_BLOCKED",
		});
		await expect(policy.checkTarget("http://10.0.0.1.nip.io/")).rejects.toMatchObject({
			code: "PRIVATE_ADDRESS_BLOCKED",
		});
		await expect(policy.checkTarget("https://down.example/")).rejects.toMatchObject({
			code: "DNS_UNVERIFIED",
		});
		expect(await policy.checkSubresource("https://evil.example/a.png")).toEqual({
			allow: false,
			reason: "private-address",
		});
		expect(await policy.checkSubresource("https://ok.example/a.png")).toEqual({ allow: true });
	});
});

describe("quota (acquireCloudImportSlot)", () => {
	const TOKEN = "figu_abcdef0123456789-SECRET";

	it("counts per user per UTC day, with a two-day TTL; QUOTA_EXCEEDED at the limit", async () => {
		const e = env({ HTML_IMPORT_DAILY_LIMIT: "2" });
		const now = () => Date.UTC(2026, 10, 27, 23, 0);
		(await acquireCloudImportSlot(e, TOKEN, { now }))();
		(await acquireCloudImportSlot(e, TOKEN, { now }))();
		await expect(acquireCloudImportSlot(e, TOKEN, { now })).rejects.toMatchObject({
			code: "QUOTA_EXCEEDED",
			message: "Daily HTML import limit reached (2). Try tomorrow or use Local Mode.",
		});
		const keys = [...e.OAUTH_TOKENS.store.keys()];
		expect(keys).toHaveLength(1);
		expect(keys[0]).toMatch(/^htmlimport:[0-9a-f]{16}:2026-11-27$/);
		expect(e.OAUTH_TOKENS.puts.map((p) => p.value)).toEqual(["1", "2"]);
		expect(e.OAUTH_TOKENS.puts[0]?.options).toEqual({ expirationTtl: 172800 });
		// The next UTC day starts a new count.
		const tomorrow = () => Date.UTC(2026, 10, 28, 0, 30);
		(await acquireCloudImportSlot(e, TOKEN, { now: tomorrow }))();
		expect([...e.OAUTH_TOKENS.store.keys()][1]).toMatch(/:2026-11-28$/);
	});

	it("the quota key and every stored value never contain the raw token", async () => {
		const e = env();
		(await acquireCloudImportSlot(e, TOKEN))();
		const dump = JSON.stringify([...e.OAUTH_TOKENS.store.entries(), e.OAUTH_TOKENS.puts]);
		expect(dump).not.toContain("SECRET");
		expect(dump).not.toContain(TOKEN.slice(0, 12));
	});

	it("HTML_IMPORT_CLOUD=off → CLOUD_IMPORT_DISABLED; no token → CLOUD_AUTH_REQUIRED", async () => {
		await expect(
			acquireCloudImportSlot(env({ HTML_IMPORT_CLOUD: "off" }), TOKEN),
		).rejects.toMatchObject({ code: "CLOUD_IMPORT_DISABLED" });
		const e = env();
		await expect(acquireCloudImportSlot(e, undefined)).rejects.toMatchObject({
			code: "CLOUD_AUTH_REQUIRED",
			message:
				"HTML import in Cloud Mode needs a per-user sign-in (OAuth or a personal access token).",
		});
		await expect(acquireCloudImportSlot(e, "")).rejects.toMatchObject({
			code: "CLOUD_AUTH_REQUIRED",
		});
		expect(e.OAUTH_TOKENS.puts).toEqual([]);
	});

	it("a second concurrent import by the same user is BUSY until the first releases; other users aren't", async () => {
		const e = env();
		const release = await acquireCloudImportSlot(e, TOKEN);
		await expect(acquireCloudImportSlot(e, TOKEN)).rejects.toMatchObject({ code: "BUSY" });
		(await acquireCloudImportSlot(e, "another-user-token"))();
		release();
		release();
		(await acquireCloudImportSlot(e, TOKEN))();
		// The BUSY attempt didn't use up an import.
		expect(e.OAUTH_TOKENS.puts.filter((p) => p.key.includes(":")).length).toBe(3);
	});

	it("an unreadable KV fails closed (BUSY) and releases the in-memory slot; a bad limit uses the default", async () => {
		const e = env({ HTML_IMPORT_DAILY_LIMIT: "lots" });
		e.OAUTH_TOKENS.failGet = true;
		await expect(acquireCloudImportSlot(e, TOKEN)).rejects.toMatchObject({
			code: "BUSY",
			message: "Couldn't check the daily HTML import limit; try again shortly.",
		});
		e.OAUTH_TOKENS.failGet = false;
		for (let i = 0; i < 25; i++) (await acquireCloudImportSlot(e, TOKEN))();
		await expect(acquireCloudImportSlot(e, TOKEN)).rejects.toMatchObject({
			code: "QUOTA_EXCEEDED",
		});
	});

	it("HTML_IMPORT_DAILY_LIMIT=0 refuses every import", async () => {
		await expect(
			acquireCloudImportSlot(env({ HTML_IMPORT_DAILY_LIMIT: "0" }), TOKEN),
		).rejects.toMatchObject({ code: "QUOTA_EXCEEDED" });
	});
});

describe("Cloud pipeline memory", () => {
	it("releases image buffers after each viewport's upload (retained bytes 0 before the next viewport)", async () => {
		const figma = new MockFigma({
			fonts: [{ family: "Inter", style: "Regular" }],
			fileKey: "file-a",
		});
		const bridge = new FakeBridge([figma]);
		const backend = new FakeBackend({
			kind: "cloud-browser-rendering",
			raws: [paragraphsRaw(3), paragraphsRaw(3, { width: 390 })],
			resources: { "https://img.test/a.png": pngBytes(80, 60, 4000) },
		});
		const seen: Array<{ index: number; retained: number; uploads: number }> = [];
		const server = {
			tools: new Map<string, Any>(),
			registerTool(name: string, _c: unknown, handler: Any) {
				this.tools.set(name, handler);
			},
		};
		registerHtmlImportTools(server as never, async () => bridge.connector(), {
			isRemoteMode: true,
			getCaptureBackend: () => backend,
			acquireSlot: async () => () => undefined,
			logger: { info: () => undefined, warn: () => undefined },
			pipeline: {
				importId: () => "imp00000002",
				observeViewport: ({ index, retainedImageBytes }) =>
					seen.push({
						index,
						retained: retainedImageBytes,
						uploads: bridge.labels().filter((l) => l === "images").length,
					}),
			},
		});
		const r = await server.tools.get("figma_import_html")(
			{
				html: "<p>x</p>",
				viewports: [{ width: 800 }, { width: 390 }],
			},
			{},
		);
		const data = JSON.parse(r.content[0].text);
		expect(data.success).toBe(true);
		expect(seen.map((s) => s.retained)).toEqual([0, 0]);
		// The first viewport's images went to Figma before the second viewport loaded.
		expect(seen[0]?.uploads).toBeGreaterThanOrEqual(1);
		expect(data.browser).toBe("Cloudflare Browser Rendering");
		expect(backend.closed).toBe(1);
	});
});
