/**
 * Library Tools
 *
 * MCP tools for inspecting components from PUBLISHED shared/team libraries
 * without needing the source library file URL — only a component key
 * (the 40-char hex returned by component search results) is required.
 *
 * Bridges the gap between component discovery (search_design_system /
 * figma_search_components / figma_get_library_components) and full property
 * inspection (componentPropertyDefinitions, variants, visual specs).
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { FigmaAPI } from "./figma-api.js";
import type { IFigmaConnector } from "./figma-connector.js";
import { extractVisualSpec } from "./design-system-tools.js";
import { sandboxSafeJson } from "./assets/plugin-scripts.js";
import { createChildLogger } from "./logger.js";

const logger = createChildLogger({ component: "library-tools" });

// ============================================================================
// Types
// ============================================================================

interface PublishedComponentMeta {
	key: string;
	file_key: string;
	node_id: string;
	thumbnail_url?: string;
	name: string;
	description: string;
	created_at?: string;
	updated_at?: string;
	user?: { id?: string; handle?: string; img_url?: string };
	containing_frame?: {
		name?: string;
		nodeId?: string;
		pageId?: string;
		pageName?: string;
		backgroundColor?: string;
		containingComponentSet?: { name?: string; nodeId?: string } | boolean;
	};
}

interface VariantEntry {
	name: string;
	nodeId: string;
	key?: string;
	visualSpec?: ReturnType<typeof extractVisualSpec>;
}

interface LibraryComponentResponse {
	_mcp: "figma-console-mcp";
	componentKey: string;
	resolvedAs: "COMPONENT_SET" | "COMPONENT";
	fileKey: string;
	nodeId: string;
	name: string;
	description?: string;
	thumbnail_url?: string;
	containing_frame?: PublishedComponentMeta["containing_frame"];
	user?: PublishedComponentMeta["user"];
	created_at?: string;
	updated_at?: string;
	properties?: Record<string, any>;
	variants?: VariantEntry[];
	visualSpec?: ReturnType<typeof extractVisualSpec>;
	bounds?: { width: number; height: number };
	format: "full" | "summary";
	warnings?: string[];
	compression?: {
		originalSizeKB: number;
		finalSizeKB: number;
		strippedVisualSpecs: boolean;
	};
	usage: {
		instantiate: string;
		example?: string;
	};
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Detect whether a thrown REST error represents an HTTP 404.
 * FigmaAPI.request() throws Error("Figma API error (XXX): body").
 */
function is404(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return msg.includes("(404)") || /\bNot Found\b/i.test(msg);
}

/**
 * Detect missing-token or auth-related errors so we can return a clear hint.
 */
function isAuthError(err: unknown): boolean {
	const msg = err instanceof Error ? err.message : String(err);
	return (
		msg.includes("FIGMA_ACCESS_TOKEN") ||
		msg.includes("(401)") ||
		msg.includes("(403)") ||
		/Forbidden|Unauthorized/i.test(msg)
	);
}

/**
 * Approximate JSON payload size in KB. Cheap — used for adaptive compression.
 */
function jsonSizeKB(obj: unknown): number {
	try {
		return JSON.stringify(obj).length / 1024;
	} catch {
		return 0;
	}
}

// ============================================================================
// Tool Registration
// ============================================================================

export function registerLibraryTools(
	server: McpServer,
	getFigmaAPI: () => Promise<FigmaAPI>,
): void {
	server.registerTool(
		"figma_get_library_component_by_key",
		{
			description: `Get full property definitions, variants, and visual specs for a SINGLE published library component using only its component key.

**USE THIS when you have a component key** (the 40-char hex returned by figma_search_components, figma_get_library_components, or search_design_system) **and want to inspect what properties/variants it exposes** before instantiating it — without first needing the source library file's URL.

**RESOLVES**: componentKey → file_key + node_id → componentPropertyDefinitions + variants + visualSpec.

**WORKFLOW**:
1. Pass the componentKey from search results
2. Tool tries /v1/component_sets/{key} first (most common case — buttons, inputs with variants)
3. On 404 falls back to /v1/components/{key} (standalone components)
4. Fetches the parent COMPONENT_SET at depth=2 to read componentPropertyDefinitions and per-variant visual data
5. For COMPONENT_SET keys, also fetches the source file's /components list to map each variant's node to its published variant key (needed for figma_instantiate_component)

**REQUIRES** FIGMA_ACCESS_TOKEN with library_assets:read and files:read scopes.`,
			inputSchema: z.object({
				componentKey: z
					.string()
					.min(1)
					.describe(
						"The component key (40-char hex string from search results, e.g., '806826503bbd2ab15d0ff77d076a9406a5a83197'). Works for both COMPONENT_SET and standalone COMPONENT keys.",
					),
				includeVisualSpecs: z
					.boolean()
					.optional()
					.default(true)
					.describe(
						"Include per-variant visual specs (fills, strokes, padding, typography). Default true. Auto-stripped if response exceeds 500KB.",
					),
				format: z
					.enum(["full", "summary"])
					.optional()
					.default("full")
					.describe(
						"'full' returns properties + variants + visual specs. 'summary' returns properties + variant names only (no visualSpec). Auto-downgrades to 'summary' on large responses.",
					),
			}),
		},
		async ({ componentKey, includeVisualSpecs, format }) => {
			const warnings: string[] = [];
			try {
				const api = await getFigmaAPI();

				// ---- Resolve componentKey → meta (try COMPONENT_SET first, fall back to COMPONENT) ----
				let resolvedAs: "COMPONENT_SET" | "COMPONENT" = "COMPONENT_SET";
				let meta: PublishedComponentMeta | undefined;

				try {
					const setResponse = await api.getComponentSetByKey(componentKey);
					meta = setResponse?.meta;
				} catch (err) {
					if (!is404(err)) {
						throw err;
					}
					logger.info(
						{ componentKey },
						"component_sets/{key} returned 404, falling back to components/{key}",
					);
					try {
						const compResponse = await api.getComponentByKey(componentKey);
						meta = compResponse?.meta;
						resolvedAs = "COMPONENT";
					} catch (err2) {
						if (is404(err2)) {
							return {
								content: [
									{
										type: "text",
										text: JSON.stringify({
											_mcp: "figma-console-mcp",
											error: `Component key not found: ${componentKey}`,
											hint: "Verify the key is a published component or component_set key from figma_search_components / search_design_system. Unpublished/draft components are not accessible via this endpoint.",
											componentKey,
										}),
									},
								],
								isError: true,
							};
						}
						throw err2;
					}
				}

				if (!meta || !meta.file_key || !meta.node_id) {
					return {
						content: [
							{
								type: "text",
								text: JSON.stringify({
									_mcp: "figma-console-mcp",
									error:
										"Figma REST API returned a response without file_key or node_id.",
									hint: "This may indicate a Figma API change or a malformed component key. Re-check the key with figma_search_components.",
									componentKey,
								}),
							},
						],
						isError: true,
					};
				}

				const { file_key: fileKey, node_id: nodeId } = meta;

				// ---- Fetch full node tree (depth=2) + optionally the file's components list ----
				// Components list is only needed for COMPONENT_SET keys to map variant
				// node_ids → variant keys (needed for figma_instantiate_component).
				const needsComponentsList = resolvedAs === "COMPONENT_SET";
				const [nodeResponse, componentsResponse] = await Promise.all([
					api.getNodes(fileKey, [nodeId], { depth: 2 }).catch((err: Error) => {
						warnings.push(`getNodes failed: ${err.message}`);
						return null;
					}),
					needsComponentsList
						? api.getComponents(fileKey).catch((err: Error) => {
								warnings.push(
									`getComponents (variant key resolution) failed: ${err.message}. Variants will be returned without published keys.`,
								);
								return null;
							})
						: Promise.resolve(null),
				]);

				const doc = nodeResponse?.nodes?.[nodeId]?.document;

				// ---- Build base response ----
				const response: LibraryComponentResponse = {
					_mcp: "figma-console-mcp",
					componentKey,
					resolvedAs,
					fileKey,
					nodeId,
					name: meta.name,
					description: meta.description || undefined,
					thumbnail_url: meta.thumbnail_url,
					containing_frame: meta.containing_frame,
					user: meta.user,
					created_at: meta.created_at,
					updated_at: meta.updated_at,
					format,
					usage: {
						instantiate:
							resolvedAs === "COMPONENT_SET"
								? "For COMPONENT_SET, pick a VARIANT key from the variants[] array (NOT the top-level componentKey) and pass it to figma_instantiate_component."
								: "For standalone COMPONENT, pass the componentKey directly to figma_instantiate_component.",
					},
				};

				// ---- Extract bounds + visual spec from the document node ----
				if (doc) {
					if (doc.absoluteBoundingBox) {
						response.bounds = {
							width: doc.absoluteBoundingBox.width,
							height: doc.absoluteBoundingBox.height,
						};
					}
					if (includeVisualSpecs && format === "full") {
						const vs = extractVisualSpec(doc);
						if (vs) response.visualSpec = vs;
					}
					if (doc.componentPropertyDefinitions) {
						response.properties = doc.componentPropertyDefinitions;
					}
				}

				// ---- Build variants[] for COMPONENT_SET ----
				if (resolvedAs === "COMPONENT_SET") {
					const childComponents: any[] =
						doc?.children?.filter((c: any) => c.type === "COMPONENT") || [];

					// Map variant node_id -> published key from /components endpoint
					const keyByNodeId = new Map<string, string>();
					const rawComponents: any[] =
						componentsResponse?.meta?.components || [];
					for (const c of rawComponents) {
						const belongsToThisSet =
							c.component_set_id === nodeId ||
							c.containing_frame?.nodeId === nodeId ||
							c.containing_frame?.containingComponentSet?.nodeId === nodeId;
						if (belongsToThisSet && c.node_id && c.key) {
							keyByNodeId.set(c.node_id, c.key);
						}
					}

					const variants: VariantEntry[] = childComponents.map((child) => {
						const entry: VariantEntry = {
							name: child.name,
							nodeId: child.id,
						};
						const k = keyByNodeId.get(child.id);
						if (k) entry.key = k;
						if (includeVisualSpecs && format === "full") {
							const vs = extractVisualSpec(child);
							if (vs) entry.visualSpec = vs;
						}
						return entry;
					});

					if (variants.length > 0) {
						response.variants = variants;
						const firstWithKey = variants.find((v) => v.key);
						if (firstWithKey) {
							response.usage.example = `figma_instantiate_component({ componentKey: "${firstWithKey.key}" }) — first variant of "${meta.name}"`;
						}
					}
				} else {
					// Standalone COMPONENT — the input key IS the instantiation key
					response.usage.example = `figma_instantiate_component({ componentKey: "${componentKey}" })`;
				}

				// ---- Adaptive compression: if payload exceeds 500KB, strip visual specs ----
				const originalSize = jsonSizeKB(response);
				let finalResponse: LibraryComponentResponse = response;
				let strippedVisualSpecs = false;

				if (originalSize > 500) {
					strippedVisualSpecs = true;
					const stripped: LibraryComponentResponse = {
						...response,
						format: "summary",
						visualSpec: undefined,
						variants: response.variants?.map((v) => ({
							name: v.name,
							nodeId: v.nodeId,
							key: v.key,
						})),
					};
					finalResponse = stripped;
					finalResponse.compression = {
						originalSizeKB: Math.round(originalSize),
						finalSizeKB: Math.round(jsonSizeKB(finalResponse)),
						strippedVisualSpecs: true,
					};
					warnings.push(
						`Response was ${Math.round(originalSize)}KB — visual specs stripped to fit context. Set includeVisualSpecs=false on next call to skip extraction entirely, or fetch a single variant via getNodes for its visual spec.`,
					);
				}

				if (warnings.length > 0) {
					finalResponse.warnings = warnings;
				}

				return {
					content: [
						{
							type: "text",
							text: JSON.stringify(finalResponse),
						},
					],
				};
			} catch (error) {
				const errorMessage =
					error instanceof Error ? error.message : String(error);
				logger.error(
					{ error, componentKey },
					"figma_get_library_component_by_key failed",
				);

				let hint =
					"Verify the componentKey is correct (40-char hex from search results) and FIGMA_ACCESS_TOKEN is set.";
				if (isAuthError(error)) {
					hint =
						"Authentication failed. FIGMA_ACCESS_TOKEN must be set with library_assets:read and files:read scopes. Get a token at https://www.figma.com/developers/api#access-tokens";
				} else if (
					errorMessage.includes("(429)") ||
					/Rate/i.test(errorMessage)
				) {
					hint =
						"Rate limited by Figma API. Wait a moment and retry, or reduce concurrent requests.";
				}

				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								_mcp: "figma-console-mcp",
								error: errorMessage,
								hint,
								componentKey,
							}),
						},
					],
					isError: true,
				};
			}
		},
	);
}

// ============================================================================
// Plugin-API based tools — library variable inspection + import
// ============================================================================
//
// These tools complement the REST-based component tool above by exposing
// the Figma Plugin API's team-library variable surface. They run via the
// Desktop Bridge (executeCodeViaUI) because the REST API's variables
// endpoints are Enterprise-only on most plans, while the Plugin API works
// on every plan — and crucially, can ONLY see libraries the current file
// has subscribed via the UI (which is exactly the surface the user wants).
//
// Pattern: send a short async script that calls figma.teamLibrary.* /
// figma.variables.* APIs and returns a plain JSON-serializable result.

/**
 * Unwrap the Desktop Bridge envelope around an executeCodeViaUI() result.
 *
 * The bridge resolves to `{ success, result }` (built by handleResult() in
 * figma-desktop-bridge/ui.html) — NEVER the bare value the injected script
 * returned. Reading the envelope as if it were the script's own return value
 * silently yields the wrong type: `Array.isArray(envelope)` is always false,
 * and a `{ __error }` sentinel lands at `.result.__error`, not `.__error`.
 * That turns a hard failure into a confident-looking empty success, which is
 * worse than a crash — see the regression tests in tests/library-tools.test.ts.
 *
 * Returns the script's value, or `{ __error }` when the bridge itself reported
 * failure so callers can route both failure modes through one guard. The
 * `?? raw` fallback keeps this tolerant of a bare value, matching the
 * defensive `execResult.result ?? execResult` precedent in tokens-tools.ts.
 */
function unwrapBridgeResult(raw: any): any {
	if (raw && typeof raw === "object" && raw.success === false) {
		return {
			__error:
				raw.error || "Desktop Bridge reported a failure with no error message.",
		};
	}
	if (raw && typeof raw === "object" && "result" in raw) {
		return raw.result ?? raw;
	}
	return raw;
}

/**
 * Deadlines for the team-library calls these tools make. Figma's library
 * service can leave its promises pending forever (seen live 2026-11-28 with
 * getAvailableLibraryVariableCollectionsAsync in a blank file and in a library
 * file), so every call is bounded, and the whole listing stays inside the
 * bridge timeout (LIST_BRIDGE_TIMEOUT_MS) with room to send the result.
 */
export const LIBRARY_LOOKUP_LIMITS = {
	/** getAvailableLibraryVariableCollectionsAsync. */
	listMs: 10_000,
	/** One getVariablesInLibraryCollectionAsync. */
	collectionMs: 8_000,
	/** Everything the listing script does, from its start. */
	budgetMs: 22_000,
	/** Collections read at the same time. */
	concurrency: 4,
	/** importVariableByKeyAsync. */
	importMs: 15_000,
};
const LIST_BRIDGE_TIMEOUT_MS = 30_000;
/** For a library tool run in a FigJam or Slides file (worded for Local and Cloud Mode). */
export const WRONG_EDITOR_HINT =
	"Open the Desktop Bridge in a Figma Design file and run this there. In Local Mode, figma_list_open_files shows each connected file's editorType, and figma_navigate switches to a Design file (\"figma\").";
const IMPORT_BRIDGE_TIMEOUT_MS = 20_000;

/**
 * JSON for a value embedded in a plugin script. Figma's Design-file sandbox
 * rejects any script whose text looks like an import expression, even inside a
 * string, so the shared escaping from the asset scripts is applied.
 */
function scriptJson(value: unknown): string {
	return sandboxSafeJson(JSON.stringify(value));
}

/**
 * The plugin script behind figma_get_library_variables. Name filters are
 * applied before any collection is read, so a filtered call reads less.
 * Returns the collections array, `{ __timeout: "list" }` when Figma never
 * answered the listing, or `{ __error }` when the API is missing. A collection
 * Figma didn't answer for in time comes back with `timedOut: true`.
 */
export function buildLibraryVariablesScript(
	filters: { libraryName?: string; collectionName?: string } = {},
	limits: typeof LIBRARY_LOOKUP_LIMITS = LIBRARY_LOOKUP_LIMITS,
): string {
	const lib = filters.libraryName ? filters.libraryName.toLowerCase() : null;
	const coll = filters.collectionName ? filters.collectionName.toLowerCase() : null;
	return `
					const L = ${scriptJson(limits)};
					const LIB = ${scriptJson(lib)}, COLL = ${scriptJson(coll)};
					const started = Date.now();
					const TIMEOUT = 'figma-console-mcp: no answer';
					function within(p, ms) {
						let timer;
						const guard = new Promise(function(_, reject) { timer = setTimeout(function() { reject(new Error(TIMEOUT)); }, Math.max(0, ms)); });
						return Promise.race([p, guard]).then(
							function(v) { clearTimeout(timer); return v; },
							function(e) { clearTimeout(timer); throw e; }
						);
					}
					if (!figma.teamLibrary || typeof figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync !== 'function') {
						if (figma.editorType === 'figjam' || figma.editorType === 'slides') {
							return { __error: 'This is a ' + (figma.editorType === 'figjam' ? 'FigJam' : 'Slides') + ' file, and those have no library variables. Run this in a Figma Design file.', __wrongEditor: figma.editorType };
						}
						return { __error: 'figma.teamLibrary API not available. Requires a recent Figma Desktop build.' };
					}
					let collections;
					try {
						collections = await within(figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync(), L.listMs);
					} catch (listErr) {
						if (listErr && listErr.message === TIMEOUT) return { __timeout: 'list', ms: L.listMs };
						throw listErr;
					}
					collections = (collections || []).filter(function(c) {
						if (LIB !== null && !(typeof c.libraryName === 'string' && c.libraryName.toLowerCase().includes(LIB))) return false;
						if (COLL !== null && !(typeof c.name === 'string' && c.name.toLowerCase().includes(COLL))) return false;
						return true;
					});
					const out = new Array(collections.length);
					let next = 0;
					async function worker() {
						while (next < collections.length) {
							const i = next++;
							const c = collections[i];
							const base = { libraryName: c.libraryName || null, collectionKey: c.key, collectionName: c.name };
							const left = L.budgetMs - (Date.now() - started);
							if (left <= 0) {
								out[i] = Object.assign(base, { timedOut: true, error: 'Not read: Figma\\'s team library took too long to read every collection in one call. Pass libraryName or collectionName to read fewer.', variables: [], variableCount: 0 });
								continue;
							}
							const ms = Math.min(L.collectionMs, left);
							try {
								const vars = await within(figma.teamLibrary.getVariablesInLibraryCollectionAsync(c.key), ms);
								out[i] = Object.assign(base, {
									variableCount: vars.length,
									variables: vars.map(function(v) {
										return { key: v.key, name: v.name, resolvedType: v.resolvedType };
									}),
								});
							} catch (innerErr) {
								const timedOut = !!(innerErr && innerErr.message === TIMEOUT);
								out[i] = Object.assign(base, timedOut
									? { timedOut: true, error: 'Figma\\'s team library didn\\'t answer within ' + Math.max(1, Math.ceil(ms / 1000)) + ' s, so this collection\\'s variables aren\\'t listed.' }
									: { error: innerErr && innerErr.message ? innerErr.message : String(innerErr) },
									{ variables: [], variableCount: 0 });
							}
						}
					}
					const workers = [];
					for (let w = 0; w < Math.min(L.concurrency, collections.length); w++) workers.push(worker());
					await Promise.all(workers);
					return out;
				`;
}

/** The plugin script behind figma_import_library_variable. */
export function buildImportLibraryVariableScript(
	variableKey: string,
	importMs: number = LIBRARY_LOOKUP_LIMITS.importMs,
): string {
	return `
					const TIMEOUT = 'figma-console-mcp: no answer';
					// figma.variables can be missing outside Design files, and reading it may throw there.
					let vars = null;
					try { vars = figma.variables || null; } catch (e) { vars = null; }
					if (!vars || typeof vars.importVariableByKeyAsync !== 'function') {
						if (figma.editorType === 'figjam' || figma.editorType === 'slides') {
							return { __error: 'This is a ' + (figma.editorType === 'figjam' ? 'FigJam' : 'Slides') + ' file, and those have no variables, so library variables can\\'t be imported here. Run this in a Figma Design file.', __wrongEditor: figma.editorType };
						}
						return { __error: 'figma.variables.importVariableByKeyAsync not available.' };
					}
					let timer;
					try {
						const guard = new Promise(function(_, reject) { timer = setTimeout(function() { reject(new Error(TIMEOUT)); }, ${Math.max(0, Math.round(importMs))}); });
						const imported = await Promise.race([figma.variables.importVariableByKeyAsync(${scriptJson(variableKey)}), guard]);
						clearTimeout(timer);
						if (!imported) {
							return { __error: 'Import returned no variable. The key may be invalid or the source library is not subscribed by this file.' };
						}
						return {
							id: imported.id,
							key: imported.key,
							name: imported.name,
							resolvedType: imported.resolvedType,
							description: imported.description || null,
							variableCollectionId: imported.variableCollectionId,
							remote: imported.remote === true,
						};
					} catch (e) {
						clearTimeout(timer);
						if (e && e.message === TIMEOUT) {
							return { __error: 'Figma didn\\'t finish importing the variable within ${Math.max(1, Math.ceil(importMs / 1000))} s.', __timedOut: true };
						}
						return { __error: (e && e.message) ? e.message : String(e) };
					}
				`;
}

export function registerLibraryVariableTools(
	server: McpServer,
	getDesktopConnector: () => Promise<IFigmaConnector>,
): void {
	// --------------------------------------------------------------------
	// figma_get_library_variables — list available variables from
	// libraries currently subscribed by the open file.
	// --------------------------------------------------------------------
	server.registerTool(
		"figma_get_library_variables",
		{
			description: `List all variables from team libraries the current file has subscribed.

**USE THIS** when you want to see what design tokens (colors, spacing, typography sizes, booleans, strings) are available from shared libraries — without needing the library file's URL or REST API Enterprise plan.

**HOW IT WORKS**: Calls figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync() + getVariablesInLibraryCollectionAsync() via the Desktop Bridge. Only libraries the user has explicitly enabled in the current file appear (Figma security model).

**WORKFLOW**:
1. Call this tool to inventory available library variables
2. Find the variable you want (use libraryName + collectionName + variable name to identify)
3. Pass its key to figma_import_library_variable to bring it into the current file
4. Once imported, the variable's id can be used with figma_set_fills / figma_update_variable / any standard variable-binding tool

**Filters**: libraryName/collectionName accept partial case-insensitive matches.

**REQUIRES** the Desktop Bridge plugin to be running in Figma Desktop.`,
			inputSchema: z.object({
				libraryName: z
					.string()
					.optional()
					.describe(
						"Optional: filter by library name (case-insensitive substring match). E.g., 'Northright' or 'Altitude'.",
					),
				collectionName: z
					.string()
					.optional()
					.describe(
						"Optional: filter by collection name within a library (case-insensitive substring match). E.g., 'Colors' or 'Spacing'.",
					),
				resolvedType: z
					.enum(["COLOR", "FLOAT", "STRING", "BOOLEAN"])
					.optional()
					.describe(
						"Optional: filter by variable type. Useful when you only need color tokens or only spacing values.",
					),
			}),
		},
		async ({ libraryName, collectionName, resolvedType }) => {
			try {
				const connector = await getDesktopConnector();

				// Every team-library call in the script has a deadline: Figma can
				// leave them pending forever.
				const script = buildLibraryVariablesScript({ libraryName, collectionName });

				const raw = await connector.executeCodeViaUI(script, LIST_BRIDGE_TIMEOUT_MS);
				const payload = unwrapBridgeResult(raw);

				// Detect the wrapped-error sentinel
				if (payload && typeof payload === "object" && payload.__error) {
					return {
						content: [
							{
								type: "text",
								text: JSON.stringify({
									_mcp: "figma-console-mcp",
									error: payload.__error,
									hint: payload.__wrongEditor ? WRONG_EDITOR_HINT : "Plugin sandbox could not access the team library API. Ensure Figma Desktop is recent and the Desktop Bridge is connected.",
								}),
							},
						],
						isError: true,
					};
				}

				// Figma never answered the listing itself: nothing to show.
				if (payload && typeof payload === "object" && payload.__timeout === "list") {
					const secs = Math.round((payload.ms ?? LIBRARY_LOOKUP_LIMITS.listMs) / 1000);
					return {
						content: [
							{
								type: "text",
								text: JSON.stringify({
									_mcp: "figma-console-mcp",
									error: `Figma's team library didn't answer within ${secs} s, so library variables couldn't be listed.`,
									hint: "This comes from Figma, not the file: the file's own variables still work (figma_get_variables lists them). Try again in a moment; if it keeps timing out, restart Figma Desktop.",
								}),
							},
						],
						isError: true,
					};
				}

				let collections = Array.isArray(payload) ? payload : [];

				// The plugin already applied the name filters before reading
				// collections; filtering again here keeps the result right if an
				// older script shape ever comes back.
				if (libraryName) {
					const needle = libraryName.toLowerCase();
					collections = collections.filter(
						(c: any) =>
							typeof c.libraryName === "string" &&
							c.libraryName.toLowerCase().includes(needle),
					);
				}
				if (collectionName) {
					const needle = collectionName.toLowerCase();
					collections = collections.filter(
						(c: any) =>
							typeof c.collectionName === "string" &&
							c.collectionName.toLowerCase().includes(needle),
					);
				}
				// Collections Figma didn't answer for in time. The type filter keeps
				// them (their variables are unknown, not absent), so totalCollections
				// counts the same collections with or without it.
				const unread = collections.filter((c: any) => c && c.timedOut === true);
				if (resolvedType) {
					collections = collections.map((c: any) => ({
						...c,
						variables: (c.variables || []).filter(
							(v: any) => v.resolvedType === resolvedType,
						),
					}));
					collections = collections.filter((c: any) => c.variables.length > 0 || c.timedOut === true);
					// Refresh counts after filtering
					collections.forEach((c: any) => {
						c.variableCount = c.variables.length;
					});
				}

				const totalVariables = collections.reduce(
					(sum: number, c: any) => sum + (c.variableCount || 0),
					0,
				);
				const warnings: string[] = [];
				if (unread.length > 0) {
					warnings.push(
						`Figma's team library didn't answer in time for ${unread.length} collection${unread.length === 1 ? "" : "s"} (${unread
							.slice(0, 10)
							.map((c: any) => `${c.libraryName ?? "?"} / ${c.collectionName ?? "?"}`)
							.join(", ")}${unread.length > 10 ? ", …" : ""}), so ${unread.length === 1 ? "its" : "their"} variables aren't listed. The other collections are complete. Retry with libraryName or collectionName to read just the missing ones.`,
					);
				}

				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								_mcp: "figma-console-mcp",
								summary: {
									totalCollections: collections.length,
									totalVariables,
									...(unread.length > 0 ? { unreadCollections: unread.length } : {}),
								},
								...(warnings.length > 0 ? { warnings } : {}),
								filters: {
									libraryName: libraryName || null,
									collectionName: collectionName || null,
									resolvedType: resolvedType || null,
								},
								collections,
								usage: {
									import:
										"Pick a variable's key from collections[].variables[].key and pass it to figma_import_library_variable to bring it into the current file.",
									note: "Only libraries the current file has explicitly subscribed via the Figma UI are listed. Subscribe a library via Figma > Assets panel > Libraries.",
								},
							}),
						},
					],
				};
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				logger.error({ error }, "figma_get_library_variables failed");
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								_mcp: "figma-console-mcp",
								error: msg,
								hint: "Ensure the Desktop Bridge plugin is running in Figma Desktop. Run figma_get_status to verify the connection.",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// --------------------------------------------------------------------
	// figma_import_library_variable — import a single library variable
	// into the current file so it can be bound to nodes.
	// --------------------------------------------------------------------
	server.registerTool(
		"figma_import_library_variable",
		{
			description: `Import a single variable from a subscribed team library into the current file.

After import, the variable becomes locally addressable by its returned 'id' and can be passed to any tool that binds variables to nodes (fills, strokes, paddings, etc.). The import is idempotent — calling it twice returns the same local id.

**WORKFLOW**:
1. Run figma_get_library_variables to find the variable key
2. Call this tool with that key
3. Use the returned 'id' with figma_set_fills (boundVariables), figma_update_variable, or other binding tools

**REQUIRES** the Desktop Bridge plugin and that the source library is subscribed by the current file (otherwise importVariableByKeyAsync rejects).`,
			inputSchema: z.object({
				variableKey: z
					.string()
					.min(1)
					.describe(
						"The variable key from figma_get_library_variables (collections[].variables[].key). Distinct from the variable's local id.",
					),
			}),
		},
		async ({ variableKey }) => {
			try {
				const connector = await getDesktopConnector();

				const script = buildImportLibraryVariableScript(variableKey);

				const raw = await connector.executeCodeViaUI(script, IMPORT_BRIDGE_TIMEOUT_MS);
				const imported = unwrapBridgeResult(raw);

				if (imported && typeof imported === "object" && imported.__error) {
					const errMsg = imported.__error as string;
					let hint =
						"Verify the variableKey was returned by figma_get_library_variables and that the source library is subscribed by the current file.";
					if (imported.__wrongEditor) {
						hint = WRONG_EDITOR_HINT;
					} else if (imported.__timedOut === true) {
						hint =
							"Figma's team library didn't answer. The import may still finish in the background; importing is idempotent, so run this tool again in a moment to get the variable's id. The file's own variables are unaffected.";
					} else if (/not subscribed|not enabled|access/i.test(errMsg)) {
						hint =
							"The library containing this variable is not subscribed by the current file. Subscribe it via Figma > Assets panel > Libraries, then retry.";
					}
					return {
						content: [
							{
								type: "text",
								text: JSON.stringify({
									_mcp: "figma-console-mcp",
									error: errMsg,
									hint,
									variableKey,
								}),
							},
						],
						isError: true,
					};
				}

				// An import with no id is a failure however it got here — never
				// report it as a success with `id: undefined`, which is
				// indistinguishable from a real import to a scripted caller.
				if (!imported || typeof imported !== "object" || !imported.id) {
					return {
						content: [
							{
								type: "text",
								text: JSON.stringify({
									_mcp: "figma-console-mcp",
									error:
										"Import returned no variable id — the variable was not imported.",
									hint: "Verify the variableKey came from figma_get_library_variables and that the source library is subscribed by the current file.",
									variableKey,
									received: imported,
								}),
							},
						],
						isError: true,
					};
				}

				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								_mcp: "figma-console-mcp",
								imported,
								usage: {
									bind: `Use the imported variable's id ('${imported.id}') with figma_set_fills, figma_update_variable, or any other variable-binding tool to reference this token from nodes in the current file.`,
									note: "Variables imported from a library remain linked to their source — updates published from the library will propagate here automatically.",
								},
							}),
						},
					],
				};
			} catch (error) {
				const msg = error instanceof Error ? error.message : String(error);
				logger.error(
					{ error, variableKey },
					"figma_import_library_variable failed",
				);
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								_mcp: "figma-console-mcp",
								error: msg,
								hint: "Ensure the Desktop Bridge plugin is running. Run figma_get_status to verify.",
								variableKey,
							}),
						},
					],
					isError: true,
				};
			}
		},
	);
}
