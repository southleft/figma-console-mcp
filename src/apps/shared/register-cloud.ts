/**
 * MCP Apps in Cloud Mode (Workers, v1 SDK). Same apps, tools and data as
 * Local Mode; the differences are where the HTML comes from (bundled as text
 * by Wrangler) and how the "current file" is found (the paired plugin's file,
 * read from the relay, since there's no local WebSocket bridge).
 */
import { registerDesignSystemAuditTool, registerDesignSystemDashboardApp } from "../design-system-dashboard/server.js";
import { registerTokenBrowserApp } from "../token-browser/server.js";
import { type AppDataDeps, createDesignSystemAuditDataFetcher, createTokenBrowserDataFetcher } from "./data.js";
import { appsMode, listAppToolsOnlyForAppClients } from "../../core/mcp-apps.js";
import { fetchLibraryVariables } from "../../core/tokens/library-variables.js";
import type { AppHtmlLoader } from "./server.js";

/** A cache that never holds anything. */
class NoCache<K, V> extends Map<K, V> {
	override set(): this {
		return this;
	}
}

export interface CloudAppsOptions {
	/** Value of ENABLE_MCP_APPS in the Worker's env ("true" | "false" | unset). */
	enableMcpApps?: string;
	/** The paired plugin's file URL, from the relay; null when not paired. */
	resolveCurrentFileUrl: () => Promise<string | null>;
	getFigmaAPI: AppDataDeps["getFigmaAPI"];
	getDesktopConnector: AppDataDeps["getDesktopConnector"];
	html: { tokenBrowser: AppHtmlLoader; dashboard: AppHtmlLoader };
}

/**
 * Register the plain audit tool (every client) and, unless switched off, the
 * Token Browser and Design System Dashboard apps. Returns whether the apps
 * were registered.
 */
export function registerCloudMcpApps(server: unknown, opts: CloudAppsOptions): boolean {
	let currentUrl: string | null = null;
	const deps: AppDataDeps = {
		getCurrentFileUrl: () => currentUrl,
		getFigmaAPI: opts.getFigmaAPI,
		getDesktopConnector: opts.getDesktopConnector,
		// No variables cache: Cloud's variable write tools don't share or clear
		// it (Local's do), so a cached copy would go stale after an edit.
		variablesCache: new NoCache(),
		// The audit cache is documented (5 minutes; forceRefresh re-crawls).
		auditDataCache: new Map(),
		// One paired plugin: bridge data is used only when it has the requested file.
		routesByFileKey: false,
		noFileMessage:
			"No Figma file to read. Pass a fileUrl, or pair the Desktop Bridge plugin with figma_pair_plugin so the open file is used.",
	};
	// Look up the paired file before each fetch that wasn't given a URL; the
	// plugin can switch files between calls.
	const withCurrentUrl =
		<A extends unknown[], R>(fn: (fileUrl?: string, ...rest: A) => Promise<R>) =>
		async (fileUrl?: string, ...rest: A): Promise<R> => {
			if (!fileUrl) currentUrl = await opts.resolveCurrentFileUrl().catch(() => null);
			return fn(fileUrl, ...rest);
		};
	const auditData = withCurrentUrl(createDesignSystemAuditDataFetcher(deps));
	const s = server as any;

	registerDesignSystemAuditTool(s, auditData, () => currentUrl);

	const mode = appsMode(opts.enableMcpApps ?? "");
	if (mode === "off") return false;
	// Cloud's connector can't route by file key; it reads the paired file.
	// Library variable IDs are only meaningful in the file that references
	// them, so read them only when the paired file is the one being browsed.
	registerTokenBrowserApp(s, withCurrentUrl(createTokenBrowserDataFetcher(deps)), () => currentUrl, {
		loadHtml: opts.html.tokenBrowser,
		// The read checks, in the same call, that it runs in the browsed file:
		// by the file key the plugin reports, or, when it reports none, by a few
		// of the browsed file's own variables (anchors).
		getLibraryVariables: async (ids, fileKey, anchors) =>
			fetchLibraryVariables(await opts.getDesktopConnector(), ids, undefined, { expectFileKey: fileKey, anchors }),
		// A short lifetime: downloads a few seconds apart share one read, while
		// a refresh, a new file (part of the key) or 30 seconds re-read it.
		libraryCacheMs: 30 * 1000,
	});
	registerDesignSystemDashboardApp(s, auditData, () => currentUrl, opts.html.dashboard);
	if (mode === "auto") listAppToolsOnlyForAppClients(s);
	return true;
}
