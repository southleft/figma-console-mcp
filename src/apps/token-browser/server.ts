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
import { type Anchor, type LibraryVariables, isLibraryWarning, resolveLibraryAliases, withRemoteAsLibrary } from "../../core/tokens/library-variables.js";

export type { TokenBrowserData } from "./export.js";

const TOKEN_BROWSER_URI = "ui://figma-console/token-browser";

/**
 * Register the Token Browser MCP App with the server.
 *
 * @param server - The MCP server instance (v2 locally, v1 in Cloud Mode)
 * @param getVariablesHandler - Function to fetch variables data
 * @param getCurrentUrl - The active file's URL, remembered at launch so the
 *   app's refresh shows the same file even if another file becomes active
 * @param options.loadHtml - Returns the app's HTML (defaults to the built file on disk)
 * @param options.getLibraryVariables - Reads variables from other libraries
 *   that the tokens alias into, so downloads resolve them (as
 *   figma_export_tokens does)
 * @param options.libraryCacheMs - How long a finished library read is reused
 *   across downloads (default 5 minutes)
 */
export function registerTokenBrowserApp(
	server: McpServer,
	getVariablesHandler: (fileUrl?: string) => Promise<TokenBrowserData>,
	getCurrentUrl?: () => string | null,
	options: {
		loadHtml?: AppHtmlLoader;
		/** `anchors`: variables of the browsed file, so the read can check it runs there. */
		getLibraryVariables?: (ids: string[], fileKey?: string, anchors?: Anchor[]) => Promise<LibraryVariables>;
		libraryCacheMs?: number;
	} = {},
): void {
	const { loadHtml = builtAppHtml("token-browser"), getLibraryVariables, libraryCacheMs = 5 * 60 * 1000 } = options;
	// Shared state: remember last URL so refresh tool can reuse it
	let lastFileUrl: string | undefined;
	// The library read for downloads: one slot, holding the read in progress
	// or its result. A read in progress is always shared, so downloading
	// several formats at once reads the library once. A result then lasts
	// libraryCacheMs (5 minutes locally; 0 in Cloud Mode, which doesn't cache
	// variables either); a failure isn't reused once it finishes, so opening
	// the plugin or switching to the right file is picked up on the next
	// download. Refreshing the browser clears it.
	let librarySlot: {
		key: string;
		at: number;
		read: Promise<LibraryVariables>;
		settled: boolean;
		failed: boolean;
		/** Set by a refresh while the read was in progress: not reused once it finishes. */
		stale: boolean;
	} | null = null;
	// A refresh or reopening re-reads the library on the next download. A read
	// still in progress keeps serving downloads until it finishes (it started
	// moments ago), so a refresh mid-download doesn't start a second walk.
	const invalidateLibrary = () => {
		if (librarySlot && !librarySlot.settled) librarySlot.stale = true;
		else librarySlot = null;
	};
	const readLibraryCached = (ids: string[], fileKey?: string, anchors?: Anchor[]): Promise<LibraryVariables> => {
		const key = `${fileKey ?? ""}::${[...ids].sort().join(",")}`;
		const slot = librarySlot;
		if (slot && slot.key === key) {
			// A failed read isn't reused once it finishes: switching to the right
			// file or opening the plugin is picked up on the next download.
			const ttl = slot.failed ? 0 : libraryCacheMs;
			if (!slot.settled || (!slot.stale && Date.now() - slot.at < ttl)) return slot.read;
		}
		const read = getLibraryVariables!(ids, fileKey, anchors);
		const entry = { key, at: Date.now(), read, settled: false, failed: false, stale: false };
		librarySlot = entry;
		// Once finished, a read is kept only for its lifetime (none for a
		// failure), so a long-running server doesn't hold the last library.
		const settle = (failed: boolean) => {
			entry.settled = true;
			entry.failed = failed;
			entry.at = Date.now();
			const ttl = failed ? 0 : libraryCacheMs;
			if (ttl <= 0) {
				if (librarySlot === entry) librarySlot = null;
				return;
			}
			const timer = setTimeout(() => {
				if (librarySlot === entry) librarySlot = null;
			}, ttl);
			(timer as { unref?: () => void }).unref?.();
		};
		read.then(
			() => settle(false),
			() => settle(true),
		);
		return read;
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
				invalidateLibrary(); // opening the browser again re-reads the library too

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
				invalidateLibrary(); // a refresh re-reads the library on the next download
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
				// The library read runs in the file the variables came from (the
				// fetcher reports it), even if the active file changed meanwhile.
				const url = lastFileUrl || getCurrentUrl?.() || undefined;
				const key = data.sourceFileKey ?? fileKeyOf(url);
				// REST data lists the library collections a file uses next to its own.
				const base = withRemoteAsLibrary({ collections: data.collections ?? [], variables: data.variables ?? [] });
				const lib = getLibraryVariables
					? await resolveLibraryAliases(base, (ids, anchors) => readLibraryCached(ids, key, anchors))
					: null;
				const out = exportTokenBrowserData({ ...data, ...(lib?.payload ?? base) }, format, key);
				if (lib) out.warnings.unshift(...lib.warnings);
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								...out,
								// Counts for the download message: library details come from
								// `library`, so it only needs the number of other notes.
								otherNotes: out.warnings.filter((w) => !isLibraryWarning(w)).length,
								// Also when nothing needed reading (REST data lists the library
								// variables itself) but some values were still skipped.
								...((lib && lib.summary.referenced > 0) || out.unresolvedLibraryValues > 0
									? {
											library: {
												...(lib?.summary ?? { referenced: 0, included: 0, missing: 0, failed: false }),
												skippedValues: out.unresolvedLibraryValues,
											},
										}
									: {}),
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
