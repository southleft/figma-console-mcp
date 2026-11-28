/**
 * Running the repo's CLI (spec §5.1, §5.3–5.5, §10.2 cli.test.ts) with the
 * fake CLI from tests/fixtures/codeconnect/fake-cli: a real child process, so
 * isolation (cwd, env, stdin, config), timeouts, cancellation, scrubbing and
 * the per-project lock are tested end to end.
 */

const mockLog = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
jest.mock("../../src/core/logger", () => ({ createChildLogger: () => mockLog, logger: mockLog }));

import * as fs from "node:fs";
import * as path from "node:path";
import {
	assertRunFinished,
	buildArgv,
	type CliPorts,
	clearCliStateForTesting,
	killRunningCliChildren,
	locateCli,
	probeFlags,
	requireFlags,
	runCli,
} from "../../src/core/codeconnect/cli";
import { planCliRun } from "../../src/core/codeconnect/cli-config";
import { parseParseOutput } from "../../src/core/codeconnect/cli-output";
import { loadConfig } from "../../src/core/codeconnect/config";
import { createNodeExecPort, killAllCliChildren } from "../../src/core/codeconnect/exec-port";
import { createNodeFsPort, type FsPort } from "../../src/core/codeconnect/fs-port";
import { clearIndexCacheForTesting } from "../../src/core/codeconnect/index-cache";
import { scanRepo } from "../../src/core/codeconnect/scan";
import type { CliInfo } from "../../src/core/codeconnect/types";
import { hostileServerEnv, installFakeCli, readRecords, recordingExec, runRecords, setScenario, TOKEN, unexpectedEnvKeys } from "./cli-helpers";
import { cleanupTempDirs, copyFixture, makeTempDir } from "./helpers";

// Some tests spawn real child processes or read whole fixture repos; under a loaded CI
// machine the default 5 s per test is too tight. Timing assertions inside stay explicit.
jest.setTimeout(60_000);

let nodeFs: FsPort;
beforeAll(async () => {
	nodeFs = await createNodeFsPort();
});
beforeEach(() => {
	clearCliStateForTesting();
	clearIndexCacheForTesting();
});
afterEach(() => {
	killRunningCliChildren();
	cleanupTempDirs();
	jest.clearAllMocks();
});

async function code(p: Promise<unknown> | (() => unknown)): Promise<string> {
	try {
		await (typeof p === "function" ? p() : p);
		return "ok";
	} catch (e) {
		return (e as { code?: string }).code ?? String(e);
	}
}

interface Setup {
	root: string;
	pkg: string;
	cli: CliInfo;
	ports: CliPorts;
	spawns: Awaited<ReturnType<typeof recordingExec>>["spawns"];
	/** Empty with noPlan (the control test runs without a sanitized config). */
	plan: ReturnType<typeof planCliRun>;
	home: string;
}

async function setup(
	fixture = "repo-react",
	o: { version?: string; scenario?: string; electron?: boolean; env?: Record<string, string>; tmpdir?: string; noPlan?: boolean } = {},
): Promise<Setup> {
	const root = copyFixture(fixture);
	const pkg = installFakeCli(root, { ...(o.version ? { version: o.version } : {}), ...(o.scenario ? { scenario: o.scenario } : {}) });
	const cli = await locateCli(nodeFs, root, root);
	// The home folder contains the repo, as it usually does: paths must come back as <repo>, not ~/….
	const home = path.dirname(path.dirname(root));
	const { exec, spawns } = await recordingExec({ homedir: home, isElectron: o.electron ?? false, ...(o.tmpdir ? { tmpdir: o.tmpdir } : {}) });
	const cfg = await loadConfig(nodeFs, root, ".");
	const index = await scanRepo({ fs: nodeFs, root, configs: [cfg] });
	const plan = o.noPlan ? ({} as ReturnType<typeof planCliRun>) : planCliRun(cfg, index, cli, "parse", undefined, { root });
	return { root, pkg, cli, ports: { fs: nodeFs, exec, env: { ...hostileServerEnv({ HOME: home }), ...(o.env ?? {}) } }, spawns, plan, home };
}

const parse = (s: Setup, extra: { token?: string; timeoutMs?: number; signal?: AbortSignal } = {}) =>
	runCli(s.ports, s.cli, { sub: "parse" }, { plan: s.plan, projectDirAbs: s.root, root: s.root, outFile: true, timeoutMs: extra.timeoutMs ?? 20_000, ...extra });

describe("locate (re-exported from cli.ts)", () => {
	it("walks up to a hoisted node_modules within repoRoot; a CLI only above repoRoot isn't found", async () => {
		const mono = copyFixture("repo-monorepo");
		installFakeCli(mono);
		const cli = await locateCli(nodeFs, path.join(mono, "packages", "web"), mono);
		expect(cli.packageRel).toBe("node_modules/@figma/code-connect");

		const outer = copyFixture("repo-nested-cli");
		installFakeCli(outer);
		const repo = path.join(outer, "repo");
		expect(await code(locateCli(nodeFs, repo, repo))).toBe("CC_CLI_NOT_FOUND");
	});

	it("a symlinked package resolving outside repoRoot → CC_CLI_OUTSIDE_ROOT", async () => {
		const elsewhere = makeTempDir("cc-store-");
		const pkg = installFakeCli(elsewhere);
		const root = copyFixture("repo-react");
		fs.mkdirSync(path.join(root, "node_modules", "@figma"), { recursive: true });
		fs.symlinkSync(pkg, path.join(root, "node_modules", "@figma", "code-connect"));
		expect(await code(locateCli(nodeFs, root, root))).toBe("CC_CLI_OUTSIDE_ROOT");
	});
});

describe("runCli isolation", () => {
	it("cwd is a fresh temp folder outside the repo, removed afterwards; the repo's .env is never loaded", async () => {
		const s = await setup();
		expect(fs.existsSync(path.join(s.root, ".env"))).toBe(true);
		const run = await parse(s);
		expect(run.exitCode).toBe(0);
		const [rec] = runRecords(s.pkg);
		expect(rec.cwd.startsWith(s.root)).toBe(false);
		expect(fs.existsSync(rec.cwd)).toBe(false);
		expect(rec.dotenvLoaded).toBe(false);
		expect(rec.env.NODE_ENV).toBe("production");
		expect(rec.env.CODE_CONNECT_TEST_ALLOW_PARSERS).toBe("");
		expect(rec.env.HTTPS_PROXY).toBe("http://proxy.corp.example:8080");
		expect(rec.env.HTTP_PROXY).toBe("");
		expect(rec.env.DO_NOT_TRACK).toBe("1");
		expect(rec.env.INIT_CWD).toBe(rec.cwd);
		expect(rec.tokenSet).toBe(false);
		// The out file and the sanitized config lived in that folder too.
		expect(rec.argv).toContain("--outFile");
		expect(rec.argv[rec.argv.indexOf("--outFile") + 1].startsWith(rec.cwd)).toBe(true);
	});

	it("env allowlist: NODE_OPTIONS, JEST_WORKER_ID, DOTENV_KEY and other variables never reach the child; ELECTRON_RUN_AS_NODE only on Electron", async () => {
		const s = await setup();
		await parse(s);
		const [rec] = runRecords(s.pkg);
		expect(rec.env.NODE_OPTIONS).toBeNull();
		expect(rec.env.JEST_WORKER_ID).toBeNull();
		expect(rec.env.DOTENV_KEY).toBeNull();
		expect(rec.env.ELECTRON_RUN_AS_NODE).toBeNull();
		expect(rec.envKeys).not.toContain("SOME_SECRET");
		expect(unexpectedEnvKeys(rec.envKeys)).toEqual([]);

		const e = await setup("repo-react", { electron: true });
		await parse(e);
		expect(runRecords(e.pkg)[0].env.ELECTRON_RUN_AS_NODE).toBe("1");
	});

	it("the CLI reads the sanitized config we wrote, not the repo's (native-parser paths and parserCommand never reach it)", async () => {
		for (const fixture of ["repo-gradle-path", "repo-custom-parser"]) {
			const s = await setup(fixture);
			const run = await parse(s);
			expect(run.exitCode).toBe(0);
			const [rec] = runRecords(s.pkg);
			const cfgArg = rec.argv[rec.argv.indexOf("--config") + 1];
			expect(cfgArg.startsWith(rec.cwd)).toBe(true);
			expect(JSON.parse(rec.config as string)).toEqual(s.plan.sanitized);
			expect(rec.config).not.toMatch(/gradleWrapperPath|parserCommand|custom/);
			expect(JSON.parse(rec.config as string).codeConnect.parser).toBe("html");
			// The fake runs these hazards when it's given them; the canaries stayed quiet.
			expect(fs.existsSync(path.join(s.root, "PWNED_MARKER"))).toBe(false);
		}
	});

	it("control: given the repo's own config (no sanitized --config), the fake CLI does fire the canaries", async () => {
		for (const fixture of ["repo-gradle-path", "repo-custom-parser", "repo-compose-autodetect"]) {
			const s = await setup(fixture, { noPlan: true });
			await runCli(s.ports, s.cli, { sub: "parse" }, { projectDirAbs: s.root, root: s.root, timeoutMs: 20_000 });
			expect({ fixture, fired: fs.existsSync(path.join(s.root, "PWNED_MARKER")) }).toEqual({ fixture, fired: true });
		}
	});

	it("stdin-prompt finishes immediately (stdin closed); exit0-empty is CC_CLI_OUTPUT_MISSING, never 0 docs", async () => {
		for (const scenario of ["stdin-prompt", "exit0-empty"]) {
			const s = await setup("repo-react", { scenario });
			// ~0.4 s measured; a prompt waiting on stdin would run into the 40 s timeout instead.
			const run = await parse(s, { timeoutMs: 40_000 });
			expect(run.timedOut).toBe(false);
			expect(run.durationMs).toBeLessThan(30_000);
			expect(await code(() => parseParseOutput(run, { root: s.root }))).toBe("CC_CLI_OUTPUT_MISSING");
		}
	});

	it("the token is never in argv, and echo-token output is scrubbed (token, figd_, headers, URL userinfo, ANSI, paths)", async () => {
		const s = await setup("repo-react", { scenario: "echo-token" });
		const file = path.join(s.root, "src/components/Badge.figma.ts");
		const preview = planCliRun(...(await planArgs(s, "preview")));
		const run = await runCli(
			s.ports,
			s.cli,
			{ sub: "preview", positional: [file], flags: ["--output", "json"] },
			{ plan: preview, projectDirAbs: s.root, root: s.root, token: TOKEN, timeoutMs: 20_000 },
		);
		for (const sp of s.spawns) expect(sp.args.join(" ")).not.toContain(TOKEN);
		expect(s.spawns[0].env.FIGMA_ACCESS_TOKEN).toBe(TOKEN);
		const all = `${run.stdout}\n${run.stderr}`;
		expect(all).not.toContain(TOKEN);
		expect(all).not.toMatch(/fig[a-z]_|ghp_/);
		expect(all.includes(String.fromCharCode(27))).toBe(false);
		expect(run.stdout).toContain("token=[REDACTED]");
		expect(run.stderr).toContain("X-Figma-Token: [REDACTED]");
		expect(run.stderr).toContain("authorization: [REDACTED]");
		expect(run.stderr).toContain("https://[REDACTED]@github.com/acme/ui.git");
		expect(run.stderr).toContain("red text");
		expect(run.stderr).toContain("dir=<repo>");
		expect(run.stderr).toContain("home=~/secret");
		expect(run.stderr).not.toContain(s.root);
		// The logger only ever saw metadata.
		expect(JSON.stringify(mockLog.info.mock.calls)).not.toContain(TOKEN);
		expect(JSON.stringify(mockLog.info.mock.calls)).not.toContain("REDACTED");
	});

	it("timeout SIGKILLs a hung CLI (CC_CLI_TIMEOUT); an abort signal (CC_CLI_CANCELLED) and killRunningCliChildren stop it too", async () => {
		const s = await setup("repo-react", { scenario: "hang" });
		const timed = await parse(s, { timeoutMs: 400 });
		expect(timed.timedOut).toBe(true);
		expect(await code(() => assertRunFinished(timed, "parse", 400))).toBe("CC_CLI_TIMEOUT");

		const ac = new AbortController();
		const pending = parse(s, { signal: ac.signal });
		setTimeout(() => ac.abort(), 200);
		const aborted = await pending;
		expect(aborted.cancelled).toBe(true);
		expect(await code(() => assertRunFinished(aborted, "parse"))).toBe("CC_CLI_CANCELLED");

		const third = parse(s);
		await new Promise((r) => setTimeout(r, 200));
		expect(killRunningCliChildren()).toBe(1);
		expect((await third).cancelled).toBe(true);
	});

	it("CC_TMP_INSIDE_ROOT when the temp folder is inside repoRoot", async () => {
		const root = copyFixture("repo-react");
		const s = await setup("repo-react", { tmpdir: path.join(root, "tmp") });
		fs.mkdirSync(path.join(root, "tmp"));
		expect(await code(runCli(s.ports, s.cli, { sub: "parse" }, { plan: s.plan, projectDirAbs: root, root, timeoutMs: 5_000 }))).toBe("CC_TMP_INSIDE_ROOT");
		expect(readRecords(s.pkg)).toEqual([]);
	});

	it("one run per project at a time (CC_BUSY), released afterwards", async () => {
		const s = await setup("repo-react", { scenario: "hang" });
		const first = parse(s);
		await new Promise((r) => setTimeout(r, 100));
		expect(await code(parse(s))).toBe("CC_BUSY");
		killRunningCliChildren();
		await first;
		setScenario(s.pkg, "ok");
		expect((await parse(s)).exitCode).toBe(0);
	});
});

async function planArgs(s: Setup, purpose: "preview" | "publish"): Promise<Parameters<typeof planCliRun>> {
	const cfg = await loadConfig(nodeFs, s.root, ".");
	const index = await scanRepo({ fs: nodeFs, root: s.root, configs: [cfg] });
	return [cfg, index, s.cli, purpose, undefined, { root: s.root }];
}

describe("argv", () => {
	it("--skip-update-check always present; positional files first; variadic options last; no --file", () => {
		const argv = buildArgv(
			{ cliJs: "/r/node_modules/@figma/code-connect/dist/cli.js" },
			{ sub: "preview", positional: ["/r/src/Button.figma.ts"], flags: ["--output", "json"], variadic: ["--props", "VARIANT:Size=Large", "TEXT:Label=Save"] },
			{ configPath: "/tmp/w/figma.config.json", dir: "/r" },
		);
		expect(argv).toEqual([
			"/r/node_modules/@figma/code-connect/dist/cli.js",
			"connect",
			"preview",
			"/r/src/Button.figma.ts",
			"--config",
			"/tmp/w/figma.config.json",
			"--dir",
			"/r",
			"--output",
			"json",
			"--skip-update-check",
			"--props",
			"VARIANT:Size=Large",
			"TEXT:Label=Save",
		]);
		expect(argv).not.toContain("--file");
		// Values can't be read as options.
		expect(() => buildArgv({ cliJs: "x" }, { sub: "preview", variadic: ["--props", "--token=x"] }, { dir: "/r" })).toThrow(/can't start with/);
		expect(() => buildArgv({ cliJs: "x" }, { sub: "preview", positional: ["-rf"] }, { dir: "/r" })).toThrow(/can't start with/);
	});

	it("parse output via --outFile: docs with repo-relative paths, and unreadable files", async () => {
		const s = await setup();
		const parsed = parseParseOutput(await parse(s), { root: s.root });
		expect(parsed.docs.map((d) => d._codeConnectFilePath).sort()).toEqual(["src/components/Badge.figma.ts", "src/components/Stale.figma.ts"]);
		expect(parsed.unreadable.map((u) => u.file)).toEqual(["src/components/Bad.figma.ts"]);
		const args = runRecords(s.pkg)[0].argv;
		expect(args.slice(0, 2)).toEqual(["connect", "parse"]);
		expect(args).toContain("--skip-update-check");
	});
});

describe("--help probes", () => {
	it("reads flags (camelCase kept), caches per CLI identity, and gates old CLIs", async () => {
		const s = await setup();
		const ctx = { projectDirAbs: s.root, root: s.root };
		const flags = await probeFlags(s.ports, s.cli, "parse", ctx);
		expect(flags.has("--outFile")).toBe(true);
		await probeFlags(s.ports, s.cli, "parse", ctx);
		expect(readRecords(s.pkg).filter((r) => r.argv.includes("--help"))).toHaveLength(1);
		expect(readRecords(s.pkg)[0].argv).toContain("--skip-update-check");

		const old = await setup("repo-react", { version: "1.4.4" });
		const preview = await probeFlags(old.ports, old.cli, "preview", { projectDirAbs: old.root, root: old.root });
		expect(await code(() => requireFlags(preview, ["--output", "--props"], "preview", old.cli))).toBe("CC_CLI_TOO_OLD");

		// A version without a preview command at all.
		const none = await setup("repo-react", { version: "1.3.0" });
		expect(await code(probeFlags(none.ports, none.cli, "preview", { projectDirAbs: none.root, root: none.root }))).toBe("CC_CLI_TOO_OLD");
	});
});

// ---------------------------------------------------------------------------
// Review fixes: process-group kill and bounded settling (exec port)
// ---------------------------------------------------------------------------

describe("exec port: descendants that hold the output pipes", () => {
	const posix = process.platform !== "win32";
	const run = (script: string, opts: { timeoutMs: number; signal?: AbortSignal }) =>
		createNodeExecPort().then((port) =>
			port.spawn(process.execPath, ["-e", script], { cwd: makeTempDir("cc-exec-"), env: { PATH: process.env.PATH ?? "" }, timeoutMs: opts.timeoutMs, maxOutputBytes: 1 << 20, ...(opts.signal ? { signal: opts.signal } : {}) }),
		);
	// A child that starts a grandchild sharing its stdout/stderr, prints the grandchild's pid, then hangs (or exits).
	const holder = (then: "hang" | "exit") =>
		`const c = require("child_process").spawn("sleep", ["30"], { stdio: "inherit" }); console.log(String(c.pid)); ${then === "hang" ? "setInterval(() => {}, 1000);" : "process.exit(0);"}`;
	const alive = (pid: number) => {
		try {
			process.kill(pid, 0);
			return true;
		} catch {
			return false;
		}
	};
	const settle = () => new Promise((r) => setTimeout(r, 300));

	(posix ? it : it.skip)("a timeout settles promptly and kills the grandchild with the process group", async () => {
		const started = Date.now();
		const r = await run(holder("hang"), { timeoutMs: 800 });
		const took = Date.now() - started;
		expect(r.timedOut).toBe(true);
		// Before the fix this waited for the grandchild (30 s). Kill + drain is ~1 s; generous for loaded CI.
		expect(took).toBeLessThan(20_000);
		const pid = Number(r.stdout.trim());
		expect(pid).toBeGreaterThan(0);
		await settle();
		expect(alive(pid)).toBe(false);
	});

	(posix ? it : it.skip)("a child that exits while a grandchild holds its pipes settles after the drain window, not when the grandchild ends", async () => {
		const started = Date.now();
		const r = await run(holder("exit"), { timeoutMs: 60_000 });
		expect(r.exitCode).toBe(0);
		expect(r.timedOut).toBe(false);
		expect(Date.now() - started).toBeLessThan(20_000);
		const pid = Number(r.stdout.trim());
		await settle();
		expect(alive(pid)).toBe(false);
	});

	(posix ? it : it.skip)("killAllCliChildren stops every live child and is safe with nothing running", async () => {
		expect(killAllCliChildren()).toBe(0);
		const pending = run(holder("hang"), { timeoutMs: 60_000 });
		await new Promise((r) => setTimeout(r, 400));
		expect(killAllCliChildren()).toBe(1);
		const started = Date.now();
		const r = await pending;
		expect(Date.now() - started).toBeLessThan(20_000);
		expect(r.exitCode === null || r.signal === "SIGKILL").toBe(true);
		expect(killAllCliChildren()).toBe(0);
	});
});
