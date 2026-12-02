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
	buildDesignSystemSummary,
	createEmptyManifest,
	finalizeManifestSummary,
	getComponentInventory,
	getTokenSummary,
	isTypographyVariable,
	loadStyleTokens,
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
		expect((src.match(/isTypographyVariable\(variable\)/g) || []).length).toBe(2);
		expect((src.match(/finalizeManifestSummary\(manifest\)/g) || []).length).toBe(2);
	});
});
