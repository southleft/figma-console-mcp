/**
 * skills/import-web-page/SKILL.md (html.md §15 item 11, integration §9): the existing skills format
 * (front matter name = folder name, a "Use when" description, a tools line), the `assets` toolset
 * (integration D1), and only tool names and arguments that exist.
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { buildImportHtmlInput } from "../../src/core/html-import/schema";
import { zodToJsonSchema } from "../helpers/schema";

const FILE = path.join(__dirname, "..", "..", "skills", "import-web-page", "SKILL.md");
const text = readFileSync(FILE, "utf8");

describe("import-web-page skill", () => {
	it("has the skills front matter and a tools line", () => {
		const m = /^---\nname: ([^\n]+)\ndescription: ([^\n]+)\n---\n\n# /.exec(text);
		expect(m?.[1]).toBe("import-web-page");
		expect(m?.[2]).toContain("figma_import_html");
		expect(m?.[2]).toContain("Use when");
		expect(text).toContain("> **Tools (Local Mode):**");
	});

	it("names the assets toolset (integration D1), not a separate import toolset", () => {
		expect(text).toContain('figma_enable_toolsets({ toolsets: ["assets"] })');
		expect(text).not.toMatch(/toolsets: \["import"\]/);
	});

	it("covers the workflow: dry run → selectors/exclude → import → screenshot → report gaps, never invent tokens", () => {
		const order = ["dryRun: true", "selectors", "exclude", "## 3. Import", "figma_capture_screenshot", "tokens.unmatched", "grade-generation"];
		// Each step appears after the previous one, in the body.
		let from = text.indexOf("## 1.");
		for (const s of order) {
			const i = text.indexOf(s, from);
			expect([s, i >= 0]).toEqual([s, true]);
			from = i;
		}
		expect(text).toMatch(/Don't create variables or styles/);
	});

	it("every figma_import_html argument it mentions exists in the schema", () => {
		const props = Object.keys(
			(zodToJsonSchema(buildImportHtmlInput({ isRemoteMode: false })) as { properties: Record<string, unknown> })
				.properties,
		);
		const mentioned = [
			"url", "html", "baseUrl", "viewports", "dryRun", "selectors", "selectorAll", "exclude", "maxLayers",
			"expandScrollContainers", "actions", "colorScheme", "fontMap", "fontFallback", "waitForSelector",
			"settleMs", "timeoutMs", "placement", "verifyFidelity", "includeReferenceScreenshot", "autoLayout",
			"rasterizeUnsupported", "designSystem",
		];
		for (const p of mentioned) {
			expect(text).toContain(p);
			expect(props).toContain(p);
		}
	});
});
