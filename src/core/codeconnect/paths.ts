/**
 * repoRoot / project validation and inside-root path resolution (spec §4.3).
 *
 * One user-supplied `repoRoot` bounds every read and write the feature makes.
 * Paths arrive from tool arguments (possibly prompt-injected), from config files
 * and from Figma data, so containment is checked on realpaths: a symlink inside
 * the repo that points outside it is treated as outside.
 */

import * as nodePath from "node:path";
import { CcError } from "./errors.js";
import type { FsPort } from "./fs-port.js";
import { INLINE_ROOT, utf8ByteLength } from "./fs-port.js";
import { invalidateIndex } from "./index-cache.js";
import { LIMITS } from "./limits.js";

type PathModule = typeof nodePath.posix;

/** The inline port is a POSIX-shaped virtual tree on every OS. */
export function pathFor(fs: Pick<FsPort, "kind">): PathModule {
	return fs.kind === "inline"
		? nodePath.posix
		: (nodePath as unknown as PathModule);
}

export interface RootHost {
	homedir: string;
	platform: string;
	/** FIGMA_CODE_CONNECT_ROOT, when the caller is in Local Mode. */
	envRoot?: string;
}

function caseInsensitive(platform: string): boolean {
	return platform === "darwin" || platform === "win32";
}

export function isInside(
	root: string,
	candidate: string,
	p: PathModule = nodePath as unknown as PathModule,
): boolean {
	const rel = p.relative(root, candidate);
	if (rel === "") return true;
	if (p.isAbsolute(rel)) return false;
	// Only a leading ".." segment means "outside"; a name like "..foo" is fine.
	return (
		rel !== ".." && !rel.startsWith(`..${p.sep}`) && !rel.startsWith("../")
	);
}

/** True when `a` equals `b` or is an ancestor of it (case-folded where the OS folds case). */
function isSameOrAncestor(
	a: string,
	b: string,
	platform: string,
	p: PathModule,
): boolean {
	const fold = (s: string) => (caseInsensitive(platform) ? s.toLowerCase() : s);
	return isInside(fold(a), fold(b), p);
}

function validatePathString(input: string, field: string): void {
	if (typeof input !== "string" || input.length === 0) {
		throw new CcError("CC_ROOT_INVALID", `${field} must be a non-empty path.`);
	}
	if (input.length > LIMITS.pathChars) {
		throw new CcError(
			"CC_INPUT_TOO_LARGE",
			`${field} is longer than ${LIMITS.pathChars} characters.`,
		);
	}
	if (input.includes("\0")) {
		throw new CcError(
			"CC_PATH_OUTSIDE_ROOT",
			`${field} contains a NUL character.`,
		);
	}
}

/**
 * Resolve and validate the repository root: argument → FIGMA_CODE_CONNECT_ROOT →
 * CC_ROOT_REQUIRED. Returns its realpath.
 */
export async function resolveRepoRoot(
	fs: FsPort,
	host: RootHost,
	input?: string,
): Promise<string> {
	const p = pathFor(fs);
	const raw = input ?? host.envRoot;
	if (raw === undefined || raw === "") {
		throw new CcError(
			"CC_ROOT_REQUIRED",
			"repoRoot is required for this operation.",
		);
	}
	validatePathString(raw, "repoRoot");
	if (!p.isAbsolute(raw)) {
		throw new CcError("CC_ROOT_INVALID", "repoRoot must be an absolute path.");
	}
	let real: string;
	try {
		real = await fs.realpath(p.resolve(raw));
	} catch {
		throw new CcError("CC_ROOT_INVALID", "repoRoot doesn't exist.");
	}
	const st = await fs.lstat(real);
	if (!st?.isDirectory) {
		throw new CcError("CC_ROOT_INVALID", "repoRoot must be a folder.");
	}
	const parsed = p.parse(real);
	if (real === parsed.root || /^[A-Za-z]:[\\/]?$/.test(real) || real === "/") {
		throw new CcError(
			"CC_ROOT_TOO_BROAD",
			"repoRoot is too broad. Pass the repository folder.",
		);
	}
	if (fs.kind === "node" && host.homedir) {
		let homeReal = host.homedir;
		try {
			homeReal = await fs.realpath(host.homedir);
		} catch {
			// A missing home folder can't be an ancestor issue; compare the raw path.
		}
		for (const home of new Set([host.homedir, homeReal])) {
			if (isSameOrAncestor(real, home, host.platform, p)) {
				throw new CcError(
					"CC_ROOT_TOO_BROAD",
					"repoRoot is too broad. Pass the repository folder.",
				);
			}
		}
	}
	return real;
}

/**
 * Resolve a path inside root. Existing paths are realpath'd whole; new paths
 * realpath their nearest existing ancestor and append the rest, so a symlinked
 * folder can't smuggle a write outside root.
 */
export async function resolveInsideRoot(
	fs: FsPort,
	root: string,
	input: string,
	opts: {
		mustExist: boolean;
		field?: string;
		/**
		 * Refuse when the path itself (its last component, before any realpath)
		 * is a symbolic link. For write targets: once the path is realpath'd, a
		 * later lstat sees the link's target and the refusal would be lost.
		 */
		refuseSymlink?: boolean;
	},
): Promise<string> {
	const p = pathFor(fs);
	const field = opts.field ?? "path";
	validatePathString(input, field);
	const abs = p.isAbsolute(input) ? p.resolve(input) : p.resolve(root, input);
	// Files passed inline (Cloud Mode, or Local without a repo) have no repoRoot to name.
	const outside = () =>
		new CcError(
			"CC_PATH_OUTSIDE_ROOT",
			root === INLINE_ROOT ? `${field} must be a repo-relative path inside the repository.` : `${field} must be inside repoRoot.`,
		);
	if (!isInside(root, abs, p)) throw outside();

	const st = await fs.lstat(abs);
	if (st?.isSymbolicLink && opts.refuseSymlink) {
		throw new CcError(
			"CC_PATH_SYMLINK",
			`${field} is a symbolic link; refusing to write through it.`,
		);
	}
	if (st) {
		const real = await fs.realpath(abs);
		if (!isInside(root, real, p)) throw outside();
		return real;
	}
	if (opts.mustExist) {
		throw new CcError(
			"CC_PATH_NOT_FOUND",
			`${field} doesn't exist: ${toRepoRelative(root, abs, p)}`,
		);
	}
	// Walk up to the nearest existing ancestor.
	const rest: string[] = [];
	let cur = abs;
	for (;;) {
		const parent = p.dirname(cur);
		rest.unshift(p.basename(cur));
		cur = parent;
		const s = await fs.lstat(cur);
		if (s) {
			const real = await fs.realpath(cur);
			if (!isInside(root, real, p)) throw outside();
			const realStat = await fs.lstat(real);
			if (!realStat?.isDirectory) {
				throw new CcError(
					"CC_PATH_OUTSIDE_ROOT",
					`${field} has a file where a folder is expected.`,
				);
			}
			return p.join(real, ...rest);
		}
		if (cur === p.dirname(cur)) throw outside();
	}
}

/** Resolve the Code Connect project folder (the CLI's --dir) inside root. */
export async function resolveProject(
	fs: FsPort,
	root: string,
	project?: string,
): Promise<string> {
	const resolved = await resolveInsideRoot(fs, root, project ?? ".", {
		mustExist: true,
		field: "project",
	});
	const st = await fs.lstat(resolved);
	if (!st?.isDirectory) {
		throw new CcError(
			"CC_ROOT_INVALID",
			"project must be a folder inside repoRoot.",
		);
	}
	return resolved;
}

/** Repo-relative POSIX path ("." for the root itself). */
export function toRepoRelative(
	root: string,
	abs: string,
	p: PathModule = nodePath as unknown as PathModule,
): string {
	const rel = p.relative(root, abs);
	if (rel === "") return ".";
	return rel.split(p.sep).join("/");
}

/** Absolute path for a repo-relative POSIX path. */
export function fromRepoRelative(
	root: string,
	rel: string,
	p: PathModule = nodePath as unknown as PathModule,
): string {
	return rel === "." || rel === "" ? root : p.join(root, ...rel.split("/"));
}

export interface WriteResult {
	/** Repo-relative POSIX. */
	path: string;
	existed: boolean;
	written: boolean;
}

/**
 * Write a file inside root: refuses symlinked targets, creates parent folders
 * (inside root by construction), never clobbers unless `overwrite`, and replaces
 * atomically when it does. Invalidates the parsed-doc cache for root.
 */
export async function writeFileInsideRoot(
	fs: FsPort,
	root: string,
	relOrAbs: string,
	content: string,
	opts: { overwrite: boolean },
): Promise<WriteResult> {
	const p = pathFor(fs);
	if (utf8ByteLength(content) > LIMITS.writeFileBytes) {
		throw new CcError(
			"CC_INPUT_TOO_LARGE",
			"Generated files are limited to 1 MB.",
		);
	}
	validatePathString(relOrAbs, "outputPath");
	const lexical = p.isAbsolute(relOrAbs)
		? p.resolve(relOrAbs)
		: p.resolve(root, relOrAbs);
	const pre = await fs.lstat(lexical);
	if (pre?.isSymbolicLink) {
		throw new CcError(
			"CC_PATH_SYMLINK",
			"The output path is a symbolic link; refusing to write through it.",
		);
	}
	const target = await resolveInsideRoot(fs, root, relOrAbs, {
		mustExist: false,
		field: "outputPath",
	});
	const existing = await fs.lstat(target);
	if (existing?.isDirectory) {
		throw new CcError(
			"CC_PATH_OUTSIDE_ROOT",
			"outputPath is a folder, not a file.",
		);
	}
	await fs.mkdirp(p.dirname(target));
	const rel = toRepoRelative(root, target, p);
	let result: WriteResult;
	if (!opts.overwrite) {
		const r = await fs.writeExclusive(target, content, 0o644);
		result =
			r === "exists"
				? { path: rel, existed: true, written: false }
				: { path: rel, existed: false, written: true };
	} else {
		await fs.writeAtomic(target, content, 0o644);
		result = { path: rel, existed: existing !== null, written: true };
	}
	if (result.written) invalidateIndex(root);
	return result;
}
