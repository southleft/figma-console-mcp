/**
 * `// source=` repo links (spec §4.15).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ExecPort, SpawnOptions } from "../../src/core/codeconnect/exec-port";
import { createNodeFsPort, type FsPort } from "../../src/core/codeconnect/fs-port";
import { buildRepoFileUrl, normalizeRemoteUrl, resolveSourceUrl } from "../../src/core/codeconnect/source-url";
import { cleanupTempDirs, makeTempDir, writeFiles } from "./helpers";

// Some tests spawn real child processes or read whole fixture repos; under a loaded CI
// machine the default 5 s per test is too tight. Timing assertions inside stay explicit.
jest.setTimeout(60_000);

let nodeFs: FsPort;
beforeAll(async () => {
	nodeFs = await createNodeFsPort();
});
afterEach(() => cleanupTempDirs());

interface Call {
	cmd: string;
	args: string[];
	opts: SpawnOptions;
	cwdExisted: boolean;
}

function fakeGit(responses: { remote?: string | null; toplevel?: string; symbolic?: string | null; branches?: string }, tmpdir: string) {
	const calls: Call[] = [];
	const exec: ExecPort = {
		host: { execPath: process.execPath, platform: process.platform, homedir: "/nonexistent-home", tmpdir, isElectron: false },
		async spawn(cmd, args, opts) {
			calls.push({ cmd, args, opts, cwdExisted: fs.existsSync(opts.cwd) });
			const sub = args.slice(args.indexOf("-C") + 2);
			const ok = (stdout: string) => ({ exitCode: 0, signal: null, timedOut: false, cancelled: false, overflow: false, stdout: `${stdout}\n`, stderr: "", durationMs: 1 });
			const fail = { exitCode: 1, signal: null, timedOut: false, cancelled: false, overflow: false, stdout: "", stderr: "fatal", durationMs: 1 };
			if (sub[0] === "config") return responses.remote ? ok(responses.remote) : fail;
			if (sub[0] === "rev-parse") return responses.toplevel ? ok(responses.toplevel) : fail;
			if (sub[0] === "symbolic-ref") return responses.symbolic ? ok(responses.symbolic) : fail;
			if (sub[0] === "branch") return responses.branches !== undefined ? ok(responses.branches) : fail;
			return fail;
		},
	};
	return { exec, calls };
}

function repo(): { root: string; source: string; tmp: string } {
	const root = makeTempDir("cc-src-");
	writeFiles(root, { "src/components/Button.tsx": "export {}" });
	return { root, source: path.join(root, "src", "components", "Button.tsx"), tmp: makeTempDir("cc-tmp-") };
}

describe("resolveSourceUrl", () => {
	it("GitHub/GitLab/Bitbucket/Azure/GHE forms", async () => {
		const cases: Array<[string, string]> = [
			["https://github.com/acme/ui.git", "https://github.com/acme/ui/blob/main/src/components/Button.tsx"],
			["https://gitlab.com/acme/ui.git", "https://gitlab.com/acme/ui/-/blob/main/src/components/Button.tsx"],
			["git@bitbucket.org:acme/ui.git", "https://bitbucket.org/acme/ui/src/main/src/components/Button.tsx"],
			["https://acme@dev.azure.com/acme/web/_git/ui", "https://dev.azure.com/acme/web/_git/ui?path=/src/components/Button.tsx&branch=main"],
			["git@ssh.dev.azure.com:v3/acme/web/ui", "https://dev.azure.com/acme/web/_git/ui?path=/src/components/Button.tsx&branch=main"],
			["git@github.acme.internal:design/ui.git", "https://github.acme.internal/design/ui/blob/main/src/components/Button.tsx"],
			["ssh://git@github.com:22/acme/ui.git", "https://github.com/acme/ui/blob/main/src/components/Button.tsx"],
		];
		for (const [remote, expected] of cases) {
			const { root, source, tmp } = repo();
			const { exec } = fakeGit({ remote, toplevel: root, symbolic: "refs/remotes/origin/main" }, tmp);
			const r = await resolveSourceUrl(exec, nodeFs, root, source, { mode: "auto" });
			expect({ remote, r }).toEqual({ remote, r: { source: expected, form: "repo" } });
		}
	});

	it("https://user:ghp_x@github.com/o/r.git → userinfo stripped", async () => {
		const { root, source, tmp } = repo();
		const { exec } = fakeGit({ remote: "https://user:ghp_abcdefghijklmnop@github.com/o/r.git", toplevel: root, symbolic: "refs/remotes/origin/trunk" }, tmp);
		const r = await resolveSourceUrl(exec, nodeFs, root, source, { mode: "repo" });
		expect(r.source).toBe("https://github.com/o/r/blob/trunk/src/components/Button.tsx");
		expect(r.source).not.toContain("ghp_");
		expect(normalizeRemoteUrl("https://x:y@gitlab.com/a/b.git")?.base).toBe("https://gitlab.com/a/b");
	});

	it("no remote → relative + note; non-https remotes are refused", async () => {
		const { root, source, tmp } = repo();
		const { exec } = fakeGit({ remote: null }, tmp);
		expect(await resolveSourceUrl(exec, nodeFs, root, source, { mode: "auto" })).toEqual({
			source: "src/components/Button.tsx",
			form: "relative",
			note: "No git remote found; Dev Mode will show this path as text, not a link.",
		});
		const http = fakeGit({ remote: "http://github.com/acme/ui.git", toplevel: root }, tmp);
		const r = await resolveSourceUrl(http.exec, nodeFs, root, source, { mode: "auto" });
		expect(r.form).toBe("relative");
		expect(r.note).toMatch(/isn't an https or ssh URL/);
		for (const bad of ["file:///srv/repo.git", "/srv/repo.git", "../repo", "https://github.com/a b"]) expect(normalizeRemoteUrl(bad)).toBeNull();
		expect(await resolveSourceUrl(null, nodeFs, root, source, { mode: "auto" })).toMatchObject({ form: "relative" });
		expect(await resolveSourceUrl(exec, nodeFs, root, source, { mode: "relative" })).toEqual({ source: "src/components/Button.tsx", form: "relative" });
	});

	it("repoUrl override and branch order: defaultBranch → config → origin/HEAD → origin/main → master", async () => {
		const { root, source, tmp } = repo();
		const quiet = fakeGit({ remote: "https://github.com/ignored/repo.git", toplevel: root, symbolic: null, branches: "  origin/dev\n  origin/master" }, tmp);
		expect((await resolveSourceUrl(quiet.exec, nodeFs, root, source, { mode: "auto", repoUrl: "https://github.com/acme/web" })).source).toBe(
			"https://github.com/acme/web/blob/master/src/components/Button.tsx",
		);
		expect((await resolveSourceUrl(quiet.exec, nodeFs, root, source, { mode: "auto", repoUrl: "https://github.com/acme/web", defaultBranch: "release/2.x" })).source).toBe(
			"https://github.com/acme/web/blob/release/2.x/src/components/Button.tsx",
		);
		expect((await resolveSourceUrl(quiet.exec, nodeFs, root, source, { mode: "auto", cfgDefaultBranch: "develop" })).source).toBe(
			"https://github.com/ignored/repo/blob/develop/src/components/Button.tsx",
		);
		const mainOnly = fakeGit({ remote: "https://github.com/a/b.git", toplevel: root, symbolic: null, branches: "  origin/HEAD -> origin/main\n  origin/main" }, tmp);
		expect((await resolveSourceUrl(mainOnly.exec, nodeFs, root, source, { mode: "auto" })).source).toBe("https://github.com/a/b/blob/main/src/components/Button.tsx");
		expect((await resolveSourceUrl(null, nodeFs, root, source, { mode: "auto", repoUrl: "http://insecure.example/x" })).form).toBe("relative");
	});

	it("paths are relative to the git toplevel (a package inside a monorepo)", async () => {
		const top = makeTempDir("cc-mono-");
		writeFiles(top, { "packages/web/src/Button.tsx": "export {}" });
		const root = path.join(top, "packages", "web");
		const { exec } = fakeGit({ remote: "git@github.com:acme/mono.git", toplevel: top, symbolic: "refs/remotes/origin/main" }, makeTempDir());
		const r = await resolveSourceUrl(exec, nodeFs, fs.realpathSync(root), path.join(fs.realpathSync(root), "src", "Button.tsx"), { mode: "auto" });
		expect(r.source).toBe("https://github.com/acme/mono/blob/main/packages/web/src/Button.tsx");
	});

	it("git commands carry core.fsmonitor=false and an empty hooks path, run from an empty temp folder that is removed", async () => {
		const { root, source, tmp } = repo();
		const { exec, calls } = fakeGit({ remote: "https://github.com/acme/ui.git", toplevel: root, symbolic: "refs/remotes/origin/main" }, tmp);
		await resolveSourceUrl(exec, nodeFs, root, source, { mode: "auto" });
		expect(calls.length).toBeGreaterThanOrEqual(3);
		for (const c of calls) {
			expect(c.cmd).toBe("git");
			expect(c.args.slice(0, 4)).toEqual(["-c", "core.fsmonitor=false", "-c", `core.hooksPath=${c.opts.cwd}`]);
			expect(c.args[4]).toBe("-C");
			expect(c.args[5]).toBe(root);
			expect(c.cwdExisted).toBe(true);
			expect(c.opts.cwd.startsWith(tmp)).toBe(true);
			expect(c.opts.timeoutMs).toBe(5000);
			expect(c.opts.env.GIT_TERMINAL_PROMPT).toBe("0");
			expect(Object.keys(c.opts.env).some((k) => k.startsWith("FIGMA"))).toBe(false);
		}
		expect(fs.existsSync(calls[0].opts.cwd)).toBe(false);
		expect(fs.readdirSync(tmp)).toEqual([]);
	});

	it("buildRepoFileUrl host forms", () => {
		expect(buildRepoFileUrl("https://github.com/a/b", "main", "x/y.tsx")).toBe("https://github.com/a/b/blob/main/x/y.tsx");
		expect(buildRepoFileUrl("https://gitlab.com/a/b", "main", "/x.tsx")).toBe("https://gitlab.com/a/b/-/blob/main/x.tsx");
		expect(buildRepoFileUrl("https://bitbucket.org/a/b", "dev", "x.tsx")).toBe("https://bitbucket.org/a/b/src/dev/x.tsx");
	});
});
