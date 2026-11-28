/**
 * Helpers for the tests that run the (fake) Code Connect CLI: installing the
 * fake package into a temp repo, choosing its scenario, reading what it
 * recorded, and a real process port that records every spawn.
 *
 * The fake can't learn a record path or scenario from the env (the server
 * passes only allowlisted variables), so both live next to its package.json.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createNodeExecPort, type ExecHost, type ExecPort } from "../../src/core/codeconnect/exec-port";
import { FIXTURES, makeTempDir } from "./helpers";

/** A figd_-shaped token long enough to be scrubbed exactly. Fake. */
export const TOKEN = `figd_${"FakeT0kenForCcTests".repeat(2)}`;

const FAKE_SRC = path.join(FIXTURES, "fake-cli", "__node_modules__", "@figma", "code-connect");

function copyDir(src: string, dest: string): void {
	fs.mkdirSync(dest, { recursive: true });
	for (const e of fs.readdirSync(src, { withFileTypes: true })) {
		const to = path.join(dest, e.name === "__dist__" ? "dist" : e.name);
		const from = path.join(src, e.name);
		if (e.isDirectory()) copyDir(from, to);
		else if (e.isFile()) fs.copyFileSync(from, to);
	}
}

/** Install the fake CLI at <dir>/node_modules/@figma/code-connect; returns the package folder. */
export function installFakeCli(dir: string, opts: { version?: string; scenario?: string; extra?: Record<string, unknown> } = {}): string {
	const pkg = path.join(dir, "node_modules", "@figma", "code-connect");
	copyDir(FAKE_SRC, pkg);
	if (opts.version) {
		const p = path.join(pkg, "package.json");
		fs.writeFileSync(p, JSON.stringify({ ...JSON.parse(fs.readFileSync(p, "utf8")), version: opts.version }, null, 2));
	}
	if (opts.scenario || opts.extra) setScenario(pkg, opts.scenario ?? "ok", opts.extra);
	return pkg;
}

export function setScenario(pkg: string, scenario: string, extra: Record<string, unknown> = {}): void {
	fs.writeFileSync(path.join(pkg, "fake-scenario.json"), JSON.stringify({ scenario, ...extra }));
}

export interface FakeRecord {
	argv: string[];
	cwd: string;
	dotenvLoaded: boolean;
	tokenSet: boolean;
	env: Record<string, string | null>;
	envKeys: string[];
	config: string | null;
}

export function readRecords(pkg: string): FakeRecord[] {
	const p = path.join(pkg, "records.jsonl");
	if (!fs.existsSync(p)) return [];
	return fs
		.readFileSync(p, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((l) => JSON.parse(l) as FakeRecord);
}

/** Records of real runs (not --help probes). */
export function runRecords(pkg: string): FakeRecord[] {
	return readRecords(pkg).filter((r) => !r.argv.includes("--help"));
}

export interface Spawned {
	cmd: string;
	args: string[];
	env: Record<string, string>;
	cwd: string;
}

/**
 * The real node process port with a host the test controls (home, temp,
 * Electron flag), recording each spawn.
 */
export async function recordingExec(host: Partial<ExecHost> = {}): Promise<{ exec: ExecPort; spawns: Spawned[] }> {
	const base = await createNodeExecPort();
	const spawns: Spawned[] = [];
	const exec: ExecPort = {
		host: { ...base.host, tmpdir: host.tmpdir ?? makeTempDir("cc-tmp-"), homedir: host.homedir ?? "/nonexistent-home-cc", ...host },
		spawn(cmd, args, opts) {
			spawns.push({ cmd, args: [...args], env: { ...opts.env }, cwd: opts.cwd });
			return base.spawn(cmd, args, opts);
		},
	};
	return { exec, spawns };
}

/** A server environment with the hazards a real one may carry. */
export function hostileServerEnv(extra: Record<string, string> = {}): Record<string, string> {
	return {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		HOME: "/nonexistent-home-cc",
		NODE_OPTIONS: "--require /nonexistent/evil.js",
		JEST_WORKER_ID: "7",
		DOTENV_KEY: "dotenv://:key_1234@dotenvx.com/vault/.env.vault?environment=production",
		SOME_SECRET: "should-not-pass",
		HTTPS_PROXY: "http://proxy.corp.example:8080",
		...extra,
	};
}

/** Every key the CLI child may see (the OS may add its own, e.g. __CF_USER_TEXT_ENCODING on macOS). */
export const ALLOWED_ENV_KEYS = new Set([
	"PATH",
	"HOME",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
	"SystemRoot",
	"TMPDIR",
	"TEMP",
	"TMP",
	"LANG",
	"LC_ALL",
	"NODE_EXTRA_CA_CERTS",
	"SSL_CERT_FILE",
	"HTTPS_PROXY",
	"HTTP_PROXY",
	"NO_PROXY",
	"https_proxy",
	"http_proxy",
	"no_proxy",
	"FIGMA_ACCESS_TOKEN",
	"NODE_ENV",
	"CODE_CONNECT_TEST_ALLOW_PARSERS",
	"CODE_CONNECT_MOCK_CREATE_API_RESPONSE",
	"FILE_URL",
	"INIT_CWD",
	"DO_NOT_TRACK",
	"FORCE_COLOR",
	"NO_COLOR",
	"CI",
	"ELECTRON_RUN_AS_NODE",
]);

export function unexpectedEnvKeys(keys: string[]): string[] {
	return keys.filter((k) => !ALLOWED_ENV_KEYS.has(k) && !/^__CF_/.test(k));
}

/** Every file under `dir` whose name is `name` (canary markers). */
export function findFiles(dir: string, name: string): string[] {
	const out: string[] = [];
	const walk = (d: string) => {
		for (const e of fs.readdirSync(d, { withFileTypes: true })) {
			const p = path.join(d, e.name);
			if (e.isDirectory()) walk(p);
			else if (e.name === name) out.push(p);
		}
	};
	if (fs.existsSync(dir)) walk(dir);
	return out;
}
