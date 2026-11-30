/**
 * Token Browser downloads read other libraries through one cache slot: several
 * downloads share a read, a refresh clears it, and a 0 cache (Cloud Mode)
 * reads every time.
 */
jest.mock("@modelcontextprotocol/ext-apps/server", () => ({
	RESOURCE_MIME_TYPE: "text/html",
	registerAppResource: () => undefined,
	registerAppTool: (server: any, name: string, _cfg: any, handler: any) => server.registerTool(name, _cfg, handler),
}));

jest.mock("../src/apps/shared/server.js", () => ({
	builtAppHtml: () => async () => "",
	...jest.requireActual("../src/apps/shared/urls"),
}));

import { registerTokenBrowserApp } from "../src/apps/token-browser/server";

const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });
const data = {
	collections: [{ id: "VariableCollectionId:1:0", name: "theme", modes: [{ modeId: "1:0", name: "Light" }], variableIds: ["VariableID:1:1"] }],
	variables: [{ id: "VariableID:1:1", name: "fg", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:1:0", valuesByMode: { "1:0": alias("VariableID:lib/1:1") } }],
};
const library = {
	collections: [{ id: "VariableCollectionId:lib/1:0", name: "base", key: "libkey1", modes: [{ modeId: "2:0", name: "default" }], variableIds: [], library: { collectionKey: "libkey1" } }],
	variables: [{ id: "VariableID:lib/1:1", name: "red", key: "k", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:lib/1:0", valuesByMode: { "2:0": { r: 1, g: 0, b: 0, a: 1 } }, remote: true }],
	missing: [],
	truncated: false,
};

function setup(cacheMs?: number) {
	const tools: Record<string, (args: any) => Promise<any>> = {};
	const server: any = { registerTool: (n: string, _c: any, h: any) => (tools[n] = h), registerResource: () => undefined };
	// A new result per read, as a real read gives.
	const reads = jest.fn(async () => ({ ...library }));
	registerTokenBrowserApp(server, async () => data as any, () => "https://www.figma.com/design/FILE/x", { loadHtml: async () => "", getLibraryVariables: reads as any, libraryCacheMs: cacheMs });
	const download = async (format: string) => JSON.parse((await tools.token_browser_export({ format })).content[0].text);
	return { tools, reads, download };
}

describe("Token Browser library cache", () => {
	it("downloads share one library read, even when started at once", async () => {
		const { reads, download } = setup();
		const [css, dtcg] = await Promise.all([download("css-vars"), download("dtcg")]);
		await download("scss");
		expect(reads).toHaveBeenCalledTimes(1);
		expect(css.files[0].content).toMatch(/#FF0000|#ff0000/i);
		expect(dtcg.library.referenced).toBeGreaterThan(0);
	});

	it("a refresh clears the slot", async () => {
		const { tools, reads, download } = setup();
		await download("css-vars");
		await tools.token_browser_refresh({});
		await download("css-vars");
		expect(reads).toHaveBeenCalledTimes(2);
	});

	it("opening the browser again clears the slot", async () => {
		const { tools, reads, download } = setup();
		await download("css-vars");
		await tools.figma_browse_tokens({});
		await download("css-vars");
		expect(reads).toHaveBeenCalledTimes(2);
	});

	it("a download after a refresh reads again, even while an earlier read is in progress", async () => {
		const tools: Record<string, (args: any) => Promise<any>> = {};
		const server: any = { registerTool: (n: string, _c: any, h: any) => (tools[n] = h), registerResource: () => undefined };
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const reads = jest.fn(async () => (await gate, library));
		registerTokenBrowserApp(server, async () => data as any, () => "https://www.figma.com/design/FILE/x", { loadHtml: async () => "", getLibraryVariables: reads as any });
		const first = tools.token_browser_export({ format: "css-vars" });
		await new Promise((r) => setTimeout(r, 0));
		await tools.token_browser_refresh({});
		const second = tools.token_browser_export({ format: "scss" });
		release();
		await Promise.all([first, second]);
		// The download after the refresh didn't reuse the read started before it.
		expect(reads).toHaveBeenCalledTimes(2);
		// That fresh read is then shared as usual.
		await tools.token_browser_export({ format: "css-vars" });
		expect(reads).toHaveBeenCalledTimes(2);
	});

	it("reads every time with a 0 cache (Cloud Mode)", async () => {
		const { reads, download } = setup(0);
		await download("css-vars");
		await download("css-vars");
		expect(reads).toHaveBeenCalledTimes(2);
	});

	it("counts only non-library warnings as other notes", async () => {
		const { download } = setup();
		const out = await download("css-vars");
		expect(out.warnings.some((w: string) => /^Included 1 variable from 1 library collection/.test(w))).toBe(true);
		expect(out.otherNotes).toBe(0);
	});
});

describe("Token Browser library read targets the browsed file", () => {
	it("reads the library in the file the variables came from, even if the active file changed", async () => {
		const tools: Record<string, (args: any) => Promise<any>> = {};
		const server: any = { registerTool: (n: string, _c: any, h: any) => (tools[n] = h), registerResource: () => undefined };
		// The fetcher read FIRST (it looks up the file itself, as Cloud Mode's
		// paired-file lookup does); by the time it returns, SECOND is active.
		const getVariables = jest.fn(async () => ({ ...data, sourceFileKey: "FIRST" }) as any);
		const reads = jest.fn(async () => library);
		registerTokenBrowserApp(server, getVariables, () => "https://www.figma.com/design/SECOND/x", { loadHtml: async () => "", getLibraryVariables: reads as any });
		await tools.token_browser_export({ format: "css-vars" });
		// No remembered URL: the fetcher is left to find the file.
		expect(getVariables).toHaveBeenCalledWith(undefined);
		expect(reads).toHaveBeenCalledWith(expect.any(Array), "FIRST", expect.any(Array));
	});

	it("shares a read in progress even with no cache (Cloud Mode)", async () => {
		const tools: Record<string, (args: any) => Promise<any>> = {};
		const server: any = { registerTool: (n: string, _c: any, h: any) => (tools[n] = h), registerResource: () => undefined };
		const reads = jest.fn(async () => library);
		registerTokenBrowserApp(server, async () => data as any, () => "https://www.figma.com/design/FILE/x", { loadHtml: async () => "", getLibraryVariables: reads as any, libraryCacheMs: 0 });
		await Promise.all([tools.token_browser_export({ format: "css-vars" }), tools.token_browser_export({ format: "scss" })]);
		expect(reads).toHaveBeenCalledTimes(1);
		await tools.token_browser_export({ format: "css-vars" });
		expect(reads).toHaveBeenCalledTimes(2); // finished reads aren't kept
	});
});

describe("Token Browser download message", () => {
	it("reports skipped values even when no library read happened", async () => {
		const tools: Record<string, (args: any) => Promise<any>> = {};
		const server: any = { registerTool: (n: string, _c: any, h: any) => (tools[n] = h), registerResource: () => undefined };
		const unreadable = {
			collections: [{ id: "C:t", name: "theme", modes: [{ modeId: "t", name: "Light" }], variableIds: ["V:t"] }],
			variables: [{ id: "V:t", name: "fg", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { t: { type: "VARIABLE_ALIAS", id: "VariableID:gone/9:9" } } }],
		};
		// No library reader (as without the Desktop Bridge): nothing is read.
		registerTokenBrowserApp(server, async () => unreadable as any, () => "https://www.figma.com/design/FILE/x", { loadHtml: async () => "" });
		const out = JSON.parse((await tools.token_browser_export({ format: "css-vars" })).content[0].text);
		expect(out.library?.skippedValues).toBe(1);
		expect(out.library?.skippedWhere).toMatch(/comments/); // CSS writes them
		const json = JSON.parse((await tools.token_browser_export({ format: "json-flat" })).content[0].text);
		expect(json.library?.skippedWhere).toMatch(/null/);
	});
});

describe("Token Browser failed library reads", () => {
	it("aren't reused once they finish: the next download reads again", async () => {
		const tools: Record<string, (args: any) => Promise<any>> = {};
		const server: any = { registerTool: (n: string, _c: any, h: any) => (tools[n] = h), registerResource: () => undefined };
		const reads = jest.fn(async () => {
			throw new Error("a different Figma file is open");
		});
		registerTokenBrowserApp(server, async () => data as any, () => "https://www.figma.com/design/FILE/x", { loadHtml: async () => "", getLibraryVariables: reads as any });
		await tools.token_browser_export({ format: "css-vars" });
		await tools.token_browser_export({ format: "css-vars" });
		expect(reads).toHaveBeenCalledTimes(2);
	});
});

describe("Token Browser library slot lifetime", () => {
	it("releases a finished read once its lifetime passes", async () => {
		jest.useFakeTimers();
		try {
			const { reads, download } = setup(1000);
			await download("css-vars");
			await download("css-vars");
			expect(reads).toHaveBeenCalledTimes(1);
			jest.advanceTimersByTime(1001);
			await download("css-vars");
			expect(reads).toHaveBeenCalledTimes(2);
		} finally {
			jest.useRealTimers();
		}
	});
});

describe("Token Browser conversion", () => {
	it("converts once for several downloads of the same data", async () => {
		const exportModule = require("../src/apps/token-browser/export");
		const libModule = require("../src/core/tokens/library-variables");
		const spy = jest.spyOn(exportModule, "convertTokenBrowserData");
		const walk = jest.spyOn(libModule, "resolveLibraryAliases");
		try {
			const { tools, download } = setup();
			await download("css-vars");
			await download("scss");
			await download("dtcg");
			expect(spy).toHaveBeenCalledTimes(1);
			expect(walk).toHaveBeenCalledTimes(1); // the alias walk too
			await tools.token_browser_refresh({});
			await download("css-vars");
			expect(spy).toHaveBeenCalledTimes(2);
		} finally {
			spy.mockRestore();
			walk.mockRestore();
		}
	});
});

describe("Token Browser notes", () => {
	it("counts each note once (formatters warn once per token and mode)", async () => {
		const tools: Record<string, (args: any) => Promise<any>> = {};
		const server: any = { registerTool: (n: string, _c: any, h: any) => (tools[n] = h), registerResource: () => undefined };
		// Two modes, a value of each that no format can name: one note per mode from the formatter.
		const twoModes = {
			collections: [{ id: "C:t", name: "theme", modes: [{ modeId: "l", name: "Light" }, { modeId: "d", name: "Dark" }], variableIds: ["V:t"] }],
			variables: [
				{
					id: "V:t",
					name: "scrim",
					resolvedType: "COLOR",
					variableCollectionId: "C:t",
					valuesByMode: {
						l: { color: { type: "VARIABLE_ALIAS", id: "VariableID:gone/1:1" }, opacity: 50 },
						d: { color: { type: "VARIABLE_ALIAS", id: "VariableID:gone/1:1" }, opacity: 50 },
					},
				},
			],
		};
		registerTokenBrowserApp(server, async () => twoModes as any, () => "https://www.figma.com/design/FILE/x", { loadHtml: async () => "" });
		const out = JSON.parse((await tools.token_browser_export({ format: "css-vars" })).content[0].text);
		expect(out.warnings.length).toBeGreaterThan(0);
		expect(new Set(out.warnings).size).toBe(out.warnings.length);
	});
});

