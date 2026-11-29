/**
 * The MCP Apps data fetchers read the requested file: Local Mode routes bridge
 * calls by fileKey; Cloud Mode (one paired plugin) uses the bridge only when
 * the paired file is the requested one, and otherwise falls back to REST.
 */
import { createDesignSystemAuditDataFetcher, createTokenBrowserDataFetcher, type AppDataDeps } from "../src/apps/shared/data";
import { fileUrlBase } from "../src/apps/shared/urls";
import { fileKeyOf } from "../src/apps/token-browser/export";

const URL_A = "https://www.figma.com/design/AAA/File-A";
const bridgeVars = { success: true, variables: [{ id: "v1", name: "from/bridge" }], variableCollections: [] };
const restVars = { meta: { variables: { v2: { name: "from/rest", resolvedType: "COLOR", valuesByMode: {}, variableCollectionId: "c" } }, variableCollections: {} } };

function makeDeps(opts: { routes: boolean; pairedKey: string }) {
	const calls: Array<{ method: string; fileKey?: string }> = [];
	const connector: any = {
		getVariablesFromPluginUI: async (fileKey?: string) => {
			calls.push({ method: "getVariablesFromPluginUI", fileKey });
			// Like the real cloud connector: the fileKey is ignored and the
			// paired file's variables come back.
			return bridgeVars;
		},
		executeCodeViaUI: async (code: string, _t?: number, fileKey?: string) => {
			calls.push({ method: "executeCodeViaUI", fileKey });
			if (!opts.routes && fileKey) throw new Error("Per-file targeting (fileKey) is Local Mode only");
			if (code.includes("figma.fileKey")) return { success: true, result: { fileKey: fileKey ?? opts.pairedKey, fileName: "x" } };
			if (code.includes("loadAllPagesAsync")) return { success: true, result: ["0:1"] };
			return { success: true, result: { sets: [], comps: [{ id: "1:2", key: "k", name: "Button" }] } };
		},
	};
	let getFileCalls = 0;
	const api: any = {
		getFile: async () => {
			getFileCalls++;
			return { name: "File A" };
		},
		getAllVariables: async () => ({ local: restVars.meta ? restVars : restVars }),
		getComponents: async () => ({ meta: { components: [] } }),
		getComponentSets: async () => ({ meta: { component_sets: [] } }),
		getStyles: async () => ({ meta: { styles: [] } }),
	};
	const deps: AppDataDeps = {
		getCurrentFileUrl: () => URL_A,
		getFigmaAPI: async () => api,
		getDesktopConnector: async () => connector,
		variablesCache: new Map(),
		auditDataCache: new Map(),
		routesByFileKey: opts.routes,
	};
	return { deps, calls, getFileCalls: () => getFileCalls };
}

describe("MCP Apps data fetchers", () => {
	it("Local Mode routes the variables read to the requested file", async () => {
		const { deps, calls } = makeDeps({ routes: true, pairedKey: "OTHER" });
		const data = await createTokenBrowserDataFetcher(deps)(URL_A);
		expect(data.variables[0].name).toBe("from/bridge");
		expect(calls).toContainEqual({ method: "getVariablesFromPluginUI", fileKey: "AAA" });
	});
	it("Cloud Mode reads the paired file without a fileKey when it's the requested one", async () => {
		const { deps, calls } = makeDeps({ routes: false, pairedKey: "AAA" });
		const data = await createTokenBrowserDataFetcher(deps)(URL_A);
		expect(data.variables[0].name).toBe("from/bridge");
		expect(calls.every((c) => c.fileKey === undefined)).toBe(true);
	});
	it("Cloud Mode doesn't pass another file's variables off as the requested file's", async () => {
		const { deps } = makeDeps({ routes: false, pairedKey: "OTHER" });
		const data = await createTokenBrowserDataFetcher(deps)(URL_A);
		expect(data.variables.map((v: any) => v.name)).not.toContain("from/bridge");
	});
	it("Cloud Mode crawls the paired file for the audit without a fileKey", async () => {
		const { deps, calls } = makeDeps({ routes: false, pairedKey: "AAA" });
		const data: any = await createDesignSystemAuditDataFetcher(deps)(URL_A);
		expect(data.dataAvailability.componentsSource).toBe("bridge-live");
		expect(calls.every((c) => c.fileKey === undefined)).toBe(true);
	});
	it("remembers the file name, so refreshes don't repeat getFile", async () => {
		const { deps, getFileCalls } = makeDeps({ routes: true, pairedKey: "AAA" });
		const fetch = createTokenBrowserDataFetcher(deps);
		await fetch(URL_A);
		await fetch(URL_A);
		expect(getFileCalls()).toBe(1);
	});
});

describe("file URLs", () => {
	it("keeps branch-id when stripping node and view parameters", () => {
		expect(fileUrlBase("https://www.figma.com/design/KEY/Name?node-id=1-2&t=abc&branch-id=BR")).toBe(
			"https://www.figma.com/design/KEY/Name?branch-id=BR",
		);
		expect(fileUrlBase("https://www.figma.com/design/KEY/Name?node-id=1-2")).toBe("https://www.figma.com/design/KEY/Name");
	});
	it("reads a branch key from ?branch-id= too", () => {
		expect(fileKeyOf("https://www.figma.com/design/KEY/Name?branch-id=BR")).toBe("BR");
	});
});
