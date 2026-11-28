/**
 * Network bookkeeping (html.md §4.4.5, §13.7): idle detection across sessions and the bridge-port
 * WebSocket watcher; plus the base64 helpers the driver decodes CDP payloads with.
 */
import {
	base64DecodedLength,
	base64ToBytes,
	bytesToBase64,
	utf8ToBase64,
} from "../../src/core/html-import/base64";
import {
	isProtectedLocalUrl,
	NetworkTracker,
} from "../../src/core/html-import/cdp/network-tracker";
import { FakeCdp } from "./fake-cdp";

describe("isProtectedLocalUrl", () => {
	const ports = [9223, 9224, 3845];
	it.each([
		["ws://127.0.0.1:9224/", true],
		["ws://localhost:9223", true],
		["wss://LOCALHOST.:9224/x", true],
		["ws://[::1]:9224", true],
		["ws://127.1.2.3:3845", true],
		["ws://app.localhost:9223", true],
		["ws://0.0.0.0:9224", true],
		["ws://[::ffff:127.0.0.1]:9224", true],
		["ws://127.0.0.1:3000", false],
		// Any host on a protected port: names that resolve to loopback (lvh.me, localtest.me,
		// /etc/hosts aliases), the unspecified address and LAN addresses prove nothing by name.
		["ws://lvh.me:9224", true],
		["ws://localtest.me:9223/", true],
		["ws://127.0.0.1.nip.io:9224", true],
		["ws://[::]:9224", true],
		["ws://example.com:9224", true],
		["ws://10.0.0.2:9224", true],
		["wss://example.com/", false],
		["ws://lvh.me:3000", false],
		["ftp://127.0.0.1:9224", false],
		["not a url", false],
	])("%s → %s", (url, expected) => {
		expect(isProtectedLocalUrl(url, ports)).toBe(expected);
	});

	it("default ports count, and an empty list protects nothing", () => {
		expect(isProtectedLocalUrl("ws://localhost/", [80])).toBe(true);
		expect(isProtectedLocalUrl("wss://localhost/", [443])).toBe(true);
		expect(isProtectedLocalUrl("ws://127.0.0.1:9224", [])).toBe(false);
	});
});

describe("NetworkTracker", () => {
	function setup() {
		const onProtectedSocket = jest.fn();
		const tracker = new NetworkTracker({
			protectedPorts: [9224],
			onProtectedSocket,
		});
		const page = new FakeCdp("page");
		const child = new FakeCdp("child");
		tracker.attach(page, "page");
		tracker.attach(child, "C1");
		return { tracker, page, child, onProtectedSocket };
	}

	it("counts requests across sessions, ignores streams, and treats a redirect as the same request", () => {
		const { tracker, page, child } = setup();
		page.emit("Network.requestWillBeSent", { requestId: "1", type: "Script" });
		child.emit("Network.requestWillBeSent", { requestId: "1", type: "Image" });
		page.emit("Network.requestWillBeSent", {
			requestId: "1",
			type: "Script",
			redirectResponse: {},
		});
		page.emit("Network.requestWillBeSent", {
			requestId: "ws",
			type: "WebSocket",
		});
		page.emit("Network.requestWillBeSent", {
			requestId: "es",
			type: "EventSource",
		});
		expect(tracker.inflightCount).toBe(2);
		page.emit("Network.loadingFinished", { requestId: "1" });
		child.emit("Network.loadingFailed", { requestId: "1" });
		expect(tracker.inflightCount).toBe(0);
		page.emit("Network.requestWillBeSent", { requestId: "2" });
		tracker.reset();
		expect(tracker.inflightCount).toBe(0);
	});

	it("waitForIdle resolves after the quiet period and false at maxMs", async () => {
		const { tracker, page } = setup();
		page.emit("Network.requestWillBeSent", { requestId: "1" });
		setTimeout(
			() => page.emit("Network.loadingFinished", { requestId: "1" }),
			60,
		);
		const t0 = Date.now();
		expect(
			await tracker.waitForIdle({ quietMs: 80, maxMs: 2000, maxInflight: 0 }),
		).toBe(true);
		expect(Date.now() - t0).toBeGreaterThanOrEqual(130);
		page.emit("Network.requestWillBeSent", { requestId: "stuck" });
		expect(
			await tracker.waitForIdle({ quietMs: 50, maxMs: 150, maxInflight: 0 }),
		).toBe(false);
		// One long poll allowed in flight.
		expect(
			await tracker.waitForIdle({ quietMs: 30, maxMs: 1000, maxInflight: 1 }),
		).toBe(true);
	});

	it("an already idle page is idle at once", async () => {
		const { tracker } = setup();
		// Quiet for longer than quietMs already: no further wait. Waiting would take ≥ 500 ms;
		// the bound leaves room for a loaded machine (measured: ~0 ms).
		await new Promise((r) => setTimeout(r, 600));
		const t0 = Date.now();
		expect(
			await tracker.waitForIdle({ quietMs: 500, maxMs: 5000, maxInflight: 0 }),
		).toBe(true);
		expect(Date.now() - t0).toBeLessThan(450);
	});

	it("calls back for protected sockets from any session, not for others", () => {
		const { page, child, onProtectedSocket } = setup();
		page.emit("Network.webSocketCreated", { url: "wss://example.com/" });
		page.emit("Network.webSocketCreated", { url: "ws://127.0.0.1:5000" });
		expect(onProtectedSocket).not.toHaveBeenCalled();
		page.emit("Network.webSocketCreated", { url: "ws://lvh.me:9224/" });
		expect(onProtectedSocket).toHaveBeenCalledWith("ws://lvh.me:9224/");
		child.emit("Network.webSocketCreated", { url: "ws://127.0.0.1:9224/" });
		expect(onProtectedSocket).toHaveBeenCalledWith("ws://127.0.0.1:9224/");
	});
});

describe("base64 helpers", () => {
	const bytes = new Uint8Array([0, 1, 2, 250, 255, 128, 64]);

	it("round-trips bytes and encodes UTF-8 text", () => {
		expect(Array.from(base64ToBytes(bytesToBase64(bytes)))).toEqual(
			Array.from(bytes),
		);
		expect(
			Buffer.from(utf8ToBase64("héllo ✓"), "base64").toString("utf8"),
		).toBe("héllo ✓");
		expect(base64DecodedLength(bytesToBase64(bytes))).toBe(bytes.length);
		expect(base64DecodedLength("")).toBe(0);
		expect(base64DecodedLength("AQ==")).toBe(1);
	});

	it("works without Buffer (Workers) through chunked atob/btoa", () => {
		const saved = (globalThis as { Buffer?: unknown }).Buffer;
		try {
			(globalThis as { Buffer?: unknown }).Buffer = undefined;
			const big = new Uint8Array(100_000).map((_, i) => i % 256);
			const b64 = bytesToBase64(big);
			expect(b64).toBe((saved as typeof Buffer).from(big).toString("base64"));
			expect(Array.from(base64ToBytes(b64).slice(0, 300))).toEqual(
				Array.from(big.slice(0, 300)),
			);
		} finally {
			(globalThis as { Buffer?: unknown }).Buffer = saved;
		}
	});
});
