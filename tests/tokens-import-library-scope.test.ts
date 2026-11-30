/**
 * When import needs Figma's library variables, it reads only those behind
 * the collections the token files cover (plus the chains they lead through).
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

it("reads only the library variables behind the collections being imported", async () => {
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
	// A hand-written reference the file can't map on its own triggers the read.
	const payload = JSON.stringify({ Theme: { other: { $type: "color", $value: "{somewhere.else}" } } });
	await h({ payload, format: "dtcg", strategy: "dry-run" });
	expect(libraryScripts.length).toBe(1);
	expect(libraryScripts[0]).toMatch(/VariableID:lib\/1:1/);
	expect(libraryScripts[0]).not.toMatch(/VariableID:lib\/2:2/);
});
