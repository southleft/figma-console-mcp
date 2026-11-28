/**
 * Scrub CLI output before anything else reads it (spec §5.6).
 *
 * The Code Connect CLI is repo code running with the Figma token in its
 * environment (preview, real publish/unpublish). Its output reaches tool
 * results, which land in transcripts, so every byte is scrubbed first:
 * CVE-2026-39125 was exactly a token that ended up in logs. Paths are
 * shortened too, so results don't reveal the layout of the user's disk.
 *
 * Pure string work: no I/O, safe in every runtime.
 */

import { LIMITS } from "./limits.js";

export interface ScrubContext {
	/** The exact token the child was given (only scrubbed when ≥ 8 characters, so short strings can't blank out ordinary text). */
	token?: string;
	/** realpath of repoRoot → "<repo>". */
	root?: string;
	/** Home folder → "~". */
	homedir?: string;
	/** More [path, label] pairs, replaced before root and home (the CLI's temp work folder). */
	paths?: Array<[string, string]>;
}

// CSI and OSC escape sequences (colors, cursor moves, hyperlinks). FORCE_COLOR=0
// normally prevents them, but a CLI is free to ignore that.
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching terminal escapes is the point
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const FIGMA_TOKEN = /fig[a-z]_[A-Za-z0-9_-]{16,}/g;
const HEADER = /(x-figma-token|authorization)(\s*[:=]\s*)\S+/gi;
// Any userinfo in an http(s) URL, with or without a password: a git remote
// like https://ghp_xxx@github.com/… carries the credential as the user name.
const USERINFO = /\b(https?):\/\/[^/\s@]+@/gi;

function replaceAll(text: string, find: string, repl: string): string {
	return find ? text.split(find).join(repl) : text;
}

/** Longer paths first, so "/home/me/repo" becomes "<repo>", not "~/repo". */
function pathPairs(ctx: ScrubContext): Array<[string, string]> {
	const pairs: Array<[string, string]> = [...(ctx.paths ?? [])];
	if (ctx.root) pairs.push([ctx.root, "<repo>"]);
	if (ctx.homedir) pairs.push([ctx.homedir, "~"]);
	return pairs
		.filter(([p]) => typeof p === "string" && p.length > 1)
		.sort((a, b) => b[0].length - a[0].length);
}

export function scrubText(text: string, ctx: ScrubContext = {}): string {
	if (!text) return "";
	// Escapes first: a token split by color codes must still be found.
	let out = text.replace(ANSI, "");
	if (ctx.token && ctx.token.length >= 8) out = replaceAll(out, ctx.token, "[REDACTED]");
	out = out.replace(FIGMA_TOKEN, "[REDACTED]");
	out = out.replace(HEADER, "$1$2[REDACTED]");
	out = out.replace(USERINFO, "$1://[REDACTED]@");
	for (const [p, label] of pathPairs(ctx)) {
		out = replaceAll(out, p, label);
		// Windows paths also appear with forward slashes (and the CLI's JSON
		// escapes backslashes); cover both spellings.
		if (p.includes("\\")) {
			out = replaceAll(out, p.replace(/\\/g, "/"), label);
			out = replaceAll(out, p.replace(/\\/g, "\\\\"), label);
		}
	}
	return out;
}

/** The last 200 lines / 32 KB of a log, for tool results. */
export function tailLog(text: string): { log: string; logTruncated?: true } {
	const normalized = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
	let lines = normalized.split("\n");
	let truncated = false;
	if (lines.length > LIMITS.cliLogLines) {
		lines = lines.slice(-LIMITS.cliLogLines);
		truncated = true;
	}
	let log = lines.join("\n");
	if (log.length > LIMITS.cliLogBytes) {
		log = log.slice(-LIMITS.cliLogBytes);
		// Don't start mid-line.
		const nl = log.indexOf("\n");
		if (nl >= 0 && nl < 200) log = log.slice(nl + 1);
		truncated = true;
	}
	return truncated ? { log, logTruncated: true } : { log };
}
