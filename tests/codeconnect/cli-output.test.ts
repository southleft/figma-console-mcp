/**
 * Scrubbing and CLI output parsing (spec §5.5, §5.6), against logs captured
 * from the real @figma/code-connect 2.1.1 CLI running against a local mock
 * (scripts/codeconnect/capture-cli-fixtures.mjs). The parsers must agree with
 * what a real CLI prints, including the cases it exits 0 on.
 */

jest.mock("../../src/core/logger", () => ({ createChildLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }) }));

import * as fs from "node:fs";
import * as path from "node:path";
import type { CliRun } from "../../src/core/codeconnect/cli";
import { parseHelpFlags } from "../../src/core/codeconnect/cli";
import {
	cliPathToRepoRelative,
	parseParseOutput,
	parsePreviewOutput,
	parsePublishOutput,
	parseUnpublishDryRun,
	parseUnpublishOutput,
} from "../../src/core/codeconnect/cli-output";
import { scrubText, tailLog } from "../../src/core/codeconnect/cli-scrub";
import { FIXTURES } from "./helpers";
import { TOKEN } from "./cli-helpers";

const ROOT = "/work/acme-ui";
const LOGS = path.join(FIXTURES, "cli-logs", "2.1.1");
const URL1 = "https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=1-2";
const URL2 = "https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=1-3";

interface Captured {
	exitCode: number;
	stdout: string;
	stderr: string;
	outFile?: string;
}

function captured(name: string): CliRun {
	const c = JSON.parse(fs.readFileSync(path.join(LOGS, `${name}.json`), "utf8")) as Captured;
	return {
		exitCode: c.exitCode,
		signal: null,
		timedOut: false,
		cancelled: false,
		overflow: false,
		stdout: c.stdout,
		stderr: c.stderr,
		...(c.outFile !== undefined ? { outFileText: c.outFile } : {}),
		durationMs: 1,
	};
}

/** The docs the captured publish scenarios uploaded (from the captured parse). */
const docs = () => parseParseOutput(captured("parse-ok"), { root: ROOT }).docs;

describe("captured fixtures", () => {
	it("every scenario of the capture script is present and holds no token", () => {
		const names = fs.readdirSync(LOGS).map((f) => f.replace(/\.json$/, ""));
		expect(names).toEqual(
			expect.arrayContaining([
				"parse-ok",
				"parse-unreadable",
				"publish-success",
				"publish-partial-failure",
				"publish-ui-conflict",
				"publish-unreported",
				"publish-pro-active-selection",
				"publish-pro-restricted",
				"publish-403",
				"publish-validation-failed",
				"unpublish-dry-run",
				"unpublish-success",
				"unpublish-none",
				"preview-json",
			]),
		);
		for (const n of names) expect(fs.readFileSync(path.join(LOGS, `${n}.json`), "utf8")).not.toMatch(/fig[a-z]_[A-Za-z0-9_-]{16,}/);
	});
});

describe("scrubText", () => {
	it("redacts the exact token, figd_-shaped strings, header forms and URL userinfo; strips ANSI; shortens paths", () => {
		const text = [
			`token ${TOKEN}`,
			"other figu_abcdefghijklmnopqrstuvwxyz0123",
			`X-Figma-Token: ${TOKEN.slice(0, 12)}xyz`,
			"authorization=Bearer abc.def",
			"remote https://bob:hunter2@github.com/acme/ui.git",
			"remote https://ghp_AbCdEf0123456789@github.com/acme/ui.git",
			"\u001b[31mred\u001b[0m \u001b]8;;https://x\u0007link\u001b]8;;\u0007",
			`${ROOT}/src/Button.figma.ts`,
			"/home/me/.figma/config.json",
		].join("\n");
		const out = scrubText(text, { token: TOKEN, root: ROOT, homedir: "/home/me" });
		expect(out).not.toContain(TOKEN);
		expect(out).not.toMatch(/fig[a-z]_/);
		expect(out).toContain("X-Figma-Token: [REDACTED]");
		expect(out).toContain("authorization=[REDACTED]");
		expect(out).toContain("https://[REDACTED]@github.com/acme/ui.git");
		expect(out).not.toMatch(/hunter2|ghp_/);
		expect(out).not.toContain("\u001b");
		expect(out).toContain("red link");
		expect(out).toContain("<repo>/src/Button.figma.ts");
		expect(out).toContain("~/.figma/config.json");
	});

	it("the repo path wins over the home folder that contains it; a short token isn't used for blanking", () => {
		expect(scrubText("/home/me/code/repo/a.ts and /home/me/x", { root: "/home/me/code/repo", homedir: "/home/me" })).toBe("<repo>/a.ts and ~/x");
		expect(scrubText("the word abc stays", { token: "abc" })).toBe("the word abc stays");
	});

	it("tailLog keeps the last 200 lines / 32 KB and says when it cut", () => {
		const long = Array.from({ length: 500 }, (_, i) => `line ${i}`).join("\n");
		const t = tailLog(long);
		expect(t.logTruncated).toBe(true);
		expect(t.log.split("\n")).toHaveLength(200);
		expect(t.log.endsWith("line 499")).toBe(true);
		expect(tailLog("x".repeat(40_000)).log.length).toBeLessThanOrEqual(32 * 1024);
		expect(tailLog("short\n")).toEqual({ log: "short" });
	});
});

describe("parseHelpFlags", () => {
	it("reads option lines only and keeps camelCase (--outFile)", () => {
		const help = fs.readFileSync(path.join(FIXTURES, "fake-cli", "__node_modules__", "@figma", "code-connect", "help", "2.1.1", "preview.txt"), "utf8");
		const flags = parseHelpFlags(help);
		expect([...flags]).toEqual(expect.arrayContaining(["--dir", "--outFile", "--output", "--props", "--all", "--unique", "--max-combinations", "--help"]));
		// "--props" also appears in a description; descriptions never add flags.
		expect(parseHelpFlags("Options:\n  --a   uses --not-a-flag here\n")).toEqual(new Set(["--a"]));
	});
});

describe("parseParseOutput", () => {
	it("reads the out file and makes _codeConnectFilePath repo-relative", () => {
		const r = parseParseOutput(captured("parse-ok"), { root: ROOT });
		expect(r.docs.map((d) => [d.component, d.figmaNode, d.label, d._codeConnectFilePath])).toEqual([
			["Button", URL1, "React", "src/Button.figma.ts"],
			["Card", URL2, "React", "src/Card.figma.ts"],
		]);
		expect(r.docs[0].metadata).toEqual({ cliVersion: "2.1.1" });
		expect(r.unreadable).toEqual([]);
	});

	it("unreadable files: the ❌ block's message, the other files still parsed", () => {
		const r = parseParseOutput(captured("parse-unreadable"), { root: ROOT });
		expect(r.docs).toHaveLength(2);
		expect(r.unreadable).toHaveLength(1);
		expect(r.unreadable[0].file).toBe("src/Broken.figma.ts");
		expect(r.unreadable[0].message).toMatch(/only support importing from 'figma'/);
		expect(r.unreadable[0].message).toMatch(/import _ from 'lodash'/);
	});

	it("exit 0 without an out file is CC_CLI_OUTPUT_MISSING, never 0 docs; exit ≠ 0 is CC_CLI_FAILED with the log tail", () => {
		const base = captured("parse-ok");
		const code = (run: CliRun) => {
			try {
				parseParseOutput(run, { root: ROOT });
				return "ok";
			} catch (e) {
				return (e as { code: string }).code;
			}
		};
		expect(code({ ...base, outFileText: undefined })).toBe("CC_CLI_OUTPUT_MISSING");
		expect(code({ ...base, outFileText: "" })).toBe("CC_CLI_OUTPUT_MISSING");
		expect(code({ ...base, outFileText: "{}" })).toBe("CC_CLI_OUTPUT_MISSING");
		expect(code({ ...base, exitCode: 1 })).toBe("CC_CLI_FAILED");
	});

	it("file paths outside repoRoot are dropped with a note", () => {
		const run = { ...captured("parse-ok") };
		run.outFileText = JSON.stringify([{ figmaNode: URL1, label: "React", _codeConnectFilePath: "/etc/elsewhere/A.figma.ts" }]);
		const r = parseParseOutput(run, { root: ROOT });
		expect(r.docs[0]._codeConnectFilePath).toBeUndefined();
		expect(r.notes[0]).toMatch(/outside repoRoot/);
		expect(cliPathToRepoRelative("<repo>/../x.ts", ROOT)).toBeNull();
		expect(cliPathToRepoRelative(`${ROOT}/a/b.ts`, ROOT)).toBe("a/b.ts");
	});
});

describe("parsePublishOutput (captured 2.1.1 logs)", () => {
	it("success: every doc published", () => {
		const r = parsePublishOutput(captured("publish-success"), docs(), 2);
		expect(r.published.map((p) => p.component)).toEqual(["Button", "Card"]);
		expect([r.failed, r.uiConflicts, r.unreported, r.validationFailures]).toEqual([[], [], [], []]);
	});

	it("partial failure exits 0 but the failed doc and its reason are reported", () => {
		const run = captured("publish-partial-failure");
		expect(run.exitCode).toBe(0);
		const r = parsePublishOutput(run, docs(), 2);
		expect(r.published.map((p) => p.url)).toEqual([URL1]);
		expect(r.failed).toEqual([{ component: "Card", url: URL2, label: "React", reason: "Internal error while saving the mapping" }]);
	});

	it("a UI-created mapping is a conflict, not a success", () => {
		const r = parsePublishOutput(captured("publish-ui-conflict"), docs(), 2);
		expect(r.uiConflicts).toEqual([{ component: "Card", url: URL2, label: "React" }]);
		expect(r.published).toHaveLength(1);
	});

	it("a doc the server didn't mention is unreported", () => {
		const r = parsePublishOutput(captured("publish-unreported"), docs(), 2);
		expect(r.unreported).toEqual([{ component: "Card", url: URL2, label: "React" }]);
	});

	it("Professional plan: the active selection and the one-library restriction", () => {
		const sel = parsePublishOutput(captured("publish-pro-active-selection"), docs(), 2);
		expect(sel.activeSelection).toEqual({ library: "Acme UI", framework: "React", fileUrl: "https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv" });
		expect(sel.published).toHaveLength(2);
		const pro = parsePublishOutput(captured("publish-pro-restricted"), docs(), 2);
		expect(pro.proPlanRestricted).toBe(true);
		expect(pro.failed.map((f) => f.reason)).toEqual([
			"Library: Another library is active for this Professional plan.",
			"Library: Another library is active for this Professional plan.",
		]);
	});

	it("validation failures and HTTP failures", () => {
		const v = parsePublishOutput(captured("publish-validation-failed"), docs(), 2);
		expect(v.validationFailures).toEqual([{ component: "Card", url: URL2, reason: "corresponding node is not a component or component set" }]);
		expect(v.unreported).toHaveLength(2);
		const forbidden = parsePublishOutput(captured("publish-403"), docs(), 2);
		expect(forbidden.httpStatus).toBe(403);
		expect(forbidden.requestError).toMatch(/Invalid token/);
		expect(forbidden.published).toEqual([]);
	});
});

describe("unpublish and preview output (captured 2.1.1 logs)", () => {
	it("unpublish results: deleted, failed, none found", () => {
		expect(parseUnpublishOutput(captured("unpublish-success")).deleted).toEqual([
			{ url: URL1, label: "React" },
			{ url: URL2, label: "React" },
		]);
		const partial = parseUnpublishOutput(captured("unpublish-partial-failure"));
		expect(partial.deleted).toHaveLength(1);
		expect(partial.failed).toEqual([{ url: URL2, label: "React", reason: "insufficient permissions" }]);
		expect(parseUnpublishOutput(captured("unpublish-none")).noneFound).toBe(true);
		expect(parseUnpublishOutput(captured("unpublish-node")).deleted).toEqual([{ url: URL1, label: "React" }]);
	});

	it("files-mode dry run lists the files after its header", () => {
		expect(parseUnpublishDryRun(captured("unpublish-dry-run"), ROOT).files).toEqual(["src/Button.figma.ts", "src/Card.figma.ts"]);
	});

	it("preview JSON: items with repo-relative paths; --unique labels kept", () => {
		const items = parsePreviewOutput(captured("preview-json"), { root: ROOT, projectRel: "." });
		expect(items).toEqual([
			{
				url: URL1,
				nodeId: "1:2",
				filePath: "src/Button.figma.ts",
				success: true,
				snippet: '<Button size="lg" disabled />',
				language: "tsx",
				component: "Button",
				propertyCombinationLabel: "Size=Large, Disabled=true",
			},
		]);
		const unique = parsePreviewOutput(captured("preview-unique"), { root: ROOT, projectRel: "packages/web" });
		expect(unique?.map((u) => [u.filePath, u.propertyCombinationLabels])).toEqual([
			["packages/web/src/Button.figma.ts", ["Size=Small"]],
			["packages/web/src/Button.figma.ts", ["Size=Large"]],
		]);
		expect(parsePreviewOutput({ ...captured("preview-json"), stdout: "not json" }, { root: ROOT, projectRel: "." })).toBeNull();
	});
});
