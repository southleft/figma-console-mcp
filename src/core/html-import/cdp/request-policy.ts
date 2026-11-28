/**
 * Fetch interception for the capture page and its iframe children (spec §4.4.3).
 *
 * Every request pauses at the Request stage and is answered here, on the session it came from:
 * 1. html targets: the first main-frame Document request is fulfilled with the HTML string;
 * 2. `*.invalid` hosts fail at once (no DNS or DoH lookup), counted as RELATIVE_URL_UNRESOLVED when
 *    the host is the synthetic document origin's;
 * 3. the URL policy (Cloud: SSRF guard with DoH); redirects arrive as new paused requests, so each
 *    hop is checked;
 * 4. one request budget shared by the page and every child session, per viewport;
 * 5. otherwise continue.
 * The handler never throws: a request that went away while we decided is simply ignored.
 */

import { utf8ToBase64 } from "../base64.js";
import type {
	BackendKind,
	LoadTarget,
	ModeLimits,
	PageCdp,
	UrlPolicy,
} from "../types.js";
import {
	isInvalidTldHost,
	normalizeHostname,
	redactUrlForLog,
} from "../url-policy.js";
import type { WarningCollector } from "../warnings.js";

export const FETCH_ENABLE_PARAMS = {
	patterns: [{ urlPattern: "*", requestStage: "Request" }],
};

const BLOCKED_EXAMPLES_MAX = 5;

interface RequestPausedParams {
	requestId?: string;
	request?: { url?: string };
	resourceType?: string;
	frameId?: string;
}

/** WHATWG-canonical URL without its fragment (what Chrome reports for a paused request). */
function canonicalUrl(url: string): string {
	const bare = stripHash(url);
	try {
		return new URL(bare).href;
	} catch {
		return bare;
	}
}

function stripHash(url: string): string {
	const i = url.indexOf("#");
	return i === -1 ? url : url.slice(0, i);
}

function pathForExample(url: string): string {
	try {
		const u = new URL(url);
		return u.pathname.slice(0, 60);
	} catch {
		return "";
	}
}

export interface RequestGateOptions {
	policy: UrlPolicy;
	limits: ModeLimits;
	warnings: WarningCollector;
	backendKind: BackendKind;
}

export class RequestGate {
	/** Requests let through, all viewports. */
	totalRequests = 0;
	blocked = 0;
	readonly blockedExamples: string[] = [];
	mainFrameId: string | null = null;
	private viewportRequests = 0;
	private html: { body: string; url: string; fulfilled: boolean } | null = null;
	private documentHost: string | null = null;

	constructor(private readonly o: RequestGateOptions) {}

	/** Per viewport: resets the budget and arms HTML fulfillment for this load. */
	resetForLoad(target: LoadTarget): void {
		this.viewportRequests = 0;
		this.html =
			target.kind === "html" && this.o.backendKind !== "local-attach"
				? {
						body: target.html,
						url: canonicalUrl(target.documentUrl),
						fulfilled: false,
					}
				: null;
		try {
			const url = target.kind === "html" ? target.documentUrl : target.url;
			const host = new URL(url).hostname;
			this.documentHost = host ? normalizeHostname(host) : null;
		} catch {
			this.documentHost = null;
		}
	}

	/** Counts one request against the viewport budget; false once it's spent. */
	take(): boolean {
		if (this.viewportRequests >= this.o.limits.requestBudget) {
			this.o.warnings.add(
				"REQUEST_BUDGET_EXCEEDED",
				`The page made more than ${this.o.limits.requestBudget} requests; later ones were blocked and may be missing.`,
			);
			this.blocked++;
			return false;
		}
		this.viewportRequests++;
		this.totalRequests++;
		return true;
	}

	recordBlocked(url: string): void {
		this.blocked++;
		const origin = redactUrlForLog(url);
		if (
			this.blockedExamples.length < BLOCKED_EXAMPLES_MAX &&
			!this.blockedExamples.includes(origin)
		)
			this.blockedExamples.push(origin);
	}

	/** Subscribes the policy handler to one session (the page, or an iframe child). */
	attach(cdp: PageCdp, isPage: boolean): () => void {
		return cdp.on("Fetch.requestPaused", (p: RequestPausedParams) => {
			this.handle(cdp, isPage, p).catch(() => undefined);
		});
	}

	private async handle(
		cdp: PageCdp,
		isPage: boolean,
		p: RequestPausedParams,
	): Promise<void> {
		const requestId = p?.requestId;
		if (!requestId) return;
		const url = String(p.request?.url ?? "");
		try {
			const html = this.html;
			// The first main-frame Document request of an html load is our own navigation (spec
			// §4.4.3 item 1). Chrome pauses it with the URL in canonical form (lowercase host, root
			// slash, no dot segments), so the URLs are compared canonically; and a main-frame match
			// is fulfilled even if the forms still differ, so the provided HTML is never swapped for
			// a live request to baseUrl.
			if (
				isPage &&
				html &&
				!html.fulfilled &&
				p.resourceType === "Document" &&
				(this.mainFrameId === null || p.frameId === this.mainFrameId) &&
				(canonicalUrl(url) === html.url || this.mainFrameId !== null)
			) {
				html.fulfilled = true;
				await cdp.send("Fetch.fulfillRequest", {
					requestId,
					responseCode: 200,
					responseHeaders: [
						{ name: "Content-Type", value: "text/html; charset=utf-8" },
					],
					body: utf8ToBase64(html.body),
				});
				return;
			}
			let host = "";
			try {
				host = new URL(url).hostname;
			} catch {
				host = "";
			}
			if (host && isInvalidTldHost(host)) {
				// Chrome asks for /favicon.ico on its own; that isn't a broken reference in the HTML.
				if (
					this.documentHost &&
					normalizeHostname(host) === this.documentHost &&
					pathForExample(url) !== "/favicon.ico"
				) {
					this.o.warnings.add(
						"RELATIVE_URL_UNRESOLVED",
						"The HTML refers to relative URLs (images, styles), which can't load without baseUrl. Pass baseUrl to load them.",
						{ example: pathForExample(url) },
					);
				}
				await cdp.send("Fetch.failRequest", {
					requestId,
					errorReason: "NameNotResolved",
				});
				return;
			}
			const verdict = await this.o.policy.checkSubresource(url);
			if (!verdict.allow) {
				this.recordBlocked(url);
				if (verdict.reason === "dns-host-cap") {
					this.o.warnings.add(
						"DNS_HOST_CAP",
						"The page used more hosts than Cloud Mode checks per import; requests to the rest were blocked.",
					);
				}
				await cdp.send("Fetch.failRequest", {
					requestId,
					errorReason: "BlockedByClient",
				});
				return;
			}
			if (!this.take()) {
				await cdp.send("Fetch.failRequest", {
					requestId,
					errorReason: "BlockedByClient",
				});
				return;
			}
			await cdp.send("Fetch.continueRequest", { requestId });
		} catch {
			// The request is gone (navigation, target closed); nothing to answer.
		}
	}
}

/** The utility page loads nothing: every request it might make is refused. */
export function blockAllRequests(cdp: PageCdp): () => void {
	return cdp.on("Fetch.requestPaused", (p: RequestPausedParams) => {
		if (!p?.requestId) return;
		cdp
			.send("Fetch.failRequest", {
				requestId: p.requestId,
				errorReason: "BlockedByClient",
			})
			.catch(() => undefined);
	});
}
