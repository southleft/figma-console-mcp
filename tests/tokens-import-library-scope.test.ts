/**
 * When import needs Figma's library variables, it reads those behind every
 * collection: a token file can point at a library variable that only a
 * collection it doesn't hold aliases.
 */
import { registerImportTokensTool } from "../src/core/tokens-tools.js";

const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });
const live = {
	success: true,
	fileKey: "FILE",
	variableCollections: [
		{ id: "C:1", name: "Theme", modes: [{ modeId: "m1", name: "Default" }], variableIds: ["V:1"] },
		{ id: "C:2", name: "Spacing", modes: [{ modeId: "s1", name: "Default" }], variableIds: ["V:2"] },
	],
	variables: [
		{ id: "V:1", name: "fg", resolvedType: "COLOR", variableCollectionId: "C:1", valuesByMode: { m1: alias("VariableID:lib/1:1") } },
		{ id: "V:2", name: "gap", resolvedType: "FLOAT", variableCollectionId: "C:2", valuesByMode: { s1: alias("VariableID:lib/2:2") } },
	],
};

it("reads library variables aliased by collections the files don't hold too", async () => {
	const libraryScripts: string[] = [];
	const conn = {
		getVariables: async () => ({ success: true, result: live }),
		getVariablesFromPluginUI: async () => live,
		executeCodeViaUI: async (script: string) => {
			if (script.includes("const anchors =")) {
				libraryScripts.push(script);
				return { success: true, result: { variables: [], collections: [], missing: [], local: [], truncated: false, fileKey: "FILE" } };
			}
			return { success: true, result: { applied: 0, failed: 0, results: [], created: 0, createdIds: {}, createdCollections: [], aliasFailures: [] } };
		},
		deleteVariable: async () => ({ success: true }),
	};
	let h: any;
	registerImportTokensTool({ registerTool: (_n: string, _c: any, cb: any) => (h = cb) } as any, async () => conn as any, { isRemoteMode: false } as any);
	// A reference into a library set the file doesn't hold triggers the read.
	const payload = JSON.stringify({ Theme: { other: { $type: "color", $value: "{palette-a1b2c3.blue}" } } });
	await h({ payload, format: "dtcg", strategy: "dry-run" });
	expect(libraryScripts.length).toBe(1);
	expect(libraryScripts[0]).toMatch(/VariableID:lib\/1:1/);
	expect(libraryScripts[0]).toMatch(/VariableID:lib\/2:2/); // only Spacing aliases it

	// A typo (not a library set's tagged path) doesn't trigger a read at all.
	libraryScripts.length = 0;
	await h({ payload: JSON.stringify({ Theme: { other: { $type: "color", $value: "{theme.colr}" } } }), format: "dtcg", strategy: "dry-run" });
	expect(libraryScripts.length).toBe(0);
});
