/**
 * figma.config.json loading and the CLI-faithful effective config (spec §4.4).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
	assertApiUrlSafe,
	defaultLabelForFormat,
	discoverConfigs,
	effectiveDocLabel,
	inferLanguageForLabel,
	loadConfig,
	loadConfigs,
} from "../../src/core/codeconnect/config";
import { createInlineFsPort, createNodeFsPort, type FsPort, INLINE_ROOT } from "../../src/core/codeconnect/fs-port";
import { cleanupTempDirs, copyFixture, makeTempDir, writeFiles } from "./helpers";

// Some tests spawn real child processes or read whole fixture repos; under a loaded CI
// machine the default 5 s per test is too tight. Timing assertions inside stay explicit.
jest.setTimeout(60_000);

let nodeFs: FsPort;
beforeAll(async () => {
	nodeFs = await createNodeFsPort();
});
afterEach(() => cleanupTempDirs());

function repo(files: Record<string, string>): string {
	const root = path.join(makeTempDir(), "repo");
	fs.mkdirSync(root);
	writeFiles(root, files);
	return root;
}

const codes = (issues: Array<{ code: string }>) => issues.map((i) => i.code);

/** Wrap a port and record every path it touches. */
function recordingPort(inner: FsPort): { port: FsPort; touched: string[] } {
	const touched: string[] = [];
	const wrap =
		<A extends unknown[], R>(fn: (p: string, ...rest: A) => Promise<R>) =>
		(p: string, ...rest: A) => {
			touched.push(p);
			return fn(p, ...rest);
		};
	const port: FsPort = {
		...inner,
		realpath: wrap(inner.realpath.bind(inner)),
		lstat: wrap(inner.lstat.bind(inner)),
		readdir: wrap(inner.readdir.bind(inner)),
		readText: wrap(inner.readText.bind(inner)),
	};
	return { port, touched };
}

describe("effective parser", () => {
	it("config value; detected react (react dep), html (no react), swift (Package.swift), compose (build.gradle, build.gradle.kts)", async () => {
		const explicit = repo({ "figma.config.json": '{"codeConnect":{"parser":"html","include":["*.ts"]}}', "package.json": '{"dependencies":{"react":"18"}}' });
		expect((await loadConfig(nodeFs, explicit, ".")).effective).toMatchObject({ parser: "html", parserSource: "config" });

		const react = repo({ "package.json": '{"peerDependencies":{"react":"^18"}}' });
		expect((await loadConfig(nodeFs, react, ".")).effective).toMatchObject({ parser: "react", parserSource: "detected" });

		const html = repo({ "package.json": '{"dependencies":{"lit":"3"}}' });
		expect((await loadConfig(nodeFs, html, ".")).effective.parser).toBe("html");

		// The CLI checks truthiness, so an empty version string isn't a dependency.
		const emptyVersion = repo({ "package.json": '{"dependencies":{"react":""}}' });
		expect((await loadConfig(nodeFs, emptyVersion, ".")).effective.parser).toBe("html");

		const swift = repo({ "Package.swift": "// swift" });
		expect((await loadConfig(nodeFs, swift, ".")).effective.parser).toBe("swift");
		const xcode = repo({ "App.xcodeproj/project.pbxproj": "x" });
		expect((await loadConfig(nodeFs, xcode, ".")).effective.parser).toBe("swift");

		const gradle = repo({ "build.gradle": "" });
		expect((await loadConfig(nodeFs, gradle, ".")).effective.parser).toBe("compose");
		const kts = repo({ "build.gradle.kts": "" });
		expect((await loadConfig(nodeFs, kts, ".")).effective.parser).toBe("compose");

		// Walks up from the project: the nearest marker wins.
		const nested = repo({ "package.json": '{"dependencies":{"react":"18"}}', "ios/Package.swift": "", "ios/figma.config.json": "{}" });
		expect((await loadConfig(nodeFs, nested, "ios")).effective.parser).toBe("swift");
		const nestedWeb = repo({ "package.json": '{"dependencies":{"react":"18"}}', "web/src/.keep": "" });
		expect((await loadConfig(nodeFs, nestedWeb, "web")).effective.parser).toBe("react");

		const none = repo({ "src/a.ts": "" });
		expect((await loadConfig(nodeFs, none, ".")).effective).toMatchObject({ parser: null, parserSource: "none" });
	});

	it("detection never reads above repoRoot", async () => {
		const base = makeTempDir();
		writeFiles(base, { "package.json": '{"dependencies":{"react":"18","vue":"3"}}', "build.gradle": "" });
		const root = path.join(base, "repo");
		writeFiles(root, { "src/A.figma.ts": "// url=x" });
		const { port, touched } = recordingPort(nodeFs);
		const cfg = await loadConfig(port, root, ".");
		expect(cfg.effective.parser).toBeNull();
		expect(cfg.effective.label).toBeNull();
		for (const p of touched) {
			expect(p === root || p.startsWith(`${root}${path.sep}`)).toBe(true);
		}
	});

	it("invalid package.json stops detection with a warning", async () => {
		const root = repo({ "package.json": "{ nope" });
		const cfg = await loadConfig(nodeFs, root, ".");
		expect(cfg.effective.parser).toBeNull();
		expect(codes(cfg.issues)).toContain("W_PACKAGE_JSON_INVALID");
	});

	it("refuses an unknown parser and an invalid language", async () => {
		const a = repo({ "figma.config.json": '{"codeConnect":{"parser":"svelte"}}' });
		await expect(loadConfig(nodeFs, a, ".")).rejects.toMatchObject({ code: "CC_CONFIG_INVALID" });
		const b = repo({ "figma.config.json": '{"codeConnect":{"language":"cobol","include":["*.ts"]}}' });
		await expect(loadConfig(nodeFs, b, ".")).rejects.toMatchObject({ code: "CC_CONFIG_INVALID" });
		const c = repo({ "figma.config.json": '{"codeConnect":{"include":"src/**"}}' });
		await expect(loadConfig(nodeFs, c, ".")).rejects.toMatchObject({ code: "CC_CONFIG_INVALID" });
		const d = repo({ "figma.config.json": '{"codeConnect":[]}' });
		await expect(loadConfig(nodeFs, d, ".")).rejects.toMatchObject({ code: "CC_CONFIG_INVALID" });
	});
});

describe("effective include", () => {
	it("config; parser default (**/*.{tsx,jsx} for detected react); parserless default when nothing detected; custom without include → E_CONFIG_CUSTOM_NO_INCLUDE", async () => {
		const fromConfig = await loadConfig(nodeFs, copyFixture("repo-react"), ".");
		expect(fromConfig.effective).toMatchObject({
			include: ["src/**/*.figma.ts"],
			includeSource: "config",
			exclude: ["node_modules/**"],
			parser: "react",
			parserSource: "detected",
		});

		const detected = await loadConfig(nodeFs, copyFixture("repo-react-noinclude"), ".");
		expect(detected.effective).toMatchObject({ include: ["**/*.{tsx,jsx}"], includeSource: "parser-default", parser: "react" });

		const parserless = await loadConfig(nodeFs, repo({ "src/A.figma.ts": "" }), ".");
		expect(parserless.effective.include).toEqual([
			"**/*.figma.ts",
			"**/*.figma.js",
			"**/*.figma.template.ts",
			"**/*.figma.template.js",
			"**/*.figma.batch.json",
		]);
		expect(parserless.effective.includeSource).toBe("parserless-default");
		expect(parserless.effective.exclude).toEqual(["node_modules/**"]);

		const swift = await loadConfig(nodeFs, repo({ "Package.swift": "", "figma.config.json": '{"codeConnect":{"exclude":["Tests/**"]}}' }), ".");
		expect(swift.effective.include).toEqual(["**/*.swift"]);
		expect(swift.effective.exclude).toEqual(["Tests/**", "**/__test__/**"]);

		const custom = await loadConfig(nodeFs, repo({ "figma.config.json": '{"codeConnect":{"parser":"custom","parserCommand":"x"}}' }), ".");
		expect(custom.effective.include).toBeNull();
		expect(codes(custom.issues)).toContain("E_CONFIG_CUSTOM_NO_INCLUDE");
		const customEmpty = await loadConfig(nodeFs, repo({ "figma.config.json": '{"codeConnect":{"parser":"custom","include":[]}}' }), ".");
		expect(customEmpty.effective.include).toBeNull();
		expect(codes(customEmpty.issues)).toContain("E_CONFIG_CUSTOM_NO_INCLUDE");
	});

	it("reports unsupported glob syntax once per config", async () => {
		const cfg = await loadConfig(nodeFs, repo({ "figma.config.json": '{"codeConnect":{"include":["src/@(a|b)/*.figma.ts"]}}' }), ".");
		expect(codes(cfg.issues)).toEqual(["W_GLOB_UNSUPPORTED"]);
	});
});

describe("effective label", () => {
	it("config; Angular for a dependency named angular; Vue; default per format", async () => {
		const fromConfig = await loadConfig(nodeFs, copyFixture("repo-react"), ".");
		expect(fromConfig.effective).toMatchObject({ label: "React", labelSource: "config" });

		const angular = await loadConfig(nodeFs, repo({ "package.json": '{"dependencies":{"angular":"1.8"}}' }), ".");
		expect(angular.effective).toMatchObject({ label: "Angular", labelSource: "detected" });
		// "@angular/core" isn't literally "angular" (CLI behavior).
		const scoped = await loadConfig(nodeFs, repo({ "package.json": '{"dependencies":{"@angular/core":"17"}}' }), ".");
		expect(scoped.effective.label).toBeNull();

		const vue = await loadConfig(nodeFs, repo({ "package.json": '{"devDependencies":{"vue":"3"}}' }), ".");
		expect(vue.effective.label).toBe("Vue");

		// Label detection walks through every package.json up to root.
		const up = repo({ "package.json": '{"dependencies":{"vue":"3"}}', "app/package.json": '{"dependencies":{"x":"1"}}' });
		expect((await loadConfig(nodeFs, up, "app")).effective.label).toBe("Vue");

		const none = await loadConfig(nodeFs, repo({ "package.json": "{}" }), ".");
		expect(none.effective).toMatchObject({ label: null, labelSource: "default" });
		expect(defaultLabelForFormat("template")).toBe("Code");
		expect(defaultLabelForFormat("batch")).toBe("Code");
		expect(defaultLabelForFormat("react-parser")).toBe("React");
		expect(defaultLabelForFormat("html-parser")).toBe("Web Components");
		expect(defaultLabelForFormat("swift")).toBe("SwiftUI");
		expect(defaultLabelForFormat("compose")).toBe("Compose");
		expect(effectiveDocLabel(none, "react-parser")).toBe("React");
		expect(effectiveDocLabel(fromConfig, "react-parser")).toBe("React");
		expect(inferLanguageForLabel("React")).toBe("jsx");
		expect(inferLanguageForLabel("Custom Thing")).toBe("plaintext");
	});
});

describe("config issues", () => {
	it("W_CONFIG_NO_INCLUDE for {codeConnect:{label}}; W_CONFIG_LEGACY for codeConnect.react and codeConnect.swift", async () => {
		const noInclude = await loadConfig(nodeFs, copyFixture("repo-react-noinclude"), ".");
		const issue = noInclude.issues.find((i) => i.code === "W_CONFIG_NO_INCLUDE");
		expect(issue).toMatchObject({ severity: "warning", scope: "config", config: "figma.config.json" });
		expect(issue?.message).toContain('["**/*.{tsx,jsx}"]');
		expect(issue?.message).toContain("detected parser 'react'");

		const noConfig = await loadConfig(nodeFs, repo({ "src/A.figma.ts": "" }), ".");
		expect(noConfig.path).toBeNull();
		expect(codes(noConfig.issues)).toContain("W_CONFIG_NO_INCLUDE");

		const legacyReact = await loadConfig(nodeFs, copyFixture("repo-legacy-config"), ".");
		expect(legacyReact.legacy).toBe(true);
		expect(codes(legacyReact.issues)).toContain("W_CONFIG_LEGACY");
		// include/exclude are read from codeConnect itself for static scanning.
		expect(legacyReact.effective.include).toEqual(["src/**/*.figma.ts"]);
		expect(legacyReact.effective.parser).toBe("react");

		const legacySwift = await loadConfig(nodeFs, repo({ "figma.config.json": '{"codeConnect":{"swift":{"xcodeprojPath":"x"},"include":["*.swift"]}}' }), ".");
		expect(legacySwift.legacy).toBe(true);
		expect(legacySwift.effective.parser).toBe("swift");
		expect(codes(legacySwift.issues)).toContain("W_CONFIG_LEGACY");
	});

	it("invalid JSON carries the parse message", async () => {
		const root = repo({ "figma.config.json": '{ "codeConnect": { "include": [ } }' });
		await expect(loadConfig(nodeFs, root, ".")).rejects.toMatchObject({ code: "CC_CONFIG_INVALID" });
		await expect(loadConfig(nodeFs, root, ".")).rejects.toThrow(/figma\.config\.json isn't valid JSON: .+/);
	});

	it("a non-JSON file named as a config never has its content echoed in the error", async () => {
		const root = repo({ ".pw": "hunter2-s3cret\n", "creds.json": '{\n  "token": ghp_ABCDEFGHIJKLMNOP\n}\n' });
		for (const file of [".pw", "creds.json"]) {
			const err = await loadConfig(nodeFs, root, ".", file).then(
				() => null,
				(e: Error) => e,
			);
			expect(err).toMatchObject({ code: "CC_CONFIG_INVALID" });
			expect(err?.message).not.toMatch(/hunter2|ghp_|ABCDEF/);
		}
		const located = await loadConfig(nodeFs, root, ".", "creds.json").catch((e: Error) => e.message);
		expect(located).toMatch(/line 2, column \d+|unexpected character/);
	});

	it("reads an explicit configPath and refuses one outside root or missing", async () => {
		const root = repo({ "configs/cc.json": '{"codeConnect":{"include":["x/*.figma.ts"],"label":"Vue"}}', "web/.keep": "" });
		const cfg = await loadConfig(nodeFs, root, "web", "configs/cc.json");
		expect(cfg).toMatchObject({ path: "configs/cc.json", projectDir: "web" });
		expect(cfg.effective.label).toBe("Vue");
		await expect(loadConfig(nodeFs, root, ".", "missing.json")).rejects.toMatchObject({ code: "CC_PATH_NOT_FOUND" });
		await expect(loadConfig(nodeFs, root, ".", "../x.json")).rejects.toMatchObject({ code: "CC_PATH_OUTSIDE_ROOT" });
	});

	it("keeps string documentUrlSubstitutions for reporting", async () => {
		const root = repo({ "figma.config.json": '{"codeConnect":{"include":["*.ts"],"documentUrlSubstitutions":{"OLD":"NEW","bad":1}}}' });
		expect((await loadConfig(nodeFs, root, ".")).urlSubstitutions).toEqual({ OLD: "NEW" });
	});
});

describe("assertApiUrlSafe", () => {
	it("accepts absent / exact Figma (± slash), refuses other hosts, http://api.figma.com/v1, https://api.figma.com.evil.example/v1", () => {
		expect(() => assertApiUrlSafe({})).not.toThrow();
		expect(() => assertApiUrlSafe({ apiUrl: "https://api.figma.com/v1" })).not.toThrow();
		expect(() => assertApiUrlSafe({ apiUrl: "https://api.figma.com/v1/" })).not.toThrow();
		for (const bad of [
			"https://evil.example/v1",
			"http://api.figma.com/v1",
			"https://api.figma.com.evil.example/v1",
			"https://api.figma.com/v2",
			"https://api.figma.com/v1/../x",
		]) {
			expect(() => assertApiUrlSafe({ apiUrl: bad })).toThrow(expect.objectContaining({ code: "CC_CONFIG_UNSAFE" }));
		}
		expect(() => assertApiUrlSafe({ apiUrl: 42 as unknown as string })).toThrow(expect.objectContaining({ code: "CC_CONFIG_UNSAFE" }));
		let message = "";
		try {
			assertApiUrlSafe({ apiUrl: "https://user:pw@evil.example/v1?x=1" });
		} catch (e) {
			message = (e as Error).message;
		}
		// Names the origin, never the full URL with credentials.
		expect(message).toContain("https://evil.example");
		expect(message).not.toContain("pw@");
	});

	it("checks a LoadedConfig from the hostile fixture", async () => {
		const cfg = await loadConfig(nodeFs, copyFixture("repo-hostile-apiurl"), ".");
		expect(() => assertApiUrlSafe(cfg)).toThrow(expect.objectContaining({ code: "CC_CONFIG_UNSAFE" }));
	});
});

describe("discoverConfigs", () => {
	it("finds the monorepo configs, skips node_modules, stops at 20", async () => {
		const mono = copyFixture("repo-monorepo");
		writeFiles(mono, {
			"node_modules/pkg/figma.config.json": "{}",
			".hidden/figma.config.json": "{}",
		});
		const found = await discoverConfigs(nodeFs, mono);
		expect(found).toEqual({ paths: ["packages/ios/figma.config.json", "packages/web/figma.config.json"], truncated: false });

		const many: Record<string, string> = { "figma.config.json": "{}" };
		for (let i = 0; i < 25; i++) many[`p${String(i).padStart(2, "0")}/figma.config.json`] = "{}";
		const big = repo(many);
		const capped = await discoverConfigs(nodeFs, big);
		expect(capped.paths).toHaveLength(20);
		expect(capped.paths[0]).toBe("figma.config.json");
		expect(capped.truncated).toBe(true);
	});

	it("loadConfigs auto → one config per project; defaults at root when none", async () => {
		const mono = copyFixture("repo-monorepo");
		const { configs } = await loadConfigs(nodeFs, mono, "auto");
		expect(configs.map((c) => [c.path, c.projectDir, c.effective.label, c.effective.parser])).toEqual([
			["packages/ios/figma.config.json", "packages/ios", "SwiftUI", "swift"],
			["packages/web/figma.config.json", "packages/web", "React", "react"],
		]);
		const none = await loadConfigs(nodeFs, repo({ "src/A.figma.ts": "" }), "auto");
		expect(none.configs.map((c) => [c.path, c.projectDir])).toEqual([[null, "."]]);
		const listed = await loadConfigs(nodeFs, mono, ["packages/web/figma.config.json"]);
		expect(listed.configs.map((c) => c.projectDir)).toEqual(["packages/web"]);
	});

	it("works over the inline port", async () => {
		const port = createInlineFsPort([
			{ path: "package.json", content: '{"dependencies":{"react":"18"}}' },
			{ path: "figma.config.json", content: '{"codeConnect":{"label":"React"}}' },
			{ path: "src/B.figma.ts", content: "// url=x" },
		]);
		const { configs } = await loadConfigs(port, INLINE_ROOT, "auto");
		expect(configs[0]).toMatchObject({ path: "figma.config.json", projectDir: "." });
		expect(configs[0].effective).toMatchObject({ parser: "react", include: ["**/*.{tsx,jsx}"] });
	});
});
