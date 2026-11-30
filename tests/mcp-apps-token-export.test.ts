/**
 * Token Browser downloads use the figma_export_tokens formatter on the data
 * the browser shows (two modes, an alias, a number).
 */
import { TOKEN_BROWSER_EXPORT_FORMATS, convertTokenBrowserData, exportTokenBrowserDocument, fileKeyOf } from "../src/apps/token-browser/export";

// The server's download path: convert once, then format.
const exportTokenBrowserData = (data: any, format: any, fileKey?: string) => exportTokenBrowserDocument(convertTokenBrowserData(data, fileKey), format);

const data = {
	collections: [
		{
			id: "VariableCollectionId:1:0",
			name: "Theme",
			modes: [
				{ modeId: "1:0", name: "Light" },
				{ modeId: "1:1", name: "Dark" },
			],
			variableIds: ["VariableID:1:1", "VariableID:1:2", "VariableID:1:3"],
		},
	],
	variables: [
		{
			id: "VariableID:1:1",
			name: "color/bg",
			resolvedType: "COLOR",
			variableCollectionId: "VariableCollectionId:1:0",
			valuesByMode: { "1:0": { r: 1, g: 1, b: 1, a: 1 }, "1:1": { r: 0, g: 0, b: 0, a: 1 } },
		},
		{
			id: "VariableID:1:2",
			name: "color/surface",
			resolvedType: "COLOR",
			variableCollectionId: "VariableCollectionId:1:0",
			valuesByMode: { "1:0": { type: "VARIABLE_ALIAS", id: "VariableID:1:1" }, "1:1": { type: "VARIABLE_ALIAS", id: "VariableID:1:1" } },
		},
		{
			id: "VariableID:1:3",
			name: "space/md",
			resolvedType: "FLOAT",
			variableCollectionId: "VariableCollectionId:1:0",
			valuesByMode: { "1:0": 16, "1:1": 16 },
		},
	],
};

describe("Token Browser export", () => {
	it.each(TOKEN_BROWSER_EXPORT_FORMATS.map((f) => [f]))("formats %s", (format) => {
		const out = exportTokenBrowserData(data, format, "abc123");
		expect(out.files.length).toBeGreaterThan(0);
		const text = out.files.map((f) => f.content).join("\n");
		expect(text).toMatch(/bg/);
		expect(text).toMatch(/surface/);
		expect(text).toMatch(/16/);
	});
	it("keeps aliases as references in DTCG and records the source file", () => {
		const out = exportTokenBrowserData(data, "dtcg", "abc123");
		const content = out.files[0].content;
		expect(content).toMatch(/\{[^}]*color[^}]*bg\}/);
		expect(content).toMatch(/abc123/);
	});
	it("writes both modes to CSS", () => {
		const css = exportTokenBrowserData(data, "css-vars").files.map((f) => f.content).join("\n");
		expect(css).toMatch(/#ffffff|#fff\b|255, 255, 255/i);
		expect(css).toMatch(/#000000|#000\b|0, 0, 0/i);
	});
	it("reads the file key from design, file and branch URLs", () => {
		expect(fileKeyOf("https://www.figma.com/design/AbC123/Name?node-id=1-2")).toBe("AbC123");
		expect(fileKeyOf("https://www.figma.com/file/AbC123/Name")).toBe("AbC123");
		expect(fileKeyOf("https://www.figma.com/design/AbC123/branch/Br456/Name")).toBe("Br456");
		expect(fileKeyOf(undefined)).toBeUndefined();
	});
});
