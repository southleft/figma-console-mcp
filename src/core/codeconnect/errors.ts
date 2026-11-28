/**
 * Code Connect error codes and the tool-error envelope (spec §6.0).
 *
 * Tools throw `CcError` from anywhere in the pipeline; the handler's outer catch
 * turns it into `{ error, code, hint? }` with `isError: true`. A stable `code`
 * lets the model branch on the failure without parsing prose, and the hint tells
 * it (or the person) what to do next.
 */

export type CcErrorCode =
	| "CC_ROOT_REQUIRED"
	| "CC_ROOT_INVALID"
	| "CC_ROOT_TOO_BROAD"
	| "CC_PATH_OUTSIDE_ROOT"
	| "CC_PATH_SYMLINK"
	| "CC_PATH_NOT_FOUND"
	| "CC_PATH_NOT_CODE_CONNECT"
	| "CC_PATH_CONFLICT"
	| "CC_INPUT_TOO_LARGE"
	| "CC_INPUT_INVALID"
	| "CC_LOCAL_ONLY"
	| "CC_DOCS_REQUIRED"
	| "CC_NOT_CONNECTED"
	| "CC_BRIDGE_FAILED"
	| "CC_SCRIPT_ERROR"
	| "CC_REST_FORBIDDEN"
	| "CC_CONFIG_INVALID"
	| "CC_CONFIG_LEGACY"
	| "CC_CONFIG_UNSAFE"
	| "CC_CLI_PARSER_UNSUPPORTED"
	| "CC_CLI_NOT_FOUND"
	| "CC_CLI_OUTSIDE_ROOT"
	| "CC_CLI_TOO_OLD"
	| "CC_CLI_FAILED"
	| "CC_CLI_TIMEOUT"
	| "CC_CLI_CANCELLED"
	| "CC_CLI_OUTPUT_MISSING"
	| "CC_TMP_INSIDE_ROOT"
	| "CC_BUSY"
	| "CC_TOKEN_MISSING"
	| "CC_TOKEN_OAUTH"
	| "CC_TOKEN_INVALID"
	| "CC_PLAN_REQUIRED"
	| "CC_PLAN_UNKNOWN"
	| "CC_PLAN_MISMATCH"
	| "CC_LINT_BLOCKED"
	| "CC_UNREADABLE_FILES"
	| "CC_UNSAFE_NAME"
	| "CC_NODE_NOT_FOUND"
	| "CC_NODE_NOT_COMPONENT"
	| "CC_REMOTE_UNRESOLVED"
	| "CC_FORMAT_UNSUPPORTED"
	| "CC_SELF_CHECK_FAILED"
	| "CC_INTERNAL";

/**
 * Default hints; a thrower can pass a more specific one. A code that Cloud Mode
 * can raise either has a hint that holds in both modes (CC_DOCS_REQUIRED) or
 * gets a mode-aware hint at every Cloud-reachable throw site (CC_NOT_CONNECTED:
 * notConnectedHint in figma-context.ts), since Cloud has no repoRoot,
 * FIGMA_CODE_CONNECT_ROOT or FIGMA_ACCESS_TOKEN.
 */
const DEFAULT_HINTS: Partial<Record<CcErrorCode, string>> = {
	CC_ROOT_REQUIRED:
		"Pass repoRoot (the absolute path of your repository) or set FIGMA_CODE_CONNECT_ROOT in the server environment.",
	CC_ROOT_TOO_BROAD:
		"Pass the repository folder itself, not your home folder or a parent of it.",
	CC_PATH_OUTSIDE_ROOT: "Use a repo-relative path that stays inside the repository (no .. segments).",
	CC_LOCAL_ONLY:
		"In Cloud Mode pass codeSource / manifestJson / files; content is returned for your client to write.",
	CC_DOCS_REQUIRED:
		"Pass files: each Code Connect file and figma.config.json as { path, content }, with repo-relative paths.",
	CC_NOT_CONNECTED:
		"Open the file in Figma with the Desktop Bridge plugin, or set FIGMA_ACCESS_TOKEN so the file can be read over REST.",
	CC_CONFIG_LEGACY:
		"Move the keys under codeConnect.react / codeConnect.swift up into codeConnect and add parser.",
	CC_CLI_NOT_FOUND:
		"Install it yourself: npm install --save-dev @figma/code-connect",
	CC_CLI_TOO_OLD: "Upgrade @figma/code-connect in the repo.",
	CC_TOKEN_MISSING:
		"Set FIGMA_ACCESS_TOKEN in the MCP server's environment to a personal access token with Code Connect: Write and File content: Read, then restart the client.",
	CC_TOKEN_OAUTH:
		"Create a personal access token (figd_…) with Code Connect: Write and File content: Read and set it as FIGMA_ACCESS_TOKEN.",
	CC_PLAN_REQUIRED: "Run a dry run first (dryRun: true) and pass the planId it returns.",
	CC_PLAN_UNKNOWN: "Run the dry run again in this session.",
	CC_PLAN_MISMATCH: "Run the dry run again and review it.",
	CC_SELF_CHECK_FAILED: "Nothing was written. Please report this.",
};

export class CcError extends Error {
	readonly code: CcErrorCode;
	readonly hint?: string;

	constructor(code: CcErrorCode, message: string, hint?: string) {
		super(message);
		this.name = "CcError";
		this.code = code;
		this.hint = hint ?? DEFAULT_HINTS[code];
	}
}

export function isCcError(e: unknown): e is CcError {
	return e instanceof CcError;
}

// Defense in depth: an unexpected error message (from a library, a CLI or the
// OS) could echo a Figma token. Tool errors land in transcripts, so mask anything
// shaped like one before it leaves the server (CVE-2026-39125 was token logging).
const TOKEN_LIKE = /fig[a-z]_[A-Za-z0-9_-]{16,}/g;
const HEADER_LIKE = /(x-figma-token|authorization)(\s*[:=]\s*)\S+/gi;

export function maskSecrets(text: string): string {
	return text
		.replace(TOKEN_LIKE, "[REDACTED]")
		.replace(HEADER_LIKE, "$1$2[REDACTED]");
}

export interface ToolErrorPayload {
	error: string;
	code: string;
	hint?: string;
}

export function toErrorPayload(err: unknown): ToolErrorPayload {
	if (err instanceof CcError) {
		const payload: ToolErrorPayload = {
			error: maskSecrets(err.message),
			code: err.code,
		};
		if (err.hint) payload.hint = maskSecrets(err.hint);
		return payload;
	}
	const message = err instanceof Error ? err.message : String(err);
	return {
		error: maskSecrets(message || "Unexpected error."),
		code: "CC_INTERNAL",
	};
}

export function toToolError(err: unknown): {
	content: Array<{ type: "text"; text: string }>;
	isError: true;
} {
	return {
		content: [{ type: "text", text: JSON.stringify(toErrorPayload(err)) }],
		isError: true,
	};
}
