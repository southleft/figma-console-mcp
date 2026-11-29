/**
 * Chrome DevTools Protocol client over an abstract Transport (spec §4.2.4).
 *
 * One connection carries the browser target and every attached page/child session (flattened
 * sessions: `sessionId` on each message). Pure and Worker-safe: the pipe transport (Local) and the
 * WebSocket transport (attach mode) live in local/, and Cloud talks to puppeteer instead.
 *
 * Nothing here logs params or results: they carry page content, URLs and screenshots.
 */

import {
	abortError,
	browserClosedError,
	HtmlImportError,
	protocolUnreadableError,
} from "../errors.js";
import type { PageCdp } from "../types.js";

export interface Transport {
	send(text: string): Promise<void>;
	onMessage(cb: (text: string) => void): void;
	/** Fires once, when either side closes. An HtmlImportError argument is the reason to report. */
	onClose(cb: (err?: Error) => void): void;
	close(): void;
}

export class CdpError extends Error {
	readonly method: string;
	readonly code?: number;
	/** The call (or waitForEvent) ran out of time; the browser may still be fine. */
	readonly timedOut: boolean;
	/** The session the call was sent on was detached (target closed or crashed). */
	readonly sessionClosed: boolean;

	constructor(
		method: string,
		message: string,
		o: { code?: number; timedOut?: boolean; sessionClosed?: boolean } = {},
	) {
		super(message);
		this.name = "CdpError";
		this.method = method;
		if (o.code !== undefined) this.code = o.code;
		this.timedOut = o.timedOut === true;
		this.sessionClosed = o.sessionClosed === true;
	}
}

export type CdpEventHandler = (params: any, sessionId?: string) => void;

interface PendingCall {
	method: string;
	sessionId?: string;
	resolve(value: unknown): void;
	reject(err: Error): void;
	timer: ReturnType<typeof setTimeout>;
	detachAbort?: () => void;
}

export interface CdpSendOptions {
	sessionId?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
}

/** Pass as `sessionId` to `on()` to receive an event from every session. */
export const ANY_SESSION = "*";

const DEFAULT_TIMEOUT_MS = 30_000;
const DETACH_TIMEOUT_MS = 2_000;

function handlerKey(sessionId: string | undefined, method: string): string {
	return `${sessionId ?? ""}\u0000${method}`;
}

export class CdpConnection {
	private nextId = 1;
	private readonly pending = new Map<number, PendingCall>();
	private readonly handlers = new Map<string, Set<CdpEventHandler>>();
	private readonly closeListeners = new Set<(err: HtmlImportError) => void>();
	private closeError: HtmlImportError | null = null;
	/** The transport ended and the close reason is being waited for (see closeReason). */
	private closing = false;
	private readonly defaultTimeoutMs: number;
	private readonly closeReason?: () => HtmlImportError | null;
	private readonly closeGraceMs: number;

	/**
	 * closeReason: asked when the transport ends without an error of its own, for a more specific
	 * error than "the browser closed" (Local Mode reads Chrome's stderr). Its evidence can arrive just
	 * after the pipe closes, so a close waits closeGraceMs for it before failing the calls.
	 */
	constructor(
		private readonly transport: Transport,
		o: { defaultTimeoutMs?: number; closeReason?: () => HtmlImportError | null; closeGraceMs?: number } = {},
	) {
		this.defaultTimeoutMs = o.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.closeReason = o.closeReason;
		this.closeGraceMs = o.closeGraceMs ?? 150;
		transport.onMessage((text) => this.handleMessage(text));
		transport.onClose((err) => this.handleClose(err));
	}

	get isClosed(): boolean {
		return this.closeError !== null;
	}

	/** Number of calls awaiting a reply (tests use it to check that timeouts free their slot). */
	get pendingCount(): number {
		return this.pending.size;
	}

	send<T = any>(
		method: string,
		params?: object,
		o: CdpSendOptions = {},
	): Promise<T> {
		if (this.closeError) return Promise.reject(this.closeError);
		if (o.signal?.aborted) return Promise.reject(abortError(o.signal));
		const id = this.nextId++;
		const timeoutMs =
			o.timeoutMs && o.timeoutMs > 0 ? o.timeoutMs : this.defaultTimeoutMs;
		return new Promise<T>((resolve, reject) => {
			const call: PendingCall = {
				method,
				resolve: resolve as (value: unknown) => void,
				reject,
				timer: setTimeout(() => {
					this.settle(id)?.reject(
						new CdpError(method, `${method} timed out after ${timeoutMs}ms`, {
							timedOut: true,
						}),
					);
				}, timeoutMs),
			};
			if (o.sessionId !== undefined) call.sessionId = o.sessionId;
			if (o.signal) {
				const signal = o.signal;
				const onAbort = (): void => {
					this.settle(id)?.reject(abortError(signal));
				};
				signal.addEventListener("abort", onAbort, { once: true });
				call.detachAbort = () => signal.removeEventListener("abort", onAbort);
			}
			this.pending.set(id, call);

			const message: {
				id: number;
				method: string;
				params: object;
				sessionId?: string;
			} = {
				id,
				method,
				params: params ?? {},
			};
			if (o.sessionId !== undefined) message.sessionId = o.sessionId;
			this.transport.send(JSON.stringify(message)).catch((err: unknown) => {
				// While a close waits for its reason, the shutdown rejects this call with it.
				if (this.closing) return;
				const failed = this.settle(id);
				if (!failed) return;
				failed.reject(
					err instanceof HtmlImportError
						? err
						: (this.closeError ?? browserClosedError()),
				);
			});
		});
	}

	/**
	 * Subscribes to `event`. Without `sessionId` the handler receives browser-level events only;
	 * with one, events from that session; with ANY_SESSION, from every session.
	 */
	on(event: string, handler: CdpEventHandler, sessionId?: string): () => void {
		const key = handlerKey(sessionId, event);
		let set = this.handlers.get(key);
		if (!set) {
			set = new Set();
			this.handlers.set(key, set);
		}
		set.add(handler);
		return () => {
			const current = this.handlers.get(key);
			if (!current) return;
			current.delete(handler);
			if (current.size === 0) this.handlers.delete(key);
		};
	}

	/** Resolves with the first `event` matching `predicate`; rejects on timeout, abort or close. */
	waitForEvent<T = any>(
		event: string,
		o: {
			sessionId?: string;
			predicate?: (p: T) => boolean;
			timeoutMs: number;
			signal?: AbortSignal;
		},
	): Promise<T> {
		if (this.closeError) return Promise.reject(this.closeError);
		if (o.signal?.aborted) return Promise.reject(abortError(o.signal));
		return new Promise<T>((resolve, reject) => {
			let done = false;
			const finish = (fn: () => void): void => {
				if (done) return;
				done = true;
				off();
				clearTimeout(timer);
				offClose();
				if (o.signal) o.signal.removeEventListener("abort", onAbort);
				fn();
			};
			const off = this.on(
				event,
				(params: T) => {
					let matches = true;
					if (o.predicate) {
						try {
							matches = o.predicate(params);
						} catch {
							matches = false;
						}
					}
					if (matches) finish(() => resolve(params));
				},
				o.sessionId,
			);
			const timer = setTimeout(() => {
				finish(() =>
					reject(
						new CdpError(
							event,
							`Timed out waiting for ${event} after ${o.timeoutMs}ms`,
							{ timedOut: true },
						),
					),
				);
			}, o.timeoutMs);
			const offClose = this.onClose((err) => finish(() => reject(err)));
			const onAbort = (): void => {
				const signal = o.signal as AbortSignal;
				finish(() => reject(abortError(signal)));
			};
			if (o.signal) o.signal.addEventListener("abort", onAbort, { once: true });
		});
	}

	/** A PageCdp bound to one flattened session. detach() also drops its event subscriptions. */
	pageSession(sessionId: string): PageCdp {
		const subscriptions = new Set<() => void>();
		return {
			send: <T = any>(
				method: string,
				params?: object,
				timeoutMs?: number,
			): Promise<T> => {
				const opts: CdpSendOptions = { sessionId };
				if (timeoutMs !== undefined) opts.timeoutMs = timeoutMs;
				return this.send<T>(method, params, opts);
			},
			on: (event: string, handler: (params: any) => void): (() => void) => {
				const off = this.on(event, (params) => handler(params), sessionId);
				const unsubscribe = (): void => {
					off();
					subscriptions.delete(unsubscribe);
				};
				subscriptions.add(unsubscribe);
				return unsubscribe;
			},
			detach: async (): Promise<void> => {
				for (const unsubscribe of [...subscriptions]) unsubscribe();
				if (this.closeError) return;
				await this.send(
					"Target.detachFromTarget",
					{ sessionId },
					{ timeoutMs: DETACH_TIMEOUT_MS },
				).catch(() => undefined);
			},
		};
	}

	/** Called once when the connection closes, with the error pending calls were rejected with. */
	onClose(cb: (err: HtmlImportError) => void): () => void {
		if (this.closeError) {
			const err = this.closeError;
			queueMicrotask(() => cb(err));
			return () => undefined;
		}
		this.closeListeners.add(cb);
		return () => {
			this.closeListeners.delete(cb);
		};
	}

	close(): void {
		if (this.closeError) return;
		this.shutdown(browserClosedError());
		try {
			this.transport.close();
		} catch {
			// The streams may already be gone; closing is best effort.
		}
	}

	private settle(id: number): PendingCall | undefined {
		const call = this.pending.get(id);
		if (!call) return undefined;
		this.pending.delete(id);
		clearTimeout(call.timer);
		call.detachAbort?.();
		return call;
	}

	private handleMessage(text: string): void {
		if (this.closeError) return;
		let msg: unknown;
		try {
			msg = JSON.parse(text);
		} catch {
			this.fail(protocolUnreadableError());
			return;
		}
		if (typeof msg !== "object" || msg === null) {
			this.fail(protocolUnreadableError());
			return;
		}
		const m = msg as {
			id?: unknown;
			result?: unknown;
			error?: { message?: unknown; code?: unknown };
			method?: unknown;
			params?: unknown;
			sessionId?: unknown;
		};
		if (typeof m.id === "number") {
			// A reply to a call that already timed out has no pending entry; drop it.
			const call = this.settle(m.id);
			if (!call) return;
			if (m.error) {
				const message =
					typeof m.error.message === "string"
						? m.error.message
						: "Protocol error";
				const opts: { code?: number } = {};
				if (typeof m.error.code === "number") opts.code = m.error.code;
				call.reject(
					new CdpError(call.method, `${call.method}: ${message}`, opts),
				);
			} else {
				call.resolve(m.result ?? {});
			}
			return;
		}
		if (typeof m.method === "string") {
			const sessionId =
				typeof m.sessionId === "string" ? m.sessionId : undefined;
			const params = m.params ?? {};
			if (m.method === "Target.detachedFromTarget") this.rejectSession(params);
			this.dispatch(m.method, params, sessionId);
		}
	}

	/** Calls still waiting on a detached session would otherwise hang until their timeout. */
	private rejectSession(params: unknown): void {
		const sessionId = (params as { sessionId?: unknown }).sessionId;
		if (typeof sessionId !== "string") return;
		for (const [id, call] of [...this.pending]) {
			if (call.sessionId !== sessionId) continue;
			this.settle(id)?.reject(
				new CdpError(call.method, `${call.method}: the page session closed`, {
					sessionClosed: true,
				}),
			);
		}
	}

	private dispatch(
		method: string,
		params: unknown,
		sessionId: string | undefined,
	): void {
		const targets = [this.handlers.get(handlerKey(sessionId, method))];
		if (sessionId !== undefined)
			targets.push(this.handlers.get(handlerKey(ANY_SESSION, method)));
		for (const set of targets) {
			if (!set) continue;
			for (const handler of [...set]) {
				try {
					handler(params, sessionId);
				} catch {
					// One faulty handler must not stop the read loop or the other handlers.
				}
			}
		}
	}

	private fail(err: HtmlImportError): void {
		if (this.closeError) return;
		this.shutdown(err);
		try {
			this.transport.close();
		} catch {
			// Best effort.
		}
	}

	private handleClose(err?: Error): void {
		if (this.closeError || this.closing) return;
		if (err instanceof HtmlImportError || !this.closeReason) {
			this.shutdown(err instanceof HtmlImportError ? err : browserClosedError());
			return;
		}
		const reason = this.closeReason;
		const now = reason();
		if (now) {
			this.shutdown(now);
			return;
		}
		this.closing = true;
		const t = setTimeout(() => {
			this.closing = false;
			if (!this.closeError) this.shutdown(reason() ?? browserClosedError());
		}, this.closeGraceMs);
		(t as { unref?: () => void }).unref?.();
	}

	private shutdown(err: HtmlImportError): void {
		this.closeError = err;
		for (const id of [...this.pending.keys()]) this.settle(id)?.reject(err);
		const listeners = [...this.closeListeners];
		this.closeListeners.clear();
		for (const cb of listeners) {
			try {
				cb(err);
			} catch {
				// Listeners are cleanup hooks; one failing must not skip the rest.
			}
		}
	}
}
