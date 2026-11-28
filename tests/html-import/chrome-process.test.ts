/**
 * Chrome launch and teardown with an injected fake spawn (html.md §4.2.2, §16 chrome-process.test.ts).
 */
import { mkdirSync, mkdtempSync, rmSync, existsSync, symlinkSync, utimesSync, realpathSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type LaunchChromeOptions,
	type SpawnFn,
	buildChromeArgs,
	closeAllChromes,
	launchChrome,
	liveChromeCountForTests,
	parseExtraArgs,
	runExitCleanupForTests,
	sanitizeStderr,
	sweepStaleProfiles,
} from "../../src/core/html-import/local/chrome-process";
import { HtmlImportError } from "../../src/core/html-import/errors";
import { WarningCollector } from "../../src/core/html-import/warnings";
import { FakeChild, type FakeChromeBehavior, FakeFs } from "./fake-chrome";

const FAST = { browserCloseMs: 50, exitWaitMs: 50, rmRetryDelayMs: 1 };

interface Harness {
	child: FakeChild;
	spawn: jest.Mock;
	fs: FakeFs;
	opts: LaunchChromeOptions;
	warnings: WarningCollector;
}

function harness(behavior: Partial<FakeChromeBehavior> = {}, over: Partial<LaunchChromeOptions> = {}): Harness {
	const child = new FakeChild(behavior);
	const spawn = jest.fn(() => child);
	const fs = new FakeFs();
	const warnings = new WarningCollector();
	const opts: LaunchChromeOptions = {
		executable: "/fake/chrome",
		signal: new AbortController().signal,
		timeoutMs: 1000,
		spawnFn: spawn as unknown as SpawnFn,
		tmpRoot: "/tmp/root",
		fs,
		warnings,
		platform: "darwin",
		isRoot: false,
		homedir: "/Users/me",
		execFileFn: jest.fn((_f: string, _a: string[], cb: (e: Error | null) => void) => cb(null)),
		timings: FAST,
		...over,
	};
	return { child, spawn, fs, opts, warnings };
}

async function launchError(p: Promise<unknown>): Promise<HtmlImportError> {
	const err = await p.catch((e: unknown) => e);
	if (!(err instanceof HtmlImportError)) throw new Error(`expected HtmlImportError, got ${String(err)}`);
	return err;
}

afterEach(async () => {
	await closeAllChromes();
	expect(liveChromeCountForTests()).toBe(0);
});

describe("launch arguments and stdio", () => {
	it("starts headless=new over the pipe with a temp profile, stdout never inherited", async () => {
		const h = harness();
		const chrome = await launchChrome(h.opts);
		expect(h.spawn).toHaveBeenCalledTimes(1);
		const [cmd, args, spawnOpts] = h.spawn.mock.calls[0] as unknown as [string, string[], Record<string, unknown>];
		expect(cmd).toBe("/fake/chrome");
		expect(args).toContain("--headless=new");
		expect(args).toContain("--remote-debugging-pipe");
		expect(args).toContain("--password-store=basic");
		expect(args).toContain("--use-mock-keychain");
		expect(args).toContain(`--user-data-dir=${chrome.profileDir}`);
		expect(chrome.profileDir.startsWith(path.join("/tmp/root", "figma-html-import-"))).toBe(true);
		expect(args[args.length - 1]).toBe("about:blank");
		expect(args.some((a) => a.startsWith("--remote-debugging-port"))).toBe(false);
		expect(args).not.toContain("--no-sandbox");
		expect(spawnOpts).toEqual({ stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], windowsHide: true, detached: false });
		expect(chrome.version).toBe("HeadlessChrome/158.0.8127.88");
		expect(chrome.versionInfo.userAgent).toContain("HeadlessChrome");
		expect(chrome.pid).toBe(4242);
		await chrome.close();
	});

	it("adds --no-sandbox only as root on Linux, with a warning", () => {
		const w = new WarningCollector();
		const rootLinux = buildChromeArgs({ profileDir: "/p", platform: "linux", isRoot: true, warnings: w });
		expect(rootLinux).toContain("--no-sandbox");
		expect(rootLinux).toContain("--disable-dev-shm-usage");
		expect(w.has("NO_SANDBOX_ROOT")).toBe(true);
		expect(buildChromeArgs({ profileDir: "/p", platform: "linux", isRoot: false })).not.toContain("--no-sandbox");
		expect(buildChromeArgs({ profileDir: "/p", platform: "darwin", isRoot: true })).not.toContain("--no-sandbox");
		expect(buildChromeArgs({ profileDir: "/p", platform: "win32", isRoot: true })).not.toContain("--disable-dev-shm-usage");
	});

	it("extra args can't override pipe/profile/headless or add --ignore-certificate-errors", () => {
		const w = new WarningCollector();
		const extra = parseExtraArgs(
			"--proxy-server=http://proxy:8080   --remote-debugging-port=9222 --user-data-dir=/home/me/.config/chrome --headless=old --ignore-certificate-errors --IGNORE-CERTIFICATE-ERRORS-SPKI-LIST=abc --remote-debugging-pipe https://example.com --lang=fr",
		);
		const args = buildChromeArgs({ profileDir: "/p", platform: "darwin", isRoot: false, extraArgs: extra, warnings: w });
		expect(args).toContain("--proxy-server=http://proxy:8080");
		expect(args).toContain("--lang=fr");
		expect(args.filter((a) => a.startsWith("--user-data-dir"))).toEqual(["--user-data-dir=/p"]);
		expect(args.filter((a) => a.startsWith("--headless"))).toEqual(["--headless=new"]);
		expect(args.filter((a) => a === "--remote-debugging-pipe")).toHaveLength(1);
		expect(args.some((a) => /remote-debugging-port|ignore-certificate|example\.com|\/home\/me/i.test(a))).toBe(false);
		const warning = w.list().find((x) => x.code === "BROWSER_ARG_IGNORED");
		expect(warning?.count).toBe(7);
		// Examples name the flag only, never its value.
		expect(JSON.stringify(warning)).not.toMatch(/\/home\/me|9222/);
		expect(args[args.length - 1]).toBe("about:blank");
	});

	it("single-dash switches are filtered too (Chromium accepts '-' as a prefix on POSIX), and a bare '--' is dropped", () => {
		const w = new WarningCollector();
		const extra = parseExtraArgs("-remote-debugging-port=9399 -user-data-dir=/tmp/other -ignore-certificate-errors -HEADLESS=old --- -- --lang=fr");
		const args = buildChromeArgs({ profileDir: "/p", platform: "darwin", isRoot: false, extraArgs: extra, warnings: w });
		expect(args.some((a) => /remote-debugging-port|ignore-certificate|\/tmp\/other|headless=old/i.test(a))).toBe(false);
		expect(args.filter((a) => a === "--" || a === "---")).toEqual([]);
		expect(args).toContain("--lang=fr");
		expect(w.list().find((x) => x.code === "BROWSER_ARG_IGNORED")?.count).toBe(6);
	});

	it("extra args can't turn off the sandbox, site isolation or web security, load extensions, open file access or remap hosts", () => {
		const w = new WarningCollector();
		const extra = parseExtraArgs(
			"--no-sandbox --disable-setuid-sandbox -disable-gpu-sandbox --single-process --disable-web-security --disable-site-isolation-trials --allow-running-insecure-content --allow-file-access-from-files --allow-file-access --load-extension=/home/me/ext --disable-extensions-except=/home/me/ext --host-resolver-rules=MAP*:9223 --disable-features=SitePerProcess,isolateorigins,WebUSB --lang=fr",
		);
		const args = buildChromeArgs({ profileDir: "/p", platform: "darwin", isRoot: false, extraArgs: extra, warnings: w });
		expect(
			args.some((a) =>
				/^-+(no-sandbox|disable-setuid-sandbox|disable-gpu-sandbox|single-process|disable-web-security|disable-site-isolation|allow-running-insecure-content|allow-file-access|load-extension|disable-extensions-except|host-resolver-rules)|\/home\/me/i.test(
					a,
				),
			),
		).toBe(false);
		expect(args).toContain("--disable-extensions");
		expect(args).toContain("--lang=fr");
		const disable = args.filter((a) => /^-+disable-features=/.test(a));
		expect(disable).toHaveLength(1);
		const list = (disable[0] as string).split("=")[1]?.split(",") ?? [];
		expect(list).toContain("WebUSB");
		expect(list.some((f) => /siteperprocess|isolateorigins/i.test(f))).toBe(false);
		const warning = w.list().find((x) => x.code === "BROWSER_ARG_IGNORED");
		expect(warning?.count).toBe(14);
		expect(JSON.stringify(warning)).not.toMatch(/\/home\/me|9223/);
	});

	it("a user's --no-sandbox as root on Linux is already in effect, so it isn't reported as ignored", () => {
		const w = new WarningCollector();
		const args = buildChromeArgs({
			profileDir: "/p",
			platform: "linux",
			isRoot: true,
			extraArgs: parseExtraArgs("--no-sandbox"),
			warnings: w,
		});
		expect(args.filter((a) => a === "--no-sandbox")).toHaveLength(1);
		expect(w.has("NO_SANDBOX_ROOT")).toBe(true);
		expect(w.has("BROWSER_ARG_IGNORED")).toBe(false);
	});

	it("a user's --disable-features joins the built-in list (one switch, IsolateSandboxedIframes kept); it can't be enabled", () => {
		const w = new WarningCollector();
		const extra = parseExtraArgs("--disable-features=WebUSB,Translate -disable-features=Foo --enable-features=IsolateSandboxedIframes,Bar");
		const args = buildChromeArgs({ profileDir: "/p", platform: "darwin", isRoot: false, extraArgs: extra, warnings: w });
		const disable = args.filter((a) => /^-+disable-features=/.test(a));
		expect(disable).toHaveLength(1);
		const list = (disable[0] as string).split("=")[1]?.split(",") ?? [];
		expect(list).toEqual(expect.arrayContaining(["IsolateSandboxedIframes", "Translate", "WebUSB", "Foo"]));
		expect(list.filter((f) => f === "Translate")).toHaveLength(1);
		expect(args.filter((a) => /^-+enable-features=/.test(a))).toEqual(["--enable-features=Bar"]);
		expect(w.has("BROWSER_ARG_IGNORED")).toBe(true);
		expect(args[args.length - 1]).toBe("about:blank");
	});

	it("seeds the profile with 'Preload pages' off (speculation-rules prefetch skips Fetch interception)", async () => {
		const written: Array<{ p: string; data: string }> = [];
		const h = harness();
		(h.fs as unknown as { writeFile: (p: string, d: string) => Promise<void> }).writeFile = async (p, data) => {
			written.push({ p, data });
		};
		const chrome = await launchChrome(h.opts);
		expect(written).toHaveLength(1);
		expect(written[0]?.p).toMatch(/[\\/]Default[\\/]Preferences$/);
		expect(JSON.parse(written[0]?.data ?? "{}")).toEqual({ net: { network_prediction_options: 2 } });
		await chrome.close();
	});

	it("caps parsed extra args", () => {
		expect(parseExtraArgs(undefined)).toEqual([]);
		expect(parseExtraArgs(Array.from({ length: 80 }, (_, i) => `--a${i}`).join(" "))).toHaveLength(50);
		expect(parseExtraArgs(`--x=${"y".repeat(900)}`)[0]?.length).toBe(500);
	});
});

describe("launch failures", () => {
	it("handshake timeout kills, removes the profile and includes a sanitized stderr tail", async () => {
		const h = harness(
			{
				respond: false,
				stderr:
					"[1:2:ERROR] could not load https://api.example.com/v1?token=SECRET\n[3:4:ERROR] profile /Users/me/Library/whatever\n",
			},
			{ timeoutMs: 80 },
		);
		const err = await launchError(launchChrome(h.opts));
		expect(err.code).toBe("BROWSER_LAUNCH_FAILED");
		expect(err.message).toBe("Chrome didn't start: it didn't answer within 1s.");
		expect(err.hint).toContain("https://api.example.com");
		expect(err.hint).toContain("~/Library/whatever");
		expect(err.hint).not.toMatch(/SECRET|\/Users\/me/);
		expect(h.child.signals).toContain("SIGKILL");
		expect(h.fs.removed.map((r) => r.path)).toContain(h.fs.created[0]);
		expect(h.child.methods()).not.toContain("Browser.close");
		expect(liveChromeCountForTests()).toBe(0);
	});

	it("exit before ready → BROWSER_LAUNCH_FAILED with the exit code", async () => {
		const h = harness({ respond: false, exitImmediately: 1, stderr: "bad flags\n" });
		const err = await launchError(launchChrome(h.opts));
		expect(err.code).toBe("BROWSER_LAUNCH_FAILED");
		expect(err.message).toBe("Chrome didn't start: it exited before it was ready (code 1).");
		expect(err.hint).toBe("bad flags");
		expect(h.fs.removed.map((r) => r.path)).toContain(h.fs.created[0]);
	});

	it("a spawn error (ENOENT) → BROWSER_LAUNCH_FAILED", async () => {
		const h = harness({ respond: false, spawnError: "ENOENT" });
		// Generous timings: a spawn failure must not wait them out (no "exit" ever comes).
		h.opts.timings = { browserCloseMs: 10_000, exitWaitMs: 10_000, rmRetryDelayMs: 1 };
		const t0 = Date.now();
		const err = await launchError(launchChrome(h.opts));
		// Waiting them out would take ≥ 10 s; measured a few ms.
		expect(Date.now() - t0).toBeLessThan(5_000);
		expect(err.message).toBe("Chrome didn't start: the executable couldn't be started (ENOENT).");
		expect(h.fs.removed).toHaveLength(1);
		expect(h.child.signals).toEqual(["SIGKILL"]);
	});

	it("a throwing spawn removes the profile", async () => {
		const h = harness({}, {
			spawnFn: (() => {
				throw Object.assign(new Error("EACCES"), { code: "EACCES" });
			}) as unknown as SpawnFn,
		});
		const err = await launchError(launchChrome(h.opts));
		expect(err.message).toContain("(EACCES)");
		expect(h.fs.removed.map((r) => r.path)).toEqual(h.fs.created);
	});

	it("a profile folder that can't be created → BROWSER_LAUNCH_FAILED, nothing spawned", async () => {
		const h = harness();
		h.fs.mkdtemp = async () => {
			throw Object.assign(new Error("read-only"), { code: "EROFS" });
		};
		const err = await launchError(launchChrome(h.opts));
		expect(err.code).toBe("BROWSER_LAUNCH_FAILED");
		expect(err.message).toBe("Chrome didn't start: its temporary profile folder couldn't be created (EROFS).");
		expect(h.spawn).not.toHaveBeenCalled();
	});

	it("abort before launch spawns nothing; abort during the handshake cleans up", async () => {
		const pre = new AbortController();
		pre.abort();
		const h1 = harness({}, { signal: pre.signal });
		expect((await launchError(launchChrome(h1.opts))).code).toBe("CANCELLED");
		expect(h1.spawn).not.toHaveBeenCalled();
		expect(h1.fs.created).toHaveLength(0);

		const ac = new AbortController();
		const h2 = harness({ respond: false }, { signal: ac.signal, timeoutMs: 5000 });
		const p = launchChrome(h2.opts);
		setTimeout(() => ac.abort(), 10);
		expect((await launchError(p)).code).toBe("CANCELLED");
		expect(h2.child.signals).toContain("SIGKILL");
		expect(h2.fs.removed.map((r) => r.path)).toContain(h2.fs.created[0]);
	});
});

describe("close()", () => {
	it("graceful: Browser.close, process exits, profile removed with retries; idempotent", async () => {
		const h = harness();
		const chrome = await launchChrome(h.opts);
		await Promise.all([chrome.close(), chrome.close()]);
		await chrome.close();
		expect(h.child.methods().filter((m) => m === "Browser.close")).toHaveLength(1);
		expect(h.child.signals).toEqual([]);
		expect(chrome.exited).toBe(true);
		expect(h.fs.removed).toEqual([
			{ path: chrome.profileDir, opts: { recursive: true, force: true, maxRetries: 5, retryDelay: 1 } },
		]);
		expect(chrome.connection.isClosed).toBe(true);
	});

	it("escalates Browser.close → SIGTERM → SIGKILL", async () => {
		const h = harness({ exitOnBrowserClose: false, ignoreSignals: ["SIGTERM"] });
		const chrome = await launchChrome(h.opts);
		await chrome.close();
		expect(h.child.methods()).toContain("Browser.close");
		expect(h.child.signals).toEqual(["SIGTERM", "SIGKILL"]);
		expect(h.opts.execFileFn).not.toHaveBeenCalled();
		expect(h.fs.removed).toHaveLength(1);
	});

	it("runs taskkill on Windows after SIGKILL", async () => {
		const h = harness({ exitOnBrowserClose: false, ignoreSignals: ["SIGTERM", "SIGKILL"] }, { platform: "win32" });
		const chrome = await launchChrome(h.opts);
		await chrome.close();
		expect(h.opts.execFileFn).toHaveBeenCalledWith("taskkill", ["/pid", "4242", "/T", "/F"], expect.any(Function));
		expect(h.fs.removed).toHaveLength(1);
	});

	it("a profile that can't be removed is a warning, not an error", async () => {
		const h = harness();
		const chrome = await launchChrome(h.opts);
		h.fs.rmError = new Error("EBUSY");
		await expect(chrome.close()).resolves.toBeUndefined();
		expect(h.warnings.has("PROFILE_CLEANUP_FAILED")).toBe(true);
	});

	it("Chrome dying mid-call rejects pending calls with BROWSER_CLOSED", async () => {
		const h = harness();
		const chrome = await launchChrome(h.opts);
		const page = chrome.connection.pageSession("S1");
		// The fake replies to everything, so ask for something it never answers: kill first.
		h.child.exit(null, "SIGSEGV");
		await expect(page.send("Runtime.evaluate", { expression: "1" })).rejects.toMatchObject({ code: "BROWSER_CLOSED" });
		await chrome.close();
		expect(h.fs.removed).toHaveLength(1);
	});

	it("closeAllChromes closes every live process", async () => {
		const a = harness();
		const b = harness();
		const ca = await launchChrome(a.opts);
		const cb = await launchChrome(b.opts);
		expect(liveChromeCountForTests()).toBe(2);
		await closeAllChromes();
		expect(liveChromeCountForTests()).toBe(0);
		expect(ca.exited && cb.exited).toBe(true);
	});

	it("the process exit hook SIGKILLs what is left", async () => {
		const h = harness();
		const chrome = await launchChrome(h.opts);
		runExitCleanupForTests();
		expect(h.child.signals).toEqual(["SIGKILL"]);
		await chrome.close();
	});
});

describe("sanitizeStderr", () => {
	it("removes the home dir and URL queries, keeps the last 600 chars", () => {
		const long = `${"x".repeat(1000)}\nfailed https://a.com/p?token=SECRET at /home/me/.cache/thing\n`;
		const out = sanitizeStderr(long, "/home/me");
		expect(out).not.toMatch(/SECRET|\/home\/me/);
		expect(out).toContain("~/.cache/thing");
		expect(out).toContain("https://a.com at");
		expect(out.length).toBeLessThanOrEqual(601);
		expect(out.startsWith("…")).toBe(true);
	});
});

describe("sweepStaleProfiles", () => {
	it("removes only old figma-html-import-* directories owned by us", async () => {
		const fs = new FakeFs();
		const now = 10_000_000;
		const old = now - 2 * 60 * 60 * 1000;
		fs.entries = {
			"figma-html-import-old": { isDir: true, mtimeMs: old, uid: 501 },
			"figma-html-import-young": { isDir: true, mtimeMs: now - 60_000, uid: 501 },
			"figma-html-import-link": { isDir: false, mtimeMs: old, uid: 501 },
			"figma-html-import-other-user": { isDir: true, mtimeMs: old, uid: 0 },
			"unrelated-old": { isDir: true, mtimeMs: old, uid: 501 },
		};
		const removed = await sweepStaleProfiles({ tmpRoot: "/tmp", now, fs, uid: 501 });
		expect(removed).toBe(1);
		expect(fs.removed.map((r) => r.path)).toEqual([path.join("/tmp", "figma-html-import-old")]);
	});

	it("never removes a live profile and works on a real directory", async () => {
		const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "sweep-test-")));
		try {
			const stale = path.join(root, "figma-html-import-stale");
			const fresh = path.join(root, "figma-html-import-fresh");
			const victim = path.join(root, "victim");
			mkdirSync(stale);
			mkdirSync(fresh);
			mkdirSync(victim);
			symlinkSync(victim, path.join(root, "figma-html-import-symlink"));
			const twoHoursAgo = (Date.now() - 2 * 3600_000) / 1000;
			utimesSync(stale, twoHoursAgo, twoHoursAgo);
			// A live Chrome whose profile is in this root and old.
			const h = harness({}, { tmpRoot: root, fs: undefined });
			const chrome = await launchChrome(h.opts);
			utimesSync(chrome.profileDir, twoHoursAgo, twoHoursAgo);
			const removed = await sweepStaleProfiles({ tmpRoot: root });
			expect(removed).toBe(1);
			expect(existsSync(stale)).toBe(false);
			expect(existsSync(fresh)).toBe(true);
			expect(existsSync(victim)).toBe(true);
			expect(existsSync(chrome.profileDir)).toBe(true);
			await chrome.close();
			expect(existsSync(chrome.profileDir)).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("returns 0 for a missing root", async () => {
		await expect(sweepStaleProfiles({ tmpRoot: "/definitely/not/here" })).resolves.toBe(0);
	});
});
