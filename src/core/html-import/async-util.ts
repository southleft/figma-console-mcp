/**
 * Small signal-aware async helpers for the capture driver (Node and Workers).
 *
 * Every wait in a capture happens on the server side (spec §4.4.0), so each one has to stop as soon
 * as the call is cancelled, the total budget runs out, or the driver hits a fatal condition.
 */

import { abortError } from "./errors.js";

/** Resolves after `ms`; rejects with the signal's error (abortError) as soon as it aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(abortError(signal));
	return new Promise<void>((resolve, reject) => {
		const timer = setTimeout(
			() => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			},
			Math.max(0, ms),
		);
		const onAbort = (): void => {
			clearTimeout(timer);
			reject(abortError(signal as AbortSignal));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * One signal that aborts when any input aborts, with that input's reason. AbortSignal.any where
 * the runtime has it; a manual combiner otherwise.
 */
export function anySignal(
	signals: ReadonlyArray<AbortSignal | undefined>,
): AbortSignal {
	const list = signals.filter((s): s is AbortSignal => s !== undefined);
	if (list.length === 1) return list[0] as AbortSignal;
	const native = (
		AbortSignal as unknown as { any?: (s: AbortSignal[]) => AbortSignal }
	).any;
	if (typeof native === "function") return native.call(AbortSignal, list);
	const controller = new AbortController();
	for (const s of list) {
		if (s.aborted) {
			controller.abort(s.reason);
			return controller.signal;
		}
	}
	const onAbort = (e: Event): void => {
		const s = e.target as AbortSignal;
		controller.abort(s.reason);
		for (const other of list) other.removeEventListener("abort", onAbort);
	};
	for (const s of list) s.addEventListener("abort", onAbort, { once: true });
	return controller.signal;
}

/** Rejects with the signal's error when it aborts before `p` settles. */
export function raceSignal<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return p;
	if (signal.aborted) {
		p.catch(() => undefined);
		return Promise.reject(abortError(signal));
	}
	return new Promise<T>((resolve, reject) => {
		const onAbort = (): void => {
			p.catch(() => undefined);
			reject(abortError(signal));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		p.then(
			(v) => {
				signal.removeEventListener("abort", onAbort);
				resolve(v);
			},
			(e: unknown) => {
				signal.removeEventListener("abort", onAbort);
				reject(e);
			},
		);
	});
}
