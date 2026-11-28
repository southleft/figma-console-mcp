/**
 * Opt-in: the REAL @figma/code-connect CLI (spec §10.2). Skipped unless
 * CC_CLI_PATH points at an installed package folder you installed yourself
 * (this test never downloads it):
 *
 *   CC_CLI_PATH=/path/to/node_modules/@figma/code-connect npx jest tests/codeconnect/real-cli.test.ts
 *
 * `parse` reads files only (no token, no network beyond the CLI's own `git
 * config` read), so this is safe to run anywhere. It checks two things the
 * fake can't: every golden template we emit parses in the real CLI, and the
 * escaped literal include in our sanitized config matches exactly the planned
 * files, also for paths with glob characters like (group) and [id].
 */

jest.mock("../../src/core/logger", () => ({ createChildLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }) }));

import * as fs from "node:fs";
import * as path from "node:path";
import { clearCliStateForTesting, runCli } from "../../src/core/codeconnect/cli";
import { planCliRun } from "../../src/core/codeconnect/cli-config";
import { parseParseOutput } from "../../src/core/codeconnect/cli-output";
import { loadConfig } from "../../src/core/codeconnect/config";
import { createNodeFsPort } from "../../src/core/codeconnect/fs-port";
import { clearIndexCacheForTesting } from "../../src/core/codeconnect/index-cache";
import { scanRepo } from "../../src/core/codeconnect/scan";
import type { CliInfo } from "../../src/core/codeconnect/types";
import { recordingExec } from "./cli-helpers";
import { cleanupTempDirs, FIXTURES, makeTempDir, writeFiles } from "./helpers";

// Some tests spawn real child processes or read whole fixture repos; under a loaded CI
// machine the default 5 s per test is too tight. Timing assertions inside stay explicit.
jest.setTimeout(60_000);

const CLI_PATH = process.env.CC_CLI_PATH;
const maybe = CLI_PATH ? describe : describe.skip;

/** A CliInfo for the external package; locateCli would (rightly) refuse a CLI outside repoRoot. */
function externalCli(): CliInfo {
	const pkgDir = fs.realpathSync(CLI_PATH?.endsWith(".js") ? path.dirname(path.dirname(CLI_PATH)) : (CLI_PATH as string));
	const version = String(JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")).version);
	const [major, minor, patch] = version.split(".").map((n) => Number.parseInt(n, 10));
	return {
		packageDir: pkgDir,
		packageRel: "node_modules/@figma/code-connect",
		cliJs: path.join(pkgDir, "dist", "cli.js"),
		version,
		major,
		minor,
		patch,
		cliId: `external-${version}`,
		supportsTemplates: true,
		parsersAllowed: major === 1,
		hasNoRequireTypes: true,
		hasRequireTypes: true,
	};
}

afterEach(() => {
	clearCliStateForTesting();
	clearIndexCacheForTesting();
	cleanupTempDirs();
});

maybe("real @figma/code-connect CLI (opt-in: CC_CLI_PATH)", () => {
	it("parses every golden template through runCli and the sanitized config: one doc per file, nothing unreadable; escaped paths match exactly", async () => {
		const root = makeTempDir("cc-real-");
		const golden = path.join(FIXTURES, "golden");
		const files: Record<string, string> = {
			"figma.config.json": JSON.stringify({ codeConnect: { include: ["src/**/*.figma.ts"], label: "React" } }),
		};
		for (const f of fs.readdirSync(golden).filter((x) => x.endsWith(".figma.ts"))) files[`src/${f}`] = fs.readFileSync(path.join(golden, f), "utf8");
		const page = (node: string) =>
			`// url=https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=${node}\n// component=Page\nimport figma from 'figma'\nexport default { example: figma.code\`<Page />\` }\n`;
		files["src/app/(group)/[id]/Page.figma.ts"] = page("90-1");
		// [id] unescaped would also match this decoy.
		files["src/app/(group)/i/Page.figma.ts"] = page("90-2");
		writeFiles(root, files);

		const fsPort = await createNodeFsPort();
		const { exec } = await recordingExec();
		const ports = { fs: fsPort, exec, env: { PATH: process.env.PATH ?? "", HOME: exec.host.homedir } };
		const cli = externalCli();
		const cfg = await loadConfig(fsPort, root, ".");
		const index = await scanRepo({ fs: fsPort, root, configs: [cfg] });
		const run = async (filter?: string[]) => {
			const plan = planCliRun(cfg, index, cli, "parse", filter, { root });
			const r = await runCli(ports, cli, { sub: "parse" }, { plan, projectDirAbs: root, root, outFile: true, timeoutMs: 60_000 });
			return { plan, parsed: parseParseOutput(r, { root }) };
		};

		const all = await run();
		expect(all.parsed.unreadable).toEqual([]);
		expect(all.parsed.docs.map((d) => d._codeConnectFilePath).sort()).toEqual(all.plan.files);
		expect(all.plan.files.length).toBeGreaterThanOrEqual(8);

		const one = await run(["src/app/(group)/[id]/Page.figma.ts"]);
		expect(one.parsed.docs.map((d) => d._codeConnectFilePath)).toEqual(["src/app/(group)/[id]/Page.figma.ts"]);
	}, 120_000);
});
