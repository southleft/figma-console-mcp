/**
 * Figma node URLs as Code Connect uses them (`// url=` directives, the CLI's
 * `--node`, `figmaUrl` tool inputs).
 *
 * The CLI extracts the file key with `/(?:file|design)\/([a-zA-Z0-9]+)/` and the
 * node from the `node-id` query parameter; it accepts any host. We mirror that,
 * but report a non-Figma host so a typo'd or hostile URL is visible in lint.
 */

const NODE_ID_RE = /^I?\d+[:-]\d+(?:;\d+[:-]\d+)*$/;
const FIGMA_HOSTS = new Set(["figma.com", "www.figma.com"]);

/** "42-100" | "42:100" | "I1-2;3-4" → colon form, or null when it isn't a node id. */
export function normalizeNodeId(id: string): string | null {
	const trimmed = String(id).trim();
	if (trimmed.length === 0 || trimmed.length > 64 || !NODE_ID_RE.test(trimmed))
		return null;
	return trimmed.replace(/-/g, ":");
}

/** Colon form → the dashed form URLs use ("42:100" → "42-100"). */
export function nodeIdForUrl(nodeId: string): string {
	return nodeId.replace(/:/g, "-");
}

export interface ParsedFigmaUrl {
	/** Main file key; for branch URLs this is the main file, as the CLI reads it. */
	fileKey: string | null;
	/** Branch key from /design/<key>/branch/<branchKey>/…, when present. */
	branchKey?: string;
	nodeId: string;
	host: string;
	/** Set when the host isn't figma.com / www.figma.com (lint W_URL_HOST). */
	hostWarning?: { code: "W_URL_HOST"; message: string };
}

export type ParseUrlResult =
	| { ok: true; value: ParsedFigmaUrl }
	| { ok: false; error: string };

export function parseFigmaNodeUrl(input: string): ParseUrlResult {
	const raw = String(input ?? "").trim();
	if (raw.length === 0) return { ok: false, error: "The URL is empty." };
	if (raw.length > 2048)
		return { ok: false, error: "The URL is longer than 2048 characters." };
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return { ok: false, error: `"${raw.slice(0, 80)}" isn't a valid URL.` };
	}
	if (url.protocol !== "https:") {
		return { ok: false, error: "Figma URLs must use https." };
	}
	const nodeParam = url.searchParams.get("node-id");
	if (!nodeParam) {
		return {
			ok: false,
			error:
				"The URL has no node-id. Copy the link to the component (right-click → Copy link to selection).",
		};
	}
	const nodeId = normalizeNodeId(nodeParam);
	if (!nodeId)
		return {
			ok: false,
			error: `node-id "${nodeParam.slice(0, 40)}" isn't a Figma node id.`,
		};

	const branch = url.pathname.match(
		/\/(?:design|file)\/([A-Za-z0-9]+)\/branch\/([A-Za-z0-9]+)/,
	);
	const main = url.pathname.match(/\/(?:design|file)\/([A-Za-z0-9]+)/);
	const host = url.hostname.toLowerCase();
	const value: ParsedFigmaUrl = {
		fileKey: main ? main[1] : null,
		nodeId,
		host,
	};
	if (branch) value.branchKey = branch[2];
	if (!FIGMA_HOSTS.has(host)) {
		value.hostWarning = {
			code: "W_URL_HOST",
			message: `The URL's host is ${host}, not figma.com. The CLI accepts it, but check it's a Figma URL.`,
		};
	}
	return { ok: true, value };
}

/** URL path slug from a file or component name, like Figma's own links. */
export function slugify(name: string): string {
	const slug = String(name)
		.normalize("NFKD")
		.replace(/\p{M}+/gu, "")
		.replace(/[^A-Za-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 80);
	return slug || "Untitled";
}

export function buildFigmaNodeUrl(opts: {
	fileKey: string;
	nodeId: string;
	name?: string;
}): string {
	if (!/^[A-Za-z0-9]{1,128}$/.test(opts.fileKey)) {
		throw new Error("buildFigmaNodeUrl: invalid file key");
	}
	const nodeId = normalizeNodeId(opts.nodeId);
	if (!nodeId) throw new Error("buildFigmaNodeUrl: invalid node id");
	const slug = slugify(opts.name ?? "");
	return `https://www.figma.com/design/${opts.fileKey}/${slug}?node-id=${nodeIdForUrl(nodeId)}`;
}

/**
 * Mirror the CLI's `applyDocumentUrlSubstitutions`: longest key first, each
 * replacing its first occurrence only (String.prototype.replace with a string).
 */
export function applyDocumentUrlSubstitutions(
	value: string,
	substitutions: Record<string, string> | undefined,
): string {
	if (!substitutions) return value;
	const entries = Object.entries(substitutions).filter(
		(e): e is [string, string] => typeof e[1] === "string",
	);
	if (entries.length === 0) return value;
	const sorted = [...entries].sort(([a], [b]) => b.length - a.length);
	let result = value;
	for (const [from, to] of sorted) {
		// The CLI passes `to` as a plain string, so String.replace interprets
		// "$&"-style sequences in it; doing the same keeps our URLs identical to
		// the ones it publishes.
		result = result.replace(from, to);
	}
	return result;
}
