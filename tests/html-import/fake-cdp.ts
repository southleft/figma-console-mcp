/**
 * Scripted fake PageCdp for page-driver tests (not a test file). Records every call, lets tests
 * emit events, and answers methods through per-method responders.
 */
import type { PageCdp } from "../../src/core/html-import/types";

// biome-ignore lint/suspicious/noExplicitAny: CDP params and results are untyped JSON.
type Any = any;
export type Responder = (
	params: Any,
	cdp: FakeCdp,
) => unknown | Promise<unknown>;

export class FakeCdp implements PageCdp {
	readonly calls: Array<{ method: string; params: Any }> = [];
	readonly responders: Record<string, Responder> = {};
	detached = false;
	private readonly handlers = new Map<string, Set<(p: Any) => void>>();

	constructor(readonly name: string) {}

	async send<T = Any>(method: string, params?: object): Promise<T> {
		this.calls.push({ method, params: params ?? {} });
		const r = this.responders[method];
		return (r ? await r(params ?? {}, this) : {}) as T;
	}

	on(event: string, handler: (params: Any) => void): () => void {
		let set = this.handlers.get(event);
		if (!set) {
			set = new Set();
			this.handlers.set(event, set);
		}
		set.add(handler);
		return () => {
			this.handlers.get(event)?.delete(handler);
		};
	}

	emit(event: string, params: Any): void {
		for (const h of [...(this.handlers.get(event) ?? [])]) h(params);
	}

	listenerCount(event: string): number {
		return this.handlers.get(event)?.size ?? 0;
	}

	async detach(): Promise<void> {
		this.detached = true;
	}

	methods(): string[] {
		return this.calls.map((c) => c.method);
	}

	callsOf(method: string): Any[] {
		return this.calls.filter((c) => c.method === method).map((c) => c.params);
	}

	indexOf(method: string, from = 0): number {
		return this.calls.findIndex((c, i) => i >= from && c.method === method);
	}
}

export const flush = async (n = 4): Promise<void> => {
	for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};
