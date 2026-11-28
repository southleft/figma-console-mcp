/**
 * CDP transport over a WebSocket, for attach mode (spec §4.2.6): the person's own Chrome, started
 * with --remote-debugging-port, on a loopback address.
 *
 * One text message per CDP message. The frame cap (maxPayload = LIMITS.cdpFrameMaxBytes) is
 * enforced by `ws` itself, which closes with 1009; that becomes PROTOCOL_ERROR like the pipe's
 * cap. No Origin header is sent (Chrome refuses DevTools connections that carry one unless it was
 * started with --remote-allow-origins), and compression is off.
 *
 * Node-only (`ws`); reached only from src/local.ts.
 */

import { WebSocket } from "ws";
import type { Transport } from "../cdp/cdp-connection.js";
import {
	abortError,
	browserClosedError,
	HtmlImportError,
	protocolFrameTooLargeError,
} from "../errors.js";
import { redactUrlForLog } from "../redact.js";

export interface WsTransportOptions {
	/** Largest message accepted (LIMITS.cdpFrameMaxBytes). */
	maxPayload: number;
	handshakeTimeoutMs: number;
	signal?: AbortSignal;
}

/** Messages that arrive before onMessage() is wired are held, up to this many. */
const EARLY_QUEUE_MAX = 64;
/** After a polite close, the socket is destroyed if Chrome hasn't answered by then. */
const CLOSE_GRACE_MS = 1_000;
const WS_TOO_LARGE = 1009;

export const ATTACH_SETUP_HINT =
	"Start Chrome with --remote-debugging-port=9222 --user-data-dir=<a separate profile>, sign in there and keep it open. Chrome 136+ ignores the port on your default profile.";

export class WsTransport implements Transport {
	private messageCb: ((text: string) => void) | null = null;
	private readonly earlyQueue: string[] = [];
	private readonly closeCbs: Array<(err?: Error) => void> = [];
	private closed = false;
	private closeErr: Error | undefined;

	constructor(
		private readonly ws: WebSocket,
		private readonly maxPayload: number,
	) {
		ws.on("message", (data: unknown) => this.deliver(toText(data)));
		ws.on("close", (code: number) =>
			this.finish(
				code === WS_TOO_LARGE
					? protocolFrameTooLargeError(this.maxPayload)
					: undefined,
			),
		);
		ws.on("error", (err: Error & { code?: string }) =>
			this.finish(
				err?.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH"
					? protocolFrameTooLargeError(this.maxPayload)
					: undefined,
			),
		);
	}

	get isClosed(): boolean {
		return this.closed;
	}

	send(text: string): Promise<void> {
		if (this.closed || this.ws.readyState !== WebSocket.OPEN)
			return Promise.reject(browserClosedError());
		return new Promise<void>((resolve, reject) => {
			this.ws.send(text, (err?: Error) =>
				err ? reject(browserClosedError()) : resolve(),
			);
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

	private deliver(text: string): void {
		if (this.closed) return;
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
		const ws = this.ws;
		try {
			if (ws.readyState === WebSocket.OPEN) {
				ws.close(1000);
				const t = setTimeout(() => ws.terminate(), CLOSE_GRACE_MS);
				t.unref?.();
				ws.once("close", () => clearTimeout(t));
			} else if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
		} catch {
			// Already gone.
		}
		for (const cb of this.closeCbs.splice(0)) {
			try {
				cb(err);
			} catch {
				// Close callbacks are cleanup; keep going.
			}
		}
	}
}

function toText(data: unknown): string {
	if (typeof data === "string") return data;
	if (Buffer.isBuffer(data)) return data.toString("utf8");
	if (Array.isArray(data))
		return Buffer.concat(data as Buffer[]).toString("utf8");
	if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
	return String(data);
}

/**
 * Opens the WebSocket and resolves once it is open. Failures are BROWSER_LAUNCH_FAILED with the
 * setup hint (the person's Chrome isn't running with a debugging port, or refused us).
 */
export function connectWsTransport(
	url: string,
	o: WsTransportOptions,
): Promise<WsTransport> {
	const where = redactUrlForLog(url);
	return new Promise<WsTransport>((resolve, reject) => {
		if (o.signal?.aborted) {
			reject(abortError(o.signal));
			return;
		}
		let ws: WebSocket;
		try {
			ws = new WebSocket(url, {
				maxPayload: o.maxPayload,
				perMessageDeflate: false,
				handshakeTimeout: o.handshakeTimeoutMs,
			});
		} catch {
			reject(
				new HtmlImportError(
					"INVALID_INPUT",
					"FIGMA_HTML_IMPORT_CDP_URL isn't a usable DevTools address.",
				),
			);
			return;
		}
		// terminate() on a connecting socket emits "error" after our handlers are gone; an
		// EventEmitter "error" without a listener would crash the server.
		ws.on("error", () => undefined);
		let settled = false;
		const fail = (why: string) => {
			if (settled) return;
			settled = true;
			cleanup();
			try {
				ws.terminate();
			} catch {
				// Not connected.
			}
			reject(
				new HtmlImportError(
					"BROWSER_LAUNCH_FAILED",
					`Couldn't connect to Chrome at ${where} (FIGMA_HTML_IMPORT_CDP_URL): ${why}.`,
					ATTACH_SETUP_HINT,
				),
			);
		};
		const onAbort = () => {
			if (settled) return;
			settled = true;
			cleanup();
			ws.terminate();
			reject(abortError(o.signal as AbortSignal));
		};
		const onOpen = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(new WsTransport(ws, o.maxPayload));
		};
		const onError = (err: Error & { code?: string }) =>
			fail(
				err?.code === "ECONNREFUSED"
					? "nothing is listening there"
					: "the connection failed",
			);
		const onUnexpected = (_req: unknown, res: { statusCode?: number }) =>
			fail(`Chrome answered HTTP ${res?.statusCode ?? "error"}`);
		function cleanup(): void {
			ws.off("open", onOpen);
			ws.off("error", onError);
			ws.off("unexpected-response", onUnexpected);
			o.signal?.removeEventListener("abort", onAbort);
		}
		ws.on("open", onOpen);
		ws.on("error", onError);
		ws.on("unexpected-response", onUnexpected);
		o.signal?.addEventListener("abort", onAbort, { once: true });
	});
}
