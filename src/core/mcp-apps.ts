/**
 * MCP Apps availability, shared by Local Mode (v2 SDK) and Cloud Mode (v1 SDK).
 *
 * ENABLE_MCP_APPS:
 *   unset or "true" — the apps are on, and their tools are listed only to
 *             clients that declare the MCP Apps extension
 *             (io.modelcontextprotocol/ui) with the app MIME type, or whose
 *             capabilities are unknown. Clients known not to render apps
 *             don't see them, so they cost no tokens there. ("true" was the
 *             old opt-in and is in many existing configs.)
 *   "always" — listed to every client, for a host that renders apps without
 *             declaring the extension.
 *   "false"  — the app tools aren't registered.
 *
 * Deliberately no runtime import of @modelcontextprotocol/ext-apps: it's
 * ESM-only and this module is loaded by jest and by the Worker build.
 */
import { APP_LAUNCHER_TOOLS, APP_TOOLS } from "./toolsets.js";

export const UI_EXTENSION_ID = "io.modelcontextprotocol/ui";
export const APP_MIME_TYPE = "text/html;profile=mcp-app";
const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";

/** Every tool that belongs to an MCP App: the launchers and their app-only refresh tools. */
export const ALL_APP_TOOLS: readonly string[] = [...APP_LAUNCHER_TOOLS, ...APP_TOOLS];

export type AppsMode = "on" | "off" | "auto";

export function appsMode(value?: string): AppsMode {
	const raw =
		value ?? (typeof process !== "undefined" ? process.env?.ENABLE_MCP_APPS : undefined);
	const v = (raw ?? "").trim().toLowerCase();
	if (v === "always" || v === "force") return "on";
	if (v === "false" || v === "0" || v === "off" || v === "no") return "off";
	return "auto";
}

/** True when the client declared the MCP Apps extension and accepts HTML apps. */
export function clientSupportsApps(caps: unknown): boolean {
	const ext = (caps as { extensions?: Record<string, unknown> } | undefined)?.extensions?.[UI_EXTENSION_ID] as
		| { mimeTypes?: unknown }
		| undefined;
	if (!ext || typeof ext !== "object") return false;
	// The extension's settings list the content types the host renders; an
	// empty declaration predates mimeTypes and means HTML apps.
	if (!Array.isArray(ext.mimeTypes)) return true;
	return ext.mimeTypes.includes(APP_MIME_TYPE);
}

type ListHandler = (request: unknown, ctx: unknown) => Promise<{ tools: Array<{ name: string }> } & Record<string, unknown>>;
interface ProtocolInternals {
	_requestHandlers?: Map<string, ListHandler>;
	getClientCapabilities?: () => unknown;
}

/**
 * Client capabilities for this request: the request envelope (2026-07-28;
 * v2 SDK ctx, or the raw `_meta` on the v1 SDK), else what initialize declared.
 * Undefined when nothing is known, e.g. a stateless HTTP request on a server
 * built for that request alone.
 */
function capabilitiesFor(server: ProtocolInternals, request: unknown, ctx: unknown): unknown {
	const envelope = (ctx as { mcpReq?: { envelope?: Record<string, unknown> } } | undefined)?.mcpReq?.envelope;
	const fromEnvelope =
		envelope?.[CLIENT_CAPABILITIES_META_KEY] ??
		(request as { params?: { _meta?: Record<string, unknown> } } | undefined)?.params?._meta?.[CLIENT_CAPABILITIES_META_KEY];
	if (fromEnvelope) return fromEnvelope;
	try {
		return server.getClientCapabilities?.();
	} catch {
		return undefined;
	}
}

/**
 * In "auto" mode, leave the app tools out of tools/list for clients known
 * not to render apps. Wraps the SDK's own tools/list handler (both SDK
 * majors keep it in `_requestHandlers`), so it must run after the first tool
 * is registered. Returns false if the handler wasn't found, so the caller can
 * fall back to listing the apps for everyone.
 */
export function listAppToolsOnlyForAppClients(mcpServer: { server: unknown }): boolean {
	const server = mcpServer.server as ProtocolInternals;
	const handlers = server._requestHandlers;
	const original = handlers?.get("tools/list");
	if (!handlers || !original) return false;
	handlers.set("tools/list", async (request, ctx) => {
		const result = await original(request, ctx);
		const caps = capabilitiesFor(server, request, ctx);
		// Unknown client: list them (hiding would make the apps unreachable on
		// stateless HTTP). Known client without app support: leave them out.
		if (caps === undefined || clientSupportsApps(caps)) return result;
		return { ...result, tools: result.tools.filter((t) => !ALL_APP_TOOLS.includes(t.name)) };
	});
	return true;
}
