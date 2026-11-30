/**
 * A config that emits several formats builds each format's document with the
 * skip rule that format needs: SCSS references a token's primary-mode value
 * from every mode, CSS only the same mode's. Sharing one document between
 * them broke whichever format ran second.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerExportTokensTool } from "../src/core/tokens-tools";

const file = {
	fileKey: "fileA",
	variableCollections: [{ id: "C:1", name: "theme", modes: [{ modeId: "m1", name: "Light" }, { modeId: "m2", name: "Dark" }], defaultModeId: "m1", variableIds: ["V:1", "V:2"] }],
	variables: [
		// Light aliases a library variable (unresolved with libraryTokens: "skip"); Dark is a value.
		{ id: "V:1", name: "fg", resolvedType: "COLOR", variableCollectionId: "C:1", valuesByMode: { m1: { type: "VARIABLE_ALIAS", id: "VariableID:lib/1:1" }, m2: { r: 1, g: 1, b: 1, a: 1 } } },
		{ id: "V:2", name: "link", resolvedType: "COLOR", variableCollectionId: "C:1", valuesByMode: { m1: { type: "VARIABLE_ALIAS", id: "V:1" }, m2: { type: "VARIABLE_ALIAS", id: "V:1" } } },
	],
};

describe("figma_export_tokens with several formats", () => {
	let tmp: string;
	let handler: (args: any) => Promise<any>;
	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "fcm-multiformat-"));
		const server = { registerTool: (_n: string, _c: any, h: any) => (handler = h) };
		registerExportTokensTool(server as any, async () => ({ getVariablesFromPluginUI: async () => file, getVariables: async () => file }) as any, {});
	});
	afterEach(() => rmSync(tmp, { recursive: true, force: true }));

	const run = async (formats: string[]) => {
		const cfg = join(tmp, "tokens.config.json");
		writeFileSync(cfg, JSON.stringify({ source: { dir: "tokens", canonical: "dtcg" }, generated: { dir: "gen", formats: formats.map((format) => ({ format })) } }));
		const res = await handler({ configPath: cfg, libraryTokens: "skip" });
		expect(res.isError).toBeFalsy();
		const gen = join(tmp, "gen");
		const read = (ext: string) => readdirSync(gen).filter((f) => f.endsWith(ext)).map((f) => readFileSync(join(gen, f), "utf-8")).join("\n");
		return { scss: read(".scss"), css: read(".css") };
	};

	it.each([[["css-vars", "scss"]], [["scss", "css-vars"]]])("in order %j, each format gets its own skip rule", async (formats) => {
		const { scss, css } = await run(formats);
		// SCSS: $fg's primary (Light) value is skipped, so nothing may reference $fg.
		expect(scss).not.toMatch(/:\s*\$fg\b/);
		// CSS: the Dark block defines --fg, so --link's Dark alias stays.
		expect(css).toMatch(/--link:\s*var\(--fg\)/);
	});
});

describe("split DTCG and the library read", () => {
	it("writes the same split files whether or not another target triggered the library read", async () => {
		const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });
		const theme = {
			fileKey: "fileA",
			variableCollections: [{ id: "C:1", name: "theme", modes: [{ modeId: "m1", name: "Light" }], defaultModeId: "m1", variableIds: ["V:1"] }],
			variables: [{ id: "V:1", name: "scrim", resolvedType: "COLOR", variableCollectionId: "C:1", valuesByMode: { m1: { color: alias("VariableID:lib/1:1"), opacity: 50 } } }],
		};
		const library = {
			collections: [{ id: "VariableCollectionId:lib/1:0", name: "palette", key: "abcdef1", modes: [{ modeId: "p", name: "Default" }], variableIds: ["VariableID:lib/1:1"], library: { collectionKey: "abcdef1" } }],
			variables: [{ id: "VariableID:lib/1:1", name: "red", key: "k", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:lib/1:0", valuesByMode: { p: { r: 1, g: 0, b: 0, a: 1 } }, remote: true }],
			missing: [],
			truncated: false,
			fileKey: "fileA",
		};
		let lastWarnings: string[] = [];
		const run = async (formats: string[]) => {
			const tmp = mkdtempSync(join(tmpdir(), "fcm-split-lib-"));
			try {
				let handler: any;
				const server = { registerTool: (_n: string, _c: any, h: any) => (handler = h) };
				const conn = {
					getVariablesFromPluginUI: async () => theme,
					getVariables: async () => theme,
					executeCodeViaUI: async (code: string) => (code.includes("const anchors =") ? { success: true, result: library } : { success: false, error: "n/a" }),
				};
				registerExportTokensTool(server as any, async () => conn as any, {});
				const cfg = join(tmp, "tokens.config.json");
				writeFileSync(cfg, JSON.stringify({ source: { dir: "tokens", canonical: "dtcg" }, generated: { dir: "gen", formats: formats.map((format) => (format === "dtcg" ? { format, splitByMode: true } : { format })) } }));
				const res = await handler({ configPath: cfg });
				expect(res.isError).toBeFalsy();
				lastWarnings = JSON.parse(res.content[0].text).warnings ?? [];
				const dir = join(tmp, "tokens");
				return readdirSync(dir).sort().map((f) => readFileSync(join(dir, f), "utf-8").replace(/"(exportedAt|lastSyncedAt)": "[^"]*"/g, ""));
			} finally {
				rmSync(tmp, { recursive: true, force: true });
			}
		};
		const alone = await run(["dtcg"]);
		expect(alone.length).toBeGreaterThan(0);
		expect(await run(["dtcg", "css-vars"])).toEqual(alone);
		// The split files' notes are kept, as one line rather than one per alias.
		expect(lastWarnings.filter((w) => /^\[dtcg split\] References to 1 variable in other libraries stay/.test(w))).toHaveLength(1);
		expect(lastWarnings.some((w) => /^\[dtcg split\] Alias to unknown variable ID/.test(w))).toBe(false);
	});
});

describe("unimplemented formats", () => {
	it("an export to less doesn't read libraries or note skipped library values", async () => {
		const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });
		const theme = {
			fileKey: "fileA",
			variableCollections: [{ id: "C:1", name: "theme", modes: [{ modeId: "m1", name: "Light" }], defaultModeId: "m1", variableIds: ["V:1"] }],
			variables: [{ id: "V:1", name: "fg", resolvedType: "COLOR", variableCollectionId: "C:1", valuesByMode: { m1: alias("VariableID:lib/1:1") } }],
		};
		let handler: any;
		const reads: string[] = [];
		const conn = {
			getVariablesFromPluginUI: async () => theme,
			getVariables: async () => theme,
			executeCodeViaUI: async (code: string) => (reads.push(code), { success: false, error: "n/a" }),
		};
		registerExportTokensTool({ registerTool: (_n: string, _c: any, h: any) => (handler = h) } as any, async () => conn as any, {});
		const res = await handler({ format: "less" });
		const out = JSON.parse(res.content[0].text);
		expect(reads.filter((c) => c.includes("const anchors ="))).toHaveLength(0);
		const notes: string[] = out.warnings ?? [];
		expect(notes.some((w) => /skipped in the less output/.test(w))).toBe(false);
		expect(notes.some((w) => /not implemented/.test(w))).toBe(true);
	});
});

describe("library read routing and split notes", () => {
	const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });
	const theme = {
		fileKey: "fileA",
		variableCollections: [{ id: "C:1", name: "theme", modes: [{ modeId: "m1", name: "Light" }, { modeId: "m2", name: "Dark" }], defaultModeId: "m1", variableIds: ["V:1", "V:2", "V:3"] }],
		variables: [
			{ id: "V:1", name: "fg", resolvedType: "COLOR", variableCollectionId: "C:1", valuesByMode: { m1: alias("VariableID:lib/1:1"), m2: alias("VariableID:lib/1:1") } },
			{ id: "V:2", name: "scrim", resolvedType: "COLOR", variableCollectionId: "C:1", valuesByMode: { m1: { color: alias("VariableID:lib/1:1"), opacity: 50 }, m2: { color: alias("VariableID:lib/1:1"), opacity: 50 } } },
			// A deleted local variable: not a library one.
			{ id: "V:3", name: "gone", resolvedType: "COLOR", variableCollectionId: "C:1", valuesByMode: { m1: alias("VariableID:9:9"), m2: alias("VariableID:9:9") } },
		],
	};
	const library = {
		collections: [{ id: "VariableCollectionId:lib/1:0", name: "palette", key: "abcdef1", modes: [{ modeId: "p", name: "Default" }], variableIds: ["VariableID:lib/1:1"], library: { collectionKey: "abcdef1" } }],
		variables: [{ id: "VariableID:lib/1:1", name: "red", key: "k", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:lib/1:0", valuesByMode: { p: { r: 1, g: 0, b: 0, a: 1 } }, remote: true }],
		missing: ["VariableID:9:9"],
		truncated: false,
		fileKey: "fileA",
	};
	it("Local Mode sends the library read to the exported file; the split note counts library variables once", async () => {
		const routed: Array<string | undefined> = [];
		let handler: any;
		const conn = {
			getVariablesFromPluginUI: async () => theme,
			getVariables: async () => theme,
			executeCodeViaUI: async (code: string, _t: number, fileKey?: string) => {
				if (code.includes("const anchors =")) {
					routed.push(fileKey);
					return { success: true, result: library };
				}
				return { success: false, error: "n/a" };
			},
		};
		registerExportTokensTool({ registerTool: (_n: string, _c: any, h: any) => (handler = h) } as any, async () => conn as any, {});
		const tmp = mkdtempSync(join(tmpdir(), "fcm-route-"));
		try {
			const cfg = join(tmp, "tokens.config.json");
			writeFileSync(cfg, JSON.stringify({ source: { dir: "tokens", canonical: "dtcg" }, generated: { dir: "gen", formats: [{ format: "dtcg", splitByMode: true }, { format: "css-vars" }] } }));
			const res = await handler({ configPath: cfg });
			expect(res.isError).toBeFalsy();
			expect(routed).toEqual(["fileA"]);
			const w: string[] = JSON.parse(res.content[0].text).warnings;
			expect(w.filter((x) => /^\[dtcg split\] References to 1 variable in other libraries/.test(x))).toHaveLength(1);
			expect(w.filter((x) => /^\[dtcg split\] 2 color values \(counting each mode\)/.test(x))).toHaveLength(1);
			expect(w.some((x) => /^\[dtcg split\] Color "/.test(x))).toBe(false);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});
});

