import { BINDABLE_FIELDS, expandBindings } from "../src/core/token-binding-tools";

describe("figma_bind_tokens field expansion", () => {
	it("expands shorthands and keeps real fields", () => {
		const { fields, unknown } = expandBindings({ padding: "space/md", gap: "space/sm", cornerRadius: "radius/lg", fontSize: "type/body" });
		expect(unknown).toEqual([]);
		expect(fields).toMatchObject({
			paddingLeft: "space/md", paddingRight: "space/md", paddingTop: "space/md", paddingBottom: "space/md",
			itemSpacing: "space/sm", topLeftRadius: "radius/lg", bottomRightRadius: "radius/lg", fontSize: "type/body",
		});
	});
	it("rejects fields Figma can't bind (no silent ignore)", () => {
		expect(expandBindings({ fills: "x", margin: "y" }).unknown).toEqual(["fills", "margin"]);
	});
	it("only lists fields Figma's setBoundVariable accepts", () => {
		expect(BINDABLE_FIELDS).not.toContain("fills");
		expect(BINDABLE_FIELDS).toContain("itemSpacing");
		// Grid auto layout gaps (VariableBindableNodeField in the plugin typings).
		expect(BINDABLE_FIELDS).toContain("gridRowGap");
		expect(BINDABLE_FIELDS).toContain("gridColumnGap");
		expect(expandBindings({ gridRowGap: "space/md", gridColumnGap: "space/lg" })).toEqual({
			fields: { gridRowGap: "space/md", gridColumnGap: "space/lg" },
			unknown: [],
		});
	});
});

import { buildCode } from "../src/core/token-binding-tools";
describe("figma_bind_tokens plugin script", () => {
	const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
	function mockFigma(calls: string[]) {
		const vars = [
			{ id: "V:1", name: "font/family/body", resolvedType: "STRING", variableCollectionId: "C" },
			{ id: "V:2", name: "type/size/lg", resolvedType: "FLOAT", variableCollectionId: "C" },
		];
		const text: any = {
			id: "1:1", name: "Label", type: "TEXT", characters: "Hello", fontName: { family: "Inter", style: "Regular" },
			getRangeAllFontNames: () => [{ family: "Inter", style: "Regular" }],
			setRangeBoundVariable: (_s: number, _e: number, field: string, v: any) => calls.push(`bind:${field}=${v.name}`),
			setTextStyleIdAsync: async (id: string) => calls.push(`style:${id}`),
		};
		return {
			getNodeByIdAsync: async (id: string) => (id === "1:1" ? text : null),
			variables: { getLocalVariablesAsync: async () => vars, getLocalVariableCollectionsAsync: async () => [{ id: "C", name: "Theme" }] },
			getLocalTextStylesAsync: async () => [{ id: "S:1", name: "Body/Regular", key: "k", fontName: { family: "Inter", style: "Regular" } }],
			getLocalEffectStylesAsync: async () => [],
			loadFontAsync: async () => {},
		};
	}
	it("binds fontFamily on text (TextNode has fontName, not fontFamily)", async () => {
		const calls: string[] = [];
		const run = new AsyncFunction("figma", buildCode({ nodeId: "1:1", fields: { fontFamily: "font/family/body" } }));
		const r = await run(mockFigma(calls));
		expect(r.results).toEqual([expect.objectContaining({ field: "fontFamily", ok: true })]);
		expect(calls).toEqual(["bind:fontFamily=font/family/body"]);
	});
	it("applies the text style before field bindings so it can't undo them", async () => {
		const calls: string[] = [];
		const run = new AsyncFunction("figma", buildCode({ nodeId: "1:1", fields: { fontSize: "type/size/lg" }, textStyle: "Body/Regular" }));
		await run(mockFigma(calls));
		expect(calls).toEqual(["style:S:1", "bind:fontSize=type/size/lg"]);
	});
	it("applies neither of two styles that share a name, and lists their ids", async () => {
		// The first style with that name was applied, whichever it was.
		const calls: string[] = [];
		const figma: any = mockFigma(calls);
		const twins = [
			{ id: "S:1", name: "Body/Regular", key: "k1", fontName: { family: "Inter", style: "Regular" } },
			{ id: "S:2", name: "Body/Regular", key: "k2", fontName: { family: "Inter", style: "Regular" } },
		];
		figma.getLocalTextStylesAsync = async () => twins;
		figma.getLocalEffectStylesAsync = async () => [{ id: "E:1", name: "Shadow/sm", key: "e1" }, { id: "E:2", name: "Shadow/sm", key: "e2" }];
		const r = await new AsyncFunction("figma", buildCode({ nodeId: "1:1", fields: {}, textStyle: "Body/Regular", effectStyle: "Shadow/sm" }))(figma);
		expect(r.results).toEqual([
			{ field: "textStyle", ok: false, token: "Body/Regular", error: "Several text styles have this name — use the style id.", options: ["S:1", "S:2"] },
			{ field: "effectStyle", ok: false, token: "Shadow/sm", error: "Several effect styles have this name — use the style id.", options: ["E:1", "E:2"] },
		]);
		expect(calls).toEqual([]);
		// The id picks one.
		const byId = await new AsyncFunction("figma", buildCode({ nodeId: "1:1", fields: {}, textStyle: "S:2" }))(figma);
		expect(byId.results).toEqual([{ field: "textStyle", ok: true, token: "Body/Regular" }]);
		expect(calls).toEqual(["style:S:2"]);
	});
	it("reports a missing node safely even with quotes in the id", async () => {
		const run = new AsyncFunction("figma", buildCode({ nodeId: 'x" + 1 + "', fields: { fontSize: "type/size/lg" } }));
		const r = await run(mockFigma([]));
		expect(r.error).toBe('Node x" + 1 + " not found in this file.');
	});
});
