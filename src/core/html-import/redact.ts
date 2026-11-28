/**
 * URL redaction for logs, results and error text (spec §12.4, §13.2, §13.4).
 *
 * URL paths and queries routinely carry secrets (reset tokens, signed URLs, API keys), and Chrome's
 * stderr echoes whatever it was loading. Nothing from a captured page's URL beyond the origin may
 * reach a log line, and results carry at most origin + path.
 *
 * Kept separate from url-policy.ts so errors.ts can redact without an import cycle; url-policy.ts
 * re-exports these under the names the spec gives them.
 */

const RESULT_URL_MAX_CHARS = 500;

function safeParse(url: string): URL | null {
	try {
		return new URL(url);
	} catch {
		return null;
	}
}

/** True for schemes whose URL has a meaningful network host (scheme://host[:port]). */
function hasNetworkHost(u: URL): boolean {
	return u.host !== "" && u.protocol !== "file:";
}

/** `scheme://host[:port]` only: no userinfo, path, query or hash. */
export function redactUrlForLog(url: string): string {
	const u = safeParse(url);
	if (!u) return "invalid-url";
	if (u.protocol === "file:") return "file://";
	if (hasNetworkHost(u)) return `${u.protocol}//${u.host}`;
	// data:, blob:, about: … carry content or nothing useful after the scheme.
	return u.protocol;
}

/** `origin + pathname` (no userinfo, query, or hash), for `source.url` in results. */
export function redactUrlForResult(url: string): string {
	const u = safeParse(url);
	if (!u) return "";
	let out: string;
	if (u.protocol === "file:") out = `file://${u.pathname}`;
	else if (hasNetworkHost(u)) out = `${u.protocol}//${u.host}${u.pathname}`;
	else out = u.protocol;
	return out.length > RESULT_URL_MAX_CHARS
		? `${out.slice(0, RESULT_URL_MAX_CHARS)}…`
		: out;
}

// Any scheme://… token. `)` and `]` are included on purpose: cutting a URL short at a bracket would
// leave its query string behind unredacted, which matters more than a lost closing parenthesis.
const URL_IN_TEXT = /\b([a-z][a-z0-9+.-]*):\/\/[^\s"'<>`]+/gi;

function reduceUrlToken(token: string, scheme: string): string {
	const u = safeParse(token);
	if (u) {
		if (u.protocol === "file:") return "file://";
		if (u.host) return `${u.protocol}//${u.host}`;
		return `${u.protocol}//`;
	}
	// Unparsable: keep only the authority, minus any userinfo.
	const rest = token.slice(scheme.length + 3);
	const authority = rest.split(/[/?#\\]/, 1)[0] ?? "";
	const host = authority.slice(authority.lastIndexOf("@") + 1);
	return `${scheme.toLowerCase()}://${host}`;
}

/** Reduces every URL inside free text (stderr, error messages) to `scheme://host[:port]`. */
export function redactUrlsInText(text: string): string {
	return text.replace(URL_IN_TEXT, (match: string, scheme: string) =>
		reduceUrlToken(match, scheme),
	);
}
