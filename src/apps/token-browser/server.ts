/**
 * Token Browser MCP App - Server Registration
 *
 * Registers tools and resource for the Token Browser MCP App, with the
 * official @modelcontextprotocol/ext-apps helpers.
 *
 * Data flow:
 *   1. LLM calls figma_browse_tokens → server fetches + caches data,
 *      returns SHORT summary to LLM (avoids context exhaustion)
 *   2. UI opens, connects, calls token_browser_refresh (app-only visibility)
 *   3. token_browser_refresh returns full JSON → UI renders
 *   4. The UI's Download menu calls token_browser_export (app-only), which
 *      formats the same data with the token exporter behind figma_export_tokens
 *
 * The full data goes through an app-only tool rather than the launcher's
 * structuredContent on purpose: some hosts pass structuredContent to the
 * model too, and a large file's tokens run to hundreds of kilobytes.
 */

import {
	RESOURCE_MIME_TYPE,
	registerAppResource,
	registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type AppHtmlLoader, builtAppHtml, fileUrlBase } from "../shared/server.js";
import { TOKEN_BROWSER_EXPORT_FORMATS, type TokenBrowserData, exportTokenBrowserData, fileKeyOf } from "./export.js";
import { type LibraryVariables, resolveLibraryAliases } from "../../core/tokens/library-variables.js";

export type { TokenBrowserData } from "./export.js";

const TOKEN_BROWSER_URI = "ui://figma-console/token-browser";

/**
 * Register the Token Browser MCP App with the server.
 *
 * @param server - The MCP server instance (v2 locally, v1 in Cloud Mode)
 * @param getVariablesHandler - Function to fetch variables data
 * @param getCurrentUrl - The active file's URL, remembered at launch so the
 *   app's refresh shows the same file even if another file becomes active
 * @param loadHtml - Returns the app's HTML (defaults to the built file on disk)
 * @param getLibraryVariables - Reads variables from other libraries that the
 *   tokens alias into, so downloads resolve them (as figma_export_tokens does)
 */
export function registerTokenBrowserApp(
	server: McpServer,
	getVariablesHandler: (fileUrl?: string) => Promise<TokenBrowserData>,
	getCurrentUrl?: () => string | null,
	loadHtml: AppHtmlLoader = builtAppHtml("token-browser"),
	getLibraryVariables?: (ids: string[], fileKey?: string) => Promise<LibraryVariables>,
): void {
	// Shared state: remember last URL so refresh tool can reuse it
	let lastFileUrl: string | undefined;
	// Library reads for downloads, reused for 5 minutes (as the variables are),
	// so downloading several formats reads the library once.
	// A failed read is cached too, so each download doesn't wait out the
	// same timeout again.
	const libraryCache = new Map<string, { at: number; lib?: LibraryVariables; error?: Error }>();
	const readLibraryCached = async (ids: string[], fileKey?: string): Promise<LibraryVariables> => {
		const cacheKey = `${fileKey ?? ""}::${[...ids].sort().join(",")}`;
		const hit = libraryCache.get(cacheKey);
		// Successful reads last 5 minutes; a failure only 30 seconds, so opening
		// the plugin or switching to the right file is picked up quickly.
		if (hit && Date.now() - hit.at < (hit.error ? 30 * 1000 : 5 * 60 * 1000)) {
			if (hit.error) throw hit.error;
			return hit.lib!;
		}
		libraryCache.clear(); // one file's library at a time
		try {
			const lib = await getLibraryVariables!(ids, fileKey);
			libraryCache.set(cacheKey, { at: Date.now(), lib });
			return lib;
		} catch (err) {
			const error = err instanceof Error ? err : new Error(String(err));
			libraryCache.set(cacheKey, { at: Date.now(), error });
			throw error;
		}
	};

	// Tool: fetches + caches data, returns SHORT summary to LLM
	registerAppTool(
		server,
		"figma_browse_tokens",
		{
			title: "Browse Design Tokens",
			description:
				"Open an interactive browser to explore design tokens (variables) from a Figma file. Shows tokens organized by collection with search, filtering, and mode switching; the user can download them as DTCG, CSS, Tailwind, SCSS, TypeScript or JSON, and share selected tokens with you. Data is displayed in the UI — do not attempt to list or describe the tokens in chat.",
			inputSchema: {
				fileUrl: z
					.string()
					.url()
					.optional()
					.describe(
						"Figma file URL. If not provided, uses the currently active file.",
					),
			},
			_meta: {
				ui: { resourceUri: TOKEN_BROWSER_URI },
			},
		},
		async ({ fileUrl }) => {
			try {
				const result = await getVariablesHandler(fileUrl);
				// Record the file after the fetch: in Cloud Mode the fetch is what
				// looks up the paired file, so getCurrentUrl is current only now.
				lastFileUrl = fileUrl || getCurrentUrl?.() || lastFileUrl;

				const varCount = result.variables?.length || 0;
				const colCount = result.collections?.length || 0;

				// Count by type
				const colors =
					result.variables?.filter((v: any) => v.resolvedType === "COLOR")
						.length || 0;
				const numbers =
					result.variables?.filter((v: any) => v.resolvedType === "FLOAT")
						.length || 0;

				return {
					content: [
						{
							type: "text" as const,
							text: `Token Browser opened: ${varCount} tokens across ${colCount} collections (${colors} colors, ${numbers} numbers). The interactive UI is now displaying the results — users can search, filter by type, and browse by collection.`,
						},
					],
				};
			} catch (error) {
				const errorMessage =
					error instanceof Error ? error.message : String(error);
				return {
					content: [
						{
							type: "text" as const,
							text: `Token Browser error: ${errorMessage}`,
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: returns full JSON data (app-only, hidden from LLM)
	registerAppTool(
		server,
		"token_browser_refresh",
		{
			title: "Token Browser Refresh",
			description: "Refresh token data (called from MCP App UI)",
			inputSchema: {
				fileUrl: z
					.string()
					.url()
					.optional()
					.describe("Figma file URL to refresh data for."),
			},
			_meta: {
				ui: {
					resourceUri: TOKEN_BROWSER_URI,
					visibility: ["app"],
				},
			},
		},
		async ({ fileUrl }) => {
			try {
				const url = fileUrl || lastFileUrl;
				const result = await getVariablesHandler(url);
				const resolvedUrl = url || getCurrentUrl?.() || undefined;
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({ ...result, fileUrl: fileUrlBase(resolvedUrl) }),
						},
					],
				};
			} catch (error) {
				const errorMessage =
					error instanceof Error ? error.message : String(error);
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: errorMessage,
								variables: [],
								collections: [],
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: formats the tokens for the UI's Download menu (app-only)
	registerAppTool(
		server,
		"token_browser_export",
		{
			title: "Token Browser Export",
			description: "Format the browsed tokens for download (called from MCP App UI)",
			inputSchema: {
				format: z.enum(TOKEN_BROWSER_EXPORT_FORMATS).describe("Output format."),
			},
			_meta: {
				ui: {
					resourceUri: TOKEN_BROWSER_URI,
					visibility: ["app"],
				},
			},
		},
		async ({ format }) => {
			try {
				const data = await getVariablesHandler(lastFileUrl);
				const url = lastFileUrl || getCurrentUrl?.() || undefined;
				const key = fileKeyOf(url);
				const base = { collections: data.collections ?? [], variables: data.variables ?? [] };
				const lib = getLibraryVariables
					? await resolveLibraryAliases(base, (ids) => readLibraryCached(ids, key))
					: null;
				const out = exportTokenBrowserData({ ...data, ...(lib?.payload ?? base) }, format, key);
				if (lib) out.warnings.unshift(...lib.warnings);
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								...out,
								...(lib && lib.summary.referenced > 0 ? { library: { ...lib.summary, skippedValues: out.unresolvedLibraryValues } } : {}),
							}),
						},
					],
				};
			} catch (error) {
				const errorMessage = error instanceof Error ? error.message : String(error);
				return {
					content: [{ type: "text" as const, text: JSON.stringify({ error: errorMessage, files: [], warnings: [] }) }],
					isError: true,
				};
			}
		},
	);

	// Resource: serves the Vite-built HTML
	registerAppResource(
		server,
		"Token Browser App",
		TOKEN_BROWSER_URI,
		{
			description:
				"Interactive browser for exploring Figma design tokens and variables",
		},
		async () => ({
			contents: [
				{
					uri: TOKEN_BROWSER_URI,
					mimeType: RESOURCE_MIME_TYPE,
					text: await loadHtml(),
				},
			],
		}),
	);
}
