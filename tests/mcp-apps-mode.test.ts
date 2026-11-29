/**
 * MCP Apps tools are listed only to clients that can render apps (unset
 * ENABLE_MCP_APPS), on the v2 SDK (local) and the v1 SDK (Cloudflare).
 */
import { McpServer as V2McpServer, InMemoryTransport as V2InMemory } from "@modelcontextprotocol/server";
import { Client as V2Client } from "@modelcontextprotocol/client";
import { McpServer as V1McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client as V1Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport as V1InMemory } from "@modelcontextprotocol/sdk/inMemory.js";
import { APP_MIME_TYPE, UI_EXTENSION_ID, appsMode, clientSupportsApps, listAppToolsOnlyForAppClients } from "../src/core/mcp-apps";

const UI_CAPS = { extensions: { [UI_EXTENSION_ID]: { mimeTypes: [APP_MIME_TYPE] } } };
const text = () => ({ content: [{ type: "text" as const, text: "ok" }] });

function register(server: any) {
	for (const n of ["figma_get_status", "figma_browse_tokens", "token_browser_refresh", "figma_audit_design_system", "ds_dashboard_refresh"]) {
		server.registerTool(n, { description: n }, async () => text());
	}
}

async function namesV2(caps: object) {
	const server = new V2McpServer({ name: "t", version: "0" });
	register(server);
	expect(listAppToolsOnlyForAppClients(server)).toBe(true);
	const [a, b] = V2InMemory.createLinkedPair();
	const client = new V2Client({ name: "c", version: "0" }, { capabilities: caps as any });
	await Promise.all([server.connect(b), client.connect(a)]);
	const { tools } = await client.listTools();
	await client.close();
	return tools.map((t: any) => t.name).sort();
}

async function namesV1(caps: object) {
	const server = new V1McpServer({ name: "t", version: "0" });
	register(server);
	expect(listAppToolsOnlyForAppClients(server)).toBe(true);
	const [a, b] = V1InMemory.createLinkedPair();
	const client = new V1Client({ name: "c", version: "0" }, { capabilities: caps as any });
	await Promise.all([server.connect(b), client.connect(a)]);
	const { tools } = await client.listTools();
	await client.close();
	return tools.map((t: any) => t.name).sort();
}

describe("MCP Apps mode", () => {
	it("reads ENABLE_MCP_APPS", () => {
		expect(appsMode("true")).toBe("on");
		expect(appsMode("false")).toBe("off");
		expect(appsMode("")).toBe("auto");
		expect(appsMode("FALSE")).toBe("off");
	});
	it("recognizes app-capable clients", () => {
		expect(clientSupportsApps(UI_CAPS)).toBe(true);
		expect(clientSupportsApps({ extensions: { [UI_EXTENSION_ID]: {} } })).toBe(true);
		expect(clientSupportsApps({ extensions: { [UI_EXTENSION_ID]: { mimeTypes: ["text/plain"] } } })).toBe(false);
		expect(clientSupportsApps({})).toBe(false);
		expect(clientSupportsApps(undefined)).toBe(false);
	});
	it.each([
		["v2", namesV2],
		["v1", namesV1],
	])("lists app tools only to app-capable clients (%s SDK)", async (_sdk, names) => {
		expect(await names(UI_CAPS)).toEqual(["ds_dashboard_refresh", "figma_audit_design_system", "figma_browse_tokens", "figma_get_status", "token_browser_refresh"]);
		expect(await names({})).toEqual(["figma_get_status"]);
	});
});
