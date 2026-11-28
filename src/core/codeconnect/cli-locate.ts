/**
 * Locate the repo's `@figma/code-connect` package (spec §5.1). Read-only.
 *
 * Locating reads files and never runs the CLI, so generate can use it to pick a
 * template format and the `/// <reference types>` line without crossing the
 * "spawning the CLI is running repo code" line (D2). It lives apart from the
 * module that spawns the CLI so the Cloud-safe tools never import process code.
 *
 * The walk goes from the project folder up to repoRoot inclusive and never
 * above: a `node_modules` in a parent folder may belong to another project, and
 * running its CLI would run that project's code with this repo's trust.
 */

import { CcError } from "./errors.js";
import type { FsPort } from "./fs-port.js";
import { sha256Hex } from "./hash.js";
import { LIMITS } from "./limits.js";
import { isInside, pathFor, toRepoRelative } from "./paths.js";
import type { CliInfo } from "./types.js";

const PACKAGE_NAME = "@figma/code-connect";
// The version is shown in the trust dialog before any repo code runs, so its
// pre-release and build parts are held to semver's own character set: no
// spaces, prose, bidi or zero-width characters from a hostile package.json.
const SEMVER = /^(\d{1,4})\.(\d{1,5})\.(\d{1,6})(?:-[0-9A-Za-z.-]{1,64})?(?:\+[0-9A-Za-z.-]{1,64})?$/;

function notFound(projectRel: string): CcError {
	return new CcError(
		"CC_CLI_NOT_FOUND",
		`@figma/code-connect isn't installed between ${projectRel} and repoRoot. Install it yourself (npm install --save-dev @figma/code-connect) — this tool doesn't download it. In a monorepo where it's installed at the workspace root, pass that folder as repoRoot and this package as project. Yarn Plug'n'Play isn't supported.`,
	);
}

/** True for versions ≥ a.b.c. */
function atLeast(v: { major: number; minor: number; patch: number }, a: number, b: number, c: number): boolean {
	if (v.major !== a) return v.major > a;
	if (v.minor !== b) return v.minor > b;
	return v.patch >= c;
}

export async function locateCli(fs: FsPort, projectDirAbs: string, rootAbs: string): Promise<CliInfo> {
	const p = pathFor(fs);
	const projectRel = toRepoRelative(rootAbs, projectDirAbs, p);
	if (!isInside(rootAbs, projectDirAbs, p)) throw notFound(projectRel);
	let dir = projectDirAbs;
	for (let guard = 0; guard < 64; guard++) {
		const packageDir = p.join(dir, "node_modules", "@figma", "code-connect");
		const pkgJson = p.join(packageDir, "package.json");
		if (await fs.lstat(pkgJson)) {
			const info = await readPackage(fs, rootAbs, packageDir);
			if (info) return info;
		}
		if (dir === rootAbs) break;
		const parent = p.dirname(dir);
		// Never above repoRoot: stop once the parent leaves it.
		if (parent === dir || !isInside(rootAbs, parent, p)) break;
		dir = parent;
	}
	throw notFound(projectRel);
}

/** A CliInfo for a candidate package folder, or null when it isn't the Code Connect package. */
async function readPackage(fs: FsPort, rootAbs: string, packageDir: string): Promise<CliInfo | null> {
	const p = pathFor(fs);
	let realPkg: string;
	try {
		realPkg = await fs.realpath(packageDir);
	} catch {
		return null;
	}
	// pnpm's node_modules/.pnpm/… is inside the repo and qualifies; a link into a
	// global store or another checkout doesn't.
	if (!isInside(rootAbs, realPkg, p)) {
		throw new CcError(
			"CC_CLI_OUTSIDE_ROOT",
			`${toRepoRelative(rootAbs, packageDir, p)} resolves to a folder outside repoRoot, so its CLI isn't treated as part of this repository.`,
			"Install @figma/code-connect inside the repository (not as a link to another folder).",
		);
	}
	let pkg: unknown;
	try {
		pkg = JSON.parse(await fs.readText(p.join(realPkg, "package.json"), LIMITS.cliPackageJsonBytes));
	} catch (e) {
		if (e instanceof CcError && e.code === "CC_INPUT_TOO_LARGE") throw e;
		return null;
	}
	const o = pkg && typeof pkg === "object" && !Array.isArray(pkg) ? (pkg as Record<string, unknown>) : null;
	if (!o || o.name !== PACKAGE_NAME) return null;
	const version = typeof o.version === "string" ? o.version.trim() : "";
	const m = version.match(SEMVER);
	if (!m) return null;
	const v = { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) };

	const cliLexical = p.join(realPkg, "dist", "cli.js");
	if (!(await fs.lstat(cliLexical))) return null;
	let cliJs: string;
	try {
		cliJs = await fs.realpath(cliLexical);
	} catch {
		return null;
	}
	if (!isInside(realPkg, cliJs, p)) {
		throw new CcError(
			"CC_CLI_OUTSIDE_ROOT",
			`${toRepoRelative(rootAbs, packageDir, p)}/dist/cli.js points outside the package, so it isn't treated as the Code Connect CLI.`,
		);
	}
	const cliStat = await fs.lstat(cliJs);
	if (!cliStat?.isFile) return null;
	const noRequireTypes = await fs.lstat(p.join(realPkg, "figma-types-no-require.d.ts"));
	const requireTypes = await fs.lstat(p.join(realPkg, "figma-types.d.ts"));
	return {
		packageDir: realPkg,
		packageRel: toRepoRelative(rootAbs, packageDir, p),
		cliJs,
		version,
		major: v.major,
		minor: v.minor,
		patch: v.patch,
		// Identity = the exact file the trust gate approves; any change to it asks again.
		cliId: sha256Hex(`${cliJs}\0${version}\0${cliStat.size}\0${cliStat.mtimeMs}`),
		supportsTemplates: atLeast(v, 1, 4, 2),
		parsersAllowed: v.major === 1,
		hasNoRequireTypes: noRequireTypes?.isFile === true,
		hasRequireTypes: requireTypes?.isFile === true,
	};
}
