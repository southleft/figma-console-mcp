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
	registerTokenBrowserApp(s, withCurrentUrl(createTokenBrowserDataFetcher(deps)), () => currentUrl, opts.html.tokenBrowser, async (ids, fileKey) => {
		const connector = await opts.getDesktopConnector();
		const check = await connector.executeCodeViaUI("return figma.fileKey || null", 10000);
		const paired = check?.result;
		// A plugin that doesn't report its key is taken to be the browsed file,
		// as the variable read itself does (data.ts bridgeTarget).
		if (paired && fileKey && paired !== fileKey) {
			throw new Error("the paired plugin has a different file open than the one being browsed");
		}
		return fetchLibraryVariables(connector, ids);
	});
	registerDesignSystemDashboardApp(s, auditData, () => currentUrl, opts.html.dashboard);
	if (mode === "auto") listAppToolsOnlyForAppClients(s);
	return true;
}
