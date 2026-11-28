/**
 * Attach mode (html.md §4.2.6): local/ws-transport.ts and local/attach-backend.ts against a fake
 * Chrome DevTools endpoint on 127.0.0.1 (a real `ws` server and a real /json/version HTTP server).
 * Never touches a real browser or any Desktop Bridge port: every server listens on port 0.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket as ServerSocket } from "ws";
import { limitsFor } from "../../src/core/html-import/limits";
import {
	attachActionsAllowed,
	closeAllAttachCaptures,
	createAttachCaptureBackend,
	parseCdpEndpoint,
	resetAttachBackendForTests,
} from "../../src/core/html-import/local/attach-backend";
import {
	closeAllLocalCaptures,
	resetLocalBackendForTests,
} from "../../src/core/html-import/local/local-backend";
import { connectWsTransport } from "../../src/core/html-import/local/ws-transport";
import type {
	CaptureOpenOptions,
	DriverOptions,
} from "../../src/core/html-import/types";
import { createUrlPolicy } from "../../src/core/html-import/url-policy";
import { WarningCollector } from "../../src/core/html-import/warnings";

// biome-ignore lint/suspicious/noExplicitAny: CDP messages are untyped JSON.
type Any = any;

interface FakeChrome {
	wsUrl: string;
	httpUrl: string;
	/** Every CDP message received: method, params and sessionId. */
	received: Array<{ method: string; params: Any; sessionId?: string }>;
	sockets: Set<ServerSocket>;
	/** Override replies per method. */
	replies: Record<string, (params: Any, sessionId?: string) => Any>;
	versionBody: () => Any;
	close(): Promise<void>;
}

async function startFakeChrome(): Promise<FakeChrome> {
	const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	await new Promise<void>((res) => wss.once("listening", () => res()));
	const wsPort = (wss.address() as AddressInfo).port;
	const fake: FakeChrome = {
		wsUrl: `ws://127.0.0.1:${wsPort}/devtools/browser/abc`,
		httpUrl: "",
		received: [],
		sockets: new Set(),
		replies: {},
		versionBody: () => ({ webSocketDebuggerUrl: fake.wsUrl }),
		close: async () => undefined,
	};
	let nextTarget = 1;
	wss.on("connection", (socket) => {
		fake.sockets.add(socket);
		socket.on("close", () => fake.sockets.delete(socket));
		socket.on("message", (data) => {
			const msg = JSON.parse(String(data));
			fake.received.push({ method: msg.method, params: msg.params, sessionId: msg.sessionId });
			let result: Any = {};
			const custom = fake.replies[msg.method];
			if (custom) result = custom(msg.params, msg.sessionId);
			else if (msg.method === "Browser.getVersion")
				result = {
					protocolVersion: "1.3",
					product: "Chrome/158.0.8127.88",
					revision: "r",
					userAgent: "Mozilla/5.0 (Macintosh) Chrome/158.0.8127.88 Safari/537.36",
					jsVersion: "15",
				};
			else if (msg.method === "Target.createTarget") result = { targetId: `T${nextTarget++}` };
			else if (msg.method === "Target.attachToTarget") result = { sessionId: `S-${msg.params.targetId}` };
			else if (msg.method === "Page.getFrameTree") result = { frameTree: { frame: { id: "F1" } } };
			socket.send(JSON.stringify({ id: msg.id, result, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) }));
		});
	});
	const http: Server = createServer((req, res) => {
		if (req.url === "/json/version") {
			res.setHeader("content-type", "application/json");
			res.end(JSON.stringify(fake.versionBody()));
		} else {
			res.statusCode = 404;
			res.end();
		}
	});
	await new Promise<void>((res) => http.listen(0, "127.0.0.1", () => res()));
	fake.httpUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
	fake.close = async () => {
		for (const s of fake.sockets) s.terminate();
		await new Promise<void>((res) => wss.close(() => res()));
		await new Promise<void>((res) => http.close(() => res()));
	};
	return fake;
}

function openOptions(signal = new AbortController().signal): CaptureOpenOptions {
	return {
		signal,
		mode: "local",
		policy: createUrlPolicy({ mode: "local" }),
		limits: limitsFor("local"),
		protectedLocalPorts: [9223],
		warnings: new WarningCollector(),
	};
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

let chrome: FakeChrome;
beforeEach(async () => {
	resetAttachBackendForTests();
	resetLocalBackendForTests();
	chrome = await startFakeChrome();
});
afterEach(async () => {
	await closeAllAttachCaptures();
	await chrome.close();
});

describe("parseCdpEndpoint", () => {
	it("accepts loopback http and ws URLs only", () => {
		expect(parseCdpEndpoint("http://127.0.0.1:9222").kind).toBe("http");
		expect(parseCdpEndpoint("http://localhost:9222/").kind).toBe("http");
		expect(parseCdpEndpoint("ws://[::1]:9222/devtools/browser/x").kind).toBe("ws");
		for (const bad of [
			"http://192.168.1.5:9222",
			"http://example.com:9222",
			"http://user:pw@127.0.0.1:9222",
			"ftp://127.0.0.1:9222",
			"not a url",
			"",
			undefined,
		])
			expect(() => parseCdpEndpoint(bad)).toThrow(
				expect.objectContaining({ code: "INVALID_INPUT" }),
			);
	});

	it("reads the actions opt-in", () => {
		expect(attachActionsAllowed({ FIGMA_HTML_IMPORT_CDP_ALLOW_ACTIONS: "1" })).toBe(true);
		expect(attachActionsAllowed({ FIGMA_HTML_IMPORT_CDP_ALLOW_ACTIONS: "0" })).toBe(false);
		expect(attachActionsAllowed({})).toBe(false);
		expect(
			createAttachCaptureBackend({ env: { FIGMA_HTML_IMPORT_CDP_ALLOW_ACTIONS: "1" } })
				.allowStateChangingActions,
		).toBe(true);
		expect(createAttachCaptureBackend({ env: {} }).allowStateChangingActions).toBe(false);
	});
});

describe("attach backend", () => {
	it("a remote CDP URL fails with INVALID_INPUT before any network call", async () => {
		const fetch = jest.fn();
		const backend = createAttachCaptureBackend({
			env: { FIGMA_HTML_IMPORT_CDP_URL: "http://10.0.0.8:9222" },
			fetch,
		});
		await expect(backend.open(openOptions())).rejects.toMatchObject({ code: "INVALID_INPUT" });
		expect(fetch).not.toHaveBeenCalled();
	});

	it("http URL: /json/version → browser socket → one background tab; close closes only that tab", async () => {
		let driverOpts: DriverOptions | undefined;
		const backend = createAttachCaptureBackend({
			env: { FIGMA_HTML_IMPORT_CDP_URL: chrome.httpUrl },
			createDriver: (_page, o) => {
				driverOpts = o;
				return { browserVersion: o.versionInfo.product, close: async () => o.extraClose() } as Any;
			},
		});
		expect(backend.kind).toBe("local-attach");
		const session = await backend.open(openOptions());
		expect(driverOpts).toMatchObject({ mode: "local", backendKind: "local-attach" });
		expect(driverOpts?.versionInfo.product).toBe("Chrome/158.0.8127.88");
		const create = chrome.received.find((m) => m.method === "Target.createTarget");
		expect(create?.params).toEqual({ url: "about:blank", background: true });
		const util = await driverOpts?.openUtilityPage();
		expect(chrome.received.filter((m) => m.method === "Target.createTarget")).toHaveLength(2);
		await util?.close();
		await session.close();
		await tick();
		const closed = chrome.received.filter((m) => m.method === "Target.closeTarget").map((m) => m.params.targetId);
		expect(closed).toEqual(expect.arrayContaining(["T1", "T2"]));
		expect(chrome.received.map((m) => m.method)).not.toContain("Browser.close");
		expect(chrome.sockets.size).toBe(0);
	});

	it("ws URL is used directly (no /json/version)", async () => {
		const fetch = jest.fn();
		const backend = createAttachCaptureBackend({
			env: { FIGMA_HTML_IMPORT_CDP_URL: chrome.wsUrl },
			fetch,
			createDriver: (_p, o) => ({ close: async () => o.extraClose() }) as Any,
		});
		const session = await backend.open(openOptions());
		expect(fetch).not.toHaveBeenCalled();
		await session.close();
	});

	it("refuses a /json/version answer that points off this computer", async () => {
		chrome.versionBody = () => ({ webSocketDebuggerUrl: "ws://203.0.113.9:9222/devtools/browser/x" });
		const backend = createAttachCaptureBackend({
			env: { FIGMA_HTML_IMPORT_CDP_URL: chrome.httpUrl },
			createDriver: (_p, o) => ({ close: async () => o.extraClose() }) as Any,
		});
		await expect(backend.open(openOptions())).rejects.toMatchObject({ code: "INVALID_INPUT" });
		expect(chrome.received).toEqual([]);
	});

	it("nothing listening → BROWSER_LAUNCH_FAILED with the setup hint", async () => {
		const port = Number(new URL(chrome.httpUrl).port);
		await chrome.close();
		const backend = createAttachCaptureBackend({
			env: { FIGMA_HTML_IMPORT_CDP_URL: `http://127.0.0.1:${port}` },
		});
		const err = await backend.open(openOptions()).catch((e) => e);
		expect(err.code).toBe("BROWSER_LAUNCH_FAILED");
		expect(err.hint).toContain("--remote-debugging-port=9222");
		chrome = await startFakeChrome();
	});

	it("one attach capture at a time; closeAllLocalCaptures closes its tab at shutdown", async () => {
		const backend = createAttachCaptureBackend({
			env: { FIGMA_HTML_IMPORT_CDP_URL: chrome.wsUrl },
			createDriver: (_p, o) => ({ close: async () => o.extraClose() }) as Any,
		});
		await backend.open(openOptions());
		await expect(backend.open(openOptions())).rejects.toMatchObject({ code: "BUSY" });
		await closeAllLocalCaptures();
		await tick();
		expect(chrome.received.filter((m) => m.method === "Target.closeTarget")).toHaveLength(1);
		// Released: a new capture can start.
		const again = await backend.open(openOptions());
		await again.close();
	});

	it("the real page driver over the socket never sends what attach mode forbids", async () => {
		const backend = createAttachCaptureBackend({ env: { FIGMA_HTML_IMPORT_CDP_URL: chrome.httpUrl } });
		const session = await backend.open(openOptions());
		await session.emulate({
			width: 800,
			height: 600,
			deviceScaleFactor: 1,
			mobile: false,
			colorScheme: "light",
			reducedMotion: true,
			javascript: true,
		});
		const methods = chrome.received.filter((m) => m.sessionId === "S-T1").map((m) => m.method);
		expect(methods).toContain("Fetch.enable");
		expect(methods).toContain("Emulation.setDeviceMetricsOverride");
		for (const forbidden of [
			"Security.setIgnoreCertificateErrors",
			"Page.setBypassCSP",
			"Page.addScriptToEvaluateOnNewDocument",
			"Fetch.fulfillRequest",
			"Network.setBypassServiceWorker",
		])
			expect(methods).not.toContain(forbidden);
		await session.close();
		await tick();
		expect(chrome.received.map((m) => m.method)).not.toContain("Browser.close");
	});
});

describe("ws transport", () => {
	it("round-trips text frames; close fires once; send after close → BROWSER_CLOSED", async () => {
		chrome.replies["Echo"] = (p) => p;
		const t = await connectWsTransport(chrome.wsUrl, { maxPayload: 1 << 20, handshakeTimeoutMs: 2000 });
		const got: string[] = [];
		t.onMessage((m) => got.push(m));
		const closes: unknown[] = [];
		t.onClose((e) => closes.push(e));
		await t.send(JSON.stringify({ id: 1, method: "Echo", params: { a: "é" } }));
		await tick();
		expect(JSON.parse(got[0] as string)).toEqual({ id: 1, result: { a: "é" } });
		t.close();
		t.close();
		expect(closes).toEqual([undefined]);
		await expect(t.send("{}")).rejects.toMatchObject({ code: "BROWSER_CLOSED" });
	});

	it("a message over maxPayload → PROTOCOL_ERROR", async () => {
		chrome.replies["Big"] = () => ({ s: "x".repeat(5000) });
		const t = await connectWsTransport(chrome.wsUrl, { maxPayload: 1024, handshakeTimeoutMs: 2000 });
		const closed = new Promise<Any>((res) => t.onClose((e) => res(e)));
		t.onMessage(() => undefined);
		await t.send(JSON.stringify({ id: 1, method: "Big" }));
		expect(await closed).toMatchObject({ code: "PROTOCOL_ERROR" });
	});

	it("connection refused → BROWSER_LAUNCH_FAILED; an aborted connect → CANCELLED", async () => {
		const port = Number(new URL(chrome.wsUrl).port);
		const err = await connectWsTransport("ws://127.0.0.1:1/devtools/browser/x", {
			maxPayload: 1024,
			handshakeTimeoutMs: 1000,
		}).catch((e) => e);
		expect(err.code).toBe("BROWSER_LAUNCH_FAILED");
		expect(err.message).not.toContain("/devtools/browser/x");
		const ctl = new AbortController();
		const p = connectWsTransport(`ws://127.0.0.1:${port}/devtools/browser/abc`, {
			maxPayload: 1024,
			handshakeTimeoutMs: 1000,
			signal: ctl.signal,
		}).catch((e) => e);
		ctl.abort();
		expect((await p).code).toBe("CANCELLED");
	});
});
