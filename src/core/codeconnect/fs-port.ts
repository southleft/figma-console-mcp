/**
 * Filesystem port (spec §4.2).
 *
 * Every Code Connect read and write goes through `FsPort`, so the analysis code
 * never touches `node:fs` directly. That keeps it testable, lets Cloud Mode run
 * the same scanner over files passed by value (`createInlineFsPort`), and keeps
 * the Worker bundle free of real filesystem use: `node:fs` is imported
 * dynamically, only when a Local tool builds the node port.
 */

import * as nodePath from "node:path";
import { CcError } from "./errors.js";
import { LIMITS } from "./limits.js";
import type { InlineFile } from "./types.js";

export interface FsStat {
	size: number;
	mtimeMs: number;
	isFile: boolean;
	isDirectory: boolean;
	isSymbolicLink: boolean;
}

export interface FsDirEntry {
	name: string;
	type: "file" | "dir" | "symlink" | "other";
}

export interface FsPort {
	readonly kind: "node" | "inline";
	realpath(p: string): Promise<string>;
	/** null when the path doesn't exist. */
	lstat(p: string): Promise<FsStat | null>;
	readdir(p: string): Promise<FsDirEntry[]>;
	/** Throws CC_INPUT_TOO_LARGE past maxBytes (checked by stat first, then by bytes read). */
	readText(p: string, maxBytes: number): Promise<string>;
	/** Create-only write (flag "wx"). */
	writeExclusive(
		p: string,
		content: string,
		mode: number,
	): Promise<"written" | "exists">;
	/** Temp file + rename, so readers never see a half-written file. */
	writeAtomic(p: string, content: string, mode: number): Promise<void>;
	mkdirp(p: string): Promise<void>;
	/** Node only. */
	mkdtemp(prefix: string): Promise<string>;
	/** Node only; refuses paths this process didn't create with mkdtemp. */
	rmTree(p: string): Promise<void>;
}

/** UTF-8 byte length without Buffer/TextEncoder, so it runs identically everywhere. */
export function utf8ByteLength(s: string): number {
	let bytes = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 0x80) bytes += 1;
		else if (c < 0x800) bytes += 2;
		else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
			const d = s.charCodeAt(i + 1);
			if (d >= 0xdc00 && d <= 0xdfff) {
				bytes += 4;
				i++;
			} else bytes += 3;
		} else bytes += 3;
	}
	return bytes;
}

function tooLarge(p: string, maxBytes: number): CcError {
	return new CcError(
		"CC_INPUT_TOO_LARGE",
		`${nodePath.basename(p)} is larger than the ${Math.round(maxBytes / 1024)} KB limit for this kind of file.`,
	);
}

function errCode(e: unknown): string | undefined {
	return e && typeof e === "object" && "code" in e
		? String((e as { code: unknown }).code)
		: undefined;
}

// Temp folders created by this process; rmTree refuses anything else, so a bug
// (or a crafted path) can never turn cleanup into deleting the user's files.
const createdTempDirs = new Set<string>();

export async function createNodeFsPort(): Promise<FsPort> {
	const fsp = await import(/* webpackIgnore: true */ "node:fs/promises");

	const toStat = (s: {
		size: number;
		mtimeMs: number;
		isFile(): boolean;
		isDirectory(): boolean;
		isSymbolicLink(): boolean;
	}): FsStat => ({
		size: s.size,
		mtimeMs: s.mtimeMs,
		isFile: s.isFile(),
		isDirectory: s.isDirectory(),
		isSymbolicLink: s.isSymbolicLink(),
	});

	return {
		kind: "node",
		realpath: (p) => fsp.realpath(p),
		async lstat(p) {
			try {
				return toStat(await fsp.lstat(p));
			} catch (e) {
				const code = errCode(e);
				if (code === "ENOENT" || code === "ENOTDIR") return null;
				throw e;
			}
		},
		async readdir(p) {
			const entries = await fsp.readdir(p, { withFileTypes: true });
			return entries.map((d) => ({
				name: String(d.name),
				type: d.isSymbolicLink()
					? "symlink"
					: d.isDirectory()
						? "dir"
						: d.isFile()
							? "file"
							: "other",
			}));
		},
		async readText(p, maxBytes) {
			const handle = await fsp.open(p, "r");
			try {
				const st = await handle.stat();
				if (!st.isFile())
					throw new CcError(
						"CC_PATH_NOT_FOUND",
						`${nodePath.basename(p)} isn't a file.`,
					);
				if (st.size > maxBytes) throw tooLarge(p, maxBytes);
				// Read one byte past the cap: the file may have grown since stat.
				const buf = new Uint8Array(maxBytes + 1);
				let total = 0;
				while (total < buf.length) {
					const { bytesRead } = await handle.read(
						buf,
						total,
						buf.length - total,
						null,
					);
					if (bytesRead === 0) break;
					total += bytesRead;
				}
				if (total > maxBytes) throw tooLarge(p, maxBytes);
				return new TextDecoder("utf-8").decode(buf.subarray(0, total));
			} finally {
				await handle.close();
			}
		},
		async writeExclusive(p, content, mode) {
			try {
				await fsp.writeFile(p, content, { flag: "wx", mode, encoding: "utf8" });
				return "written";
			} catch (e) {
				if (errCode(e) === "EEXIST") return "exists";
				throw e;
			}
		},
		async writeAtomic(p, content, mode) {
			const dir = nodePath.dirname(p);
			const tmp = nodePath.join(
				dir,
				`.${nodePath.basename(p)}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`,
			);
			try {
				await fsp.writeFile(tmp, content, {
					flag: "wx",
					mode,
					encoding: "utf8",
				});
				await fsp.rename(tmp, p);
			} catch (e) {
				await fsp.rm(tmp, { force: true }).catch(() => undefined);
				throw e;
			}
		},
		async mkdirp(p) {
			await fsp.mkdir(p, { recursive: true });
		},
		async mkdtemp(prefix) {
			const dir = await fsp.mkdtemp(prefix);
			await fsp.chmod(dir, 0o700);
			createdTempDirs.add(dir);
			return dir;
		},
		async rmTree(p) {
			if (!createdTempDirs.has(p)) {
				throw new CcError(
					"CC_INTERNAL",
					"Refusing to remove a folder this process didn't create.",
				);
			}
			await fsp.rm(p, { recursive: true, force: true });
			createdTempDirs.delete(p);
		},
	};
}

/** Virtual root of the inline port; never a real path on disk. */
export const INLINE_ROOT = "/__inline__";

function inlineLocalOnly(): CcError {
	return new CcError(
		"CC_LOCAL_ONLY",
		"Files passed inline are read-only; nothing can be written in this mode.",
	);
}

/** Validate and normalize an inline path to a clean repo-relative POSIX path. */
export function normalizeInlinePath(raw: string): string {
	if (
		typeof raw !== "string" ||
		raw.length === 0 ||
		raw.length > LIMITS.inlinePathChars
	) {
		throw new CcError(
			"CC_INPUT_TOO_LARGE",
			`Inline file paths must be 1–${LIMITS.inlinePathChars} characters.`,
		);
	}
	if (raw.includes("\0")) {
		throw new CcError(
			"CC_PATH_OUTSIDE_ROOT",
			"files[].path contains a NUL character.",
		);
	}
	const slashed = raw.replace(/\\/g, "/");
	if (slashed.startsWith("/") || /^[A-Za-z]:\//.test(slashed)) {
		throw new CcError(
			"CC_PATH_OUTSIDE_ROOT",
			`files[].path must be repo-relative: "${raw.slice(0, 80)}".`,
		);
	}
	const norm = nodePath.posix.normalize(slashed).replace(/\/+$/, "");
	if (norm === "." || norm === ".." || norm.startsWith("../")) {
		throw new CcError(
			"CC_PATH_OUTSIDE_ROOT",
			`files[].path must be inside the repo: "${raw.slice(0, 80)}".`,
		);
	}
	return norm;
}

/**
 * Read-only virtual filesystem over files passed by value. Paths are exposed
 * under INLINE_ROOT so the same path logic (realpath, containment) works on it.
 */
export function createInlineFsPort(files: readonly InlineFile[]): FsPort {
	if (files.length > LIMITS.inlineFiles) {
		throw new CcError(
			"CC_INPUT_TOO_LARGE",
			`At most ${LIMITS.inlineFiles} inline files are allowed.`,
		);
	}
	const fileMap = new Map<string, string>();
	const dirs = new Map<string, Map<string, "file" | "dir">>();
	dirs.set(INLINE_ROOT, new Map());
	let total = 0;
	for (const f of files) {
		const rel = normalizeInlinePath(f.path);
		const content = String(f.content ?? "");
		const size = utf8ByteLength(content);
		if (size > LIMITS.inlineFileBytes) {
			throw new CcError(
				"CC_INPUT_TOO_LARGE",
				`${rel} is larger than ${LIMITS.inlineFileBytes / 1024} KB (the inline file limit).`,
			);
		}
		total += size;
		if (total > LIMITS.inlineTotalBytes) {
			throw new CcError(
				"CC_INPUT_TOO_LARGE",
				`Inline files are limited to ${LIMITS.inlineTotalBytes / (1024 * 1024)} MB in total.`,
			);
		}
		const abs = `${INLINE_ROOT}/${rel}`;
		if (dirs.has(abs)) {
			throw new CcError(
				"CC_CONFIG_INVALID",
				`files[] has both a file and a folder at ${rel}.`,
			);
		}
		fileMap.set(abs, content);
		// Register every ancestor folder.
		const parts = rel.split("/");
		let parent = INLINE_ROOT;
		for (let i = 0; i < parts.length; i++) {
			const child = `${parent}/${parts[i]}`;
			const isLeaf = i === parts.length - 1;
			const listing = dirs.get(parent) as Map<string, "file" | "dir">;
			if (!isLeaf) {
				if (fileMap.has(child)) {
					throw new CcError(
						"CC_CONFIG_INVALID",
						`files[] has both a file and a folder at ${parts.slice(0, i + 1).join("/")}.`,
					);
				}
				listing.set(parts[i], "dir");
				if (!dirs.has(child)) dirs.set(child, new Map());
			} else {
				listing.set(parts[i], "file");
			}
			parent = child;
		}
	}

	const norm = (p: string): string =>
		nodePath.posix.normalize(p.replace(/\\/g, "/")).replace(/(.)\/+$/, "$1");
	const enoent = (p: string): Error =>
		Object.assign(new Error(`ENOENT: no such file, ${p}`), { code: "ENOENT" });

	return {
		kind: "inline",
		async realpath(p) {
			const n = norm(p);
			if (fileMap.has(n) || dirs.has(n)) return n;
			throw enoent(p);
		},
		async lstat(p) {
			const n = norm(p);
			const content = fileMap.get(n);
			if (content !== undefined) {
				return {
					size: utf8ByteLength(content),
					mtimeMs: 0,
					isFile: true,
					isDirectory: false,
					isSymbolicLink: false,
				};
			}
			if (dirs.has(n))
				return {
					size: 0,
					mtimeMs: 0,
					isFile: false,
					isDirectory: true,
					isSymbolicLink: false,
				};
			return null;
		},
		async readdir(p) {
			const listing = dirs.get(norm(p));
			if (!listing) throw enoent(p);
			return [...listing.entries()]
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([name, type]) => ({ name, type }));
		},
		async readText(p, maxBytes) {
			const content = fileMap.get(norm(p));
			if (content === undefined) throw enoent(p);
			if (utf8ByteLength(content) > maxBytes) throw tooLarge(p, maxBytes);
			return content;
		},
		async writeExclusive() {
			throw inlineLocalOnly();
		},
		async writeAtomic() {
			throw inlineLocalOnly();
		},
		async mkdirp() {
			throw inlineLocalOnly();
		},
		async mkdtemp() {
			throw inlineLocalOnly();
		},
		async rmTree() {
			throw inlineLocalOnly();
		},
	};
}
