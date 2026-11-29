/**
 * Server-side helpers shared by the MCP Apps. Used by Local Mode (Node) and
 * Cloud Mode (Workers), so nothing Node-only is imported at module load.
 */

/** Returns an app's self-contained HTML (built by Vite into a single file). */
export type AppHtmlLoader = () => Promise<string>;

/**
 * Node loader: reads dist/apps/<appName>/mcp-app.html, next to the compiled
 * server module. Cloud Mode passes its own loader (the HTML bundled as text).
 */
export function builtAppHtml(appName: string): AppHtmlLoader {
	return async () => {
		const [{ readFile }, { dirname, resolve }, { fileURLToPath }] = await Promise.all([
			import("node:fs/promises"),
			import("node:path"),
			import("node:url"),
		]);
		const here = dirname(fileURLToPath(import.meta.url));
		return readFile(resolve(here, "..", appName, "mcp-app.html"), "utf-8");
	};
}

/** A file URL without its query, so a node-id can be added to it. */
export function fileUrlBase(url: string | undefined | null): string | undefined {
	if (!url) return undefined;
	try {
		const u = new URL(url);
		u.search = "";
		u.hash = "";
		return u.toString();
	} catch {
		return undefined;
	}
}
