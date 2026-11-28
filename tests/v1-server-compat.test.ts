/**
 * Spike: the shared src/core tool modules now call registerTool(name, { inputSchema: z.object(...) }, cb)
 * (the v2 form). The Cloudflare build still hands them a v1 McpServer (agents' McpAgent is v1-only).
 * Check that v1 accepts the same calls at runtime and validates arguments.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerSlotTools } from "../src/core/slot-tools";
import { registerAssetTools } from "../src/core/asset-tools";
import { registerDiagramTools } from "../src/core/diagram-tools";
import { registerCodeConnectTools } from "../src/core/codeconnect-tools";
import { CLOUD_FILES_HINT } from "../src/core/codeconnect/tool-env";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeConnector, makeFigma } from "./codeconnect/fake-figma";
import { acmeDocument } from "./codeconnect/figma-doc";
import { FIXTURES } from "./codeconnect/helpers";
import { withToolIdentity } from "../src/core/identity";

describe("v1 McpServer runs the v2-style shared tool modules", () => {
	it("lists, validates, and calls tools", async () => {
		const server = new (withToolIdentity(McpServer))({ name: "cloud", version: "0" });
		const connector = { getSlots: jest.fn().mockResolvedValue({ success: true, slots: [] }) };
		registerSlotTools(server as any, async () => connector as any);

		const [ct, st] = InMemoryTransport.createLinkedPair();
		await server.connect(st);
		const client = new Client({ name: "c", version: "0" });
		await client.connect(ct);

		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name)).toContain("figma_get_slots");
		const getSlots = tools.find((t) => t.name === "figma_get_slots")!;
		expect(getSlots.inputSchema.type).toBe("object");
		expect(Object.keys(getSlots.inputSchema.properties ?? {}).length).toBeGreaterThan(0);

		const bad = await client.callTool({ name: "figma_get_slots", arguments: { nodeId: 42 } });
		expect(bad.isError).toBe(true);

		await client.close();
		await server.close();
	});

	it("lists, validates and calls the asset tools as Cloud registers them (no filesystem)", async () => {
		const server = new (withToolIdentity(McpServer))({ name: "cloud", version: "0" });
		const connector = { executeCodeViaUI: jest.fn() };
		registerAssetTools(server as any, async () => connector as any, { isRemoteMode: true });

		const [ct, st] = InMemoryTransport.createLinkedPair();
		await server.connect(st);
		const client = new Client({ name: "c", version: "0" });
		await client.connect(ct);

		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual(["figma_export_assets", "figma_import_image", "figma_import_svg"]);
		for (const t of tools) expect(t.inputSchema.type).toBe("object");

		// Schema validation (wrong type) and the handler's Cloud rules both answer isError, before Figma is contacted.
		expect((await client.callTool({ name: "figma_import_svg", arguments: { svgs: "not-an-array" } })).isError).toBe(true);
		const dir = await client.callTool({ name: "figma_import_svg", arguments: { directory: "/tmp/icons" } });
		expect(dir.isError).toBe(true);
		expect(JSON.stringify(dir.content)).toContain("only Local Mode can do");
		const img = await client.callTool({ name: "figma_import_image", arguments: { images: [{ path: "/tmp/a.png" }] } });
		expect(img.isError).toBe(true);
		const files = await client.callTool({ name: "figma_export_assets", arguments: { output: "files" } });
		expect(files.isError).toBe(true);
		expect(JSON.stringify(files.content)).toContain("Writing files is Local Mode only.");
		expect(connector.executeCodeViaUI).not.toHaveBeenCalled();

		await client.close();
		await server.close();
	});

	it("lists, validates and calls the FigJam diagram tools as Cloud registers them", async () => {
		const server = new (withToolIdentity(McpServer))({ name: "cloud", version: "0" });
		const connector = { executeCodeViaUI: jest.fn() };
		registerDiagramTools(server as any, async () => connector as any, { isRemoteMode: true, getServerVersion: () => "0" });

		const [ct, st] = InMemoryTransport.createLinkedPair();
		await server.connect(st);
		const client = new Client({ name: "c", version: "0" });
		await client.connect(ct);

		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual(["figjam_generate_diagram", "figjam_read_diagram", "figjam_replace_diagram"]);
		for (const t of tools) {
			expect(t.inputSchema.type).toBe("object");
			expect(Object.keys(t.inputSchema.properties ?? {})).not.toContain("fileKey");
		}

		// Schema validation answers isError for each tool before Figma is contacted.
		expect((await client.callTool({ name: "figjam_generate_diagram", arguments: { mermaid: 42 } })).isError).toBe(true);
		expect((await client.callTool({ name: "figjam_replace_diagram", arguments: {} })).isError).toBe(true);
		expect((await client.callTool({ name: "figjam_read_diagram", arguments: { maxNodes: 0 } })).isError).toBe(true);
		// dryRun parses and lays out with no connection.
		const dry = await client.callTool({ name: "figjam_generate_diagram", arguments: { mermaid: "sequenceDiagram\n  A->>B: hi", dryRun: true } });
		expect(dry.isError).toBeFalsy();
		expect(JSON.parse((dry.content as Array<{ text: string }>)[0].text)).toMatchObject({ success: true, dryRun: true, kind: "sequence" });
		expect(connector.executeCodeViaUI).not.toHaveBeenCalled();

		await client.close();
		await server.close();
	});

	it("lists, validates and calls the Code Connect tools as Cloud registers them (inline files, no CLI tools)", async () => {
		const server = new (withToolIdentity(McpServer))({ name: "cloud", version: "0" });
		const connector = fakeConnector(makeFigma(acmeDocument()).figma);
		registerCodeConnectTools(server as any, { isRemoteMode: true, getDesktopConnector: async () => connector });

		const [ct, st] = InMemoryTransport.createLinkedPair();
		await server.connect(st);
		const client = new Client({ name: "c", version: "0" });
		await client.connect(ct);

		const { tools } = await client.listTools();
		expect(tools.map((t) => t.name).sort()).toEqual(["figma_audit_code_connect", "figma_generate_code_connect", "figma_get_code_connect_map"]);
		for (const t of tools) expect(t.inputSchema.type).toBe("object");
		const text = (r: { content: unknown }) => JSON.parse((r.content as Array<{ text: string }>)[0].text);

		// Schema validation, then the Cloud rules: nothing to read is CC_DOCS_REQUIRED, before Figma is contacted.
		expect((await client.callTool({ name: "figma_generate_code_connect", arguments: { targets: [] } })).isError).toBe(true);
		const none = await client.callTool({ name: "figma_get_code_connect_map", arguments: { nodeId: "20:2" } });
		expect(none.isError).toBe(true);
		expect(text(none)).toMatchObject({
			code: "CC_DOCS_REQUIRED",
			error: "Pass files: your Code Connect file contents (and figma.config.json).",
			hint: CLOUD_FILES_HINT,
		});
		expect(JSON.stringify(text(none))).not.toMatch(/repoRoot/);
		expect(connector.calls).toHaveLength(0);

		// A real call on inline files: the instance maps to the Button template and renders.
		const files = [
			{ path: "figma.config.json", content: JSON.stringify({ codeConnect: { include: ["src/**/*.figma.ts"], label: "React" } }) },
			{ path: "src/Button.figma.ts", content: readFileSync(join(FIXTURES, "golden", "Button.figma.ts"), "utf8") },
		];
		const map = await client.callTool({ name: "figma_get_code_connect_map", arguments: { nodeId: "20:2", files } });
		expect(map.isError).toBeFalsy();
		expect(text(map).instances[0].codeConnect).toMatchObject({ componentName: "Button", label: "React" });

		await client.close();
		await server.close();
	});
});
