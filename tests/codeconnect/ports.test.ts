/**
 * FsPort (node + inline) and ExecPort behavior (spec §4.2).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createNodeExecPort, type ExecPort } from "../../src/core/codeconnect/exec-port";
import {
	createInlineFsPort,
	createNodeFsPort,
	type FsPort,
	INLINE_ROOT,
	normalizeInlinePath,
	utf8ByteLength,
} from "../../src/core/codeconnect/fs-port";
import { cleanupTempDirs, makeTempDir, writeFiles } from "./helpers";

// Some tests spawn real child processes or read whole fixture repos; under a loaded CI
// machine the default 5 s per test is too tight. Timing assertions inside stay explicit.
jest.setTimeout(60_000);

let nodeFs: FsPort;
let exec: ExecPort;
beforeAll(async () => {
	nodeFs = await createNodeFsPort();
	exec = await createNodeExecPort();
});
afterEach(() => cleanupTempDirs());

describe("inline port", () => {
	it("normalizes paths and exposes a read-only tree under INLINE_ROOT", async () => {
		const port = createInlineFsPort([
			{ path: "./src/B.figma.ts", content: "b" },
			{ path: "src\\A.figma.ts", content: "a" },
			{ path: "figma.config.json", content: "{}" },
		]);
		expect(port.kind).toBe("inline");
		expect(await port.readdir(INLINE_ROOT)).toEqual([
			{ name: "figma.config.json", type: "file" },
			{ name: "src", type: "dir" },
		]);
		expect(await port.readdir(`${INLINE_ROOT}/src`)).toEqual([
			{ name: "A.figma.ts", type: "file" },
			{ name: "B.figma.ts", type: "file" },
		]);
		expect(await port.readText(`${INLINE_ROOT}/src/A.figma.ts`, 10)).toBe("a");
		expect(await port.lstat(`${INLINE_ROOT}/missing`)).toBeNull();
		expect(await port.lstat(`${INLINE_ROOT}/src`)).toMatchObject({ isDirectory: true, isFile: false });
		expect(await port.realpath(`${INLINE_ROOT}/src/../src/A.figma.ts`)).toBe(`${INLINE_ROOT}/src/A.figma.ts`);
		await expect(port.realpath(`${INLINE_ROOT}/nope`)).rejects.toMatchObject({ code: "ENOENT" });
		await expect(port.readText(`${INLINE_ROOT}/src/A.figma.ts`, 0)).rejects.toMatchObject({ code: "CC_INPUT_TOO_LARGE" });
		for (const write of [
			() => port.writeExclusive(`${INLINE_ROOT}/x`, "", 0o644),
			() => port.writeAtomic(`${INLINE_ROOT}/x`, "", 0o644),
			() => port.mkdirp(`${INLINE_ROOT}/x`),
			() => port.mkdtemp("x"),
			() => port.rmTree(INLINE_ROOT),
		]) {
			await expect(write()).rejects.toMatchObject({ code: "CC_LOCAL_ONLY" });
		}
	});

	it("rejects paths outside the repo and enforces the inline caps", () => {
		expect(normalizeInlinePath("a/./b/../c.ts")).toBe("a/c.ts");
		for (const bad of ["/abs.ts", "C:\\x.ts", "../up.ts", "a/../../up.ts", ".", "x\0y"]) {
			expect(() => normalizeInlinePath(bad)).toThrow(expect.objectContaining({ code: "CC_PATH_OUTSIDE_ROOT" }));
		}
		expect(() => normalizeInlinePath("a".repeat(513))).toThrow(expect.objectContaining({ code: "CC_INPUT_TOO_LARGE" }));
		const tooMany = Array.from({ length: 301 }, (_, i) => ({ path: `f${i}.ts`, content: "" }));
		expect(() => createInlineFsPort(tooMany)).toThrow(expect.objectContaining({ code: "CC_INPUT_TOO_LARGE" }));
		expect(() => createInlineFsPort([{ path: "big.ts", content: "x".repeat(256 * 1024 + 1) }])).toThrow(
			expect.objectContaining({ code: "CC_INPUT_TOO_LARGE" }),
		);
		const total = Array.from({ length: 17 }, (_, i) => ({ path: `f${i}.ts`, content: "x".repeat(250 * 1024) }));
		expect(() => createInlineFsPort(total)).toThrow(expect.objectContaining({ code: "CC_INPUT_TOO_LARGE" }));
		expect(() => createInlineFsPort([{ path: "a", content: "" }, { path: "a/b.ts", content: "" }])).toThrow(
			expect.objectContaining({ code: "CC_CONFIG_INVALID" }),
		);
	});

	it("counts UTF-8 bytes, not UTF-16 units", () => {
		expect(utf8ByteLength("abc")).toBe(3);
		expect(utf8ByteLength("é")).toBe(2);
		expect(utf8ByteLength("€")).toBe(3);
		expect(utf8ByteLength("\u{1F600}")).toBe(4);
	});
});

describe("node port", () => {
	it("reads within caps, lists entry types and reports missing paths as null", async () => {
		const dir = makeTempDir();
		writeFiles(dir, { "a.txt": "hello", "sub/b.txt": "b" });
		fs.symlinkSync(path.join(dir, "a.txt"), path.join(dir, "link"));
		expect(await nodeFs.readText(path.join(dir, "a.txt"), 5)).toBe("hello");
		await expect(nodeFs.readText(path.join(dir, "a.txt"), 4)).rejects.toMatchObject({ code: "CC_INPUT_TOO_LARGE" });
		await expect(nodeFs.readText(path.join(dir, "sub"), 10)).rejects.toThrow();
		expect(await nodeFs.lstat(path.join(dir, "missing"))).toBeNull();
		expect(await nodeFs.lstat(path.join(dir, "a.txt", "child"))).toBeNull();
		expect((await nodeFs.lstat(path.join(dir, "link")))?.isSymbolicLink).toBe(true);
		const entries = (await nodeFs.readdir(dir)).sort((x, y) => x.name.localeCompare(y.name));
		expect(entries).toEqual([
			{ name: "a.txt", type: "file" },
			{ name: "link", type: "symlink" },
			{ name: "sub", type: "dir" },
		]);
		expect(await nodeFs.writeExclusive(path.join(dir, "a.txt"), "x", 0o644)).toBe("exists");
		expect(fs.readFileSync(path.join(dir, "a.txt"), "utf8")).toBe("hello");
	});

	it("mkdtemp creates a private folder; rmTree removes only folders it created", async () => {
		const parent = makeTempDir();
		const work = await nodeFs.mkdtemp(path.join(parent, "figma-cc-"));
		expect(fs.statSync(work).mode & 0o777).toBe(0o700);
		fs.writeFileSync(path.join(work, "x"), "x");
		await nodeFs.rmTree(work);
		expect(fs.existsSync(work)).toBe(false);
		const foreign = path.join(parent, "keep");
		fs.mkdirSync(foreign);
		await expect(nodeFs.rmTree(foreign)).rejects.toMatchObject({ code: "CC_INTERNAL" });
		expect(fs.existsSync(foreign)).toBe(true);
	});
});

describe("exec port", () => {
	const node = (script: string, opts: Partial<Parameters<ExecPort["spawn"]>[2]> = {}) =>
		exec.spawn(process.execPath, ["-e", script], {
			cwd: makeTempDir(),
			env: {},
			timeoutMs: 10_000,
			maxOutputBytes: 1024 * 1024,
			...opts,
		});

	it("reports the host", () => {
		expect(exec.host.execPath).toBe(process.execPath);
		expect(exec.host.platform).toBe(process.platform);
		expect(exec.host.isElectron).toBe(false);
		expect(path.isAbsolute(exec.host.tmpdir)).toBe(true);
	});

	it("runs without a shell, with exactly the given env and cwd, and stdin closed", async () => {
		process.env.CC_TEST_PARENT_ONLY = "leak";
		try {
			const cwd = makeTempDir();
			const r = await node(
				"let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{console.log(JSON.stringify({env:process.env.ONLY_THIS,leak:process.env.CC_TEST_PARENT_ONLY??null,cwd:process.cwd(),stdin:s}));console.error('to-stderr')})",
				{ cwd, env: { ONLY_THIS: "yes" } },
			);
			expect(r.exitCode).toBe(0);
			expect(JSON.parse(r.stdout)).toEqual({ env: "yes", leak: null, cwd: fs.realpathSync(cwd), stdin: "" });
			expect(r.stderr.trim()).toBe("to-stderr");
			expect(r.timedOut || r.cancelled || r.overflow).toBe(false);
		} finally {
			delete process.env.CC_TEST_PARENT_ONLY;
		}
		// Shell metacharacters are plain argv.
		const r2 = await exec.spawn(process.execPath, ["-e", "console.log(process.argv[1])", "$(echo pwned); ls"], {
			cwd: makeTempDir(),
			env: {},
			timeoutMs: 10_000,
			maxOutputBytes: 1024,
		});
		expect(r2.stdout.trim()).toBe("$(echo pwned); ls");
	});

	it("kills on timeout, abort and output overflow", async () => {
		const t = await node("setInterval(()=>{},1000)", { timeoutMs: 300 });
		expect(t).toMatchObject({ timedOut: true, signal: "SIGKILL", exitCode: null });

		const controller = new AbortController();
		setTimeout(() => controller.abort(), 200);
		const a = await node("setInterval(()=>{},1000)", { signal: controller.signal });
		expect(a).toMatchObject({ cancelled: true, signal: "SIGKILL" });

		const pre = new AbortController();
		pre.abort();
		const p = await node("console.log('never')", { signal: pre.signal });
		expect(p).toMatchObject({ cancelled: true, exitCode: null, stdout: "" });

		const o = await node("process.stdout.write('x'.repeat(200000)); setInterval(()=>{},1000)", { maxOutputBytes: 1024 });
		expect(o.overflow).toBe(true);
		expect(o.stdout.length).toBeLessThanOrEqual(1024);
	});

	it("reports a missing command as spawnError", async () => {
		const r = await exec.spawn(path.join(makeTempDir(), "no-such-binary"), [], {
			cwd: makeTempDir(),
			env: {},
			timeoutMs: 5_000,
			maxOutputBytes: 1024,
		});
		expect(r.spawnError).toBe("ENOENT");
		expect(r.exitCode).toBeNull();
	});
});
