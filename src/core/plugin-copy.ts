/**
 * The shared copy of the Desktop Bridge plugin files.
 *
 * ~/.figma-console-mcp/plugin gives people one path to import the plugin
 * from, which survives npx cache changes. Every server on the machine writes
 * it when it starts. With two builds running (a released package beside a
 * development checkout), the one that started last decides what a manifest
 * re-import installs, and nothing said so.
 */

import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "fs";
import { join } from "path";

export const PLUGIN_FILES = ["manifest.json", "code.js", "ui.html"] as const;

function sameContent(a: string, b: string): boolean {
	try {
		if (statSync(a).size !== statSync(b).size) return false;
		return readFileSync(a).equals(readFileSync(b));
	} catch {
		return false; // one of them is missing or unreadable
	}
}

/**
 * Bring the shared copy up to this server's plugin files. A file that already
 * matches is left alone: every server start used to rewrite all of them.
 *
 * @returns the names of the files it wrote
 */
export function syncPluginCopy(
	sourceDir: string,
	stableDir: string,
	version?: string,
): string[] {
	mkdirSync(stableDir, { recursive: true });
	const written: string[] = [];
	for (const file of PLUGIN_FILES) {
		const src = join(sourceDir, file);
		const dest = join(stableDir, file);
		if (!existsSync(src) || sameContent(src, dest)) continue;
		copyFileSync(src, dest);
		written.push(file);
	}

	// A version marker, for diagnostics only
	if (version) {
		try {
			const marker = join(stableDir, ".version");
			const current = existsSync(marker) ? readFileSync(marker, "utf-8") : null;
			if (current !== version) writeFileSync(marker, version, "utf-8");
		} catch {
			// Non-critical
		}
	}
	return written;
}

/**
 * The plugin files whose shared copy is not the one this server ships. Empty
 * when the copy is this server's.
 */
export function pluginCopyDrift(sourceDir: string, stableDir: string): string[] {
	return PLUGIN_FILES.filter((file) => {
		const src = join(sourceDir, file);
		return existsSync(src) && !sameContent(src, join(stableDir, file));
	});
}

/** What figma_get_status says about a shared copy that is another build's. */
export function describePluginCopyDrift(
	drift: string[],
	bundledManifestPath: string,
): string | undefined {
	if (drift.length === 0) return undefined;
	return (
		`${drift.join(", ")} in this folder ${drift.length === 1 ? "is" : "are"} not what this server ships. ` +
		"Every figma-console-mcp server on the machine writes the folder when it starts, so it now holds another build's files, " +
		`and importing this manifest installs that build's plugin. This server's plugin: ${bundledManifestPath}`
	);
}
