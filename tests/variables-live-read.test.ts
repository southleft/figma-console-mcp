/**
 * figma_get_variables reads the file, not the plugin's memory of it.
 *
 * Unless refreshCache was set, a fresh read returned the snapshot the Desktop
 * Bridge plugin's UI took when the plugin opened. The plugin never refreshes
 * it, so a variable created or edited afterwards was missing or old, also
 * right after the server had dropped its own cache because the document
 * changed. Seen in the record: answers marked "cached": false carried the
 * plugin's load time as their timestamp, 43 minutes old.
 *
 * The read is now live (the same Plugin API calls the snapshot was made with),
 * and the snapshot is the fallback, with a warning.
 */
import { registerFigmaAPITools } from "../src/core/figma-tools";
import { readBridgeVariables } from "../src/core/variables-read";

const FILE_URL = "https://www.figma.com/design/abc123/Test-File";
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x));

const variable = (id: string, name: string, value: number) => ({ id, name, resolvedType: "FLOAT", variableCollectionId: "C", valuesByMode: { m: value }, scopes: ["ALL_SCOPES"], description: "" });
const collection = (ids: string[]) => ({ id: "C", name: "Tokens", modes: [{ modeId: "m", name: "Default" }], defaultModeId: "m", variableIds: ids });

// When the plugin opened, the file held one variable, valued 8.
const SNAPSHOT = { success: true, timestamp: 1000, variables: [variable("a", "space/a", 8)], variableCollections: [collection(["a"])] };
// Since then space/a was changed to 12 and space/b was created.
const LIVE = { success: true, timestamp: 2000, variables: [variable("a", "space/a", 12), variable("b", "space/b", 16)], variableCollections: [collection(["a", "b"])] };

type Live = "ok" | "throws" | "plugin-error" | "empty";

function tool(opts: { live?: Live; snapshot?: any; extensionsFail?: boolean } = {}) {
	const state = { live: opts.live ?? ("ok" as Live) };
	const tools: Record<string, any> = {};
	const server = { registerTool: (name: string, ...rest: any[]) => { tools[name] = rest[rest.length - 1]; } };
	const connector = {
		getTransportType: () => "websocket",
		// The live read answers in the EXECUTE_CODE envelope: the script's return value under `result`.
		getVariables: jest.fn(async () => {
			if (state.live === "throws") throw new Error("WebSocket command EXECUTE_CODE timed out after 32000ms.");
			if (state.live === "plugin-error") return { success: true, result: { success: false, error: "variables are not available" } };
			// An answer with nothing in it (a script that returned no value) is a failed read too.
			if (state.live === "empty") return undefined;
			return { success: true, result: clone(LIVE) };
		}),
		getVariablesFromPluginUI: jest.fn(async () => clone(opts.snapshot ?? SNAPSHOT)),
		executeCodeViaUI: jest.fn(async () => {
			if (opts.extensionsFail) throw new Error("Plugin timed out");
			return { success: true, result: [] };
		}),
	};
	registerFigmaAPITools(server as any, async () => ({}) as any, () => FILE_URL, new Map(), undefined, async () => connector as any);
	const raw = (args: any) => tools.figma_get_variables({ includePublished: false, enrich: false, ...args });
	const call = async (args: any) => JSON.parse((await raw(args)).content[0].text);
	return { call, raw, connector, state };
}

const FILTERED = { format: "filtered", verbosity: "standard" };
const STALE = /snapshot the Desktop Bridge plugin took when it opened.*live read failed.*refreshCache: true/;

describe("figma_get_variables: a fresh read is a live read", () => {
	it("returns a variable created after the plugin opened, without refreshCache", async () => {
		const { call, connector } = tool();
		const body = await call(FILTERED);
		expect(body.source).toBe("desktop_connection");
		expect(body.data.variables.map((v: any) => [v.name, v.valuesByMode.m])).toEqual([["space/a", 12], ["space/b", 16]]);
		expect(connector.getVariablesFromPluginUI).not.toHaveBeenCalled();
		expect(body.data.warnings).toBeUndefined();
	});

	it("stamps the answer with the time of the read, not the time the plugin opened", async () => {
		const { call } = tool();
		expect((await call(FILTERED)).timestamp).toBe(2000);
	});

	it("counts the file as it is in the summary", async () => {
		const { call } = tool();
		const body = await call({ format: "summary" });
		expect(body.data.overview.total_variables).toBe(2);
		expect(body.data.warnings).toBeUndefined();
	});

	it("reads live once, then answers from the server's cache", async () => {
		const { call, connector } = tool();
		await call(FILTERED);
		const again = await call(FILTERED);
		expect(again.source).toBe("cache");
		expect(connector.getVariables).toHaveBeenCalledTimes(1);
	});
});

describe("figma_get_variables: the snapshot is the fallback, and says so", () => {
	it.each(["throws", "plugin-error", "empty"] as Live[])("uses the snapshot when the live read fails (%s) and warns", async (live) => {
		const { call, connector } = tool({ live });
		const body = await call(FILTERED);
		expect(connector.getVariables).toHaveBeenCalledTimes(1);
		expect(body.data.variables.map((v: any) => [v.name, v.valuesByMode.m])).toEqual([["space/a", 8]]);
		expect(body.data.warnings).toHaveLength(1);
		expect(body.data.warnings[0]).toMatch(STALE);
		expect(body.data.warnings[0]).toContain({ throws: "EXECUTE_CODE timed out", "plugin-error": "variables are not available", empty: "no variable data returned" }[live as "throws" | "plugin-error" | "empty"]);
	});

	it("warns in the summary too", async () => {
		const { call } = tool({ live: "throws" });
		const body = await call({ format: "summary" });
		expect(body.data.overview.total_variables).toBe(1);
		expect(body.data.warnings[0]).toMatch(STALE);
	});

	it("keeps the warning on the answers served from the cache", async () => {
		const { call } = tool({ live: "throws" });
		await call(FILTERED);
		const cached = await call(FILTERED);
		expect(cached.source).toBe("cache");
		expect(cached.data.warnings[0]).toMatch(STALE);
		expect((await call({ format: "summary" })).data.warnings[0]).toMatch(STALE);
	});

	it.each(["throws", "empty"] as Live[])("refreshCache reads live or fails (%s): it is never answered from the snapshot", async (live) => {
		const { raw, connector } = tool({ live });
		const res = await raw({ ...FILTERED, refreshCache: true });
		expect(res.isError).toBe(true);
		expect(connector.getVariablesFromPluginUI).not.toHaveBeenCalled();
	});

	it("a file that really has no variables is an answer, not a failed read", async () => {
		const { call, connector } = tool();
		connector.getVariables.mockResolvedValueOnce({ success: true, result: { success: true, timestamp: 3000, variables: [], variableCollections: [] } });
		const body = await call({ format: "summary" });
		expect(body.data.overview.total_variables).toBe(0);
		expect(body.data.warnings).toBeUndefined();
		expect(connector.getVariablesFromPluginUI).not.toHaveBeenCalled();
	});

	it("refreshCache after a fallback gets the live data once the plugin answers again", async () => {
		const { call, state } = tool({ live: "throws" });
		expect((await call(FILTERED)).data.warnings[0]).toMatch(STALE);
		state.live = "ok";
		const body = await call({ ...FILTERED, refreshCache: true });
		expect(body.data.variables.map((v: any) => v.name)).toEqual(["space/a", "space/b"]);
		expect(body.data.warnings).toBeUndefined();
		// and the cache now holds the live data, without the warning
		const cached = await call(FILTERED);
		expect(cached.source).toBe("cache");
		expect(cached.data.warnings).toBeUndefined();
	});

	it("does not warn in FigJam or Slides, which have no variables to be out of date", async () => {
		for (const editorType of ["figjam", "slides"]) {
			const { call } = tool({ live: "plugin-error", snapshot: { success: true, timestamp: 1000, variables: [], variableCollections: [], editorType } });
			const body = await call({ format: "summary" });
			expect(body.data.overview.total_variables).toBe(0);
			expect(body.data.warnings).toBeUndefined();
		}
	});
});

describe("figma_get_variables: a filtered answer carries the read's warnings", () => {
	it("says when the extended collections could not be read (was: only the summary said so)", async () => {
		const { call } = tool({ extensionsFail: true });
		const fresh = await call(FILTERED);
		expect(fresh.data.warnings).toHaveLength(1);
		expect(fresh.data.warnings[0]).toMatch(/Could not read extended collections: .*Plugin timed out.*may be missing/);
		const cached = await call(FILTERED);
		expect(cached.source).toBe("cache");
		expect(cached.data.warnings).toEqual(fresh.data.warnings);
	});
});

describe("readBridgeVariables", () => {
	const reader = (live: () => Promise<any>, snapshot: () => Promise<any> = async () => clone(SNAPSHOT)) => ({ getVariables: jest.fn(live), getVariablesFromPluginUI: jest.fn(snapshot) });

	it("unwraps the live read's EXECUTE_CODE envelope and passes the file key on", async () => {
		const c = reader(async () => ({ success: true, result: clone(LIVE) }));
		const read = await readBridgeVariables(c, "KEY");
		expect(read.data.variables).toHaveLength(2);
		expect(read.staleWarning).toBeUndefined();
		expect(c.getVariables).toHaveBeenCalledWith("KEY");
		expect(c.getVariablesFromPluginUI).not.toHaveBeenCalled();
	});

	it("falls back to the snapshot of the same file and names the reason", async () => {
		const c = reader(async () => { throw new Error("plugin is busy"); });
		const read = await readBridgeVariables(c, "KEY");
		expect(read.data.variables).toHaveLength(1);
		expect(read.staleWarning).toMatch(/live read failed \(plugin is busy\)/);
		expect(c.getVariablesFromPluginUI).toHaveBeenCalledWith("KEY");
	});

	it("throws the live read's error when asked not to fall back, or when the snapshot is no use either", async () => {
		const c = reader(async () => { throw new Error("plugin is busy"); });
		await expect(readBridgeVariables(c, "KEY", { snapshotFallback: false })).rejects.toThrow("plugin is busy");
		expect(c.getVariablesFromPluginUI).not.toHaveBeenCalled();
		const none = reader(async () => ({ success: false, error: "no figma" }), async () => ({ success: false }));
		await expect(readBridgeVariables(none)).rejects.toThrow("live variable read failed: no figma");
	});
});
