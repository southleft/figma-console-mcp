/**
 * figma_get_status and figma_diagnose say which server process answered.
 *
 * Up to ten servers run on one machine and they can be different builds. Status
 * listed the other servers' pids (otherInstances) and nothing about the one
 * answering, so an agent could not tell which process, or which build, a
 * result came from.
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { registerDiagnoseTool, type DiagnoseToolOptions } from "../src/core/diagnose-tool";
import { describeEntry, formatListenAddress, serverIdentity } from "../src/core/server-identity";
import { getServerVersion } from "../src/core/websocket-server";

describe("serverIdentity", () => {
	it("names this process: version, pid, start time, the file it runs and when that was written", () => {
		const id = serverIdentity(getServerVersion(), [{ address: "127.0.0.1", port: 9224 }]);

		expect(id.version).toBe(JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf-8")).version);
		expect(id.pid).toBe(process.pid);
		const started = new Date(id.startedAt).getTime();
		expect(started).toBeLessThanOrEqual(Date.now());
		expect(Date.now() - started).toBeLessThan(process.uptime() * 1000 + 2000);
		const entry = realpathSync(process.argv[1]);
		expect(id.entry).toBe(entry);
		expect(id.builtAt).toBe(statSync(entry).mtime.toISOString());
		expect(id.address).toBe("127.0.0.1:9224");
	});

	it("is the same on every call", async () => {
		const first = serverIdentity("1.0.0");
		await new Promise((r) => setTimeout(r, 15));
		expect(serverIdentity("1.0.0")).toEqual(first);
	});

	it("address is null while no port is bound, and lists every address the bridge listens on", () => {
		expect(serverIdentity("1.0.0").address).toBeNull();
		expect(serverIdentity("1.0.0", [null, undefined]).address).toBeNull();
		expect(serverIdentity("1.0.0", [{ address: "127.0.0.1", port: 9224 }, { address: "::1", port: 9224 }]).address).toBe("127.0.0.1:9224, [::1]:9224");
		expect(formatListenAddress({ address: "::1", port: 9223 })).toBe("[::1]:9223");
	});
});

describe("describeEntry", () => {
	const runIf = process.platform === "win32" ? it.skip : it;
	let dir: string;
	beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "fcm-entry-")); });
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	runIf("resolves the link the server is started through to the build's own file", () => {
		// npx runs node_modules/.bin/figma-console-mcp, a link to dist/local.js
		const file = join(dir, "local.js");
		writeFileSync(file, "");
		const written = new Date("2026-11-30T12:00:00.000Z");
		utimesSync(file, written, written);
		const link = join(dir, "figma-console-mcp");
		symlinkSync(file, link);

		expect(describeEntry(link)).toEqual({ entry: realpathSync(file), builtAt: "2026-11-30T12:00:00.000Z" });
	});

	it("keeps the path when the file cannot be read, and is empty without a path", () => {
		const gone = join(dir, "missing.js");
		expect(describeEntry(gone)).toEqual({ entry: gone, builtAt: null });
		expect(describeEntry(undefined)).toEqual({ entry: null, builtAt: null });
	});
});

describe("figma_diagnose", () => {
	async function report(opts: DiagnoseToolOptions): Promise<string> {
		let handler: any;
		const server: any = { registerTool: (_name: string, _config: any, h: any) => { handler = h; } };
		registerDiagnoseTool(server, opts);
		return JSON.parse((await handler({ verbose: false })).content[0].text).report as string;
	}

	it("says which process answered", async () => {
		const r = await report({
			mode: "local",
			getServerVersion: () => "2.5.1",
			getServerIdentity: () => ({ version: "2.5.1", pid: 4242, startedAt: "2026-12-02T15:32:07.000Z", entry: "/opt/build/dist/local.js", builtAt: "2026-12-02T15:30:11.000Z", address: "127.0.0.1:9224" }),
			getPluginState: () => ({ connected: false, port: 9224 }),
		});
		expect(r).toContain("Server version: 2.5.1");
		expect(r).toContain("Process: pid 4242, started 2026-12-02T15:32:07.000Z, bridge on 127.0.0.1:9224, running /opt/build/dist/local.js (written 2026-12-02T15:30:11.000Z)");
	});

	it("says so when no bridge port is bound", async () => {
		const r = await report({
			mode: "local",
			getServerVersion: () => "2.5.1",
			getServerIdentity: () => ({ version: "2.5.1", pid: 4242, startedAt: "2026-12-02T15:32:07.000Z", entry: null, builtAt: null, address: null }),
		});
		expect(r).toContain("Process: pid 4242, started 2026-12-02T15:32:07.000Z, no bridge port bound");
	});

	it("has no such line in Cloud Mode, where there is no local process to name", async () => {
		const r = await report({ mode: "cloud", getServerVersion: () => "2.5.1", getPluginState: () => null });
		expect(r).not.toContain("Process:");
	});
});

describe("wiring in local.ts (it cannot be imported under jest)", () => {
	const src = readFileSync(join(__dirname, "..", "src", "local.ts"), "utf-8");

	it("figma_get_status returns the block, first, beside mode", () => {
		expect(src).toMatch(/mode: "local",\n[^\n]*\/\/[^\n]*\n\s*server: this\.identity\(\),/);
	});

	it("builds it from the package version and every address the bridge is bound to", () => {
		expect(src).toMatch(/serverIdentity\(\s*getServerVersion\(\),\s*this\.wsServer\?\.isStarted\(\) \? this\.wsServer\.addresses\(\) : \[\],\s*\)/);
	});

	it("figma_diagnose gets the same block", () => {
		expect(src).toContain("getServerIdentity: () => this.identity(),");
	});

	it("figma_diagnose reports the version this process loaded, not the one on disk now", () => {
		// It read package.json again on every call. After a pull or a release bump the
		// "Server version" line named another build than figma_get_status and the
		// `initialize` answer of the same process.
		expect(src).toMatch(/registerDiagnoseTool\(server, \{\s*mode: "local",\s*(?:\/\/[^\n]*\n\s*)*getServerVersion,\s*getBundledPluginVersion,/);
		expect(src).not.toMatch(/getServerVersion: \(\) => \{/);
		// One source for the three: the value read when the module loaded.
		expect(src).toContain("version: getServerVersion(),");
		expect(src).not.toMatch(/readFileSync\(join\(PACKAGE_ROOT, "package\.json"\)/);
	});
});
