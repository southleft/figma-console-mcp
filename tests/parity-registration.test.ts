/**
 * How the parity tools sit in the server (registration, hints, toolsets,
 * figma_call, tasks, the Worker bundle boundary, mode-aware text), checked on
 * the real modules. Each feature's own suite covers behavior; this file covers
 * the wiring, and each parity feature adds its cases here.
 *
 * Asset import/export: figma_import_svg, figma_import_image, figma_export_assets
 * (src/core/asset-tools.ts registers all three).
 * Web page / HTML import: figma_import_html (src/core/html-import-tools.ts), in
 * the same "assets" toolset; Cloud captures through src/cloud-html-capture.ts.
 * FigJam diagrams: figjam_generate_diagram, figjam_replace_diagram,
 * figjam_read_diagram (src/core/diagram-tools.ts).
 *
 * listLocal() and listCloud() register every parity module, as the entry
 * points do; each feature's cases filter to its own tools.
 *
 * Code Connect: generate, map and audit (src/core/codeconnect-tools.ts, Local
 * and Cloud); preview, publish and unpublish (src/core/codeconnect-cli-tools.ts,
 * Local only).
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { McpServer as V1McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client as V1Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport as V1InMemory } from "@modelcontextprotocol/sdk/inMemory.js";
import { withToolIdentity } from "../src/core/identity";
import { applyToolAnnotations } from "../src/core/tool-annotations";
import { applyToolsets, registerToolsetTools, resetEnabledToolsets } from "../src/core/toolsets";
import { LOCAL_TASK_TOOLS, TaskStore, enableTasksForTools } from "../src/core/tasks";
import { registerAssetTools } from "../src/core/asset-tools";
import { createNodeAssetFs } from "../src/core/assets/node-fs";
import { registerHtmlImportTools } from "../src/core/html-import-tools";
import { resetPipelineStateForTests } from "../src/core/html-import/pipeline";
import { acquireCloudImportSlot, createCloudCaptureBackend, resetCloudHtmlImportForTests } from "../src/cloud-html-capture";
import { DIAGRAM_TASK_TOOLS, registerDiagramTools } from "../src/core/diagram-tools";
import { ProbeCache } from "../src/core/diagrams/pipeline";
import { registerCodeConnectTools } from "../src/core/codeconnect-tools";
import { registerCodeConnectCliTools } from "../src/core/codeconnect-cli-tools";
import { createNodeExecPort } from "../src/core/codeconnect/exec-port";
import { notConnectedHint } from "../src/core/codeconnect/figma-context";
import { CLOUD_FILES_HINT, CLOUD_GENERATE_HINT } from "../src/core/codeconnect/tool-env";
import { containsAnyTypeSchema } from "./helpers/schema";
import { FakeFigJam } from "./diagrams/fake-figjam";

const ASSET_TOOLS = ["figma_export_assets", "figma_import_image", "figma_import_svg"];
const HTML_TOOL = "figma_import_html";
/** Everything the "assets" toolset holds, as both server modes register it. */
const ASSETS_TOOLSET = [...ASSET_TOOLS, HTML_TOOL].sort();
const DIAGRAM_TOOLS = ["figjam_generate_diagram", "figjam_read_diagram", "figjam_replace_diagram"];
const PARITY_TOOLS = [...ASSET_TOOLS, HTML_TOOL, ...DIAGRAM_TOOLS].sort();
const quietDiagrams = () => ({ probeCache: new ProbeCache(), logger: { info: () => {}, warn: () => {} }, getServerVersion: () => "0" });
const root = resolve(__dirname, "..");

type Listed = { name: string; description?: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> };

/** The Worker bindings HTML import reads, faked: no browser, an in-memory quota store. */
function fakeCloudEnv() {
	const kv = new Map<string, string>();
	return {
		BROWSER: {},
		OAUTH_TOKENS: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => void kv.set(k, v) },
	};
}

async function listLocal(diagramConnector: unknown = { executeCodeViaUI: jest.fn() }): Promise<{ tools: Listed[]; server: any; close: () => Promise<void> }> {
	const server = new (withToolIdentity(McpServer))({ name: "local", version: "0" });
	registerAssetTools(server, async () => ({ executeCodeViaUI: jest.fn() }), { fs: createNodeAssetFs(), getFigmaAPI: async () => ({}) as any });
	// No capture backend: the handler answers CAPTURE_UNAVAILABLE after validation.
	registerHtmlImportTools(server, async () => ({ executeCodeViaUI: jest.fn() }) as any, { protectedLocalPorts: () => [] });
	registerDiagramTools(server, async () => diagramConnector as any, quietDiagrams());
	registerToolsetTools(server as any);
	const unclassified = applyToolAnnotations(server);
	expect(unclassified).toEqual([]);
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await server.connect(st);
	const client = new Client({ name: "c", version: "0" });
	await client.connect(ct);
	const { tools } = await client.listTools();
	return {
		tools: tools as Listed[],
		server,
		close: async () => {
			await client.close();
			await server.close();
		},
	};
}

async function listCloud(
	connector: unknown = { executeCodeViaUI: jest.fn() },
	html: { resolveHost?: (host: string) => Promise<string[]>; launch?: jest.Mock } = {},
) {
	const server = new (withToolIdentity(V1McpServer))({ name: "cloud", version: "0" });
	registerAssetTools(server as any, async () => connector, { isRemoteMode: true, getFigmaAPI: async () => ({}) as any });
	// As src/index.ts wires it: the real Browser Rendering backend and quota over fake bindings.
	const env = fakeCloudEnv();
	const launch = html.launch ?? jest.fn(async () => Promise.reject(new Error("no browser in tests")));
	const resolveHost = html.resolveHost ?? (async () => Promise.reject(new Error("no DNS in tests")));
	registerHtmlImportTools(server as any, async () => connector as any, {
		isRemoteMode: true,
		getCaptureBackend: () => createCloudCaptureBackend(env, { resolveHost, launch: launch as any }),
		acquireSlot: () => acquireCloudImportSlot(env, "per-user-token"),
	});
	registerDiagramTools(server as any, async () => connector as any, { ...quietDiagrams(), isRemoteMode: true });
	applyToolAnnotations(server);
	const [ct, st] = V1InMemory.createLinkedPair();
	await server.connect(st);
	const client = new V1Client({ name: "c", version: "0" });
	await client.connect(ct);
	const { tools } = await client.listTools();
	return {
		tools: tools as unknown as Listed[],
		client,
		close: async () => {
			await client.close();
			await server.close();
		},
	};
}

/**
 * Tool names the Cloud /mcp server registers, read from src/index.ts the way
 * scripts/update-tool-counts.mjs reads it: the register*() calls in the /mcp
 * block, resolved through relative imports and followed into nested
 * register*() calls, then every .tool("…") / .registerTool("…") literal in
 * those files and in the block itself.
 */
function cloudToolNames(): Set<string> {
	const indexPath = resolve(root, "src/index.ts");
	const src = readFileSync(indexPath, "utf8");
	const start = src.indexOf('if (url.pathname === "/mcp")');
	const block = src.slice(start, src.indexOf("statelessServer.connect(", start));
	const importsOf = (file: string, text: string) => {
		const map = new Map<string, string>();
		for (const m of text.matchAll(/import\s*\{([^}]+)\}\s*from\s*"(\.{1,2}\/[^"]+)\.js"/g)) {
			for (const spec of m[1].split(",").map((x) => x.trim()).filter(Boolean)) {
				map.set((spec.replace(/^type\s+/, "").split(/\s+as\s+/).pop() as string).trim(), resolve(dirname(file), `${m[2]}.ts`));
			}
		}
		return map;
	};
	const REGISTER_CALL = /\b(register[A-Za-z]+)\(/g;
	const TOOL = /\.(?:tool|registerTool)\(\s*["'`](fig(?:ma|jam)_[a-z_]+)["'`]/g;
	const names = new Set([...block.matchAll(TOOL)].map((m) => m[1]));
	const fromIndex = importsOf(indexPath, src);
	const queue = [...block.matchAll(REGISTER_CALL)].map((m) => fromIndex.get(m[1])).filter((f): f is string => !!f);
	const seen = new Set<string>();
	while (queue.length) {
		const file = queue.shift() as string;
		if (seen.has(file)) continue;
		seen.add(file);
		const text = readFileSync(file, "utf8");
		for (const m of text.matchAll(TOOL)) names.add(m[1]);
		const local = importsOf(file, text);
		for (const m of text.matchAll(REGISTER_CALL)) {
			const target = local.get(m[1]);
			if (target) queue.push(target);
		}
	}
	return names;
}

/** Every figma_… / figjam_… name in a text. */
const toolNamesIn = (text: string) => [...new Set(text.match(/\bfig(?:ma|jam)_[a-z_]+/g) ?? [])].sort();

/** Relative-import graph of an entry file, as published-dependencies.test.ts walks it (type-only imports skipped). */
function reachableFrom(entry: string): Set<string> {
	const seen = new Set<string>();
	const IMPORT = /(?:^|[\s;])(import|export)\s+(type\s+)?(?:[^'";]*?\sfrom\s*)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;
	const visit = (file: string) => {
		if (seen.has(file) || !existsSync(file)) return;
		seen.add(file);
		for (const m of [...readFileSync(file, "utf8").matchAll(IMPORT)]) {
			if (m[2]) continue;
			const spec = m[3] ?? m[4];
			if (!spec?.startsWith(".")) continue;
			const target = resolve(dirname(file), spec).replace(/\.js$/, ".ts");
			visit(target.endsWith(".ts") ? target : `${target}.ts`);
		}
	};
	visit(resolve(root, entry));
	return new Set([...seen].map((f) => f.replace(`${root}/`, "")));
}

beforeEach(() => {
	resetEnabledToolsets();
	resetPipelineStateForTests();
	resetCloudHtmlImportForTests();
});

describe("asset import/export: registration", () => {
	it("Local registers the three tools, all classified", async () => {
		const { tools, close } = await listLocal();
		expect(tools.map((t) => t.name).filter((n) => ASSET_TOOLS.includes(n)).sort()).toEqual(ASSET_TOOLS);
		await close();
	});

	it("Cloud registers the same three on the v1 SDK, and a bad argument returns isError for each", async () => {
		const connector = { executeCodeViaUI: jest.fn() };
		const { tools, client, close } = await listCloud(connector);
		expect(tools.map((t) => t.name).sort()).toEqual(PARITY_TOOLS);
		const BAD: Record<string, Record<string, unknown>> = {
			figma_import_svg: { dryRun: "yes" },
			figma_import_image: { scaleMode: "STRETCH" },
			figma_export_assets: { format: "GIF" },
			figma_import_html: { viewports: "wide" },
		};
		for (const name of ASSETS_TOOLSET) {
			const res = await client.callTool({ name, arguments: BAD[name] });
			expect({ name, isError: res.isError }).toEqual({ name, isError: true });
		}
		expect(connector.executeCodeViaUI).not.toHaveBeenCalled();
		await close();
	});

	it("both Cloud paths in src/index.ts register the asset tools without a filesystem", () => {
		const src = readFileSync(resolve(root, "src/index.ts"), "utf8");
		const calls = [...src.matchAll(/registerAssetTools\(([\s\S]*?)\);/g)].map((m) => m[1]);
		expect(calls).toHaveLength(2); // Durable Object /sse and stateless /mcp
		for (const c of calls) {
			expect(c).toContain("isRemoteMode: true");
			expect(c).not.toMatch(/\bfs\s*:/);
		}
		const mcpStart = src.indexOf('if (url.pathname === "/mcp")');
		const mcpEnd = src.indexOf("statelessServer.connect(", mcpStart);
		expect(src.slice(mcpStart, mcpEnd)).toContain("registerAssetTools(statelessServer");
	});

	it("Local registers the asset tools before annotations, tasks and toolsets are applied", () => {
		const src = readFileSync(resolve(root, "src/local.ts"), "utf8");
		const at = src.indexOf("registerAssetTools(server");
		expect(at).toBeGreaterThan(0);
		for (const marker of ["registerToolsetTools(server", "applyToolAnnotations(server)", "enableTasksForTools(server", "applyToolsets(server"]) {
			expect({ marker, after: src.indexOf(marker) > at }).toEqual({ marker, after: true });
		}
		expect(src).toMatch(/registerAssetTools\(server, \(\) => this\.getDesktopConnector\(\), \{\s*fs: createNodeAssetFs\(\),/);
	});
});

describe("asset import/export: schemas", () => {
	it("are Gemini-safe in both modes (no propertyNames, no z.any()-shaped nodes)", async () => {
		const local = await listLocal();
		const cloud = await listCloud();
		for (const tools of [local.tools, cloud.tools]) {
			for (const t of tools.filter((x) => ASSETS_TOOLSET.includes(x.name))) {
				expect(JSON.stringify(t.inputSchema)).not.toContain("propertyNames");
				expect({ name: t.name, issues: containsAnyTypeSchema(t.inputSchema) }).toEqual({ name: t.name, issues: [] });
			}
		}
		await local.close();
		await cloud.close();
	});

	it("Cloud schemas keep only the Local-only fields the spec keeps, each rejected at run time", async () => {
		// The asset tools keep one schema for both modes (svg.md §2.11, §3.7, §10.4) and refuse these
		// fields in Cloud Mode before contacting Figma. Listed here so a new Local-only field, at any
		// depth, is a deliberate choice. recursive, offset and limit page through a directory.
		const LOCAL_ONLY = ["fileKey", "path", "paths", "directory", "recursive", "offset", "limit", "outputDir", "overwrite"];
		const EXCEPTIONS: Record<string, string[]> = {
			figma_import_svg: ["directory", "fileKey", "limit", "offset", "paths", "recursive"],
			figma_import_image: ["directory", "fileKey", "images[].path", "limit", "offset", "recursive"],
			figma_export_assets: ["fileKey", 'output="files"', "outputDir", "overwrite"],
			// Built per mode (integration D6): Cloud's schema has no fileKey at all.
			figma_import_html: [],
			// Diagrams build Cloud schemas without fileKey (diagrams.md §17), so they keep none.
			figjam_generate_diagram: [],
			figjam_replace_diagram: [],
			figjam_read_diagram: [],
		};
		/** Local-only fields anywhere in a JSON Schema ("images[].path" for nested ones), plus an output enum offering "files". */
		const localOnlyIn = (schema: unknown): string[] => {
			const found: string[] = [];
			const walk = (node: any, at: string) => {
				if (!node || typeof node !== "object") return;
				if (node.items) walk(node.items, `${at}[]`);
				for (const k of ["anyOf", "oneOf", "allOf"]) for (const sub of Array.isArray(node[k]) ? node[k] : []) walk(sub, at);
				for (const [key, child] of Object.entries((node.properties ?? {}) as Record<string, any>)) {
					const path = at ? `${at}.${key}` : key;
					if (LOCAL_ONLY.includes(key)) found.push(path);
					if (key === "output" && Array.isArray(child?.enum) && child.enum.includes("files")) found.push(`${path}="files"`);
					walk(child, path);
				}
			};
			walk(schema, "");
			return found.sort();
		};
		const connector = { executeCodeViaUI: jest.fn() };
		const { tools, client, close } = await listCloud(connector);
		for (const t of tools) {
			expect({ name: t.name, localOnly: localOnlyIn(t.inputSchema) }).toEqual({ name: t.name, localOnly: [...EXCEPTIONS[t.name]].sort() });
		}
		const schemaOf = (name: string) => tools.find((t) => t.name === name)?.inputSchema as any;
		expect(schemaOf("figma_export_assets").properties.output.enum).toContain("files");
		expect(schemaOf("figma_import_image").properties.images.items.properties.path).toBeDefined();

		// Each kept field is refused in Cloud Mode with a Local Mode message, before Figma is contacted.
		const svg = { svgs: [{ markup: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"/>' }] };
		const img = { images: [{ data: "iVBORw0KGgo=" }] };
		const PROBES: Record<string, Record<string, Record<string, unknown>>> = {
			figma_import_svg: {
				directory: { directory: "/tmp/icons" },
				fileKey: { ...svg, fileKey: "abc123" },
				limit: { ...svg, limit: 5 },
				offset: { ...svg, offset: 1 },
				paths: { paths: ["/tmp/icons/a.svg"] },
				recursive: { ...svg, recursive: true },
			},
			figma_import_image: {
				directory: { directory: "/tmp/photos" },
				fileKey: { ...img, fileKey: "abc123" },
				"images[].path": { images: [{ path: "/tmp/photos/a.png" }] },
				limit: { ...img, limit: 5 },
				offset: { ...img, offset: 1 },
				recursive: { ...img, recursive: true },
			},
			figma_export_assets: {
				fileKey: { fileKey: "abc123" },
				'output="files"': { output: "files" },
				outputDir: { outputDir: "/tmp/out" },
				overwrite: { overwrite: true },
			},
			figma_import_html: {},
		};
		for (const [name, probes] of Object.entries(PROBES)) {
			expect(Object.keys(probes).sort()).toEqual([...EXCEPTIONS[name]].sort());
			for (const [field, args] of Object.entries(probes)) {
				const res = await client.callTool({ name, arguments: args });
				expect({ name, field, isError: res.isError, localMode: /Local Mode/.test(JSON.stringify(res.content)) }).toEqual({ name, field, isError: true, localMode: true });
			}
		}
		expect(connector.executeCodeViaUI).not.toHaveBeenCalled();
		await close();
	});
});

describe("asset import/export: hints, figma_call, toolsets, tasks", () => {
	it("hints follow the tool kinds", async () => {
		const { tools, close } = await listLocal();
		const hints = Object.fromEntries(tools.filter((t) => ASSET_TOOLS.includes(t.name)).map((t) => [t.name, t.annotations]));
		expect(hints.figma_import_svg).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
		expect(hints.figma_import_image).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
		expect(hints.figma_export_assets).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true });
		await close();
	});

	it("figma_call refuses the two destructive-hinted asset tools and runs figma_import_image", async () => {
		const { server, close } = await listLocal();
		applyToolsets(server, new Set(["core", "assets"]));
		const reg = server._registeredTools;
		const call = async (tool: string, args = "{}") => {
			const res = await reg.figma_call.handler({ tool, arguments: args }, {});
			return JSON.parse(res.content[0].text);
		};
		for (const tool of ["figma_import_svg", "figma_export_assets"]) {
			expect((await call(tool)).error).toMatch(/can delete or overwrite/);
		}
		// Reaches the tool's own validation, so figma_call ran it.
		const ran = await call("figma_import_image");
		expect(JSON.stringify(ran)).toMatch(/Nothing to import/);
		await close();
	});

	it("figma_enable_toolsets names the asset tools that must be called by name", async () => {
		const { server, close } = await listLocal();
		applyToolsets(server, new Set(["core"]));
		const res = await server._registeredTools.figma_enable_toolsets.handler({ toolsets: ["assets"] }, {});
		const body = JSON.parse(res.content[0].text);
		expect(body.tools.sort()).toEqual(ASSETS_TOOLSET);
		expect(body.note).toContain("figma_import_svg and figma_export_assets can delete or overwrite, so they can't run through figma_call.");
		await close();
	});

	it("run their own MCP tasks in the handler, so they are not in LOCAL_TASK_TOOLS (no double wrap)", async () => {
		for (const name of ASSET_TOOLS) expect(LOCAL_TASK_TOOLS).not.toContain(name);
		// Tasks are installed before connect, as src/local.ts does.
		const server = new (withToolIdentity(McpServer))({ name: "local", version: "0" });
		registerAssetTools(server, async () => ({}), { fs: createNodeAssetFs() });
		expect(enableTasksForTools(server, LOCAL_TASK_TOOLS, { store: new TaskStore() }).filter((n) => ASSET_TOOLS.includes(n))).toEqual([]);
	});
});

describe("asset import/export: Local/Cloud boundary", () => {
	it("the Worker entry never reaches the Node filesystem module", () => {
		const fromWorker = reachableFrom("src/index.ts");
		expect(fromWorker.has("src/core/asset-tools.ts")).toBe(true); // sanity: the walk reaches the module
		expect(fromWorker.has("src/core/assets/node-fs.ts")).toBe(false);
		expect(reachableFrom("src/local.ts").has("src/core/assets/node-fs.ts")).toBe(true);
	});

	it("reads the Cloud tool list from src/index.ts (sanity check for the D7 tests below)", () => {
		const cloud = cloudToolNames();
		for (const name of [...ASSET_TOOLS, "figma_capture_screenshot", "figma_set_image_fill"]) expect({ name, cloud: cloud.has(name) }).toEqual({ name, cloud: true });
		// Registered only by src/local.ts or toolsets.ts. One of these showing up here means a module
		// Cloud registers also registers a Local-only tool (for example behind `if (!isRemoteMode)`).
		for (const name of ["figma_list_open_files", "figma_get_selection", "figma_enable_toolsets", "figma_call"]) {
			expect({ name, cloud: cloud.has(name) }).toEqual({ name, cloud: false });
		}
	});

	it("Cloud descriptions and schemas name only tools Cloud registers, and no toolset settings", async () => {
		const cloud = cloudToolNames();
		const { tools, close } = await listCloud();
		for (const t of tools) {
			const text = JSON.stringify({ d: t.description, s: t.inputSchema });
			expect({ name: t.name, notInCloud: toolNamesIn(text).filter((n) => !cloud.has(n)) }).toEqual({ name: t.name, notInCloud: [] });
			for (const word of ["figma_enable_toolsets", "figma_call", "FIGMA_TOOLSETS"]) {
				expect({ name: t.name, word, found: text.includes(word) }).toEqual({ name: t.name, word, found: false });
			}
		}
		await close();
	});

	it("the asset modules' errors, hints and plugin script text name only tools Cloud registers", () => {
		// The same modules run in Cloud Mode, so any message they return can reach a Cloud model.
		const cloud = cloudToolNames();
		const files = [...reachableFrom("src/core/asset-tools.ts")]
			.filter((f) => /^src\/core\/(?:asset-tools|asset-export-tools|image-import-tools)\.ts$|^src\/core\/assets\//.test(f))
			.sort();
		expect(files).toEqual(expect.arrayContaining(["src/core/asset-export-tools.ts", "src/core/asset-tools.ts", "src/core/assets/plugin-scripts.ts", "src/core/image-import-tools.ts"]));
		for (const file of files) {
			// Block comments and whole-line comments never reach the model; everything else can.
			const text = readFileSync(resolve(root, file), "utf8")
				.replace(/\/\*[\s\S]*?\*\//g, "")
				.replace(/^\s*\/\/.*$/gm, "");
			expect({ file, notInCloud: toolNamesIn(text).filter((n) => !cloud.has(n)) }).toEqual({ file, notInCloud: [] });
		}
	});
});

// ---------------------------------------------------------------------------
// FigJam diagrams
// ---------------------------------------------------------------------------

describe("diagrams: registration", () => {
	it("Local registers the three tools, all classified, with fileKey", async () => {
		const { tools, close } = await listLocal();
		const diagrams = tools.filter((t) => DIAGRAM_TOOLS.includes(t.name));
		expect(diagrams.map((t) => t.name).sort()).toEqual(DIAGRAM_TOOLS);
		for (const t of diagrams) expect(Object.keys((t.inputSchema.properties ?? {}) as object)).toContain("fileKey");
		await close();
	});

	it("Cloud registers the same three on the v1 SDK, and a bad argument returns isError for each", async () => {
		const connector = { executeCodeViaUI: jest.fn() };
		const { tools, client, close } = await listCloud(connector);
		expect(tools.map((t) => t.name).filter((n) => DIAGRAM_TOOLS.includes(n)).sort()).toEqual(DIAGRAM_TOOLS);
		const BAD: Record<string, Record<string, unknown>> = {
			figjam_generate_diagram: { mermaid: 42 },
			figjam_replace_diagram: { diagramId: 7 },
			figjam_read_diagram: { format: "xml" },
		};
		for (const name of DIAGRAM_TOOLS) {
			const res = await client.callTool({ name, arguments: BAD[name] });
			expect({ name, isError: res.isError }).toEqual({ name, isError: true });
		}
		expect(connector.executeCodeViaUI).not.toHaveBeenCalled();
		await close();
	});

	it("both Cloud paths in src/index.ts register the diagram tools in Cloud form, after the FigJam tools", () => {
		const src = readFileSync(resolve(root, "src/index.ts"), "utf8");
		const calls = [...src.matchAll(/registerDiagramTools\(([\s\S]*?)\);/g)].map((m) => m[1]);
		expect(calls).toHaveLength(2); // Durable Object /sse and stateless /mcp
		for (const c of calls) {
			expect(c).toContain("isRemoteMode: true");
			expect(c).toContain("getServerVersion: () => cloudBuild.version");
		}
		const sseAt = src.indexOf("registerDiagramTools(this.toolServer");
		expect(sseAt).toBeGreaterThan(src.indexOf("registerFigJamTools(this.toolServer"));
		expect(sseAt).toBeLessThan(src.indexOf("applyToolAnnotations(this.server)"));
		const mcpStart = src.indexOf('if (url.pathname === "/mcp")');
		const mcpBlock = src.slice(mcpStart, src.indexOf("statelessServer.connect(", mcpStart));
		const mcpAt = mcpBlock.indexOf("registerDiagramTools(statelessServer");
		expect(mcpAt).toBeGreaterThan(mcpBlock.indexOf("registerFigJamTools(statelessServer"));
		expect(mcpAt).toBeLessThan(mcpBlock.indexOf("applyToolAnnotations(statelessServer)"));
		expect(src).toMatch(/^import \{ registerDiagramTools \} from "\.\/core\/diagram-tools\.js";$/m);
	});

	it("Local registers them after the FigJam tools and before annotations, tasks and toolsets", () => {
		const src = readFileSync(resolve(root, "src/local.ts"), "utf8");
		const at = src.indexOf("registerDiagramTools(server, () => this.getDesktopConnector(), { getServerVersion });");
		expect(at).toBeGreaterThan(src.indexOf("registerFigJamTools(server"));
		for (const marker of ["registerToolsetTools(server", "applyToolAnnotations(server)", "enableTasksForTools(server", "applyToolsets(server"]) {
			expect({ marker, after: src.indexOf(marker) > at }).toEqual({ marker, after: true });
		}
		expect(src).toMatch(/^import \{ registerDiagramTools \} from "\.\/core\/diagram-tools\.js";$/m);
		// The server instructions tell the model diagrams live in the figjam toolset.
		expect(src).toContain("FigJam (including diagrams from Mermaid)");
	});

	it("the Cloud tool list counted from src/index.ts includes the three", () => {
		const cloud = cloudToolNames();
		for (const name of DIAGRAM_TOOLS) expect({ name, cloud: cloud.has(name) }).toEqual({ name, cloud: true });
	});
});

describe("diagrams: schemas", () => {
	it("are Gemini-safe in both modes (no propertyNames, no z.any()-shaped nodes, no $ref)", async () => {
		const local = await listLocal();
		const cloud = await listCloud();
		for (const tools of [local.tools, cloud.tools]) {
			for (const t of tools.filter((x) => DIAGRAM_TOOLS.includes(x.name))) {
				const text = JSON.stringify(t.inputSchema);
				expect({ name: t.name, propertyNames: text.includes("propertyNames"), ref: text.includes('"$ref"') }).toEqual({ name: t.name, propertyNames: false, ref: false });
				expect({ name: t.name, issues: containsAnyTypeSchema(t.inputSchema) }).toEqual({ name: t.name, issues: [] });
			}
		}
		await local.close();
		await cloud.close();
	});
});

describe("diagrams: hints, figma_call, toolsets, tasks", () => {
	it("hints follow the tool kinds; none is open-world (bridge only, no REST)", async () => {
		const { tools, close } = await listLocal();
		const hints = Object.fromEntries(tools.filter((t) => DIAGRAM_TOOLS.includes(t.name)).map((t) => [t.name, t.annotations]));
		expect(hints.figjam_generate_diagram).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
		expect(hints.figjam_replace_diagram).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
		expect(hints.figjam_read_diagram).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
		await close();
	});

	it("figma_call refuses figjam_replace_diagram and runs generate and read", async () => {
		const fake = new FakeFigJam({ fileKey: "file-a" });
		const { server, close } = await listLocal(fake.connector());
		applyToolsets(server, new Set(["core", "figjam"]));
		const reg = server._registeredTools;
		const call = async (tool: string, args: Record<string, unknown> = {}) => {
			const res = await reg.figma_call.handler({ tool, arguments: JSON.stringify(args) }, {});
			return JSON.parse(res.content[0].text);
		};
		expect((await call("figjam_replace_diagram", { diagramId: "dgm_abcdefghij" })).error).toMatch(/can delete or overwrite/);
		const drawn = await call("figjam_generate_diagram", { mermaid: "flowchart LR\n  a --> b" });
		expect(drawn).toMatchObject({ success: true, kind: "flowchart" });
		const listed = await call("figjam_read_diagram");
		expect(listed.diagrams).toEqual([expect.objectContaining({ diagramId: drawn.diagramId })]);
		// The refusal came before the tool ran: the diagram is still the only one, at revision 1.
		expect(listed.diagrams[0].revision).toBe(1);
		await close();
	});

	it("figjam_replace_diagram's description says to call it directly, in both modes (integration.md §8.7)", async () => {
		const local = await listLocal();
		const cloud = await listCloud();
		for (const [mode, tools] of [["local", local.tools], ["cloud", cloud.tools]] as const) {
			const replace = tools.find((t) => t.name === "figjam_replace_diagram");
			expect({ mode, direct: replace?.description?.endsWith("Call this tool directly.") }).toEqual({ mode, direct: true });
			// The same words the asset tools figma_call refuses use.
			for (const name of ["figma_import_svg", "figma_export_assets"]) {
				const t = tools.find((x) => x.name === name);
				if (t) expect({ mode, name, direct: t.description?.includes("Call this tool directly.") }).toEqual({ mode, name, direct: true });
			}
		}
		await local.close();
		await cloud.close();
	});

	it("figma_enable_toolsets names figjam_replace_diagram as one to call by name", async () => {
		const { server, close } = await listLocal();
		applyToolsets(server, new Set(["core"]));
		const res = await server._registeredTools.figma_enable_toolsets.handler({ toolsets: ["figjam"] }, {});
		const body = JSON.parse(res.content[0].text);
		expect(body.tools).toEqual(expect.arrayContaining(DIAGRAM_TOOLS));
		expect(body.note).toContain("figjam_replace_diagram can delete or overwrite, so it can't run through figma_call.");
		expect(body.note).not.toMatch(/figjam_(generate|read)_diagram can/);
		await close();
	});

	it("generate and replace are MCP task tools through LOCAL_TASK_TOOLS (read isn't), and declare no outputSchema", () => {
		expect(DIAGRAM_TASK_TOOLS).toEqual(["figjam_generate_diagram", "figjam_replace_diagram"]);
		for (const name of DIAGRAM_TASK_TOOLS) expect(LOCAL_TASK_TOOLS).toContain(name);
		expect(LOCAL_TASK_TOOLS).not.toContain("figjam_read_diagram");
		const server = new (withToolIdentity(McpServer))({ name: "local", version: "0" });
		registerDiagramTools(server, async () => ({}) as any, quietDiagrams());
		// enableTasksForTools skips a tool that declares an outputSchema, so the return value proves both.
		expect(enableTasksForTools(server, LOCAL_TASK_TOOLS, { store: new TaskStore() }).sort()).toEqual(["figjam_generate_diagram", "figjam_replace_diagram"]);
	});
});

describe("diagrams: Local/Cloud boundary", () => {
	it("the Worker entry reaches the diagram modules and dagre's importer through explicit .js specifiers", () => {
		const fromWorker = reachableFrom("src/index.ts");
		for (const f of ["src/core/diagram-tools.ts", "src/core/diagrams/pipeline.ts", "src/core/diagrams/layout/graph-layout.ts", "src/core/diagrams/plugin-scripts.ts"]) {
			expect({ f, reached: fromWorker.has(f) }).toEqual({ f, reached: true });
		}
		expect(reachableFrom("src/local.ts").has("src/core/diagrams/layout/graph-layout.ts")).toBe(true);
	});

	it("every diagram module is Worker-safe: no node: imports, process, fs or Buffer", () => {
		const files = [...reachableFrom("src/core/diagram-tools.ts")].filter((f) => f === "src/core/diagram-tools.ts" || f.startsWith("src/core/diagrams/"));
		expect(files.length).toBeGreaterThan(20);
		for (const file of files) {
			const code = readFileSync(resolve(root, file), "utf8")
				.replace(/\/\*[\s\S]*?\*\//g, "")
				.replace(/^\s*\/\/.*$/gm, "");
			const bad = [/from\s+["']node:/, /require\(/, /\bprocess\./, /\bBuffer\b/, /from\s+["'](?:fs|path|os|child_process)["']/].filter((re) => re.test(code)).map(String);
			expect({ file, bad }).toEqual({ file, bad: [] });
		}
	});

	it("Cloud results (next text, error hints) name only tools Cloud registers, and no toolset settings or fileKey", async () => {
		const cloud = cloudToolNames();
		const results: Array<[string, unknown]> = [];
		const board = new FakeFigJam({ fileKey: "file-a" });
		const ok = await listCloud(board.connector());
		const callOk = async (name: string, args: Record<string, unknown>) => {
			const r = await ok.client.callTool({ name, arguments: args });
			const body = JSON.parse((r.content as Array<{ text: string }>)[0].text);
			results.push([`${name} ${JSON.stringify(args).slice(0, 40)}`, body]);
			return body;
		};
		const g = await callOk("figjam_generate_diagram", { mermaid: "flowchart LR\n  a[A] --> b[B]" });
		expect(g.success).toBe(true);
		await callOk("figjam_read_diagram", {});
		await callOk("figjam_read_diagram", { diagramId: "dgm_zzzzzzzzzz" }); // DIAGRAM_NOT_FOUND
		(board.byId.get(g.nodeIds.a) as { text: { characters: string } }).text.characters = "A2";
		const lost = await callOk("figjam_replace_diagram", { diagramId: g.diagramId, mermaid: "flowchart LR\n  a --> c" });
		expect(lost.code).toBe("EDITS_WOULD_BE_LOST");
		await ok.close();

		// A Design file, no connection at all, and a plugin answer the pipeline can't read.
		const design = await listCloud(new FakeFigJam({ editorType: "figma" }).connector());
		const notFigJam = JSON.parse(((await design.client.callTool({ name: "figjam_generate_diagram", arguments: { mermaid: "flowchart LR\n  a --> b" } })).content as Array<{ text: string }>)[0].text);
		expect(notFigJam.code).toBe("NOT_FIGJAM");
		results.push(["NOT_FIGJAM", notFigJam]);
		await design.close();
		const server = new (withToolIdentity(V1McpServer))({ name: "cloud", version: "0" });
		const flaky = { n: 0 };
		registerDiagramTools(
			server as any,
			async () => {
				if (flaky.n++ === 0) throw new Error("No plugin connected. User must pair the Desktop Bridge plugin first.");
				return { executeCodeViaUI: async () => ({ success: true, result: { ok: true, nonsense: 1 } }) };
			},
			{ ...quietDiagrams(), isRemoteMode: true },
		);
		const [ct, st] = V1InMemory.createLinkedPair();
		await server.connect(st);
		const client = new V1Client({ name: "c", version: "0" });
		await client.connect(ct);
		for (const expected of ["NOT_CONNECTED", "BRIDGE_ERROR"]) {
			const body = JSON.parse(((await client.callTool({ name: "figjam_read_diagram", arguments: {} })).content as Array<{ text: string }>)[0].text);
			expect(body.code).toBe(expected);
			results.push([expected, body]);
		}
		await client.close();
		await server.close();

		for (const [what, body] of results) {
			const text = JSON.stringify(body);
			expect({ what, notInCloud: toolNamesIn(text).filter((n) => !cloud.has(n)) }).toEqual({ what, notInCloud: [] });
			for (const word of ["figma_enable_toolsets", "figma_call", "FIGMA_TOOLSETS", "fileKey", "skill"]) {
				expect({ what, word, found: text.includes(word) }).toEqual({ what, word, found: false });
			}
		}
	});
});

// ---------------------------------------------------------------------------
// Code Connect: figma_generate_code_connect, figma_get_code_connect_map and
// figma_audit_code_connect (src/core/codeconnect-tools.ts, Local + Cloud);
// figma_preview_code_connect, figma_publish_code_connect and
// figma_unpublish_code_connect (src/core/codeconnect-cli-tools.ts, Local only).
// ---------------------------------------------------------------------------

const CC_CLOUD_TOOLS = ["figma_audit_code_connect", "figma_generate_code_connect", "figma_get_code_connect_map"];
const CC_CLI_TOOLS = ["figma_preview_code_connect", "figma_publish_code_connect", "figma_unpublish_code_connect"];
const CC_TOOLS = [...CC_CLOUD_TOOLS, ...CC_CLI_TOOLS].sort();

/** As src/local.ts registers them: the process port injected, no default repo, no token. */
async function listLocalCc(): Promise<{ tools: Listed[]; server: any; close: () => Promise<void> }> {
	const server = new (withToolIdentity(McpServer))({ name: "local", version: "0" });
	const deps = {
		getDesktopConnector: async () => ({ executeCodeViaUI: jest.fn() }),
		isRemoteMode: false,
		ports: { exec: createNodeExecPort },
		envRoot: () => undefined,
		getToken: () => undefined,
	};
	registerCodeConnectTools(server, deps);
	registerCodeConnectCliTools(server, deps);
	registerToolsetTools(server as any);
	expect(applyToolAnnotations(server)).toEqual([]);
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await server.connect(st);
	const client = new Client({ name: "c", version: "0" });
	await client.connect(ct);
	const { tools } = await client.listTools();
	return {
		tools: tools as Listed[],
		server,
		close: async () => {
			await client.close();
			await server.close();
		},
	};
}

/** As src/index.ts registers them: v1 SDK, isRemoteMode, no ports, no CLI tools. */
async function listCloudCc(connector: unknown = { executeCodeViaUI: jest.fn() }) {
	const server = new (withToolIdentity(V1McpServer))({ name: "cloud", version: "0" });
	registerCodeConnectTools(server as any, { isRemoteMode: true, getDesktopConnector: async () => connector as any });
	applyToolAnnotations(server);
	const [ct, st] = V1InMemory.createLinkedPair();
	await server.connect(st);
	const client = new V1Client({ name: "c", version: "0" });
	await client.connect(ct);
	const { tools } = await client.listTools();
	return {
		tools: tools as unknown as Listed[],
		client,
		close: async () => {
			await client.close();
			await server.close();
		},
	};
}

const ccText = (res: { content: unknown }) => JSON.parse((res.content as Array<{ text: string }>)[0].text);

describe("Code Connect: registration", () => {
	it("Local registers the six tools, all classified", async () => {
		const { tools, close } = await listLocalCc();
		expect(tools.map((t) => t.name).filter((n) => CC_TOOLS.includes(n)).sort()).toEqual(CC_TOOLS);
		await close();
	});

	it("the CLI tools refuse to register in Cloud Mode even if called", () => {
		const names: string[] = [];
		registerCodeConnectCliTools({ registerTool: (n: string) => names.push(n) } as never, { isRemoteMode: true });
		expect(names).toEqual([]);
	});

	it("Cloud registers only generate, map and audit on the v1 SDK, and a bad argument returns isError for each", async () => {
		const connector = { executeCodeViaUI: jest.fn() };
		const { tools, client, close } = await listCloudCc(connector);
		expect(tools.map((t) => t.name).sort()).toEqual(CC_CLOUD_TOOLS);
		for (const name of CC_CLI_TOOLS) expect(tools.map((t) => t.name)).not.toContain(name);
		const BAD: Record<string, Record<string, unknown>> = {
			figma_generate_code_connect: { targets: [] },
			figma_get_code_connect_map: { maxInstances: 0 },
			figma_audit_code_connect: { failOn: "sometimes" },
		};
		for (const name of CC_CLOUD_TOOLS) {
			const res = await client.callTool({ name, arguments: BAD[name] });
			expect({ name, isError: res.isError }).toEqual({ name, isError: true });
		}
		expect(connector.executeCodeViaUI).not.toHaveBeenCalled();
		await close();
	});

	it("both Cloud paths in src/index.ts register generate/map/audit in Cloud form; the CLI module is never imported", () => {
		const src = readFileSync(resolve(root, "src/index.ts"), "utf8");
		const calls = [...src.matchAll(/registerCodeConnectTools\(([\s\S]*?)\);/g)].map((m) => m[1]);
		expect(calls).toHaveLength(2); // Durable Object /sse and stateless /mcp
		for (const c of calls) {
			expect(c).toContain("isRemoteMode: true");
			expect(c).not.toMatch(/\bports\s*:|\bexec\s*:|\bfs\s*:/);
		}
		const mcpStart = src.indexOf('if (url.pathname === "/mcp")');
		const mcpEnd = src.indexOf("statelessServer.connect(", mcpStart);
		expect(src.slice(mcpStart, mcpEnd)).toContain("registerCodeConnectTools(statelessServer");
		expect(src).not.toMatch(/codeconnect-cli-tools|registerCodeConnectCliTools|codeconnect\/exec-port/);
		const cloud = cloudToolNames();
		for (const name of CC_CLOUD_TOOLS) expect({ name, cloud: cloud.has(name) }).toEqual({ name, cloud: true });
		for (const name of CC_CLI_TOOLS) expect({ name, cloud: cloud.has(name) }).toEqual({ name, cloud: false });
	});

	it("Local registers both modules with the process port before annotations, tasks and toolsets, and kills CLI children on shutdown", () => {
		const src = readFileSync(resolve(root, "src/local.ts"), "utf8");
		for (const call of ["registerCodeConnectTools(server, ccDeps)", "registerCodeConnectCliTools(server, ccDeps)"]) {
			const at = src.indexOf(call);
			expect({ call, found: at > 0 }).toEqual({ call, found: true });
			for (const marker of ["registerToolsetTools(server", "applyToolAnnotations(server)", "enableTasksForTools(server", "applyToolsets(server"]) {
				expect({ call, marker, after: src.indexOf(marker) > at }).toEqual({ call, marker, after: true });
			}
		}
		const deps = src.slice(src.indexOf("const ccDeps = {"), src.indexOf("registerCodeConnectTools(server, ccDeps)"));
		expect(deps).toContain("isRemoteMode: false");
		expect(deps).toContain("ports: { exec: createNodeExecPort }");
		expect(deps).toContain("getConnectedFiles: () => this.wsServer?.getConnectedFiles() ?? []");
		const shutdown = src.slice(src.indexOf("async shutdown(): Promise<void> {"));
		const kill = shutdown.indexOf("killAllCliChildren();");
		expect(kill).toBeGreaterThan(shutdown.indexOf("defaultTaskStore.abortAll();"));
		expect(kill).toBeLessThan(shutdown.indexOf("await this.wsServer.stop();"));
	});
});

describe("Code Connect: schemas", () => {
	it("are Gemini-safe in both modes (no propertyNames, no z.any()-shaped nodes)", async () => {
		const local = await listLocalCc();
		const cloud = await listCloudCc();
		for (const tools of [local.tools, cloud.tools]) {
			for (const t of tools.filter((x) => CC_TOOLS.includes(x.name))) {
				expect(JSON.stringify(t.inputSchema)).not.toContain("propertyNames");
				expect({ name: t.name, issues: containsAnyTypeSchema(t.inputSchema) }).toEqual({ name: t.name, issues: [] });
			}
		}
		await local.close();
		await cloud.close();
	});

	it("Cloud schemas leave out the repository and write fields; fileKey stays because it works in Cloud", async () => {
		const LOCAL_ONLY = ["fileKey", "repoRoot", "project", "paths", "directory", "outputDir", "overwrite", "write", "manifestPath", "contractsDir"];
		// fileKey picks the Figma file: in Cloud the paired plugin is checked against it, else the file is read over REST.
		const EXCEPTIONS: Record<string, string[]> = {
			figma_generate_code_connect: ["fileKey"],
			figma_get_code_connect_map: ["fileKey"],
			figma_audit_code_connect: ["fileKey"],
		};
		const fieldsOf = (schema: any): string[] =>
			Object.keys(schema?.properties ?? {}).filter((k) => LOCAL_ONLY.includes(k)).sort();
		const { tools, client, close } = await listCloudCc();
		for (const t of tools) expect({ name: t.name, localOnly: fieldsOf(t.inputSchema) }).toEqual({ name: t.name, localOnly: EXCEPTIONS[t.name] });
		// Nothing nested carries them either (targets[] has nodeId/figmaUrl/codeComponent/propMap/outputPath).
		const generate = tools.find((t) => t.name === "figma_generate_code_connect")?.inputSchema as any;
		expect(fieldsOf(generate.properties.targets.items)).toEqual([]);
		// Local keeps them.
		const local = await listLocalCc();
		const localGenerate = local.tools.find((t) => t.name === "figma_generate_code_connect")?.inputSchema as any;
		expect(fieldsOf(localGenerate)).toEqual(["contractsDir", "fileKey", "manifestPath", "overwrite", "project", "repoRoot", "write"]);
		await local.close();

		// A client that sends repoRoot anyway never reaches a repository: the field is dropped and the
		// call asks for files, in Cloud words.
		const res = await client.callTool({ name: "figma_get_code_connect_map", arguments: { nodeId: "1:2", repoRoot: "/tmp/repo" } });
		expect(res.isError).toBe(true);
		expect(ccText(res)).toMatchObject({
			code: "CC_DOCS_REQUIRED",
			error: "Pass files: your Code Connect file contents (and figma.config.json).",
			hint: CLOUD_FILES_HINT,
		});
		const audit = await client.callTool({ name: "figma_audit_code_connect", arguments: { repoRoot: "/tmp/repo" } });
		expect(ccText(audit)).toMatchObject({ code: "CC_DOCS_REQUIRED", hint: CLOUD_FILES_HINT });
		const gen = await client.callTool({ name: "figma_generate_code_connect", arguments: { targets: [{ nodeId: "1:2" }], repoRoot: "/tmp/repo", write: true } });
		expect(ccText(gen).code).toBe("CC_DOCS_REQUIRED");
		expect(ccText(gen).error).toMatch(/^Pass codeSource/);
		expect(ccText(gen).hint).toBe(CLOUD_GENERATE_HINT);
		// Neither the errors nor the listing name a Local-only field or setting.
		for (const r of [res, audit, gen]) expect(JSON.stringify(ccText(r))).not.toMatch(/repoRoot|FIGMA_CODE_CONNECT_ROOT|FIGMA_ACCESS_TOKEN/);
		for (const t of tools) {
			expect({ name: t.name, listing: JSON.stringify({ d: t.description, s: t.inputSchema }).match(/repoRoot|FIGMA_CODE_CONNECT_ROOT|FIGMA_ACCESS_TOKEN/g) }).toEqual({
				name: t.name,
				listing: null,
			});
		}
		await close();
	});

	it("Cloud's not-connected errors name pairing and the sign-in, not FIGMA_ACCESS_TOKEN", async () => {
		// No bridge reachable and no REST access: the call fails before anything is read.
		const { client, close } = await listCloudCc(null);
		const files = [{ path: "src/Button.figma.ts", content: "// url=https://www.figma.com/design/abc/x?node-id=1-2\nimport figma from 'figma'\nexport default { example: figma.code`<Button />` }" }];
		const res = await client.callTool({ name: "figma_get_code_connect_map", arguments: { nodeId: "1:2", files } });
		expect(ccText(res)).toMatchObject({ code: "CC_NOT_CONNECTED", hint: notConnectedHint({ isRemoteMode: true }) });
		expect(JSON.stringify(ccText(res))).not.toMatch(/FIGMA_ACCESS_TOKEN/);
		expect(notConnectedHint({ isRemoteMode: true })).toContain("figma_pair_plugin");
		expect(notConnectedHint({ isRemoteMode: false })).toContain("FIGMA_ACCESS_TOKEN");
		await close();
	});
});

describe("Code Connect: hints, figma_call, toolsets, tasks", () => {
	it("hints follow the tool kinds; all six are open world", async () => {
		const { tools, close } = await listLocalCc();
		const hints = Object.fromEntries(tools.filter((t) => CC_TOOLS.includes(t.name)).map((t) => [t.name, t.annotations]));
		for (const name of ["figma_get_code_connect_map", "figma_audit_code_connect"]) {
			expect({ name, ...hints[name] }).toMatchObject({ name, readOnlyHint: true, destructiveHint: false, openWorldHint: true });
		}
		expect(hints.figma_generate_code_connect).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true });
		for (const name of CC_CLI_TOOLS) {
			expect({ name, ...hints[name] }).toMatchObject({ name, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
		}
		await close();
	});

	it("figma_call refuses generate and the three CLI tools, and runs map and audit", async () => {
		const { server, close } = await listLocalCc();
		applyToolsets(server, new Set(["core", "codeconnect"]));
		const reg = server._registeredTools;
		const call = async (tool: string, args = "{}") => {
			const res = await reg.figma_call.handler({ tool, arguments: args }, {});
			return JSON.parse(res.content[0].text);
		};
		for (const tool of ["figma_generate_code_connect", ...CC_CLI_TOOLS]) {
			expect({ tool, error: (await call(tool, '{"mode":"files"}')).error }).toEqual({ tool, error: expect.stringMatching(/can delete or overwrite/) });
		}
		// Reaches each read tool's own handler (nothing to read without a repo or files), so figma_call ran it.
		for (const tool of ["figma_get_code_connect_map", "figma_audit_code_connect"]) {
			expect({ tool, code: (await call(tool)).code }).toEqual({ tool, code: "CC_DOCS_REQUIRED" });
		}
		await close();
	});

	it("figma_enable_toolsets names the four Code Connect tools that must be called by name", async () => {
		const { server, close } = await listLocalCc();
		applyToolsets(server, new Set(["core"]));
		for (const name of CC_TOOLS) expect({ name, enabled: server._registeredTools[name].enabled }).toEqual({ name, enabled: false });
		const res = await server._registeredTools.figma_enable_toolsets.handler({ toolsets: ["codeconnect"] }, {});
		const body = JSON.parse(res.content[0].text);
		expect(body.tools.sort()).toEqual(CC_TOOLS);
		expect(body.note).toContain(
			"figma_generate_code_connect, figma_preview_code_connect, figma_publish_code_connect and figma_unpublish_code_connect can delete or overwrite, so they can't run through figma_call.",
		);
		expect(body.note).toContain("include codeconnect in FIGMA_TOOLSETS");
		await close();
	});

	it("run their MCP tasks in the handler, so none is in LOCAL_TASK_TOOLS (no double wrap)", () => {
		for (const name of CC_TOOLS) expect(LOCAL_TASK_TOOLS).not.toContain(name);
		const server = new (withToolIdentity(McpServer))({ name: "local", version: "0" });
		const deps = { isRemoteMode: false, ports: { exec: createNodeExecPort }, envRoot: () => undefined };
		registerCodeConnectTools(server, deps);
		registerCodeConnectCliTools(server, deps);
		expect(enableTasksForTools(server, LOCAL_TASK_TOOLS, { store: new TaskStore() }).filter((n) => CC_TOOLS.includes(n))).toEqual([]);
	});
});

describe("Code Connect: Local/Cloud boundary", () => {
	it("the Worker entry reaches the shared module but never the CLI tools or the process port", () => {
		const fromWorker = reachableFrom("src/index.ts");
		expect(fromWorker.has("src/core/codeconnect-tools.ts")).toBe(true); // sanity: the walk reaches the module
		for (const file of ["src/core/codeconnect-cli-tools.ts", "src/core/codeconnect/exec-port.ts", "src/core/codeconnect/cli-workspace.ts"]) {
			expect({ file, reached: fromWorker.has(file) }).toEqual({ file, reached: false });
		}
		const fromLocal = reachableFrom("src/local.ts");
		for (const file of ["src/core/codeconnect-tools.ts", "src/core/codeconnect-cli-tools.ts", "src/core/codeconnect/exec-port.ts"]) {
			expect({ file, reached: fromLocal.has(file) }).toEqual({ file, reached: true });
		}
	});

	it("Cloud descriptions and schemas name only tools Cloud registers, and no toolset settings", async () => {
		const cloud = cloudToolNames();
		const { tools, close } = await listCloudCc();
		for (const t of tools) {
			const text = JSON.stringify({ d: t.description, s: t.inputSchema });
			expect({ name: t.name, notInCloud: toolNamesIn(text).filter((n) => !cloud.has(n)) }).toEqual({ name: t.name, notInCloud: [] });
			for (const word of ["figma_enable_toolsets", "figma_call", "FIGMA_TOOLSETS", ...CC_CLI_TOOLS]) {
				expect({ name: t.name, word, found: text.includes(word) }).toEqual({ name: t.name, word, found: false });
			}
		}
		await close();
	});
});

// ── Web page / HTML import (figma_import_html) ──────────────────────────────

/** The text of one call: from `start` to the `);` that closes it (balanced parentheses). */
function callText(src: string, start: number): string {
	let depth = 0;
	for (let i = src.indexOf("(", start); i < src.length; i++) {
		if (src[i] === "(") depth++;
		else if (src[i] === ")" && --depth === 0) return src.slice(start, i + 1);
	}
	throw new Error("unbalanced call");
}

function callsOf(src: string, name: string): string[] {
	const out: string[] = [];
	for (let at = src.indexOf(`${name}(`); at >= 0; at = src.indexOf(`${name}(`, at + 1)) out.push(callText(src, at));
	return out;
}

describe("HTML import: registration", () => {
	it("Local registers figma_import_html, classified, in the assets toolset", async () => {
		const { tools, server, close } = await listLocal();
		expect(tools.map((t) => t.name)).toContain(HTML_TOOL);
		const { TOOLSETS, toolsetOf } = await import("../src/core/toolsets");
		expect(toolsetOf(HTML_TOOL)).toBe("assets");
		expect(TOOLSETS.assets.description).toMatch(/web pages/);
		// Not a core tool: with only core enabled it is hidden until the toolset is turned on.
		applyToolsets(server, new Set(["core"]));
		expect(server._registeredTools[HTML_TOOL].enabled).toBe(false);
		await close();
	});

	it("src/local.ts wires the launched-Chrome and attach backends, protected ports from the real port range, before annotations/tasks/toolsets", () => {
		const src = readFileSync(resolve(root, "src/local.ts"), "utf8");
		const calls = callsOf(src, "registerHtmlImportTools");
		expect(calls).toHaveLength(1);
		const [call] = calls as [string];
		const at = src.indexOf(call);
		for (const marker of ["registerToolsetTools(server", "applyToolAnnotations(server)", "enableTasksForTools(server", "applyToolsets(server"]) {
			expect({ marker, after: src.indexOf(marker) > at }).toEqual({ marker, after: true });
		}
		expect(call).toMatch(/^registerHtmlImportTools\(server, \(\) => this\.getDesktopConnector\(\),/);
		expect(call).toMatch(/process\.env\.FIGMA_HTML_IMPORT_CDP_URL && t\.kind === "url"\s*\?\s*createAttachCaptureBackend\(\)\s*:\s*createLocalCaptureBackend\(\)/);
		// The bridge range follows FIGMA_WS_PORT (the preferred port), plus the bound port and the
		// MCP HTTP port; never a hardcoded 9223–9232.
		expect(call).toMatch(/protectedBridgePorts\(\{\s*preferredPort: this\.wsPreferredPort,\s*boundPort: this\.wsActualPort,\s*httpPort: this\.httpEndpoint\?\.port \?\? null,?\s*\}\)/);
		expect(call).toContain("getPortRange(DEFAULT_WS_PORT)");
		expect(call).not.toMatch(/\b92(2[3-9]|3[0-2])\b/);
		expect(call).not.toContain("isRemoteMode");
	});

	it("src/local.ts closes every capture (Chrome and its profile, attach tabs) on shutdown, before the bridge stops", () => {
		const src = readFileSync(resolve(root, "src/local.ts"), "utf8");
		const start = src.indexOf("async shutdown(): Promise<void> {");
		expect(start).toBeGreaterThan(0);
		const body = src.slice(start, src.indexOf("\n\t}\n", start));
		const close = body.indexOf("closeAllLocalCaptures()");
		expect(close).toBeGreaterThan(0);
		expect(close).toBeLessThan(body.indexOf("this.wsServer.stop()"));
		expect(close).toBeGreaterThan(body.indexOf("defaultTaskStore.abortAll()"));
	});

	it("both Cloud paths in src/index.ts register it with Browser Rendering and the per-user quota", () => {
		const src = readFileSync(resolve(root, "src/index.ts"), "utf8");
		const calls = callsOf(src, "registerHtmlImportTools");
		expect(calls).toHaveLength(2); // Durable Object /sse and stateless /mcp
		for (const c of calls) {
			expect(c).toContain("isRemoteMode: true");
			expect(c).toMatch(/getCaptureBackend: \(\) => createCloudCaptureBackend\(/);
			expect(c).toMatch(/acquireSlot: \(\) =>\s*acquireCloudImportSlot\(/);
			expect(c).not.toContain("protectedLocalPorts");
		}
		// /sse: this session's own token from props (undefined on the deprecated server-wide token,
		// which the slot refuses with CLOUD_AUTH_REQUIRED); /mcp: the request's bearer token.
		expect(calls[0]).toContain("figmaAccessToken");
		expect(calls[1]).toContain("acquireCloudImportSlot(env, bearerToken)");
		const mcpStart = src.indexOf('if (url.pathname === "/mcp")');
		const mcpEnd = src.indexOf("statelessServer.connect(", mcpStart);
		expect(src.slice(mcpStart, mcpEnd)).toContain("registerHtmlImportTools(statelessServer");
		expect(cloudToolNames().has(HTML_TOOL)).toBe(true);
	});

	it("the Worker has the Browser Rendering binding, the CPU limit large imports need, and the env flags", () => {
		const wrangler = readFileSync(resolve(root, "wrangler.jsonc"), "utf8")
			.replace(/\/\*[\s\S]*?\*\//g, "")
			.replace(/^\s*\/\/.*$/gm, "")
			.replace(/,(\s*[}\]])/g, "$1"); // JSONC allows trailing commas
		const config = JSON.parse(wrangler);
		expect(config.browser).toEqual({ binding: "BROWSER" });
		expect(config.limits.cpu_ms).toBeGreaterThanOrEqual(120000);
		const env = readFileSync(resolve(root, "src/browser-manager.ts"), "utf8");
		expect(env).toMatch(/HTML_IMPORT_CLOUD\?: string;/);
		expect(env).toMatch(/HTML_IMPORT_DAILY_LIMIT\?: string;/);
	});
});

describe("HTML import: schemas, hints, figma_call, tasks", () => {
	it("the Cloud schema leaves out fileKey and the file:// wording; Local keeps both", async () => {
		const local = await listLocal();
		const cloud = await listCloud();
		const schemaOf = (tools: Listed[]) => tools.find((t) => t.name === HTML_TOOL)?.inputSchema as any;
		expect(schemaOf(local.tools).properties.fileKey).toBeDefined();
		expect(schemaOf(local.tools).properties.url.description).toContain("file://");
		expect(schemaOf(cloud.tools).properties.fileKey).toBeUndefined();
		expect(JSON.stringify(schemaOf(cloud.tools))).not.toMatch(/file:\/\/|FIGMA_HTML_IMPORT/);
		await local.close();
		await cloud.close();
	});

	it("hints: an additive, non-idempotent write that reaches arbitrary web origins", async () => {
		const { tools, close } = await listLocal();
		const t = tools.find((x) => x.name === HTML_TOOL);
		expect(t?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
		await close();
	});

	it("figma_call runs it (it never deletes or overwrites) and the enable note doesn't name it", async () => {
		const { server, close } = await listLocal();
		applyToolsets(server, new Set(["core"]));
		const enabled = JSON.parse((await server._registeredTools.figma_enable_toolsets.handler({ toolsets: ["assets"] }, {})).content[0].text);
		expect(enabled.tools).toContain(HTML_TOOL);
		expect(enabled.note).not.toContain(HTML_TOOL);
		const res = await server._registeredTools.figma_call.handler({ tool: HTML_TOOL, arguments: "{}" }, {});
		const body = JSON.parse(res.content[0].text);
		// Reached the tool's own validation, so figma_call ran it.
		expect(body.code).toBe("INVALID_INPUT");
		expect(body.error).toMatch(/Pass url or html/);
		await close();
	});

	it("runs its own MCP task in the handler, so it is not in LOCAL_TASK_TOOLS (no double wrap)", () => {
		expect(LOCAL_TASK_TOOLS).not.toContain(HTML_TOOL);
		const server = new (withToolIdentity(McpServer))({ name: "local", version: "0" });
		registerHtmlImportTools(server, async () => ({}) as any);
		expect(enableTasksForTools(server, LOCAL_TASK_TOOLS, { store: new TaskStore() })).not.toContain(HTML_TOOL);
	});
});

describe("HTML import: Cloud refuses private and loopback targets", () => {
	const callCloud = async (args: Record<string, unknown>, html: Parameters<typeof listCloud>[1] = {}) => {
		const connector = { executeCodeViaUI: jest.fn() };
		const launch = jest.fn(async () => Promise.reject(new Error("no browser in tests")));
		const cloud = await listCloud(connector, { launch, ...html });
		const res = await cloud.client.callTool({ name: HTML_TOOL, arguments: args });
		await cloud.close();
		const body = JSON.parse((res.content as Array<{ text: string }>)[0]?.text ?? "{}");
		return { res, body, connector, launch };
	};

	it.each([
		"http://localhost:3000/",
		"http://127.0.0.1:9223/",
		"http://[::1]:8080/",
		"http://10.0.0.5/admin",
		"http://192.168.1.20/",
		"http://169.254.169.254/latest/meta-data/",
		"http://0x7f000001/",
		"http://printer.local/",
		"http://intranet/",
	])("%s → PRIVATE_ADDRESS_BLOCKED before Figma or the browser", async (url) => {
		const resolveHost = jest.fn(async () => ["93.184.215.14"]);
		const { res, body, connector, launch } = await callCloud({ url }, { resolveHost });
		expect(res.isError).toBe(true);
		expect(body.code).toBe("PRIVATE_ADDRESS_BLOCKED");
		expect(connector.executeCodeViaUI).not.toHaveBeenCalled();
		expect(launch).not.toHaveBeenCalled();
		expect(resolveHost).not.toHaveBeenCalled(); // literals and special names never reach DNS
	});

	it("a public name whose DNS answers include a private address is refused (DoH resolver wired)", async () => {
		const resolveHost = jest.fn(async () => ["93.184.215.14", "10.0.0.7"]);
		const { res, body, connector, launch } = await callCloud({ url: "https://preview.example-shop.com/" }, { resolveHost });
		expect(res.isError).toBe(true);
		expect(body.code).toBe("PRIVATE_ADDRESS_BLOCKED");
		expect(resolveHost).toHaveBeenCalledWith("preview.example-shop.com");
		expect(connector.executeCodeViaUI).not.toHaveBeenCalled();
		expect(launch).not.toHaveBeenCalled();
	});

	it("fails closed when DNS can't be checked, and refuses file:// and a private baseUrl", async () => {
		const dns = await callCloud({ url: "https://example.org/" }, { resolveHost: async () => Promise.reject(new Error("DoH down")) });
		expect(dns.body.code).toBe("DNS_UNVERIFIED");
		const file = await callCloud({ url: "file:///etc/passwd" });
		expect(file.body.code).toBe("URL_SCHEME_NOT_ALLOWED");
		const base = await callCloud({ html: "<p>x</p>", baseUrl: "http://localhost:5173/" });
		expect(base.body.code).toBe("PRIVATE_ADDRESS_BLOCKED");
		for (const r of [dns, file, base]) {
			expect(r.res.isError).toBe(true);
			expect(r.connector.executeCodeViaUI).not.toHaveBeenCalled();
			expect(r.launch).not.toHaveBeenCalled();
		}
	});
});

describe("HTML import: Local/Cloud boundary", () => {
	it("the Worker entry reaches the tool and the Browser Rendering backend, never the Node-only local/ capture code", () => {
		const fromWorker = reachableFrom("src/index.ts");
		expect(fromWorker.has("src/core/html-import-tools.ts")).toBe(true);
		expect(fromWorker.has("src/cloud-html-capture.ts")).toBe(true);
		expect([...fromWorker].filter((f) => f.startsWith("src/core/html-import/local/"))).toEqual([]);
		const fromLocal = reachableFrom("src/local.ts");
		for (const f of ["local-backend.ts", "attach-backend.ts", "protected-ports.ts", "chrome-process.ts"]) {
			expect({ f, reached: fromLocal.has(`src/core/html-import/local/${f}`) }).toEqual({ f, reached: true });
		}
		expect(fromLocal.has("src/cloud-html-capture.ts")).toBe(false);
	});

	it("the Worker-side HTML import modules' errors, hints and plugin script text name only tools Cloud registers", () => {
		const cloud = cloudToolNames();
		const files = [...reachableFrom("src/core/html-import-tools.ts"), ...reachableFrom("src/cloud-html-capture.ts")]
			.filter((f) => /^src\/core\/html-import-tools\.ts$|^src\/cloud-html-capture\.ts$|^src\/core\/html-import\/(?!local\/)/.test(f))
			.sort();
		expect(files).toEqual(expect.arrayContaining(["src/core/html-import-tools.ts", "src/core/html-import/contract.ts", "src/core/html-import/errors.ts", "src/core/html-import/pipeline.ts", "src/cloud-html-capture.ts"]));
		for (const file of [...new Set(files)]) {
			const text = readFileSync(resolve(root, file), "utf8")
				.replace(/\/\*[\s\S]*?\*\//g, "")
				.replace(/^\s*\/\/.*$/gm, "");
			expect({ file, notInCloud: toolNamesIn(text).filter((n) => !cloud.has(n)) }).toEqual({ file, notInCloud: [] });
		}
	});
});
