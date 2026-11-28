/**
 * Classifies Desktop Bridge failures into diagram error codes (spec §19.3).
 *
 * The matched texts come from websocket-server.ts, websocket-connector.ts,
 * cloud-websocket-connector.ts, cloud-websocket-relay.ts and code.js's
 * EXECUTE_CODE handler. The bridge's own message always goes into
 * `details.bridgeMessage` (capped) so the user can see it, but it is never
 * logged: it can echo fragments of the generated script.
 */

import { BRIDGE_ERROR_HINT, DiagramError, NOT_CONNECTED_HINT, type DiagramErrorCode } from "./errors.js";

export const BRIDGE_MESSAGE_MAX = 500;

export const BRIDGE_TIMEOUT_HINT =
	"The script may still be finishing in Figma. It stops at its own deadline and removes what it created unless it had started replacing. Call figjam_read_diagram() in a few seconds to see what's on the board.";

export interface BridgeErrorInfo {
	code: DiagramErrorCode;
	message: string;
	hint: string;
	rolledBack?: "unknown";
	details: { bridgeMessage: string };
}

/**
 * Said when the connection dropped while a build script was running. Figma
 * doesn't cancel a running plugin script, so the build usually finishes with
 * nobody to answer; if the plugin itself was closed, the script stopped where
 * it was and nothing it created was tagged or cleaned up.
 */
export const BRIDGE_LOST_HINT =
	"The connection to the plugin dropped while the diagram script was running. If the plugin stayed open, the diagram was probably drawn; if it was closed or rerun, part of it may be left on the board (FigJam's undo removes it). Reconnect, then call figjam_read_diagram() before calling again, so it isn't drawn twice.";

export interface ClassifyOptions {
	/** The failure came from getDesktopConnector() itself. */
	connecting?: boolean;
	/**
	 * The command changes the board (a build). Failures that mean the command was
	 * sent and then its answer was lost report an unknown outcome.
	 */
	mutating?: boolean;
}

/** websocket-server.ts, cloud-websocket-relay.ts: the command was sent, then the connection went away. */
const LOST_AFTER_SEND = ["connection replaced by same file reconnection", "websocket client disconnected", "plugin switched files", "plugin disconnected"];

function messageOf(errOrEnvelope: unknown): string {
	if (errOrEnvelope instanceof Error) return errOrEnvelope.message;
	if (typeof errOrEnvelope === "string") return errOrEnvelope;
	if (errOrEnvelope && typeof errOrEnvelope === "object") {
		const o = errOrEnvelope as { error?: unknown; message?: unknown };
		if (typeof o.error === "string") return o.error;
		if (typeof o.message === "string") return o.message;
		return "The Desktop Bridge returned an unsuccessful result without a message.";
	}
	if (errOrEnvelope === undefined || errOrEnvelope === null) {
		return "The Desktop Bridge returned no result.";
	}
	return String(errOrEnvelope);
}

export function classifyBridgeError(errOrEnvelope: unknown, opts: ClassifyOptions = {}): BridgeErrorInfo {
	const raw = messageOf(errOrEnvelope);
	const bridgeMessage = raw.length > BRIDGE_MESSAGE_MAX ? `${raw.slice(0, BRIDGE_MESSAGE_MAX - 1)}…` : raw;
	const m = raw.toLowerCase();
	const details = { bridgeMessage };

	if (
		opts.connecting ||
		m.includes("no active file connected") ||
		m.includes("no websocket client connected") ||
		m.includes("no plugin connected")
	) {
		return {
			code: "NOT_CONNECTED",
			message: "No FigJam board is connected through the Desktop Bridge plugin.",
			hint: NOT_CONNECTED_HINT,
			details,
		};
	}
	// Timeouts are checked before "still busy": a second request that timed out
	// behind an earlier one mentions "still busy with an earlier …", but our
	// script is queued and may still run, so the rollback state is unknown.
	if (
		m.includes("command execute_code timed out") ||
		m.includes("execution timed out after") ||
		m.includes("request timed out after")
	) {
		return {
			code: "TIMEOUT",
			message: "The Figma plugin didn't answer before the timeout.",
			hint: BRIDGE_TIMEOUT_HINT,
			rolledBack: "unknown",
			details,
		};
	}
	if (m.includes("still busy with")) {
		return {
			code: "BRIDGE_BUSY",
			message: "The Desktop Bridge plugin is still busy with an earlier command.",
			hint: bridgeMessage,
			details,
		};
	}
	if (m.includes("syntax error:")) {
		return {
			code: "SCRIPT_ERROR",
			message: "The Figma plugin couldn't run the generated diagram script.",
			hint: "This is a bug in figma-console-mcp; please report it with the tool arguments.",
			details,
		};
	}
	if (m.includes("per-file targeting (fileKey) is local mode only".toLowerCase())) {
		return {
			code: "INVALID_INPUT",
			message: "fileKey targeting is only available in Local Mode.",
			hint: "Call again without fileKey; Cloud Mode draws in the paired board.",
			details,
		};
	}
	if (opts.mutating && LOST_AFTER_SEND.some((s) => m.includes(s))) {
		return {
			code: "BRIDGE_ERROR",
			message: "The connection to the Figma plugin dropped while the diagram was being drawn, so whether it finished isn't known.",
			hint: BRIDGE_LOST_HINT,
			rolledBack: "unknown",
			details,
		};
	}
	return {
		code: "BRIDGE_ERROR",
		message: "The Desktop Bridge reported an error.",
		hint: BRIDGE_ERROR_HINT,
		details,
	};
}

export function bridgeError(errOrEnvelope: unknown, opts: ClassifyOptions = {}): DiagramError {
	const info = classifyBridgeError(errOrEnvelope, opts);
	return new DiagramError({
		code: info.code,
		message: info.message,
		hint: info.hint,
		rolledBack: info.rolledBack,
		details: info.details,
	});
}
