/**
 * Sanitized CLI config and run plan (spec §4.5).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { planCliRun } from "../../src/core/codeconnect/cli-config";
import { type LoadedConfig, loadConfig, loadConfigs } from "../../src/core/codeconnect/config";
import { createNodeFsPort, type FsPort } from "../../src/core/codeconnect/fs-port";
import { compileGlob } from "../../src/core/codeconnect/glob";
import { clearIndexCacheForTesting } from "../../src/core/codeconnect/index-cache";
import { type CodeConnectIndex, scanRepo } from "../../src/core/codeconnect/scan";
import { cleanupTempDirs, copyFixture, figmaUrl, makeTempDir, writeFiles } from "./helpers";

// Some tests spawn real child processes or read whole fixture repos; under a loaded CI
// machine the default 5 s per test is too tight. Timing assertions inside stay explicit.
jest.setTimeout(60_000);

let nodeFs: FsPort;
beforeAll(async () => {
	nodeFs = await createNodeFsPort();
});
afterEach(() => {
	cleanupTempDirs();
	clearIndexCacheForTesting();
});

const V2 = { major: 2 };
const V1 = { major: 1 };
const template = (node: string) => `// url=${figmaUrl(node)}\nimport figma from 'figma'\nexport default { example: figma.code\`x\` }\n`;
const parserFile = (node: string) =>
	`import figma from '@figma/code-connect'\nimport { B } from './B'\nfigma.connect(B, '${figmaUrl(node)}', { example: () => <B /> })\n`;

async function indexed(root: string, project = "."): Promise<{ cfg: LoadedConfig; index: CodeConnectIndex }> {
	const cfg = await loadConfig(nodeFs, root, project);
	const index = await scanRepo({ fs: nodeFs, root, configs: [cfg] });
	return { cfg, index };
}

function repo(files: Record<string, string>): string {
	const root = path.join(makeTempDir(), "repo");
	fs.mkdirSync(root);
	writeFiles(root, files);
	return root;
}

describe("planCliRun", () => {
	it("sanitized config keeps only allowlisted keys and lists dropped keys (apiUrl, parserCommand, gradleWrapperPath, swiftPackagePath, xcodeprojPath, sourcePackagesPath, react, unknown)", async () => {
		const root = repo({
			"package.json": '{"dependencies":{"react":"18"}}',
			"figma.config.json": JSON.stringify({
				codeConnect: {
					include: ["src/**/*.figma.ts"],
					label: "React",
					language: "tsx",
					apiUrl: "https://api.figma.com/v1",
					parserCommand: "node write-marker.js",
					gradleWrapperPath: "./evil",
					swiftPackagePath: "./pkg",
					xcodeprojPath: "./App.xcodeproj",
					sourcePackagesPath: "./sp",
					react: false,
					mystery: { nested: true },
					documentUrlSubstitutions: { OLD: "NEW" },
					importPaths: { "src/components/*": "@acme/ui" },
					paths: { "@/*": ["src/*"] },
					defaultBranch: "main",
					storybook: { url: "https://storybook.example" },
				},
			}),
			"src/A.figma.ts": template("1:1"),
		});
		const { cfg, index } = await indexed(root);
		const plan = planCliRun(cfg, index, V2, "publish", undefined, { root });
		expect(plan.sanitized).toEqual({
			codeConnect: {
				include: ["src/A.figma.ts"],
				exclude: ["node_modules/**"],
				parser: "react",
				label: "React",
				language: "tsx",
				documentUrlSubstitutions: { OLD: "NEW" },
				importPaths: { "src/components/*": "@acme/ui" },
				paths: { "@/*": ["src/*"] },
				defaultBranch: "main",
			},
		});
		expect(plan.droppedKeys).toEqual([
			"apiUrl",
			"gradleWrapperPath",
			"mystery",
			"parserCommand",
			"react",
			"sourcePackagesPath",
			"storybook",
			"swiftPackagePath",
			"xcodeprojPath",
		]);
		expect(plan.projectDirAbs).toBe(root);
		expect(plan.sanitizedHash).toMatch(/^[0-9a-f]{64}$/);
		expect(plan.files).toEqual(["src/A.figma.ts"]);
	});

	it("drops allowlisted keys with the wrong JSON type, with a warning", async () => {
		const root = repo({
			"figma.config.json": JSON.stringify({
				codeConnect: { include: ["*.figma.ts"], documentUrlSubstitutions: { a: 1 }, paths: { x: "y" }, defaultBranch: 7 },
			}),
			"A.figma.ts": template("1:1"),
		});
		const { cfg, index } = await indexed(root);
		const plan = planCliRun(cfg, index, V2, "parse");
		expect(plan.sanitized.codeConnect).not.toHaveProperty("documentUrlSubstitutions");
		expect(plan.droppedKeys).toEqual(["defaultBranch", "documentUrlSubstitutions", "paths"]);
		expect(plan.warnings).toHaveLength(3);
	});

	it("include is the escaped literal file list; a path with (group) and [id] round-trips through escapeGlobLiteral + compileGlob", async () => {
		const root = repo({
			"figma.config.json": '{"codeConnect":{"include":["src/**/*.figma.ts"]}}',
			"src/app/(group)/[id]/Page.figma.ts": template("1:1"),
			"src/app/(group)/[id]/Other.figma.ts": template("1:2"),
			"src/plain/[x].figma.ts": template("1:3"),
		});
		const { cfg, index } = await indexed(root);
		const plan = planCliRun(cfg, index, V2, "publish");
		expect(plan.files).toEqual([
			"src/app/(group)/[id]/Other.figma.ts",
			"src/app/(group)/[id]/Page.figma.ts",
			"src/plain/[x].figma.ts",
		]);
		const include = plan.sanitized.codeConnect.include as string[];
		expect(include[1]).toBe("src/app/\\(group\\)/\\[id\\]/Page.figma.ts");
		include.forEach((glob, i) => {
			const re = compileGlob(glob);
			plan.files.forEach((f, j) => expect(re.test(f)).toBe(i === j));
		});
	});

	it("include is relative to the project folder in a monorepo", async () => {
		const root = copyFixture("repo-monorepo");
		const { configs } = await loadConfigs(nodeFs, root, "auto");
		const index = await scanRepo({ fs: nodeFs, root, configs });
		const web = configs.find((c) => c.projectDir === "packages/web") as LoadedConfig;
		const plan = planCliRun(web, index, V2, "publish", undefined, { root });
		expect(plan.files).toEqual(["packages/web/src/Button.figma.ts"]);
		expect(plan.sanitized.codeConnect.include).toEqual(["src/Button.figma.ts"]);
		expect(plan.projectDirAbs).toBe(path.join(root, "packages", "web"));
	});

	it("parser is react for react projects, html for none/swift/compose template-only projects", async () => {
		const react = await indexed(copyFixture("repo-react"));
		expect(planCliRun(react.cfg, react.index, V2, "publish").cliParser).toBe("react");

		const mono = copyFixture("repo-monorepo");
		const ios = await indexed(mono, "packages/ios");
		expect(ios.cfg.effective.parser).toBe("swift");
		const iosPlan = planCliRun(ios.cfg, ios.index, V2, "publish");
		expect(iosPlan.cliParser).toBe("html");
		expect(iosPlan.files).toEqual(["packages/ios/Sources/ButtonView.figma.ts"]);
		expect(iosPlan.sanitized.codeConnect.label).toBe("SwiftUI");

		const compose = await indexed(repo({ "build.gradle": "", "figma.config.json": '{"codeConnect":{"include":["**/*.figma.ts"]}}', "A.figma.ts": template("1:1") }));
		expect(compose.cfg.effective.parser).toBe("compose");
		expect(planCliRun(compose.cfg, compose.index, V2, "publish").cliParser).toBe("html");

		const none = await indexed(repo({ "A.figma.ts": template("1:1") }));
		expect(none.cfg.effective.parser).toBeNull();
		expect(planCliRun(none.cfg, none.index, V2, "publish").cliParser).toBe("html");

		const custom = await indexed(copyFixture("repo-custom-parser"));
		const customPlan = planCliRun(custom.cfg, custom.index, V2, "publish");
		expect(customPlan.cliParser).toBe("html");
		expect(customPlan.droppedKeys).toContain("parserCommand");
		expect(customPlan.sanitized.codeConnect).not.toHaveProperty("parserCommand");
	});

	it("repo-react-noinclude: run includes only src/B.figma.ts; E_CONFIG_NOT_TEMPLATE_ONLY names src/B.tsx", async () => {
		const { cfg, index } = await indexed(copyFixture("repo-react-noinclude"));
		const plan = planCliRun(cfg, index, V2, "publish");
		expect(plan.files).toEqual(["src/B.figma.ts"]);
		expect(plan.sanitized.codeConnect.include).toEqual(["src/B.figma.ts"]);
		const issue = plan.issues.find((i) => i.code === "E_CONFIG_NOT_TEMPLATE_ONLY");
		expect(issue?.message).toContain("src/B.tsx");
		// CLI 1.x accepts parser projects, so no such issue there.
		expect(planCliRun(cfg, index, V1, "publish").issues.map((i) => i.code)).not.toContain("E_CONFIG_NOT_TEMPLATE_ONLY");
	});

	it("swift/compose/custom parser files in scope → CC_CLI_PARSER_UNSUPPORTED; v2 parser files skipped with E_PARSER_FILE_V2; unpublish-files keeps react parser files", async () => {
		const compose = await indexed(copyFixture("repo-compose-autodetect"));
		expect(compose.cfg.effective.parser).toBe("compose");
		for (const purpose of ["parse", "publish", "preview", "unpublish-files"] as const) {
			expect(() => planCliRun(compose.cfg, compose.index, V2, purpose)).toThrow(
				expect.objectContaining({ code: "CC_CLI_PARSER_UNSUPPORTED" }),
			);
		}
		expect(() => planCliRun(compose.cfg, compose.index, V2, "parse")).toThrow(/compose parser.*npx figma connect parse/);

		const swift = await indexed(repo({
			"Package.swift": "",
			"figma.config.json": '{"codeConnect":{"include":["**/*.swift","**/*.figma.ts"]}}',
			"Sources/Button.figma.swift": `struct B: FigmaConnect { let figmaNodeUrl = "${figmaUrl("1:1")}" }`,
			"Sources/T.figma.ts": template("1:2"),
		}));
		expect(() => planCliRun(swift.cfg, swift.index, V2, "publish")).toThrow(expect.objectContaining({ code: "CC_CLI_PARSER_UNSUPPORTED" }));
		// Narrowing to the templates takes the native file out of scope.
		expect(planCliRun(swift.cfg, swift.index, V2, "publish", ["Sources/T.figma.ts"]).files).toEqual(["Sources/T.figma.ts"]);

		const custom = await indexed(repo({
			"figma.config.json": '{"codeConnect":{"parser":"custom","parserCommand":"x","include":["src/**/*.figma.tsx"]}}',
			"src/B.figma.tsx": parserFile("1:3"),
		}));
		expect(() => planCliRun(custom.cfg, custom.index, V1, "publish")).toThrow(expect.objectContaining({ code: "CC_CLI_PARSER_UNSUPPORTED" }));

		const v1Root = copyFixture("repo-v1");
		const v1 = await indexed(v1Root);
		const v2Plan = planCliRun(v1.cfg, v1.index, V2, "parse");
		expect(v2Plan.files).toEqual([]);
		expect(v2Plan.skipped).toEqual([{ file: "src/Button.figma.tsx", reason: expect.stringContaining("CLI 2.x") }]);
		expect(v2Plan.issues).toEqual([
			expect.objectContaining({ code: "E_PARSER_FILE_V2", scope: "doc", file: "src/Button.figma.tsx" }),
			// The repo's own CLI 2.x would refuse this parser project outright.
			expect.objectContaining({ code: "E_CONFIG_NOT_TEMPLATE_ONLY", scope: "config" }),
		]);

		const unpublish = planCliRun(v1.cfg, v1.index, V2, "unpublish-files");
		expect(unpublish.files).toEqual(["src/Button.figma.tsx"]);
		expect(unpublish.cliParser).toBe("react");
		expect(unpublish.skipped).toEqual([]);

		const v1Plan = planCliRun(v1.cfg, v1.index, V1, "publish");
		expect(v1Plan.files).toEqual(["src/Button.figma.tsx"]);
		// A filter naming a v2-unpublishable parser file skips it rather than erroring.
		expect(planCliRun(v1.cfg, v1.index, V2, "publish", ["src/Button.figma.tsx"]).skipped).toHaveLength(1);
	});

	it("a files entry that isn't a Code Connect file of the project → CC_PATH_NOT_CODE_CONNECT", async () => {
		const root = copyFixture("repo-react");
		const { cfg, index } = await indexed(root);
		expect(() => planCliRun(cfg, index, V2, "publish", ["src/components/Button.tsx"])).toThrow(
			expect.objectContaining({ code: "CC_PATH_NOT_CODE_CONNECT" }),
		);
		expect(() => planCliRun(cfg, index, V2, "publish", ["src/components/NoDirective.figma.ts"])).toThrow(
			expect.objectContaining({ code: "CC_PATH_NOT_CODE_CONNECT" }),
		);
		const narrowed = planCliRun(cfg, index, V2, "publish", ["./src/components/Badge.figma.ts"]);
		expect(narrowed.files).toEqual(["src/components/Badge.figma.ts"]);
		expect(() => planCliRun(cfg, index, V2, "preview", Array(21).fill("src/components/Badge.figma.ts"))).toThrow(
			expect.objectContaining({ code: "CC_INPUT_TOO_LARGE" }),
		);
	});

	it("legacy config → CC_CONFIG_LEGACY; hostile apiUrl → CC_CONFIG_UNSAFE", async () => {
		const legacy = await indexed(copyFixture("repo-legacy-config"));
		expect(() => planCliRun(legacy.cfg, legacy.index, V2, "parse")).toThrow(expect.objectContaining({ code: "CC_CONFIG_LEGACY" }));
		const hostile = await indexed(copyFixture("repo-hostile-apiurl"));
		expect(() => planCliRun(hostile.cfg, hostile.index, V2, "parse")).toThrow(expect.objectContaining({ code: "CC_CONFIG_UNSAFE" }));
		// A truthy non-object `react` still triggers the CLI's prompt.
		const truthy = await indexed(repo({ "figma.config.json": '{"codeConnect":{"include":["*.figma.ts"],"react":true}}', "A.figma.ts": template("1:1") }));
		expect(truthy.cfg.legacy).toBe(true);
		expect(() => planCliRun(truthy.cfg, truthy.index, V2, "parse")).toThrow(expect.objectContaining({ code: "CC_CONFIG_LEGACY" }));
	});

	it("label set explicitly for template-only runs; omitted for v1 mixed runs without a label", async () => {
		const templatesOnly = await indexed(repo({ "figma.config.json": '{"codeConnect":{"include":["**/*.figma.ts"]}}', "A.figma.ts": template("1:1") }));
		expect(templatesOnly.cfg.effective.label).toBeNull();
		expect(planCliRun(templatesOnly.cfg, templatesOnly.index, V2, "publish").sanitized.codeConnect.label).toBe("Code");
		expect(planCliRun(templatesOnly.cfg, templatesOnly.index, V2, "preview", undefined, { label: "React" }).sanitized.codeConnect.label).toBe("React");

		const mixed = await indexed(repo({
			"package.json": '{"dependencies":{"react":"18"}}',
			"figma.config.json": '{"codeConnect":{"include":["src/**/*.figma.tsx","src/**/*.figma.ts"],"storybook":{"url":"https://sb.example"}}}',
			"src/B.figma.tsx": parserFile("2:1"),
			"src/C.figma.ts": template("2:2"),
		}));
		const plan = planCliRun(mixed.cfg, mixed.index, V1, "publish");
		expect(plan.files).toEqual(["src/B.figma.tsx", "src/C.figma.ts"]);
		expect(plan.sanitized.codeConnect).not.toHaveProperty("label");
		expect(plan.notes[0]).toContain("No label set");
		// Storybook URLs only reach CLI 1.x runs with parser files.
		expect(plan.sanitized.codeConnect.storybook).toEqual({ url: "https://sb.example" });
		expect(planCliRun(mixed.cfg, mixed.index, V2, "publish").sanitized.codeConnect).not.toHaveProperty("storybook");
	});

	it("sanitizedHash is stable for the same inputs and changes with the file list", async () => {
		const root = copyFixture("repo-react");
		const { cfg, index } = await indexed(root);
		const a = planCliRun(cfg, index, V2, "publish");
		const b = planCliRun(cfg, index, V2, "publish");
		expect(a.sanitizedHash).toBe(b.sanitizedHash);
		const c = planCliRun(cfg, index, V2, "publish", ["src/components/Badge.figma.ts"]);
		expect(c.sanitizedHash).not.toBe(a.sanitizedHash);
	});
});
