/**
 * figma_get_design_system_summary on a library with 62 component sets on 53
 * pages and local text styles: it listed only 15 "categories" and reported 0
 * typography tokens, so the agent had to walk the file for the real inventory.
 *
 * - Categories were cut to the first 15 without saying so; with flat component
 *   names every component is its own category, so most of the library vanished.
 * - Typography was never loaded: text styles weren't read, and the variables
 *   that drive type were counted as spacing.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { SANDBOX_REJECTED_SOURCE } from "../src/core/html-import/sandbox-source";
import {
	LOCAL_STYLES_SCRIPT,
	addStyleTokens,
	addVariablesToManifest,
	buildDesignSystemSummary,
	createEmptyManifest,
	finalizeManifestSummary,
	getComponentInventory,
	getTokenSummary,
	getTokenValues,
	tokenValuesHint,
	isTypographyVariable,
	loadStyleTokens,
	numberKind,
} from "../src/core/design-system-manifest";

const SETS = [
	"Accordion", "Alert Dialog", "Avatar", "Avatar Group", "Badge", "Breadcrumbs", "Button Group", "Button Group Item", "Callout", "Card",
	"Checkbox", "Checkbox Group", "Chip", "Code", "Collapsible", "Combobox", "Context Menu", "Dek", "Dialog", "Drawer", "Empty State",
	"Field", "Fieldset", "Heading", "Image", "Kbd", "Kicker", "Link", "List", "List Item", "Menu", "Menu Item", "Menubar", "NavigationMenu",
	"NavigationMenu Link", "NavigationMenu Trigger", "Number Input", "Pagination", "Popover", "Progress", "Radio", "Radio Group", "Select",
	"Separator", "Skeleton", "Slider", "Switch", "Tabs", "Text", "Text Area", "Text Input", "Toast", "Toast Group", "Toggle", "Toggle Group",
	"Tooltip", ".Button", ".Button sm", ".Button icon", ".Chip", ".Menu Item", ".Tab",
];
const STANDALONE = ["Button", "Icon/Check", "Icon/Plus", "Icon/Minus", "Icon/Close", "Icon/Message", "Icon/ChevronRight", "Icon/MoreHorizontal"];

function library() {
	const m = createEmptyManifest("FILE");
	for (const name of SETS) m.componentSets[`set-${name}`] = { key: `set-${name}`, nodeId: `1:${name.length}`, name, variants: [], variantAxes: [] };
	for (const name of STANDALONE) m.components[`c-${name}`] = { key: `c-${name}`, nodeId: `2:${name.length}`, name };
	return m;
}
const textStyles = ["display/lg", "display/md", "heading/lg/bold", "heading/lg/regular", "heading/md/bold", "body/md/regular", "body/md/semibold", "body/sm/regular"].map(
	(n, i) => ({ id: `S:${i},`, name: `typography/${n}`, fontFamily: "Inter", fontStyle: n.endsWith("bold") ? "Bold" : "Regular", fontSize: 14 + i }),
);

describe("component inventory", () => {
	it("has 62 sets like the reported library", () => {
		expect(SETS).toHaveLength(62);
	});

	it("lists every usable component, not the first 15", () => {
		const s = buildDesignSystemSummary(library());
		// 56 public sets + Button + the 7 icons.
		expect(s.components.names).toHaveLength(64);
		expect(s.components.listed).toBe(64);
		expect(s.components.more).toBeUndefined();
		for (const name of ["Accordion", "Dek", "Kbd", "Text Area", "Toggle Group", "Tooltip", "Button", "Icon/Check"]) expect(s.components.names).toContain(name);
	});

	it("counts private components instead of listing or silently dropping them", () => {
		const s = buildDesignSystemSummary(library());
		expect(s.components.hidden).toBe(6);
		expect(s.components.names.some((n) => n.startsWith("."))).toBe(false);
	});

	it("reports how many categories there are, and lists them all when folders carry information", () => {
		const s = buildDesignSystemSummary(library());
		// 56 flat sets + Button + "Icon" + the private sets' own names.
		expect(s.categoriesTotal).toBe(64);
		expect(s.categories).toHaveLength(40);
		expect(s.categories![0]).toEqual({ name: "Icon", componentCount: 7, componentSetCount: 0 });
		expect(s.categoriesNote).toMatch(/40 largest of 64 categories; components\.names lists every component/);
	});

	it("leaves categories out when every component would be its own category", () => {
		const m = createEmptyManifest("FILE");
		for (const name of SETS.slice(0, 30)) m.componentSets[name] = { key: name, nodeId: "1:1", name, variants: [], variantAxes: [] };
		const s = buildDesignSystemSummary(m);
		expect(s.categories).toBeUndefined();
		expect(s.categoriesTotal).toBe(30);
		expect(s.categoriesNote).toMatch(/no folders/);
		expect(s.components.names).toHaveLength(30);
	});

	it("collapses a big folder to one line and still counts its members", () => {
		const m = library();
		for (let i = 0; i < 300; i++) m.components[`ic-${i}`] = { key: `ic-${i}`, nodeId: `9:${i}`, name: `Icons/Glyph ${i}` };
		const inv = getComponentInventory(m);
		expect(inv.names).toContain("Icons/… (300)");
		expect(inv.names.filter((n) => n.startsWith("Icons/"))).toHaveLength(1);
		expect(inv.listed).toBe(364);
	});

	it("says how many it couldn't list when there are too many", () => {
		const m = createEmptyManifest("FILE");
		for (let i = 0; i < 500; i++) m.components[`c-${i}`] = { key: `c-${i}`, nodeId: `9:${i}`, name: `Widget ${String(i).padStart(3, "0")}` };
		const inv = getComponentInventory(m);
		expect(inv.names).toHaveLength(150);
		expect(inv).toMatchObject({ listed: 150, more: 350, hidden: 0 });
	});
});

describe("typography and effects", () => {
	it("counts the file's text styles as typography tokens (was always 0)", () => {
		const m = library();
		addStyleTokens(m, { text: textStyles, effect: [{ id: "E:1,", name: "elevation/sm", effects: [{ type: "DROP_SHADOW" }] }] });
		finalizeManifestSummary(m);
		const t = getTokenSummary(m);
		expect(t.typography).toEqual({
			count: 8,
			groups: ["typography/display", "typography/heading", "typography/body"],
			textStyles: 8,
			variables: 0,
		});
		expect(t.effects.count).toBe(1);
		expect(m.tokens.typography["typography/heading/lg/bold"]).toMatchObject({ fontFamily: "Inter", fontStyle: "Bold", styleId: "S:2," });
		expect(m.summary.typographyScale).toHaveLength(8);
		expect(m.summary.totalTokens).toBe(9);
		expect(m.summary.componentCategories).toContain("Dek");
	});

	it("tells a typography variable from a spacing one, by scope and then by name", () => {
		expect(isTypographyVariable({ name: "size/md", scopes: ["FONT_SIZE"] })).toBe(true);
		expect(isTypographyVariable({ name: "weight/bold", scopes: ["FONT_WEIGHT", "FONT_STYLE"] })).toBe(true);
		expect(isTypographyVariable({ name: "font/size/md", scopes: ["GAP"] })).toBe(false); // scoped to spacing
		expect(isTypographyVariable({ name: "hypertoken/typography/body/md/font-size", scopes: ["ALL_SCOPES"] })).toBe(true);
		expect(isTypographyVariable({ name: "semantic/typography/line-height/tight" })).toBe(true);
		expect(isTypographyVariable({ name: "semantic/space/md", scopes: ["ALL_SCOPES"] })).toBe(false);
		expect(isTypographyVariable({ name: "semantic/border/radius/control" })).toBe(false);
		expect(isTypographyVariable({ name: "size/text-input/height", scopes: [] })).toBe(false);
	});

	it("adds typography variables to the typography count", () => {
		const m = library();
		addStyleTokens(m, { text: textStyles });
		m.tokens.other["typography/body/md/font-size"] = { name: "typography/body/md/font-size", type: "typography", value: 16 };
		m.tokens.other["typography/body/md/font-weight"] = { name: "typography/body/md/font-weight", type: "typography", value: 400 };
		expect(getTokenSummary(m).typography).toMatchObject({ count: 10, textStyles: 8, variables: 2 });
	});

	it("reads styles through the bridge's code execution and unwraps its envelope", async () => {
		const m = library();
		const calls: string[] = [];
		const connector = {
			executeCodeViaUI: async (code: string) => {
				calls.push(code);
				return { success: true, result: { text: textStyles, effect: [] } };
			},
		};
		expect(await loadStyleTokens(connector, m)).toBeNull();
		expect(calls[0]).toContain("getLocalTextStylesAsync");
		expect(calls[0]).toContain("getLocalEffectStylesAsync");
		expect(Object.keys(m.tokens.typography)).toHaveLength(8);
	});

	it("sends a script Figma's sandbox accepts", () => {
		expect(SANDBOX_REJECTED_SOURCE.test(LOCAL_STYLES_SCRIPT)).toBe(false);
	});

	it("reports a styles failure instead of passing off 0 as the count", async () => {
		const m = library();
		expect(await loadStyleTokens({ executeCodeViaUI: async () => ({ success: false, error: "plugin busy" }) }, m)).toBe("plugin busy");
		expect(
			await loadStyleTokens(
				{
					executeCodeViaUI: async () => {
						throw new Error("timed out");
					},
				},
				m,
			),
		).toBe("timed out");
	});
});

describe("src/local.ts wiring", () => {
	const src = readFileSync(join(__dirname, "..", "src", "local.ts"), "utf-8");

	it("no longer cuts the categories to 15", () => {
		expect(src).not.toMatch(/categories\.slice\(0, 15\)/);
		// Cached and fresh responses both go through the same builder.
		expect((src.match(/\.\.\.buildDesignSystemSummary\(/g) || []).length).toBe(2);
	});

	it("loads styles and classifies typography variables in both manifest builders", () => {
		expect(src).not.toMatch(/typographyScale: \[\]/);
		expect((src.match(/await loadStyleTokens\(connector, manifest\)/g) || []).length).toBe(2);
		// The classification is in addVariablesToManifest, which both builders call.
		expect((src.match(/addVariablesToManifest\(manifest, /g) || []).length).toBe(2);
		expect((src.match(/finalizeManifestSummary\(manifest\)/g) || []).length).toBe(2);
		const m = createEmptyManifest("FILE");
		addVariablesToManifest(m, {
			variableCollections: [{ id: "C", name: "Type", defaultModeId: "m", modes: [{ modeId: "m", name: "Default" }] }],
			variables: [{ id: "V:1", name: "size/md", resolvedType: "FLOAT", variableCollectionId: "C", valuesByMode: { m: 16 }, scopes: ["FONT_SIZE"] }],
		});
		expect(m.tokens.other["size/md"]).toEqual({ name: "size/md", type: "typography", value: 16, variableId: "V:1" });
		expect(m.tokens.spacing).toEqual({});
	});
});

/**
 * One variable name in two collections (a library with "semantic/color/background/weak"
 * in both its colour-scheme and its contrast collection). The token maps were keyed
 * by name, so the second overwrote the first: one value for two tokens, counts one short.
 */
describe("variables that share a name across collections", () => {
	const rgb = (r: number, g: number, b: number) => ({ r, g, b, a: 1 });
	const data = () => ({
		variableCollections: [
			{ id: "C:scheme", name: "Color Scheme", defaultModeId: "m1", modes: [{ modeId: "m1", name: "Light" }, { modeId: "m2", name: "Dark" }] },
			{ id: "C:contrast", name: "Contrast", defaultModeId: "k1", modes: [{ modeId: "k1", name: "Default" }] },
			{ id: "C:space", name: "Spacing", defaultModeId: "s1", modes: [{ modeId: "s1", name: "Default" }] },
			{ id: "C:radius", name: "Radius", defaultModeId: "r1", modes: [{ modeId: "r1", name: "Default" }] },
		],
		variables: [
			{ id: "V:1", name: "semantic/color/background/weak", resolvedType: "COLOR", variableCollectionId: "C:scheme", valuesByMode: { m1: rgb(1, 1, 1), m2: rgb(0, 0, 0) }, scopes: ["FRAME_FILL"] },
			{ id: "V:2", name: "semantic/color/background/weak", resolvedType: "COLOR", variableCollectionId: "C:contrast", valuesByMode: { k1: rgb(1, 0, 0) }, scopes: ["FRAME_FILL"] },
			{ id: "V:3", name: "semantic/color/border", resolvedType: "COLOR", variableCollectionId: "C:scheme", valuesByMode: { m1: rgb(0, 0, 1), m2: rgb(0, 0, 1) } },
			{ id: "V:4", name: "Primitive/2x", resolvedType: "FLOAT", variableCollectionId: "C:space", valuesByMode: { s1: 8 }, scopes: ["GAP"] },
			{ id: "V:5", name: "Primitive/2x", resolvedType: "FLOAT", variableCollectionId: "C:radius", valuesByMode: { r1: 4 }, scopes: ["GAP"] },
		],
	});

	it("keeps both, named Collection/name; a name used once stays as it is", () => {
		const m = createEmptyManifest("FILE");
		addVariablesToManifest(m, data());
		expect(Object.keys(m.tokens.colors)).toEqual(["Color Scheme/semantic/color/background/weak", "Contrast/semantic/color/background/weak", "semantic/color/border"]);
		expect(m.tokens.colors["Color Scheme/semantic/color/background/weak"]).toMatchObject({ value: "#FFFFFF", variableId: "V:1", collection: "Color Scheme" });
		expect(m.tokens.colors["Contrast/semantic/color/background/weak"]).toMatchObject({ value: "#FF0000", variableId: "V:2", collection: "Contrast" });
		expect(m.tokens.colors["semantic/color/border"].collection).toBeUndefined();
		expect(m.tokens.spacing["Spacing/Primitive/2x"]).toMatchObject({ value: 8, variableId: "V:4" });
		expect(m.tokens.spacing["Radius/Primitive/2x"]).toMatchObject({ value: 4, variableId: "V:5" });
		const t = getTokenSummary(m);
		expect(t.colors).toEqual({ count: 3, groups: ["semantic"] });
		expect(t.spacing.count).toBe(2);
		expect(m.collections.map((c) => c.name)).toEqual(["Color Scheme", "Contrast", "Spacing", "Radius"]);
	});

	it("returns both for a filter on the bare name (live at 24c7504: one entry, #FAFAFA)", () => {
		const m = createEmptyManifest("FILE");
		addVariablesToManifest(m, data());
		// figma_get_token_values({ type: "colors", filter: "semantic/color/background/weak" })
		expect(getTokenValues(m, { type: "colors", filter: "semantic/color/background/weak" })).toEqual({
			colors: {
				"Color Scheme/semantic/color/background/weak": { value: "#FFFFFF", scopes: ["FRAME_FILL"] },
				"Contrast/semantic/color/background/weak": { value: "#FF0000", scopes: ["FRAME_FILL"] },
			},
		});
	});

	it("tells apart two variables when their collections share a name too", () => {
		const d = data();
		d.variableCollections[1].name = "Color Scheme";
		const m = createEmptyManifest("FILE");
		addVariablesToManifest(m, d);
		expect(Object.keys(m.tokens.colors)).toEqual(["Color Scheme/semantic/color/background/weak", "Color Scheme/semantic/color/background/weak (V:2)", "semantic/color/border"]);
	});

	it("keeps two styles that share a name", () => {
		const m = createEmptyManifest("FILE");
		addStyleTokens(m, {
			text: [
				{ id: "S:1,", name: "Body", fontFamily: "Inter", fontSize: 14 },
				{ id: "S:2,", name: "Body", fontFamily: "Inter", fontSize: 16 },
			],
			effect: [
				{ id: "E:1,", name: "Shadow", effects: [{ type: "DROP_SHADOW" }] },
				{ id: "E:2,", name: "Shadow", effects: [{ type: "INNER_SHADOW" }] },
			],
		});
		expect(Object.keys(m.tokens.typography)).toEqual(["Body", "Body (S:2,)"]);
		expect(m.tokens.typography["Body (S:2,)"]).toMatchObject({ name: "Body", fontSize: 16, styleId: "S:2," });
		expect(Object.keys(m.tokens.effects)).toEqual(["Shadow", "Shadow (E:2,)"]);
		expect(getTokenSummary(m).typography.textStyles).toBe(2);
	});

	it("is what both loaders in src/local.ts use", () => {
		const src = readFileSync(join(__dirname, "..", "src", "local.ts"), "utf-8");
		expect((src.match(/addVariablesToManifest\(manifest, unwrapBridgeVariables\(await connector\.getVariables\(fileKey\)\)\)/g) || []).length).toBe(2);
		expect(src).not.toMatch(/manifest\.tokens\.(colors|spacing|other)\[/);
	});
});


/**
 * On a real library the summary said spacing: 463 tokens, scale -360, -270, -180…:
 * every number variable that wasn't typography counted as spacing, rotation
 * angles and multipliers included. And a number that is an alias (most semantic
 * tokens) was stored as 0.
 */
describe("number variables: what they are for, and their values", () => {
	const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });
	const data = () => ({
		variableCollections: [
			{ id: "C:prim", name: "Tier 1 | Primitives", defaultModeId: "p", modes: [{ modeId: "p", name: "Default" }] },
			{ id: "C:sem", name: "Tier 2 | Semantic", defaultModeId: "s", modes: [{ modeId: "s", name: "Default" }] },
		],
		variables: [
			{ id: "P:1", name: "primitive/number/8", resolvedType: "FLOAT", variableCollectionId: "C:prim", valuesByMode: { p: 8 }, scopes: [] },
			{ id: "P:2", name: "primitive/number/16", resolvedType: "FLOAT", variableCollectionId: "C:prim", valuesByMode: { p: 16 }, scopes: [] },
			{ id: "P:3", name: "primitive/angle/-90", resolvedType: "FLOAT", variableCollectionId: "C:prim", valuesByMode: { p: -90 }, scopes: ["ALL_SCOPES"] },
			{ id: "P:4", name: "primitive/multiplier/0.9", resolvedType: "FLOAT", variableCollectionId: "C:prim", valuesByMode: { p: 0.9 }, scopes: ["ALL_SCOPES"] },
			{ id: "P:5", name: "primitive/color/grey", resolvedType: "COLOR", variableCollectionId: "C:prim", valuesByMode: { p: { r: 0.5, g: 0.5, b: 0.5, a: 1 } } },
			{ id: "S:1", name: "semantic/space/sm", resolvedType: "FLOAT", variableCollectionId: "C:sem", valuesByMode: { s: alias("P:1") }, scopes: ["GAP"] },
			{ id: "S:2", name: "semantic/space/md", resolvedType: "FLOAT", variableCollectionId: "C:sem", valuesByMode: { s: alias("P:2") }, scopes: ["ALL_SCOPES"] },
			{ id: "S:3", name: "semantic/border/radius/md", resolvedType: "FLOAT", variableCollectionId: "C:sem", valuesByMode: { s: alias("P:1") }, scopes: ["CORNER_RADIUS"] },
			{ id: "S:4", name: "semantic/border/width/md", resolvedType: "FLOAT", variableCollectionId: "C:sem", valuesByMode: { s: 2 }, scopes: ["STROKE_FLOAT"] },
			{ id: "S:5", name: "semantic/size/icon/md", resolvedType: "FLOAT", variableCollectionId: "C:sem", valuesByMode: { s: alias("P:2") }, scopes: ["WIDTH_HEIGHT"] },
			{ id: "S:6", name: "semantic/size/breakpoint/lg", resolvedType: "FLOAT", variableCollectionId: "C:sem", valuesByMode: { s: 1024 }, scopes: [] },
			{ id: "S:7", name: "semantic/space/library", resolvedType: "FLOAT", variableCollectionId: "C:sem", valuesByMode: { s: alias("VariableID:remote/1:2") }, scopes: ["GAP"] },
			{ id: "S:8", name: "semantic/font/size/md", resolvedType: "FLOAT", variableCollectionId: "C:sem", valuesByMode: { s: alias("P:2") }, scopes: ["FONT_SIZE"] },
			{ id: "S:9", name: "semantic/color/text", resolvedType: "COLOR", variableCollectionId: "C:sem", valuesByMode: { s: alias("P:5") } },
			{ id: "S:10", name: "semantic/color/brand", resolvedType: "COLOR", variableCollectionId: "C:sem", valuesByMode: { s: alias("VariableID:remote/9:9") } },
		],
	});
	const manifest = () => {
		const m = createEmptyManifest("FILE");
		addVariablesToManifest(m, data());
		return m;
	};

	it("reads the kind from the scopes, then the name, then the collection's name", () => {
		expect(numberKind({ name: "anything", scopes: ["GAP"] })).toBe("spacing");
		expect(numberKind({ name: "anything", scopes: ["CORNER_RADIUS"] })).toBe("radius");
		expect(numberKind({ name: "anything", scopes: ["STROKE_FLOAT"] })).toBe("borderWidth");
		expect(numberKind({ name: "anything", scopes: ["WIDTH_HEIGHT"] })).toBe("size");
		expect(numberKind({ name: "anything", scopes: ["OPACITY"] })).toBe("opacity");
		expect(numberKind({ name: "anything", scopes: ["EFFECT_FLOAT"] })).toBe("effect");
		// Several scopes: the name picks among them, else the first.
		expect(numberKind({ name: "size/md", scopes: ["GAP", "WIDTH_HEIGHT"] })).toBe("size");
		expect(numberKind({ name: "4", scopes: ["GAP", "WIDTH_HEIGHT"] })).toBe("spacing");
		// No specific scope: the name.
		expect(numberKind({ name: "semantic/space/6xl", scopes: ["ALL_SCOPES"] })).toBe("spacing");
		expect(numberKind({ name: "layout/gutter" })).toBe("spacing");
		expect(numberKind({ name: "paddingLg", scopes: [] })).toBe("spacing");
		expect(numberKind({ name: "semantic/border/width/md", scopes: ["ALL_SCOPES"] })).toBe("borderWidth");
		expect(numberKind({ name: "semantic/border/radius/md" })).toBe("radius");
		expect(numberKind({ name: "semantic/size/breakpoint/lg", scopes: [] })).toBe("size");
		expect(numberKind({ name: "overlay/opacity/50" })).toBe("opacity");
		// Then the collection: a "Spacing" collection of "4", "8", "16".
		expect(numberKind({ name: "8" }, "Spacing")).toBe("spacing");
		expect(numberKind({ name: "Primitive/2x" }, "Radius")).toBe("radius");
		// Nothing says: a number.
		expect(numberKind({ name: "primitive/angle/-90", scopes: ["ALL_SCOPES"] }, "Tier 1 | Primitives")).toBe("number");
		expect(numberKind({ name: "primitive/multiplier/0.9" })).toBe("number");
	});

	it("counts as spacing only what is spacing, and names the other kinds", () => {
		const t = getTokenSummary(manifest());
		// Was count 10 with a scale starting at -90.
		expect(t.spacing).toEqual({ count: 3, scale: [8, 16] });
		expect(t.otherNumbers).toEqual({ number: 4, radius: 1, borderWidth: 1, size: 2 });
		expect(t.typography.variables).toBe(1);
		const m = manifest();
		finalizeManifestSummary(m);
		expect(m.summary.spacingScale).toEqual([8, 16]);
		expect(m.summary.totalTokens).toBe(15);
		// No other numbers: no key.
		expect(getTokenSummary(createEmptyManifest("FILE")).otherNumbers).toBeUndefined();
	});

	it("stores the value an alias leads to, and null when it leads out of the file", () => {
		const m = manifest();
		// Each of these was 0.
		expect(m.tokens.spacing["semantic/space/sm"].value).toBe(8);
		expect(m.tokens.spacing["semantic/space/md"].value).toBe(16);
		expect(m.tokens.other["semantic/border/radius/md"]).toMatchObject({ type: "radius", value: 8 });
		expect(m.tokens.other["semantic/size/icon/md"]).toMatchObject({ type: "size", value: 16 });
		// Was the alias object itself.
		expect(m.tokens.other["semantic/font/size/md"]).toMatchObject({ type: "typography", value: 16 });
		expect(m.tokens.colors["semantic/color/text"].value).toBe("#808080");
		// The target is a library variable this file doesn't hold: unknown, not 0 and not black.
		expect(m.tokens.spacing["semantic/space/library"].value).toBeNull();
		expect(m.tokens.colors["semantic/color/brand"].value).toBeNull();
	});

	it("lists spacing as spacing and the other numbers beside it, with their kind", () => {
		const m = manifest();
		const spacing = getTokenValues(m, { type: "spacing" });
		expect(spacing).toEqual({
			spacing: { "semantic/space/sm": { value: 8 }, "semantic/space/md": { value: 16 }, "semantic/space/library": { value: null } },
			numbers: {
				"primitive/number/8": { value: 8, kind: "number" },
				"primitive/number/16": { value: 16, kind: "number" },
				"primitive/angle/-90": { value: -90, kind: "number" },
				"primitive/multiplier/0.9": { value: 0.9, kind: "number" },
				"semantic/border/radius/md": { value: 8, kind: "radius" },
				"semantic/border/width/md": { value: 2, kind: "borderWidth" },
				"semantic/size/icon/md": { value: 16, kind: "size" },
				"semantic/size/breakpoint/lg": { value: 1024, kind: "size" },
			},
		});
		// figma_get_token_values({ type: "spacing", filter: "semantic/space/md" }): live at 24c7504 this was { value: 0 }.
		expect(getTokenValues(m, { type: "spacing", filter: "semantic/space/md" })).toEqual({ spacing: { "semantic/space/md": { value: 16 } } });
		// A radius is still found where it was looked for.
		expect(getTokenValues(m, { type: "spacing", filter: "radius" })).toEqual({ spacing: {}, numbers: { "semantic/border/radius/md": { value: 8, kind: "radius" } } });
		expect(getTokenValues(m, { type: "typography" })).toEqual({ typography: { "semantic/font/size/md": { value: 16 } } });
		expect(Object.keys(getTokenValues(m))).toEqual(["colors", "spacing", "numbers", "typography"]);
		expect(getTokenValues(m, { type: "colors", filter: "TEXT" })).toEqual({ colors: { "semantic/color/text": { value: "#808080", scopes: undefined } } });
		expect(Object.keys(getTokenValues(m, { type: "spacing", limit: 2 }).numbers)).toHaveLength(2);
	});

	it("is what figma_get_token_values returns", () => {
		const src = readFileSync(join(__dirname, "..", "src", "local.ts"), "utf-8");
		expect(src).toMatch(/const result = getTokenValues\(cacheEntry\.manifest, \{ type, filter, limit \}\);/);
		expect(src).toMatch(/hint: tokenValuesHint\(result\),/);
	});

	it("tells the caller what a null is, in the hint that says to use the values", () => {
		const m = manifest();
		const use = "Use these exact token names and values when generating designs.";
		// Nothing unknown among these: the hint is as it was.
		expect(tokenValuesHint(getTokenValues(m, { type: "spacing", filter: "semantic/space/md" }))).toBe(use);
		expect(tokenValuesHint(getTokenValues(m, { type: "typography" }))).toBe(use);
		// semantic/space/library and semantic/color/brand alias a library's variable.
		for (const type of ["spacing", "colors", "all"] as const) {
			expect(tokenValuesHint(getTokenValues(m, { type }))).toBe(`${use} A null value is an alias to a variable this file doesn't hold (a library's): bind that token by name, don't type a value for it.`);
		}
	});
});

/**
 * The summary listed collection names without their modes. A component can
 * depend on one: a card built in the default "Appearance" mode had no border
 * or padding, and each builder had to list the modes with a script of its own.
 */
describe("collection modes in the token summary", () => {
	it("names the modes of every collection that has more than one, the default first", () => {
		const m = createEmptyManifest("FILE");
		addVariablesToManifest(m, {
			variableCollections: [
				{ id: "C:1", name: "Tier 1 | Primitives", defaultModeId: "a", modes: [{ modeId: "a", name: "Default" }] },
				{ id: "C:2", name: "Tier 2 | Color Scheme", defaultModeId: "l", modes: [{ modeId: "l", name: "Light" }, { modeId: "d", name: "Dark" }, { modeId: "x", name: "Accent" }] },
				{ id: "C:3", name: "Tier 3 | Appearance", defaultModeId: "s", modes: [{ modeId: "o", name: "Outlined" }, { modeId: "s", name: "Default" }, { modeId: "e", name: "Elevated" }] },
				{ id: "C:4", name: "Tier 3 | Appearance", defaultModeId: "p", modes: [{ modeId: "p", name: "On" }, { modeId: "q", name: "Off" }] },
			],
			variables: [],
		});
		const t = getTokenSummary(m);
		expect(t.collections).toEqual(["Tier 1 | Primitives", "Tier 2 | Color Scheme", "Tier 3 | Appearance", "Tier 3 | Appearance"]);
		expect(t.collectionModes).toEqual({
			"Tier 2 | Color Scheme": ["Light", "Dark", "Accent"],
			"Tier 3 | Appearance": ["Default", "Outlined", "Elevated"],
			"Tier 3 | Appearance (C:4)": ["On", "Off"],
		});
		expect(buildDesignSystemSummary(m).tokens.collectionModes).toEqual(t.collectionModes);
	});

	it("says nothing when no collection has a second mode", () => {
		const m = createEmptyManifest("FILE");
		addVariablesToManifest(m, { variableCollections: [{ id: "C:1", name: "Tokens", defaultModeId: "a", modes: [{ modeId: "a", name: "Mode 1" }] }], variables: [] });
		expect(getTokenSummary(m).collectionModes).toBeUndefined();
		expect(getTokenSummary(m).collections).toEqual(["Tokens"]);
	});
});
