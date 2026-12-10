/**
 * Text inside component instances.
 *
 * The generate-with-design-system skill and three tool descriptions told
 * agents to set instance content only through component properties, and that
 * editing text inside an instance "fails silently". Many libraries expose no
 * text property for much of their text (in the library tested: Heading, Text,
 * Dek, Kicker, Card, Tabs, Breadcrumbs, Toast), and a text edit inside an
 * instance works once the font is loaded — it throws, loudly, when it isn't.
 *
 * The guidance is checked as written, and the claim behind it is checked
 * against the plugin's real SET_TEXT_CONTENT handler.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { registerWriteTools } from "../src/core/write-tools";

const root = join(__dirname, "..");
const read = (...p: string[]) => readFileSync(join(root, ...p), "utf8");

describe("guidance", () => {
	const tools: Record<string, string> = {};
	registerWriteTools({ registerTool: (name: string, cfg: any) => (tools[name] = cfg.description) } as any, async () => ({}) as any);
	const skill = read("skills", "generate-with-design-system", "SKILL.md");
	const figmaTools = read("src", "core", "figma-tools.ts");
	const setInstanceProps = figmaTools.slice(figmaTools.indexOf('"figma_set_instance_properties",'), figmaTools.indexOf('"figma_set_instance_properties",') + 700);

	it("no longer says editing text inside an instance fails silently", () => {
		for (const text of [tools.figma_execute, tools.figma_set_text, setInstanceProps, skill]) {
			expect(text).not.toMatch(/fails? silently/i);
		}
		expect(skill).not.toMatch(/Never edit text inside an instance/);
		expect(read("docs", "tools.md")).not.toMatch(/Use this instead of editing an instance's text layers directly/);
	});

	it("figma_execute says how to edit text a component has no property for", () => {
		expect(tools.figma_execute).toMatch(/Many components have no property for a text/);
		expect(tools.figma_execute).toMatch(/figma\.loadFontAsync\(t\.fontName\)/);
		expect(tools.figma_execute).toMatch(/throws if it isn't/);
	});

	it("figma_set_text and figma_set_instance_properties point at each other for the two cases", () => {
		expect(tools.figma_set_text).toMatch(/Works on a text layer inside an instance too/);
		expect(tools.figma_set_text).not.toMatch(/For text inside an instance use figma_set_instance_properties\./);
		expect(setInstanceProps).toMatch(/For a text it has no property for \(many components\), set the text layer inside the instance with figma_set_text/);
	});

	it("the skill covers both paths: properties where they exist, the text layer where they don't", () => {
		expect(skill).toMatch(/Set content through component properties where the component has them/);
		expect(skill).toMatch(/expose \*\*no text property\*\*/);
		expect(skill).toMatch(/figma_set_text\(\{ nodeId: "<the text layer's id>", text \}\)/);
		expect(skill).toMatch(/await figma\.loadFontAsync\(t\.fontName\); t\.characters = "Save";/);
		expect(skill).toMatch(/Without the font loaded the assignment throws an error/);
	});
});

describe("SET_TEXT_CONTENT handler (code.js) on a text layer inside an instance", () => {
	const src = read("figma-desktop-bridge", "code.js");
	const helpersStart = src.indexOf("function normalizeFontStyleVariants(style) {");
	const helpersEnd = src.indexOf("// Resolve a caller-supplied component property name");
	const start = src.indexOf("      console.log('🌉 [Desktop Bridge] Setting text content on node:', msg.nodeId);");
	const end = src.indexOf("    } catch (error) {\n      var errorMsg = error && error.message ? error.message : String(error);\n      console.error('🌉 [Desktop Bridge] Set text content error:'");
	if (helpersStart < 0 || helpersEnd < helpersStart || start < 0 || end < start) throw new Error("SET_TEXT_CONTENT markers not found in code.js");
	const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
	const run = new AsyncFunction("figma", "msg", `${src.slice(helpersStart, helpersEnd)}\n${src.slice(start, end)}`);

	/** A text layer that, like Figma's, refuses a write until its font is loaded. */
	function textLayer(fonts: Array<{ family: string; style: string }>, mixed: symbol) {
		const loaded = new Set<string>();
		let characters = "Heading";
		const node: any = {
			id: "I5018:77;1618:4613",
			name: "heading",
			type: "TEXT",
			fontName: fonts.length === 1 ? fonts[0] : mixed,
			getRangeAllFontNames: () => fonts,
		};
		Object.defineProperty(node, "characters", {
			get: () => characters,
			set: (v: string) => {
				for (const f of fonts) if (!loaded.has(`${f.family}|${f.style}`)) throw new Error("Cannot write to node with unloaded font \"" + f.family + " " + f.style + "\". Please call figma.loadFontAsync first.");
				characters = v;
			},
		});
		return { node, loaded };
	}
	async function setText(fonts: Array<{ family: string; style: string }>, text: string) {
		const mixed = Symbol("mixed");
		const { node, loaded } = textLayer(fonts, mixed);
		let result: any;
		const figma = {
			mixed,
			getNodeByIdAsync: async (id: string) => (id === node.id ? node : null),
			loadFontAsync: jest.fn(async (f: { family: string; style: string }) => void loaded.add(`${f.family}|${f.style}`)),
			ui: { postMessage: (m: any) => (result = m) },
		};
		const log = jest.spyOn(console, "log").mockImplementation(() => {});
		try {
			await run(figma, { type: "SET_TEXT_CONTENT", nodeId: node.id, text, requestId: "t" });
		} finally {
			log.mockRestore();
		}
		return { result, node, figma };
	}

	it("the mock refuses a write with the font unloaded, as Figma does (an error, not a silent no-op)", () => {
		const { node } = textLayer([{ family: "Inter", style: "Semi Bold" }], Symbol("mixed"));
		expect(() => (node.characters = "x")).toThrow(/unloaded font/);
	});

	it("loads the layer's font, then sets the text", async () => {
		const { result, node, figma } = await setText([{ family: "Inter", style: "Semi Bold" }], "Account settings");
		expect(result).toMatchObject({ type: "SET_TEXT_CONTENT_RESULT", success: true, node: { id: "I5018:77;1618:4613", characters: "Account settings" } });
		expect(node.characters).toBe("Account settings");
		expect(figma.loadFontAsync).toHaveBeenCalledWith({ family: "Inter", style: "Semi Bold" });
	});

	it("loads every font of a mixed-font layer first", async () => {
		const { result, figma } = await setText([{ family: "Inter", style: "Regular" }, { family: "Inter", style: "Bold" }], "Save changes");
		expect(result.success).toBe(true);
		expect(figma.loadFontAsync).toHaveBeenCalledTimes(2);
	});
});
