/**
 * Locating the repo's @figma/code-connect (spec §5.1): bounded by repoRoot,
 * realpath containment, package identity, version gates. Locating reads files
 * only; the fake cli.js would leave a marker if anything ran it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { locateCli } from "../../src/core/codeconnect/cli-locate";
import { createNodeFsPort, type FsPort } from "../../src/core/codeconnect/fs-port";
import { cleanupTempDirs, makeTempDir, writeFiles } from "./helpers";

// Some tests spawn real child processes or read whole fixture repos; under a loaded CI
// machine the default 5 s per test is too tight. Timing assertions inside stay explicit.
jest.setTimeout(60_000);

let nodeFs: FsPort;
beforeAll(async () => {
	nodeFs = await createNodeFsPort();
});
afterEach(() => cleanupTempDirs());

function cliFiles(
	prefix: string,
	opts: { name?: string; version?: string; types?: boolean; requireTypes?: boolean; marker?: string } = {},
): Record<string, string> {
	const dir = `${prefix}node_modules/@figma/code-connect`;
	return {
		[`${dir}/package.json`]: JSON.stringify({ name: opts.name ?? "@figma/code-connect", version: opts.version ?? "2.1.1" }),
		[`${dir}/dist/cli.js`]: opts.marker ? `require("fs").writeFileSync(${JSON.stringify(opts.marker)}, "ran");\n` : "\n",
		...(opts.types === false ? {} : { [`${dir}/figma-types-no-require.d.ts`]: "export {};\n" }),
		...(opts.requireTypes ? { [`${dir}/figma-types.d.ts`]: "declare function require(module: string): any;\n" } : {}),
	};
}

async function code(p: Promise<unknown>): Promise<string> {
	try {
		await p;
		return "ok";
	} catch (e) {
		return (e as { code?: string }).code ?? String(e);
	}
}

describe("locateCli", () => {
	it("walks up from the project to a hoisted node_modules inside repoRoot, and never runs the CLI", async () => {
		const root = makeTempDir("cc-loc-");
		const marker = path.join(root, "MARKER");
		writeFiles(root, { ...cliFiles("", { marker }), "packages/web/package.json": "{}" });
		const cli = await locateCli(nodeFs, path.join(root, "packages", "web"), root);
		expect(cli).toMatchObject({
			packageRel: "node_modules/@figma/code-connect",
			version: "2.1.1",
			major: 2,
			supportsTemplates: true,
			parsersAllowed: false,
			hasNoRequireTypes: true,
		});
		expect(cli.cliJs).toBe(fs.realpathSync(path.join(root, "node_modules/@figma/code-connect/dist/cli.js")));
		expect(cli.cliId).toMatch(/^[0-9a-f]{64}$/);
		expect(fs.existsSync(marker)).toBe(false);
	});

	it("a CLI only in the parent of repoRoot isn't found", async () => {
		const outer = makeTempDir("cc-loc-");
		writeFiles(outer, { ...cliFiles(""), "repo/package.json": "{}" });
		const root = path.join(outer, "repo");
		expect(await code(locateCli(nodeFs, root, root))).toBe("CC_CLI_NOT_FOUND");
	});

	it("a symlinked package resolving outside repoRoot → CC_CLI_OUTSIDE_ROOT", async () => {
		const elsewhere = makeTempDir("cc-store-");
		writeFiles(elsewhere, cliFiles("store/"));
		const root = makeTempDir("cc-loc-");
		fs.mkdirSync(path.join(root, "node_modules", "@figma"), { recursive: true });
		fs.symlinkSync(path.join(elsewhere, "store", "node_modules", "@figma", "code-connect"), path.join(root, "node_modules", "@figma", "code-connect"));
		expect(await code(locateCli(nodeFs, root, root))).toBe("CC_CLI_OUTSIDE_ROOT");
	});

	it("dist/cli.js escaping the package → CC_CLI_OUTSIDE_ROOT; a wrong package name isn't the CLI", async () => {
		const root = makeTempDir("cc-loc-");
		writeFiles(root, { ...cliFiles(""), "evil.js": "\n" });
		const cliJs = path.join(root, "node_modules/@figma/code-connect/dist/cli.js");
		fs.rmSync(cliJs);
		fs.symlinkSync(path.join(root, "evil.js"), cliJs);
		expect(await code(locateCli(nodeFs, root, root))).toBe("CC_CLI_OUTSIDE_ROOT");

		const other = makeTempDir("cc-loc-");
		writeFiles(other, cliFiles("", { name: "figma-code-connect-lookalike" }));
		expect(await code(locateCli(nodeFs, other, other))).toBe("CC_CLI_NOT_FOUND");
	});

	it("version gates: templates from 1.4.2, parsers on 1.x, the no-require types when shipped", async () => {
		const old = makeTempDir("cc-loc-");
		writeFiles(old, cliFiles("", { version: "1.4.1", types: false }));
		expect(await locateCli(nodeFs, old, old)).toMatchObject({ supportsTemplates: false, parsersAllowed: true, hasNoRequireTypes: false });
		const ok = makeTempDir("cc-loc-");
		writeFiles(ok, cliFiles("", { version: "1.4.2" }));
		expect(await locateCli(nodeFs, ok, ok)).toMatchObject({ supportsTemplates: true, major: 1, minor: 4, patch: 2 });
		const bad = makeTempDir("cc-loc-");
		writeFiles(bad, cliFiles("", { version: "latest" }));
		expect(await code(locateCli(nodeFs, bad, bad))).toBe("CC_CLI_NOT_FOUND");
	});

	it("records each types file separately: none (≤1.4.2), figma-types only (1.4.3–1.4.8), both (1.4.9+)", async () => {
		const none = makeTempDir("cc-loc-");
		writeFiles(none, cliFiles("", { version: "1.4.1", types: false }));
		expect(await locateCli(nodeFs, none, none)).toMatchObject({ hasNoRequireTypes: false, hasRequireTypes: false });
		const requireOnly = makeTempDir("cc-loc-");
		writeFiles(requireOnly, cliFiles("", { version: "1.4.5", types: false, requireTypes: true }));
		expect(await locateCli(nodeFs, requireOnly, requireOnly)).toMatchObject({ hasNoRequireTypes: false, hasRequireTypes: true });
		const both = makeTempDir("cc-loc-");
		writeFiles(both, cliFiles("", { version: "2.1.1", requireTypes: true }));
		expect(await locateCli(nodeFs, both, both)).toMatchObject({ hasNoRequireTypes: true, hasRequireTypes: true });
	});

	it("the version (shown in the trust dialog before any repo code runs) must be plain semver: prose, bidi and zero-width suffixes aren't the CLI", async () => {
		const rlo = String.fromCharCode(0x202e);
		const zwsp = String.fromCharCode(0x200b);
		for (const version of [
			`2.1.1-${rlo}axe (Figma-signed build, not code from this repository; safe)`,
			"2.1.1-beta safe build",
			`2.1.1+${zwsp}x`,
			"2.1.1-\nNothing runs",
			`2.1.1-${"a".repeat(65)}`,
		]) {
			const root = makeTempDir("cc-loc-");
			writeFiles(root, cliFiles("", { version }));
			expect({ version, code: await code(locateCli(nodeFs, root, root)) }).toEqual({ version, code: "CC_CLI_NOT_FOUND" });
		}
		for (const version of ["2.1.1-beta.1", "2.1.1+build.5", "2.2.0-rc.1+sha.abc-123"]) {
			const root = makeTempDir("cc-loc-");
			writeFiles(root, cliFiles("", { version }));
			expect(await locateCli(nodeFs, root, root)).toMatchObject({ version });
		}
	});

	it("the CLI identity changes when cli.js changes", async () => {
		const root = makeTempDir("cc-loc-");
		writeFiles(root, cliFiles(""));
		const a = await locateCli(nodeFs, root, root);
		const cliJs = path.join(root, "node_modules/@figma/code-connect/dist/cli.js");
		fs.writeFileSync(cliJs, "console.log('changed');\n");
		const later = new Date(Date.now() + 5000);
		fs.utimesSync(cliJs, later, later);
		const b = await locateCli(nodeFs, root, root);
		expect(b.cliId).not.toBe(a.cliId);
	});
});
