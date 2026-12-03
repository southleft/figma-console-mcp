/**
 * figma_get_component_details: the properties and slots of a component.
 *
 * The tool's description promises "all variants, properties, and keys", and the
 * skill and the resolve result both send agents to it for properties. The
 * plugin sends them (GET_LOCAL_COMPONENTS: `properties`, `slots`), but the
 * server's mapping into the design-system manifest kept key, name, variants
 * and axes only. Seen on a real library: Card came back without its Image and
 * Footer switches.
 *
 * The same manifest feeds the Local Mode catalog of figma_resolve_components,
 * so its property match (adherence/parts.ts) never had a property to look at.
 *
 * These run the REAL GET_LOCAL_COMPONENTS handler from
 * figma-desktop-bridge/code.js against mock nodes, then the server's mapping.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { manifestCatalog } from "../src/core/adherence-tools";
import { checkParts } from "../src/core/adherence/parts";
import { addComponentsToManifest, componentInstantiation, createEmptyManifest, findManifestComponent } from "../src/core/design-system-manifest";

const src = readFileSync(join(__dirname, "..", "figma-desktop-bridge", "code.js"), "utf8");
const cut = (from: string, to: string) => {
	const start = src.indexOf(from);
	const end = src.indexOf(to, start);
	if (start < 0 || end < 0) throw new Error(`code.js markers not found: ${from.slice(0, 40)}`);
	return src.slice(start, end);
};
const handlerBody = cut(
	"      console.log('🌉 [Desktop Bridge] Fetching all local components for manifest...');",
	"    } catch (error) {\n      var errorMsg = error && error.message ? error.message : String(error);\n      console.error('🌉 [Desktop Bridge] Get local components error:'",
);
const extractSlots = new Function(`${cut("function extractSlots(node) {", "// Helper to convert hex color to Figma RGB")}; return extractSlots;`)();
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const runHandler = new AsyncFunction("figma", "msg", "extractSlots", handlerBody);

const PAGE = { type: "PAGE", name: "Components" };

function variant(id: string, name: string): any {
	return { type: "COMPONENT", id, key: `key-${id}`, name, description: "", width: 320, height: 200 };
}
function componentSet(id: string, name: string, variants: any[], definitions: Record<string, any> | (() => never), extra: any = {}): any {
	const set: any = { type: "COMPONENT_SET", id, key: `set-${id}`, name, description: "", parent: PAGE, children: variants, findAllWithCriteria: () => [], ...extra };
	for (const v of variants) v.parent = set;
	Object.defineProperty(set, "componentPropertyDefinitions", { get: typeof definitions === "function" ? definitions : () => definitions });
	return set;
}
function component(id: string, name: string, definitions: Record<string, any>, extra: any = {}): any {
	return { type: "COMPONENT", id, key: `key-${id}`, name, description: "", width: 134, height: 36, parent: PAGE, componentPropertyDefinitions: definitions, findAllWithCriteria: () => [], ...extra };
}

/** Run the plugin's handler over these nodes; return what it posts to the server. */
async function pluginComponents(nodes: any[]): Promise<{ components: any[]; componentSets: any[] }> {
	let posted: any;
	const all = nodes.flatMap((n) => (n.type === "COMPONENT_SET" ? [n, ...n.children] : [n]));
	const figma = {
		loadAllPagesAsync: async () => {},
		root: { name: "Library", findAllWithCriteria: () => all },
		fileKey: "abc",
		ui: { postMessage: (m: any) => (posted = m) },
	};
	const log = jest.spyOn(console, "log").mockImplementation(() => {});
	try {
		await runHandler(figma, { type: "GET_LOCAL_COMPONENTS", requestId: "t" }, extractSlots);
	} finally {
		log.mockRestore();
	}
	if (!posted?.success) throw new Error(posted?.error ?? "GET_LOCAL_COMPONENTS failed");
	return posted.data;
}

async function manifestOf(nodes: any[]) {
	const manifest = createEmptyManifest("abc");
	addComponentsToManifest(manifest, await pluginComponents(nodes));
	return manifest;
}

const card = () =>
	componentSet("1602:9100", "Card", [variant("1602:9108", "Layout=default"), variant("1602:9140", "Layout=inline")], {
		Layout: { type: "VARIANT", defaultValue: "default", variantOptions: ["default", "inline"] },
		"Image#1602:126": { type: "BOOLEAN", defaultValue: true },
		"Footer#1602:129": { type: "BOOLEAN", defaultValue: true },
	});

describe("component details: properties and slots reach the manifest", () => {
	it("REPORTED: Card lists its Image and Footer properties", async () => {
		const found = findManifestComponent(await manifestOf([card()]), { componentName: "Card" });
		expect(found?.isComponentSet).toBe(true);
		expect((found?.component as any).properties).toEqual([
			{ name: "Image#1602:126", type: "BOOLEAN", defaultValue: true },
			{ name: "Footer#1602:129", type: "BOOLEAN", defaultValue: true },
		]);
	});

	it("leaves VARIANT properties to variantAxes instead of listing them twice", async () => {
		const set = findManifestComponent(await manifestOf([card()]), { componentName: "Card" })?.component as any;
		expect(set.variantAxes).toEqual([{ name: "Layout", values: ["default", "inline"] }]);
		expect(set.properties.some((p: any) => p.type === "VARIANT")).toBe(false);
		expect(set.variants.map((v: any) => v.name)).toEqual(["Layout=default", "Layout=inline"]);
	});

	it("keeps a default of false or an empty string", async () => {
		const progress = component("1602:9365", "Progress", {
			"Show value#1:1": { type: "BOOLEAN", defaultValue: false },
			"Label text#1:2": { type: "TEXT", defaultValue: "" },
			"Icon#1:3": { type: "INSTANCE_SWAP", defaultValue: "9:9" },
		});
		const found = findManifestComponent(await manifestOf([progress]), { componentName: "Progress" });
		expect(found?.isComponentSet).toBe(false);
		expect((found?.component as any).properties).toEqual([
			{ name: "Show value#1:1", type: "BOOLEAN", defaultValue: false },
			{ name: "Label text#1:2", type: "TEXT", defaultValue: "" },
			{ name: "Icon#1:3", type: "INSTANCE_SWAP", defaultValue: "9:9" },
		]);
	});

	it("lists a native slot with its property and preferred components", async () => {
		const slotLayer = { id: "5:2", name: "Content", type: "SLOT", componentPropertyReferences: { slotContentId: "Content#5:1" }, limitViolations: [] };
		const panel = component(
			"5:0",
			"Panel",
			{ "Content#5:1": { type: "SLOT", description: "Anything", preferredValues: [{ type: "COMPONENT", key: "key-list" }] } },
			{ findAllWithCriteria: () => [slotLayer] },
		);
		const entry = findManifestComponent(await manifestOf([panel]), { componentName: "Panel" })?.component as any;
		expect(entry.properties).toEqual([{ name: "Content#5:1", type: "SLOT" }]);
		expect(entry.slots).toEqual([{ name: "Content", propertyName: "Content#5:1", description: "Anything", preferredValues: [{ type: "COMPONENT", key: "key-list" }] }]);
	});

	it("adds nothing to a component that has neither", async () => {
		const divider = component("7:0", "Divider", {});
		const entry = findManifestComponent(await manifestOf([divider]), { componentName: "Divider" })?.component as any;
		expect(Object.keys(entry).sort()).toEqual(["defaultSize", "description", "key", "name", "nodeId"]);
	});
});

describe("GET_LOCAL_COMPONENTS (code.js): variant axes come from the set's definitions", () => {
	it("keeps a value that contains a comma or an equals sign", async () => {
		// Splitting "Ratio=1,5x" on "," and "=" gave the axis the value "1".
		const set = componentSet("8:0", "Media", [variant("8:1", "Ratio=16:9"), variant("8:2", "Ratio=1,5x"), variant("8:3", "Ratio=a=b")], {
			Ratio: { type: "VARIANT", defaultValue: "16:9", variantOptions: ["16:9", "1,5x", "a=b"] },
		});
		const { componentSets } = await pluginComponents([set]);
		expect(componentSets[0].variantAxes).toEqual([{ name: "Ratio", values: ["16:9", "1,5x", "a=b"] }]);
	});

	it("still lists a set whose definitions cannot be read, with the axes its variant names give", async () => {
		// Figma throws on a set with conflicting variants. The set used to vanish from the list.
		const broken = componentSet("9:0", "Chip", [variant("9:1", "Tone=neutral, Size=sm"), variant("9:2", "Tone=accent, Size=sm")], () => {
			throw new Error("in get_componentPropertyDefinitions: Component set for node has existing errors");
		});
		const { componentSets } = await pluginComponents([broken, card()]);
		expect(componentSets.map((s: any) => s.name)).toEqual(["Chip", "Card"]);
		expect(componentSets[0].variantAxes).toEqual([
			{ name: "Tone", values: ["neutral", "accent"] },
			{ name: "Size", values: ["sm"] },
		]);
		expect(componentSets[0].properties).toEqual([]);
	});
});

describe("findManifestComponent", () => {
	const nodes = () => [
		card(),
		component("20:1", "Card", { "Title#20:2": { type: "TEXT", defaultValue: "Title" } }),
		component("21:1", "Button", {}),
	];

	it("a key wins over a name when both are given", async () => {
		const found = findManifestComponent(await manifestOf(nodes()), { componentKey: "key-21:1", componentName: "Card" });
		expect(found?.component.name).toBe("Button");
		expect(found?.sameName).toEqual([]);
	});

	it("a variant's key finds its set and says which variant", async () => {
		const found = findManifestComponent(await manifestOf(nodes()), { componentKey: "key-1602:9140" });
		expect(found?.component.name).toBe("Card");
		expect(found?.isComponentSet).toBe(true);
		expect(found?.matchedVariant).toEqual({ key: "key-1602:9140", nodeId: "1602:9140", name: "Layout=inline" });
	});

	it("a name several components share returns the set first and lists the others", async () => {
		const found = findManifestComponent(await manifestOf(nodes()), { componentName: "Card" });
		expect(found?.isComponentSet).toBe(true);
		expect(found?.sameName).toEqual([{ key: "key-20:1", nodeId: "20:1", type: "component" }]);
	});

	it("returns null for a name or key the file does not have", async () => {
		const manifest = await manifestOf(nodes());
		expect(findManifestComponent(manifest, { componentName: "Tooltip" })).toBeNull();
		expect(findManifestComponent(manifest, { componentKey: "nope" })).toBeNull();
	});
});

/**
 * The tool ended with "Use figma_instantiate_component with componentKey: <key>"
 * and for a set that was the SET's key, which cannot be placed, with no node id.
 * The resolve rules and the generation skill say the opposite: a variant's key
 * and node id, never the set's. Three recorded calls got the set key.
 */
describe("component details: what it tells the caller to place", () => {
	const text = () =>
		componentSet("1618:4400", "Text", [variant("1618:4499", "Size=sm, State=Hover"), variant("1618:4535", "Size=md, State=Default"), variant("1618:4560", "Size=lg, State=Default")], {
			Size: { type: "VARIANT", defaultValue: "sm", variantOptions: ["sm", "md", "lg"] },
			State: { type: "VARIANT", defaultValue: "Hover", variantOptions: ["Hover", "Default"] },
		});
	const nodes = () => [card(), text(), component("21:1", "Button", {})];

	it("for a set: its default variant's key and node id, never the set's", async () => {
		const manifest = await manifestOf(nodes());
		const out = componentInstantiation(findManifestComponent(manifest, { componentName: "Card" })!);
		expect(out).toEqual({
			key: "key-1602:9108",
			nodeId: "1602:9108",
			variant: "Layout=default",
			example: 'Use figma_instantiate_component with componentKey: "key-1602:9108" and nodeId: "1602:9108": the default variant. For another, use its key and nodeId from component.variants, never the set\'s.',
		});
		expect(JSON.stringify(out)).not.toContain("set-1602:9100");
		// the same by the set's key
		expect(componentInstantiation(findManifestComponent(manifest, { componentKey: "set-1602:9100" })!).key).toBe("key-1602:9108");
	});

	it("names the variant the resolve catalog names for the same file", async () => {
		const manifest = await manifestOf(nodes());
		for (const name of ["Card", "Text"]) {
			const entry = manifestCatalog(manifest).find((e) => e.name === name)!;
			const out = componentInstantiation(findManifestComponent(manifest, { componentName: name })!);
			expect({ name: out.variant, key: out.key, nodeId: out.nodeId }).toEqual(entry.defaultVariant);
		}
		// Not the first variant in the set: the one the catalog picks.
		expect(componentInstantiation(findManifestComponent(manifest, { componentName: "Text" })!).nodeId).toBe("1618:4535");
	});

	it("for a variant's key: that variant", async () => {
		const out = componentInstantiation(findManifestComponent(await manifestOf(nodes()), { componentKey: "key-1602:9140" })!);
		expect(out.key).toBe("key-1602:9140");
		expect(out.nodeId).toBe("1602:9140");
		expect(out.variant).toBe("Layout=inline");
		expect(out.example).toContain("the variant that key belongs to");
	});

	it("for a component that is not a set: itself, with its node id", async () => {
		const out = componentInstantiation(findManifestComponent(await manifestOf(nodes()), { componentName: "Button" })!);
		expect(out).toEqual({ key: "key-21:1", nodeId: "21:1", example: 'Use figma_instantiate_component with componentKey: "key-21:1" and nodeId: "21:1"' });
	});

	it("is what figma_get_component_details returns", () => {
		const local = readFileSync(join(__dirname, "..", "src", "local.ts"), "utf8");
		expect(local).toMatch(/instantiation: componentInstantiation\(found!\),/);
		expect(local).not.toMatch(/example: `Use figma_instantiate_component with componentKey: "\$\{component\.key\}"/);
	});
});

describe("Local Mode resolve catalog: properties are passed on", () => {
	it("names them without the #id suffix, as the plugin-built catalog does", async () => {
		const entry = manifestCatalog(await manifestOf([card()])).find((e) => e.name === "Card");
		expect(entry?.properties).toEqual([
			{ name: "Image", type: "BOOLEAN" },
			{ name: "Footer", type: "BOOLEAN" },
		]);
		expect(entry?.variantAxes).toEqual([{ name: "Layout", values: ["default", "inline"] }]);
		expect(entry?.defaultVariant).toEqual({ name: "Layout=default", key: "key-1602:9108", nodeId: "1602:9108" });
	});

	it("so a requested part is found in a property (was: never, in Local Mode)", async () => {
		const entry = manifestCatalog(await manifestOf([card()])).find((e) => e.name === "Card")!;
		expect(checkParts(["image", "footer"], entry)).toEqual([
			{ part: "image", status: "present", foundIn: 'property "Image" (BOOLEAN)' },
			{ part: "footer", status: "present", foundIn: 'property "Footer" (BOOLEAN)' },
		]);
	});

	it("an entry with no properties has no properties key", async () => {
		const entry = manifestCatalog(await manifestOf([component("7:0", "Divider", {})])).find((e) => e.name === "Divider")!;
		expect("properties" in entry).toBe(false);
	});
});
