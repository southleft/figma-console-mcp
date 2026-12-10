/**
 * figma_lint_design: false positives found linting six generated screens, and
 * findings that didn't say what or where the node was.
 *
 *  - default-name flagged 18 instances named "Text" (their component's name)
 *    and a hidden text layer inside a Menu instance
 *  - detached-component flagged every frame with " / " in its name
 *    ("Section / Profile")
 *  - wcag-heading-hierarchy guessed heading levels from font size (Dek, Text
 *    and avatar initials became headings; a page title had to be shrunk)
 *  - wcag-non-text-contrast flagged a Text Input on two screens but not the
 *    identical instance on a third, where its layer had been renamed
 *  - findings carried no node path or type, and layers inside component
 *    instances (which can't be fixed from the instance) were mixed in
 *
 * These run the REAL LINT_DESIGN handler from figma-desktop-bridge/code.js.
 */
import { readFileSync } from "fs";
import { join } from "path";

const src = readFileSync(join(__dirname, "..", "figma-desktop-bridge", "code.js"), "utf8");
const start = src.indexOf("      console.log('🌉 [Desktop Bridge] Running design lint...');");
const end = src.indexOf("    } catch (error) {\n      var errorMsg = error && error.message ? error.message : String(error);\n      console.error('🌉 [Desktop Bridge] Lint design error:'");
if (start < 0 || end < 0) throw new Error("LINT_DESIGN handler markers not found in code.js");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const runLint = new AsyncFunction("figma", "msg", src.slice(start, end));

type N = any;
const hex = (h: string) => {
	const n = parseInt(h.slice(1), 16);
	return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
};
const solid = (h: string) => [{ type: "SOLID", visible: true, opacity: 1, color: hex(h) }];
const boundFill = (h: string) => [{ type: "SOLID", visible: true, opacity: 1, color: hex(h), boundVariables: { color: { type: "VARIABLE_ALIAS", id: "VariableID:1:1" } } }];

let ids = 0;
function node(type: string, name: string, o: any = {}, children: N[] = []): N {
	const { w = 200, h = 40, x = 0, y = 0, ...rest } = o;
	const n: N = {
		id: rest.id ?? `${++ids}:1`,
		name,
		type,
		visible: true,
		width: w,
		height: h,
		x,
		y,
		absoluteBoundingBox: { x, y, width: w, height: h },
		fills: [],
		strokes: [],
		...rest,
	};
	if (type !== "TEXT" && type !== "VECTOR") {
		n.children = children;
		for (const c of children) c.parent = n;
		// Auto-layout unless a test says otherwise, so layout rules stay quiet.
		if (!("layoutMode" in rest)) n.layoutMode = "VERTICAL";
	}
	return n;
}
const frame = (name: string, o: any = {}, children: N[] = []) => node("FRAME", name, o, children);
const text = (name: string, o: any = {}) => node("TEXT", name, { characters: name, fontSize: 14, fills: boundFill("#111111"), textStyleId: "S:body", ...o });

/** A component (optionally a variant of a set) to point instances at. */
function component(name: string, setName?: string): N {
	const c: N = { id: `c${++ids}:1`, name: setName ? "State=Default" : name, type: "COMPONENT", parent: null };
	if (setName) c.parent = { id: `s${ids}:1`, name: setName, type: "COMPONENT_SET" };
	else c.parent = { id: "0:1", name: "Components", type: "PAGE" };
	return c;
}
function instance(layerName: string, comp: N, o: any = {}, children: N[] = []): N {
	const n = node("INSTANCE", layerName, { overrides: [], ...o }, children);
	n.getMainComponentAsync = async () => comp;
	return n;
}
/** A copy of an instance sublayer id, the way Figma builds it. */
const inner = (inst: N, defId: string) => `I${inst.id.replace(/^I/, "")};${defId}`;

async function lint(root: N, opts: { rules?: string[]; maxDepth?: number; textStyles?: Array<{ id: string; name: string }>; remoteStyles?: Record<string, string>; extra?: N[] } = {}) {
	let result: any;
	const all: N[] = [];
	const collect = (n: N) => {
		all.push(n);
		for (const c of n.children ?? []) collect(c);
	};
	collect(root);
	for (const e of opts.extra ?? []) all.push(e);
	const figma = {
		mixed: Symbol("mixed"),
		currentPage: root,
		getNodeByIdAsync: async (id: string) => all.find((n) => n.id === id) ?? null,
		getLocalPaintStylesAsync: async () => [],
		getLocalTextStylesAsync: async () => opts.textStyles ?? [{ id: "S:body", name: "typography/body/md" }],
		getStyleByIdAsync: async (id: string) => (opts.remoteStyles?.[id] ? { id, name: opts.remoteStyles[id] } : null),
		variables: { getLocalVariablesAsync: async () => [], getVariableById: () => null },
		ui: { postMessage: (m: any) => (result = m) },
	};
	const log = jest.spyOn(console, "log").mockImplementation(() => {});
	try {
		await runLint(figma, { type: "LINT_DESIGN", nodeId: root.id, rules: opts.rules, maxDepth: opts.maxDepth, requestId: "t" });
	} finally {
		log.mockRestore();
	}
	if (!result?.success) throw new Error(result?.error ?? "lint failed");
	const by: Record<string, any[]> = {};
	for (const c of result.data.categories) by[c.rule] = c.nodes;
	return { data: result.data, by };
}

const Text = component("Text", "Text");
const Heading = component("Heading", "Heading");
const Menu = component("Menu");
const TextInput = component("Text Input", "Text Input");
const Select = component("Select", "Select");
const TextArea = component("Text Area", "Text Area");
const Field = component("Field");
const Kbd = component("Kbd");
const Card = component("Card", "Card");
const DotButton = component(".Button", ".Button");
const Button = component("Button");

describe("default-name", () => {
	it("doesn't flag instances named after their component (18 × \"Text\")", async () => {
		const rows = Array.from({ length: 18 }, () => instance("Text", Text, {}, [text("text")]));
		const { by, data } = await lint(frame("Screen", { fills: solid("#FFFFFF") }, rows), { rules: ["default-name"] });
		expect(by["default-name"] ?? []).toEqual([]);
		expect(data.summary.total).toBe(0);
	});

	it("still flags a frame left as \"Frame 12\", with its type and path", async () => {
		const stray = frame("Frame 12", {}, [text("Label")]);
		const { by } = await lint(frame("Screen", {}, [frame("Main column", {}, [stray])]), { rules: ["default-name"] });
		expect(by["default-name"]).toEqual([{ id: stray.id, name: "Frame 12", type: "FRAME", path: "Main column > Frame 12" }]);
	});

	it("leaves out a hidden layer inside an instance, and says layers were skipped", async () => {
		const menu = instance("Menu", Menu, { id: "50:1" }, [text("Group", { id: "I50:1;1614:3817", visible: false }), text("Item")]);
		const { data } = await lint(frame("Screen", {}, [menu]), { rules: ["default-name"] });
		expect(data.categories).toEqual([]);
		expect(data.designSystemIssues).toBeUndefined();
		expect(data.skipped).toEqual({ hiddenLayers: 1 });
	});

	it("reports a visible badly named layer inside an instance as the component's issue, not this design's", async () => {
		const menu = instance("Menu", Menu, { id: "50:1" }, [text("Group", { id: "I50:1;1614:3817" })]);
		const { data } = await lint(frame("Screen", {}, [menu]), { rules: ["default-name"] });
		expect(data.categories).toEqual([]);
		expect(data.summary.total).toBe(0);
		expect(data.designSystemIssues.items).toEqual([
			{ component: "Menu", rule: "default-name", severity: "warning", layer: "Group", type: "TEXT", count: 1, nodeIds: ["I50:1;1614:3817"] },
		]);
	});
});

describe("detached-component", () => {
	it("doesn't flag a frame for having \" / \" in its name", async () => {
		const sections = ["Section / Profile", "Section / Notifications", "Member row / Maya Chen"].map((n) => frame(n, {}, [text("Label")]));
		const { data } = await lint(frame("Screen", {}, sections), { rules: ["detached-component"] });
		expect(data.categories).toEqual([]);
	});

	it("flags a frame Figma records as detached, and names the component it came from", async () => {
		const detached = frame("Promo card", { detachedInfo: { type: "local", componentId: Card.id } }, [text("Title")]);
		const { by } = await lint(frame("Screen", {}, [detached]), { rules: ["detached-component"], extra: [Card] });
		expect(by["detached-component"]).toEqual([
			{ id: detached.id, name: "Promo card", detachedFrom: { componentId: Card.id, name: "Card" }, type: "FRAME", path: "Promo card" },
		]);
	});

	it("keeps the key of a library component it can't name", async () => {
		const detached = frame("Promo card", { detachedInfo: { type: "library", componentKey: "abc123" } }, [text("Title")]);
		const { by } = await lint(frame("Screen", {}, [detached]), { rules: ["detached-component"] });
		expect(by["detached-component"][0].detachedFrom).toEqual({ library: true, componentKey: "abc123" });
	});
});

describe("wcag-heading-hierarchy", () => {
	const rules = ["wcag-heading-hierarchy"];

	it("doesn't turn large text into headings (dek, text, avatar initials, a big page title)", async () => {
		const screen = frame("Screen", { fills: solid("#FFFFFF") }, [
			instance("Heading", Heading, {}, [text("heading", { fontSize: 40 })]),
			instance("Dek", component("Dek"), {}, [text("dek", { fontSize: 18 })]),
			instance("Avatar", component("Avatar", "Avatar"), {}, [text("initials", { fontSize: 20 })]),
			instance("Text", Text, {}, [text("text", { fontSize: 18 })]),
			instance("Heading", Heading, {}, [text("heading", { fontSize: 20 })]),
		]);
		const { by, data } = await lint(screen, { rules });
		expect(by["wcag-heading-hierarchy"] ?? []).toEqual([]);
		// It says what it couldn't check rather than implying the order is fine.
		expect(data.notes).toEqual([expect.stringMatching(/^wcag-heading-hierarchy: 2 heading-like text layer\(s\) state no level/)]);
	});

	it("flags a skipped level when the layer names state the levels", async () => {
		const sub = text("H3 Billing", { fontSize: 14 });
		const { by, data } = await lint(frame("Screen", {}, [text("H1 Account", { fontSize: 14 }), sub]), { rules });
		expect(by["wcag-heading-hierarchy"]).toEqual([
			{ id: sub.id, name: "H3 Billing", level: 3, previousLevel: 1, levelFrom: "layer name", suggestion: "Expected H2 but found H3. Do not skip heading levels.", type: "TEXT", path: "H3 Billing" },
		]);
		expect(data.notes).toBeUndefined();
	});

	it("reads the level from the text style name, local or library", async () => {
		const sub = text("Billing", { textStyleId: "S:remote,1:2" });
		const { by } = await lint(frame("Screen", {}, [text("Account", { textStyleId: "S:h1" }), sub]), {
			rules,
			textStyles: [{ id: "S:h1", name: "Heading/H1" }],
			remoteStyles: { "S:remote,1:2": "Heading 4/Bold" },
		});
		expect(by["wcag-heading-hierarchy"]).toHaveLength(1);
		expect(by["wcag-heading-hierarchy"][0]).toMatchObject({ level: 4, previousLevel: 1, levelFrom: 'text style "Heading 4/Bold"' });
	});

	it("reads the level from the instance: a Level property, or its layer name", async () => {
		const withLevel = (level: string, o: any = {}) => instance("Heading", Heading, { componentProperties: { Level: { type: "VARIANT", value: level } }, ...o }, [text("heading")]);
		const named = instance("H5 / Fine print", Heading, {}, [text("heading")]);
		const { by } = await lint(frame("Screen", {}, [withLevel("2"), withLevel("h3"), named]), { rules });
		expect(by["wcag-heading-hierarchy"]).toHaveLength(1);
		expect(by["wcag-heading-hierarchy"][0]).toMatchObject({ level: 5, previousLevel: 3, levelFrom: 'layer name of its instance "H5 / Fine print"', definedBy: "Heading" });
	});

	it("doesn't read a Level property as a heading level on a component that is not a heading", async () => {
		const TreeItem = component("Tree Item", "Tree Item");
		const item = instance("Tree Item", TreeItem, { componentProperties: { Level: { type: "VARIANT", value: "3" } } }, [text("Billing")]);
		const { by } = await lint(frame("Screen", {}, [text("H1 Settings"), item]), { rules });
		expect(by["wcag-heading-hierarchy"]).toBeUndefined();
	});

	it("doesn't read a size token as a level (\"heading/2xl\", \"H2O\")", async () => {
		const { by } = await lint(frame("Screen", {}, [text("H1 Title"), text("Body", { textStyleId: "S:x" }), text("H2O levels")]), {
			rules,
			textStyles: [{ id: "S:x", name: "typography/heading/2xl" }],
		});
		expect(by["wcag-heading-hierarchy"] ?? []).toEqual([]);
	});
});

describe("wcag-non-text-contrast: the same component gets the same verdict", () => {
	const rules = ["wcag-non-text-contrast"];
	const lightBorder = { fills: solid("#FFFFFF"), strokes: solid("#D6D6D6") };

	it("flags a Text Input whatever its layer was renamed to", async () => {
		const plain = instance("Text Input", TextInput, { ...lightBorder });
		const renamed = instance("Search members", TextInput, { ...lightBorder });
		const { by } = await lint(frame("Screen", { fills: solid("#FFFFFF") }, [frame("Toolbar", {}, [plain, renamed])]), { rules });
		expect(by["wcag-non-text-contrast"].map((f: any) => [f.name, f.definedBy, f.ratio])).toEqual([
			["Text Input", "Text Input", "1.5:1"],
			["Search members", "Text Input", "1.5:1"],
		]);
		expect(by["wcag-non-text-contrast"][1]).toMatchObject({ type: "INSTANCE", path: "Toolbar > Search members" });
	});

	it("flags Select and Text Area like Text Input, including nested inside a Field", async () => {
		const field = (id: string, controlName: string, comp: N) =>
			instance("Field", Field, { id }, [text("label"), instance(controlName, comp, { id: inner({ id }, "1600:8194"), ...lightBorder })]);
		const screen = frame("Screen", { fills: solid("#FFFFFF") }, [
			field("60:1", "Text Input", TextInput),
			field("60:2", "Select", Select),
			field("60:3", "Text Area", TextArea),
			instance("Select", Select, { ...lightBorder }),
		]);
		const { by } = await lint(screen, { rules });
		expect(by["wcag-non-text-contrast"].map((f: any) => `${f.path} [${f.definedBy}]`)).toEqual([
			"Field > Text Input [Text Input]",
			"Field > Select [Select]",
			"Field > Text Area [Text Area]",
			"Select [Select]",
		]);
	});

	it("doesn't take a layout frame for a control because its name uses the word (\"Select plan\")", async () => {
		const { by } = await lint(frame("Screen", { fills: solid("#FFFFFF") }, [frame("Select plan", { ...lightBorder }, [text("Plans")])]), { rules });
		expect(by["wcag-non-text-contrast"] ?? []).toEqual([]);
	});

	it("goes by the component only for placed instances: layers inside a component keep their own names", async () => {
		// The Button wrapper's inner ".Button" instance is called "Form". It wasn't a control before and isn't now.
		const button = instance("Button", Button, { id: "70:1" }, [instance("Form", DotButton, { id: "I70:1;1589:4262", ...lightBorder }, [text("label")])]);
		const { by } = await lint(frame("Screen", { fills: solid("#FFFFFF") }, [button]), { rules });
		expect(by["wcag-non-text-contrast"] ?? []).toEqual([]);
	});

	it("leaves hidden controls out", async () => {
		const hidden = instance("Text Input", TextInput, { ...lightBorder, visible: false });
		const { by, data } = await lint(frame("Screen", { fills: solid("#FFFFFF") }, [hidden]), { rules });
		expect(by["wcag-non-text-contrast"] ?? []).toEqual([]);
		expect(data.skipped.hiddenLayers).toBe(1);
	});
});

describe("findings say what and where; component internals are reported apart", () => {
	it("groups how-it's-built findings inside instances per component layer, outside the summary", async () => {
		const kbd = (id: string) => instance("Kbd", Kbd, { id }, [text("⌘", { id: inner({ id }, "1669:620"), textStyleId: "" })]);
		const card = instance("Card", Card, { id: "80:9" }, [frame("image", { id: "I80:9;1602:9109" })]);
		const loose = text("Loose text", { textStyleId: "" });
		const screen = frame("Screen", { fills: boundFill("#FFFFFF") }, [frame("Shortcuts", {}, [kbd("80:1"), kbd("80:2")]), card, loose]);
		const { data, by } = await lint(screen, { rules: ["design-system", "layout"] });
		// This design's own finding stays in the main list…
		expect(by["no-text-style"]).toEqual([{ id: loose.id, name: "Loose text", type: "TEXT", path: "Loose text" }]);
		expect(data.summary).toEqual({ critical: 0, warning: 1, info: 0, total: 1 });
		// …the components' findings are listed once per component layer.
		expect(data.designSystemIssues.total).toBe(3);
		expect(data.designSystemIssues.items).toEqual([
			{ component: "Kbd", rule: "no-text-style", severity: "warning", layer: "⌘", type: "TEXT", count: 2, nodeIds: ["I80:1;1669:620", "I80:2;1669:620"] },
			{ component: "Card", rule: "empty-container", severity: "info", layer: "image", type: "FRAME", count: 1, nodeIds: ["I80:9;1602:9109"] },
		]);
		expect(data.designSystemIssues.note).toMatch(/The component defines them/);
	});

	it("keeps a value overridden on the instance in the main list (that one is this design's)", async () => {
		const label = text("label", { id: "I81:1;30:4", fills: solid("#FF0000") });
		const button = instance("Button", Button, { id: "81:1", overrides: [{ id: "I81:1;30:4", overriddenFields: ["fills"] }] }, [label]);
		const { data, by } = await lint(frame("Screen", { fills: boundFill("#FFFFFF") }, [button]), { rules: ["hardcoded-color"] });
		expect(by["hardcoded-color"]).toEqual([
			{ id: "I81:1;30:4", name: "label", color: "#FF0000", type: "TEXT", path: "Button > label", definedBy: "Button", overriddenOnInstance: true },
		]);
		expect(data.designSystemIssues).toBeUndefined();
	});

	it("treats an instance's own unbound fill as the component's, unless it was set on the instance", async () => {
		const asDefined = instance("Card", Card, { id: "83:1", fills: solid("#F5F5F5") });
		const restyled = instance("Card", Card, { id: "83:2", fills: solid("#FF0000"), overrides: [{ id: "83:2", overriddenFields: ["fills"] }] });
		const { data, by } = await lint(frame("Screen", { fills: boundFill("#FFFFFF") }, [asDefined, restyled]), { rules: ["hardcoded-color"] });
		expect(by["hardcoded-color"]).toEqual([{ id: "83:2", name: "Card", color: "#FF0000", type: "INSTANCE", path: "Card", definedBy: "Card", overriddenOnInstance: true }]);
		expect(data.designSystemIssues.items).toEqual([
			{ component: "Card", rule: "hardcoded-color", severity: "warning", layer: "Card", type: "INSTANCE", count: 1, nodeIds: ["83:1"] },
		]);
	});

	it("keeps WCAG findings inside instances in the main list, with the component that defines them", async () => {
		const label = text("label", { id: "I82:1;30:4", fills: solid("#BBBBBB") });
		const button = instance("Button", Button, { id: "82:1", fills: solid("#FFFFFF") }, [label]);
		const { by } = await lint(frame("Screen", { fills: solid("#FFFFFF") }, [button]), { rules: ["wcag-contrast"] });
		expect(by["wcag-contrast"]).toHaveLength(1);
		expect(by["wcag-contrast"][0]).toMatchObject({ id: "I82:1;30:4", type: "TEXT", path: "Button > label", definedBy: "Button" });
	});

	it("says when maxDepth stopped the walk", async () => {
		const deep = frame("L1", {}, [frame("L2", {}, [frame("Frame 3", {}, [text("Label")])])]);
		const { data, by } = await lint(frame("Screen", {}, [deep]), { rules: ["default-name"], maxDepth: 2 });
		expect(by["default-name"] ?? []).toEqual([]); // "Frame 3" is at depth 3
		expect(data.skipped).toEqual({ belowMaxDepth: 1, maxDepth: 2 });
	});

	it("still lints a layer hidden inside a component definition (a part a property turns on)", async () => {
		const hiddenPart = frame("Frame 7", { visible: false }, [text("Error text")]);
		const comp = node("COMPONENT", "State=Error", {}, [hiddenPart]);
		const { by, data } = await lint(comp, { rules: ["default-name"] });
		expect(by["default-name"].map((f: any) => f.name)).toEqual(["Frame 7"]);
		expect(data.skipped).toBeUndefined();
	});
});
