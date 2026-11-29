/**
 * Errors for figma_import_html (spec §2.5).
 *
 * Every failure the person can act on is an HtmlImportError with a stable code; toToolError() turns
 * it into the MCP error result. Messages are written for the person and never contain a full URL,
 * the HTML body, page text or tokens: anything not built by us goes through redactUrlsInText().
 */

import { redactUrlsInText } from "./redact.js";

/**
 * Plugin script stages (spec §11.0). CLEANUP's own failures never reach the result: they only pick
 * the cleanup note appended to the error that triggered the cleanup (§2.5).
 */
export type PluginStage =
	| "PROBE"
	| "IMAGES"
	| "BUILD"
	| "FINALIZE"
	| "CLEANUP"
	| "EXPORT";

export type HtmlImportErrorCode =
	| "INVALID_INPUT"
	| "URL_SCHEME_NOT_ALLOWED"
	| "URL_CREDENTIALS"
	| "FILE_URLS_DISABLED"
	| "FILE_OUTSIDE_ROOTS"
	| "PRIVATE_ADDRESS_BLOCKED"
	| "DNS_UNVERIFIED"
	| "CLOUD_IMPORT_DISABLED"
	| "QUOTA_EXCEEDED"
	| "BUSY"
	| "CLOUD_AUTH_REQUIRED"
	| "BROWSER_NOT_FOUND"
	| "BROWSER_LAUNCH_FAILED"
	| "BROWSER_CLOSED"
	| "PROTOCOL_ERROR"
	| "BRIDGE_ACCESS_BLOCKED"
	| "NAVIGATION_FAILED"
	| "TIMEOUT"
	| "SELECTOR_NOT_FOUND"
	| "SELECTOR_INVALID"
	| "ACTION_FAILED"
	| "NOT_DESIGN_FILE"
	| "PARENT_INVALID"
	| "FILE_CHANGED"
	| "BRIDGE_UNAVAILABLE"
	| `${PluginStage}_FAILED`
	| `${PluginStage}_TIMEOUT`
	| "TOTAL_TIMEOUT"
	| "CANCELLED"
	| "CAPTURE_UNAVAILABLE"
	// Not in the spec's table: the code for a bug or an unexpected exception, so the result still
	// has a code and the raw message is redacted.
	| "INTERNAL_ERROR";

const MESSAGE_MAX_CHARS = 1_000;
const HINT_MAX_CHARS = 1_200;

export class HtmlImportError extends Error {
	readonly code: HtmlImportErrorCode;
	readonly hint?: string;

	constructor(code: HtmlImportErrorCode, message: string, hint?: string) {
		super(message);
		this.name = "HtmlImportError";
		this.code = code;
		if (hint !== undefined) this.hint = hint;
	}
}

export function isHtmlImportError(err: unknown): err is HtmlImportError {
	return err instanceof HtmlImportError;
}

function clip(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max)}…` : text;
}

export interface ToolErrorResult {
	content: Array<{ type: "text"; text: string }>;
	isError: true;
}

export interface ToolErrorPayload {
	error: string;
	code: HtmlImportErrorCode;
	hint?: string;
}

/** The `{ error, code, hint? }` payload for an error, redacted and size-capped. */
export function toErrorPayload(err: unknown): ToolErrorPayload {
	if (err instanceof HtmlImportError) {
		const payload: ToolErrorPayload = {
			error: clip(redactUrlsInText(err.message), MESSAGE_MAX_CHARS),
			code: err.code,
		};
		if (err.hint)
			payload.hint = clip(redactUrlsInText(err.hint), HINT_MAX_CHARS);
		return payload;
	}
	const raw = err instanceof Error ? err.message : String(err);
	return {
		error: clip(
			`HTML import failed: ${redactUrlsInText(raw)}`,
			MESSAGE_MAX_CHARS,
		),
		code: "INTERNAL_ERROR",
	};
}

/** MCP error result: `{ content:[{type:"text", text: JSON.stringify({ error, code, hint? })}], isError: true }`. */
export function toToolError(err: unknown): ToolErrorResult {
	return {
		content: [{ type: "text", text: JSON.stringify(toErrorPayload(err)) }],
		isError: true,
	};
}

// ---------------------------------------------------------------------------------------------
// Shared constructors for errors raised from several modules, so the wording stays identical.
// ---------------------------------------------------------------------------------------------

export function browserClosedError(): HtmlImportError {
	return new HtmlImportError(
		"BROWSER_CLOSED",
		"The browser closed unexpectedly.",
	);
}

/**
 * Chrome closed the DevTools connection because a managed-browser policy disallows remote
 * debugging. It arrives a few seconds after launch, so short captures can still finish.
 */
export function remoteDebuggingBlockedError(): HtmlImportError {
	return new HtmlImportError(
		"BROWSER_CLOSED",
		"Chrome closed the DevTools connection a few seconds after starting: a policy set by whoever manages this Chrome disallows remote debugging.",
		"Point FIGMA_HTML_IMPORT_BROWSER at a Chrome build that isn't managed by that policy, such as Chromium or Chrome for Testing.",
	);
}

export function protocolFrameTooLargeError(maxBytes: number): HtmlImportError {
	const mb = Math.round(maxBytes / (1024 * 1024));
	// Real caps are tens of MB; KB only shows up with the small caps tests use.
	const size = mb >= 1 ? `${mb} MB` : `${Math.ceil(maxBytes / 1024)} KB`;
	return new HtmlImportError(
		"PROTOCOL_ERROR",
		`The browser sent a message larger than ${size}; the capture was stopped.`,
		"Lower maxLayers or capture a smaller area with selectors.",
	);
}

export function protocolUnreadableError(): HtmlImportError {
	return new HtmlImportError(
		"PROTOCOL_ERROR",
		"The browser sent a message that couldn't be read; the capture was stopped.",
		"Lower maxLayers or capture a smaller area with selectors.",
	);
}

export function cancelledError(): HtmlImportError {
	return new HtmlImportError("CANCELLED", "Import cancelled.");
}

export function busyError(): HtmlImportError {
	return new HtmlImportError(
		"BUSY",
		"Another HTML import is running; try again when it finishes.",
	);
}

export function captureUnavailableError(): HtmlImportError {
	return new HtmlImportError(
		"CAPTURE_UNAVAILABLE",
		"HTML import isn't available in this server build.",
	);
}

/**
 * The error to reject with when an AbortSignal fires. A signal aborted with an HtmlImportError as
 * its reason (the pipeline's total-budget signal uses TOTAL_TIMEOUT) keeps that error; any other
 * abort is a cancellation.
 */
export function abortError(signal: AbortSignal): HtmlImportError {
	const reason: unknown = signal.reason;
	return reason instanceof HtmlImportError ? reason : cancelledError();
}

export function invalidInputError(problems: string[]): HtmlImportError {
	const listed = problems.slice(0, 20);
	const more =
		problems.length > listed.length
			? ` (+${problems.length - listed.length} more)`
			: "";
	return new HtmlImportError(
		"INVALID_INPUT",
		`Invalid input: ${listed.join(" ")}${more}`,
	);
}
