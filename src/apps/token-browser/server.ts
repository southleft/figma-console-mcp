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
import { TOKEN_BROWSER_EXPORT_FORMATS, type TokenBrowserData, convertTokenBrowserData, exportTokenBrowserDocument, fileKeyOf } from "./export.js";
import { type Anchor, type LibraryVariables, isLibraryWarning, resolveLibraryAliases, skippedWhere, withRemoteAsLibrary } from "../../core/tokens/library-variables.js";

export type { TokenBrowserData } from "./export.js";

const TOKEN_BROWSER_URI = "ui://figma-console/token-browser";

/** How long a finished library read is reused by downloads (Local Mode). */
const DEFAULT_LIBRARY_CACHE_MS = 5 * 60 * 1000;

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
	const { loadHtml = builtAppHtml("token-browser"), getLibraryVariables, libraryCacheMs = DEFAULT_LIBRARY_CACHE_MS } = options;
	// Shared state: remember last URL so refresh tool can reuse it
	let lastFileUrl: string | undefined;
	// The library read for downloads: one slot, holding the read in progress
	// or its result. A read in progress is always shared, so downloading
	// several formats at once reads the library once. A finished read stays
	// for libraryCacheMs, then the slot is emptied (so a long-running server
	// doesn't hold it); a failed one is dropped at once, so opening the plugin
	// or switching to the right file is picked up on the next download.
	// The last download's converted document and what it was built from.
	let conversionTimer: ReturnType<typeof setTimeout> | undefined;
	let lastConversion: {
		variables: unknown;
		collections: unknown;
		library: LibraryVariables | null;
		fileKey: string | undefined;
		converted: ReturnType<typeof convertTokenBrowserData>;
	} | null = null;
	let librarySlot: {
		key: string;
		read: Promise<LibraryVariables>;
		settled: boolean;
		/** Set by a refresh while the read was in progress: not given to later downloads. */
		stale: boolean;
	} | null = null;
	// A refresh or reopening re-reads the library on the next download, even
	// with a read in progress: that read started before the refresh (say,
	// before a library update was accepted), so later downloads don't use it.
	const invalidateLibrary = () => {
		lastConversion = null;
		if (librarySlot && !librarySlot.settled) librarySlot.stale = true;
		else librarySlot = null;
	};
	const readLibraryCached = (ids: string[], fileKey?: string, anchors?: Anchor[]): Promise<LibraryVariables> => {
		const key = `${fileKey ?? ""}::${[...ids].sort().join(",")}`;
		if (librarySlot && librarySlot.key === key && !librarySlot.stale) return librarySlot.read;
		const read = getLibraryVariables!(ids, fileKey, anchors);
		const entry = { key, read, settled: false, stale: false };
		librarySlot = entry;
		// The one place a finished read leaves the slot.
		const settle = (failed: boolean) => {
			entry.settled = true;
			const ttl = failed || entry.stale ? 0 : libraryCacheMs;
			const release = () => {
				if (librarySlot !== entry) return;
				librarySlot = null;
				lastConversion = null; // built from this read
			};
			if (ttl <= 0) return release();
			const timer = setTimeout(release, ttl);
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
				// resolveLibraryAliases handles them too; this covers having no reader.
				const base = withRemoteAsLibrary({ collections: data.collections ?? [], variables: data.variables ?? [] });
				let libraryRead: LibraryVariables | null = null;
				const lib = getLibraryVariables
					? await resolveLibraryAliases(base, async (ids, anchors) => (libraryRead = await readLibraryCached(ids, key, anchors)))
					: null;
				// The converted document is kept while its inputs are the same (the
				// cached variables and the same library read), so downloading several
				// formats converts once and documentForFormat shares the rest.
				const conv = lastConversion;
				const converted =
					conv && conv.variables === data.variables && conv.collections === data.collections && conv.library === libraryRead && conv.fileKey === key
						? conv.converted
						: convertTokenBrowserData({ ...data, ...(lib?.payload ?? base) }, key);
				if (conv?.converted !== converted) {
					// Kept for a while, not for the life of the server (even when no
					// library read set a slot timer).
					if (conversionTimer) clearTimeout(conversionTimer);
					conversionTimer = setTimeout(() => (lastConversion = null), Math.max(libraryCacheMs, 30 * 1000));
					(conversionTimer as { unref?: () => void }).unref?.();
				}
				lastConversion = { variables: data.variables, collections: data.collections, library: libraryRead, fileKey: key, converted };
				const out = exportTokenBrowserDocument(converted, format);
				if (lib) out.warnings.unshift(...lib.warnings);
				// Formatters warn once per token and mode; say each note once, as
				// figma_export_tokens does.
				out.warnings = [...new Set(out.warnings)];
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
												skippedWhere: skippedWhere(format),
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
