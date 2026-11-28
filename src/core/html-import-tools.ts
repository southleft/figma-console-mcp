/**
 * figma_import_html registration (spec §2, §3.2): a web page or HTML string → editable Figma layers.
 *
 * The handler runs as an MCP task when the client supports tasks (Local Mode, v2 SDK) through
 * runAsTaskIfSupported, and everything inside the work uses the task's run context: on re-entry
 * after an input_required round (attach-mode confirmation) the answers exist only there
 * (tasks.ts withInputResponses). Cancellation and progress come from either SDK shape
 * (readRequestContext): v2 `ctx.mcpReq`, v1 `extra` (the Worker).
 *
 * Worker-safe: the capture backend is injected (Local Chrome / attach from local.ts, Browser
 * Rendering from index.ts), so nothing here imports Node built-ins or local/.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { confirmStep, fingerprint, notConfirmedResult } from "./confirm.js";
import { anySignal } from "./html-import/async-util.js";
import { IMPORT_HTML_DESCRIPTION } from "./html-import/contract.js";
import { createDesignSystemStage } from "./html-import/ds-match.js";
import {
	type DesignSystemStage,
	type PipelineDeps,
	type PipelineLogger,
	runImport,
} from "./html-import/pipeline.js";
import type { PluginConnector } from "./html-import/plugin-scripts.js";
import { buildImportHtmlInput } from "./html-import/schema.js";
import type { CaptureBackend } from "./html-import/types.js";
import { createChildLogger } from "./logger.js";
import { runAsTaskIfSupported } from "./tasks.js";

export interface HtmlImportToolOptions {
	isRemoteMode?: boolean;
	/** Absent → the tool is registered but answers CAPTURE_UNAVAILABLE. `target` lets Local pick attach vs launched Chrome. */
	getCaptureBackend?: (target: {
		kind: "url" | "html" | "file";
	}) => CaptureBackend | Promise<CaptureBackend>;
	/** Cloud cost control: resolves a release fn or throws HtmlImportError(QUOTA_EXCEEDED|CLOUD_IMPORT_DISABLED|BUSY|CLOUD_AUTH_REQUIRED). */
	acquireSlot?: () => Promise<() => void>;
	/**
	 * Local: ports a captured page must never open a socket to, on any host (§13.7). Build it with
	 * protectedBridgePorts() from html-import/local/protected-ports.ts: the bridge range of the
	 * server's preferred port (FIGMA_WS_PORT moves it), the port actually bound, and the MCP HTTP
	 * port. Read on every import, so a later fallback port is included.
	 */
	protectedLocalPorts?: () => number[];
	/**
	 * Design-system snapping stage (spec §10). Defaults to the built-in matcher (ds-match.ts);
	 * `null` turns it off (nothing is bound and `tokens` is absent), for tests.
	 */
	designSystem?: DesignSystemStage | null;
	/** Not in the spec's options: test seams (logger spy, deterministic ids, short heartbeat). */
	logger?: PipelineLogger;
	pipeline?: Partial<
		Pick<
			PipelineDeps,
			| "importId"
			| "now"
			| "heartbeatMs"
			| "cleanupRetryDelayMs"
			| "allowAttachActions"
			| "observeViewport"
		>
	>;
}

interface Notification {
	method: string;
	params?: Record<string, unknown>;
}

export interface RequestContextView {
	signal?: AbortSignal;
	progressToken?: string | number;
	notify?: (n: Notification) => Promise<void> | void;
}

/**
 * The two SDK shapes, every access optional (spec §3.2): v2 `ctx.mcpReq.{signal,_meta,notify}`,
 * v1 `extra.{signal,_meta,sendNotification}`.
 */
export function readRequestContext(ctx: unknown): RequestContextView {
	const c = (ctx ?? {}) as {
		mcpReq?: {
			signal?: unknown;
			_meta?: { progressToken?: unknown };
			notify?: unknown;
		};
		signal?: unknown;
		_meta?: { progressToken?: unknown };
		sendNotification?: unknown;
	};
	const out: RequestContextView = {};
	const isSignal = (s: unknown): s is AbortSignal =>
		!!s &&
		typeof s === "object" &&
		typeof (s as AbortSignal).aborted === "boolean";
	const token = (t: unknown) =>
		typeof t === "string" || typeof t === "number" ? t : undefined;
	const v2 = c.mcpReq;
	if (v2 && typeof v2 === "object") {
		if (isSignal(v2.signal)) out.signal = v2.signal;
		const t = token(v2._meta?.progressToken);
		if (t !== undefined) out.progressToken = t;
		if (typeof v2.notify === "function") {
			const notify = v2.notify as (n: Notification) => Promise<void>;
			out.notify = (n) => notify.call(v2, n);
		}
		return out;
	}
	if (isSignal(c.signal)) out.signal = c.signal;
	const t = token(c._meta?.progressToken);
	if (t !== undefined) out.progressToken = t;
	if (typeof c.sendNotification === "function") {
		const send = c.sendNotification as (n: Notification) => Promise<void>;
		out.notify = (n) => send.call(c, n);
	}
	return out;
}

const logger = createChildLogger({ component: "html-import" });

export function registerHtmlImportTools(
	server: McpServer,
	getDesktopConnector: () => Promise<PluginConnector>,
	options: HtmlImportToolOptions = {},
): void {
	const isRemoteMode = options.isRemoteMode === true;
	const deps: PipelineDeps = {
		mode: isRemoteMode ? "cloud" : "local",
		getDesktopConnector,
		...(options.getCaptureBackend
			? { getCaptureBackend: options.getCaptureBackend }
			: {}),
		...(options.acquireSlot ? { acquireSlot: options.acquireSlot } : {}),
		...(options.protectedLocalPorts
			? { protectedLocalPorts: options.protectedLocalPorts }
			: {}),
		...(options.designSystem === null
			? {}
			: { designSystem: options.designSystem ?? createDesignSystemStage() }),
		logger: options.logger ?? logger,
		...(options.pipeline ?? {}),
	};

	server.registerTool(
		"figma_import_html",
		{
			description: IMPORT_HTML_DESCRIPTION,
			inputSchema: buildImportHtmlInput({ isRemoteMode }),
		},
		async (args: unknown, ctx: unknown) =>
			runAsTaskIfSupported(
				ctx,
				(taskSignal, runCtx) => {
					const rc = readRequestContext(runCtx);
					const signal = anySignal([taskSignal, rc.signal]);
					const token = rc.progressToken;
					const notify = rc.notify;
					const progress =
						token !== undefined && notify
							? (percent: number, message: string) => {
									try {
										const p = notify({
											method: "notifications/progress",
											params: {
												progressToken: token,
												progress: percent,
												total: 100,
												message,
											},
										});
										if (p && typeof (p as Promise<void>).catch === "function")
											(p as Promise<void>).catch(() => undefined);
									} catch {
										// A client that went away can't take progress; the import goes on.
									}
								}
							: undefined;
					return runImport(args, deps, {
						signal,
						...(progress ? { progress } : {}),
						confirmAttach: (origin: string) => {
							const step = confirmStep(
								server,
								runCtx as Parameters<typeof confirmStep>[1],
								`confirm_attach_${fingerprint(origin)}`,
								{
									message: `Capture ${origin} in your own Chrome (with your signed-in session)? A new tab opens and closes when done.`,
									fields: {
										proceed: {
											type: "boolean",
											title: "Capture",
											default: true,
										},
									},
								},
							);
							if (step.status === "ask") return step.result;
							if (step.status === "declined" || step.status === "cancelled")
								return notConfirmedResult("the capture", step);
							if (step.status === "accepted" && step.content.proceed === false)
								return notConfirmedResult("the capture", {
									status: "declined",
								});
							return null;
						},
					});
				},
				{ statusMessage: "Importing HTML…" },
			) as never,
	);
}
