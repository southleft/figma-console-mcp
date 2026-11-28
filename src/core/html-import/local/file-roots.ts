/**
 * file:// access for Local Mode (spec §13.2): only files inside the folders listed in
 * FIGMA_HTML_IMPORT_FILE_ROOTS, checked on real paths so `..` segments and symlinks can't escape a
 * root. The check is injected into the URL policy as `checkFile`, which keeps url-policy.ts free of
 * Node imports for the Worker bundle. It runs for the target and again for every file:
 * subresource the page requests.
 */

import { promises as nodeFsp } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { HtmlImportError } from "../errors.js";
import type { FileCheck } from "../types.js";

export const FILE_TARGET_MAX_BYTES = 50 * 1024 * 1024;
const ROOTS_MAX = 20;

export interface FileRootsFs {
	realpath(p: string): Promise<string>;
	stat(p: string): Promise<{ isFile(): boolean; size: number }>;
}

const nodeFs: FileRootsFs = {
	realpath: (p) => nodeFsp.realpath(p),
	stat: (p) => nodeFsp.stat(p),
};

/** FIGMA_HTML_IMPORT_FILE_ROOTS: path-delimiter separated; relative entries are ignored. */
export function parseFileRoots(
	value: string | undefined,
	o: { delimiter?: string; isAbsolute?: (p: string) => boolean } = {},
): string[] {
	if (!value) return [];
	const delimiter = o.delimiter ?? path.delimiter;
	const isAbsolute = o.isAbsolute ?? path.isAbsolute;
	return value
		.split(delimiter)
		.map((r) => r.trim())
		.filter((r) => r !== "" && isAbsolute(r))
		.slice(0, ROOTS_MAX);
}

function outsideRoots(): HtmlImportError {
	return new HtmlImportError(
		"FILE_OUTSIDE_ROOTS",
		"That file is outside FIGMA_HTML_IMPORT_FILE_ROOTS.",
	);
}

function isInside(
	target: string,
	root: string,
	sep: string,
	caseInsensitive: boolean,
): boolean {
	const t = caseInsensitive ? target.toLowerCase() : target;
	const r = caseInsensitive ? root.toLowerCase() : root;
	if (t === r) return true;
	return t.startsWith(r.endsWith(sep) ? r : r + sep);
}

/** The FileCheck for `roots`, or undefined when there are none (file:// is then off). */
export function createFileRootsCheck(
	roots: string[],
	o: { fs?: FileRootsFs; platform?: NodeJS.Platform } = {},
): FileCheck | undefined {
	if (roots.length === 0) return undefined;
	const fs = o.fs ?? nodeFs;
	const platform = o.platform ?? process.platform;
	const sep = platform === "win32" ? "\\" : "/";
	// Windows paths compare case-insensitively. Elsewhere a case mismatch fails closed (rejected),
	// which is the safe direction on a case-insensitive macOS volume.
	const caseInsensitive = platform === "win32";

	const pathMod = platform === "win32" ? path.win32 : path.posix;
	const realRoots = async (): Promise<string[]> => {
		// Roots are resolved on every check: one may be created or re-linked after startup.
		const out: string[] = [];
		for (const root of roots) {
			try {
				out.push(await fs.realpath(root));
			} catch {
				// A missing root holds nothing.
			}
		}
		return out;
	};

	return async (fileUrl: string): Promise<{ realPath: string }> => {
		// A host means a network share (file://host/share → \\host\share on Windows). Opening it,
		// even just to resolve the real path, makes Windows authenticate to that host (NTLM), so it
		// is refused before any filesystem call. WHATWG URL already maps "localhost" to "".
		let host: string;
		try {
			host = new URL(fileUrl).hostname;
		} catch {
			throw outsideRoots();
		}
		if (host !== "") throw outsideRoots();
		let filePath: string;
		try {
			filePath = fileURLToPath(fileUrl, { windows: platform === "win32" });
		} catch {
			throw outsideRoots();
		}
		// UNC (\\server\share), \\?\ and \\.\ device paths: never local files under a root.
		if (/^[\\/]{2}/.test(filePath)) throw outsideRoots();
		const resolvedRoots = await realRoots();
		// Lexical check first, against both the configured root and its real path, so nothing
		// outside the roots is ever opened (and existence outside them can't be probed).
		const lexical = pathMod.resolve(filePath);
		const candidates = [...roots.map((r) => pathMod.resolve(r)), ...resolvedRoots];
		if (!candidates.some((r) => isInside(lexical, r, sep, caseInsensitive)))
			throw outsideRoots();
		let realPath: string;
		try {
			realPath = await fs.realpath(filePath);
		} catch {
			throw new HtmlImportError(
				"INVALID_INPUT",
				"That file doesn't exist or can't be read.",
			);
		}
		// Then on the real path, so `..` segments and symlinks can't escape a root.
		if (!resolvedRoots.some((r) => isInside(realPath, r, sep, caseInsensitive)))
			throw outsideRoots();
		let st: { isFile(): boolean; size: number };
		try {
			st = await fs.stat(realPath);
		} catch {
			throw new HtmlImportError(
				"INVALID_INPUT",
				"That file doesn't exist or can't be read.",
			);
		}
		if (!st.isFile())
			throw new HtmlImportError(
				"INVALID_INPUT",
				"That path isn't a regular file.",
			);
		if (st.size > FILE_TARGET_MAX_BYTES) {
			throw new HtmlImportError(
				"INVALID_INPUT",
				"That file is larger than 50 MB.",
			);
		}
		return { realPath };
	};
}
