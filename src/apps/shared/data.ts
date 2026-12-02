/**
 * Data fetchers behind the MCP Apps (and the plain design system audit),
 * shared by Local Mode and Cloud Mode so both read Figma the same way:
 * cache → Desktop Bridge (routed to the requested file) → REST.
 */
import type { FigmaAPI } from "../../core/figma-api.js";
import { extractFigmaUrlInfo, formatVariables } from "../../core/figma-api.js";
import type { IFigmaConnector } from "../../core/figma-connector.js";
import { createChildLogger } from "../../core/logger.js";
import { readBridgeVariables } from "../../core/variables-read.js";
import type { DesignSystemRawData } from "../design-system-dashboard/scoring/types.js";
import type { TokenBrowserData } from "../token-browser/export.js";

const logger = createChildLogger({ component: "mcp-apps-data" });

export const AUDIT_CACHE_TTL_MS = 5 * 60 * 1000;

type Cache = Map<string, { data: any; timestamp: number }>;

export interface AppDataDeps {
	/** The active file's URL (from the Desktop Bridge), or null. */
	getCurrentFileUrl(): string | null;
	getFigmaAPI(): Promise<FigmaAPI>;
	getDesktopConnector(): Promise<IFigmaConnector>;
	/** fileKey → variables, shared with the variable tools. */
	variablesCache: Cache;
	/** fileKey → assembled audit data. */
	auditDataCache: Cache;
	/** Error when no file is known (Cloud Mode points to pairing instead). */
	noFileMessage?: string;
	/**
	 * Whether the connector can run a bridge call in a file other than the
	 * active one (Local Mode routes by fileKey). Cloud Mode pairs with one
	 * plugin: its connector rejects a fileKey, so bridge data is used only
	 * when the paired file is the requested one. Default true.
	 */
	routesByFileKey?: boolean;
}

/**
 * The fileKey to pass to a bridge call for `fileKey`: the key itself when the
 * connector routes by key; undefined to run in the paired file when that's
 * the requested one; null when the bridge has a different file open.
 */
async function bridgeTarget(deps: AppDataDeps, connector: IFigmaConnector, fileKey: string): Promise<string | undefined | null> {
	if (deps.routesByFileKey !== false) return fileKey;
	const check = await connector.executeCodeViaUI("return { fileKey: figma.fileKey || null }", 10000);
	const active = check?.result?.fileKey;
	return active && active !== fileKey ? null : undefined;
}

/** The file name from a Figma URL's path (/design/KEY/Name or /design/KEY/branch/BRANCH/Name). */
function fileNameFromUrl(url: string): string | undefined {
	try {
		const segments = new URL(url).pathname.split("/").filter(Boolean);
		const branchIdx = segments.indexOf("branch");
		const nameSegment = branchIdx >= 0 ? segments[branchIdx + 2] : segments.length >= 3 ? segments[2] : undefined;
		return nameSegment ? decodeURIComponent(nameSegment).replace(/-/g, " ") : undefined;
	} catch {
		return undefined;
	}
}

/** A fresh variables-cache entry as { variables, collections }, or null. */
function readVariablesCache(deps: AppDataDeps, fileKey: string): { variables: any[]; collections: any[] } | null {
	const entry = deps.variablesCache.get(fileKey);
	if (!entry || Date.now() - entry.timestamp >= 5 * 60 * 1000) return null;
	const cached = entry.data;
	// Desktop Bridge caches arrays directly; REST API data needs formatVariables
	if (Array.isArray(cached.variables)) return { variables: cached.variables, collections: cached.variableCollections || NO_COLLECTIONS };
	// Formatted once per cached response, so its arrays stay the same between
	// calls (the Token Browser reuses its conversion of the same arrays).
	let formatted = formattedRest.get(cached);
	if (!formatted) {
		const f = formatVariables(cached);
		formattedRest.set(cached, (formatted = { variables: f.variables, collections: f.collections }));
	}
	return formatted;
}

const formattedRest = new WeakMap<object, { variables: any[]; collections: any[] }>();
// One empty list, so cached data without collections returns the same array each time.
const NO_COLLECTIONS: any[] = Object.freeze([]) as unknown as any[];

/** Variables for the Token Browser. */
export function createTokenBrowserDataFetcher(deps: AppDataDeps): (fileUrl?: string) => Promise<TokenBrowserData> {
	// fileKey → file name, so refreshes and exports don't repeat the getFile call.
	const fileNames = new Map<string, string>();
	return async (fileUrl?: string) => {
		const url = fileUrl || deps.getCurrentFileUrl();
		if (!url) {
			throw new Error(
				deps.noFileMessage ??
					"No Figma file URL available. Either pass a fileUrl, call figma_navigate, or ensure the Desktop Bridge plugin is connected.",
			);
		}

		const urlInfo = extractFigmaUrlInfo(url);
		if (!urlInfo) {
			throw new Error(`Invalid Figma URL: ${url}`);
		}

		const fileKey = urlInfo.branchId || urlInfo.fileKey;

		// File name for display (best-effort): remembered, else REST, else the URL.
		let name = fileNames.get(fileKey);
		if (!name) {
			try {
				const api = await deps.getFigmaAPI();
				const fileData = await api.getFile(fileKey, { depth: 0 });
				name = fileData?.name || undefined;
			} catch {
				// Fall back to the URL below
			}
			if (name) fileNames.set(fileKey, name);
			else name = fileNameFromUrl(url);
		}
		const fileInfo = name ? { name } : undefined;

		// Check cache first (works for both Desktop Bridge and REST API data)
		const cached = readVariablesCache(deps, fileKey);
		// sourceFileKey: the file actually read, for reads that must use the same file.
		if (cached) return { ...cached, fileInfo, sourceFileKey: fileKey };

		// Priority 1: Try Desktop Bridge via transport-agnostic connector
		try {
			const connector = await deps.getDesktopConnector();
			const target = await bridgeTarget(deps, connector, fileKey);
			if (target === null) throw new Error("The paired plugin has a different file open");
			// Live first: the plugin's snapshot dates from when it opened
			const { data: desktopResult } = await readBridgeVariables(connector, target);

			if (desktopResult.success && desktopResult.variables) {
				// Cache the desktop result
				deps.variablesCache.set(fileKey, {
					data: {
						variables: desktopResult.variables,
						variableCollections: desktopResult.variableCollections,
					},
					timestamp: Date.now(),
				});

				// Through the cache, so later calls get the same arrays.
				const cachedNow = readVariablesCache(deps, fileKey);
				return {
					variables: cachedNow?.variables ?? desktopResult.variables,
					collections: cachedNow?.collections ?? desktopResult.variableCollections ?? NO_COLLECTIONS,
					fileInfo,
					sourceFileKey: fileKey,
				};
			}
		} catch (desktopErr) {
			logger.warn(
				{
					error:
						desktopErr instanceof Error
							? desktopErr.message
							: String(desktopErr),
				},
				"Desktop Bridge failed for token browser, trying REST API",
			);
		}

		// Priority 2: Fall back to REST API (requires Enterprise plan)
		const api = await deps.getFigmaAPI();
		const { local, localError } = await api.getAllVariables(fileKey);

		if (localError) {
			throw new Error(
				`Could not fetch variables. Desktop Bridge unavailable and REST API returned: ${localError}`,
			);
		}

		// Cache raw REST API data
		deps.variablesCache.set(fileKey, {
			data: local,
			timestamp: Date.now(),
		});

		// Through the cache, so later calls get the same arrays.
		const formatted = readVariablesCache(deps, fileKey) ?? formatVariables(local);
		return {
			variables: formatted.variables,
			collections: formatted.collections,
			fileInfo,
			sourceFileKey: fileKey,
		};
	};
}

/** Raw design system data for the audit tools and the dashboard. */
export function createDesignSystemAuditDataFetcher(
	deps: AppDataDeps,
): (fileUrl?: string, forceRefresh?: boolean) => Promise<DesignSystemRawData> {
	return async (
		fileUrl?: string,
		forceRefresh?: boolean,
	) => {
		const url = fileUrl || deps.getCurrentFileUrl();
		if (!url) {
			throw new Error(
				deps.noFileMessage ??
					"No Figma file URL available. Either pass a fileUrl, call figma_navigate, or ensure the Desktop Bridge plugin is connected.",
			);
		}

		const urlInfo = extractFigmaUrlInfo(url);
		if (!urlInfo) {
			throw new Error(`Invalid Figma URL: ${url}`);
		}

		const fileKey = urlInfo.branchId || urlInfo.fileKey;

		// Audit fetches are heavy (full-file crawl); serve repeat calls
		// within the TTL from cache unless the caller forces a refresh.
		if (!forceRefresh) {
			const cached = deps.auditDataCache.get(fileKey);
			if (
				cached &&
				Date.now() - cached.timestamp <
					AUDIT_CACHE_TTL_MS
			) {
				return cached.data;
			}
		}

		// Track data availability for transparent scoring
		let variablesAvailable = false;
		let variableError: string | undefined;
		let desktopBridgeAttempted = false;
		let desktopBridgeFailed = false;
		let restApiAttempted = false;
		let restApiFailed = false;

		// Fetch variables + collections
		// Fallback chain: Cache → Desktop Bridge → REST API → Actionable error
		let variables: any[] = [];
		let collections: any[] = [];

		// 1. Check cache first — unless the caller forced a refresh.
		// forceRefresh must bypass BOTH the audit cache and this
		// variables cache: during v1.37.0 verification, a stale
		// variablesCache entry survived an audit forceRefresh and
		// under-reported alias counts.
		const cachedVars = forceRefresh ? null : readVariablesCache(deps, fileKey);
		if (cachedVars) {
			variables = cachedVars.variables;
			collections = cachedVars.collections;
			variablesAvailable = variables.length > 0;
		}

		// 2. Try Desktop Bridge via transport-agnostic connector
		if (variables.length === 0) {
			desktopBridgeAttempted = true;
			try {
				const connector = await deps.getDesktopConnector();
				const target = await bridgeTarget(deps, connector, fileKey);
				if (target === null) throw new Error("The paired plugin has a different file open");
				// Live first: the plugin's snapshot dates from when it opened
				const { data: desktopResult } = await readBridgeVariables(connector, target);

				if (desktopResult.success && desktopResult.variables) {
					deps.variablesCache.set(fileKey, {
						data: {
							variables: desktopResult.variables,
							variableCollections: desktopResult.variableCollections,
						},
						timestamp: Date.now(),
					});
					variables = desktopResult.variables;
					collections = desktopResult.variableCollections || [];
					variablesAvailable = true;
				} else {
					desktopBridgeFailed = true;
				}
			} catch (desktopErr) {
				desktopBridgeFailed = true;
				logger.warn(
					{
						error:
							desktopErr instanceof Error
								? desktopErr.message
								: String(desktopErr),
					},
					"Desktop Bridge failed for dashboard, trying REST API for variables",
				);
			}
		}

		// 3. Try REST API (works only with Enterprise plan)
		if (variables.length === 0) {
			restApiAttempted = true;
			try {
				const api = await deps.getFigmaAPI();
				const { local, localError } = await api.getAllVariables(fileKey);
				if (!localError && local) {
					deps.variablesCache.set(fileKey, {
						data: local,
						timestamp: Date.now(),
					});
					const formatted = formatVariables(local);
					variables = formatted.variables;
					collections = formatted.collections;
					variablesAvailable = true;
				} else {
					restApiFailed = true;
				}
			} catch (varErr) {
				restApiFailed = true;
				logger.warn(
					{
						error: varErr instanceof Error ? varErr.message : String(varErr),
					},
					"REST API variable fetch failed for dashboard",
				);
			}
		}

		// 4. Build actionable error message based on what was tried
		if (!variablesAvailable) {
			if (desktopBridgeFailed && restApiFailed) {
				variableError =
					"Desktop Bridge plugin not connected and REST API requires Enterprise plan. Please open the Desktop Bridge plugin in Figma to enable variable/token analysis.";
			} else if (desktopBridgeFailed) {
				variableError =
					"Desktop Bridge plugin not connected. Please open the Desktop Bridge plugin in Figma to enable variable/token analysis.";
			} else if (restApiFailed) {
				variableError =
					"REST API requires Figma Enterprise plan. Connect the Desktop Bridge plugin in Figma for variable/token access.";
			} else if (!desktopBridgeAttempted && !restApiAttempted) {
				variableError =
					"No variable fetch methods available. Connect the Desktop Bridge plugin in Figma.";
			}
		}

		// Fetch components + component sets.
		// Priority 1: Desktop Bridge live crawl, one page per EXECUTE_CODE
		// command. Per-page chunking (instead of one whole-file command)
		// keeps every plugin roundtrip small, isolates failures to a
		// single page, and never blocks the plugin thread for minutes on
		// large files. This scores the file as it IS. The REST
		// published-library endpoints only reflect the last publish, so
		// they are the fallback, and the chosen source is reported in
		// dataAvailability.componentsSource for transparency.
		let fileInfo:
			| {
					name: string;
					lastModified: string;
					version?: string;
					thumbnailUrl?: string;
			  }
			| undefined;
		let components: any[] = [];
		let componentSets: any[] = [];
		let styles: any[] = [];
		let componentsSource: "bridge-live" | "rest-published" | "none" = "none";

		try {
			const connector = await deps.getDesktopConnector();
			// Route the crawl to the requested file when it's connected, so an
			// audit of a file that isn't the active one still counts its
			// components. If it reports a different fileKey than the one
			// requested, we must NOT score it — fall through to REST rather
			// than silently auditing the wrong file.
			// Cloud Mode can't route by key; it crawls the paired file, and the
			// check below makes sure that's the requested one.
			const routeKey = deps.routesByFileKey !== false ? fileKey : undefined;
			const fileCheck = await connector.executeCodeViaUI(
				"return { fileKey: figma.fileKey || null, fileName: figma.root.name }",
				10000,
				routeKey,
			);
			const activeKey = fileCheck?.result?.fileKey;
			const activeName = fileCheck?.result?.fileName;
			if (activeKey && activeKey !== fileKey) {
				logger.warn(
					{ requested: fileKey, active: activeKey },
					"Bridge is connected to a different file than requested — falling back to REST for component data",
				);
			} else if (fileCheck?.success) {
				const pageListRes = await connector.executeCodeViaUI(
					"await figma.loadAllPagesAsync(); return figma.root.children.map(function(p){ return p.id; })",
					60000,
					routeKey,
				);
				const pageIds: string[] = pageListRes?.result || [];
				let failedPages = 0;
				for (const pageId of pageIds) {
					try {
						const crawl = await connector.executeCodeViaUI(
							`
									const page = await figma.getNodeByIdAsync(${JSON.stringify(pageId)});
									if (!page || page.type !== 'PAGE') return { sets: [], comps: [] };
									await page.loadAsync();
									const sets = []; const comps = [];
									const walk = (n) => {
										if (n.type === 'COMPONENT_SET') {
											const propDefs = {};
											try {
												for (const k of Object.keys(n.variantGroupProperties || {})) {
													propDefs[k] = { type: 'VARIANT', variantOptions: n.variantGroupProperties[k].values };
												}
											} catch (e) {}
											try {
												for (const k of Object.keys(n.componentPropertyDefinitions || {})) {
													if (!propDefs[k]) propDefs[k] = { type: n.componentPropertyDefinitions[k].type };
												}
											} catch (e) {}
											sets.push({ id: n.id, key: n.key, name: n.name, description: n.description || '', propDefs,
												variants: n.children.filter((c) => c.type === 'COMPONENT').map((c) => ({ id: c.id, key: c.key, name: c.name, description: c.description || '' })) });
											return;
										}
										if (n.type === 'COMPONENT') {
											const propDefs = {};
											try {
												for (const k of Object.keys(n.componentPropertyDefinitions || {})) {
													propDefs[k] = { type: n.componentPropertyDefinitions[k].type };
												}
											} catch (e) {}
											comps.push({ id: n.id, key: n.key, name: n.name, description: n.description || '', propDefs });
											return;
										}
										if ('children' in n) { for (const c of n.children) walk(c); }
									};
									for (const c of page.children) walk(c);
									return { sets, comps };
									`,
							30000,
							routeKey,
						);
						const pageData = crawl?.result;
						if (!crawl?.success || !pageData) {
							failedPages++;
							continue;
						}
						for (const set of pageData.sets || []) {
							componentSets.push({
								node_id: set.id,
								id: set.id,
								key: set.key,
								name: set.name,
								description: set.description || "",
								componentPropertyDefinitions: set.propDefs,
							});
							for (const variant of set.variants || []) {
								components.push({
									node_id: variant.id,
									id: variant.id,
									key: variant.key,
									name: variant.name,
									description: variant.description || "",
									componentSetId: set.id,
								});
							}
						}
						for (const comp of pageData.comps || []) {
							components.push({
								node_id: comp.id,
								id: comp.id,
								key: comp.key,
								name: comp.name,
								description: comp.description || "",
								componentPropertyDefinitions:
									comp.propDefs && Object.keys(comp.propDefs).length > 0
										? comp.propDefs
										: undefined,
							});
						}
					} catch (pageErr) {
						failedPages++;
						logger.warn(
							{
								pageId,
								error:
									pageErr instanceof Error
										? pageErr.message
										: String(pageErr),
							},
							"Audit crawl failed for one page — continuing with remaining pages",
						);
					}
				}
				if (failedPages > 0) {
					logger.warn(
						{ failedPages, totalPages: pageIds.length },
						"Audit crawl completed with partial page coverage",
					);
				}
				if (components.length > 0 || componentSets.length > 0) {
					componentsSource = "bridge-live";
					if (activeName) {
						fileInfo = { name: activeName, lastModified: "" };
					}
				}
			}
		} catch (bridgeErr) {
			logger.warn(
				{
					error:
						bridgeErr instanceof Error
							? bridgeErr.message
							: String(bridgeErr),
				},
				"Desktop Bridge component crawl failed for audit, trying REST API",
			);
		}

		// REST: file metadata + styles always; components only as fallback.
		try {
			const api = await deps.getFigmaAPI();
			const needComponents = componentsSource !== "bridge-live";
			const [fileData, compResult, compSetResult, styleResult] =
				await Promise.all([
					api.getFile(fileKey, { depth: 0 }).catch(() => null),
					needComponents
						? api
								.getComponents(fileKey)
								.catch(() => ({ meta: { components: [] } }))
						: Promise.resolve(null),
					needComponents
						? api
								.getComponentSets(fileKey)
								.catch(() => ({ meta: { component_sets: [] } }))
						: Promise.resolve(null),
					api.getStyles(fileKey).catch(() => ({ meta: { styles: [] } })),
				]);
			if (fileData) {
				fileInfo = {
					name: fileData.name || fileInfo?.name || "Unknown",
					lastModified: fileData.lastModified || "",
					version: fileData.version,
					thumbnailUrl: fileData.thumbnailUrl,
				};
			}
			if (needComponents) {
				components = compResult?.meta?.components || [];
				componentSets = compSetResult?.meta?.component_sets || [];
				if (components.length > 0 || componentSets.length > 0) {
					componentsSource = "rest-published";
				}
			}
			styles = styleResult?.meta?.styles || [];
		} catch (apiErr) {
			logger.warn(
				{
					error: apiErr instanceof Error ? apiErr.message : String(apiErr),
				},
				"REST API fetch failed for dashboard",
			);
		}

		// Fallback: extract file name from URL if getFile failed
		if (!fileInfo) {
			const name = fileNameFromUrl(url);
			if (name) fileInfo = { name, lastModified: "" };
		}

		const auditData = {
			variables,
			collections,
			components,
			styles,
			componentSets,
			fileInfo,
			dataAvailability: {
				variables: variablesAvailable,
				collections: variablesAvailable,
				components: components.length > 0,
				styles: styles.length > 0,
				variableError,
				componentsSource,
			},
		};
		deps.auditDataCache.set(fileKey, {
			data: auditData,
			timestamp: Date.now(),
		});
		return auditData;
	};
}
