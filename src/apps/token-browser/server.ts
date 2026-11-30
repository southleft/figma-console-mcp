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
import { type Anchor, type LibraryVariables, isLibraryWarning, resolveLibraryAliases, skippedWhere } from "../../core/tokens/library-variables.js";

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
	// The library step and converted document for the latest download of each
	// variables array (the cached data), reused while the collections, file
	// key and library read are the same: downloading several formats walks the
	// aliases and converts once, and documentForFormat shares the rest. An
	// entry goes with its variables array. Data fetched anew each time (Cloud
	// Mode) does it all each time.
	type Converted = ReturnType<typeof convertTokenBrowserData>;
	type Prepared = { lib: Awaited<ReturnType<typeof resolveLibraryAliases>> | null; converted: Converted };
	const prepared = new WeakMap<
		object,
		{ collections: unknown; fileKey: string | undefined; read: Promise<LibraryVariables> | null; result: Prepared }
	>();
	// Whether a read an entry was built from is still the one downloads get.
	const readStillCurrent = (read: Promise<LibraryVariables> | null) => {
		if (read === null) return true; // nothing needed reading
		return slotLive(librarySlot) && librarySlot!.read === read;
	};
	// The library read for downloads: one slot, holding the read in progress
	// or its result. A read in progress is shared, so downloading several
	// formats at once reads the library once. A finished read is reused until
	// libraryCacheMs after it finished; a failed one isn't reused, so opening
	// the plugin or switching to the right file is picked up on the next
	// download. The slot holds at most the latest read.
	let librarySlot: {
		key: string;
		read: Promise<LibraryVariables>;
		/** When a finished read stops being reused; undefined while in progress. */
		expiresAt?: number;
		/** Set by a refresh: not given to later downloads. */
		stale: boolean;
	} | null = null;
	// Whether downloads still get the slot's read: not dropped by a refresh,
	// and in progress or within its lifetime.
	const slotLive = (slot: typeof librarySlot): boolean =>
		!!slot && !slot.stale && (slot.expiresAt === undefined || Date.now() < slot.expiresAt);
	// A refresh or reopening re-reads the library on the next download, even
	// with a read in progress: that read started before the refresh (say,
	// before a library update was accepted), so later downloads don't use it.
	const invalidateLibrary = () => {
		if (librarySlot && librarySlot.expiresAt === undefined) librarySlot.stale = true;
		else librarySlot = null;
	};
	const readLibraryCached = (ids: string[], fileKey?: string, anchors?: Anchor[]): Promise<LibraryVariables> => {
		const key = `${fileKey ?? ""}::${[...ids].sort().join(",")}`;
		if (slotLive(librarySlot) && librarySlot!.key === key) return librarySlot!.read;
		const read = getLibraryVariables!(ids, fileKey, anchors);
		const entry: NonNullable<typeof librarySlot> = { key, read, stale: false };
		librarySlot = entry;
		read.then(
			() => {
				entry.expiresAt = Date.now() + (entry.stale ? 0 : libraryCacheMs);
			},
			() => {
				entry.expiresAt = Date.now(); // a failure isn't reused
				if (librarySlot === entry) librarySlot = null;
			},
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
				const base = { collections: data.collections ?? [], variables: data.variables ?? [] };
				const last = data.variables ? prepared.get(data.variables) : undefined;
				let lib: Prepared["lib"];
				let converted: Converted;
				if (last && last.collections === data.collections && last.fileKey === key && readStillCurrent(last.read)) {
					({ lib, converted } = last.result);
				} else {
					let read: Promise<LibraryVariables> | null = null;
					lib = getLibraryVariables
						? await resolveLibraryAliases(base, (ids, anchors) => (read = readLibraryCached(ids, key, anchors)))
						: null;
					converted = convertTokenBrowserData({ ...data, ...(lib?.payload ?? base) }, key, { librariesApplied: lib !== null });
					if (data.variables) prepared.set(data.variables, { collections: data.collections, fileKey: key, read, result: { lib, converted } });
				}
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
