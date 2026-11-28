/**
 * Network bookkeeping for the page driver (spec §4.4.5, §4.4.1 step 5).
 *
 * - Idle detection: requests in flight across the page and every child session, from
 *   Network.requestWillBeSent minus loadingFinished/loadingFailed. Long-lived streams (WebSocket,
 *   EventSource) and pings never finish, so they are ignored.
 * - Bridge-port watcher: Network.webSocketCreated reports every WebSocket the page opens, even one
 *   created before the guard script ran (a worker, a saved constructor). A socket to any host on
 *   a protected port (the Desktop Bridge range, the MCP HTTP port) ends the capture.
 *   Network.setBlockedURLs can't stop a WebSocket handshake (verified exp 4), so watching and
 *   closing the target is the backstop.
 */

import type { PageCdp } from "../types.js";

const IGNORED_TYPES = new Set(["WebSocket", "EventSource", "Ping"]);

/**
 * True for ws(s)/http(s) URLs on one of `ports` (default ports included), whatever the host: a
 * public DNS name can resolve to loopback (lvh.me, localtest.me, /etc/hosts aliases), and `[::]`
 * or a LAN address reaches a bridge bound to every interface, so the host string proves nothing.
 */
export function isProtectedLocalUrl(
	url: string,
	ports: readonly number[],
): boolean {
	if (ports.length === 0) return false;
	let u: URL;
	try {
		u = new URL(url);
	} catch {
		return false;
	}
	if (!/^(?:wss?|https?):$/.test(u.protocol)) return false;
	const port = u.port
		? Number(u.port)
		: u.protocol === "wss:" || u.protocol === "https:"
			? 443
			: 80;
	return ports.includes(port);
}

export interface NetworkTrackerOptions {
	protectedPorts: readonly number[];
	/** Called once per offending socket; the driver aborts the capture. */
	onProtectedSocket(url: string): void;
}

export class NetworkTracker {
	private readonly inflight = new Set<string>();
	private lastChange = Date.now();

	constructor(private readonly o: NetworkTrackerOptions) {}

	get inflightCount(): number {
		return this.inflight.size;
	}

	/** Subscribes to one session's Network events. `key` keeps request ids of sessions apart. */
	attach(cdp: PageCdp, key: string): Array<() => void> {
		return [
			cdp.on(
				"Network.requestWillBeSent",
				(p: {
					requestId?: string;
					type?: string;
					redirectResponse?: unknown;
				}) => {
					if (!p?.requestId || (p.type && IGNORED_TYPES.has(p.type))) return;
					const id = `${key}:${p.requestId}`;
					// A redirect re-uses the request id; it's still the same request in flight.
					if (!this.inflight.has(id)) {
						this.inflight.add(id);
						this.lastChange = Date.now();
					}
				},
			),
			cdp.on("Network.loadingFinished", (p: { requestId?: string }) =>
				this.done(key, p?.requestId),
			),
			cdp.on("Network.loadingFailed", (p: { requestId?: string }) =>
				this.done(key, p?.requestId),
			),
			cdp.on("Network.webSocketCreated", (p: { url?: string }) => {
				if (
					typeof p?.url === "string" &&
					isProtectedLocalUrl(p.url, this.o.protectedPorts)
				) {
					this.o.onProtectedSocket(p.url);
				}
			}),
		];
	}

	/** New page load: requests of the previous document no longer count. */
	reset(): void {
		this.inflight.clear();
		this.lastChange = Date.now();
	}

	/**
	 * Resolves true once at most `maxInflight` requests have been in flight for `quietMs`, false
	 * when `maxMs` passes first. Polls; nothing waits inside the page.
	 */
	async waitForIdle(o: {
		quietMs: number;
		maxMs: number;
		maxInflight: number;
		signal?: AbortSignal;
	}): Promise<boolean> {
		const start = Date.now();
		const step = Math.max(10, Math.min(50, o.quietMs));
		let quietSince = -1;
		for (;;) {
			if (o.signal?.aborted) return false;
			const now = Date.now();
			const count = this.inflight.size;
			if (count <= o.maxInflight) {
				// With nothing in flight, the quiet period began at the last change (which may be before
				// this call: a page idle for seconds is idle now). Otherwise it begins when first seen.
				if (count === 0) quietSince = this.lastChange;
				else if (quietSince < 0) quietSince = now;
				if (now - quietSince >= o.quietMs) return true;
			} else {
				quietSince = -1;
			}
			if (now - start >= o.maxMs) return false;
			await new Promise<void>((resolve) => setTimeout(resolve, step));
		}
	}

	private done(key: string, requestId: string | undefined): void {
		if (!requestId) return;
		if (this.inflight.delete(`${key}:${requestId}`))
			this.lastChange = Date.now();
	}
}
