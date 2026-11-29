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
import { convertFigmaVariablesToDocument, format as formatTokenDocument } from "../../core/tokens/index.js";
import { type AppHtmlLoader, builtAppHtml, fileUrlBase } from "../shared/server.js";

const TOKEN_BROWSER_URI = "ui://figma-console/token-browser";

/** Formats the Download menu offers (a subset of figma_export_tokens'). */
export const TOKEN_BROWSER_EXPORT_FORMATS = ["dtcg", "css-vars", "tailwind-v4", "scss", "ts-module", "json-flat"] as const;
type ExportFormat = (typeof TOKEN_BROWSER_EXPORT_FORMATS)[number];

export interface TokenBrowserData {
	variables: any[];
	collections: any[];
	fileInfo?: { name: string };
	[key: string]: any;
}

/** Format the browser's tokens for download. Pure, so it's testable without a server. */
export function exportTokenBrowserData(
	data: TokenBrowserData,
	format: ExportFormat,
	fileKey?: string,
): { files: Array<{ path: string; content: string }>; warnings: string[] } {
	const { document, warnings } = convertFigmaVariablesToDocument(
		{ collections: data.collections ?? [], variables: data.variables ?? [] },
		{ figmaFileKey: fileKey },
	);
	const result = formatTokenDocument(document, { target: { format } });
	return { files: result.files, warnings: [...warnings, ...result.warnings] };
}

function fileKeyOf(url: string | undefined): string | undefined {
	const m = url?.match(/figma\.com\/(?:design|file|board|slides|proto)\/([A-Za-z0-9]+)(?:\/branch\/([A-Za-z0-9]+))?/);
	return m ? m[2] || m[1] : undefined;
}

/**
 * Register the Token Browser MCP App with the server.
 *
 * @param server - The MCP server instance (v2 locally, v1 in Cloud Mode)
 * @param getVariablesHandler - Function to fetch variables data
 * @param getCurrentUrl - The active file's URL, remembered at launch so the
 *   app's refresh shows the same file even if another file becomes active
 * @param loadHtml - Returns the app's HTML (defaults to the built file on disk)
 */
export function registerTokenBrowserApp(
	server: McpServer,
	getVariablesHandler: (fileUrl?: string) => Promise<TokenBrowserData>,
	getCurrentUrl?: () => string | null,
	loadHtml: AppHtmlLoader = builtAppHtml("token-browser"),
): void {
	// Shared state: remember last URL so refresh tool can reuse it
	let lastFileUrl: string | undefined;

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
				lastFileUrl = fileUrl || getCurrentUrl?.() || undefined;
				const result = await getVariablesHandler(fileUrl);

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
				const url = lastFileUrl || getCurrentUrl?.() || undefined;
				const data = await getVariablesHandler(url);
				const out = exportTokenBrowserData(data, format, fileKeyOf(url));
				return { content: [{ type: "text" as const, text: JSON.stringify(out) }] };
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
