/**
 * PipeTransport over in-memory streams (html.md §4.2.3, §16 pipe-transport.test.ts).
 */
import { PassThrough, Writable } from "node:stream";
import { CdpConnection } from "../../src/core/html-import/cdp/cdp-connection";
import { PipeTransport } from "../../src/core/html-import/local/pipe-transport";

const MB = 1024 * 1024;

function setup(maxFrameBytes = 64 * MB, concat?: (list: Buffer[], total: number) => Buffer) {
	const toChrome = new PassThrough();
	const fromChrome = new PassThrough();
	const transport = new PipeTransport(toChrome, fromChrome, concat ? { maxFrameBytes, concat } : { maxFrameBytes });
	const messages: string[] = [];
	transport.onMessage((m) => messages.push(m));
	/** Feeds bytes synchronously, exactly as given (no stream re-chunking). */
	const feed = (...chunks: Array<Buffer | string>): void => {
		for (const c of chunks) fromChrome.emit("data", typeof c === "string" ? Buffer.from(c, "utf8") : c);
	};
	return { toChrome, fromChrome, transport, messages, feed };
}

describe("PipeTransport framing", () => {
	it("splits NUL-framed messages, several per chunk", () => {
		const { messages, feed } = setup();
		feed('{"a":1}\0{"b":2}\0{"c":3}\0');
		expect(messages).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
	});

	it("joins a message split across chunks", () => {
		const { messages, feed } = setup();
		feed('{"id":1,"res', 'ult":{"v"', ':"x"}}\0{"id"', ":2}\0");
		expect(messages).toEqual(['{"id":1,"result":{"v":"x"}}', '{"id":2}']);
	});

	it("keeps multi-byte UTF-8 intact across chunk boundaries", () => {
		const { messages, feed } = setup();
		const text = '{"t":"é漢字🙂"}';
		const bytes = Buffer.concat([Buffer.from(text, "utf8"), Buffer.from([0])]);
		// Split inside every multi-byte sequence, one byte at a time.
		const chunks: Buffer[] = [];
		for (let i = 0; i < bytes.length; i++) chunks.push(bytes.subarray(i, i + 1));
		feed(...chunks);
		expect(messages).toEqual([text]);
	});

	it("holds messages that arrive before onMessage is wired", () => {
		const toChrome = new PassThrough();
		const fromChrome = new PassThrough();
		const transport = new PipeTransport(toChrome, fromChrome, { maxFrameBytes: MB });
		fromChrome.emit("data", Buffer.from('{"early":1}\0'));
		const got: string[] = [];
		transport.onMessage((m) => got.push(m));
		expect(got).toEqual(['{"early":1}']);
	});

	it("writes JSON + NUL", async () => {
		const { toChrome, transport } = setup();
		const out: Buffer[] = [];
		toChrome.on("data", (c: Buffer) => out.push(c));
		await transport.send('{"id":1,"method":"Browser.getVersion"}');
		await new Promise((r) => setImmediate(r));
		expect(Buffer.concat(out).toString("utf8")).toBe('{"id":1,"method":"Browser.getVersion"}\0');
	});

	it("a 20 MB frame fed in 64 KB chunks completes quickly and copies ≤ 2× its size", () => {
		let copied = 0;
		const { messages, feed } = setup(64 * MB, (list, total) => {
			copied += total;
			return Buffer.concat(list, total);
		});
		const payload = `{"id":1,"result":{"v":"${"x".repeat(20 * MB)}"}}`;
		const frame = Buffer.concat([Buffer.from(payload, "utf8"), Buffer.from([0])]);
		const chunks: Buffer[] = [];
		for (let i = 0; i < frame.length; i += 64 * 1024) chunks.push(Buffer.from(frame.subarray(i, i + 64 * 1024)));
		const t0 = Date.now();
		feed(...chunks);
		const elapsed = Date.now() - t0;
		expect(messages).toHaveLength(1);
		expect(messages[0]?.length).toBe(payload.length);
		// Measured ~80 ms; rescanning the whole buffer per chunk takes seconds. Generous for load:
		// the copy bound below is the exact check.
		expect(elapsed).toBeLessThan(3_000);
		expect(copied).toBeLessThanOrEqual(2 * frame.length);
	});
});

describe("PipeTransport limits and errors", () => {
	it("a frame over maxFrameBytes → PROTOCOL_ERROR and pending calls rejected", async () => {
		const { transport, feed, fromChrome } = setup(1024);
		const conn = new CdpConnection(transport);
		const pending = conn.send("Runtime.evaluate", { expression: "big" });
		// No NUL yet: the partial frame alone passes the cap.
		feed(`{"id":1,"result":"${"y".repeat(2000)}`);
		await expect(pending).rejects.toMatchObject({
			code: "PROTOCOL_ERROR",
			message: "The browser sent a message larger than 1 KB; the capture was stopped.",
		});
		expect(transport.isClosed).toBe(true);
		expect(fromChrome.destroyed).toBe(true);
		await expect(conn.send("X.y")).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
	});

	it("rejects a complete frame over the cap even when its NUL is in the same chunk", async () => {
		const { transport, feed } = setup(100);
		const conn = new CdpConnection(transport);
		const pending = conn.send("A.a");
		feed(`{"id":1,"result":"${"z".repeat(200)}"}\0`);
		await expect(pending).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
	});

	it("unparsable JSON → PROTOCOL_ERROR", async () => {
		const { transport, feed } = setup();
		const conn = new CdpConnection(transport);
		const pending = conn.send("A.a");
		feed("{oops\0");
		await expect(pending).rejects.toMatchObject({ code: "PROTOCOL_ERROR" });
		expect(transport.isClosed).toBe(true);
	});

	it("round-trips a call through CdpConnection", async () => {
		const { transport, toChrome, feed } = setup();
		const conn = new CdpConnection(transport);
		toChrome.on("data", (c: Buffer) => {
			for (const raw of c.toString("utf8").split("\0").filter(Boolean)) {
				const m = JSON.parse(raw) as { id: number };
				feed(`${JSON.stringify({ id: m.id, result: { product: "HeadlessChrome/158" } })}\0`);
			}
		});
		await expect(conn.send("Browser.getVersion")).resolves.toEqual({ product: "HeadlessChrome/158" });
	});
});

describe("PipeTransport close and backpressure", () => {
	it("close fires once on end", async () => {
		const { transport, fromChrome } = setup();
		const onClose = jest.fn();
		transport.onClose(onClose);
		fromChrome.end();
		fromChrome.resume();
		await new Promise((r) => setImmediate(r));
		fromChrome.destroy();
		await new Promise((r) => setImmediate(r));
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(onClose.mock.calls[0]?.[0]).toBeUndefined();
	});

	it("close fires once on error, with the error", async () => {
		const { transport, toChrome, fromChrome } = setup();
		const onClose = jest.fn();
		transport.onClose(onClose);
		const err = new Error("EPIPE");
		toChrome.emit("error", err);
		fromChrome.emit("error", new Error("second"));
		await new Promise((r) => setImmediate(r));
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(onClose.mock.calls[0]?.[0]).toBe(err);
		const late = jest.fn();
		transport.onClose(late);
		await new Promise((r) => setImmediate(r));
		expect(late).toHaveBeenCalledWith(err);
	});

	it("close() destroys both streams, and send afterwards rejects with BROWSER_CLOSED", async () => {
		const { transport, toChrome, fromChrome } = setup();
		const onClose = jest.fn();
		transport.onClose(onClose);
		transport.close();
		transport.close();
		expect(toChrome.destroyed).toBe(true);
		expect(fromChrome.destroyed).toBe(true);
		expect(onClose).toHaveBeenCalledTimes(1);
		await expect(transport.send("{}")).rejects.toMatchObject({ code: "BROWSER_CLOSED" });
	});

	it("backpressure waits for drain", async () => {
		const held: Array<() => void> = [];
		const slow = new Writable({
			highWaterMark: 16,
			write(_chunk, _enc, cb) {
				held.push(() => cb());
			},
		});
		const transport = new PipeTransport(slow, new PassThrough(), { maxFrameBytes: MB });
		let done = false;
		const p = transport.send(`{"big":"${"q".repeat(100)}"}`).then(() => {
			done = true;
		});
		await new Promise((r) => setImmediate(r));
		expect(done).toBe(false);
		while (held.length) held.shift()?.();
		await p;
		expect(done).toBe(true);
	});

	it("a send waiting for drain rejects when the pipe closes", async () => {
		const slow = new Writable({
			highWaterMark: 16,
			write() {
				// never completes
			},
		});
		const transport = new PipeTransport(slow, new PassThrough(), { maxFrameBytes: MB });
		const p = transport.send(`{"big":"${"q".repeat(100)}"}`);
		transport.close();
		await expect(p).rejects.toMatchObject({ code: "BROWSER_CLOSED" });
	});
});
