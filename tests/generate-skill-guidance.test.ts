/**
 * The generate-with-design-system skill, after three recorded builds.
 *
 * All three builders built with figma_execute only, yet step 5 taught the
 * per-node tools first and named the script path afterwards. They re-sent
 * their helpers in every script (10 to 25% of the script text) because
 * nothing said a property on globalThis outlives a call. It outlives the
 * build too, and the three builds ran one after another on one plugin: under
 * one fixed key a later build's check would pass on an earlier build's ids,
 * so the key is named per build. One shipped a Card with no border or
 * padding: the component depends on a variable mode other than the theme.
 *
 * Each wrote the same script to list component layers. As the second readers
 * of the recordings found, two of the three printed only the first letter of
 * each sizing value, so FIXED and FILL looked alike, and none printed
 * textAutoResize. The recipe says to print whole words and adds
 * textAutoResize, constraints and layoutPositioning, so the sentence about
 * what follows an instance's width has something to be read from. That
 * sentence no longer says a FIXED layer will not follow: most are meant to
 * be fixed.
 *
 * The wording is checked as written, and the globalThis claims are checked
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
	const OWN_KEY = "__gen_jest_probe_second_build";
	const GUARD = (key: string) => `const H = globalThis.${key}; if (!H) return { error: "helpers missing: re-send the setup script" };`;

	async function execute(script: string) {
		let result: any;
		const figma = { root: { name: "File" }, fileKey: "KEY", ui: { postMessage: (m: any) => (result = m) } };
		await runExecute(figma, { type: "EXECUTE_CODE", code: script, requestId: "t" }, { log() {}, warn() {}, error() {} });
		return result;
	}
	afterEach(() => {
		delete (globalThis as any)[KEY];
		delete (globalThis as any)[OWN_KEY];
	});

	it("the skill says where they live, what to keep there, and how each later script checks", () => {
		const bullet = linesWith(step5, "globalThis")[0];
		expect(bullet).toMatch(/Variables don't survive a call, but a property on `globalThis` does, until the plugin restarts, so past the end of your build/);
		expect(bullet).toMatch(/functions and id strings only, never nodes/);
		expect(bullet).toMatch(/if \(!H\) return \{ error: "helpers missing: re-send the setup script" \};/);
	});

	it("the key is named per build, and the example is a blank to fill in, not a name to copy", () => {
		const bullet = linesWith(step5, "globalThis")[0];
		expect(bullet).toMatch(/Name the key for this build, from the target frame and the time: under a fixed key the check below passes on an earlier build's ids/);
		const keys = [...bullet.matchAll(/globalThis\.([^ ;`]+)/g)].map((m) => m[1]);
		expect(keys).toEqual(["__gen_<frame>_<time>", "__gen_<frame>_<time>"]);
		// Copied as it stands it is a syntax error, not a key every build shares.
		expect(() => new Function(`globalThis.${keys[0]} = {};`)).toThrow(SyntaxError);
	});

	it("REPORTED: under a key two builds share, the second build's check passes on the first build's ids", async () => {
		// Build one sets up and finishes. The plugin keeps running.
		await execute(`globalThis.${KEY} = { ids: { root: "1:10" } }; return 1;`);

		// Build two, before its own setup script has run (skipped, failed, or lost with the context):
		const shared = await execute(`${GUARD(KEY)} return H.ids.root;`);
		expect(shared).toMatchObject({ success: true, result: "1:10" }); // another build's frame

		const own = await execute(`${GUARD(OWN_KEY)} return H.ids.root;`);
		expect(own).toMatchObject({ success: true, result: { error: "helpers missing: re-send the setup script" } });
	});

	it("two builds with a key each do not overwrite one another", async () => {
		await execute(`globalThis.${KEY} = { ids: { root: "1:10" } }; return 1;`);
		await execute(`globalThis.${OWN_KEY} = { ids: { root: "2:20" } }; return 1;`);
		expect(await execute(`${GUARD(KEY)} return H.ids.root;`)).toMatchObject({ result: "1:10" });
		expect(await execute(`${GUARD(OWN_KEY)} return H.ids.root;`)).toMatchObject({ result: "2:20" });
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
		for (const field of ["layoutSizingHorizontal", "textAutoResize", "constraints", "layoutPositioning", "componentPropertyReferences", "getMainComponentAsync"]) {
			expect(bullet).toContain(field);
		}
		// Two of the recorded listings printed "F" for FIXED and for FILL.
		expect(bullet).toMatch(/Print values as whole words \(FIXED and FILL share an initial\)/);
	});

	it("says what to read before setting an instance's width, and does not call every FIXED layer a problem", () => {
		const bullet = linesWith(step5, "one line per layer")[0];
		expect(bullet).toMatch(/Before you set an instance's width, check which layers follow it: sizing and `textAutoResize` in auto layout, `constraints` for an ABSOLUTE layer or a parent without auto layout/);
		expect(bullet).toMatch(/FIXED is often right \(an icon\): plan widths around the layers that hold your copy, or report them/);
		expect(step5).not.toMatch(/FIXED[^.]*will not follow/);
		// Everything the sentence sends the reader to is in the listing above it.
		const listed = bullet.slice(0, bullet.indexOf("Print values"));
		for (const field of ["layoutSizingHorizontal", "textAutoResize", "constraints", "layoutPositioning"]) expect(listed).toContain(field);
	});

	it("a component that needs another variable mode gets it on the wrapping frame", () => {
		const bullet = linesWith(step5, "variable mode other than the theme")[0];
		expect(bullet).toMatch(/`tokens\.collectionModes`/);
		expect(bullet).toMatch(/Set that mode on the wrapping frame \(`frame\.setExplicitVariableModeForCollection\(collection, modeId\)`\), not as overrides on the instance/);
	});

	it("every Plugin API name in the new guidance is one this project's plugin code calls", () => {
		const pluginSide = code + read("src", "core", "html-import", "plugin-scripts.ts");
		for (const name of ["layoutSizingHorizontal", "textAutoResize", "constraints", "layoutPositioning", "componentPropertyReferences", "getMainComponentAsync", "setExplicitVariableModeForCollection"]) {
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
