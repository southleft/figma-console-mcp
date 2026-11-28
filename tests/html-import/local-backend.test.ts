/**
 * Local capture backend over a fake Chrome (html.md §4.2.5): discovery → launch → page target →
 * driver, the one-import-at-a-time rule, and teardown on every path.
 */
import { HtmlImportError } from "../../src/core/html-import/errors";
import { LIMITS } from "../../src/core/html-import/limits";
import {
	type ChromeProcess,
	type LaunchChromeOptions,
	type SpawnFn,
	launchChrome,
	liveChromeCountForTests,
} from "../../src/core/html-import/local/chrome-process";
import {
	type LocalBackendDeps,
	closeAllLocalCaptures,
	createLocalCaptureBackend,
	liveLocalSessionCountForTests,
	resetLocalBackendForTests,
} from "../../src/core/html-import/local/local-backend";
import type {
	CaptureOpenOptions,
	CaptureSession,
	DriverOptions,
	PageCdp,
} from "../../src/core/html-import/types";
import { createUrlPolicy } from "../../src/core/html-import/url-policy";
import { WarningCollector } from "../../src/core/html-import/warnings";
import { FakeChild, FakeFs } from "./fake-chrome";

const FAST = { browserCloseMs: 50, exitWaitMs: 50, rmRetryDelayMs: 1 };

function stubSession(page: PageCdp, o: DriverOptions, closeImpl?: () => Promise<void>): CaptureSession {
	const unsupported = async (): Promise<never> => {
		throw new Error("not in this test");
	};
	return {
		browserVersion: o.versionInfo.product,
		emulate: unsupported,
		load: unsupported,
		evaluate: async <T>(expression: string) => (await page.send("Runtime.evaluate", { expression })) as T,
		evaluateInUtility: unsupported,
		waitForNetworkIdle: async () => true,
		dispatch: unsupported,
		getResource: async () => null,
		domSnapshot: async () => null,
		cascadeHints: async () => ({ hints: new Map(), partial: false }),
		crossOriginSheets: async () => [],
		screenshot: async () => new Uint8Array(),
		stats: () => ({ requests: 0, blocked: 0, blockedExamples: [], childTargets: 0 }),
		close: closeImpl ?? (async () => o.extraClose()),
	};
}

interface Rig {
	deps: LocalBackendDeps;
	children: FakeChild[];
	launches: LaunchChromeOptions[];
	chromes: ChromeProcess[];
	driverCalls: Array<{ page: PageCdp; o: DriverOptions }>;
	sweep: jest.Mock;
}

function rig(over: Partial<LocalBackendDeps> = {}, sessionClose?: () => Promise<void>): Rig {
	const children: FakeChild[] = [];
	const launches: LaunchChromeOptions[] = [];
	const chromes: ChromeProcess[] = [];
	const driverCalls: Rig["driverCalls"] = [];
	const sweep = jest.fn(async () => 0);
	const deps: LocalBackendDeps = {
		env: {},
		homedir: "/home/me",
		discover: () => ({ path: "/fake/chrome", source: "path", snap: false }),
		sweep,
		launch: async (o) => {
			launches.push(o);
			const child = new FakeChild();
			children.push(child);
			const chrome = await launchChrome({
				...o,
				spawnFn: (() => child) as unknown as SpawnFn,
				fs: new FakeFs(),
				timings: FAST,
				platform: "darwin",
				isRoot: false,
			});
			chromes.push(chrome);
			return chrome;
		},
		createDriver: (page, o) => {
			driverCalls.push({ page, o });
			return stubSession(page, o, sessionClose);
		},
		...over,
	};
	return { deps, children, launches, chromes, driverCalls, sweep };
}

function openOpts(over: Partial<CaptureOpenOptions> = {}): CaptureOpenOptions {
	return {
		signal: new AbortController().signal,
		mode: "local",
		policy: createUrlPolicy({ mode: "local" }),
		limits: LIMITS.local,
		protectedLocalPorts: [9223, 9224],
		warnings: new WarningCollector(),
		...over,
	};
}

async function openError(p: Promise<unknown>): Promise<HtmlImportError> {
	const err = await p.catch((e: unknown) => e);
	if (!(err instanceof HtmlImportError)) throw new Error(`expected HtmlImportError, got ${String(err)}`);
	return err;
}

beforeEach(() => resetLocalBackendForTests());
afterEach(async () => {
	await closeAllLocalCaptures();
	expect(liveChromeCountForTests()).toBe(0);
	expect(liveLocalSessionCountForTests()).toBe(0);
});

describe("createLocalCaptureBackend", () => {
	it("is a local-chrome backend; checkFile only when FIGMA_HTML_IMPORT_FILE_ROOTS is set", () => {
		expect(createLocalCaptureBackend({ env: {} })).toMatchObject({ kind: "local-chrome" });
		expect(createLocalCaptureBackend({ env: {} }).checkFile).toBeUndefined();
		expect(typeof createLocalCaptureBackend({ env: { FIGMA_HTML_IMPORT_FILE_ROOTS: "/srv/site" } }).checkFile).toBe(
			"function",
		);
	});

	it("answers CAPTURE_UNAVAILABLE without a driver, before launching anything", async () => {
		const r = rig({ createDriver: null });
		const launch = jest.fn();
		const err = await openError(createLocalCaptureBackend({ ...r.deps, launch }).open(openOpts()));
		expect(err.code).toBe("CAPTURE_UNAVAILABLE");
		expect(launch).not.toHaveBeenCalled();
	});
});

describe("open()", () => {
	it("discovers, sweeps once, launches with mode limits, and attaches a page target", async () => {
		const r = rig({ env: { FIGMA_HTML_IMPORT_BROWSER_ARGS: "--lang=fr --remote-debugging-port=1" } });
		const backend = createLocalCaptureBackend(r.deps);
		const opts = openOpts();
		const session = await backend.open(opts);

		expect(r.launches).toHaveLength(1);
		expect(r.launches[0]).toMatchObject({
			executable: "/fake/chrome",
			timeoutMs: LIMITS.local.browserLaunchTimeoutMs,
			maxFrameBytes: LIMITS.local.cdpFrameMaxBytes,
			extraArgs: ["--lang=fr", "--remote-debugging-port=1"],
			warnings: opts.warnings,
		});
		expect(r.launches[0]?.tmpRoot).toBeUndefined();
		expect(opts.warnings?.has("BROWSER_ARG_IGNORED")).toBe(true);
		// Downloads off and browser-wide auto-attach (popup guard) both come before any page exists.
		expect(r.children[0]?.methods()).toEqual([
			"Browser.getVersion",
			"Browser.setDownloadBehavior",
			"Target.setAutoAttach",
			"Target.createTarget",
			"Target.attachToTarget",
		]);
		expect(r.children[0]?.received[1]?.params).toEqual({ behavior: "deny" });
		expect(r.children[0]?.received[1]?.sessionId).toBeUndefined();
		expect(r.children[0]?.received[2]?.params).toEqual({ autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
		expect(r.children[0]?.received[2]?.sessionId).toBeUndefined();
		expect(r.children[0]?.received[3]?.params).toEqual({ url: "about:blank" });
		expect(r.children[0]?.received[4]?.params).toEqual({ targetId: "T4", flatten: true });

		const { o } = r.driverCalls[0] as { o: DriverOptions };
		expect(o).toMatchObject({
			mode: "local",
			backendKind: "local-chrome",
			policy: opts.policy,
			limits: LIMITS.local,
			warnings: opts.warnings,
			protectedLocalPorts: [9223, 9224],
		});
		expect(o.versionInfo.product).toBe("HeadlessChrome/158.0.8127.88");
		expect(session.browserVersion).toBe("HeadlessChrome/158.0.8127.88");

		// The page handle is bound to the attached session.
		await session.evaluate("1", { timeoutMs: 1000 });
		expect(r.children[0]?.received[5]).toMatchObject({ method: "Runtime.evaluate", sessionId: "S-T4" });

		await session.close();
		expect(r.sweep).toHaveBeenCalledTimes(1);
		await (await backend.open(openOpts())).close();
		expect(r.sweep).toHaveBeenCalledTimes(1);
	});

	it("drives the page with CdpPageDriver by default", async () => {
		const r = rig({ createDriver: undefined });
		const session = await createLocalCaptureBackend(r.deps).open(openOpts());
		// The default driver sets the page up lazily: nothing beyond the target until first use.
		expect(r.children[0]?.methods()).toEqual([
			"Browser.getVersion",
			"Browser.setDownloadBehavior",
			"Target.setAutoAttach",
			"Target.createTarget",
			"Target.attachToTarget",
		]);
		await session.emulate({ width: 800, height: 600, deviceScaleFactor: 1, mobile: false, colorScheme: "light", reducedMotion: true, javascript: true });
		const sent = r.children[0]?.received.filter((m) => m.sessionId === "S-T4").map((m) => m.method) ?? [];
		expect(sent).toEqual(expect.arrayContaining(["Page.enable", "Fetch.enable", "Page.setBypassCSP", "Emulation.setDeviceMetricsOverride"]));
		await session.close();
		expect(liveChromeCountForTests()).toBe(0);
	});

	it("uses a home-directory profile root and sweeps it for snap browsers", async () => {
		const r = rig({ discover: () => ({ path: "/snap/bin/chromium", source: "path", snap: true }) });
		const session = await createLocalCaptureBackend(r.deps).open(openOpts());
		expect(r.launches[0]?.tmpRoot).toBe("/home/me/.cache/figma-console-mcp/html-import");
		expect(r.sweep).toHaveBeenCalledWith({ tmpRoot: "/home/me/.cache/figma-console-mcp/html-import" });
		await session.close();
	});

	it("passes discovery errors through and frees the slot", async () => {
		const r = rig({
			discover: () => ({ error: new HtmlImportError("BROWSER_NOT_FOUND", "No Chrome") }),
		});
		const backend = createLocalCaptureBackend(r.deps);
		expect((await openError(backend.open(openOpts()))).code).toBe("BROWSER_NOT_FOUND");
		expect(r.launches).toHaveLength(0);
		expect(liveLocalSessionCountForTests()).toBe(0);
	});

	it("one capture at a time: a second open is BUSY until the first closes", async () => {
		const r = rig();
		const backend = createLocalCaptureBackend(r.deps);
		const first = backend.open(openOpts());
		// Concurrent open, before the first has even launched.
		expect((await openError(backend.open(openOpts()))).code).toBe("BUSY");
		const session = await first;
		expect((await openError(backend.open(openOpts()))).code).toBe("BUSY");
		await session.close();
		await (await backend.open(openOpts())).close();
		expect(r.launches).toHaveLength(2);
	});

	it("closes Chrome when the page target can't be opened", async () => {
		const r = rig();
		const deps: LocalBackendDeps = {
			...r.deps,
			launch: async (o) => {
				const chrome = await (r.deps.launch as NonNullable<LocalBackendDeps["launch"]>)(o);
				const realSend = chrome.connection.send.bind(chrome.connection);
				chrome.connection.send = ((method: string, params?: object, so?: object) =>
					method === "Target.createTarget"
						? Promise.reject(new Error("Target creation failed"))
						: realSend(method, params, so)) as typeof chrome.connection.send;
				return chrome;
			},
		};
		const err = await openError(createLocalCaptureBackend(deps).open(openOpts()));
		expect(err.code).toBe("BROWSER_LAUNCH_FAILED");
		expect(r.chromes[0]?.exited).toBe(true);
		expect(liveLocalSessionCountForTests()).toBe(0);
	});

	it("fails closed when Chrome refuses to turn downloads off: no page is opened and Chrome is closed", async () => {
		const r = rig();
		const deps: LocalBackendDeps = {
			...r.deps,
			launch: async (o) => {
				const chrome = await (r.deps.launch as NonNullable<LocalBackendDeps["launch"]>)(o);
				const realSend = chrome.connection.send.bind(chrome.connection);
				chrome.connection.send = ((method: string, params?: object, so?: object) =>
					method === "Browser.setDownloadBehavior"
						? Promise.reject(new Error("Browser context management is not supported."))
						: realSend(method, params, so)) as typeof chrome.connection.send;
				return chrome;
			},
		};
		const err = await openError(createLocalCaptureBackend(deps).open(openOpts()));
		expect(err.code).toBe("BROWSER_LAUNCH_FAILED");
		expect(err.message).toContain("wouldn't turn downloads off");
		expect(r.chromes[0]?.exited).toBe(true);
		const methods = r.children[0]?.methods() ?? [];
		expect(methods).not.toContain("Target.createTarget");
		expect(methods).not.toContain("Target.setAutoAttach");
		expect(r.driverCalls).toHaveLength(0);
		expect(liveLocalSessionCountForTests()).toBe(0);
	});

	it("abort during open → CANCELLED and Chrome closed", async () => {
		const ac = new AbortController();
		const r = rig();
		const deps: LocalBackendDeps = {
			...r.deps,
			launch: async (o) => {
				const chrome = await (r.deps.launch as NonNullable<LocalBackendDeps["launch"]>)(o);
				ac.abort();
				return chrome;
			},
		};
		const err = await openError(createLocalCaptureBackend(deps).open(openOpts({ signal: ac.signal })));
		expect(err.code).toBe("CANCELLED");
		expect(r.chromes[0]?.exited).toBe(true);
	});

	it("an already-aborted signal launches nothing", async () => {
		const ac = new AbortController();
		ac.abort();
		const r = rig();
		expect((await openError(createLocalCaptureBackend(r.deps).open(openOpts({ signal: ac.signal })))).code).toBe(
			"CANCELLED",
		);
		expect(r.launches).toHaveLength(0);
	});
});

describe("session teardown", () => {
	it("close() closes Chrome even when the driver's close throws, and is idempotent", async () => {
		const driverClose = jest.fn(async () => {
			throw new Error("driver bug");
		});
		const r = rig({}, driverClose);
		const session = await createLocalCaptureBackend(r.deps).open(openOpts());
		await expect(Promise.all([session.close(), session.close()])).resolves.toBeDefined();
		await session.close();
		expect(driverClose).toHaveBeenCalledTimes(1);
		expect(r.chromes[0]?.exited).toBe(true);
		expect(r.children[0]?.methods()).toContain("Browser.close");
		expect(liveLocalSessionCountForTests()).toBe(0);
	});

	it("the driver gets utility pages and can close its page target", async () => {
		const r = rig();
		const session = await createLocalCaptureBackend(r.deps).open(openOpts());
		const { o } = r.driverCalls[0] as { o: DriverOptions };
		const util = await o.openUtilityPage();
		await util.cdp.send("Runtime.evaluate", { expression: "1" });
		await util.close();
		await o.closePageTarget();
		const child = r.children[0] as FakeChild;
		const methods = child.methods();
		expect(methods.filter((m) => m === "Target.createTarget")).toHaveLength(2);
		const closes = child.received.filter((m) => m.method === "Target.closeTarget").map((m) => m.params);
		expect(closes).toEqual([{ targetId: "T6" }, { targetId: "T4" }]);
		expect(child.received.find((m) => m.method === "Runtime.evaluate")?.sessionId).toBe("S-T6");
		// openChild hands back a handle bound to the child session.
		const childPage = o.openChild("CHILD-1");
		await childPage.send("Runtime.runIfWaitingForDebugger");
		expect(child.received[child.received.length - 1]).toMatchObject({ sessionId: "CHILD-1" });
		await session.close();
	});

	it("closes a popup (a page with an opener) while it is paused, resumes every other new target", async () => {
		const r = rig();
		const opts = openOpts();
		const session = await createLocalCaptureBackend(r.deps).open(opts);
		const child = r.children[0] as FakeChild;
		child.emitEvent("Target.attachedToTarget", {
			sessionId: "POP",
			targetInfo: { targetId: "P1", type: "page", openerId: "T4", url: "" },
			waitingForDebugger: true,
		});
		child.emitEvent("Target.attachedToTarget", {
			sessionId: "OWN",
			targetInfo: { targetId: "U1", type: "page", url: "about:blank" },
			waitingForDebugger: true,
		});
		// Our own explicit attach is reported too, not paused: left alone.
		child.emitEvent("Target.attachedToTarget", {
			sessionId: "S-T4",
			targetInfo: { targetId: "T4", type: "page", url: "about:blank" },
			waitingForDebugger: false,
		});
		await new Promise((res) => setTimeout(res, 50));
		expect(child.received.filter((m) => (m.params as { sessionId?: string })?.sessionId === "S-T4")).toEqual([]);
		const pop = child.received.filter((m) => (m.params as { targetId?: string })?.targetId === "P1" || m.sessionId === "POP");
		expect(pop.map((m) => m.method)).toEqual(["Target.closeTarget"]);
		expect(child.received.filter((m) => m.sessionId === "OWN").map((m) => m.method)).toEqual(["Runtime.runIfWaitingForDebugger"]);
		expect(child.received.find((m) => m.method === "Target.detachFromTarget")?.params).toEqual({ sessionId: "OWN" });
		expect(opts.warnings?.has("POPUP_BLOCKED")).toBe(true);
		await session.close();
	});

	it("closeAllLocalCaptures closes live sessions and never throws", async () => {
		const r = rig();
		await createLocalCaptureBackend(r.deps).open(openOpts());
		expect(liveLocalSessionCountForTests()).toBe(1);
		await expect(closeAllLocalCaptures()).resolves.toBeUndefined();
		expect(liveLocalSessionCountForTests()).toBe(0);
		expect(r.chromes[0]?.exited).toBe(true);
		await expect(closeAllLocalCaptures()).resolves.toBeUndefined();
	});
});
