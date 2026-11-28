/**
 * CDP transport over Chrome's --remote-debugging-pipe (spec §4.2.3): we write to the child's fd 3
 * and read from its fd 4, messages framed by a NUL byte.
 *
 * Framing is linear: each incoming chunk is scanned once for NUL, partial frames are kept as a list
 * of chunk views and concatenated once when their NUL arrives, then decoded as UTF-8 (so a
 * multi-byte character split across chunks stays intact). Re-concatenating on every chunk would be
 * quadratic: gigabytes of copying for a 20 MB capture reply.
 *
 * Node-only (streams); reached only from src/local.ts.
 */

import type { Readable, Writable } from "node:stream";
import type { Transport } from "../cdp/cdp-connection.js";
import { browserClosedError, protocolFrameTooLargeError } from "../errors.js";

export interface PipeTransportOptions {
	/** Largest frame accepted; more → PROTOCOL_ERROR and the transport closes (LIMITS.cdpFrameMaxBytes). */
	maxFrameBytes: number;
	/** Injectable for tests that measure how many bytes framing copies. */
	concat?: (list: Buffer[], totalLength: number) => Buffer;
}

/** Messages that arrive before onMessage() is wired are held, up to this many. */
const EARLY_QUEUE_MAX = 64;

export class PipeTransport implements Transport {
	private pending: Buffer[] = [];
	private pendingLength = 0;
	private messageCb: ((text: string) => void) | null = null;
	private readonly earlyQueue: string[] = [];
	private readonly closeCbs: Array<(err?: Error) => void> = [];
	private readonly closeWaiters = new Set<() => void>();
	private closed = false;
	private closeErr: Error | undefined;
	private readonly maxFrameBytes: number;
	private readonly concat: (list: Buffer[], totalLength: number) => Buffer;

	constructor(
		private readonly writable: Writable,
		private readonly readable: Readable,
		o: PipeTransportOptions,
	) {
		this.maxFrameBytes = o.maxFrameBytes;
		this.concat = o.concat ?? ((list, total) => Buffer.concat(list, total));

		readable.on("data", (chunk: Buffer | string) => this.onData(chunk));
		readable.on("end", () => this.finish());
		readable.on("close", () => this.finish());
		readable.on("error", (err: Error) => this.finish(err));
		writable.on("error", (err: Error) => this.finish(err));
		writable.on("close", () => this.finish());
	}

	get isClosed(): boolean {
		return this.closed;
	}

	async send(text: string): Promise<void> {
		if (this.closed) throw browserClosedError();
		const ok = this.writable.write(`${text}\0`, "utf8");
		if (ok) return;
		// write() keeps queueing in order even past the high-water mark; waiting for drain only
		// stops a burst of large commands from buffering without bound.
		await new Promise<void>((resolve, reject) => {
			const onDrain = (): void => {
				this.closeWaiters.delete(onClosed);
				resolve();
			};
			const onClosed = (): void => {
				this.writable.removeListener("drain", onDrain);
				reject(browserClosedError());
			};
			this.writable.once("drain", onDrain);
			this.closeWaiters.add(onClosed);
		});
	}

	onMessage(cb: (text: string) => void): void {
		this.messageCb = cb;
		for (const text of this.earlyQueue.splice(0)) this.deliver(text);
	}

	onClose(cb: (err?: Error) => void): void {
		if (this.closed) {
			const err = this.closeErr;
			queueMicrotask(() => cb(err));
			return;
		}
		this.closeCbs.push(cb);
	}

	close(): void {
		this.finish();
	}

	private onData(input: Buffer | string): void {
		if (this.closed) return;
		const chunk =
			typeof input === "string" ? Buffer.from(input, "utf8") : input;
		let start = 0;
		let nul = chunk.indexOf(0, start);
		while (nul !== -1) {
			const frameLength = this.pendingLength + (nul - start);
			if (frameLength > this.maxFrameBytes) {
				this.finish(protocolFrameTooLargeError(this.maxFrameBytes));
				return;
			}
			const frame =
				this.pending.length === 0
					? chunk.subarray(start, nul)
					: this.concat(
							[...this.pending, chunk.subarray(start, nul)],
							frameLength,
						);
			this.pending = [];
			this.pendingLength = 0;
			this.deliver(frame.toString("utf8"));
			if (this.closed) return;
			start = nul + 1;
			nul = chunk.indexOf(0, start);
		}
		if (start < chunk.length) {
			// A view, not a copy: pipe chunks are fresh buffers that Node never reuses.
			const rest = chunk.subarray(start);
			this.pending.push(rest);
			this.pendingLength += rest.length;
			if (this.pendingLength > this.maxFrameBytes)
				this.finish(protocolFrameTooLargeError(this.maxFrameBytes));
		}
	}

	private deliver(text: string): void {
		if (!this.messageCb) {
			if (this.earlyQueue.length < EARLY_QUEUE_MAX) this.earlyQueue.push(text);
			return;
		}
		try {
			this.messageCb(text);
		} catch {
			// The connection's handler never throws on purpose; a bug there must not stop reading.
		}
	}

	private finish(err?: Error): void {
		if (this.closed) return;
		this.closed = true;
		this.closeErr = err;
		this.pending = [];
		this.pendingLength = 0;
		// Destroying our ends closes the pipes: Chrome sees EOF on fd 3 and exits by itself.
		try {
			this.writable.destroy();
		} catch {
			// Already destroyed.
		}
		try {
			this.readable.destroy();
		} catch {
			// Already destroyed.
		}
		for (const waiter of [...this.closeWaiters]) waiter();
		this.closeWaiters.clear();
		const cbs = this.closeCbs.splice(0);
		for (const cb of cbs) {
			try {
				cb(err);
			} catch {
				// Close callbacks are cleanup; keep going.
			}
		}
	}
}
