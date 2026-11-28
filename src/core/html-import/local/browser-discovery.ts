/**
 * Finds a Chromium-based browser for Local Mode capture (spec §4.2.1).
 *
 * Order: explicit env overrides, then the usual install locations per OS. A broken override is an
 * error, never silently skipped, because the person set it on purpose and a silent fallback would
 * capture with a browser they didn't choose. Arc, Opera and Vivaldi are left out (headless and pipe
 * mode are unreliable there).
 *
 * Discovery runs only when the tool is called, never at server startup. Node-only.
 */

import {
	accessSync,
	constants as fsConstants,
	readFileSync,
	realpathSync,
	statSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HtmlImportError } from "../errors.js";

export interface DiscoverDeps {
	platform: NodeJS.Platform;
	env: Record<string, string | undefined>;
	homedir: string;
	isExecutable(p: string): boolean;
	which(name: string): string | null;
	/**
	 * True when launching `p` runs a snap package (directly under /snap/, or a wrapper script such
	 * as Ubuntu's /usr/bin/chromium-browser that execs the snap). Snaps see a private /tmp, so the
	 * profile has to live under the home directory instead.
	 */
	isSnapLauncher?(p: string): boolean;
}

export interface DiscoveredBrowser {
	path: string;
	/** How it was found: "env:FIGMA_HTML_IMPORT_BROWSER", "PATH:chromium", "path". */
	source: string;
	/** Linux snap: create the profile under ~/.cache/figma-console-mcp/html-import/. */
	snap: boolean;
}

export type DiscoverResult = DiscoveredBrowser | { error: HtmlImportError };

export const BROWSER_OVERRIDE_VARS = [
	"FIGMA_HTML_IMPORT_BROWSER",
	"CHROME_PATH",
	"PUPPETEER_EXECUTABLE_PATH",
] as const;

const CHECKED_IN_HINT = 8;

const MAC_APPS = [
	"Google Chrome.app/Contents/MacOS/Google Chrome",
	"Chromium.app/Contents/MacOS/Chromium",
	"Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
	"Brave Browser.app/Contents/MacOS/Brave Browser",
	"Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
	"Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev",
	"Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
];

const LINUX_NAMES = [
	"google-chrome-stable",
	"google-chrome",
	"chromium",
	"chromium-browser",
	"microsoft-edge-stable",
	"microsoft-edge",
	"brave-browser",
	// Pre-release channels last: a stable install wins. "unstable" is Google's Linux name for Dev.
	"google-chrome-beta",
	"google-chrome-unstable",
	"google-chrome-canary",
];

const LINUX_FIXED = [
	...LINUX_NAMES.map((n) => `/usr/bin/${n}`),
	"/opt/google/chrome/chrome",
	"/opt/microsoft/msedge/msedge",
	"/opt/brave.com/brave/brave",
	"/opt/google/chrome-beta/chrome",
	"/opt/google/chrome-unstable/chrome",
	"/opt/google/chrome-canary/chrome",
];

const LINUX_SNAP = "/snap/bin/chromium";

const WINDOWS_SUFFIXES = [
	"Google\\Chrome\\Application\\chrome.exe",
	"Chromium\\Application\\chrome.exe",
	// Ships with Windows 10/11, so it is the reliable fallback.
	"Microsoft\\Edge\\Application\\msedge.exe",
	"BraveSoftware\\Brave-Browser\\Application\\brave.exe",
	// Pre-release channels last. Canary installs per user only, under %LOCALAPPDATA% ("Chrome SxS").
	"Google\\Chrome Beta\\Application\\chrome.exe",
	"Google\\Chrome Dev\\Application\\chrome.exe",
	"Google\\Chrome SxS\\Application\\chrome.exe",
];

/** Windows env names are case-insensitive. */
function envValue(
	env: Record<string, string | undefined>,
	name: string,
): string | undefined {
	const direct = env[name];
	if (direct !== undefined) return direct;
	const lower = name.toLowerCase();
	for (const [key, value] of Object.entries(env)) {
		if (key.toLowerCase() === lower) return value;
	}
	return undefined;
}

function tildify(p: string, homedir: string): string {
	return homedir && p.startsWith(homedir) ? `~${p.slice(homedir.length)}` : p;
}

function notFound(checked: string[], homedir: string): HtmlImportError {
	const listed = checked
		.slice(0, CHECKED_IN_HINT)
		.map((p) => tildify(p, homedir));
	return new HtmlImportError(
		"BROWSER_NOT_FOUND",
		"No Chrome, Chromium, Edge or Brave was found. Install Google Chrome, or set FIGMA_HTML_IMPORT_BROWSER to a Chromium-based browser executable.",
		listed.length ? `Checked: ${listed.join(", ")}` : undefined,
	);
}

interface Candidate {
	path: string;
	source: string;
	label: string;
}

function candidatesFor(deps: DiscoverDeps): Candidate[] {
	const { platform, homedir } = deps;
	if (platform === "darwin") {
		const out: Candidate[] = [];
		for (const app of MAC_APPS) {
			for (const root of [
				"/Applications",
				path.posix.join(homedir, "Applications"),
			]) {
				const p = path.posix.join(root, app);
				out.push({ path: p, source: "path", label: p });
			}
		}
		return out;
	}
	if (platform === "win32") {
		const bases = ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"]
			.map((name) => envValue(deps.env, name))
			.filter((v): v is string => typeof v === "string" && v.trim() !== "");
		const out: Candidate[] = [];
		for (const suffix of WINDOWS_SUFFIXES) {
			for (const base of bases) {
				const p = path.win32.join(base, suffix);
				out.push({ path: p, source: "path", label: p });
			}
		}
		return out;
	}
	// Linux and the other Unixes.
	const out: Candidate[] = [];
	for (const name of LINUX_NAMES) {
		const found = deps.which(name);
		if (found) out.push({ path: found, source: `PATH:${name}`, label: found });
		else
			out.push({ path: "", source: `PATH:${name}`, label: `${name} (PATH)` });
	}
	for (const p of LINUX_FIXED) out.push({ path: p, source: "path", label: p });
	out.push({ path: LINUX_SNAP, source: "path", label: LINUX_SNAP });
	return out;
}

export function discoverBrowser(deps: DiscoverDeps): DiscoverResult {
	for (const name of BROWSER_OVERRIDE_VARS) {
		const value = envValue(deps.env, name)?.trim();
		if (!value) continue;
		if (!deps.isExecutable(value)) {
			return {
				error: new HtmlImportError(
					"BROWSER_NOT_FOUND",
					`${name} is set to ${tildify(value, deps.homedir)}, which doesn't exist or isn't executable. Fix or unset it, or point it to a Chrome, Chromium, Edge or Brave executable.`,
				),
			};
		}
		return {
			path: value,
			source: `env:${name}`,
			snap: deps.isSnapLauncher?.(value) ?? false,
		};
	}

	const checked: string[] = [];
	const seen = new Set<string>();
	// Snaps go last on Linux: their private /tmp needs a profile under ~, and they start slower.
	let firstSnap: DiscoveredBrowser | null = null;
	for (const c of candidatesFor(deps)) {
		checked.push(c.label);
		if (!c.path || seen.has(c.path)) continue;
		seen.add(c.path);
		if (!deps.isExecutable(c.path)) continue;
		const snap =
			deps.platform !== "darwin" &&
			deps.platform !== "win32" &&
			(deps.isSnapLauncher?.(c.path) ?? c.path.startsWith("/snap/"));
		if (!snap) return { path: c.path, source: c.source, snap: false };
		firstSnap ??= { path: c.path, source: c.source, snap: true };
	}
	if (firstSnap) return firstSnap;
	return { error: notFound(checked, deps.homedir) };
}

// ---------------------------------------------------------------------------------------------
// Node implementations of the deps, and the per-process cache
// ---------------------------------------------------------------------------------------------

function isExecutableFile(p: string): boolean {
	try {
		if (!statSync(p).isFile()) return false;
		// Windows has no execute bit; existence of the .exe is what counts.
		if (process.platform !== "win32") accessSync(p, fsConstants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function whichOnPath(
	name: string,
	env: Record<string, string | undefined>,
): string | null {
	const dirs = (envValue(env, "PATH") ?? "")
		.split(path.delimiter)
		.filter(Boolean);
	const exts =
		process.platform === "win32"
			? (envValue(env, "PATHEXT") ?? ".EXE").split(";").filter(Boolean)
			: [""];
	for (const dir of dirs) {
		for (const ext of exts) {
			const p = path.join(dir, name + ext);
			if (isExecutableFile(p)) return p;
		}
	}
	return null;
}

const SNAP_WRAPPER_MAX_BYTES = 16 * 1024;

function isSnapLauncherFile(p: string): boolean {
	try {
		if (realpathSync(p).startsWith("/snap/")) return true;
		if (statSync(p).size > SNAP_WRAPPER_MAX_BYTES) return false;
		const head = readFileSync(p, "utf8");
		return head.startsWith("#!") && /\/snap\/bin\/|\bsnap run\b/.test(head);
	} catch {
		return false;
	}
}

export function nodeDiscoverDeps(
	env: Record<string, string | undefined> = process.env,
): DiscoverDeps {
	return {
		platform: process.platform,
		env,
		homedir: os.homedir(),
		isExecutable: isExecutableFile,
		which: (name) => whichOnPath(name, env),
		isSnapLauncher: isSnapLauncherFile,
	};
}

let cached: DiscoveredBrowser | null = null;

/**
 * Discovery with the result cached per process. Only successes are cached, so a person who installs
 * Chrome after a BROWSER_NOT_FOUND can retry without restarting the server.
 */
export function discoverBrowserCached(
	deps: DiscoverDeps = nodeDiscoverDeps(),
): DiscoverResult {
	if (cached && deps.isExecutable(cached.path)) return cached;
	const result = discoverBrowser(deps);
	cached = "error" in result ? null : result;
	return result;
}

/** Test-only. */
export function resetBrowserDiscoveryCacheForTests(): void {
	cached = null;
}
