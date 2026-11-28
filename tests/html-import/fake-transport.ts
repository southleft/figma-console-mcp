/**
 * In-memory CDP Transport for tests (not a test file: no .test.ts suffix).
 */
import type { Transport } from "../../src/core/html-import/cdp/cdp-connection";

export interface SentMessage {
	id: number;
	method: string;
	params: Record<string, unknown>;
	sessionId?: string;
}

export class FakeTransport implements Transport {
	readonly sent: SentMessage[] = [];
	closed = false;
	failSend: Error | null = null;
	private messageCb: ((text: string) => void) | null = null;
	private readonly closeCbs: Array<(err?: Error) => void> = [];
	/** Auto-reply hook: return a result object, an `{ error }`, or undefined to stay silent. */
	responder: ((m: SentMessage) => { result?: unknown; error?: { code: number; message: string } } | undefined) | null =
		null;

	async send(text: string): Promise<void> {
		if (this.failSend) throw this.failSend;
		const m = JSON.parse(text) as SentMessage;
		this.sent.push(m);
		const reply = this.responder?.(m);
		if (reply) queueMicrotask(() => this.reply(m.id, reply));
	}

	onMessage(cb: (text: string) => void): void {
		this.messageCb = cb;
	}

	onClose(cb: (err?: Error) => void): void {
		this.closeCbs.push(cb);
	}

	close(): void {
		this.emitClose();
	}

	/** Simulates the browser end closing. */
	emitClose(err?: Error): void {
		if (this.closed) return;
		this.closed = true;
		for (const cb of this.closeCbs) cb(err);
	}

	raw(text: string): void {
		this.messageCb?.(text);
	}

	reply(id: number, body: { result?: unknown; error?: { code: number; message: string } }): void {
		this.raw(JSON.stringify({ id, ...body }));
	}

	event(method: string, params: unknown, sessionId?: string): void {
		this.raw(JSON.stringify(sessionId === undefined ? { method, params } : { method, params, sessionId }));
	}

	last(): SentMessage {
		const m = this.sent[this.sent.length - 1];
		if (!m) throw new Error("nothing sent");
		return m;
	}
}

export const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
