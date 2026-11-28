/**
 * The Local-only CLI tools at handler level (spec §6.4–6.6, §10.2
 * tools.test.ts: preview / publish / unpublish / logs): a mock server, the fake
 * Plugin API behind a connector, temp copies of the fixture repos and the fake
 * CLI as a real child process.
 */

const mockLog = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
jest.mock("../../src/core/logger", () => ({ createChildLogger: () => mockLog, logger: mockLog }));

import * as fs from "node:fs";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { PREVIEW_SCHEMA, PUBLISH_SCHEMA, registerCodeConnectCliTools, UNPUBLISH_SCHEMA } from "../../src/core/codeconnect-cli-tools";
import { registerCodeConnectTools } from "../../src/core/codeconnect-tools";
import { defaultTaskStore, installTasks, TASKS_EXTENSION_ID } from "../../src/core/tasks";
import { containsAnyTypeSchema, zodToJsonSchema } from "../helpers/schema";
import { findFiles, runRecords, setScenario, TOKEN } from "./cli-helpers";
import { answer, body, CAPS_KEY, cliHarness, formCtx, type Harness, type Json, resetCliToolState } from "./cli-tool-harness";
import type { FakeNodeInit } from "./fake-figma";
import { acmeDocument } from "./figma-doc";
import { makeRest } from "./fake-rest";
import { cleanupTempDirs, FIXTURES, figmaUrl, writeFiles } from "./helpers";

// Some tests spawn real child processes or read whole fixture repos; under a loaded CI
// machine the default 5 s per test is too tight. Timing assertions inside stay explicit.
jest.setTimeout(60_000);

const SRC = path.join(__dirname, "..", "..", "src", "core");
const CLI_NAMES = ["figma_preview_code_connect", "figma_publish_code_connect", "figma_unpublish_code_connect"];
const CLOUD_NAMES = ["figma_audit_code_connect", "figma_generate_code_connect", "figma_get_code_connect_map"];
const BADGE = "src/components/Badge.figma.ts";
const STALE = "src/components/Stale.figma.ts";
const BAD = "src/components/Bad.figma.ts";
const CARD = "src/components/Card.figma.ts";

beforeEach(() => resetCliToolState());
afterEach(() => {
	resetCliToolState();
	cleanupTempDirs();
	jest.clearAllMocks();
	delete process.env.FIGMA_CONSOLE_CONFIRM_DESTRUCTIVE;
});

async function code(p: Promise<Json>): Promise<string> {
	const r = await p;
	return r.isError ? body(r).code : "ok";
}

/** A clean second template (Card has no properties the template reads). */
function addCardTemplate(root: string): void {
	writeFiles(root, {
		[CARD]: `// url=${figmaUrl("10:50")}\n// source=https://github.com/acme/ui/blob/main/src/components/Card.tsx\n// component=Card\nimport figma from 'figma'\n\nexport default {\n  example: figma.code\`<Card />\`,\n  imports: ['import { Card } from "@acme/ui"'],\n  id: 'card',\n}\n`,
	});
}

function spawnedSubs(h: Harness): string[] {
	return runRecords(h.pkg).map((r) => r.argv[1]);
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

describe("registration", () => {
	it("Local registers 6 (3 Cloud-safe + 3 CLI); the CLI module registers nothing in Cloud Mode", () => {
		const names: string[] = [];
		const server = { registerTool: (n: string) => names.push(n) };
		registerCodeConnectTools(server as never, { isRemoteMode: false, envRoot: () => undefined });
		registerCodeConnectCliTools(server as never, { isRemoteMode: false, envRoot: () => undefined });
		expect(names.sort()).toEqual([...CLOUD_NAMES, ...CLI_NAMES].sort());
		const cloud: string[] = [];
		registerCodeConnectCliTools({ registerTool: (n: string) => cloud.push(n) } as never, { isRemoteMode: true });
		expect(cloud).toEqual([]);
	});

	it("tool-count hygiene: codeconnect-cli-tools.ts quotes exactly the three CLI names; codeconnect/ modules quote none", () => {
		const re = /"fig(?:ma|jam)_[a-z_]+"/g;
		const names = new Set([...fs.readFileSync(path.join(SRC, "codeconnect-cli-tools.ts"), "utf8").matchAll(re)].map((m) => m[0].slice(1, -1)));
		expect([...names].sort()).toEqual(CLI_NAMES);
		const dir = path.join(SRC, "codeconnect");
		for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
			expect({ f, names: [...fs.readFileSync(path.join(dir, f), "utf8").matchAll(re)].map((m) => m[0]) }).toEqual({ f, names: [] });
		}
	});

	it("schemas are Gemini-safe: no empty schemas, no null types, no propertyNames", () => {
		const nulls = (v: unknown): number => {
			if (!v || typeof v !== "object") return 0;
			const o = v as Record<string, unknown>;
			let n = o.type === "null" || (Array.isArray(o.type) && o.type.includes("null")) ? 1 : 0;
			if ("propertyNames" in o) n++;
			for (const x of Object.values(o)) n += nulls(x);
			return n;
		};
		for (const schema of [PREVIEW_SCHEMA, PUBLISH_SCHEMA, UNPUBLISH_SCHEMA]) {
			const json = zodToJsonSchema(schema);
			expect(containsAnyTypeSchema(json)).toEqual([]);
			expect(nulls(json)).toBe(0);
		}
	});

	it("lists and validates through a real v2 server", async () => {
		const server = new McpServer({ name: "t", version: "0" });
		registerCodeConnectCliTools(server, { isRemoteMode: false, envRoot: () => undefined });
		const [ct, st] = InMemoryTransport.createLinkedPair();
		await server.connect(st);
		const client = new Client({ name: "c", version: "0" });
		await client.connect(ct);
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual(CLI_NAMES);
		const bad = await client.callTool({ name: "figma_publish_code_connect", arguments: { planId: "nope" } });
		expect(bad.isError).toBe(true);
		const noRoot = await client.callTool({ name: "figma_unpublish_code_connect", arguments: { mode: "files" } });
		expect(JSON.parse((noRoot.content as Array<{ text: string }>)[0].text).code).toBe("CC_ROOT_REQUIRED");
		await client.close();
		await server.close();
	});
});

// ---------------------------------------------------------------------------
// Publish
// ---------------------------------------------------------------------------

describe("figma_publish_code_connect", () => {
	it("dry run: the CLI parses (no token), docs + lint + planId come back, nothing is published", async () => {
		const h = await cliHarness();
		const r = body(await h.publish({}));
		expect(r.dryRun).toBe(true);
		expect(r.planId).toMatch(/^ccp_[0-9a-f]{20}$/);
		expect(r.docs.map((d: Json) => d.file).sort()).toEqual([BADGE, STALE]);
		expect(r.count).toBe(2);
		expect(r.unreadable.map((u: Json) => u.file)).toEqual([BAD]);
		expect(r.lint.issues.map((i: Json) => i.code)).toEqual(expect.arrayContaining(["E_UNKNOWN_PROPERTY", "E_INVALID_IMPORT"]));
		expect(r.config).toMatchObject({ path: "figma.config.json", project: ".", label: "React", droppedKeys: [] });
		expect(r.cli).toEqual({ version: "2.1.1", path: "node_modules/@figma/code-connect" });
		expect(r.next).toMatch(/would be refused/);
		const runs = runRecords(h.pkg);
		expect(runs.map((x) => x.argv[1])).toEqual(["parse"]);
		expect(runs.every((x) => !x.tokenSet)).toBe(true);
		for (const s of h.spawns) expect(s.env.FIGMA_ACCESS_TOKEN).toBe("");
	});

	it("real run: no planId → CC_PLAN_REQUIRED, unknown → CC_PLAN_UNKNOWN (nothing spawned); a changed file → CC_PLAN_MISMATCH", async () => {
		const h = await cliHarness();
		const dry = body(await h.publish({ files: [BADGE] }));
		const before = h.spawns.length;
		expect(await code(h.publish({ files: [BADGE], dryRun: false }))).toBe("CC_PLAN_REQUIRED");
		expect(await code(h.publish({ files: [BADGE], dryRun: false, planId: `ccp_${"0".repeat(20)}` }))).toBe("CC_PLAN_UNKNOWN");
		expect(h.spawns.length).toBe(before);
		fs.appendFileSync(path.join(h.root, BADGE), "\n// edited after the dry run\n");
		expect(await code(h.publish({ files: [BADGE], dryRun: false, planId: dry.planId }))).toBe("CC_PLAN_MISMATCH");
		expect(spawnedSubs(h)).not.toContain("publish");
	});

	it("files outside the project's Code Connect files (traversal, absolute, non-template) are refused before any spawn", async () => {
		const h = await cliHarness();
		for (const f of ["../outside.figma.ts", path.join(h.root, BADGE), "src/components/Button.tsx", "src/components/NoDirective.figma.ts"]) {
			expect({ f, code: await code(h.publish({ files: [f] })) }).toEqual({ f, code: "CC_PATH_NOT_CODE_CONNECT" });
			expect({ f, code: await code(h.preview({ mode: "combinations", files: [f] })) }).toEqual({ f, code: "CC_PATH_NOT_CODE_CONNECT" });
		}
		expect(h.spawns).toEqual([]);
	});

	it("doc-scope lint errors block unless ignoreLintErrors; unreadable files block unless allowUnreadableFiles", async () => {
		const h = await cliHarness();
		const dry = body(await h.publish({ files: [BADGE, STALE] }));
		expect(dry.next).toMatch(/lint error/);
		expect(await code(h.publish({ files: [BADGE, STALE], dryRun: false, planId: dry.planId }))).toBe("CC_LINT_BLOCKED");
		const forced = body(await h.publish({ files: [BADGE, STALE], dryRun: false, planId: dry.planId, ignoreLintErrors: true }));
		expect(forced.publish.ok).toBe(true);

		const bad = body(await h.publish({ files: [BADGE, BAD] }));
		expect(await code(h.publish({ files: [BADGE, BAD], dryRun: false, planId: bad.planId, ignoreLintErrors: true }))).toBe("CC_UNREADABLE_FILES");
	});

	it("config-scope errors (E_CONFIG_NOT_TEMPLATE_ONLY) are reported but don't block", async () => {
		const h = await cliHarness({ fixture: "repo-react-noinclude" });
		writeFiles(h.root, {
			"src/B.figma.ts": `// url=${figmaUrl("10:20")}\n// component=Badge\nimport figma from 'figma'\nconst label = figma.selectedInstance.getString('Label')\nexport default { example: figma.code\`<Badge>\${label}</Badge>\`, id: 'b' }\n`,
		});
		const dry = body(await h.publish({}));
		expect(dry.config.issues.map((i: Json) => i.code)).toContain("E_CONFIG_NOT_TEMPLATE_ONLY");
		expect(dry.lint.issues.filter((i: Json) => i.severity === "error")).toEqual([]);
		const real = body(await h.publish({ dryRun: false, planId: dry.planId }));
		expect(real.publish.ok).toBe(true);
		// The sanitized include lists only the template, so the CLI run itself was template-only.
		const parseRun = runRecords(h.pkg).find((r) => r.argv[1] === "parse");
		expect(JSON.parse(parseRun?.config as string).codeConnect.include).toEqual(["src/B.figma.ts"]);
	});

	it("elicitation: one dialog naming the CLI and the token; accept publishes with the token in the env only; decline spawns nothing", async () => {
		const h = await cliHarness();
		const dry = body(await h.publish({ files: [BADGE] }));
		const ask: Json = await h.publish({ files: [BADGE], dryRun: false, planId: dry.planId }, formCtx());
		expect(ask.resultType).toBe("input_required");
		const [key] = Object.keys(ask.inputRequests);
		expect(key).toBe(`confirm_publish_code_connect_${dry.planId}`);
		const msg: string = ask.inputRequests[key].params.message;
		expect(msg).toMatch(/^Publish Code Connect for 1 component \(label: React\) to the library Acme UI \(AbCdEfGhIjKlMnOpQrStUv\)\?/);
		expect(msg).toContain("node_modules/@figma/code-connect, v2.1.1");
		expect(msg).toContain("runs with your Figma access token");
		expect(msg).toContain("Professional plan");

		const declined = body(await h.publish({ files: [BADGE], dryRun: false, planId: dry.planId }, formCtx(answer(ask, "decline"))));
		expect(declined.confirmed).toBe(false);
		expect(spawnedSubs(h)).not.toContain("publish");

		const done = body(await h.publish({ files: [BADGE], dryRun: false, planId: dry.planId }, formCtx(answer(ask))));
		expect(done.dryRun).toBe(false);
		expect(done.publish).toMatchObject({ ok: true, failed: [], uiConflicts: [], unreported: [] });
		expect(done.publish.published).toEqual([{ component: "Badge", url: figmaUrl("10:20"), label: "React" }]);
		const runs = runRecords(h.pkg);
		const publish = runs.filter((r) => r.argv[1] === "publish");
		expect(publish).toHaveLength(1);
		expect(publish[0].tokenSet).toBe(true);
		expect(publish[0].argv).toContain("--exit-on-unreadable-files");
		expect(runs.filter((r) => r.argv[1] !== "publish").every((r) => !r.tokenSet)).toBe(true);
		for (const s of h.spawns) {
			expect(s.args.join("\n")).not.toContain(TOKEN);
			expect(s.env.FIGMA_ACCESS_TOKEN).toBe(s.args.includes("publish") && !s.args.includes("--help") ? TOKEN : "");
		}
		expect(JSON.stringify(done)).not.toContain(TOKEN);
	});

	it("an accepted real publish runs as a task when the request supports tasks", async () => {
		installTasks(new McpServer({ name: "tasks", version: "0" }));
		const h = await cliHarness();
		const dry = body(await h.publish({ files: [BADGE] }));
		const extra = { extensions: { [TASKS_EXTENSION_ID]: {} } };
		const ask: Json = await h.publish({ files: [BADGE], dryRun: false, planId: dry.planId }, formCtx(undefined, extra));
		const handle: Json = await h.publish({ files: [BADGE], dryRun: false, planId: dry.planId }, formCtx(answer(ask), extra));
		expect(handle.resultType).toBe("task");
		let view = defaultTaskStore.get(handle.taskId);
		for (let i = 0; i < 400 && view?.status === "working"; i++) {
			await new Promise((r) => setTimeout(r, 10));
			view = defaultTaskStore.get(handle.taskId);
		}
		expect(view?.status).toBe("completed");
		const result = view?.result as { content: Array<{ text: string }> };
		expect(JSON.parse(result.content[0].text).publish.ok).toBe(true);
	});

	it("FIGMA_CONSOLE_CONFIRM_DESTRUCTIVE=off skips the dialog but still requires the planId", async () => {
		process.env.FIGMA_CONSOLE_CONFIRM_DESTRUCTIVE = "off";
		const h = await cliHarness();
		expect(await code(h.publish({ files: [BADGE], dryRun: false }, formCtx()))).toBe("CC_PLAN_REQUIRED");
		const dry = body(await h.publish({ files: [BADGE] }, formCtx()));
		const done = body(await h.publish({ files: [BADGE], dryRun: false, planId: dry.planId }, formCtx()));
		expect(done.publish.ok).toBe(true);
	});

	it("results: a UI-created mapping or an unreported doc is ok: false; a Professional-plan active selection is surfaced first", async () => {
		const h = await cliHarness();
		addCardTemplate(h.root);
		const files = [BADGE, CARD];
		const dry = body(await h.publish({ files }));
		expect(dry.lint.issues.filter((i: Json) => i.severity === "error")).toEqual([]);

		setScenario(h.pkg, "publish-ui-conflict");
		const conflict = body(await h.publish({ files, dryRun: false, planId: dry.planId }));
		expect(conflict.publish.ok).toBe(false);
		expect(conflict.publish.uiConflicts.map((c: Json) => c.component)).toEqual(["Card"]);
		expect(conflict.warnings.join(" ")).toMatch(/made in Figma's UI/);

		setScenario(h.pkg, "publish-unreported");
		const unreported = body(await h.publish({ files, dryRun: false, planId: dry.planId }));
		expect(unreported.publish.ok).toBe(false);
		expect(unreported.publish.unreported.map((c: Json) => c.component)).toEqual(["Card"]);

		setScenario(h.pkg, "publish-pro-active-selection");
		const pro = body(await h.publish({ files, dryRun: false, planId: dry.planId }));
		expect(pro.publish.ok).toBe(true);
		expect(pro.publish.activeSelection).toEqual({ library: "Acme UI", framework: "React", fileUrl: "https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv" });
		expect(pro.warnings[0]).toMatch(/active Code Connect library \(Acme UI\) and framework \(React\)/);
	});

	it("tokens: figu_ → CC_TOKEN_OAUTH, whitespace → CC_TOKEN_INVALID, missing → a dry-run note and a real-run error", async () => {
		const h = await cliHarness({ token: null });
		const dry = body(await h.publish({ files: [BADGE] }));
		expect(dry.notes.join(" ")).toMatch(/FIGMA_ACCESS_TOKEN isn't set/);
		expect(await code(h.publish({ files: [BADGE], dryRun: false, planId: dry.planId }))).toBe("CC_TOKEN_MISSING");
		h.setToken(`figu_${"x".repeat(30)}`);
		expect(await code(h.publish({ files: [BADGE], dryRun: false, planId: dry.planId }))).toBe("CC_TOKEN_OAUTH");
		h.setToken("figd_abc def_ghijklmnop");
		expect(await code(h.publish({ files: [BADGE], dryRun: false, planId: dry.planId }))).toBe("CC_TOKEN_INVALID");
		expect(spawnedSubs(h)).not.toContain("publish");
	});

	it("logs carry no token and no file contents", async () => {
		const h = await cliHarness();
		setScenario(h.pkg, "echo-token");
		const dry = body(await h.publish({ files: [BADGE] }));
		const done = body(await h.publish({ files: [BADGE], dryRun: false, planId: dry.planId }));
		expect(done.log).toContain("[REDACTED]");
		expect(JSON.stringify(done)).not.toContain(TOKEN);
		const logged = JSON.stringify([mockLog.info.mock.calls, mockLog.warn.mock.calls, mockLog.error.mock.calls, mockLog.debug.mock.calls]);
		expect(logged).not.toContain(TOKEN);
		expect(logged).not.toContain("REDACTED");
		expect(logged).not.toContain("renderProp");
		expect(logged).not.toContain(h.root);
	});
});

// ---------------------------------------------------------------------------
// Hostile repos (all three tools)
// ---------------------------------------------------------------------------

describe("hostile repos", () => {
	it("apiUrl, legacy config and compose auto-detection are refused before anything is spawned", async () => {
		for (const [fixture, expected] of [
			["repo-hostile-apiurl", "CC_CONFIG_UNSAFE"],
			["repo-legacy-config", "CC_CONFIG_LEGACY"],
			["repo-compose-autodetect", "CC_CLI_PARSER_UNSUPPORTED"],
		] as const) {
			const h = await cliHarness({ fixture });
			const started = Date.now();
			expect({ fixture, code: await code(h.publish({})) }).toEqual({ fixture, code: expected });
			expect({ fixture, code: await code(h.unpublish({ mode: "files" })) }).toEqual({ fixture, code: expected });
			expect({ fixture, code: await code(h.preview({ mode: "instances", nodeId: "20:1" })) }).toEqual({ fixture, code: expected });
			// Nothing is spawned, so this is fs work only (~0.3 s measured); the bound is generous for loaded CI.
			expect(Date.now() - started).toBeLessThan(20_000);
			expect(h.spawns).toEqual([]);
			expect(findFiles(h.root, "PWNED_MARKER")).toEqual([]);
		}
	});

	it("custom parser and gradleWrapperPath repos run with the sanitized config only; the canaries stay quiet", async () => {
		for (const fixture of ["repo-custom-parser", "repo-gradle-path"]) {
			const h = await cliHarness({ fixture });
			const pub = body(await h.publish({}));
			expect(pub.config.droppedKeys.length).toBeGreaterThan(0);
			expect(body(await h.unpublish({ mode: "files" })).planId).toMatch(/^ccp_/);
			expect(body(await h.preview({ mode: "combinations", files: ["src/A.figma.ts"] })).results.length).toBeGreaterThan(0);
			const cliJs = fs.realpathSync(path.join(h.pkg, "dist", "cli.js"));
			for (const s of h.spawns) expect({ fixture, cmd: s.cmd, script: s.args[0] }).toEqual({ fixture, cmd: process.execPath, script: cliJs });
			for (const r of runRecords(h.pkg)) expect(r.config).not.toMatch(/parserCommand|gradleWrapperPath/);
			expect(findFiles(h.root, "PWNED_MARKER")).toEqual([]);
		}
	});
});

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------

function btn(id: string, mainId: string, values: [string, string, string], label: string): FakeNodeInit {
	return {
		id,
		type: "INSTANCE",
		name: "Button",
		mainId,
		componentProperties: {
			Variant: { type: "VARIANT", value: values[0] },
			Size: { type: "VARIANT", value: values[1] },
			State: { type: "VARIANT", value: values[2] },
			"Show Icon#12:3": { type: "BOOLEAN", value: false },
			"Icon#12:4": { type: "INSTANCE_SWAP", value: "5:1" },
			"Label#12:5": { type: "TEXT", value: label },
		},
	};
}

function toolbarDoc() {
	const doc = acmeDocument();
	doc.pages.push({
		name: "Toolbar",
		children: [
			{
				id: "70:1",
				type: "FRAME",
				name: "Toolbar",
				children: [
					btn("70:2", "10:37", ["Primary", "Large", "Disabled"], "Save"),
					btn("70:3", "10:37", ["Primary", "Large", "Disabled"], "Save"),
					btn("70:4", "10:31", ["Secondary", "Medium", "Default"], "Save, then continue"),
					btn("70:5", "10:34", ["Secondary", "Medium", "Default"], "Cancel"),
					{
						id: "70:6",
						type: "INSTANCE",
						name: "Badge",
						mainId: "10:20",
						componentProperties: { Variant: { type: "VARIANT", value: "Success" }, "Label#21:1": { type: "TEXT", value: "Paid" } },
					},
					{ id: "70:7", type: "INSTANCE", name: "Promo", mainId: "30:1" },
				],
			},
		],
	});
	return doc;
}

async function previewHarness(o: { version?: string; doc?: ReturnType<typeof acmeDocument> } = {}): Promise<Harness> {
	const h = await cliHarness({ ...o, doc: o.doc ?? toolbarDoc() });
	for (const f of [STALE, BAD, "src/components/NoDirective.figma.ts"]) fs.rmSync(path.join(h.root, f));
	fs.copyFileSync(path.join(FIXTURES, "golden", "Button.figma.ts"), path.join(h.root, "src/components/Button.figma.ts"));
	return h;
}

describe("figma_preview_code_connect", () => {
	it("asks to trust the CLI (with the token) on the first run; dedupes instances by tuple; marks what the CLI can't receive", async () => {
		const h = await previewHarness();
		const ask: Json = await h.preview({ mode: "instances", nodeId: "70:1" }, formCtx());
		expect(ask.resultType).toBe("input_required");
		const msg: string = Object.values(ask.inputRequests as Record<string, Json>)[0].params.message;
		expect(msg).toContain("runs with your Figma access token");
		expect(msg).toContain("sends template source and property values to Figma");
		expect(h.spawns).toEqual([]);

		const r = body(await h.preview({ mode: "instances", nodeId: "70:1" }, formCtx(answer(ask))));
		expect(r.mode).toBe("instances");
		const button = r.results.filter((x: Json) => x.file === "src/components/Button.figma.ts");
		expect(button).toHaveLength(3);
		expect(button[0]).toMatchObject({ nodeId: "10:30", instanceIds: ["70:2", "70:3"], success: true, renderedBy: "figma" });
		expect(button[0].props).toEqual({ Label: "Save", "Show Icon": false, Size: "Large", State: "Disabled", Variant: "Primary" });
		expect(button[0].approximations.map((a: Json) => a.kind)).toContain("preview-default-used"); // the Icon swap
		const comma = button.find((x: Json) => x.instanceIds.includes("70:4"));
		expect(comma.approximations.map((a: Json) => a.note).join(" ")).toMatch(/TEXT "Label": the value has a comma/);
		expect(r.results.find((x: Json) => x.file === BADGE)).toMatchObject({ nodeId: "10:20", success: true });
		expect(r.skipped).toEqual([{ nodeIds: ["70:7"], reason: expect.stringMatching(/No Code Connect/) }]);
		expect(r.budget).toMatchObject({ runs: 4, exhausted: false });

		const runs = runRecords(h.pkg).filter((x) => x.argv[1] === "preview");
		expect(runs).toHaveLength(4);
		const first = runs[0].argv;
		expect(first.slice(first.indexOf("--props"))).toEqual([
			"--props",
			"TEXT:Label=Save",
			"BOOLEAN:Show Icon=false",
			"VARIANT:Size=Large",
			"VARIANT:State=Disabled",
			"VARIANT:Variant=Primary",
		]);
		expect(first.indexOf("--skip-update-check")).toBeLessThan(first.indexOf("--props"));
		const commaRun = runs.find((x) => x.argv.includes("VARIANT:Variant=Secondary") && !x.argv.includes("TEXT:Label=Cancel"));
		expect(commaRun?.argv.some((a) => a.startsWith("TEXT:Label"))).toBe(false);
		expect(runs.every((x) => x.tokenSet)).toBe(true);
	});

	it("the run budget stops Figma runs; the rest is rendered locally", async () => {
		const h = await previewHarness();
		const r = body(await h.preview({ mode: "instances", nodeId: "70:1", maxRuns: 1 }));
		expect(r.budget).toMatchObject({ runs: 1, exhausted: true });
		expect(r.results.map((x: Json) => x.renderedBy)).toEqual(["figma", "local", "local", "local"]);
		expect(r.results[1].snippet).toContain("<Button");
		expect(r.results[1].note).toBe("preview budget reached; rendered locally");
		expect(r.notes.join(" ")).toMatch(/preview budget reached; rendered locally/);
		expect(runRecords(h.pkg).filter((x) => x.argv[1] === "preview")).toHaveLength(1);
	});

	it("requires a token; nothing is spawned without one", async () => {
		const h = await previewHarness();
		h.setToken(null);
		expect(await code(h.preview({ mode: "instances", nodeId: "70:1" }))).toBe("CC_TOKEN_MISSING");
		expect(h.spawns).toEqual([]);
	});

	it("combinations: files first, --max-combinations, then --unique and the property names last; --unique only when the CLI has it", async () => {
		const h = await previewHarness();
		const r = body(await h.preview({ mode: "combinations", files: [BADGE], properties: ["Variant"], maxCombinations: 12 }));
		expect(r.results.map((x: Json) => x.combinationLabel)).toEqual(["Size=Small", "Size=Large"]);
		const argv = runRecords(h.pkg).filter((x) => x.argv[1] === "preview")[0].argv;
		expect(argv[2]).toBe(path.join(h.root, BADGE));
		expect(argv.slice(argv.indexOf("--output"))).toEqual(["--output", "json", "--max-combinations", "12", "--skip-update-check", "--unique", "Variant"]);

		const old = await previewHarness({ version: "1.5.0" });
		const r2 = body(await old.preview({ mode: "combinations", files: [BADGE] }));
		const argv2 = runRecords(old.pkg).filter((x) => x.argv[1] === "preview")[0].argv;
		expect(argv2).toContain("--all");
		expect(argv2).not.toContain("--unique");
		expect(argv2).not.toContain("--max-combinations");
		expect(r2.notes.join(" ")).toMatch(/no --unique option/);
		expect(await code(old.preview({ mode: "combinations", files: [BADGE], maxCombinations: 5 }))).toBe("CC_CLI_TOO_OLD");

		const tooOld = await previewHarness({ version: "1.4.4" });
		expect(await code(tooOld.preview({ mode: "instances", nodeId: "70:1" }))).toBe("CC_CLI_TOO_OLD");
		expect(await code(h.preview({ mode: "combinations" }))).toBe("CC_INPUT_INVALID");
	});
});

// ---------------------------------------------------------------------------
// Unpublish
// ---------------------------------------------------------------------------

describe("figma_unpublish_code_connect", () => {
	it("node mode: the dry run spawns nothing; the real run passes --node and --label and never --dry-run", async () => {
		const h = await cliHarness();
		const url = figmaUrl("10:20");
		const dry = body(await h.unpublish({ mode: "node", figmaUrl: url, label: "React" }));
		expect(dry).toMatchObject({ dryRun: true, mode: "node", count: 1, targets: [{ url, label: "React", component: "Badge" }] });
		expect(h.spawns).toEqual([]);
		expect(await code(h.unpublish({ mode: "node", figmaUrl: url }))).toBe("CC_INPUT_INVALID");

		const ask: Json = await h.unpublish({ mode: "node", figmaUrl: url, label: "React", dryRun: false, planId: dry.planId }, formCtx());
		const msg: string = Object.values(ask.inputRequests as Record<string, Json>)[0].params.message;
		expect(msg).toMatch(/^Remove the published Code Connect for Badge/);
		expect(msg).toContain("may have come from another repo or from Figma's UI");
		expect(h.spawns).toEqual([]);

		const real = body(await h.unpublish({ mode: "node", figmaUrl: url, label: "React", dryRun: false, planId: dry.planId }, formCtx(answer(ask))));
		expect(real.unpublish).toEqual({ ok: true, deleted: [{ url, label: "React" }], failed: [], noneFound: false });
		const [run] = runRecords(h.pkg);
		expect(run.argv).toEqual(expect.arrayContaining(["unpublish", "--node", url, "--label", "React"]));
		expect(run.argv).not.toContain("--dry-run");
		expect(run.tokenSet).toBe(true);
		expect(JSON.parse(run.config as string).codeConnect).toEqual({ include: [], exclude: ["node_modules/**"], parser: "html", label: "React" });
	});

	it("files mode on a v2 parser:react repo with legacy files: targets and planId via the CLI's own dry run, then the real run", async () => {
		const h = await cliHarness({ fixture: "repo-v1" });
		const dry = body(await h.unpublish({ mode: "files" }));
		expect(dry.targets).toEqual([
			{ url: "https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=30-1", label: "React", component: "Button" },
			{ url: "https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=30-2", label: "React", component: "IconButton" },
		]);
		expect(dry.planId).toMatch(/^ccp_/);
		const dryRun = runRecords(h.pkg).find((r) => r.argv[1] === "unpublish");
		expect(dryRun?.argv).toContain("--dry-run");
		expect(dryRun?.tokenSet).toBe(false);

		const real = body(await h.unpublish({ mode: "files", dryRun: false, planId: dry.planId }));
		expect(real.unpublish.ok).toBe(true);
		const last = runRecords(h.pkg).filter((r) => r.argv[1] === "unpublish").pop();
		expect(last?.argv).not.toContain("--dry-run");
		expect(last?.tokenSet).toBe(true);
	});

	it("files mode: when the CLI wouldn't list a planned file, the dry run fails and registers nothing", async () => {
		const h = await cliHarness();
		const r = await h.unpublish({ mode: "files", files: [BADGE, BAD] });
		expect(r.isError).toBe(true);
		expect(body(r)).toMatchObject({ code: "CC_CLI_FAILED" });
		expect(body(r).error).toMatch(/missing: src\/components\/Bad\.figma\.ts/);
	});

	it("a planId from publish isn't accepted by unpublish (and node ≠ files)", async () => {
		const h = await cliHarness();
		const pub = body(await h.publish({ files: [BADGE] }));
		expect(await code(h.unpublish({ mode: "files", files: [BADGE], dryRun: false, planId: pub.planId }))).toBe("CC_PLAN_UNKNOWN");
		const node = body(await h.unpublish({ mode: "node", figmaUrl: figmaUrl("10:20"), label: "React" }));
		expect(await code(h.unpublish({ mode: "files", files: [BADGE], dryRun: false, planId: node.planId }))).toBe("CC_PLAN_UNKNOWN");
	});
});

describe("Cloud Mode", () => {
	it("the CLI tools refuse to run when deps say Cloud (defensive) and src/index.ts never imports them", async () => {
		const index = fs.readFileSync(path.join(SRC, "..", "index.ts"), "utf8");
		expect(index).not.toMatch(/codeconnect-cli-tools/);
		const h = await cliHarness();
		h.deps.isRemoteMode = true;
		expect(await code(h.publish({}))).toBe("CC_LOCAL_ONLY");
		expect(h.spawns).toEqual([]);
		expect(CAPS_KEY).toBe("io.modelcontextprotocol/clientCapabilities");
	});
});

// ---------------------------------------------------------------------------
// Review fixes (regressions)
// ---------------------------------------------------------------------------

type ToolFn = (a: Record<string, unknown>, ctx?: unknown) => Promise<Json>;
const askMessage = (r: Json): string => Object.values(r.inputRequests as Record<string, Json>)[0].params.message;

describe("trust gate: scope and the repository's name", () => {
	it("trust given in a token-less dry run doesn't cover preview: preview asks again with the token wording before any token run", async () => {
		const h = await previewHarness();
		const ask: Json = await h.publish({}, formCtx());
		expect(ask.resultType).toBe("input_required");
		expect(askMessage(ask)).toContain("(without your token)");
		expect(askMessage(ask)).not.toContain("runs with your Figma access token");
		expect(body(await h.publish({}, formCtx(answer(ask)))).dryRun).toBe(true);

		const before = h.spawns.length;
		const again: Json = await h.preview({ mode: "combinations", files: [BADGE] }, formCtx());
		expect(again.resultType).toBe("input_required");
		expect(askMessage(again)).toContain("runs with your Figma access token");
		expect(askMessage(again)).toContain("api.figma.com");
		expect(h.spawns.slice(before).some((sp) => sp.env.FIGMA_ACCESS_TOKEN)).toBe(false);

		const done = body(await h.preview({ mode: "combinations", files: [BADGE] }, formCtx(answer(again))));
		expect(done.results.length).toBeGreaterThan(0);
		// Token trust covers the token-less runs too.
		const dryUnpublish: Json = await h.unpublish({ mode: "files", files: [BADGE] }, formCtx());
		expect(dryUnpublish.resultType).toBeUndefined();
	});

	it("the dialog names the repository folder (home as ~), so two repos with identical CLIs can be told apart", async () => {
		const a = await cliHarness();
		const b = await cliHarness();
		const msgA = askMessage(await a.publish({}, formCtx()));
		const msgB = askMessage(await b.publish({}, formCtx()));
		const shown = (root: string) => `"~/${path.basename(path.dirname(root))}/${path.basename(root)}"`;
		expect(msgA).toContain(shown(fs.realpathSync(a.root)));
		expect(msgB).toContain(shown(fs.realpathSync(b.root)));
		expect(msgA).not.toBe(msgB);
	});
});

describe("plans: same arguments, bound options, fresh parse, cross-server", () => {
	it("a real run that leaves out a dry-run argument is told which one, before anything is spawned; next says to repeat them", async () => {
		const h = await cliHarness();
		const dry = body(await h.publish({ files: [BADGE] }));
		expect(dry.next).toMatch(/same arguments as this dry run, plus dryRun: false and planId/);
		const before = runRecords(h.pkg).length;
		const r = body(await h.publish({ dryRun: false, planId: dry.planId }));
		expect(r.code).toBe("CC_PLAN_MISMATCH");
		expect(r.error).toMatch(/^files differs from the dry run/);
		expect(r.hint).toMatch(/same arguments as the dry run/);
		expect(runRecords(h.pkg).length).toBe(before);
		expect(body(await h.publish({ files: [BADGE], dryRun: false, planId: dry.planId })).publish.ok).toBe(true);

		const un = body(await h.unpublish({ mode: "files", files: [BADGE] }));
		expect(un.next).toMatch(/same arguments as this dry run/);
		const u = body(await h.unpublish({ mode: "files", dryRun: false, planId: un.planId }));
		expect(u).toMatchObject({ code: "CC_PLAN_MISMATCH", error: expect.stringMatching(/^files differs/) });
	});

	it("force, label, batchSize and allowUnreadableFiles are bound to the plan; requested flags reach the CLI's argv", async () => {
		const h = await cliHarness();
		const dry = body(await h.publish({ files: [BADGE] }));
		for (const change of [{ force: true }, { label: "Vue" }, { batchSize: 10 }, { allowUnreadableFiles: true }]) {
			expect({ change, code: await code(h.publish({ files: [BADGE], dryRun: false, planId: dry.planId, ...change })) }).toEqual({ change, code: "CC_PLAN_MISMATCH" });
		}
		expect(spawnedSubs(h)).not.toContain("publish");
		const node = body(await h.unpublish({ mode: "node", figmaUrl: figmaUrl("10:20"), label: "React" }));
		expect(await code(h.unpublish({ mode: "node", figmaUrl: figmaUrl("10:20"), label: "Vue", dryRun: false, planId: node.planId }))).toBe("CC_PLAN_MISMATCH");

		const opts = { files: [BADGE], force: true, batchSize: 7, label: "Vue" };
		const flagged = body(await h.publish(opts));
		await h.publish({ ...opts, dryRun: false, planId: flagged.planId });
		const argv = runRecords(h.pkg).filter((x) => x.argv[1] === "publish").pop()?.argv ?? [];
		expect(argv.slice(argv.indexOf("--label"), argv.indexOf("--label") + 2)).toEqual(["--label", "Vue"]);
		expect(argv).toContain("--force");
		expect(argv.slice(argv.indexOf("--batch-size"), argv.indexOf("--batch-size") + 2)).toEqual(["--batch-size", "7"]);
	});

	it("a helper the template imports, edited after the dry run, is caught by the fresh parse before publishing", async () => {
		const h = await cliHarness();
		const helper = path.join(h.root, "src/components/helpers.ts");
		fs.writeFileSync(helper, "export const tag = 'Badge'\n");
		const badge = path.join(h.root, BADGE);
		fs.writeFileSync(badge, fs.readFileSync(badge, "utf8").replace("import figma from 'figma'", "import figma from 'figma'\nimport { tag } from './helpers'"));
		const dry = body(await h.publish({ files: [BADGE] }));
		expect(dry.docs).toHaveLength(1);
		fs.writeFileSync(helper, "export const tag = 'Something else entirely'\n");
		const r = body(await h.publish({ files: [BADGE], dryRun: false, planId: dry.planId }));
		expect(r.code).toBe("CC_PLAN_MISMATCH");
		expect(spawnedSubs(h)).not.toContain("publish");

		// Unchanged files: the pass that publishes parses once more, right before publishing.
		fs.writeFileSync(helper, "export const tag = 'Badge'\n");
		const fresh = body(await h.publish({ files: [BADGE] }));
		const subsBefore = spawnedSubs(h).length;
		expect(body(await h.publish({ files: [BADGE], dryRun: false, planId: fresh.planId })).publish.ok).toBe(true);
		expect(spawnedSubs(h).slice(subsBefore)).toEqual(["parse", "publish"]);
	});

	it("a dry run on one server instance and the real publish on another find the same plan and trust", async () => {
		const h = await cliHarness();
		const other: Record<string, ToolFn> = {};
		registerCodeConnectCliTools({ registerTool: (n: string, _c: unknown, fn: ToolFn) => (other[n] = fn) } as never, h.deps);
		const trust: Json = await h.publish({ files: [BADGE] }, formCtx());
		const dry = body(await h.publish({ files: [BADGE] }, formCtx(answer(trust))));
		const args = { repoRoot: h.root, files: [BADGE], dryRun: false, planId: dry.planId };
		const ask: Json = await other.figma_publish_code_connect(args, formCtx());
		expect(Object.keys(ask.inputRequests)[0]).toBe(`confirm_publish_code_connect_${dry.planId}`);
		const done = body(await other.figma_publish_code_connect(args, formCtx(answer(ask))));
		expect(done.publish.ok).toBe(true);
		expect(runRecords(h.pkg).filter((x) => x.argv[1] === "publish")).toHaveLength(1);
		const dryB: Json = await other.figma_unpublish_code_connect({ repoRoot: h.root, mode: "files", files: [BADGE] }, formCtx());
		expect(dryB.resultType).toBeUndefined();
	});
});

describe("the publish lint gate fails closed", () => {
	it("Figma unreadable on the real run blocks (unless ignoreLintErrors); a failing bridge falls back to REST when a token is set", async () => {
		const h = await cliHarness();
		const dry = body(await h.publish({ files: [BADGE] }));
		expect(dry.lint.errors).toBe(0);
		const real = h.deps.getDesktopConnector;
		h.deps.getDesktopConnector = async () => {
			throw new Error("No plugin connected");
		};
		const blocked = body(await h.publish({ files: [BADGE], dryRun: false, planId: dry.planId }));
		expect(blocked.code).toBe("CC_LINT_BLOCKED");
		expect(blocked.error).toMatch(/couldn't be linted against the live Figma components/);
		expect(spawnedSubs(h)).not.toContain("publish");
		expect(body(await h.publish({ files: [BADGE], dryRun: false, planId: dry.planId, ignoreLintErrors: true })).publish.ok).toBe(true);
		h.deps.getDesktopConnector = real;

		const viaRest = await cliHarness({ api: makeRest(acmeDocument()) });
		const d2 = body(await viaRest.publish({ files: [BADGE] }));
		viaRest.deps.getDesktopConnector = async () => ({ executeCodeViaUI: async () => ({ success: false, error: "Execution timed out" }) });
		viaRest.deps.getConnectedFiles = () => [{ fileKey: "AbCdEfGhIjKlMnOpQrStUv" }];
		expect(body(await viaRest.publish({ files: [BADGE], dryRun: false, planId: d2.planId })).publish.ok).toBe(true);
	});

	it("lint: false on the real run doesn't skip errors the dry run found; a fileKey that leaves docs unlinted blocks and is said in the dry run", async () => {
		const h = await cliHarness();
		const dry = body(await h.publish({ files: [BADGE, STALE] }));
		expect(dry.lint.errors).toBeGreaterThan(0);
		const off = body(await h.publish({ files: [BADGE, STALE], dryRun: false, planId: dry.planId, lint: false }));
		expect(off.code).toBe("CC_LINT_BLOCKED");
		expect(off.error).toMatch(/lint: false doesn't skip them/);
		expect(dry.next).toMatch(/add ignoreLintErrors: true to the real run \(no new dry run needed\)/);

		const other = "ZzZzZzZzZzZzZzZzZzZz";
		const scoped = body(await h.publish({ files: [BADGE], fileKey: other }));
		expect(scoped.notes.join(" ")).toMatch(/another Figma file than fileKey/);
		expect(scoped.notes.join(" ")).toMatch(/the real publish refuses until they can be/);
		expect(await code(h.publish({ files: [BADGE], fileKey: other, dryRun: false, planId: scoped.planId }))).toBe("CC_LINT_BLOCKED");
		expect(spawnedSubs(h)).not.toContain("publish");
	});

	it("lint: false after a dry run that couldn't read Figma doesn't publish a known error (needs ignoreLintErrors, which the confirm then states)", async () => {
		const h = await cliHarness();
		const real = h.deps.getDesktopConnector;
		h.deps.getDesktopConnector = async () => {
			throw new Error("No plugin connected");
		};
		const dry = body(await h.publish({ files: [BADGE, STALE] }));
		expect(dry.lint).toHaveProperty("skipped");
		expect(dry.notes.join(" ")).toMatch(/the real publish refuses until they can be/);
		h.deps.getDesktopConnector = real;

		const off = body(await h.publish({ files: [BADGE, STALE], dryRun: false, planId: dry.planId, lint: false }));
		expect(off.code).toBe("CC_LINT_BLOCKED");
		expect(off.error).toMatch(/No dry run of this plan linted every doc/);
		expect(off.hint).toMatch(/lint on \(the default\)|ignoreLintErrors: true/);
		// With lint on, the real run finds the error itself.
		const on = body(await h.publish({ files: [BADGE, STALE], dryRun: false, planId: dry.planId }));
		expect(on.code).toBe("CC_LINT_BLOCKED");
		expect(on.error).toMatch(/E_UNKNOWN_PROPERTY/);
		expect(spawnedSubs(h)).not.toContain("publish");

		const ask: Json = await h.publish({ files: [BADGE, STALE], dryRun: false, planId: dry.planId, lint: false, ignoreLintErrors: true }, formCtx());
		const msg: string = ask.inputRequests[`confirm_publish_code_connect_${dry.planId}`].params.message;
		expect(msg).toMatch(/The files weren't all linted against the live components \(lint: false, ignoreLintErrors\)\.$/);
		const done = body(await h.publish({ files: [BADGE, STALE], dryRun: false, planId: dry.planId, lint: false, ignoreLintErrors: true }, formCtx(answer(ask))));
		expect(done.publish.ok).toBe(true);
	});

	it("a later dry run that lints less (fileKey elsewhere) can't erase an error an earlier dry run of the same plan found", async () => {
		const h = await cliHarness();
		const first = body(await h.publish({ files: [BADGE, STALE] }));
		expect(first.lint.issues.map((i: Json) => i.code)).toContain("E_UNKNOWN_PROPERTY");
		const scoped = body(await h.publish({ files: [BADGE, STALE], fileKey: "ZzZzZzZzZzZzZzZzZzZz" }));
		// fileKey isn't part of the plan: same planId, and its lint saw no live errors.
		expect(scoped.planId).toBe(first.planId);
		expect(scoped.lint).toMatchObject({ errors: 0 });
		const off = body(await h.publish({ files: [BADGE, STALE], dryRun: false, planId: first.planId, lint: false }));
		expect(off.code).toBe("CC_LINT_BLOCKED");
		expect(off.error).toMatch(/A dry run of this plan found 1 lint error in the files to publish; lint: false doesn't skip them/);
		expect(spawnedSubs(h)).not.toContain("publish");

		// Ignoring them is possible, and the confirm names the count instead of "weren't linted".
		const ask: Json = await h.publish({ files: [BADGE, STALE], dryRun: false, planId: first.planId, lint: false, ignoreLintErrors: true }, formCtx());
		const msg: string = ask.inputRequests[`confirm_publish_code_connect_${first.planId}`].params.message;
		expect(msg).toMatch(/A dry run found 1 lint error in these files; it is being ignored \(ignoreLintErrors\) and weren't checked again\.$/);
	});

	it("lint: false is honored when a dry run of the plan linted every doc and found nothing; a dry run with lint: false itself doesn't count", async () => {
		const h = await cliHarness();
		const clean = body(await h.publish({ files: [BADGE] }));
		expect(clean.lint).toMatchObject({ errors: 0 });
		const calls = h.connectorCalls;
		const ask: Json = await h.publish({ files: [BADGE], dryRun: false, planId: clean.planId, lint: false }, formCtx());
		expect(h.connectorCalls).toBe(calls); // Figma isn't read again
		const msg: string = ask.inputRequests[`confirm_publish_code_connect_${clean.planId}`].params.message;
		expect(msg).toMatch(/This run skipped lint \(lint: false\); the dry run linted every doc against the live components and found no errors\.$/);
		expect(body(await h.publish({ files: [BADGE], dryRun: false, planId: clean.planId, lint: false }, formCtx(answer(ask)))).publish.ok).toBe(true);

		resetCliToolState();
		const h2 = await cliHarness();
		const unlinted = body(await h2.publish({ files: [BADGE], lint: false }));
		expect(unlinted.lint).toEqual({ skipped: "lint: false" });
		expect(unlinted.notes.join(" ")).toMatch(/lint: false: the docs weren't linted, so the real publish lints them .* or needs ignoreLintErrors: true/);
		expect(await code(h2.publish({ files: [BADGE], dryRun: false, planId: unlinted.planId, lint: false }))).toBe("CC_LINT_BLOCKED");
		// With lint on, the real run lints for itself and publishes.
		expect(body(await h2.publish({ files: [BADGE], dryRun: false, planId: unlinted.planId })).publish.ok).toBe(true);
	});
});

describe("preview: a TEXT value too long for the command line", () => {
	it("is left at its default and marked approximate; the other instances still render", async () => {
		const doc = toolbarDoc();
		(doc.pages[3].children[0].children as FakeNodeInit[]).push({
			id: "70:8",
			type: "INSTANCE",
			name: "Badge",
			mainId: "10:20",
			componentProperties: { Variant: { type: "VARIANT", value: "Danger" }, "Label#21:1": { type: "TEXT", value: "x".repeat(5000) } },
		});
		const h = await previewHarness({ doc });
		const r = await h.preview({ mode: "instances", nodeId: "70:1" });
		expect(r.isError).toBeUndefined();
		const out = body(r);
		const long = out.results.find((x: Json) => x.instanceIds?.includes("70:8"));
		expect(long.success).toBe(true);
		expect(long.approximations.map((a: Json) => a.note).join(" ")).toMatch(/too long to pass on the command line/);
		expect(out.results.filter((x: Json) => x.file === "src/components/Button.figma.ts").length).toBeGreaterThan(0);
	});
});

