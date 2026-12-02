/**
 * figma_get_component_for_development_deep: mainComponent on INSTANCE nodes.
 *
 * The plugin read the synchronous `n.mainComponent` getter inside a try/catch.
 * Under `documentAccess: dynamic-page` (the bridge's manifest setting) that
 * getter throws, so no instance ever got a mainComponent — while the tool's
 * note said they all had one. Found on a 372-node frame: 0 of 129 instances.
 *
 * These run the REAL DEEP_GET_COMPONENT handler from
 * figma-desktop-bridge/code.js against mock nodes whose sync getter throws
 * exactly as Figma's does.
 */
import { readFileSync } from "fs";
import { join } from "path";
import {
	countInstanceReferences,
	instanceReferenceNote,
	registerDeepComponentTools,
} from "../src/core/deep-component-tools";

const src = readFileSync(join(__dirname, "..", "figma-desktop-bridge", "code.js"), "utf8");
const start = src.indexOf("      var maxDepth = msg.depth;\n      if (maxDepth === undefined || maxDepth === null) maxDepth = 10;");
const end = src.indexOf("    } catch (error) {\n      var errorMsg = error && error.message ? error.message : String(error);\n      console.error('🌉 [Desktop Bridge] Deep component error:'");
if (start < 0 || end < 0 || end < start) throw new Error("DEEP_GET_COMPONENT handler markers not found in code.js");
const body = src.slice(start, end);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const runDeep = new AsyncFunction("figma", "msg", "extractSlots", body);

const DYNAMIC_PAGE_ERROR =
	"in get_mainComponent: Cannot call with documentAccess: dynamic-page. Use node.getMainComponentAsync instead.";

let ids = 0;
function node(type: string, name: string, extra: any = {}): any {
	const n: any = { id: extra.id ?? `${++ids}:1`, name, type, visible: true, width: 100, height: 40, ...extra };
	if (n.children) for (const c of n.children) c.parent = n;
	return n;
}
/** An instance whose sync getter throws like Figma's does in dynamic-page mode. */
function instance(name: string, main: any, extra: any = {}): any {
	const n = node("INSTANCE", name, { componentProperties: {}, ...extra });
	Object.defineProperty(n, "mainComponent", {
		enumerable: false,
		get() {
			throw new Error(DYNAMIC_PAGE_ERROR);
		},
	});
	n.getMainComponentAsync = async () => main;
	return n;
}

const badgeSet = node("COMPONENT_SET", "Badge", { id: "1600:8472", key: "set-key-badge" });
const badgeVariant = node("COMPONENT", "Tone=success, Presentation=text", { id: "1600:8473", key: "key-badge-success", parent: badgeSet });
const dotButtonSet = node("COMPONENT_SET", ".Button", { id: "1589:3920", key: "set-key-dot-button" });
const formVariant = node("COMPONENT", "Variant=outlined, State=default", { id: "1589:3921", key: "key-form", parent: dotButtonSet });
const buttonMain = node("COMPONENT", "Button", { id: "1589:4268", key: "05e02079", parent: node("PAGE", "Button") });
const libraryIcon = node("COMPONENT", "Icon/Check", { id: "9:9", key: "key-icon", remote: true, parent: null });

async function deep(root: any, depth = 10) {
	let result: any;
	const figma = {
		mixed: Symbol("mixed"),
		getNodeByIdAsync: async () => root,
		variables: { getLocalVariablesAsync: async () => [], getLocalVariableCollectionsAsync: async () => [] },
		ui: { postMessage: (m: any) => (result = m) },
	};
	const log = jest.spyOn(console, "log").mockImplementation(() => {});
	try {
		await runDeep(figma, { type: "DEEP_GET_COMPONENT", nodeId: root.id, depth, requestId: "t" }, () => []);
	} finally {
		log.mockRestore();
	}
	if (!result?.success) throw new Error(result?.error ?? "deep read failed");
	return result.data;
}
const find = (tree: any, name: string): any => {
	if (tree.name === name) return tree;
	for (const c of tree.children ?? []) {
		const hit = find(c, name);
		if (hit) return hit;
	}
	return null;
};

function screen() {
	const form = instance("Form", formVariant, { id: "I10:1;1589:4262" });
	const button = instance("Button", buttonMain, { id: "10:1", children: [form] });
	const badge = instance("Badge", badgeVariant, { id: "10:2" });
	const icon = instance("Icon", libraryIcon, { id: "10:3" });
	const orphan = instance("Orphan", null, { id: "10:4" });
	const hidden = instance("slot-before", badgeVariant, { id: "10:5", visible: false });
	return node("FRAME", "Screen", { id: "10:0", children: [button, badge, icon, orphan, hidden, node("TEXT", "Label", { characters: "Hi" })] });
}

describe("DEEP_GET_COMPONENT handler (code.js): mainComponent", () => {
	it("the mock reproduces Figma's dynamic-page error on the sync getter", () => {
		expect(() => instance("x", buttonMain).mainComponent).toThrow(/dynamic-page/);
	});

	it("returns name and key for an instance of a standalone component", async () => {
		const tree = await deep(screen());
		expect(find(tree, "Button").mainComponent).toEqual({ id: "1589:4268", name: "Button", key: "05e02079", isVariant: false });
	});

	it("returns the component set's name, id and key for an instance of a variant", async () => {
		const tree = await deep(screen());
		expect(find(tree, "Badge").mainComponent).toEqual({
			id: "1600:8473",
			name: "Tone=success, Presentation=text",
			key: "key-badge-success",
			isVariant: true,
			componentSetName: "Badge",
			componentSetId: "1600:8472",
			componentSetKey: "set-key-badge",
		});
	});

	it("resolves nested instances too (a wrapper's inner variant)", async () => {
		const tree = await deep(screen());
		expect(find(tree, "Form").mainComponent).toMatchObject({ name: "Variant=outlined, State=default", componentSetName: ".Button", isVariant: true });
	});

	it("marks library components as remote and leaves a missing main component as null", async () => {
		const tree = await deep(screen());
		expect(find(tree, "Icon").mainComponent).toMatchObject({ name: "Icon/Check", remote: true, isVariant: false });
		const orphan = find(tree, "Orphan");
		expect("mainComponent" in orphan).toBe(true);
		expect(orphan.mainComponent).toBeNull();
	});

	it("keeps hidden instances as stubs and gives every visible instance the field", async () => {
		const tree = await deep(screen());
		expect(find(tree, "slot-before")).toEqual({ id: "10:5", name: "slot-before", type: "INSTANCE", visible: false, _hidden: true });
		expect(countInstanceReferences(tree)).toEqual({ instances: 5, resolved: 4, missing: 1, absent: 0 });
	});

	it("survives a getMainComponentAsync that rejects", async () => {
		const root = screen();
		root.children[1].getMainComponentAsync = async () => {
			throw new Error("boom");
		};
		const tree = await deep(root);
		expect(find(tree, "Badge").mainComponent).toBeNull();
		expect(find(tree, "Button").mainComponent).toMatchObject({ name: "Button" });
	});

	it("puts mainComponent ahead of the instance's children in the output", async () => {
		const keys = Object.keys(find(await deep(screen()), "Button"));
		expect(keys.indexOf("mainComponent")).toBeGreaterThan(-1);
		expect(keys.indexOf("mainComponent")).toBeLessThan(keys.indexOf("children"));
	});
});

describe("figma_get_component_for_development_deep note", () => {
	const inst = (extra: any = {}) => ({ id: "1:1", name: "Badge", type: "INSTANCE", visible: true, ...extra });
	const main = { id: "2:2", name: "Badge", key: "k", isVariant: false };

	it("says instances carry mainComponent only when they do", () => {
		expect(instanceReferenceNote({ type: "FRAME", children: [inst({ mainComponent: main })] })).toMatch(/^Visible INSTANCE nodes include mainComponent/);
		expect(instanceReferenceNote({ type: "FRAME", children: [inst({ mainComponent: main }), inst({ mainComponent: null })] })).toMatch(/1 of 2 have none/);
	});

	it("says nothing about instances when the tree has none", () => {
		expect(instanceReferenceNote({ type: "FRAME", children: [{ type: "TEXT" }] })).toBeNull();
	});

	it("points at an outdated plugin when no instance has the field at all", () => {
		const note = instanceReferenceNote({ type: "FRAME", children: [inst(), inst({ children: [inst()] })] });
		expect(note).toMatch(/missing on all 3 INSTANCE nodes/);
		expect(note).toMatch(/Re-import the plugin's manifest/);
	});

	it("the tool's metadata note carries that sentence (old plugin → no false promise)", async () => {
		const tools: Record<string, (args: any) => Promise<any>> = {};
		const server = { registerTool: (name: string, _cfg: any, h: any) => (tools[name] = h) };
		const oldPluginTree = { id: "1:0", name: "Screen", type: "FRAME", children: [inst({ componentProperties: {} })] };
		registerDeepComponentTools(server as any, async () => ({ deepGetComponent: async () => ({ success: true, data: oldPluginTree }) }));
		const r = JSON.parse((await tools.figma_get_component_for_development_deep({ nodeId: "1:0" })).content[0].text);
		expect(r.metadata.note).toMatch(/mainComponent is missing on all 1 INSTANCE nodes/);
		expect(r.metadata.note).not.toMatch(/INSTANCE nodes include mainComponent/);

		const newTree = { id: "1:0", name: "Screen", type: "FRAME", children: [inst({ mainComponent: main })] };
		registerDeepComponentTools(server as any, async () => ({ deepGetComponent: async () => ({ success: true, data: newTree }) }));
		const r2 = JSON.parse((await tools.figma_get_component_for_development_deep({ nodeId: "1:0" })).content[0].text);
		expect(r2.metadata.note).toMatch(/Visible INSTANCE nodes include mainComponent/);
	});
});
