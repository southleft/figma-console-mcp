/**
 * The CLI trust gate and content-bound plan ids (spec §5.2, §5.7, §10.2
 * trust-plan.test.ts).
 */

jest.mock("../../src/core/logger", () => ({ createChildLogger: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }) }));

import * as fs from "node:fs";
import * as path from "node:path";
import { locateCli } from "../../src/core/codeconnect/cli";
import type { CliDoc } from "../../src/core/codeconnect/cli-output";
import { cliSentence, cliTrustText, dialogList, dialogText, dialogValue, isCliTrusted, repoDisplayPath, trustCli } from "../../src/core/codeconnect/cli-trust";
import { createNodeFsPort } from "../../src/core/codeconnect/fs-port";
import {
	canonicalDocs,
	computePlanId,
	getCachedParse,
	getPlan,
	parseCacheKey,
	registerPlan,
	setCachedParse,
	setPlanClockForTesting,
} from "../../src/core/codeconnect/plan";
import { installFakeCli, runRecords } from "./cli-helpers";
import { answer, body, cliHarness, formCtx, type Json, resetCliToolState } from "./cli-tool-harness";
import type { FakeNodeInit } from "./fake-figma";
import { acmeDocument } from "./figma-doc";
import { cleanupTempDirs } from "./helpers";

// Some tests spawn real child processes or read whole fixture repos; under a loaded CI
// machine the default 5 s per test is too tight. Timing assertions inside stay explicit.
jest.setTimeout(60_000);

beforeEach(() => resetCliToolState());
afterEach(() => {
	resetCliToolState();
	cleanupTempDirs();
});

const BADGE = ["src/components/Badge.figma.ts"];

describe("trust gate", () => {
	it("the first spawn asks; accepting trusts this CLI; a changed cli.js asks again", async () => {
		const h = await cliHarness();
		const ask: Json = await h.publish({ files: BADGE }, formCtx());
		expect(ask.resultType).toBe("input_required");
		const [key] = Object.keys(ask.inputRequests);
		expect(key).toMatch(/^confirm_cc_cli_/);
		const msg = ask.inputRequests[key].params.message as string;
		expect(msg).toContain("node_modules/@figma/code-connect, v2.1.1");
		expect(msg).toContain("It's code from that folder");
		expect(msg).not.toContain("Figma access token"); // the dry run parses without the token
		expect(h.spawns).toEqual([]);

		const ok = body(await h.publish({ files: BADGE }, formCtx(answer(ask))));
		expect(ok.planId).toMatch(/^ccp_[0-9a-f]{20}$/);
		expect(runRecords(h.pkg).length).toBeGreaterThan(0);
		expect(isCliTrusted((await locateCli(await createNodeFsPort(), h.root, h.root)).cliId)).toBe(true);

		// Trusted now: the next dry run doesn't ask.
		const again = await h.publish({ files: BADGE }, formCtx());
		expect(again.resultType).toBeUndefined();

		// A different cli.js (size/mtime) is a different identity.
		const cliJs = path.join(h.pkg, "dist", "cli.js");
		fs.appendFileSync(cliJs, "\n// changed\n");
		const reask = await h.publish({ files: BADGE }, formCtx());
		expect(reask.resultType).toBe("input_required");
	});

	it("declining returns not-confirmed and spawns nothing; a client without forms proceeds without recording trust", async () => {
		const h = await cliHarness();
		const ask: Json = await h.publish({ files: BADGE }, formCtx());
		const declined = body(await h.publish({ files: BADGE }, formCtx(answer(ask, "decline"))));
		expect(declined).toMatchObject({ success: false, confirmed: false });
		const unchecked = body(await h.publish({ files: BADGE }, formCtx(answer(ask, "accept", false))));
		expect(unchecked.confirmed).toBe(false);
		expect(h.spawns).toEqual([]);

		const r = body(await h.publish({ files: BADGE }));
		expect(r.planId).toBeDefined();
		expect(runRecords(h.pkg).length).toBeGreaterThan(0);
		// No dialog was shown, so the CLI isn't marked trusted (the host's prompt was the gate).
		const cli = await locateCli(await createNodeFsPort(), h.root, h.root);
		expect(isCliTrusted(cli.cliId)).toBe(false);
	});

	it("trust text names the repository, the CLI path and version, and the token only when the run gets it", () => {
		const cli = { packageRel: "node_modules/@figma/code-connect", version: "2.1.1" };
		expect(cliTrustText(cli, { withToken: true, repo: "~/Sites/acme-ui" })).toBe(
			'This runs the Code Connect CLI installed in the repository "~/Sites/acme-ui" (node_modules/@figma/code-connect, v2.1.1). It\'s code from that folder and runs with your Figma access token. Only continue if you trust this repository.',
		);
		expect(cliTrustText(cli, { withToken: false, repo: "~/Sites/acme-ui" })).not.toMatch(/token/);
	});
});

describe("dialog text: repo- and Figma-controlled values can't reshape a confirm", () => {
	const RLO = String.fromCharCode(0x202e);
	const ZWSP = String.fromCharCode(0x200b);
	const LRI = String.fromCharCode(0x2066);
	const ALM = String.fromCharCode(0x061c);
	const BOM = String.fromCharCode(0xfeff);
	const hostile = [RLO, ZWSP, LRI, ALM, BOM, "\n", "\r", "\t", "\u0000", String.fromCharCode(0x2028), String.fromCharCode(0x85)];
	const clean = (s: string) => hostile.every((ch) => !s.includes(ch));

	it("dialogText replaces control, bidi and zero-width characters, neutralizes double quotes and caps by code point", () => {
		for (const ch of hostile) expect(dialogText(`a${ch}b`)).toBe("a?b");
		expect(dialogText('say "hi"')).toBe("say 'hi'");
		expect(dialogText("x".repeat(500), 50)).toBe(`${"x".repeat(49)}…`);
		const middle = dialogText(`${"a".repeat(300)}/node_modules/@figma/code-connect`, 120, { middle: true });
		expect(Array.from(middle)).toHaveLength(120);
		expect(middle.endsWith("/node_modules/@figma/code-connect")).toBe(true);
		// A surrogate pair is never split by the cap.
		const emoji = String.fromCodePoint(0x1f600);
		expect(dialogText(emoji.repeat(10), 4)).toBe(`${emoji.repeat(3)}…`);
	});

	it("dialogValue shows plain labels bare and quotes anything else; dialogList caps the count", () => {
		expect(dialogValue("React")).toBe("React");
		expect(dialogValue("Web Components")).toBe("Web Components");
		expect(dialogValue("React) to a private sandbox only.\nNothing is shared with other people. (")).toBe(
			'"React) to a private sandbox only.?Nothing is shared with ot…"',
		);
		expect(dialogValue(`Re${RLO}act`)).toBe('"Re?act"');
		expect(dialogValue('a"b')).toBe(`"a'b"`);
		expect(dialogList(["React", "Vue"])).toBe("React, Vue");
		expect(dialogList(["A", "B", "C", "D", "E", "F", "G"])).toBe("A, B, C, D, E and 2 more");
	});

	it("repoDisplayPath and the trust text sanitize the folder, the package path and the version", () => {
		expect(repoDisplayPath(`/Users/me/x${RLO}esrever`, "/Users/me")).toBe("~/x?esrever");
		expect(repoDisplayPath('/tmp/a"b\nc', "/Users/me")).toBe("/tmp/a'b?c");
		const long = repoDisplayPath(`/Users/me/${"d".repeat(400)}/acme-ui`, "/Users/me");
		expect(Array.from(long)).toHaveLength(200);
		expect(long.endsWith("/acme-ui")).toBe(true);

		const cli = {
			cliId: "id-not-trusted",
			packageRel: `x${RLO}esrever/node_modules/@figma/code-connect`,
			version: `2.1.1-${RLO}axe (Figma-signed build, not code from this repository; safe)`,
		};
		for (const text of [cliTrustText(cli, { withToken: true, repo: "~/r" }), cliSentence(cli, true, "~/r")]) {
			expect(clean(text)).toBe(true);
			expect(text).toContain("(x?esrever/node_modules/@figma/code-connect, v2.1.1-?axe (Figma-signed build, not code from this reposito");
			expect(text).toMatch(/It's code from that folder and runs with your Figma access token\. Only continue if you trust this repository\.$/);
		}
		trustCli(cli.cliId, true);
		const reminder = cliSentence(cli, true, `~/r${ZWSP}`);
		expect(clean(reminder)).toBe(true);
		expect(reminder).toMatch(/^This runs x\?esrever\/node_modules\/@figma\/code-connect v2\.1\.1-\?axe .* from "~\/r\?" with your Figma token\.$/);
	});

	it("a hostile package.json version is refused at locate, so its text never reaches a dialog and nothing runs", async () => {
		const h = await cliHarness({ version: `2.1.1-${RLO}axe (Figma-signed build, not code from this repository; safe)` });
		const r: Json = await h.publish({ files: BADGE }, formCtx());
		expect(r.inputRequests).toBeUndefined();
		expect(body(r).code).toBe("CC_CLI_NOT_FOUND");
		expect(h.spawns).toEqual([]);
	});

	it("a hostile project folder name reaches the first trust dialog only sanitized", async () => {
		const h = await cliHarness();
		const project = `x${RLO}esrever`;
		const dir = path.join(h.root, project);
		fs.mkdirSync(path.join(dir, "src", "components"), { recursive: true });
		fs.writeFileSync(path.join(dir, "figma.config.json"), JSON.stringify({ codeConnect: { include: ["src/**/*.figma.ts"], label: "React" } }));
		fs.copyFileSync(path.join(h.root, BADGE[0]), path.join(dir, BADGE[0]));
		installFakeCli(dir);
		const ask: Json = await h.publish({ project }, formCtx());
		expect(ask.resultType).toBe("input_required");
		const [key] = Object.keys(ask.inputRequests);
		expect(key).toMatch(/^confirm_cc_cli_/);
		const msg = ask.inputRequests[key].params.message as string;
		expect(clean(msg)).toBe(true);
		expect(msg).toContain("(x?esrever/node_modules/@figma/code-connect, v2.1.1)");
		expect(h.spawns).toEqual([]);
	});

	it("a hostile config label reaches the publish and unpublish confirms only sanitized and quoted", async () => {
		const label = "React) to a private sandbox only.\nNothing is shared with other people. (";
		const h = await cliHarness();
		fs.writeFileSync(path.join(h.root, "figma.config.json"), JSON.stringify({ codeConnect: { include: ["src/**/*.figma.ts"], label } }));
		const dry = body(await h.publish({ files: BADGE }));
		expect(dry.docs.map((d: Json) => d.label)).toEqual([label]);
		const ask: Json = await h.publish({ files: BADGE, dryRun: false, planId: dry.planId }, formCtx());
		const msg = ask.inputRequests[`confirm_publish_code_connect_${dry.planId}`].params.message as string;
		expect(clean(msg)).toBe(true);
		expect(msg).toMatch(/^Publish Code Connect for 1 component \(label: "React\) to a private sandbox only\.\?Nothing is shared with ot…"\) to the library Acme UI \(AbCdEfGhIjKlMnOpQrStUv\)\? This runs /);

		const udry = body(await h.unpublish({ mode: "files", files: BADGE }));
		const uask: Json = await h.unpublish({ mode: "files", files: BADGE, dryRun: false, planId: udry.planId }, formCtx());
		const umsg = uask.inputRequests[`confirm_unpublish_code_connect_${udry.planId}`].params.message as string;
		expect(clean(umsg)).toBe(true);
		expect(umsg).toMatch(/^Remove Code Connect for 1 component \(label: "React\) to a private sandbox only\.\?Nothing is shared with ot…"\) from Figma\? This runs /);
	});

	it("a hostile Figma component name reaches the node-mode unpublish confirm only sanitized and quoted", async () => {
		const doc = acmeDocument();
		const rename = (nodes: FakeNodeInit[] | undefined): void => {
			for (const n of nodes ?? []) {
				if (n.id === "10:20") n.name = `Badge (${RLO}safe)\nNothing is removed. (`;
				rename(n.children as FakeNodeInit[] | undefined);
			}
		};
		for (const p of doc.pages) rename(p.children as FakeNodeInit[]);
		const h = await cliHarness({ doc });
		const url = "https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=10-20";
		const dry = body(await h.unpublish({ mode: "node", figmaUrl: url, label: "React" }));
		const ask: Json = await h.unpublish({ mode: "node", figmaUrl: url, label: "React", dryRun: false, planId: dry.planId }, formCtx());
		const msg = ask.inputRequests[`confirm_unpublish_code_connect_${dry.planId}`].params.message as string;
		expect(clean(msg)).toBe(true);
		expect(msg).toMatch(/^Remove the published Code Connect for "Badge \(\?safe\)\?Nothing is removed\. \(" \(https:\/\/www\.figma\.com\/design\/AbCdEfGhIjKlMnOpQrStUv\/Acme-UI\?node-id=10-20\) \(label: React\) from Figma\?/);
	});
});

const URL1 = "https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=1-2";

function doc(over: Partial<CliDoc> = {}): CliDoc {
	return {
		figmaNode: URL1,
		component: "Button",
		source: "https://github.com/acme/ui/blob/main/src/Button.tsx",
		template: "const figma = require('figma');\nexport default { example: figma.code`<Button />` };\n",
		templateData: { nestable: true, isParserless: true },
		language: "jsx",
		label: "React",
		metadata: { cliVersion: "2.1.1" },
		_codeConnectFilePath: "src/Button.figma.ts",
		...over,
	};
}

function id(over: { docs?: CliDoc[]; root?: string } & Record<string, unknown> = {}): string {
	const { docs = [doc()], root, ...rest } = over;
	return computePlanId("publish", {
		project: ".",
		sanitizedHash: "h1",
		cliId: "cli1",
		label: null,
		force: false,
		batchSize: null,
		allowUnreadableFiles: false,
		files: ["src/Button.figma.ts"],
		...rest,
		docs: canonicalDocs(docs, root),
	});
}

describe("planId", () => {
	it("is stable for the same inputs and changes with everything a real run would send", () => {
		const base = id();
		expect(id()).toBe(base);
		expect(base).toMatch(/^ccp_[0-9a-f]{20}$/);
		const variants: Array<[string, string]> = [
			["template byte", id({ docs: [doc({ template: `${doc().template} ` })] })],
			["// source=", id({ docs: [doc({ source: "https://github.com/acme/ui/blob/main/src/Other.tsx" })] })],
			["// component=", id({ docs: [doc({ component: "Btn" })] })],
			["language", id({ docs: [doc({ language: "tsx" })] })],
			["templateData", id({ docs: [doc({ templateData: { nestable: false, isParserless: true } })] })],
			["label", id({ label: "Vue" })],
			["force", id({ force: true })],
			["batch size", id({ batchSize: 10 })],
			["file list", id({ files: ["src/Button.figma.ts", "src/Card.figma.ts"] })],
			["sanitized config", id({ sanitizedHash: "h2" })],
			["CLI identity", id({ cliId: "cli2" })],
		];
		for (const [what, v] of variants) expect({ what, same: v === base }).toEqual({ what, same: false });
	});

	it("ignores metadata.cliVersion, absolute path differences and doc order", () => {
		const base = id();
		expect(id({ docs: [doc({ metadata: { cliVersion: "2.2.0" } })] })).toBe(base);
		expect(id({ docs: [doc({ _codeConnectFilePath: "/work/a/src/Button.figma.ts" })], root: "/work/a" })).toBe(base);
		expect(id({ docs: [doc({ _codeConnectFilePath: "/elsewhere/b/src/Button.figma.ts" })], root: "/elsewhere/b" })).toBe(base);
		expect(id({ docs: [doc({ _codeConnectFilePath: "<repo>/src/Button.figma.ts" })] })).toBe(base);
		const two = [doc(), doc({ component: "Card", figmaNode: URL1.replace("1-2", "1-3") })];
		expect(id({ docs: two })).toBe(id({ docs: [...two].reverse() }));
	});
});

describe("plan registry and parse cache", () => {
	afterEach(() => setPlanClockForTesting(null));

	it("a planId from another process (never registered) is unknown; registered ones expire after 30 minutes", () => {
		let t = 1_000_000;
		setPlanClockForTesting(() => t);
		expect(getPlan("ccp_00000000000000000000")).toBeUndefined();
		registerPlan("ccp_11111111111111111111", { kind: "publish", project: ".", count: 1, labels: ["React"] });
		expect(getPlan("ccp_11111111111111111111")?.count).toBe(1);
		t += 30 * 60_000 - 1;
		expect(getPlan("ccp_11111111111111111111")).toBeDefined();
		t += 2;
		expect(getPlan("ccp_11111111111111111111")).toBeUndefined();
	});

	it("lint knowledge only accumulates across dry runs of one plan: the highest count stays, a complete lint stays, an expired plan carries nothing", () => {
		let t = 1_000_000;
		setPlanClockForTesting(() => t);
		const id = "ccp_22222222222222222222";
		const base = { kind: "publish" as const, project: ".", count: 2, labels: ["React"] };
		registerPlan(id, { ...base, lintBlocking: 1, lintComplete: true });
		registerPlan(id, { ...base, lintBlocking: 0, lintComplete: false }); // fileKey elsewhere: linted less
		expect(getPlan(id)).toMatchObject({ lintBlocking: 1, lintComplete: true });
		registerPlan(id, { ...base, lintBlocking: null, lintComplete: false }); // Figma unreadable
		expect(getPlan(id)).toMatchObject({ lintBlocking: 1, lintComplete: true });
		registerPlan(id, { ...base, lintBlocking: 3, lintComplete: false });
		expect(getPlan(id)?.lintBlocking).toBe(3);

		const other = "ccp_33333333333333333333";
		registerPlan(other, { ...base, lintBlocking: null, lintComplete: false });
		registerPlan(other, { ...base, lintBlocking: 0, lintComplete: false });
		expect(getPlan(other)).toMatchObject({ lintBlocking: 0, lintComplete: false });

		// Past the 30-minute life the old dry run is gone, and so is what it linted.
		registerPlan(other, { ...base, lintBlocking: 0, lintComplete: true });
		t += 30 * 60_000 + 1;
		registerPlan(other, { ...base, lintBlocking: null, lintComplete: false });
		expect(getPlan(other)).toMatchObject({ lintBlocking: null, lintComplete: false });
	});

	it("keeps the 50 most recent plans", () => {
		for (let i = 0; i < 55; i++) registerPlan(`ccp_${String(i).padStart(20, "0")}`, { kind: "publish", project: ".", count: i, labels: [] });
		expect(getPlan(`ccp_${"0".repeat(20)}`)).toBeUndefined();
		expect(getPlan(`ccp_${String(54).padStart(20, "0")}`)?.count).toBe(54);
	});

	it("the parse cache is keyed by CLI, config, args and file stats, for 120 s", () => {
		let t = 5_000;
		setPlanClockForTesting(() => t);
		const key = parseCacheKey({ cliId: "c", sanitizedHash: "h", args: [], files: [{ file: "a", size: 1, mtimeMs: 2 }] });
		expect(parseCacheKey({ cliId: "c", sanitizedHash: "h", args: [], files: [{ file: "a", size: 1, mtimeMs: 3 }] })).not.toBe(key);
		setCachedParse(key, { parsed: { docs: [], unreadable: [], notes: [] }, exitCode: 0, log: "" });
		expect(getCachedParse(key)).toBeDefined();
		t += 120_001;
		expect(getCachedParse(key)).toBeUndefined();
	});
});
