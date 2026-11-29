/**
 * CdpConnection over an in-memory transport (html.md §4.2.4, §16 cdp-connection.test.ts).
 */
import { ANY_SESSION, CdpConnection, CdpError } from "../../src/core/html-import/cdp/cdp-connection";
import { HtmlImportError } from "../../src/core/html-import/errors";
import { FakeTransport, tick } from "./fake-transport";

function setup(defaultTimeoutMs?: number): { t: FakeTransport; conn: CdpConnection } {
	const t = new FakeTransport();
	const conn = new CdpConnection(t, defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs });
	return { t, conn };
}

describe("CdpConnection", () => {
	it("sends monotonically increasing ids with method, params and sessionId", async () => {
		const { t, conn } = setup();
		void conn.send("Browser.getVersion").catch(() => undefined);
		void conn.send("Page.enable", undefined, { sessionId: "S1" }).catch(() => undefined);
		void conn.send("Runtime.evaluate", { expression: "1" }, { sessionId: "S1" }).catch(() => undefined);
		await tick();
		expect(t.sent).toEqual([
			{ id: 1, method: "Browser.getVersion", params: {} },
			{ id: 2, method: "Page.enable", params: {}, sessionId: "S1" },
			{ id: 3, method: "Runtime.evaluate", params: { expression: "1" }, sessionId: "S1" },
		]);
		conn.close();
	});

	it("correlates out-of-order responses", async () => {
		const { t, conn } = setup();
		const a = conn.send<{ v: string }>("A.a");
		const b = conn.send<{ v: string }>("B.b");
		const c = conn.send<{ v: string }>("C.c");
		await tick();
		t.reply(3, { result: { v: "c" } });
		t.reply(1, { result: { v: "a" } });
		t.reply(2, { result: { v: "b" } });
		await expect(Promise.all([a, b, c])).resolves.toEqual([{ v: "a" }, { v: "b" }, { v: "c" }]);
		expect(conn.pendingCount).toBe(0);
	});

	it("resolves an empty object when a reply has no result", async () => {
		const { t, conn } = setup();
		const p = conn.send("Page.enable");
		await tick();
		t.raw(JSON.stringify({ id: 1 }));
		await expect(p).resolves.toEqual({});
	});

	it("rejects with a CdpError carrying method and code", async () => {
		const { t, conn } = setup();
		const p = conn.send("Nope.method");
		await tick();
		t.reply(1, { error: { code: -32601, message: "'Nope.method' wasn't found" } });
		const err = await p.catch((e: unknown) => e);
		expect(err).toBeInstanceOf(CdpError);
		expect(err).toMatchObject({ method: "Nope.method", code: -32601, timedOut: false });
		expect((err as Error).message).toContain("wasn't found");
	});

	it("routes events by sessionId", async () => {
		const { t, conn } = setup();
		const browser: unknown[] = [];
		const s1: unknown[] = [];
		const s2: unknown[] = [];
		const any: Array<[unknown, string | undefined]> = [];
		conn.on("Target.targetCreated", (p) => browser.push(p));
		conn.on("Page.loadEventFired", (p) => s1.push(p), "S1");
		conn.on("Page.loadEventFired", (p) => s2.push(p), "S2");
		conn.on("Network.webSocketCreated", (p, sid) => any.push([p, sid]), ANY_SESSION);
		t.event("Target.targetCreated", { n: 1 });
		t.event("Page.loadEventFired", { n: 2 }, "S1");
		t.event("Page.loadEventFired", { n: 3 }, "S2");
		t.event("Page.loadEventFired", { n: 4 });
		t.event("Network.webSocketCreated", { n: 5 }, "S9");
		t.event("Network.webSocketCreated", { n: 6 });
		expect(browser).toEqual([{ n: 1 }]);
		expect(s1).toEqual([{ n: 2 }]);
		expect(s2).toEqual([{ n: 3 }]);
		// ANY_SESSION covers sessions, not browser-level events.
		expect(any).toEqual([[{ n: 5 }, "S9"]]);
	});

	it("unsubscribes and survives a throwing handler", () => {
		const { t, conn } = setup();
		const seen: number[] = [];
		conn.on("E.e", () => {
			throw new Error("bad handler");
		});
		const off = conn.on("E.e", (p: { n: number }) => seen.push(p.n));
		t.event("E.e", { n: 1 });
		off();
		t.event("E.e", { n: 2 });
		expect(seen).toEqual([1]);
	});

	it("per-call timeout rejects and frees the slot", async () => {
		jest.useFakeTimers();
		try {
			const { t, conn } = setup();
			const p = conn.send("Slow.call", {}, { timeoutMs: 1000 });
			expect(conn.pendingCount).toBe(1);
			jest.advanceTimersByTime(1001);
			const err = await p.catch((e: unknown) => e);
			expect(err).toBeInstanceOf(CdpError);
			expect(err).toMatchObject({ method: "Slow.call", timedOut: true });
			expect(conn.pendingCount).toBe(0);
			// A late reply for the timed-out id is ignored.
			t.reply(1, { result: { late: true } });
			expect(conn.pendingCount).toBe(0);
		} finally {
			jest.useRealTimers();
		}
	});

	it("uses the default timeout when none is given", async () => {
		jest.useFakeTimers();
		try {
			const { conn } = setup(500);
			const p = conn.send("X.y");
			jest.advanceTimersByTime(501);
			await expect(p).rejects.toMatchObject({ timedOut: true });
		} finally {
			jest.useRealTimers();
		}
	});

	it("rejects on abort with CANCELLED, or with the signal's HtmlImportError reason", async () => {
		const { conn } = setup();
		const ac = new AbortController();
		const p = conn.send("X.y", {}, { signal: ac.signal });
		ac.abort();
		await expect(p).rejects.toMatchObject({ code: "CANCELLED" });
		expect(conn.pendingCount).toBe(0);
		const budget = new AbortController();
		budget.abort(new HtmlImportError("TOTAL_TIMEOUT", "out of time"));
		await expect(conn.send("X.z", {}, { signal: budget.signal })).rejects.toMatchObject({ code: "TOTAL_TIMEOUT" });
	});

	it("transport close rejects pending with BROWSER_CLOSED, and later sends fail fast", async () => {
		const { t, conn } = setup();
		const a = conn.send("A.a");
		const b = conn.send("B.b", {}, { sessionId: "S1" });
		const closed = jest.fn();
		conn.onClose(closed);
		t.emitClose(new Error("EPIPE"));
		for (const p of [a, b]) {
			const err = await p.catch((e: unknown) => e);
			expect(err).toBeInstanceOf(HtmlImportError);
			expect(err).toMatchObject({ code: "BROWSER_CLOSED", message: "The browser closed unexpectedly." });
		}
		expect(closed).toHaveBeenCalledTimes(1);
		expect(conn.isClosed).toBe(true);
		await expect(conn.send("C.c")).rejects.toMatchObject({ code: "BROWSER_CLOSED" });
	});

	// Found live: a managed Chrome dropped the DevTools pipe ~6 s after launch and printed why on stderr,
	// sometimes just after the pipe closed. The import reported only "The browser closed unexpectedly."
	it("closeReason names why the browser closed, even when its evidence arrives just after the close", async () => {
		const t = new FakeTransport();
		let stderr = "";
		const blocked = new HtmlImportError("BROWSER_CLOSED", "policy disallows remote debugging", "use another build");
		const conn = new CdpConnection(t, { closeReason: () => (stderr.includes("disallowed") ? blocked : null), closeGraceMs: 20 });
		const p = conn.send("Runtime.evaluate");
		t.emitClose();
		// Calls made during the grace period wait for the reason too.
		const later = conn.send("Page.navigate");
		stderr = "DevTools remote debugging is disallowed by the system admin.";
		await expect(p).rejects.toBe(blocked);
		await expect(later).rejects.toBe(blocked);
		expect(conn.isClosed).toBe(true);

		// No reason found: the generic error, after the grace period.
		const t2 = new FakeTransport();
		const conn2 = new CdpConnection(t2, { closeReason: () => null, closeGraceMs: 5 });
		const q = conn2.send("A.a");
		t2.emitClose();
		await expect(q).rejects.toMatchObject({ code: "BROWSER_CLOSED", message: "The browser closed unexpectedly." });
	});

	it("keeps an HtmlImportError close reason (PROTOCOL_ERROR from the transport)", async () => {
		const { t, conn } = setup();
		const p = conn.send("A.a");
		t.emitClose(new HtmlImportError("PROTOCOL_ERROR", "too big"));
		await expect(p).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
	});

	it("unparsable JSON → PROTOCOL_ERROR, closes the transport and rejects pending", async () => {
		const { t, conn } = setup();
		const p = conn.send("A.a");
		t.raw("{not json");
		await expect(p).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
		expect(t.closed).toBe(true);
		const t2 = new FakeTransport();
		const c2 = new CdpConnection(t2);
		const p2 = c2.send("A.a");
		t2.raw("42");
		await expect(p2).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
	});

	it("a failing transport send rejects that call", async () => {
		const { t, conn } = setup();
		t.failSend = new Error("write after end");
		await expect(conn.send("A.a")).rejects.toMatchObject({ code: "BROWSER_CLOSED" });
		expect(conn.pendingCount).toBe(0);
	});

	it("rejects calls on a session when it detaches", async () => {
		const { t, conn } = setup();
		const onS1 = conn.send("Runtime.evaluate", {}, { sessionId: "S1" });
		const onS2 = conn.send("Runtime.evaluate", {}, { sessionId: "S2" });
		await tick();
		t.event("Target.detachedFromTarget", { sessionId: "S1", targetId: "T1" });
		await expect(onS1).rejects.toMatchObject({ sessionClosed: true, method: "Runtime.evaluate" });
		expect(conn.pendingCount).toBe(1);
		t.reply(2, { result: { ok: true } });
		await expect(onS2).resolves.toEqual({ ok: true });
	});

	it("close() is idempotent and closes the transport", async () => {
		const { t, conn } = setup();
		const p = conn.send("A.a");
		conn.close();
		conn.close();
		expect(t.closed).toBe(true);
		await expect(p).rejects.toMatchObject({ code: "BROWSER_CLOSED" });
		const late = jest.fn();
		conn.onClose(late);
		await tick();
		expect(late).toHaveBeenCalledTimes(1);
	});
});

describe("waitForEvent", () => {
	it("resolves with the first event that matches the predicate on the session", async () => {
		const { t, conn } = setup();
		const p = conn.waitForEvent<{ name: string }>("Page.lifecycleEvent", {
			sessionId: "S1",
			predicate: (e) => e.name === "load",
			timeoutMs: 1000,
		});
		t.event("Page.lifecycleEvent", { name: "load" }, "S2");
		t.event("Page.lifecycleEvent", { name: "DOMContentLoaded" }, "S1");
		t.event("Page.lifecycleEvent", { name: "load" }, "S1");
		await expect(p).resolves.toEqual({ name: "load" });
	});

	it("treats a throwing predicate as no match", async () => {
		const { t, conn } = setup();
		const p = conn.waitForEvent<{ n: number }>("E.e", {
			predicate: (e) => {
				if (e.n === 1) throw new Error("x");
				return true;
			},
			timeoutMs: 1000,
		});
		t.event("E.e", { n: 1 });
		t.event("E.e", { n: 2 });
		await expect(p).resolves.toEqual({ n: 2 });
	});

	it("times out with a CdpError and unsubscribes", async () => {
		jest.useFakeTimers();
		try {
			const { t, conn } = setup();
			const p = conn.waitForEvent("E.e", { timeoutMs: 100 });
			jest.advanceTimersByTime(101);
			await expect(p).rejects.toMatchObject({ timedOut: true, method: "E.e" });
			// A later event must not throw or resolve anything.
			t.event("E.e", {});
		} finally {
			jest.useRealTimers();
		}
	});

	it("rejects on abort and on close", async () => {
		const { t, conn } = setup();
		const ac = new AbortController();
		const aborted = conn.waitForEvent("E.e", { timeoutMs: 10_000, signal: ac.signal });
		ac.abort();
		await expect(aborted).rejects.toMatchObject({ code: "CANCELLED" });
		const pre = new AbortController();
		pre.abort();
		await expect(conn.waitForEvent("E.e", { timeoutMs: 10, signal: pre.signal })).rejects.toMatchObject({
			code: "CANCELLED",
		});
		const closing = conn.waitForEvent("E.e", { timeoutMs: 10_000 });
		t.emitClose();
		await expect(closing).rejects.toMatchObject({ code: "BROWSER_CLOSED" });
		await expect(conn.waitForEvent("E.e", { timeoutMs: 10 })).rejects.toMatchObject({ code: "BROWSER_CLOSED" });
	});
});

describe("pageSession", () => {
	it("binds send/on to the session and detach drops subscriptions", async () => {
		const { t, conn } = setup();
		t.responder = (m) => ({ result: { echo: m.method } });
		const page = conn.pageSession("S7");
		await expect(page.send("Page.enable", { a: 1 }, 1234)).resolves.toEqual({ echo: "Page.enable" });
		expect(t.sent[0]).toEqual({ id: 1, method: "Page.enable", params: { a: 1 }, sessionId: "S7" });
		const seen: unknown[] = [];
		const off = page.on("Page.frameNavigated", (p) => seen.push(p));
		page.on("Page.loadEventFired", (p) => seen.push(p));
		t.event("Page.frameNavigated", { f: 1 }, "S7");
		t.event("Page.frameNavigated", { f: 2 }, "S8");
		off();
		t.event("Page.frameNavigated", { f: 3 }, "S7");
		await page.detach();
		t.event("Page.loadEventFired", { l: 1 }, "S7");
		expect(seen).toEqual([{ f: 1 }]);
		expect(t.last()).toMatchObject({ method: "Target.detachFromTarget", params: { sessionId: "S7" } });
		expect(t.last().sessionId).toBeUndefined();
	});

	it("detach after close doesn't send", async () => {
		const { t, conn } = setup();
		const page = conn.pageSession("S1");
		conn.close();
		await expect(page.detach()).resolves.toBeUndefined();
		expect(t.sent).toEqual([]);
	});
});
