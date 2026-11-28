/**
 * URL policy for figma_import_html (spec §13.2): which top-level targets may be loaded, and which
 * subresource requests the page driver lets through.
 *
 * Local Mode trusts the network the person is on (dev servers, LAN previews) and only polices
 * schemes, credentials and file:// roots. Cloud Mode runs on our infrastructure, so it also refuses
 * special-use names and private/loopback/link-local/reserved addresses, both as literals and as
 * DNS-over-HTTPS answers (SSRF guard). DNS rebinding between our lookup and the browser's own can't
 * be closed from outside the browser; Browser Rendering's egress is the backstop (docs say so).
 *
 * Worker-safe: no Node imports. The Node-only file:// root check is injected as `checkFile`.
 */

import { HtmlImportError } from "./errors.js";
import {
	isBlockedIpLiteral,
	isLoopbackIpLiteral,
	parseHostLiteral,
} from "./ip-ranges.js";
import { DEFAULT_DOCUMENT_URL, SCHEMA_BOUNDS } from "./limits.js";
import type {
	CheckedTarget,
	DohResolver,
	FileCheck,
	ImportMode,
	SubresourceVerdict,
	UrlPolicy,
} from "./types.js";

export {
	redactUrlForLog,
	redactUrlForResult,
	redactUrlsInText,
} from "./redact.js";
export { DEFAULT_DOCUMENT_URL };

/** Per-capture cap on distinct hosts looked up over DoH; further hosts are blocked (DNS_HOST_CAP). */
export const DNS_HOSTS_MAX = 64;
/** Belt and braces over the resolver's own 3 s timeout: a hung lookup fails closed. */
export const DNS_TIMEOUT_MS = 5_000;

/** Lowercase, brackets and trailing dots removed: `LOCALHOST.` and `localhost` are the same host. */
export function normalizeHostname(hostname: string): string {
	let h = hostname.toLowerCase();
	if (h.startsWith("[") && h.endsWith("]")) h = h.slice(1, -1);
	while (h.endsWith(".")) h = h.slice(0, -1);
	return h;
}

/** `.invalid` never resolves (RFC 6761), so requests to it fail at once, with no lookup. */
export function isInvalidTldHost(hostname: string): boolean {
	const h = normalizeHostname(hostname);
	return h === "invalid" || h.endsWith(".invalid");
}

const SPECIAL_USE_SUFFIXES = [
	".localhost",
	".local",
	".internal",
	".home.arpa",
	".lan",
];

/** Cloud: special-use and single-label names, and blocked IP literals (spec §13.2). */
export function isBlockedHost(hostname: string): boolean {
	const h = normalizeHostname(hostname);
	if (h === "") return true;
	const literal = isBlockedIpLiteral(h);
	if (literal !== null) return literal;
	if (h === "localhost" || h === "home.arpa") return true;
	if (SPECIAL_USE_SUFFIXES.some((suffix) => h.endsWith(suffix))) return true;
	// Single-label names resolve through search domains to whatever the resolver's network has.
	if (!h.includes(".")) return true;
	return false;
}

/** The only hosts whose certificate errors Local launched Chrome ignores (spec §4.4.1 step 6). */
export function isLoopbackHost(hostname: string): boolean {
	const h = normalizeHostname(hostname);
	if (h === "localhost" || h.endsWith(".localhost")) return true;
	return isLoopbackIpLiteral(h);
}

const ALLOWED_TARGET_SCHEMES = new Set(["http:", "https:"]);

type HostVerdict = "ok" | "private" | "dns-error" | "no-address";

export interface UrlPolicyOptions {
	mode: ImportMode;
	/** Cloud: DoH resolver. Without one, Cloud fails closed on every name. */
	resolveHost?: DohResolver;
	/** Local: file:// root check (local/file-roots.ts). Without one, file:// is off. */
	checkFile?: FileCheck;
	maxDnsHosts?: number;
	dnsTimeoutMs?: number;
}

function parseUrl(input: string): URL | null {
	try {
		return new URL(input);
	} catch {
		return null;
	}
}

function schemeNotAllowed(mode: ImportMode): HtmlImportError {
	const fileNote =
		mode === "local"
			? " Local Mode also imports file:// URLs inside the folders listed in FIGMA_HTML_IMPORT_FILE_ROOTS."
			: "";
	return new HtmlImportError(
		"URL_SCHEME_NOT_ALLOWED",
		`Only http and https URLs can be imported.${fileNote}`,
	);
}

function privateAddressBlocked(): HtmlImportError {
	return new HtmlImportError(
		"PRIVATE_ADDRESS_BLOCKED",
		"Cloud Mode can't reach localhost or private network addresses. Use Local Mode (npx figma-console-mcp) to import a local dev server.",
	);
}

function fileUrlsDisabled(): HtmlImportError {
	return new HtmlImportError(
		"FILE_URLS_DISABLED",
		"file:// URLs are off. Set FIGMA_HTML_IMPORT_FILE_ROOTS to the folder(s) holding your HTML and restart the MCP server, or serve the folder (e.g. `npx serve`) and import http://localhost:…",
	);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error("DNS lookup timed out")),
			ms,
		);
		p.then(
			(v) => {
				clearTimeout(timer);
				resolve(v);
			},
			(e: unknown) => {
				clearTimeout(timer);
				reject(e);
			},
		);
	});
}

export function createUrlPolicy(options: UrlPolicyOptions): UrlPolicy {
	const { mode, resolveHost, checkFile } = options;
	const maxDnsHosts = options.maxDnsHosts ?? DNS_HOSTS_MAX;
	const dnsTimeoutMs = options.dnsTimeoutMs ?? DNS_TIMEOUT_MS;
	// Promise per host so concurrent requests to one host share a single lookup.
	const dnsCache = new Map<string, Promise<HostVerdict>>();

	function lookup(host: string): Promise<HostVerdict> | null {
		const cached = dnsCache.get(host);
		if (cached) return cached;
		if (dnsCache.size >= maxDnsHosts) return null;
		const verdict = (async (): Promise<HostVerdict> => {
			if (!resolveHost) return "dns-error";
			let answers: string[];
			try {
				answers = await withTimeout(resolveHost(host), dnsTimeoutMs);
			} catch {
				return "dns-error";
			}
			if (!Array.isArray(answers) || answers.length === 0) return "no-address";
			for (const answer of answers) {
				if (typeof answer !== "string") return "dns-error";
				const blocked = isBlockedIpLiteral(answer.trim());
				// An answer that isn't an IP literal means the resolver returned something we
				// can't vet; fail closed.
				if (blocked === null) return "dns-error";
				if (blocked) return "private";
			}
			return "ok";
		})();
		dnsCache.set(host, verdict);
		return verdict;
	}

	/** Cloud host vetting shared by targets and subresources. */
	async function cloudHostVerdict(
		hostname: string,
	): Promise<HostVerdict | "dns-host-cap"> {
		if (isBlockedHost(hostname)) return "private";
		const h = normalizeHostname(hostname);
		// A public IP literal needs no lookup.
		if (parseHostLiteral(h)) return "ok";
		const pending = lookup(h);
		if (!pending) return "dns-host-cap";
		return pending;
	}

	async function checkHttpTarget(u: URL): Promise<CheckedTarget> {
		if (mode === "cloud" && !isInvalidTldHost(u.hostname)) {
			const verdict = await cloudHostVerdict(u.hostname);
			if (verdict === "private") throw privateAddressBlocked();
			if (verdict === "dns-error" || verdict === "dns-host-cap") {
				throw new HtmlImportError(
					"DNS_UNVERIFIED",
					`Couldn't verify where ${normalizeHostname(u.hostname)} points, so it wasn't loaded. Try again.`,
				);
			}
			if (verdict === "no-address") {
				throw new HtmlImportError(
					"NAVIGATION_FAILED",
					`Couldn't load ${u.protocol}//${u.host}: net::ERR_NAME_NOT_RESOLVED.`,
					"Check the host name.",
				);
			}
		}
		return {
			kind: "url",
			url: u.href,
			origin: `${u.protocol}//${u.host}`,
			hostname: normalizeHostname(u.hostname),
			loopback: isLoopbackHost(u.hostname),
		};
	}

	async function checkUrl(
		input: string,
		allowFile: boolean,
	): Promise<CheckedTarget> {
		const trimmed = input.trim();
		if (trimmed.length > SCHEMA_BOUNDS.urlMaxChars) {
			throw new HtmlImportError(
				"INVALID_INPUT",
				`URLs can be at most ${SCHEMA_BOUNDS.urlMaxChars} characters.`,
			);
		}
		const u = parseUrl(trimmed);
		if (!u) {
			throw new HtmlImportError(
				"INVALID_INPUT",
				"That isn't a valid URL. Include the scheme, e.g. https://example.com.",
			);
		}
		if (u.username !== "" || u.password !== "") {
			throw new HtmlImportError(
				"URL_CREDENTIALS",
				"Remove the username/password from the URL; credentials in URLs aren't accepted.",
			);
		}
		if (u.protocol === "file:") {
			if (!allowFile || mode === "cloud") throw schemeNotAllowed(mode);
			if (!checkFile) throw fileUrlsDisabled();
			// file://host/… is a network share; never handed to the file check (Windows would
			// authenticate to the host just to resolve the path).
			if (u.hostname !== "")
				throw new HtmlImportError(
					"FILE_OUTSIDE_ROOTS",
					"file:// URLs with a host (network shares) aren't allowed.",
				);
			const { realPath } = await checkFile(u.href);
			return { kind: "file", url: u.href, realPath };
		}
		if (!ALLOWED_TARGET_SCHEMES.has(u.protocol)) throw schemeNotAllowed(mode);
		return checkHttpTarget(u);
	}

	return {
		mode,
		checkTarget(input: string): Promise<CheckedTarget> {
			return checkUrl(input, true);
		},
		async checkBaseUrl(input: string): Promise<CheckedTarget> {
			const u = parseUrl(input.trim());
			if (u && u.protocol === "file:") {
				throw new HtmlImportError(
					"URL_SCHEME_NOT_ALLOWED",
					"baseUrl must be an http or https URL.",
				);
			}
			return checkUrl(input, false);
		},
		async checkSubresource(url: string): Promise<SubresourceVerdict> {
			try {
				const u = parseUrl(url);
				if (!u) return { allow: false, reason: "invalid-url" };
				if (u.protocol === "data:" || u.protocol === "blob:")
					return { allow: true };
				if (u.protocol === "file:") {
					if (mode === "cloud" || !checkFile)
						return { allow: false, reason: "file-disabled" };
					if (u.hostname !== "")
						return { allow: false, reason: "file-outside-roots" };
					try {
						await checkFile(u.href);
						return { allow: true };
					} catch {
						return { allow: false, reason: "file-outside-roots" };
					}
				}
				if (!ALLOWED_TARGET_SCHEMES.has(u.protocol))
					return { allow: false, reason: "scheme" };
				if (isInvalidTldHost(u.hostname))
					return { allow: false, reason: "invalid-host" };
				if (mode === "local") return { allow: true };
				const verdict = await cloudHostVerdict(u.hostname);
				switch (verdict) {
					case "ok":
						return { allow: true };
					case "private":
						return { allow: false, reason: "private-address" };
					case "dns-host-cap":
						return { allow: false, reason: "dns-host-cap" };
					default:
						return { allow: false, reason: "dns-unverified" };
				}
			} catch {
				// The request handler must never throw; an unexpected failure blocks the request.
				return { allow: false, reason: "invalid-url" };
			}
		},
	};
}
