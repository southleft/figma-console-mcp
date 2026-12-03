/**
 * The generate-with-design-system skill, after three recorded builds.
 *
 * All three builders built with figma_execute only, yet step 5 taught the
 * per-node tools first and named the script path afterwards. They re-sent
 * their helpers in every script (10 to 25% of the script text) because
 * nothing said a property on globalThis outlives a call. Each wrote the same
 * script to list component layers, had the fixed child sizes in its own
 * output, and placed the instances anyway. One shipped a Card with no border
 * or padding: the component depends on a variable mode other than the theme.
 *
 * The wording is checked as written, and the globalThis claim is checked
 * against the plugin's real EXECUTE_CODE handler.
 */
import { readFileSync } from "fs";
import { join } from "path";

const root = join(__dirname, "..");
const read = (...p: string[]) => readFileSync(join(root, ...p), "utf8");
const skill = read("skills", "generate-with-design-system", "SKILL.md");
const code = read("figma-desktop-bridge", "code.js");

const step = (n: number) => skill.slice(skill.indexOf(`\n## ${n}. `), skill.indexOf(`\n## ${n + 1}. `));
const step5 = step(5);
const linesWith = (text: string, needle: string) => text.split("\n").filter((l) => l.includes(needle));

describe("step 5 teaches one procedure: a script per section", () => {
	it("opens with the script path, and names the single-purpose tools after it as one-off fixes", () => {
		const firstParagraph = step5.split("\n").filter((l) => l.trim())[1];
		expect(firstParagraph).toMatch(/^\*\*Build a section per call, not a node per call\.\*\*/);
		expect(firstParagraph).toMatch(/with \*\*one\*\* `figma_execute` script/);
		expect(firstParagraph).toMatch(/Keep the single-purpose tools named below for one-off fixes after the audit/);

		const perNode = ["figma_create_child", "figma_set_layout", "figma_instantiate_component", "figma_set_instance_properties", "figma_set_fills"];
		const firstTool = Math.min(...perNode.map((t) => step5.indexOf(t)).filter((i) => i >= 0));
		expect(step5.indexOf("Make it re-runnable")).toBeLessThan(firstTool);
	});

	it("no longer gives the per-node tools as the way to build", () => {
		expect(step5).not.toMatch(/Create the root and layout frames with `figma_create_child/);
		expect(step5).not.toMatch(/Lay them out with `figma_set_layout/);
		for (const tool of ["figma_create_child", "figma_set_layout", "figma_instantiate_component"]) {
			const lines = linesWith(step5, tool);
			expect(lines.length).toBeGreaterThan(0);
			for (const line of lines) expect(line).toMatch(/one-off/i);
		}
		expect(step5).toMatch(/One-off:\n- `figma_set_fills` and `figma_set_strokes` take a `variableId` on each paint/);
	});

	it("keeps the rules that hold whichever way a layer is made", () => {
		expect(step5).toMatch(/Name layout frames by \*\*role\*\*/);
		expect(step5).toMatch(/variant keys, never the set key/);
		expect(step5).toMatch(/Pick the variant you need rather than restyling an instance/);
		expect(step5).toMatch(/\*\*Tokens, never raw values\.\*\* Everything outside an instance must be bound, the root frame's fill too/);
		expect(step5).toMatch(/Don't hand-set fontSize or fontFamily/);
		expect(step5).toMatch(/It never creates tokens/);
		expect(step5).toMatch(/one frame named exactly `placeholderName`/);
		expect(step5).toMatch(/Pass `parentId`/);
	});
});

describe("helpers and id maps are defined once", () => {
	const start = code.indexOf("      console.log('🌉 [Desktop Bridge] Executing code, length:', msg.code.length);");
	const end = code.indexOf("    } catch (error) {\n      // Extract error message explicitly", start);
	if (start < 0 || end < 0) throw new Error("EXECUTE_CODE handler markers not found in code.js");
	const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
	const runExecute = new AsyncFunction("figma", "msg", "console", code.slice(start, end));
	const KEY = "__gen_jest_probe";

	async function execute(script: string) {
		let result: any;
		const figma = { root: { name: "File" }, fileKey: "KEY", ui: { postMessage: (m: any) => (result = m) } };
		await runExecute(figma, { type: "EXECUTE_CODE", code: script, requestId: "t" }, { log() {}, warn() {}, error() {} });
		return result;
	}
	afterEach(() => {
		delete (globalThis as any)[KEY];
	});

	it("the skill says where they live, what to keep there, and how each later script checks", () => {
		const bullet = linesWith(step5, "globalThis")[0];
		expect(bullet).toMatch(/Variables don't survive a call, but a property on `globalThis` does, until the plugin restarts/);
		expect(bullet).toMatch(/one key, unique to this build; functions and id strings only, never nodes/);
		expect(bullet).toMatch(/if \(!H\) return \{ error: "helpers missing: re-send the setup script" \};/);
	});

	it("in the plugin a const ends with its call and a globalThis property does not", async () => {
		const first = await execute(`const local = 41; globalThis.${KEY} = { ids: { bg: "VariableID:1:2" }, next: (n) => n + 1 }; return typeof local;`);
		expect(first).toMatchObject({ success: true, result: "number" });

		const second = await execute(`const H = globalThis.${KEY}; if (!H) return { error: "helpers missing: re-send the setup script" }; return { local: typeof local, id: H.ids.bg, n: H.next(41) };`);
		expect(second).toMatchObject({ success: true, result: { local: "undefined", id: "VariableID:1:2", n: 42 } });
	});

	it("after a plugin restart the guard returns the error instead of a script failing half way", async () => {
		const res = await execute(`const H = globalThis.${KEY}; if (!H) return { error: "helpers missing: re-send the setup script" }; return H.next(1);`);
		expect(res).toMatchObject({ success: true, result: { error: "helpers missing: re-send the setup script" } });
	});
});

describe("what is inside a component", () => {
	it("an unverified part is not sent to a tool that reads no layers", () => {
		expect(skill).not.toMatch(/Check it with `figma_get_component_details` before relying on it/);
		expect(step(3)).toMatch(/`figma_get_component_details` lists a local component's properties and slots, and the layer listing in step 5 shows what is inside one/);
	});

	it("step 5 gives the layer listing as one read-only script for all the chosen components", () => {
		const bullet = linesWith(step5, "one line per layer")[0];
		expect(bullet).toMatch(/read them all in one read-only script, one line per layer/);
		for (const field of ["layoutSizingHorizontal", "textAutoResize", "componentPropertyReferences", "getMainComponentAsync"]) {
			expect(bullet).toContain(field);
		}
	});

	it("says which layers will not follow the instance's width, before they are placed", () => {
		expect(step5).toMatch(/A FIXED-width child, a text layer with `textAutoResize` HEIGHT on a fixed width, or WIDTH_AND_HEIGHT text will not follow the instance's width/);
	});

	it("a component that needs another variable mode gets it on the wrapping frame", () => {
		const bullet = linesWith(step5, "variable mode other than the theme")[0];
		expect(bullet).toMatch(/`tokens\.collectionModes`/);
		expect(bullet).toMatch(/Set that mode on the wrapping frame \(`frame\.setExplicitVariableModeForCollection\(collection, modeId\)`\), not as overrides on the instance/);
	});

	it("every Plugin API name in the new guidance is one this project's plugin code calls", () => {
		const pluginSide = code + read("src", "core", "html-import", "plugin-scripts.ts");
		for (const name of ["layoutSizingHorizontal", "textAutoResize", "componentPropertyReferences", "getMainComponentAsync", "setExplicitVariableModeForCollection"]) {
			expect(step5).toContain(name);
			expect(pluginSide).toContain(name);
		}
	});
});

describe("variables: names and ids first", () => {
	it("values are asked for the narrow set being compared, not for the inventory", () => {
		// That the inventory form does return values with resolveAliases is covered in
		// tests/variables-filtered-shape.test.ts ("inventory verbosity carries the values too").
		expect(step(2)).toMatch(/verbosity: "inventory" \}\)` returns local variable names and IDs\. Ask for values \(`resolveAliases: true`\) only for the narrow set you are comparing\./);
	});
});
