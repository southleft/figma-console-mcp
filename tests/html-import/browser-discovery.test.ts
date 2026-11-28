/**
 * Browser discovery (html.md §4.2.1, §16 browser-discovery.test.ts).
 */
import {
	type DiscoverDeps,
	type DiscoveredBrowser,
	discoverBrowser,
	discoverBrowserCached,
	nodeDiscoverDeps,
	resetBrowserDiscoveryCacheForTests,
} from "../../src/core/html-import/local/browser-discovery";
import { HtmlImportError } from "../../src/core/html-import/errors";

function deps(over: Partial<DiscoverDeps> & { existing?: string[]; onPath?: Record<string, string> }): DiscoverDeps {
	const existing = new Set(over.existing ?? []);
	return {
		platform: over.platform ?? "darwin",
		env: over.env ?? {},
		homedir: over.homedir ?? "/Users/me",
		isExecutable: over.isExecutable ?? ((p) => existing.has(p)),
		which: over.which ?? ((name) => over.onPath?.[name] ?? null),
		...(over.isSnapLauncher ? { isSnapLauncher: over.isSnapLauncher } : {}),
	};
}

function found(r: ReturnType<typeof discoverBrowser>): DiscoveredBrowser {
	if ("error" in r) throw r.error;
	return r;
}

function failed(r: ReturnType<typeof discoverBrowser>): HtmlImportError {
	if (!("error" in r)) throw new Error(`expected an error, got ${r.path}`);
	return r.error;
}

const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const MAC_USER_CHROME = "/Users/me/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const MAC_EDGE = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
const MAC_CHROMIUM_USER = "/Users/me/Applications/Chromium.app/Contents/MacOS/Chromium";
const MAC_CANARY = "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary";

describe("overrides", () => {
	it("uses FIGMA_HTML_IMPORT_BROWSER, then CHROME_PATH, then PUPPETEER_EXECUTABLE_PATH", () => {
		const all = {
			FIGMA_HTML_IMPORT_BROWSER: "/opt/a/chrome",
			CHROME_PATH: "/opt/b/chrome",
			PUPPETEER_EXECUTABLE_PATH: "/opt/c/chrome",
		};
		const existing = ["/opt/a/chrome", "/opt/b/chrome", "/opt/c/chrome", MAC_CHROME];
		expect(found(discoverBrowser(deps({ env: all, existing })))).toEqual({
			path: "/opt/a/chrome",
			source: "env:FIGMA_HTML_IMPORT_BROWSER",
			snap: false,
		});
		expect(found(discoverBrowser(deps({ env: { ...all, FIGMA_HTML_IMPORT_BROWSER: "  " }, existing }))).source).toBe(
			"env:CHROME_PATH",
		);
		expect(found(discoverBrowser(deps({ env: { PUPPETEER_EXECUTABLE_PATH: "/opt/c/chrome" }, existing }))).source).toBe(
			"env:PUPPETEER_EXECUTABLE_PATH",
		);
	});

	it("a broken override is an error naming the variable, with no silent fallback", () => {
		const err = failed(
			discoverBrowser(deps({ env: { CHROME_PATH: "/Users/me/bin/nope" }, existing: [MAC_CHROME] })),
		);
		expect(err.code).toBe("BROWSER_NOT_FOUND");
		expect(err.message).toContain("CHROME_PATH");
		expect(err.message).toContain("~/bin/nope");
		expect(err.message).not.toContain("/Users/me");
	});
});

describe("macOS", () => {
	it("prefers Chrome in /Applications, then ~/Applications", () => {
		expect(found(discoverBrowser(deps({ existing: [MAC_CHROME, MAC_USER_CHROME, MAC_EDGE] }))).path).toBe(MAC_CHROME);
		expect(found(discoverBrowser(deps({ existing: [MAC_USER_CHROME, MAC_EDGE] }))).path).toBe(MAC_USER_CHROME);
	});

	it("falls through Chromium (incl. ~/Applications), Edge, then the Chrome channels", () => {
		expect(found(discoverBrowser(deps({ existing: [MAC_EDGE, MAC_CHROMIUM_USER] }))).path).toBe(MAC_CHROMIUM_USER);
		expect(found(discoverBrowser(deps({ existing: [MAC_CANARY, MAC_EDGE] }))).path).toBe(MAC_EDGE);
		expect(found(discoverBrowser(deps({ existing: [MAC_CANARY] }))).path).toBe(MAC_CANARY);
	});

	it("never reports snap on macOS", () => {
		expect(found(discoverBrowser(deps({ existing: [MAC_CHROME], isSnapLauncher: () => true }))).snap).toBe(false);
	});
});

describe("Linux", () => {
	it("follows PATH order", () => {
		const d = deps({
			platform: "linux",
			onPath: { chromium: "/usr/local/bin/chromium", "brave-browser": "/usr/bin/brave-browser" },
			existing: ["/usr/local/bin/chromium", "/usr/bin/brave-browser"],
		});
		expect(found(discoverBrowser(d))).toEqual({ path: "/usr/local/bin/chromium", source: "PATH:chromium", snap: false });
		const d2 = deps({
			platform: "linux",
			onPath: { "google-chrome-stable": "/usr/bin/google-chrome-stable", chromium: "/usr/bin/chromium" },
			existing: ["/usr/bin/google-chrome-stable", "/usr/bin/chromium"],
		});
		expect(found(discoverBrowser(d2)).path).toBe("/usr/bin/google-chrome-stable");
	});

	it("falls back to fixed paths when PATH has nothing", () => {
		expect(found(discoverBrowser(deps({ platform: "linux", existing: ["/opt/google/chrome/chrome"] })))).toEqual({
			path: "/opt/google/chrome/chrome",
			source: "path",
			snap: false,
		});
	});

	it("puts snaps last, even when PATH finds them first", () => {
		const d = deps({
			platform: "linux",
			onPath: { chromium: "/snap/bin/chromium" },
			existing: ["/snap/bin/chromium", "/usr/bin/microsoft-edge"],
		});
		expect(found(discoverBrowser(d)).path).toBe("/usr/bin/microsoft-edge");
		const onlySnap = deps({ platform: "linux", existing: ["/snap/bin/chromium"] });
		expect(found(discoverBrowser(onlySnap))).toEqual({ path: "/snap/bin/chromium", source: "path", snap: true });
	});

	it("finds the Chrome Beta, Dev (unstable) and Canary channels after the stable browsers", () => {
		const beta = deps({
			platform: "linux",
			onPath: { "google-chrome-beta": "/usr/bin/google-chrome-beta" },
			existing: ["/usr/bin/google-chrome-beta"],
		});
		expect(found(discoverBrowser(beta))).toEqual({ path: "/usr/bin/google-chrome-beta", source: "PATH:google-chrome-beta", snap: false });
		const dev = deps({ platform: "linux", existing: ["/opt/google/chrome-unstable/chrome"] });
		expect(found(discoverBrowser(dev)).path).toBe("/opt/google/chrome-unstable/chrome");
		const canary = deps({ platform: "linux", existing: ["/opt/google/chrome-canary/chrome", "/opt/brave.com/brave/brave"] });
		expect(found(discoverBrowser(canary)).path).toBe("/opt/brave.com/brave/brave");
	});

	it("treats a snap wrapper script as a snap", () => {
		const d = deps({
			platform: "linux",
			onPath: { "chromium-browser": "/usr/bin/chromium-browser" },
			existing: ["/usr/bin/chromium-browser"],
			isSnapLauncher: (p) => p === "/usr/bin/chromium-browser",
		});
		expect(found(discoverBrowser(d))).toMatchObject({ path: "/usr/bin/chromium-browser", snap: true });
	});
});

describe("Windows", () => {
	const env = {
		ProgramFiles: "C:\\Program Files",
		"ProgramFiles(x86)": "C:\\Program Files (x86)",
		LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local",
	};
	it("builds candidates from env (case-insensitive) and prefers Chrome", () => {
		const chromeLocal = "C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe";
		const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
		expect(found(discoverBrowser(deps({ platform: "win32", env, existing: [edge, chromeLocal] }))).path).toBe(chromeLocal);
	});

	it("falls back to Edge", () => {
		const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
		expect(found(discoverBrowser(deps({ platform: "win32", env, existing: [edge] })))).toEqual({
			path: edge,
			source: "path",
			snap: false,
		});
	});

	it("finds Chrome Beta, Dev and Canary (per-user 'Chrome SxS' under LOCALAPPDATA), after Edge", () => {
		const canary = "C:\\Users\\me\\AppData\\Local\\Google\\Chrome SxS\\Application\\chrome.exe";
		const beta = "C:\\Program Files\\Google\\Chrome Beta\\Application\\chrome.exe";
		const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
		expect(found(discoverBrowser(deps({ platform: "win32", env, existing: [canary] }))).path).toBe(canary);
		expect(found(discoverBrowser(deps({ platform: "win32", env, existing: [canary, beta] }))).path).toBe(beta);
		expect(found(discoverBrowser(deps({ platform: "win32", env, existing: [canary, edge] }))).path).toBe(edge);
	});

	it("lists Windows paths when nothing is installed", () => {
		const err = failed(discoverBrowser(deps({ platform: "win32", env })));
		expect(err.hint).toContain("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
	});
});

describe("nothing found", () => {
	it("→ BROWSER_NOT_FOUND listing the first 8 checked paths, home shortened", () => {
		const err = failed(discoverBrowser(deps({})));
		expect(err.code).toBe("BROWSER_NOT_FOUND");
		expect(err.message).toBe(
			"No Chrome, Chromium, Edge or Brave was found. Install Google Chrome, or set FIGMA_HTML_IMPORT_BROWSER to a Chromium-based browser executable.",
		);
		const listed = (err.hint ?? "").replace(/^Checked: /, "").split(", ");
		expect(listed).toHaveLength(8);
		expect(listed[0]).toBe(MAC_CHROME);
		expect(listed[1]).toBe("~/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
		const linux = failed(discoverBrowser(deps({ platform: "linux" })));
		expect(linux.hint).toContain("google-chrome-stable (PATH)");
	});
});

describe("cache", () => {
	afterEach(() => resetBrowserDiscoveryCacheForTests());

	it("caches successes only", () => {
		let installed = false;
		const d = deps({ isExecutable: (p) => installed && p === MAC_CHROME });
		expect("error" in discoverBrowserCached(d)).toBe(true);
		installed = true;
		expect(found(discoverBrowserCached(d)).path).toBe(MAC_CHROME);
		const spy = jest.fn(() => false);
		// Cached path is re-validated; once it disappears discovery runs again.
		expect("error" in discoverBrowserCached({ ...d, isExecutable: spy })).toBe(true);
		expect(spy).toHaveBeenCalled();
	});
});

describe("on this machine", () => {
	it("Node deps run without throwing", () => {
		const result = discoverBrowser(nodeDiscoverDeps({ PATH: process.env.PATH }));
		if ("error" in result) expect(result.error.code).toBe("BROWSER_NOT_FOUND");
		else expect(result.path.length).toBeGreaterThan(0);
	});
});
