/**
 * Parsers for the Code Connect CLI's output (spec §5.5).
 *
 * parse and preview give JSON (an out file, stdout). publish and unpublish only
 * print human-readable logs, and they exit 0 on per-node failures, report
 * mappings made in Figma's UI as warnings, and say nothing about docs the
 * server ignored. So "exit 0" proves little: these parsers turn the logs into
 * per-doc results, and the tools count anything not explicitly published as a
 * failure. The patterns are tested against logs captured from a real CLI
 * (tests/fixtures/codeconnect/cli-logs/).
 *
 * Input is already scrubbed (cli-scrub.ts): repo paths read "<repo>/…".
 * Everything here is untrusted text from repo code, treated as data.
 */

import * as nodePath from "node:path";
import { CcError } from "./errors.js";
import { type CliRun, cliFailed } from "./cli.js";
import { normalizeNodeId, parseFigmaNodeUrl } from "./figma-url.js";
import { isInside, toRepoRelative } from "./paths.js";

const posix = nodePath.posix;

/** One doc as `figma connect parse` writes it. Unknown fields are kept (they're part of what gets published). */
export interface CliDoc {
	figmaNode: string;
	label: string;
	component?: string;
	source?: string;
	language?: string;
	template?: string;
	templateData?: unknown;
	metadata?: Record<string, unknown>;
	/** Repo-relative after parseParseOutput. */
	_codeConnectFilePath?: string;
	_batchTemplateFilePath?: string;
	[key: string]: unknown;
}

export interface UnreadableFile {
	file: string;
	message: string;
}

export interface ParsedParse {
	docs: CliDoc[];
	unreadable: UnreadableFile[];
	notes: string[];
}

const MAX_DOCS = 5_000;
const MAX_MESSAGE = 600;

// ---------------------------------------------------------------------------
// Paths in CLI output
// ---------------------------------------------------------------------------

/**
 * A path the CLI printed (already scrubbed: the root reads "<repo>") → a
 * repo-relative POSIX path, or null when it is outside repoRoot.
 */
export function cliPathToRepoRelative(printed: string, root: string): string | null {
	const s = printed.trim();
	if (s === "<repo>") return ".";
	if (s.startsWith("<repo>/") || s.startsWith("<repo>\\")) {
		const rel = posix.normalize(s.slice(7).replace(/\\/g, "/"));
		return rel === ".." || rel.startsWith("../") ? null : rel;
	}
	// The scrubber can miss a spelling (e.g. Windows JSON escapes); fall back to containment.
	if (nodePath.isAbsolute(s)) return isInside(root, s) ? toRepoRelative(root, s) : null;
	return null;
}

/** A Code Connect file path at the start of a log line (the CLI's per-file success line). */
const FILE_LINE = /^((?:<repo>[\\/]|\/|[A-Za-z]:[\\/])\S.*?\.(?:figma(?:\.template|\.batch)?\.(?:ts|js|json)|figma\.(?:tsx|jsx|swift|kt)|tsx|jsx|ts|js|swift|kt))(?: \(\d+ components?\))?$/;

function isFileLine(line: string): string | null {
	const m = line.trim().match(FILE_LINE);
	return m ? m[1] : null;
}

const STOP_LINE = /^(?:Using label|Using language|Wrote Code Connect JSON|Exiting due to unreadable files|Dry run complete|Files that would be|Config file found|No config file found|Validating Code Connect|Uploading to Figma|Previewing )/;

/** `❌ <path>` blocks: the path, then message lines until the next file line, ❌ or a known status line. */
export function parseUnreadable(stderr: string, root: string): UnreadableFile[] {
	const out: UnreadableFile[] = [];
	let cur: { file: string; lines: string[] } | null = null;
	const flush = () => {
		if (!cur) return;
		const rel = cliPathToRepoRelative(cur.file, root) ?? cur.file;
		out.push({ file: rel, message: cur.lines.join("\n").trim().slice(0, MAX_MESSAGE) || "The CLI couldn't parse this file." });
		cur = null;
	};
	for (const raw of stderr.split(/\r?\n/)) {
		const line = raw.replace(/\s+$/, "");
		const bad = line.match(/^❌\s+(.+)$/);
		if (bad) {
			flush();
			cur = { file: bad[1].trim(), lines: [] };
			continue;
		}
		if (!cur) continue;
		if (isFileLine(line) || STOP_LINE.test(line.trim())) {
			flush();
			continue;
		}
		if (cur.lines.length < 20) cur.lines.push(line);
	}
	flush();
	return out;
}

// ---------------------------------------------------------------------------
// parse
// ---------------------------------------------------------------------------

function isObj(v: unknown): v is Record<string, unknown> {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

export function parseParseOutput(run: CliRun, ctx: { root: string }): ParsedParse {
	if (run.exitCode !== 0) throw cliFailed("`figma connect parse`", run);
	if (run.outFileTooLarge) {
		throw new CcError("CC_CLI_FAILED", "`figma connect parse` wrote more than 64 MiB of output, so it wasn't read.");
	}
	const missing = () =>
		new CcError(
			"CC_CLI_OUTPUT_MISSING",
			"The CLI exited without output. If figma.config.json uses the old codeConnect.react/swift shape, update it.",
		);
	const text = run.outFileText?.trim();
	if (!text) throw missing();
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw missing();
	}
	if (!Array.isArray(parsed)) throw missing();
	if (parsed.length > MAX_DOCS) {
		throw new CcError("CC_INPUT_TOO_LARGE", `The CLI parsed more than ${MAX_DOCS} Code Connect docs; publish a smaller set of files.`);
	}
	const notes: string[] = [];
	const docs: CliDoc[] = [];
	let outside = 0;
	for (const raw of parsed) {
		if (!isObj(raw) || typeof raw.figmaNode !== "string") continue;
		const doc: CliDoc = { ...raw, figmaNode: raw.figmaNode, label: typeof raw.label === "string" ? raw.label : "" };
		for (const key of ["_codeConnectFilePath", "_batchTemplateFilePath"] as const) {
			const v = raw[key];
			if (typeof v !== "string") {
				delete doc[key];
				continue;
			}
			const rel = cliPathToRepoRelative(v, ctx.root);
			if (rel === null) {
				delete doc[key];
				outside++;
			} else doc[key] = rel;
		}
		docs.push(doc);
	}
	if (outside) {
		notes.push(`${outside} file path${outside === 1 ? "" : "s"} in the CLI's output pointed outside repoRoot and ${outside === 1 ? "was" : "were"} left out.`);
	}
	return { docs, unreadable: parseUnreadable(run.stderr, ctx.root), notes };
}

// ---------------------------------------------------------------------------
// publish
// ---------------------------------------------------------------------------

export interface PublishItem {
	component?: string;
	url: string;
	label: string;
}

export interface ParsedPublish {
	published: PublishItem[];
	failed: Array<PublishItem & { reason: string }>;
	uiConflicts: PublishItem[];
	unreported: PublishItem[];
	validationFailures: Array<{ component?: string; url: string; reason: string }>;
	proPlanRestricted: boolean;
	activeSelection?: { library: string; framework: string; fileUrl?: string };
	httpStatus?: number;
	/** A request-level failure line ("Failed to upload to Figma: …"). */
	requestError?: string;
}

/**
 * Log patterns per CLI major. 1.x and 2.x share connect/upload.js's wording
 * as far as the captured 2.1.1 logs and the 1.x sources show; a second entry
 * is the place to diverge when a release rewords them.
 */
const PUBLISH_PATTERNS = {
	success: /^Successfully uploaded to Figma, for (.+):$/,
	failed: /^Failed to upload to Figma, for (.+):$/,
	conflict: /node\(s\) already have UI-created Code Connect mappings in Figma for label "(.+)":$/,
	arrow: /^->\s+(.*?)\s*(https?:\/\/\S+)$/,
	validation: /^Validation failed for (.*?) \((https?:\/\/[^\s)]+)\): (.+)$/,
	activeSelection: /^Code Connect active selection set$/,
	library: /^Library:\s+(.+)$/,
	framework: /^Framework:\s+(.+)$/,
	proRestricted: /Your Professional plan supports Code Connect for one library and one framework\./,
	httpFailure: /^Failed to upload to Figma \((\d{3})\)(?::\s*(.*))?$/,
	requestFailure: /^Failed to upload to Figma: (.+)$/,
} as const;

const PATTERNS_BY_MAJOR: Record<number, typeof PUBLISH_PATTERNS> = { 1: PUBLISH_PATTERNS, 2: PUBLISH_PATTERNS };

function patternsFor(major: number): typeof PUBLISH_PATTERNS {
	return PATTERNS_BY_MAJOR[major] ?? PUBLISH_PATTERNS;
}

/** "fileKey:nodeId" for a Figma URL, or the trimmed URL when it doesn't parse. */
export function nodeKeyOf(url: string): string {
	const parsed = parseFigmaNodeUrl(url);
	if (parsed.ok && parsed.value.fileKey) return `${parsed.value.fileKey}:${normalizeNodeId(parsed.value.nodeId) ?? parsed.value.nodeId}`;
	return url.trim();
}

function itemKey(url: string, label: string): string {
	return `${nodeKeyOf(url)}\0${label}`;
}

function itemOf(doc: CliDoc): PublishItem {
	return { ...(doc.component ? { component: doc.component } : {}), url: doc.figmaNode, label: doc.label };
}

export function parsePublishOutput(run: CliRun, docs: readonly CliDoc[], major: number): ParsedPublish {
	const P = patternsFor(major);
	const lines = `${run.stderr}\n${run.stdout}`.split(/\r?\n/);
	const published = new Set<string>();
	const failed = new Map<string, string>();
	const conflicts = new Set<string>();
	const validationFailures: ParsedPublish["validationFailures"] = [];
	let proPlanRestricted = false;
	let activeSelection: ParsedPublish["activeSelection"];
	let httpStatus: number | undefined;
	let requestError: string | undefined;

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].replace(/\s+$/, "");
		const trimmed = line.trim();
		const success = trimmed.match(P.success);
		if (success) {
			const label = success[1];
			for (let j = i + 1; j < lines.length; j++) {
				const a = lines[j].trim().match(P.arrow);
				if (!a) break;
				published.add(itemKey(a[2], label));
				i = j;
			}
			continue;
		}
		const conflict = trimmed.match(P.conflict);
		if (conflict) {
			const label = conflict[1];
			for (let j = i + 1; j < lines.length; j++) {
				const a = lines[j].trim().match(P.arrow);
				if (!a) break;
				conflicts.add(itemKey(a[2], label));
				i = j;
			}
			continue;
		}
		const failedHeader = trimmed.match(P.failed);
		if (failedHeader) {
			// Indented block: "  Component\n  <url>\n\n  reason…", items separated by blank lines.
			const label = failedHeader[1];
			let current: string | null = null;
			const reasons = new Map<string, string[]>();
			let j = i + 1;
			for (; j < lines.length; j++) {
				const l = lines[j];
				if (l.trim() === "") continue;
				if (!/^\s/.test(l)) break;
				const t = l.trim();
				if (/^https?:\/\/\S+$/.test(t)) {
					current = itemKey(t, label);
					if (!reasons.has(current)) reasons.set(current, []);
					continue;
				}
				const next = lines[j + 1]?.trim() ?? "";
				// A component line is followed directly by its URL line.
				if (/^https?:\/\/\S+$/.test(next)) continue;
				if (current) reasons.get(current)?.push(t);
			}
			for (const [k, r] of reasons) failed.set(k, r.join(" ").slice(0, MAX_MESSAGE) || "Upload failed.");
			i = j - 1;
			continue;
		}
		const validation = trimmed.match(P.validation);
		if (validation) {
			const [, component, url, reason] = validation;
			validationFailures.push({ ...(component && component !== "undefined" ? { component } : {}), url, reason: reason.slice(0, MAX_MESSAGE) });
			continue;
		}
		if (P.activeSelection.test(trimmed)) {
			let library = "";
			let framework = "";
			let fileUrl: string | undefined;
			for (let j = i + 1; j < Math.min(lines.length, i + 10); j++) {
				const t = lines[j].trim();
				const lib = t.match(P.library);
				if (lib) {
					library = lib[1].trim();
					const nextUrl = lines[j + 1]?.trim();
					if (nextUrl && /^https?:\/\/\S+$/.test(nextUrl)) fileUrl = nextUrl;
					continue;
				}
				const fw = t.match(P.framework);
				if (fw) {
					framework = fw[1].trim();
					break;
				}
			}
			if (library || framework) activeSelection = { library, framework, ...(fileUrl ? { fileUrl } : {}) };
			continue;
		}
		if (P.proRestricted.test(trimmed)) {
			proPlanRestricted = true;
			continue;
		}
		const http = trimmed.match(P.httpFailure);
		if (http) {
			httpStatus = Number(http[1]);
			requestError = trimmed.slice(0, MAX_MESSAGE);
			continue;
		}
		if (P.requestFailure.test(trimmed)) requestError = trimmed.slice(0, MAX_MESSAGE);
	}

	const out: ParsedPublish = {
		published: [],
		failed: [],
		uiConflicts: [],
		unreported: [],
		validationFailures,
		proPlanRestricted,
		...(activeSelection ? { activeSelection } : {}),
		...(httpStatus !== undefined ? { httpStatus } : {}),
		...(requestError ? { requestError } : {}),
	};
	for (const doc of docs) {
		const k = itemKey(doc.figmaNode, doc.label);
		const item = itemOf(doc);
		if (published.has(k)) out.published.push(item);
		else if (conflicts.has(k)) out.uiConflicts.push(item);
		else if (failed.has(k)) out.failed.push({ ...item, reason: failed.get(k) as string });
		else out.unreported.push(item);
	}
	return out;
}

// ---------------------------------------------------------------------------
// unpublish
// ---------------------------------------------------------------------------

export interface ParsedUnpublish {
	deleted: Array<{ url: string; label: string }>;
	failed: Array<{ url: string; label: string; reason: string }>;
	noneFound: boolean;
	httpStatus?: number;
	requestError?: string;
}

export function parseUnpublishOutput(run: CliRun): ParsedUnpublish {
	const lines = `${run.stderr}\n${run.stdout}`.split(/\r?\n/);
	const out: ParsedUnpublish = { deleted: [], failed: [], noneFound: false };
	for (let i = 0; i < lines.length; i++) {
		const t = lines[i].trim();
		if (/^Successfully deleted \d+ Code Connect mapping\(s\):$/.test(t)) {
			for (let j = i + 1; j < lines.length; j++) {
				const m = lines[j].trim().match(/^(https?:\/\/\S+) \((.+)\)$/);
				if (!m) break;
				out.deleted.push({ url: m[1], label: m[2] });
				i = j;
			}
			continue;
		}
		if (/^Failed to delete \d+ Code Connect mapping\(s\):$/.test(t)) {
			for (let j = i + 1; j < lines.length; j++) {
				const m = lines[j].trim().match(/^✗\s+(https?:\/\/\S+) \((.+?)\): (.*)$/);
				if (!m) break;
				out.failed.push({ url: m[1], label: m[2], reason: m[3].slice(0, MAX_MESSAGE) });
				i = j;
			}
			continue;
		}
		if (/^No Code Connect mappings were found to delete\.$/.test(t)) {
			out.noneFound = true;
			continue;
		}
		const http = t.match(/^Failed to unpublish from Figma \((\d{3})\)/);
		if (http) {
			out.httpStatus = Number(http[1]);
			out.requestError = t.slice(0, MAX_MESSAGE);
			continue;
		}
		if (/^(?:Failed to unpublish from Figma|Insufficient permissions to unpublish|Invalid Figma URL format|Failed to delete docs)/.test(t)) {
			out.requestError = t.slice(0, MAX_MESSAGE);
		}
	}
	return out;
}

/** Files listed by `unpublish --dry-run` (files mode): the per-file lines after "Files that would be unpublished:". */
export function parseUnpublishDryRun(run: CliRun, root: string): { files: string[]; unreadable: UnreadableFile[] } {
	const lines = run.stderr.split(/\r?\n/);
	const start = lines.findIndex((l) => l.trim() === "Files that would be unpublished:");
	const files: string[] = [];
	if (start >= 0) {
		for (const l of lines.slice(start + 1)) {
			const t = l.trim();
			if (/^Dry run complete/.test(t)) break;
			const f = isFileLine(t);
			if (!f) continue;
			const rel = cliPathToRepoRelative(f, root);
			if (rel && !files.includes(rel)) files.push(rel);
		}
	}
	return { files: files.sort(), unreadable: parseUnreadable(run.stderr, root) };
}

// ---------------------------------------------------------------------------
// preview
// ---------------------------------------------------------------------------

export interface PreviewItem {
	url: string;
	nodeId: string;
	/** Repo-relative. */
	filePath: string;
	success: boolean;
	snippet?: string;
	language?: string;
	component?: string;
	error?: string;
	propertyCombinationLabel?: string;
	propertyCombinationLabels?: string[];
	unresolvedInstances?: Array<{ name?: string; guid?: string }>;
}

const MAX_SNIPPET = 64 * 1024;

/** The JSON array `preview --output json` prints. Returns null when stdout has none. */
export function parsePreviewOutput(run: CliRun, ctx: { root: string; projectRel: string }): PreviewItem[] | null {
	const text = run.stdout.trim();
	const start = text.indexOf("[");
	if (start < 0) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(text.slice(start));
	} catch {
		return null;
	}
	if (!Array.isArray(parsed)) return null;
	const out: PreviewItem[] = [];
	for (const raw of parsed.slice(0, 2_000)) {
		if (!isObj(raw)) continue;
		const filePath = typeof raw.filePath === "string" ? raw.filePath : "";
		const joined = posix.normalize(posix.join(ctx.projectRel === "." ? "" : ctx.projectRel, filePath.replace(/\\/g, "/")));
		const rel = cliPathToRepoRelative(filePath, ctx.root) ?? (joined.startsWith("../") || joined === ".." ? "" : joined);
		const item: PreviewItem = {
			url: typeof raw.url === "string" ? raw.url.slice(0, 2048) : "",
			nodeId: typeof raw.nodeId === "string" ? (normalizeNodeId(raw.nodeId) ?? raw.nodeId.slice(0, 64)) : "",
			filePath: rel,
			success: raw.success === true,
		};
		if (typeof raw.snippet === "string") item.snippet = raw.snippet.slice(0, MAX_SNIPPET);
		if (typeof raw.language === "string") item.language = raw.language.slice(0, 64);
		if (typeof raw.component === "string") item.component = raw.component.slice(0, 256);
		if (typeof raw.error === "string") item.error = raw.error.slice(0, MAX_MESSAGE);
		if (typeof raw.propertyCombinationLabel === "string") item.propertyCombinationLabel = raw.propertyCombinationLabel.slice(0, 512);
		if (Array.isArray(raw.propertyCombinationLabels)) {
			item.propertyCombinationLabels = raw.propertyCombinationLabels.filter((x): x is string => typeof x === "string").slice(0, 50);
		}
		if (Array.isArray(raw.unresolvedInstances)) {
			item.unresolvedInstances = raw.unresolvedInstances
				.filter(isObj)
				.slice(0, 50)
				.map((u) => ({
					...(typeof u.name === "string" ? { name: u.name.slice(0, 256) } : {}),
					...(typeof u.guid === "string" ? { guid: u.guid.slice(0, 128) } : {}),
				}));
		}
		out.push(item);
	}
	return out;
}
