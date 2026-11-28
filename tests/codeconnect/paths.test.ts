/**
 * repoRoot / project validation, inside-root resolution and safe writes (spec §4.3).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { CcError } from "../../src/core/codeconnect/errors";
import { createInlineFsPort, createNodeFsPort, type FsPort, INLINE_ROOT } from "../../src/core/codeconnect/fs-port";
import {
	clearIndexCacheForTesting,
	getIndexCacheStats,
} from "../../src/core/codeconnect/index-cache";
import { loadConfigs } from "../../src/core/codeconnect/config";
import {
	isInside,
	resolveInsideRoot,
	resolveProject,
	resolveRepoRoot,
	toRepoRelative,
	writeFileInsideRoot,
} from "../../src/core/codeconnect/paths";
import { scanRepo } from "../../src/core/codeconnect/scan";
import { cleanupTempDirs, copyFixture, fakeHost, makeTempDir, writeFiles } from "./helpers";

// Some tests spawn real child processes or read whole fixture repos; under a loaded CI
// machine the default 5 s per test is too tight. Timing assertions inside stay explicit.
jest.setTimeout(60_000);

let nodeFs: FsPort;

beforeAll(async () => {
	nodeFs = await createNodeFsPort();
});

afterEach(() => {
	cleanupTempDirs();
	clearIndexCacheForTesting();
});

async function expectCode(p: Promise<unknown>, code: string): Promise<void> {
	await expect(p).rejects.toBeInstanceOf(CcError);
	await expect(p).rejects.toMatchObject({ code });
}

describe("resolveRepoRoot", () => {
	it("rejects relative, NUL, /, home directory and its ancestors as roots", async () => {
		const base = makeTempDir();
		const home = path.join(base, "home", "user");
		const repo = path.join(home, "work", "repo");
		fs.mkdirSync(repo, { recursive: true });
		const host = fakeHost(home);

		await expectCode(resolveRepoRoot(nodeFs, host, "relative/repo"), "CC_ROOT_INVALID");
		await expectCode(resolveRepoRoot(nodeFs, host, `${repo}\0x`), "CC_PATH_OUTSIDE_ROOT");
		await expectCode(resolveRepoRoot(nodeFs, host, "/"), "CC_ROOT_TOO_BROAD");
		await expectCode(resolveRepoRoot(nodeFs, host, home), "CC_ROOT_TOO_BROAD");
		await expectCode(resolveRepoRoot(nodeFs, host, path.join(base, "home")), "CC_ROOT_TOO_BROAD");
		await expectCode(resolveRepoRoot(nodeFs, host, base), "CC_ROOT_TOO_BROAD");
		await expectCode(resolveRepoRoot(nodeFs, host, path.join(base, "missing")), "CC_ROOT_INVALID");

		await expect(resolveRepoRoot(nodeFs, host, repo)).resolves.toBe(fs.realpathSync(repo));
	});

	it("falls back to FIGMA_CODE_CONNECT_ROOT and then requires a root", async () => {
		const base = makeTempDir();
		const repo = path.join(base, "repo");
		fs.mkdirSync(repo);
		const home = path.join(base, "elsewhere-home");
		await expect(resolveRepoRoot(nodeFs, fakeHost(home, repo))).resolves.toBe(repo);
		await expectCode(resolveRepoRoot(nodeFs, fakeHost(home)), "CC_ROOT_REQUIRED");
	});

	it("rejects a file as root and a home reached through a symlink", async () => {
		const base = makeTempDir();
		const file = path.join(base, "file.txt");
		fs.writeFileSync(file, "x");
		await expectCode(resolveRepoRoot(nodeFs, fakeHost(path.join(base, "h")), file), "CC_ROOT_INVALID");

		const realHome = path.join(base, "real-home");
		fs.mkdirSync(realHome);
		const link = path.join(base, "link-home");
		fs.symlinkSync(realHome, link);
		// Home is configured as the symlink; passing its target is still "home".
		await expectCode(resolveRepoRoot(nodeFs, fakeHost(link), realHome), "CC_ROOT_TOO_BROAD");
	});
});

describe("resolveProject", () => {
	it("resolves project inside root; rejects a project outside", async () => {
		const base = makeTempDir();
		const root = path.join(base, "repo");
		fs.mkdirSync(path.join(root, "packages", "web"), { recursive: true });
		fs.mkdirSync(path.join(base, "other"));
		await expect(resolveProject(nodeFs, root)).resolves.toBe(root);
		await expect(resolveProject(nodeFs, root, "packages/web")).resolves.toBe(path.join(root, "packages", "web"));
		await expectCode(resolveProject(nodeFs, root, "../other"), "CC_PATH_OUTSIDE_ROOT");
		await expectCode(resolveProject(nodeFs, root, path.join(base, "other")), "CC_PATH_OUTSIDE_ROOT");
		await expectCode(resolveProject(nodeFs, root, "packages/missing"), "CC_PATH_NOT_FOUND");
		writeFiles(root, { "file.txt": "x" });
		await expectCode(resolveProject(nodeFs, root, "file.txt"), "CC_ROOT_INVALID");
	});
});

describe("resolveInsideRoot", () => {
	it("resolves relative/absolute paths inside root; rejects ../ escape and absolute outside", async () => {
		const base = makeTempDir();
		const root = path.join(base, "repo");
		writeFiles(root, { "src/a.ts": "a" });
		fs.writeFileSync(path.join(base, "outside.ts"), "o");

		await expect(resolveInsideRoot(nodeFs, root, "src/a.ts", { mustExist: true })).resolves.toBe(path.join(root, "src", "a.ts"));
		await expect(resolveInsideRoot(nodeFs, root, path.join(root, "src", "a.ts"), { mustExist: true })).resolves.toBe(
			path.join(root, "src", "a.ts"),
		);
		await expect(resolveInsideRoot(nodeFs, root, "src/new/b.ts", { mustExist: false })).resolves.toBe(
			path.join(root, "src", "new", "b.ts"),
		);
		await expectCode(resolveInsideRoot(nodeFs, root, "../outside.ts", { mustExist: true }), "CC_PATH_OUTSIDE_ROOT");
		await expectCode(resolveInsideRoot(nodeFs, root, "src/../../outside.ts", { mustExist: false }), "CC_PATH_OUTSIDE_ROOT");
		await expectCode(resolveInsideRoot(nodeFs, root, path.join(base, "outside.ts"), { mustExist: true }), "CC_PATH_OUTSIDE_ROOT");
		await expectCode(resolveInsideRoot(nodeFs, root, "src/missing.ts", { mustExist: true }), "CC_PATH_NOT_FOUND");
		await expectCode(resolveInsideRoot(nodeFs, root, "src/\0.ts", { mustExist: false }), "CC_PATH_OUTSIDE_ROOT");
	});

	it("names repoRoot only when there is one (files passed inline have none)", async () => {
		const inline = createInlineFsPort([{ path: "src/Button.tsx", content: "x" }]);
		const err = await resolveInsideRoot(inline, INLINE_ROOT, "../Button.tsx", { mustExist: true, field: "codeComponent.path" }).catch((e) => e);
		expect(err).toMatchObject({ code: "CC_PATH_OUTSIDE_ROOT", message: "codeComponent.path must be a repo-relative path inside the repository." });
		expect(`${err.message} ${err.hint}`).not.toContain("repoRoot");
		const root = makeTempDir();
		await expect(resolveInsideRoot(nodeFs, root, "../x.ts", { mustExist: false })).rejects.toMatchObject({ message: "path must be inside repoRoot." });
	});

	it("rejects a symlink inside root pointing outside (read and write)", async () => {
		const base = makeTempDir();
		const root = path.join(base, "repo");
		const outside = path.join(base, "outside");
		writeFiles(outside, { "secret.txt": "s" });
		fs.mkdirSync(root);
		fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
		fs.symlinkSync(outside, path.join(root, "linkdir"));

		await expectCode(resolveInsideRoot(nodeFs, root, "link.txt", { mustExist: true }), "CC_PATH_OUTSIDE_ROOT");
		await expectCode(resolveInsideRoot(nodeFs, root, "linkdir/secret.txt", { mustExist: true }), "CC_PATH_OUTSIDE_ROOT");
		await expectCode(resolveInsideRoot(nodeFs, root, "linkdir/new.ts", { mustExist: false }), "CC_PATH_OUTSIDE_ROOT");
		await expectCode(writeFileInsideRoot(nodeFs, root, "linkdir/new.ts", "x", { overwrite: false }), "CC_PATH_OUTSIDE_ROOT");
		await expectCode(writeFileInsideRoot(nodeFs, root, "link.txt", "x", { overwrite: true }), "CC_PATH_SYMLINK");
		expect(fs.existsSync(path.join(outside, "new.ts"))).toBe(false);
		expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("s");
	});

	it("treats only a leading .. segment as outside", () => {
		expect(isInside("/r", "/r/..foo/x")).toBe(true);
		expect(isInside("/r", "/r")).toBe(true);
		expect(isInside("/r", "/rx")).toBe(false);
		expect(isInside("/r", "/")).toBe(false);
		expect(toRepoRelative("/r", "/r")).toBe(".");
		expect(toRepoRelative("/r", path.join("/r", "a", "b.ts"))).toBe("a/b.ts");
	});
});

describe("writeFileInsideRoot", () => {
	it("wx write refuses an existing file and reports existed; overwrite is atomic and leaves no temp file", async () => {
		const root = makeTempDir();
		const first = await writeFileInsideRoot(nodeFs, root, "src/Button.figma.ts", "one", { overwrite: false });
		expect(first).toEqual({ path: "src/Button.figma.ts", existed: false, written: true });
		const again = await writeFileInsideRoot(nodeFs, root, "src/Button.figma.ts", "two", { overwrite: false });
		expect(again).toEqual({ path: "src/Button.figma.ts", existed: true, written: false });
		expect(fs.readFileSync(path.join(root, "src", "Button.figma.ts"), "utf8")).toBe("one");

		const replaced = await writeFileInsideRoot(nodeFs, root, "src/Button.figma.ts", "three", { overwrite: true });
		expect(replaced).toEqual({ path: "src/Button.figma.ts", existed: true, written: true });
		expect(fs.readFileSync(path.join(root, "src", "Button.figma.ts"), "utf8")).toBe("three");
		expect(fs.readdirSync(path.join(root, "src"))).toEqual(["Button.figma.ts"]);
		expect(fs.statSync(path.join(root, "src", "Button.figma.ts")).mode & 0o777).toBe(0o644);
	});

	it("creates nested parent directories inside root only; write invalidates the index", async () => {
		const base = makeTempDir();
		const root = copyFixture("repo-react", path.join(base, "repo"));
		const r = await writeFileInsideRoot(nodeFs, root, "src/a/b/c/New.figma.ts", "x", { overwrite: false });
		expect(r.written).toBe(true);
		expect(fs.existsSync(path.join(root, "src", "a", "b", "c", "New.figma.ts"))).toBe(true);

		await expectCode(writeFileInsideRoot(nodeFs, root, "../escape/x.figma.ts", "x", { overwrite: false }), "CC_PATH_OUTSIDE_ROOT");
		expect(fs.existsSync(path.join(base, "escape"))).toBe(false);
		await expectCode(writeFileInsideRoot(nodeFs, root, "src", "x", { overwrite: true }), "CC_PATH_OUTSIDE_ROOT");
		await expectCode(
			writeFileInsideRoot(nodeFs, root, "src/Big.figma.ts", "x".repeat(1024 * 1024 + 1), { overwrite: false }),
			"CC_INPUT_TOO_LARGE",
		);

		// Populate the parsed-doc cache, then write: the root's entries are dropped.
		const { configs } = await loadConfigs(nodeFs, root, "auto");
		await scanRepo({ fs: nodeFs, root, configs });
		expect(getIndexCacheStats().roots).toContain(root);
		await writeFileInsideRoot(nodeFs, root, "src/Another.figma.ts", "y", { overwrite: false });
		expect(getIndexCacheStats().roots).not.toContain(root);
	});
});
