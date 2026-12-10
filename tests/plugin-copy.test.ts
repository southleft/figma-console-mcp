/**
 * The shared plugin folder (~/.figma-console-mcp/plugin).
 *
 * Every server start copied manifest.json, code.js and ui.html into it, so the
 * folder always held the files of whichever server started last, and a server
 * of another build had no way to say that the folder it points people to
 * (pluginPath) no longer installs its own plugin.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { PLUGIN_FILES, describePluginCopyDrift, pluginCopyDrift, syncPluginCopy } from "../src/core/plugin-copy";

let root: string;
let bundle: string; // the plugin files a build ships
let shared: string; // the folder every server writes

const LONG_AGO = new Date("2026-01-01T00:00:00.000Z");
const writeBundle = (dir: string, tag: string) => {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "manifest.json"), `{"name":"Figma Desktop Bridge"}`);
	writeFileSync(join(dir, "code.js"), `// code ${tag}\n`);
	writeFileSync(join(dir, "ui.html"), `<!-- ui ${tag} -->\n`);
};
const age = (dir: string) => {
	for (const file of [...PLUGIN_FILES, ".version"]) utimesSync(join(dir, file), LONG_AGO, LONG_AGO);
};
const mtime = (dir: string, file: string) => statSync(join(dir, file)).mtime.toISOString();

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "fcm-plugin-copy-"));
	bundle = join(root, "build-a", "figma-desktop-bridge");
	shared = join(root, "home", ".figma-console-mcp", "plugin");
	writeBundle(bundle, "A");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("syncPluginCopy", () => {
	it("fills an empty folder with the plugin files and a version marker", () => {
		expect(syncPluginCopy(bundle, shared, "2.5.1")).toEqual(["manifest.json", "code.js", "ui.html"]);
		for (const file of PLUGIN_FILES) expect(readFileSync(join(shared, file), "utf-8")).toBe(readFileSync(join(bundle, file), "utf-8"));
		expect(readFileSync(join(shared, ".version"), "utf-8")).toBe("2.5.1");
	});

	it("writes nothing when the folder already holds this build's files", () => {
		syncPluginCopy(bundle, shared, "2.5.1");
		age(shared);

		// the next server of the same build starts
		expect(syncPluginCopy(bundle, shared, "2.5.1")).toEqual([]);

		for (const file of [...PLUGIN_FILES, ".version"]) expect(mtime(shared, file)).toBe(LONG_AGO.toISOString());
	});

	it("writes only the file that differs", () => {
		syncPluginCopy(bundle, shared, "2.5.1");
		age(shared);
		writeFileSync(join(bundle, "code.js"), "// code A, rebuilt\n");

		expect(syncPluginCopy(bundle, shared, "2.5.1")).toEqual(["code.js"]);

		expect(readFileSync(join(shared, "code.js"), "utf-8")).toBe("// code A, rebuilt\n");
		expect(mtime(shared, "manifest.json")).toBe(LONG_AGO.toISOString());
		expect(mtime(shared, "ui.html")).toBe(LONG_AGO.toISOString());
	});

	it("tells a same-size change from no change", () => {
		syncPluginCopy(bundle, shared);
		writeFileSync(join(bundle, "code.js"), "// code B\n"); // as long as "// code A\n"
		expect(syncPluginCopy(bundle, shared)).toEqual(["code.js"]);
	});

	it("rewrites the version marker only when the version changes", () => {
		syncPluginCopy(bundle, shared, "2.5.1");
		age(shared);
		syncPluginCopy(bundle, shared, "2.5.1");
		expect(mtime(shared, ".version")).toBe(LONG_AGO.toISOString());
		syncPluginCopy(bundle, shared, "2.5.2");
		expect(readFileSync(join(shared, ".version"), "utf-8")).toBe("2.5.2");
	});

	it("skips a file the build does not ship", () => {
		rmSync(join(bundle, "ui.html"));
		expect(syncPluginCopy(bundle, shared)).toEqual(["manifest.json", "code.js"]);
	});
});

describe("pluginCopyDrift", () => {
	it("is empty while the folder holds this server's files", () => {
		syncPluginCopy(bundle, shared);
		expect(pluginCopyDrift(bundle, shared)).toEqual([]);
	});

	it("names the files another build wrote after this server started", () => {
		syncPluginCopy(bundle, shared); // this server starts
		const other = join(root, "build-b", "figma-desktop-bridge");
		writeBundle(other, "B");
		syncPluginCopy(other, shared); // a server of another build starts later

		expect(pluginCopyDrift(bundle, shared)).toEqual(["code.js", "ui.html"]);
		expect(pluginCopyDrift(other, shared)).toEqual([]);
	});

	it("names every file when the folder is missing", () => {
		expect(pluginCopyDrift(bundle, join(root, "nowhere"))).toEqual(["manifest.json", "code.js", "ui.html"]);
	});
});

describe("describePluginCopyDrift", () => {
	it("says nothing when there is no drift", () => {
		expect(describePluginCopyDrift([], "/build/figma-desktop-bridge/manifest.json")).toBeUndefined();
	});

	it("names the files, what importing the folder installs, and where this server's plugin is", () => {
		const text = describePluginCopyDrift(["code.js", "ui.html"], "/build/figma-desktop-bridge/manifest.json")!;
		expect(text).toMatch(/^code\.js, ui\.html in this folder are not what this server ships\./);
		expect(text).toContain("installs that build's plugin");
		expect(text).toContain("This server's plugin: /build/figma-desktop-bridge/manifest.json");
		expect(describePluginCopyDrift(["code.js"], "/m.json")).toMatch(/^code\.js in this folder is not what/);
	});
});

describe("wiring in local.ts (it cannot be imported under jest)", () => {
	const src = readFileSync(join(__dirname, "..", "src", "local.ts"), "utf-8");

	it("startup goes through syncPluginCopy, not an unconditional copy", () => {
		const start = src.indexOf("function setupStablePluginDir(");
		const body = src.slice(start, src.indexOf("\n}\n", start));
		expect(body).toContain("syncPluginCopy(sourcePluginDir, stableDir, version)");
		expect(src).not.toContain("copyFileSync");
	});

	it("figma_get_status reports the drift beside pluginPath", () => {
		expect(src).toMatch(/pluginPath: this\.getPluginPath\(\) \|\| undefined,\n\s*pluginPathWarning: this\.pluginPathWarning\(\),/);
		expect(src).toMatch(/pluginCopyDrift\(this\.bundledPluginDir, dirname\(this\.stablePluginPath\)\)/);
	});
});
