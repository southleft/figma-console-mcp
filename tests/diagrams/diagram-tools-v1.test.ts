/**
 * The Cloudflare build hands shared tool modules a v1 McpServer (agents'
 * McpAgent is v1-only). registerDiagramTools must list, validate and run there
 * too, and the remote-mode schema must not offer fileKey (spec §21.2).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerDiagramTools } from "../../src/core/diagram-tools";
import { ProbeCache } from "../../src/core/diagrams/pipeline";
import { withToolIdentity } from "../../src/core/identity";
import { FakeFigJam } from "./fake-figjam";

async function connect(isRemoteMode: boolean, fake = new FakeFigJam()) {
	const server = new (withToolIdentity(McpServer))({ name: "cloud", version: "0" });
	registerDiagramTools(server as never, async () => fake.connector(), {
		isRemoteMode,
		probeCache: new ProbeCache(),
		logger: { info: jest.fn(), warn: jest.fn() },
	});
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await server.connect(st);
	const client = new Client({ name: "c", version: "0" });
	await client.connect(ct);
	return { server, client, fake };
}

const textOf = (r: unknown) => JSON.parse(((r as { content: Array<{ text: string }> }).content[0]).text);

describe("figjam_generate_diagram on the v1 McpServer", () => {
	it("lists the tool without fileKey in remote mode, rejects bad args, and runs dryRun", async () => {
		const { server, client } = await connect(true);
		const { tools } = await client.listTools();
		const tool = tools.find((t) => t.name === "figjam_generate_diagram");
		expect(tool).toBeDefined();
		expect(tool?.inputSchema.type).toBe("object");
		const props = Object.keys(tool?.inputSchema.properties ?? {});
		expect(props).toContain("mermaid");
		expect(props).toContain("placement");
		expect(props).not.toContain("fileKey");
		expect(JSON.stringify(tools)).not.toContain("propertyNames");

		const bad = await client.callTool({ name: "figjam_generate_diagram", arguments: { mermaid: 42 } });
		expect(bad.isError).toBe(true);

		const dry = await client.callTool({ name: "figjam_generate_diagram", arguments: { mermaid: "flowchart LR\n a --> b", dryRun: true } });
		expect(dry.isError).toBeFalsy();
		expect(textOf(dry)).toMatchObject({ success: true, dryRun: true, kind: "flowchart", counts: { nodes: 2, edges: 1 } });
		await client.close();
		await server.close();
	});

	it("keeps fileKey in Local Mode and draws through the connector", async () => {
		const { server, client, fake } = await connect(false);
		const { tools } = await client.listTools();
		expect(Object.keys(tools.find((t) => t.name === "figjam_generate_diagram")?.inputSchema.properties ?? {})).toContain("fileKey");
		const r = await client.callTool({ name: "figjam_generate_diagram", arguments: { mermaid: "flowchart LR\n a --> b" } });
		expect(r.isError).toBeFalsy();
		expect(textOf(r)).toMatchObject({ success: true, counts: { shapes: 2, connectors: 1 } });
		expect(fake.byType("SHAPE_WITH_TEXT")).toHaveLength(2);
		await client.close();
		await server.close();
	});

	it("replace and read list and run on v1 (Cloud): no fileKey; an edited diagram needs discardEdits (no elicitation)", async () => {
		const { server, client, fake } = await connect(true);
		const { tools } = await client.listTools();
		for (const name of ["figjam_replace_diagram", "figjam_read_diagram"]) {
			const t = tools.find((x) => x.name === name);
			expect(t).toBeDefined();
			expect(Object.keys(t?.inputSchema.properties ?? {})).not.toContain("fileKey");
		}
		// v1 can't show a confirmation, so the Cloud texts don't promise one: they say to ask in chat and pass discardEdits.
		const replace = tools.find((x) => x.name === "figjam_replace_diagram");
		expect(replace?.description).not.toContain("asked to confirm");
		expect(replace?.description).toContain("discardEdits: true");
		const discard = (replace?.inputSchema.properties as Record<string, { description?: string }>).discardEdits.description ?? "";
		expect(discard).not.toContain("Ignored when the user can be asked");
		expect(discard).toContain("after the user agrees in chat");
		const g = textOf(await client.callTool({ name: "figjam_generate_diagram", arguments: { mermaid: "flowchart LR\n a[A] --> b[B]" } }));
		const list = textOf(await client.callTool({ name: "figjam_read_diagram", arguments: {} }));
		expect(list.diagrams).toEqual([expect.objectContaining({ diagramId: g.diagramId, edited: false })]);
		(fake.byId.get(g.nodeIds.a) as { text: { characters: string } }).text.characters = "A2";
		const lost = await client.callTool({ name: "figjam_replace_diagram", arguments: { diagramId: g.diagramId, mermaid: "flowchart LR\n a --> b --> c" } });
		expect(lost.isError).toBe(true);
		expect(textOf(lost).code).toBe("EDITS_WOULD_BE_LOST");
		const ok = await client.callTool({ name: "figjam_replace_diagram", arguments: { diagramId: g.diagramId, mermaid: "flowchart LR\n a --> b --> c", discardEdits: true } });
		expect(ok.isError).toBeFalsy();
		expect(textOf(ok)).toMatchObject({ success: true, replaced: { revision: 2, editsDiscarded: true } });
		await client.close();
		await server.close();
	});
});
