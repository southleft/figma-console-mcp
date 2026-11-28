/**
 * Code Connect tool handlers (spec §6.1–6.3, §10.2 tools.test.ts): generate,
 * map and audit against a mock server, a connector that runs the real plugin
 * scripts on the fake Plugin API, a fake REST API, temp copies of the fixture
 * repos, and a fake process port that records every spawn.
 */

const mockLog = { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() };
jest.mock("../../src/core/logger", () => ({ createChildLogger: () => mockLog, logger: mockLog }));

import * as fs from "node:fs";
import * as path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { Client as V1Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport as V1InMemory } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer as V1McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { AUDIT_SCHEMA, GENERATE_SCHEMA, MAP_SCHEMA, registerCodeConnectTools } from "../../src/core/codeconnect-tools";
import type { ExecPort } from "../../src/core/codeconnect/exec-port";
import type { CcFigmaApi, ConnectedFile } from "../../src/core/codeconnect/figma-context";
import { createNodeFsPort } from "../../src/core/codeconnect/fs-port";
import { clearIndexCacheForTesting } from "../../src/core/codeconnect/index-cache";
import { clearLibraryCacheForTesting } from "../../src/core/codeconnect/resolve-library";
import type { InlineFile } from "../../src/core/codeconnect/types";
import { withToolIdentity } from "../../src/core/identity";
import { defaultTaskStore, installTasks, TASKS_EXTENSION_ID } from "../../src/core/tasks";
import { containsAnyTypeSchema, zodToJsonSchema } from "../helpers/schema";
import { type FakeFigmaOptions, type FakeNodeInit, fakeConnector, makeFigma } from "./fake-figma";
import { makeRest } from "./fake-rest";
import { acmeDocument } from "./figma-doc";
import { cleanupTempDirs, copyFixture, FILE_KEY, FIXTURES, figmaUrl, makeTempDir, writeFiles } from "./helpers";

// Some tests spawn real child processes or read whole fixture repos; under a loaded CI
// machine the default 5 s per test is too tight. Timing assertions inside stay explicit.
jest.setTimeout(60_000);

// biome-ignore lint/suspicious/noExplicitAny: results are read as loose JSON in assertions
type Json = any;
type Handler = (args: Record<string, unknown>, ctx?: unknown) => Promise<Json>;
const body = (r: Json) => JSON.parse(r.content[0].text);
const read = (rel: string) => fs.readFileSync(path.join(FIXTURES, rel), "utf8");

const LIB_KEY = "LiBrArYkEy0123456789";
const CC_NAMES = ["figma_audit_code_connect", "figma_generate_code_connect", "figma_get_code_connect_map"];

interface Spawn {
	cmd: string;
	args: string[];
}

function fakeExec(): { exec: ExecPort; spawns: Spawn[] } {
	const spawns: Spawn[] = [];
	const exec: ExecPort = {
		host: { execPath: process.execPath, platform: process.platform, homedir: "/nonexistent-home-cc", tmpdir: makeTempDir("cc-exec-"), isElectron: false },
		async spawn(cmd, args) {
			spawns.push({ cmd, args });
			// Every git read fails: no remote, so // source= stays relative.
			return { exitCode: 1, signal: null, timedOut: false, cancelled: false, overflow: false, stdout: "", stderr: "fatal: not a git repository", durationMs: 1 };
		},
	};
	return { exec, spawns };
}

interface HarnessOptions {
	remote?: boolean;
	doc?: FakeFigmaOptions;
	bridge?: boolean;
	connector?: { executeCodeViaUI(code: string, timeoutMs?: number, fileKey?: string): Promise<unknown> };
	api?: CcFigmaApi | null;
	connectedFiles?: ConnectedFile[];
	envRoot?: string;
}

function harness(o: HarnessOptions = {}) {
	const { figma } = makeFigma(o.doc ?? acmeDocument());
	const conn = fakeConnector(figma);
	const connector = o.connector ?? conn;
	const { exec, spawns } = fakeExec();
	const tools: Record<string, Handler> = {};
	const server = {
		registerTool: (name: string, _cfg: unknown, h: Handler) => {
			tools[name] = h;
		},
	};
	registerCodeConnectTools(server as never, {
		isRemoteMode: o.remote ?? false,
		...(o.bridge === false ? {} : { getDesktopConnector: async () => connector }),
		...(o.api ? { getFigmaAPI: async () => o.api as CcFigmaApi } : {}),
		...(o.connectedFiles ? { getConnectedFiles: () => o.connectedFiles as ConnectedFile[] } : {}),
		ports: { fs: createNodeFsPort, exec: async () => exec },
		envRoot: () => o.envRoot,
	});
	return {
		tools,
		conn,
		spawns,
		generate: (a: Record<string, unknown>, ctx?: unknown) => tools.figma_generate_code_connect(a, ctx),
		map: (a: Record<string, unknown>, ctx?: unknown) => tools.figma_get_code_connect_map(a, ctx),
		audit: (a: Record<string, unknown>, ctx?: unknown) => tools.figma_audit_code_connect(a, ctx),
	};
}

/** A fake @figma/code-connect whose cli.js leaves a marker if anything runs it. */
function installFakeCli(root: string, version = "2.1.1"): string {
	const marker = path.join(root, "CLI_RAN_MARKER");
	writeFiles(root, {
		"node_modules/@figma/code-connect/package.json": JSON.stringify({ name: "@figma/code-connect", version }),
		"node_modules/@figma/code-connect/dist/cli.js": `require("fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`,
		"node_modules/@figma/code-connect/figma-types-no-require.d.ts": "export {};\n",
	});
	return marker;
}

/** The inline repo used by the map tests: Button (golden) and Badge templates. */
function mapFiles(): InlineFile[] {
	return [
		{ path: "figma.config.json", content: JSON.stringify({ codeConnect: { include: ["src/**/*.figma.ts"], label: "React" } }) },
		{ path: "src/Button.figma.ts", content: read("golden/Button.figma.ts") },
		{ path: "src/Badge.figma.ts", content: read("repo-react/src/components/Badge.figma.ts") },
	];
}

/** A small library file served over REST, holding the set behind the remote "Remote Button" main. */
function libraryRest() {
	const doc: FakeFigmaOptions = {
		fileKey: LIB_KEY,
		fileName: "Acme Library",
		pages: [
			{
				name: "Components",
				children: [
					{
						id: "50:1",
						type: "COMPONENT_SET",
						name: "Remote Button",
						key: "remotesetkey",
						componentPropertyDefinitions: {
							Size: { type: "VARIANT", defaultValue: "Small", variantOptions: ["Small", "Large"] },
							"Label#9:1": { type: "TEXT", defaultValue: "Go" },
						},
						children: [
							{
								id: "50:2",
								type: "COMPONENT",
								name: "Size=Small",
								key: "remotevariantkey",
								variantProperties: { Size: "Small" },
								children: [{ id: "50:3", type: "TEXT", name: "Label", characters: "Go", componentPropertyReferences: { characters: "Label#9:1" } }],
							},
							{ id: "50:4", type: "COMPONENT", name: "Size=Large", key: "remotevariantlarge", variantProperties: { Size: "Large" } },
						],
					},
				],
			},
		],
	};
	return makeRest(doc, { fileKey: LIB_KEY, published: { remotevariantkey: { file_key: LIB_KEY, node_id: "50:2", setNodeId: "50:1" } } });
}

beforeEach(() => {
	clearLibraryCacheForTesting();
	clearIndexCacheForTesting();
});
afterEach(() => {
	cleanupTempDirs();
	jest.clearAllMocks();
});

// ---------------------------------------------------------------------------
// Registration and schemas
// ---------------------------------------------------------------------------

describe("registration", () => {
	it("registers exactly generate, map and audit in Local and Cloud Mode", () => {
		for (const remote of [false, true]) {
			const { tools } = harness({ remote });
			expect(Object.keys(tools).sort()).toEqual(CC_NAMES);
		}
	});

	it("codeconnect-tools.ts holds exactly the three Cloud tool names as quoted literals; src/index.ts doesn't import the CLI tools", () => {
		const src = fs.readFileSync(path.join(__dirname, "..", "..", "src", "core", "codeconnect-tools.ts"), "utf8");
		const names = new Set([...src.matchAll(/"fig(?:ma|jam)_[a-z_]+"/g)].map((m) => m[0].slice(1, -1)));
		expect([...names].sort()).toEqual(CC_NAMES);
		const index = fs.readFileSync(path.join(__dirname, "..", "..", "src", "index.ts"), "utf8");
		expect(index).not.toMatch(/codeconnect-cli-tools/);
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
		for (const schema of [GENERATE_SCHEMA, MAP_SCHEMA, AUDIT_SCHEMA]) {
			const json = zodToJsonSchema(schema);
			expect(containsAnyTypeSchema(json)).toEqual([]);
			expect(nulls(json)).toBe(0);
		}
	});

	it("lists and validates through a real v2 server, and registers on the v1 SDK the Cloud build uses", async () => {
		const server = new McpServer({ name: "t", version: "0" });
		registerCodeConnectTools(server, { isRemoteMode: false, envRoot: () => undefined });
		const [ct, st] = InMemoryTransport.createLinkedPair();
		await server.connect(st);
		const client = new Client({ name: "c", version: "0" });
		await client.connect(ct);
		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name).filter((n) => n.includes("code_connect")).sort()).toEqual(CC_NAMES);
		for (const t of tools) expect(t.inputSchema.type).toBe("object");
		const bad = await client.callTool({ name: "figma_generate_code_connect", arguments: { targets: [] } });
		expect(bad.isError).toBe(true);
		await client.close();
		await server.close();

		const v1 = new (withToolIdentity(V1McpServer))({ name: "cloud", version: "0" });
		registerCodeConnectTools(v1 as never, { isRemoteMode: true });
		const [ct1, st1] = V1InMemory.createLinkedPair();
		await v1.connect(st1);
		const c1 = new V1Client({ name: "c", version: "0" });
		await c1.connect(ct1);
		const listed = await c1.listTools();
		expect(listed.tools.map((t) => t.name).sort()).toEqual(CC_NAMES);
		const r = await c1.callTool({ name: "figma_get_code_connect_map", arguments: {} });
		expect(r.isError).toBe(true);
		expect(JSON.parse((r.content as Array<{ text: string }>)[0].text).code).toBe("CC_DOCS_REQUIRED");
		await c1.close();
		await v1.close();
	});
});

// ---------------------------------------------------------------------------
// figma_generate_code_connect
// ---------------------------------------------------------------------------

describe("figma_generate_code_connect", () => {
	it("an @lit/react wrapper takes its props from the Custom Elements Manifest, or says to pass one", async () => {
		const wrapper = "'use client';\nimport { createComponent } from '@lit/react';\nimport { AcmeButton as WebButton } from '@acme/wc/button';\nimport React from 'react';\nexport const WcButton = createComponent({ react: React, tagName: 'acme-button', elementClass: WebButton });\n";
		const root = copyFixture("repo-react");
		writeFiles(root, { "src/components/WcButton.tsx": wrapper });
		const h = harness();
		const target = { nodeId: "10:30", codeComponent: { path: "src/components/WcButton.tsx", exportName: "WcButton" } };
		const without = body(await h.generate({ repoRoot: root, targets: [target] }));
		expect(without.results[0].code.props).toEqual([]);
		expect(JSON.stringify(without)).toMatch(/wraps the custom element AcmeButton with @lit\/react[^"]*manifestPath/);
		const cem = fs.readFileSync(path.join(FIXTURES, "repo-wc/custom-elements.json"), "utf8");
		const withCem = body(await h.generate({ repoRoot: root, manifestJson: cem, targets: [target] }));
		const res = withCem.results[0];
		expect(res.code).toMatchObject({ framework: "react", exportName: "WcButton", confidence: "high" });
		expect(res.code.props.map((p: { name: string }) => p.name)).toEqual(expect.arrayContaining(["size", "variant", "disabled"]));
		expect(res.mapping.find((m: { figmaProperty: string }) => m.figmaProperty === "Size")).toMatchObject({ codeProp: "size" });
	});

	it("write:false writes nothing; write:true writes; a repeat reports existed/existingMatches; overwrite replaces", async () => {
		const root = copyFixture("repo-react");
		const h = harness();
		const target = path.join(root, "src/components/Button.figma.ts");

		const dry = body(await h.generate({ repoRoot: root, targets: [{ nodeId: "10:30" }] }));
		const r0 = dry.results[0];
		expect(r0.status).toBe("generated");
		expect(r0.file.path).toBe("src/components/Button.figma.ts");
		expect(r0.file.written).toBe(false);
		expect(fs.existsSync(target)).toBe(false);
		expect(r0.file.content).toContain("// url=https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme-UI?node-id=10-30");
		expect(r0.file.content).toContain("import { Button } from \"@acme/ui\"");
		expect(r0.code).toMatchObject({ found: true, exportName: "Button", discoveredBy: "existing-doc", importSource: "config" });
		expect(r0.figma.properties.map((p: { name: string }) => p.name)).toContain("Size");
		expect(r0.mapping.find((m: { figmaProperty: string }) => m.figmaProperty === "Size")).toMatchObject({ codeProp: "size" });
		expect(r0.file.source).toEqual({ value: "src/components/Button.tsx", form: "relative" });
		expect(dry.summary).toEqual({ generated: 1, skeleton: 0, errors: 0, written: 0 });

		const wrote = body(await h.generate({ repoRoot: root, write: true, targets: [{ nodeId: "10:30" }] }));
		expect(wrote.results[0].file.written).toBe(true);
		expect(fs.readFileSync(target, "utf8")).toBe(r0.file.content);

		const again = body(await h.generate({ repoRoot: root, write: true, targets: [{ nodeId: "10:30" }] }));
		expect(again.results[0].file).toMatchObject({ written: false, existed: true, existingMatches: true });

		fs.writeFileSync(target, "// changed by hand\n");
		const kept = body(await h.generate({ repoRoot: root, write: true, targets: [{ nodeId: "10:30" }] }));
		expect(kept.results[0].file).toMatchObject({ written: false, existed: true, existingMatches: false });
		expect(fs.readFileSync(target, "utf8")).toBe("// changed by hand\n");

		const over = body(await h.generate({ repoRoot: root, write: true, overwrite: true, targets: [{ nodeId: "10:30" }] }));
		expect(over.results[0].file).toMatchObject({ written: true, existed: true });
		expect(fs.readFileSync(target, "utf8")).toBe(r0.file.content);
	});

	it("outputPath outside root or with the wrong extension is rejected for that target", async () => {
		const root = copyFixture("repo-react");
		const h = harness();
		const r = body(
			await h.generate({
				repoRoot: root,
				targets: [
					{ nodeId: "10:30", outputPath: "../outside/Button.figma.ts" },
					{ nodeId: "10:20", outputPath: "src/components/Badge.tsx" },
					{ nodeId: "10:50", outputPath: "src/figma/Card.figma.ts" },
				],
			}),
		);
		expect(r.results.map((x: { status: string }) => x.status)).toEqual(["error", "error", "generated"]);
		expect(r.results[0].error.code).toBe("CC_PATH_OUTSIDE_ROOT");
		expect(r.results[1].error.code).toBe("CC_PATH_NOT_CODE_CONNECT");
		expect(r.results[0].file).toBeUndefined();
	});

	it("a default path steered outside root by include, or through a symlinked folder, is refused before any read or write", async () => {
		const root = copyFixture("repo-react");
		const outside = makeTempDir("cc-outside-");
		fs.writeFileSync(path.join(root, "figma.config.json"), JSON.stringify({ codeConnect: { include: ["../outside/**/*.figma.ts"], label: "React" } }));
		const h = harness();
		const r = body(await h.generate({ repoRoot: root, write: true, targets: [{ nodeId: "10:30" }] }));
		expect(r.results[0].status).toBe("error");
		expect(r.results[0].error.code).toBe("CC_PATH_OUTSIDE_ROOT");

		fs.writeFileSync(path.join(root, "figma.config.json"), JSON.stringify({ codeConnect: { include: ["src/**/*.figma.ts"], label: "React" } }));
		fs.symlinkSync(outside, path.join(root, "src", "linked"));
		const viaLink = body(await h.generate({ repoRoot: root, write: true, targets: [{ nodeId: "10:30", outputPath: "src/linked/Button.figma.ts" }] }));
		expect(viaLink.results[0].error.code).toBe("CC_PATH_OUTSIDE_ROOT");
		expect(fs.readdirSync(outside)).toEqual([]);
	});

	it("Cloud Mode: write or repoRoot → CC_LOCAL_ONLY; codeSource + files returns content using nested docs from files", async () => {
		const h = harness({ remote: true });
		for (const extra of [{ write: true }, { repoRoot: "/tmp/x" }, { project: "web" }, { contractsDir: "contracts" }]) {
			const r = await h.generate({ targets: [{ nodeId: "10:90" }], codeSource: "export {}", ...extra });
			expect(r.isError).toBe(true);
			expect(body(r).code).toBe("CC_LOCAL_ONLY");
		}
		const files: InlineFile[] = [
			{ path: "figma.config.json", content: JSON.stringify({ codeConnect: { include: ["src/**/*.figma.ts"], label: "React" } }) },
			{ path: "src/Button.figma.ts", content: read("golden/Button.figma.ts") },
		];
		const r = body(
			await h.generate({
				targets: [{ nodeId: "10:90" }],
				codeSource: read("code/ButtonGroup.tsx"),
				codeSourcePath: "src/components/ButtonGroup.tsx",
				files,
			}),
		);
		const res = r.results[0];
		expect(res.status).toBe("generated");
		expect(res.file.written).toBe(false);
		expect(res.file.content).toContain("node.codeConnectId() === 'button'");
		expect(res.file.content).not.toContain("/// <reference");
		expect(res.warnings.join(" ")).toMatch(/repoUrl/);
		expect(r.cli).toEqual({ found: false });
		expect(h.spawns).toEqual([]);
	});

	it("never writes a skeleton; 3 targets with one failing give 2 results and 1 error", async () => {
		const root = copyFixture("repo-react");
		const h = harness();
		const r = body(await h.generate({ repoRoot: root, write: true, targets: [{ nodeId: "10:30" }, { nodeId: "30:1" }, { nodeId: "20:1" }] }));
		expect(r.results.map((x: { status: string }) => x.status)).toEqual(["generated", "skeleton", "error"]);
		expect(r.results[1].file.written).toBe(false);
		expect(fs.existsSync(path.join(root, r.results[1].file.path))).toBe(false);
		expect(r.results[2].error.code).toBe("CC_NODE_NOT_COMPONENT");
		expect(r.summary).toEqual({ generated: 1, skeleton: 1, errors: 1, written: 1 });
	});

	it("warns when include doesn't match the output path, and suggests a config when include is missing (with and without a config file)", async () => {
		const root = copyFixture("repo-react");
		const h = harness();
		const r = body(await h.generate({ repoRoot: root, targets: [{ nodeId: "10:30", outputPath: "figma/Button.figma.ts" }] }));
		expect(r.results[0].warnings.join("\n")).toContain('Add "figma/**/*.figma.ts" to codeConnect.include');
		expect(r.config.suggested).toBeUndefined();

		fs.writeFileSync(path.join(root, "figma.config.json"), JSON.stringify({ codeConnect: { label: "React" } }));
		const noInclude = body(await h.generate({ repoRoot: root, targets: [{ nodeId: "10:30" }] }));
		expect(noInclude.config.suggested).toEqual({ codeConnect: { include: ["src/components/**/*.figma.ts"], label: "React" } });
		expect(noInclude.config.issues.map((i: { code: string }) => i.code)).toContain("W_CONFIG_NO_INCLUDE");
		expect(fs.readFileSync(path.join(root, "figma.config.json"), "utf8")).not.toContain("include");

		fs.rmSync(path.join(root, "figma.config.json"));
		const noConfig = body(await h.generate({ repoRoot: root, targets: [{ nodeId: "10:30" }] }));
		expect(noConfig.config.path).toBeNull();
		expect(noConfig.config.suggested.codeConnect.include).toEqual(["src/components/**/*.figma.ts"]);
		expect(noConfig.results[0].warnings.join(" ")).toMatch(/no figma\.config\.json yet/);
		// Without a config label, templates publish as "Code": the React label must be called out.
		expect(noConfig.results[0].warnings.join(" ")).toMatch(/label "React".*"Code"/);
	});

	it("with the repo's CLI 2.x: types reference added, react-parser refused, and the CLI never runs", async () => {
		const root = copyFixture("repo-react");
		const marker = installFakeCli(root, "2.1.1");
		const h = harness();
		const r = body(await h.generate({ repoRoot: root, targets: [{ nodeId: "10:30" }] }));
		expect(r.cli).toEqual({ found: true, version: "2.1.1", path: "node_modules/@figma/code-connect", supportsTemplates: true });
		expect(r.results[0].file.content).toContain('/// <reference types="@figma/code-connect/figma-types-no-require" />');
		const legacy = body(await h.generate({ repoRoot: root, format: "react-parser", targets: [{ nodeId: "10:30" }] }));
		expect(legacy.results[0].status).toBe("error");
		expect(legacy.results[0].error.code).toBe("CC_FORMAT_UNSUPPORTED");
		expect(fs.existsSync(marker)).toBe(false);
		// Only read-only git commands, never node + cli.js.
		expect(h.spawns.length).toBeGreaterThan(0);
		for (const s of h.spawns) {
			expect(s.cmd).toBe("git");
			expect(s.args.join(" ")).not.toContain("cli.js");
		}
	});

	it("a CLI without figma-types-no-require.d.ts: the written file references no types (never figma-types' global require, never a missing file) and says to upgrade", async () => {
		for (const [version, files] of [
			["1.4.1", {}],
			["1.4.5", { "node_modules/@figma/code-connect/figma-types.d.ts": "declare function require(module: string): any;\n" }],
		] as Array<[string, Record<string, string>]>) {
			const root = copyFixture("repo-react");
			writeFiles(root, {
				"node_modules/@figma/code-connect/package.json": JSON.stringify({ name: "@figma/code-connect", version }),
				"node_modules/@figma/code-connect/dist/cli.js": "\n",
				...files,
			});
			const h = harness();
			const r = body(await h.generate({ repoRoot: root, write: true, targets: [{ nodeId: "10:30" }] }));
			const res = r.results[0];
			expect({ version, status: res.status, written: res.file.written }).toEqual({ version, status: "generated", written: true });
			const written = fs.readFileSync(path.join(root, res.file.path), "utf8");
			expect(written).not.toContain("/// <reference");
			expect([...res.warnings, ...(r.notes ?? [])].join(" ")).toMatch(new RegExp(`No types reference was added: the repo's @figma/code-connect ${version.replace(/\./g, "\\.")}`));
		}
	});

	it("CLI 1.x react-parser repo: emits a figma.connect file next to the component", async () => {
		const root = copyFixture("repo-react");
		installFakeCli(root, "1.5.3");
		const h = harness();
		const r = body(await h.generate({ repoRoot: root, format: "react-parser", targets: [{ nodeId: "10:30", codeComponent: { path: "src/components/Button.tsx" } }] }));
		expect(r.results[0].status).toBe("generated");
		expect(r.results[0].file.path).toBe("src/components/Button.figma.tsx");
		expect(r.results[0].file.content).toContain("figma.connect(Button,");
		expect(r.results[0].file.content).toContain("from './Button'");
	});

	it("a remote target resolves to its library over REST; without a token it is CC_REMOTE_UNRESOLVED", async () => {
		const root = copyFixture("repo-react");
		const withToken = harness({ api: libraryRest() });
		const r = body(await withToken.generate({ repoRoot: root, targets: [{ nodeId: "20:5", codeComponent: { path: "src/components/Button.tsx" } }] }));
		expect(r.results[0].status).toBe("generated");
		expect(r.results[0].figma).toMatchObject({ fileKey: LIB_KEY, nodeId: "50:1", type: "COMPONENT_SET" });
		expect(r.results[0].file.content).toContain(`// url=https://www.figma.com/design/${LIB_KEY}/Acme-Library?node-id=50-1`);

		clearLibraryCacheForTesting();
		const noToken = harness();
		const u = body(await noToken.generate({ repoRoot: root, targets: [{ nodeId: "20:5", codeComponent: { path: "src/components/Button.tsx" } }] }));
		expect(u.results[0].status).toBe("error");
		expect(u.results[0].error.code).toBe("CC_REMOTE_UNRESOLVED");
	});

	it("Card with a SLOT generates: the self-check accepts slot placeholders", async () => {
		const root = copyFixture("repo-react");
		const h = harness();
		const r = body(await h.generate({ repoRoot: root, targets: [{ nodeId: "10:50" }] }));
		const res = r.results[0];
		expect(res.status).toBe("generated");
		expect(res.file.content).toContain("instance.getSlot('Content')");
		expect(res.selfCheck.approximations.map((a: { kind: string }) => a.kind)).toContain("slot-placeholder");
	});

	it("selection target, Local Mode without repoRoot uses codeSource inline; write then needs repoRoot", async () => {
		const { figma } = makeFigma(acmeDocument({ selection: ["10:20"] }));
		const conn = fakeConnector(figma);
		const h = harness({ connector: conn });
		const r = body(await h.generate({ targets: [{}], codeSource: read("repo-react/src/components/Badge.tsx") }));
		expect(r.results[0].status).toBe("generated");
		expect(r.results[0].figma.name).toBe("Badge");
		expect(r.results[0].file.content).toContain("instance.getEnum('Variant'");
		const w = await h.generate({ targets: [{}], codeSource: "export {}", write: true });
		expect(body(w).code).toBe("CC_ROOT_REQUIRED");
		const none = await h.generate({ targets: [{ nodeId: "10:20" }] });
		expect(body(none).code).toBe("CC_ROOT_REQUIRED");
	});

	it("rejects codeSource with several targets and duplicate output paths", async () => {
		const root = copyFixture("repo-react");
		const h = harness();
		const many = await h.generate({ repoRoot: root, codeSource: "export {}", targets: [{ nodeId: "10:30" }, { nodeId: "10:20" }] });
		expect(body(many).code).toBe("CC_INPUT_TOO_LARGE");
		const dup = body(
			await h.generate({
				repoRoot: root,
				targets: [
					{ nodeId: "10:30", outputPath: "src/x/A.figma.ts" },
					{ nodeId: "10:50", outputPath: "src/x/A.figma.ts" },
				],
			}),
		);
		expect(dup.results[1].error.code).toBe("CC_PATH_CONFLICT");
	});

	it("CC_NOT_CONNECTED without bridge or token; repoRoot too broad is refused", async () => {
		const root = copyFixture("repo-react");
		const h = harness({ bridge: false });
		const r = await h.generate({ repoRoot: root, targets: [{ nodeId: "10:30" }] });
		expect(body(r).code).toBe("CC_NOT_CONNECTED");
		const broad = await harness().generate({ repoRoot: "/", targets: [{ nodeId: "10:30" }] });
		expect(body(broad).code).toBe("CC_ROOT_TOO_BROAD");
	});

	it("web components: the custom element comes from custom-elements.json", async () => {
		const root = copyFixture("repo-wc");
		const h = harness();
		const r = body(await h.generate({ repoRoot: root, targets: [{ nodeId: "10:110" }] }));
		const res = r.results[0];
		expect(res.status).toBe("generated");
		expect(res.code).toMatchObject({ framework: "web-components", tagName: "acme-button", discoveredBy: "cem" });
		expect(res.file.path).toBe("src/acme-button.figma.ts");
		expect(res.file.content).toContain("// component=acme-button");
		expect(res.file.content).toContain("<acme-button");
		expect(r.config.label).toBe("Web Components");
	});

	it("contract decisions in contractsDir are honored", async () => {
		const root = copyFixture("repo-react");
		writeFiles(root, { "contracts/button.contract.json": JSON.stringify({ name: "Button", props: [{ name: "loading", omit: true }] }) });
		const h = harness();
		const plain = body(await h.generate({ repoRoot: root, targets: [{ nodeId: "10:30" }] }));
		expect(plain.results[0].file.content).toContain("const loading = instance.getEnum('State'");
		const r = body(await h.generate({ repoRoot: root, contractsDir: "contracts", targets: [{ nodeId: "10:30" }] }));
		expect(r.results[0].file.content).not.toContain("const loading");
	});

	it("a warning every target shares is said once in notes; several targets leave out the full context", async () => {
		const root = copyFixture("repo-react");
		const h = harness();
		const r = body(await h.generate({ repoRoot: root, targets: [{ nodeId: "10:30" }, { nodeId: "10:70" }] }));
		expect(r.notes).toContain("No git remote found; Dev Mode will show this path as text, not a link.");
		for (const res of r.results) {
			expect(res.warnings).not.toContain("No git remote found; Dev Mode will show this path as text, not a link.");
			expect(res.figma.properties).toBeUndefined();
			expect(res.figma.url).toMatch(/^https:\/\/www\.figma\.com\/design\//);
		}
	});

	it("propMap overrides reach the template", async () => {
		const root = copyFixture("repo-react");
		const h = harness();
		const r = body(
			await h.generate({
				repoRoot: root,
				targets: [{ nodeId: "10:30", propMap: [{ figmaProperty: "Size", values: [{ figma: "Large", code: "xl" }] }, { figmaProperty: "Variant", omit: true }] }],
			}),
		);
		const content: string = r.results[0].file.content;
		expect(content).toContain("Large: 'xl'");
		expect(content).not.toContain("getEnum('Variant'");
	});
});

// ---------------------------------------------------------------------------
// figma_get_code_connect_map
// ---------------------------------------------------------------------------

describe("figma_get_code_connect_map", () => {
	it("renders snippets from each instance's actual values and groups unmapped components", async () => {
		const h = harness();
		const r = body(await h.map({ nodeId: "20:1", files: mapFiles() }));
		expect(r.source).toBe("bridge");
		expect(r.file.key).toBe(FILE_KEY);
		const button = r.instances.find((i: { nodeId: string }) => i.nodeId === "20:2");
		expect(button.codeConnect.componentName).toBe("Button");
		expect(button.codeConnect.snippet).toContain('size="lg"');
		expect(button.codeConnect.snippet).toContain(" disabled");
		expect(button.codeConnect.snippet).toContain(">Save</Button>");
		expect(button.codeConnect.imports).toEqual(['import { Button } from "@acme/ui"']);
		// The swapped Icon/Plus has no Code Connect: an honest placeholder, never <Plus />.
		expect(button.codeConnect.snippet).toContain("Unmapped: Icon/Plus");
		expect(button.codeConnect.renderStatus).toBe("approximate");
		expect(button.properties).toMatchObject({ Size: "Large", Label: "Save" });

		const unmapped = r.unmapped.map((u: { component: string }) => u.component);
		expect(unmapped).toEqual(expect.arrayContaining(["Card", "Promo Banner", "Icon/Plus"]));
		expect(r.unmapped.find((u: { component: string }) => u.component === "Card")).toMatchObject({ count: 1, nodeIds: ["20:3"] });
		expect(r.notes[0]).toMatch(/can't be read through Figma's public APIs/);
		expect(r.docsIndexed).toBe(2);
		expect(r.labels).toEqual(["React"]);
	});

	it("returns connected instances found inside unmapped ones (slot children and nested)", async () => {
		const h = harness();
		const r = body(await h.map({ nodeId: "20:1", files: mapFiles() }));
		const card = r.instances.find((i: { nodeId: string }) => i.nodeId === "20:3");
		expect(card.codeConnect).toBeNull();
		expect(card.foundInside).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ nodeId: "I20:3;10:53", componentName: "Badge", snippet: '<Badge variant="success">Paid</Badge>' }),
				expect.objectContaining({ nodeId: "I20:3;10:55", componentName: "Button" }),
			]),
		);
		const promo = r.instances.find((i: { nodeId: string }) => i.nodeId === "20:4");
		expect(promo.foundInside[0]).toMatchObject({ componentName: "Badge", snippet: '<Badge variant="danger">-20%</Badge>' });
	});

	it("includeNested lists nested instances at the top level without double-counting unmapped ones", async () => {
		const h = harness();
		const r = body(await h.map({ nodeId: "20:1", files: mapFiles(), includeNested: true }));
		const ids = r.instances.map((i: { nodeId: string }) => i.nodeId);
		expect(ids).toEqual(expect.arrayContaining(["20:4", "I20:4;30:3"]));
		expect(r.instances.find((i: { nodeId: string }) => i.nodeId === "I20:4;30:3").codeConnect.componentName).toBe("Badge");
		expect(r.unmapped.find((u: { component: string }) => u.component === "Icon/Plus").count).toBe(1);
	});

	it("chooses by label and records otherLabels", async () => {
		const badge = read("repo-react/src/components/Badge.figma.ts");
		const files: InlineFile[] = [
			{ path: "web/figma.config.json", content: JSON.stringify({ codeConnect: { include: ["**/*.figma.ts"], label: "React" } }) },
			{ path: "web/Badge.figma.ts", content: badge },
			{ path: "wc/figma.config.json", content: JSON.stringify({ codeConnect: { include: ["**/*.figma.ts"], label: "Web Components" } }) },
			{ path: "wc/badge.figma.ts", content: badge.replace("<Badge", "<acme-badge").replace("</Badge>", "</acme-badge>") },
		];
		const h = harness();
		const react = body(await h.map({ nodeId: "10:20", files, label: "React" }));
		expect(react.instances[0].codeConnect).toMatchObject({ label: "React", otherLabels: ["Web Components"], file: "web/Badge.figma.ts" });
		const wc = body(await h.map({ nodeId: "10:20", files, label: "Web Components" }));
		expect(wc.instances[0].codeConnect).toMatchObject({ label: "Web Components", otherLabels: ["React"] });
		expect(wc.instances[0].codeConnect.snippet).toContain("<acme-badge");
		expect(wc.labels).toEqual(["React", "Web Components"]);
		const missing = body(await h.map({ nodeId: "10:20", files, label: "SwiftUI" }));
		expect(missing.instances[0].codeConnect.renderNotes).toContain("No Code Connect with label SwiftUI for this component; showing Web Components.");
	});

	it("trims a large frame toward the 100 KB target", async () => {
		const doc = acmeDocument();
		const many = Array.from({ length: 300 }, (_, i) => ({
			id: `60:${i + 1}`,
			type: "INSTANCE",
			name: "Badge",
			mainId: "10:20",
			componentProperties: {
				Variant: { type: "VARIANT", value: "Success" },
				"Label#21:1": { type: "TEXT", value: `Badge ${i} ${"x".repeat(150)}` },
			},
		}));
		doc.pages[1].children.push({ id: "60:0", type: "FRAME", name: "Big", children: many });
		const h = harness({ doc });
		const res = await h.map({ nodeId: "60:0", files: mapFiles(), maxInstances: 300 });
		const r = body(res);
		expect(r.truncated).toBe(true);
		expect(r.instances).toHaveLength(50);
		expect(r.instances[0].properties).toBeUndefined();
		expect(r.notes.join(" ")).toMatch(/250 more instances not shown/);
		expect(res.content[0].text.length).toBeLessThan(250 * 1024);
	});

	it("Cloud Mode with files works; neither repo nor files → CC_DOCS_REQUIRED", async () => {
		const cloud = harness({ remote: true });
		const r = body(await cloud.map({ nodeId: "20:2", files: mapFiles() }));
		expect(r.instances[0].codeConnect.componentName).toBe("Button");
		const none = await cloud.map({ nodeId: "20:2" });
		expect(none.isError).toBe(true);
		expect(body(none).code).toBe("CC_DOCS_REQUIRED");
		const local = await harness().map({ nodeId: "20:2" });
		expect(body(local).code).toBe("CC_DOCS_REQUIRED");
		const repoInCloud = await cloud.map({ nodeId: "20:2", repoRoot: "/tmp/x" });
		expect(body(repoInCloud).code).toBe("CC_LOCAL_ONLY");
	});

	it("figmaUrl with the bridge on another file reads over REST", async () => {
		const rest = makeRest(acmeDocument());
		const h = harness({ api: rest, connectedFiles: [{ fileKey: "ZzZzZzZzZzZzZzZzZzZz", isActive: true }] });
		const r = body(await h.map({ figmaUrl: figmaUrl("20:1"), files: mapFiles() }));
		expect(r.source).toBe("rest");
		expect(h.conn.calls).toHaveLength(0);
		const button = r.instances.find((i: { nodeId: string }) => i.nodeId === "20:2");
		expect(button.codeConnect.snippet).toContain('size="lg"');
		expect(rest.calls.some((c) => c.method === "getNodes")).toBe(true);
	});

	it("reads a repo and never spawns anything (FIGMA_CODE_CONNECT_ROOT is honored)", async () => {
		const root = copyFixture("repo-react");
		const marker = installFakeCli(root);
		const h = harness({ envRoot: root });
		const r = body(await h.map({ nodeId: "20:1" }));
		const card = r.instances.find((i: { nodeId: string }) => i.nodeId === "20:3");
		expect(card.foundInside.map((f: { componentName: string }) => f.componentName)).toContain("Badge");
		const button = r.instances.find((i: { nodeId: string }) => i.nodeId === "20:2");
		// Stale.figma.ts maps the Button set; it renders (with its own drift) rather than being invented.
		expect(button.codeConnect.file).toBe("src/components/Stale.figma.ts");
		expect(h.spawns).toEqual([]);
		expect(fs.existsSync(marker)).toBe(false);
	});

	it("runs as a task when the request supports it", async () => {
		installTasks(new McpServer({ name: "tasks", version: "0" }));
		const h = harness();
		const ctx = { mcpReq: { envelope: { "io.modelcontextprotocol/clientCapabilities": { extensions: { [TASKS_EXTENSION_ID]: {} } } } } };
		const handle = await h.map({ nodeId: "20:1", files: mapFiles() }, ctx);
		expect(handle.resultType).toBe("task");
		let view = defaultTaskStore.get(handle.taskId);
		for (let i = 0; i < 200 && view?.status === "working"; i++) {
			await new Promise((r) => setTimeout(r, 5));
			view = defaultTaskStore.get(handle.taskId);
		}
		expect(view?.status).toBe("completed");
		const result = view?.result as { content: Array<{ text: string }> };
		expect(JSON.parse(result.content[0].text).instances.length).toBeGreaterThan(0);
	});
});

// ---------------------------------------------------------------------------
// figma_audit_code_connect
// ---------------------------------------------------------------------------

describe("figma_audit_code_connect", () => {
	it("coverage, drift, private components, suggestions and the gate on repo-react", async () => {
		const root = copyFixture("repo-react");
		const h = harness();
		const r = body(await h.audit({ repoRoot: root }));
		expect(r.library).toMatchObject({ fileKey: FILE_KEY, source: "bridge", publishedOnly: false });
		expect(r.private).toEqual([{ name: "_Internal", nodeId: "40:1" }]);
		expect(r.coverage.components).toBe(10);
		expect(r.coverage.mapped).toBe(2);
		expect(r.coverage.percent).toBe(20);
		expect(r.coverage.byLabel).toEqual({ React: { mapped: 2, percent: 20 } });
		expect(r.coverage.byConfig).toEqual({ "figma.config.json": { label: "React", mapped: 2, percent: 20 } });
		expect(r.mapped.map((m: { name: string }) => m.name).sort()).toEqual(["Badge", "Button"]);

		const codes = r.issues.map((i: { code: string }) => i.code);
		expect(codes).toEqual(expect.arrayContaining(["E_UNKNOWN_PROPERTY", "W_ENUM_STALE_VALUES", "W_LAYER_NOT_FOUND", "E_INVALID_IMPORT", "E_NOT_A_TEMPLATE"]));
		expect(r.issues.find((i: { code: string }) => i.code === "E_UNKNOWN_PROPERTY").message).toMatch(/Did you mean 'Size'/);
		expect(r.issues[0].severity).toBe("error");
		for (const i of r.issues.filter((x: { file?: string }) => x.file)) expect(i.config).toBe("figma.config.json");

		const card = r.unmapped.find((u: { name: string }) => u.name === "Card");
		expect(card.suggestion).toEqual({ codeComponent: "Card", path: "src/components/Card.tsx", matchedBy: "exact" });
		expect(card.publishStatus).toBe("UNPUBLISHED");
		expect(r.unmapped.find((u: { name: string }) => u.name === "Input").suggestion.path).toBe("src/components/Input.tsx");
		// Badge.tsx already backs Figma's Badge, so it isn't offered for another component.
		expect(r.unmapped.find((u: { name: string }) => u.name === "Label").suggestion).toBeUndefined();

		expect(r.status).toBe("fail");
		expect(r.failedBecause[0]).toMatch(/error/);
		expect(r.configs[0]).toMatchObject({ path: "figma.config.json", project: ".", label: "React", includeSource: "config" });
		expect(h.spawns).toEqual([]);
	});

	it("failOn and minCoverage decide the status", async () => {
		const root = copyFixture("repo-react");
		const h = harness();
		const pass = body(await h.audit({ repoRoot: root, failOn: "never", minCoverage: 10 }));
		expect(pass.status).toBe("pass");
		const low = body(await h.audit({ repoRoot: root, failOn: "never", minCoverage: 50 }));
		expect(low.status).toBe("fail");
		expect(low.failedBecause).toEqual(["coverage 2/10 (20%) is below minCoverage 50%"]);
	});

	it("round trip: freshly generated files pass the failOn: \"warning\" gate (state flags are flag maps, not missing values)", async () => {
		const root = copyFixture("repo-react");
		for (const f of ["Bad", "Stale", "NoDirective"]) fs.rmSync(path.join(root, `src/components/${f}.figma.ts`));
		const h = harness();
		const gen = body(await h.generate({ repoRoot: root, write: true, targets: [{ nodeId: "10:30" }, { nodeId: "10:50" }, { nodeId: "10:70" }] }));
		expect(gen.results.map((r: Json) => [r.status, r.file.written])).toEqual([
			["generated", true],
			["generated", true],
			["generated", true],
		]);
		const written: string[] = gen.results.map((r: Json) => r.file.path);
		// The generator's own state flags: single-option maps on purpose.
		expect(fs.readFileSync(path.join(root, "src/components/Button.figma.ts"), "utf8")).toMatch(/instance\.getEnum\('State', \{\n {2}Disabled: true,\n\}\)/);

		const r = body(await h.audit({ repoRoot: root, failOn: "warning" }));
		const fromGenerated = r.issues.filter((i: Json) => written.includes(i.file) && i.severity !== "info");
		// Card isn't published in the library: that's the Figma file's state, not the generated file's.
		expect(fromGenerated.map((i: Json) => [i.code, i.file])).toEqual([["W_UNPUBLISHED", "src/components/Card.figma.ts"]]);
		expect(r.issues.some((i: Json) => i.code === "W_ENUM_MISSING_VALUES")).toBe(false);
		expect(r.failedBecause).toEqual(["0 error(s) and 1 warning(s) (failOn: warning)"]);

		// With Card left out, the whole gate passes on generated files alone.
		fs.rmSync(path.join(root, "src/components/Card.figma.ts"));
		const pass = body(await h.audit({ repoRoot: root, failOn: "warning" }));
		expect(pass.issues.filter((i: Json) => i.severity !== "info")).toEqual([]);
		expect(pass.status).toBe("pass");
	});

	it("E_CONFIG_NOT_TEMPLATE_ONLY fails the gate (config-scope errors count)", async () => {
		const root = copyFixture("repo-react-noinclude");
		// Point B at a real component so the config issue is the only error.
		fs.writeFileSync(path.join(root, "src/B.figma.ts"), fs.readFileSync(path.join(root, "src/B.figma.ts"), "utf8").replace("node-id=20-1", "node-id=10-20"));
		const h = harness();
		const r = body(await h.audit({ repoRoot: root }));
		const issue = r.issues.find((i: { code: string }) => i.code === "E_CONFIG_NOT_TEMPLATE_ONLY");
		expect(issue).toMatchObject({ severity: "error", scope: "config" });
		expect(issue.message).toContain("src/B.tsx");
		expect(r.status).toBe("fail");
		const noConfigChecks = body(await h.audit({ repoRoot: root, checks: { config: false } }));
		expect(noConfigChecks.issues.some((i: { scope: string }) => i.scope === "config")).toBe(false);
		expect(noConfigChecks.status).toBe("pass");
	});

	it("monorepo with configs auto: coverage by label (React + SwiftUI) and by config", async () => {
		const root = copyFixture("repo-monorepo");
		const doc = acmeDocument();
		doc.pages[2].children = [
			{
				id: "40:1",
				type: "COMPONENT",
				name: "Button",
				key: "monobutton",
				componentPropertyDefinitions: { "Label#1:1": { type: "TEXT", defaultValue: "Go" } },
				children: [{ id: "40:2", type: "TEXT", name: "Label", characters: "Go", componentPropertyReferences: { characters: "Label#1:1" } }],
			},
		];
		const h = harness({ doc });
		const r = body(await h.audit({ repoRoot: root, suggest: false }));
		expect(r.coverage.byLabel).toMatchObject({ React: { mapped: 1 }, SwiftUI: { mapped: 1 } });
		expect(Object.keys(r.coverage.byConfig).sort()).toEqual(["packages/ios/figma.config.json", "packages/web/figma.config.json"]);
		expect(r.coverage.byConfig["packages/ios/figma.config.json"]).toMatchObject({ label: "SwiftUI", mapped: 1 });
		expect(r.mapped).toEqual([expect.objectContaining({ name: "Button", labels: ["React", "SwiftUI"] })]);
		expect(r.configs.map((c: { project: string }) => c.project).sort()).toEqual(["packages/ios", "packages/web"]);
		const swift = body(await h.audit({ repoRoot: root, label: "SwiftUI", suggest: false }));
		expect(Object.keys(swift.coverage.byLabel)).toEqual(["SwiftUI"]);
	});

	it("reads over REST (published only) in Cloud Mode with files", async () => {
		const rest = makeRest(acmeDocument());
		const h = harness({ remote: true, bridge: false, api: rest });
		const r = body(await h.audit({ files: mapFiles(), figmaSource: "rest" }));
		expect(r.library).toMatchObject({ fileKey: FILE_KEY, source: "rest", publishedOnly: true });
		expect(r.notes.join(" ")).toMatch(/published components only/);
		expect(r.coverage.mapped).toBe(2);
		const none = await h.audit({});
		expect(body(none).code).toBe("CC_DOCS_REQUIRED");
	});

	it("cancelling the task stops the bridge loop", async () => {
		installTasks(new McpServer({ name: "tasks", version: "0" }));
		const root = copyFixture("repo-react");
		const { figma } = makeFigma(acmeDocument());
		const base = fakeConnector(figma);
		let release: () => void = () => undefined;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const calls: string[] = [];
		const gated = {
			async executeCodeViaUI(code: string, timeoutMs?: number, fileKey?: string) {
				calls.push(code);
				await gate;
				return base.executeCodeViaUI(code, timeoutMs, fileKey);
			},
		};
		const h = harness({ connector: gated });
		const ctx = { mcpReq: { envelope: { "io.modelcontextprotocol/clientCapabilities": { extensions: { [TASKS_EXTENSION_ID]: {} } } } } };
		const handle = await h.audit({ repoRoot: root }, ctx);
		expect(handle.resultType).toBe("task");
		for (let i = 0; i < 200 && calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
		expect(calls).toHaveLength(1); // the inventory script, still waiting
		expect(defaultTaskStore.cancel(handle.taskId)).toBe(true);
		release();
		await new Promise((r) => setTimeout(r, 50));
		expect(defaultTaskStore.get(handle.taskId)?.status).toBe("cancelled");
		// The aborted signal stopped the audit before the context batches.
		expect(calls).toHaveLength(1);
	});
});

// ---------------------------------------------------------------------------
// Review fixes (regressions)
// ---------------------------------------------------------------------------

/** Like CloudWebSocketConnector: per-file targeting is refused, and there's no connected-file list. */
function cloudLikeConnector(doc: FakeFigmaOptions = acmeDocument()) {
	const { figma } = makeFigma(doc);
	const base = fakeConnector(figma);
	const routed: Array<string | undefined> = [];
	return {
		routed,
		async executeCodeViaUI(code: string, timeoutMs?: number, fileKey?: string) {
			routed.push(fileKey);
			if (fileKey) throw new Error("Per-file targeting (fileKey) is Local Mode only.");
			return base.executeCodeViaUI(code, timeoutMs);
		},
	};
}

/** Every registered tool's description, per mode. */
function descriptionsFor(remote: boolean): Record<string, string> {
	const out: Record<string, string> = {};
	const server = { registerTool: (name: string, cfg: { description: string }) => (out[name] = cfg.description) };
	registerCodeConnectTools(server as never, { isRemoteMode: remote });
	return out;
}

const D7_WORDS = ["figma_enable_toolsets", "figma_call", "FIGMA_TOOLSETS", "figma_preview_code_connect", "figma_publish_code_connect", "figma_unpublish_code_connect"];

describe("Cloud Mode: a connector that refuses per-file targeting (no connected-file list)", () => {
	it("audit with files, map with figmaUrl and generate with figmaUrl run on the paired file, unrouted", async () => {
		const connector = cloudLikeConnector();
		const h = harness({ remote: true, connector });
		const audit = await h.audit({ files: mapFiles() });
		expect(audit.isError).toBeUndefined();
		expect(body(audit).library).toMatchObject({ fileKey: FILE_KEY, source: "bridge" });

		const map = body(await h.map({ figmaUrl: figmaUrl("20:1"), files: mapFiles() }));
		expect(map.source).toBe("bridge");
		expect(map.instances.find((i: Json) => i.nodeId === "20:2").codeConnect.componentName).toBe("Button");

		const gen = body(
			await h.generate({
				targets: [{ figmaUrl: figmaUrl("10:90") }],
				codeSource: read("code/ButtonGroup.tsx"),
				codeSourcePath: "src/components/ButtonGroup.tsx",
				files: mapFiles(),
			}),
		);
		expect(gen.results[0].status).toBe("generated");
		expect(connector.routed.length).toBeGreaterThan(0);
		expect(connector.routed.every((k) => k === undefined)).toBe(true);
	});

	it("when the paired file is another one, the file-key check falls back to REST", async () => {
		const connector = cloudLikeConnector(acmeDocument({ fileKey: "OtHeRfIlEkEy0000000000" }));
		const rest = makeRest(acmeDocument());
		const h = harness({ remote: true, connector, api: rest });
		const map = body(await h.map({ figmaUrl: figmaUrl("20:1"), files: mapFiles() }));
		expect(map.source).toBe("rest");
		expect(map.instances.find((i: Json) => i.nodeId === "20:2").codeConnect.snippet).toContain('size="lg"');
		const audit = body(await h.audit({ files: mapFiles() }));
		expect(audit.library).toMatchObject({ fileKey: FILE_KEY, source: "rest" });
	});
});

describe("process port wiring (Local Mode)", () => {
	it("without an injected process port, repository calls refuse clearly instead of loading one", async () => {
		const tools: Record<string, Handler> = {};
		registerCodeConnectTools({ registerTool: (n: string, _c: unknown, h: Handler) => (tools[n] = h) } as never, {
			isRemoteMode: false,
			getDesktopConnector: async () => fakeConnector(makeFigma(acmeDocument()).figma),
			envRoot: () => undefined,
		});
		const r = await tools.figma_get_code_connect_map({ nodeId: "20:1", repoRoot: copyFixture("repo-react") });
		expect(body(r)).toMatchObject({ code: "CC_LOCAL_ONLY", error: expect.stringMatching(/process port/) });
		// Files passed inline still work.
		const inline = body(await tools.figma_get_code_connect_map({ nodeId: "20:1", files: mapFiles() }));
		expect(inline.instances.length).toBeGreaterThan(0);
	});
});

describe("mode-aware text (integration D7)", () => {
	it("Cloud descriptions name no Local-only tool and no toolset setting; Local ones keep the direct-call note", () => {
		const cloud = descriptionsFor(true);
		expect(Object.keys(cloud).sort()).toEqual(CC_NAMES);
		for (const [name, text] of Object.entries(cloud)) {
			for (const w of D7_WORDS) expect({ name, w, found: text.includes(w) }).toEqual({ name, w, found: false });
		}
		const local = descriptionsFor(false);
		expect(local.figma_generate_code_connect).toContain("Call this tool directly");
		expect(local.figma_generate_code_connect).toContain("figma_publish_code_connect");
	});

	it("Cloud results (generate next, audit notes and next) name no Local-only tool; Local inline generate keeps the publish hint", async () => {
		const h = harness({ remote: true });
		const gen = body(await h.generate({ targets: [{ nodeId: "10:90" }], codeSource: read("code/ButtonGroup.tsx"), files: mapFiles() }));
		const audit = body(await harness({ remote: true }).audit({ files: mapFiles(), failOn: "never" }));
		for (const text of [gen.next, JSON.stringify(gen.notes ?? []), audit.next, JSON.stringify(audit.notes)]) {
			for (const w of D7_WORDS) expect({ text, w, found: text.includes(w) }).toEqual({ text, w, found: false });
		}
		expect(audit.notes[0]).toMatch(/npx figma connect publish --dry-run/);
		const local = body(await harness().generate({ targets: [{ nodeId: "10:90" }], codeSource: read("code/ButtonGroup.tsx"), files: mapFiles() }));
		expect(local.next).toContain("figma_publish_code_connect");
	});
});

describe("generate: publish label, symlinks and next text", () => {
	it("without a config label, nested docs and id clashes are matched under the label templates publish as (Code)", async () => {
		const noLabel = { path: "figma.config.json", content: JSON.stringify({ codeConnect: { include: ["src/**/*.figma.ts"] } }) };
		const clash = { path: "src/Other.figma.ts", content: `// url=${figmaUrl("10:50")}\nimport figma from 'figma'\nexport default { example: figma.code\`<Card />\`, id: 'button-group' }\n` };
		const files: InlineFile[] = [noLabel, { path: "src/Button.figma.ts", content: read("golden/Button.figma.ts") }, clash];
		const h = harness({ remote: true });
		const r = body(await h.generate({ targets: [{ nodeId: "10:90" }], codeSource: read("code/ButtonGroup.tsx"), codeSourcePath: "src/components/ButtonGroup.tsx", files }));
		const res = r.results[0];
		expect(res.status).toBe("generated");
		expect(res.file.content).toContain("node.codeConnectId() === 'button'");
		expect(res.nestedInstances.find((n: Json) => n.component === "Button")).toMatchObject({ included: true });
		expect(res.file.templateId).toBe("button-group-2");
		expect(res.warnings.join(" ")).toMatch(/already used/);
		// The reported label stays the framework's.
		expect(r.config.label).toBe("React");
	});

	it("a symlink at the output path is refused (CC_PATH_SYMLINK) and its target is left alone, even with overwrite", async () => {
		const root = copyFixture("repo-react");
		const victim = path.join(root, "src/components/Badge.figma.ts");
		const before = fs.readFileSync(victim, "utf8");
		fs.symlinkSync("Badge.figma.ts", path.join(root, "src/components/Button.figma.ts"));
		const h = harness();
		const r = body(await h.generate({ repoRoot: root, write: true, overwrite: true, targets: [{ nodeId: "10:30" }] }));
		expect(r.results[0].status).toBe("error");
		expect(r.results[0].error.code).toBe("CC_PATH_SYMLINK");
		expect(fs.readFileSync(victim, "utf8")).toBe(before);
		const explicit = body(await h.generate({ repoRoot: root, write: true, overwrite: true, targets: [{ nodeId: "10:30", outputPath: "src/components/Button.figma.ts" }] }));
		expect(explicit.results[0].error.code).toBe("CC_PATH_SYMLINK");
		expect(fs.readFileSync(victim, "utf8")).toBe(before);
	});

	it("next never repeats a write: true call that just ran; existing files with other content point at overwrite", async () => {
		const root = copyFixture("repo-react");
		const h = harness();
		const t = { targets: [{ nodeId: "10:30" }], repoRoot: root };
		expect(body(await h.generate(t)).next).toMatch(/Call again with write: true/);
		await h.generate({ ...t, write: true });
		const again = body(await h.generate({ ...t, write: true }));
		expect(again.next).not.toMatch(/write: true/);
		expect(again.next).toMatch(/already have this content/);
		fs.writeFileSync(path.join(root, "src/components/Button.figma.ts"), "// changed by hand\n");
		const kept = body(await h.generate({ ...t, write: true }));
		expect(kept.next).not.toMatch(/Call again with write: true/);
		expect(kept.next).toMatch(/overwrite: true/);
		const dry = body(await h.generate(t));
		expect(dry.next).toMatch(/write: true.*overwrite: true/);
	});
});

describe("map: labels, unmapped and REST variants", () => {
	const ios = {
		config: { path: "ios/figma.config.json", content: JSON.stringify({ codeConnect: { include: ["**/*.figma.ts"], label: "SwiftUI" } }) },
		badge: {
			path: "ios/Badge.figma.ts",
			content: `// url=${figmaUrl("10:20")}\nimport figma from 'figma'\nexport default { example: figma.swift\`BadgeView()\`, imports: ['import AcmeUI'], id: 'badge' }\n`,
		},
	};
	const web = (withBadge: boolean): InlineFile[] => [
		{ path: "web/figma.config.json", content: JSON.stringify({ codeConnect: { include: ["**/*.figma.ts"], label: "React" } }) },
		{ path: "web/Card.figma.ts", content: read("golden/Card.figma.ts") },
		...(withBadge ? [{ path: "web/Badge.figma.ts", content: read("repo-react/src/components/Badge.figma.ts") }] : []),
	];

	it("nested templates resolve within the parent doc's label, so one snippet never mixes frameworks", async () => {
		const h = harness();
		const r = body(await h.map({ nodeId: "20:3", files: [ios.config, ios.badge, ...web(true)], expandSlots: true }));
		const card = r.instances[0].codeConnect;
		expect(card.label).toBe("React");
		expect(card.snippet).toContain('<Badge variant="success">Paid</Badge>');
		expect(card.snippet).not.toContain("BadgeView()");
		expect(card.imports).not.toContain("import AcmeUI");

		const noReactBadge = body(await h.map({ nodeId: "20:3", files: [ios.config, ios.badge, ...web(false)], expandSlots: true }));
		const c2 = noReactBadge.instances[0].codeConnect;
		expect(c2.snippet).not.toContain("BadgeView()");
		expect(c2.snippet).toContain("Unmapped: Badge");
		expect(c2.renderNotes.join(" ")).toMatch(/Badge has Code Connect only under SwiftUI, not React/);
	});

	it("unmapped lists neither hidden layers nor a mapped instance's own internals, but keeps placeholders the snippet shows", async () => {
		const h = harness();
		const set = body(await h.map({ nodeId: "10:30", files: mapFiles() }));
		expect(set.instances[0].codeConnect.snippet).toBe('<Button variant="primary">Button</Button>');
		expect(set.unmapped).toEqual([]);
		const frame = body(await h.map({ nodeId: "20:1", files: mapFiles() }));
		expect(frame.unmapped.find((u: Json) => u.component === "Icon/Plus")).toMatchObject({ nodeIds: ["I20:2;10:38"] });
	});

	it("REST map of a variant node resolves to its set like the bridge (Code Connect found, properties read)", async () => {
		const rest = makeRest(acmeDocument());
		const h = harness({ api: rest, connectedFiles: [{ fileKey: "ZzZzZzZzZzZzZzZzZzZz", isActive: true }] });
		const r = body(await h.map({ figmaUrl: figmaUrl("10:31"), files: mapFiles() }));
		expect(r.source).toBe("rest");
		const inst = r.instances[0];
		expect(inst.component.library).toMatchObject({ nodeId: "10:30" });
		expect(inst.component.setName).toBe("Button");
		expect(inst.codeConnect?.componentName).toBe("Button");
		expect(inst.codeConnect.snippet).toBe('<Button variant="primary">Button</Button>');
		expect(Object.keys(inst.properties).sort()).toEqual(["Icon", "Label", "Show Icon", "Size", "State", "Variant"]);
		expect(r.unmapped.map((u: Json) => u.component)).not.toContain("Variant=Primary, Size=Medium, State=Default");
	});
});

describe("audit: label scope, CLI version, coverage gate, fileKey", () => {
	it("a label filter keeps other labels' file and config issues out of the gate", async () => {
		const root = copyFixture("repo-react");
		const h = harness();
		const swift = body(await h.audit({ repoRoot: root, label: "SwiftUI", checks: { config: false }, suggest: false }));
		expect(swift.issues.map((i: Json) => i.code)).not.toContain("E_NOT_A_TEMPLATE");
		expect(swift.status).toBe("pass");
		const react = body(await h.audit({ repoRoot: root, label: "React", checks: { config: false }, suggest: false }));
		expect(react.issues.map((i: Json) => i.code)).toContain("E_NOT_A_TEMPLATE");

		const mono = copyFixture("repo-monorepo");
		fs.writeFileSync(path.join(mono, "packages/web/src/Broken.figma.ts"), "import figma from 'figma'\nexport default { example: figma.code`x` }\n");
		const ios = body(await h.audit({ repoRoot: mono, label: "SwiftUI", suggest: false }));
		expect(ios.issues.filter((i: Json) => (i.config ?? "").startsWith("packages/web"))).toEqual([]);
		const webAudit = body(await h.audit({ repoRoot: mono, label: "React", suggest: false }));
		expect(webAudit.issues.map((i: Json) => i.code)).toContain("E_NOT_A_TEMPLATE");
	});

	it("E_CONFIG_NOT_TEMPLATE_ONLY applies to CLI 2.x only: an installed or declared 1.x CLI doesn't get it", async () => {
		const tooBroad = (root: string) => fs.writeFileSync(path.join(root, "figma.config.json"), JSON.stringify({ codeConnect: { parser: "react", include: ["src/**/*.tsx"], label: "React" } }));
		const codes = async (root: string) => body(await harness().audit({ repoRoot: root, suggest: false })).issues.map((i: Json) => i.code);

		const v2 = copyFixture("repo-v1");
		tooBroad(v2);
		installFakeCli(v2, "2.1.1");
		expect(await codes(v2)).toContain("E_CONFIG_NOT_TEMPLATE_ONLY");

		const v1 = copyFixture("repo-v1");
		tooBroad(v1);
		installFakeCli(v1, "1.5.3");
		expect(await codes(v1)).not.toContain("E_CONFIG_NOT_TEMPLATE_ONLY");

		const declared = copyFixture("repo-v1");
		tooBroad(declared);
		const pkg = JSON.parse(fs.readFileSync(path.join(declared, "package.json"), "utf8"));
		fs.writeFileSync(path.join(declared, "package.json"), JSON.stringify({ ...pkg, devDependencies: { "@figma/code-connect": "^1.5.0" } }));
		expect(await codes(declared)).not.toContain("E_CONFIG_NOT_TEMPLATE_ONLY");

		const unknown = copyFixture("repo-v1");
		tooBroad(unknown);
		expect(await codes(unknown)).toContain("E_CONFIG_NOT_TEMPLATE_ONLY");
	});

	it("minCoverage compares the exact ratio: 2 of 3 (66.67%) fails at 66.7 though it rounds to 66.7; an empty library fails a positive gate", async () => {
		const comps: FakeNodeInit[] = ["1:1", "1:2", "1:3"].map((id, i) => ({ id, type: "COMPONENT", name: `C${i}`, key: `c${i}`, componentPropertyDefinitions: {} }));
		const files: InlineFile[] = [
			{ path: "figma.config.json", content: JSON.stringify({ codeConnect: { include: ["*.figma.ts"], label: "React" } }) },
			...["1:1", "1:2"].map((id, i) => ({ path: `C${i}.figma.ts`, content: `// url=${figmaUrl(id)}\nimport figma from 'figma'\nexport default { example: figma.code\`<C${i} />\`, id: 'c${i}' }\n` })),
		];
		const h = harness({ doc: { fileName: "Three", pages: [{ name: "P", children: comps }] } });
		const at = (minCoverage: number) => h.audit({ files, failOn: "never", minCoverage, suggest: false }).then(body);
		const r = await at(66.7);
		expect(r.coverage.percent).toBe(66.7);
		expect(r.status).toBe("fail");
		expect(r.failedBecause[0]).toBe("coverage 2/3 (66.6%) is below minCoverage 66.7%");
		expect((await at(66.6)).status).toBe("pass");
		const empty = harness({ doc: { fileName: "Empty", pages: [{ name: "P", children: [] }] } });
		const e = body(await empty.audit({ files, failOn: "never", minCoverage: 50, libraryFileKey: FILE_KEY, suggest: false }));
		expect(e.status).toBe("fail");
	});

	it("a fileKey that isn't the audited library is reported as not used", async () => {
		const h = harness();
		const r = body(await h.audit({ files: mapFiles(), fileKey: "ZzZzZzZzZzZzZzZzZzZz", failOn: "never" }));
		expect(r.library.fileKey).toBe(FILE_KEY);
		expect(r.notes.join(" ")).toMatch(/fileKey was not used/);
	});
});
