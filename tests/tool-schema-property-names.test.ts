/**
 * zod 4 converts every z.record() to JSON Schema with `propertyNames: {type:"string"}`.
 * Gemini rejects that keyword with a 400, so tools/list must not carry it.
 */

import { z } from "zod";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { withToolIdentity } from "../src/core/identity";
import { registerWriteTools } from "../src/core/write-tools";
import { registerAssetTools } from "../src/core/asset-tools";
import { createNodeAssetFs } from "../src/core/assets/node-fs";
import { registerDiagramTools } from "../src/core/diagram-tools";
import { registerCodeConnectTools } from "../src/core/codeconnect-tools";
import { registerCodeConnectCliTools } from "../src/core/codeconnect-cli-tools";
import { createNodeExecPort } from "../src/core/codeconnect/exec-port";
import { registerHtmlImportTools } from "../src/core/html-import-tools";

describe("tools/list through withToolIdentity", () => {
	it("serves record schemas without propertyNames", async () => {
		const server = new (withToolIdentity(McpServer))({ name: "t", version: "0" });
		server.registerTool(
			"record_tool",
			{
				description: "test",
				inputSchema: z.object({ overrides: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional() }),
			},
			async () => ({ content: [{ type: "text", text: "ok" }] }),
		);

		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);
		const client = new Client({ name: "c", version: "0" });
		await client.connect(clientTransport);

		const { tools } = await client.listTools();
		const overrides = (tools[0].inputSchema.properties as Record<string, any>).overrides;
		expect(overrides.type).toBe("object");
		expect(overrides.additionalProperties).toEqual({ type: ["string", "number", "boolean"] });
		expect(JSON.stringify(tools)).not.toContain("propertyNames");

		await client.close();
		await server.close();
	});

	it("leaves no propertyNames in the real write tools (records nested in arrays)", async () => {
		const server = new (withToolIdentity(McpServer))({ name: "t", version: "0" });
		registerWriteTools(server, async () => ({}) as any);
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		await server.connect(serverTransport);
		const client = new Client({ name: "c", version: "0" });
		await client.connect(clientTransport);
		const { tools } = await client.listTools();
		expect(tools.length).toBeGreaterThan(10);
		expect(JSON.stringify(tools)).not.toContain("propertyNames");
		await client.close();
		await server.close();
	});

	it("leaves no propertyNames in the asset import/export tools, in Local and Cloud form", async () => {
		// Local Mode is the form with a filesystem (as src/local.ts registers it); Cloud has none.
		for (const options of [{ fs: createNodeAssetFs() }, { isRemoteMode: true }]) {
			const server = new (withToolIdentity(McpServer))({ name: "t", version: "0" });
			registerAssetTools(server, async () => ({}), options);
			const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
			await server.connect(serverTransport);
			const client = new Client({ name: "c", version: "0" });
			await client.connect(clientTransport);
			const { tools } = await client.listTools();
			expect(tools.map((t) => t.name).sort()).toEqual(["figma_export_assets", "figma_import_image", "figma_import_svg"]);
			expect(JSON.stringify(tools)).not.toContain("propertyNames");
			await client.close();
			await server.close();
		}
	});

	it("leaves no propertyNames in the FigJam diagram tools, in Local and Cloud form", async () => {
		// The JSON graph input nests node, edge and group objects; none of them may come out as a record.
		for (const options of [{}, { isRemoteMode: true }]) {
			const server = new (withToolIdentity(McpServer))({ name: "t", version: "0" });
			registerDiagramTools(server, async () => ({ executeCodeViaUI: jest.fn() }), options);
			const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
			await server.connect(serverTransport);
			const client = new Client({ name: "c", version: "0" });
			await client.connect(clientTransport);
			const { tools } = await client.listTools();
			expect(tools.map((t) => t.name).sort()).toEqual(["figjam_generate_diagram", "figjam_read_diagram", "figjam_replace_diagram"]);
			expect(JSON.stringify(tools)).not.toContain("propertyNames");
			await client.close();
			await server.close();
		}
	});

	it("leaves no propertyNames in the Code Connect tools, in Local and Cloud form", async () => {
		const LOCAL = [
			"figma_audit_code_connect",
			"figma_generate_code_connect",
			"figma_get_code_connect_map",
			"figma_preview_code_connect",
			"figma_publish_code_connect",
			"figma_unpublish_code_connect",
		];
		const CLOUD = ["figma_audit_code_connect", "figma_generate_code_connect", "figma_get_code_connect_map"];
		for (const remote of [false, true]) {
			const server = new (withToolIdentity(McpServer))({ name: "t", version: "0" });
			// As src/local.ts registers them (process port injected) and as src/index.ts does (no ports, no CLI tools).
			const deps = remote ? { isRemoteMode: true } : { isRemoteMode: false, ports: { exec: createNodeExecPort } };
			registerCodeConnectTools(server, deps);
			if (!remote) registerCodeConnectCliTools(server, deps);
			const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
			await server.connect(serverTransport);
			const client = new Client({ name: "c", version: "0" });
			await client.connect(clientTransport);
			const { tools } = await client.listTools();
			expect(tools.map((t) => t.name).sort()).toEqual(remote ? CLOUD : LOCAL);
			expect(JSON.stringify(tools)).not.toContain("propertyNames");
			await client.close();
			await server.close();
		}
	});

	it("leaves no propertyNames in figma_import_html, in Local and Cloud form", async () => {
		for (const options of [{}, { isRemoteMode: true }]) {
			const server = new (withToolIdentity(McpServer))({ name: "t", version: "0" });
			registerHtmlImportTools(server, async () => ({}) as any, options);
			const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
			await server.connect(serverTransport);
			const client = new Client({ name: "c", version: "0" });
			await client.connect(clientTransport);
			const { tools } = await client.listTools();
			expect(tools.map((t) => t.name)).toEqual(["figma_import_html"]);
			expect(JSON.stringify(tools)).not.toContain("propertyNames");
			await client.close();
			await server.close();
		}
	});
});
