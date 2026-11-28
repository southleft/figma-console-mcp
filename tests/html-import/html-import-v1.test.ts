/**
 * figma_import_html on the v1 SDK (html.md §16 html-import-v1.test.ts), the way the Cloudflare
 * Worker registers it: a v1 McpServer, a fake Browser Rendering backend, a fake connector. Progress
 * arrives through `extra.sendNotification`; a client-side abort reaches the pipeline through
 * `extra.signal`, ends the call with CANCELLED and closes the browser.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { resetPipelineStateForTests } from "../../src/core/html-import/pipeline";
import { registerHtmlImportTools } from "../../src/core/html-import-tools";
import { withToolIdentity } from "../../src/core/identity";
import { FakeBackend, type FakeBackendOptions, paragraphsRaw } from "./fake-backend";
import { FakeBridge, MockFigma } from "./mock-figma";

// biome-ignore lint/suspicious/noExplicitAny: tool results are untyped JSON.
type Any = any;

async function setup(backendOptions: Partial<FakeBackendOptions> = {}) {
	const figma = new MockFigma({
		fonts: [{ family: "Inter", style: "Regular" }],
		fileKey: "file-a",
	});
	const bridge = new FakeBridge([figma]);
	const backend = new FakeBackend({
		kind: "cloud-browser-rendering",
		raws: [paragraphsRaw(4)],
		...backendOptions,
	});
	const log = { info: jest.fn(), warn: jest.fn() };
	const slot = { taken: 0, released: 0 };
	const server = new (withToolIdentity(McpServer))({ name: "cloud", version: "0" });
	registerHtmlImportTools(server as never, async () => bridge.connector(), {
		isRemoteMode: true,
		getCaptureBackend: () => backend,
		acquireSlot: async () => {
			slot.taken++;
			return () => {
				slot.released++;
			};
		},
		logger: log,
		pipeline: { importId: () => "imp0000v1", heartbeatMs: 20 },
	});
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await server.connect(st);
	const client = new Client({ name: "c", version: "0" });
	await client.connect(ct);
	const close = async () => {
		await client.close();
		await server.close();
	};
	return { client, server, backend, bridge, figma, log, slot, close };
}

beforeEach(() => resetPipelineStateForTests());

describe("figma_import_html on the v1 SDK (Cloud)", () => {
	it("lists a non-empty object schema without Local-only fields", async () => {
		const { client, close } = await setup();
		try {
			const { tools } = await client.listTools();
			const tool = tools.find((t) => t.name === "figma_import_html");
			expect(tool).toBeDefined();
			expect(tool?.inputSchema.type).toBe("object");
			const props = Object.keys(tool?.inputSchema.properties ?? {});
			expect(props).toEqual(expect.arrayContaining(["url", "html", "viewports", "designSystem"]));
			expect(props).not.toContain("fileKey");
			expect(tool?.description).toMatch(/^Capture a web page or an HTML string/);
		} finally {
			await close();
		}
	});

	it("a fileKey argument is stripped by the SDK: the import builds in the one paired file, no call carries a key", async () => {
		const { client, bridge, figma, close } = await setup();
		try {
			const r = await client.callTool({
				name: "figma_import_html",
				arguments: { html: "<p>x</p>", fileKey: "abc" },
			});
			expect(r.isError).toBeFalsy();
			const data = JSON.parse((r.content as Array<{ text: string }>)[0]?.text ?? "{}");
			expect(data.success).toBe(true);
			expect(bridge.calls.length).toBeGreaterThan(0);
			expect(bridge.calls.every((c) => c.fileKey === undefined)).toBe(true);
			expect(figma.tagged().length).toBe(1);
		} finally {
			await close();
		}
	});

	it("validates arguments and refuses private addresses before launching anything", async () => {
		const { client, backend, bridge, close } = await setup();
		try {
			const bad = await client.callTool({ name: "figma_import_html", arguments: { viewports: "wide" } });
			expect(bad.isError).toBe(true);
			const local = await client.callTool({
				name: "figma_import_html",
				arguments: { url: "http://169.254.169.254/latest/meta-data/" },
			});
			expect(local.isError).toBe(true);
			expect(JSON.parse((local.content as Any)[0].text).code).toBe("PRIVATE_ADDRESS_BLOCKED");
			expect(backend.opened).toBe(0);
			expect(bridge.calls).toEqual([]);
		} finally {
			await close();
		}
	});

	it("sends progress notifications through extra.sendNotification for a _meta.progressToken", async () => {
		const { client, slot, backend, close } = await setup();
		try {
			const progress: Array<{ progress: number; total?: number; message?: string }> = [];
			const r = await client.callTool(
				{ name: "figma_import_html", arguments: { html: "<p>hello</p>" } },
				undefined,
				{ onprogress: (p) => progress.push(p) },
			);
			expect(r.isError).toBeFalsy();
			const data = JSON.parse((r.content as Any)[0].text);
			expect(data.success).toBe(true);
			expect(data.browser).toBe("Cloudflare Browser Rendering");
			expect(progress.length).toBeGreaterThan(2);
			expect(progress.map((p) => p.progress)).toEqual(expect.arrayContaining([5, 10, 97]));
			expect(progress.every((p) => p.total === 100)).toBe(true);
			expect(slot).toEqual({ taken: 1, released: 1 });
			expect(backend.closed).toBe(1);
		} finally {
			await close();
		}
	});

	it("a client abort ends the call with CANCELLED and closes the fake browser", async () => {
		let open: () => void = () => undefined;
		const gate = new Promise<void>((res) => {
			open = res;
		});
		const { client, backend, log, slot, figma, close } = await setup({ gate });
		try {
			const ctl = new AbortController();
			const call = client
				.callTool(
					{ name: "figma_import_html", arguments: { html: "<p>hello</p>" } },
					undefined,
					{ signal: ctl.signal },
				)
				.then(
					() => "resolved",
					() => "rejected",
				);
			for (let i = 0; i < 200 && backend.opened === 0; i++)
				await new Promise((r) => setTimeout(r, 5));
			expect(backend.opened).toBe(1);
			ctl.abort();
			expect(await call).toBe("rejected");
			// The browser finishes opening after the cancel arrived; the pipeline stops and closes it.
			open();
			for (let i = 0; i < 200 && log.warn.mock.calls.length === 0; i++)
				await new Promise((r) => setTimeout(r, 5));
			expect(log.warn).toHaveBeenCalledWith(
				expect.objectContaining({ code: "CANCELLED" }),
				"html import failed",
			);
			expect(backend.sessions[0]?.log).toContain("close");
			expect(slot.released).toBe(1);
			expect(figma.tagged()).toEqual([]);
		} finally {
			await close();
		}
	});
});
