/**
 * figma_resolve_components: plain-language needs the library covers.
 *
 * On three screen builds the tool returned "ask-user" or a gap for things the
 * library plainly has (11 of 22 needs "ask-user" plus 4 false gaps on one
 * screen): "product name heading", "standfirst paragraph", "text area field",
 * "keyboard hint", "three-way toggle", "caption", "large statistic".
 *
 * Cause: every word of a need counted against the match, so one describing
 * word ("invite button") halved a perfect score, and two made it a gap. Role
 * words (standfirst, caption, keyboard shortcut) had no synonyms, and text
 * content (a statistic, a product name) had nowhere to go.
 *
 * The catalog below has the component names of the library in that test.
 */
import { registerAdherenceTools } from "../src/core/adherence-tools";
import { auditCode } from "../src/core/adherence/code-audit";
import { type CatalogEntry, pairLibraries, resolveNeeds, tokenize } from "../src/core/adherence/matching";

const NAMES = [
	"Avatar", "Badge", "Button", "Checkbox", "Chip", "Code", "Combobox", "Dek", "Heading", "Image", "Kbd", "Kicker", "Link",
	"Number Input", "Progress", "Radio", "Select", "Separator", "Skeleton", "Slider", "Switch", "Text", "Text Area", "Text Input",
	"Toggle", "Accordion", "Avatar Group", "Breadcrumbs", "Button Group", "Button Group Item", "Callout", "Checkbox Group",
	"Collapsible", "Context Menu", "Empty State", "Field", "Fieldset", "List", "List Item", "Menu", "Menu Item", "Menubar",
	"NavigationMenu", "NavigationMenu Link", "NavigationMenu Trigger", "Pagination", "Popover", "Radio Group", "Tabs", "Toast",
	"Tooltip", "Toggle Group", "Card", "Alert Dialog", "Dialog", "Drawer", "Toast Group", ".Button", ".Button sm", ".Chip",
];
const ICONS = ["Icon/Check", "Icon/Plus", "Icon/Message", "Icon/Close", "Icon/MoreHorizontal", "Icon/ChevronRight"];
const catalog: CatalogEntry[] = [
	...NAMES.map((name): CatalogEntry => ({ name, key: `k-${name}`, nodeId: `n-${name}`, type: "COMPONENT_SET", source: "local" })),
	...ICONS.map((name): CatalogEntry => ({ name, key: `k-${name}`, type: "COMPONENT", source: "local", iconLike: true })),
];
const one = (need: string, cat: CatalogEntry[] = catalog) => resolveNeeds([need], cat)[0];
const verdict = (need: string, cat: CatalogEntry[] = catalog) => {
	const r = one(need, cat);
	return r.status === "matched" ? `matched: ${r.component!.name}` : `${r.status}: ${r.candidates.map((c) => c.name).join(", ")}`;
};

describe("needs the library covers", () => {
	it("resolves the needs from the test that came back as gaps or ask-user", () => {
		expect(verdict("product name heading")).toBe("matched: Heading");
		expect(verdict("standfirst paragraph")).toBe("matched: Dek");
		expect(verdict("text area field")).toBe("matched: Text Area");
		expect(verdict("keyboard hint")).toBe("matched: Kbd");
		expect(verdict("three-way toggle")).toBe("matched: Toggle");
		expect(verdict("caption")).toBe("matched: Text");
		expect(verdict("body text")).toBe("matched: Text");
		expect(verdict("card with footer")).toBe("matched: Card");
	});

	it("offers the alternatives a describing word may have meant", () => {
		expect(one("three-way toggle").alsoConsider).toEqual(["Toggle Group", "Switch"]);
		// The Field that can wrap the text area.
		expect(one("text area field").alsoConsider).toEqual(["Field"]);
		// Nothing was set aside: no list.
		expect(one("button").alsoConsider).toBeUndefined();
	});

	it("doesn't let a word that says what it's for count against the match", () => {
		for (const [need, component] of [
			["invite button", "Button"],
			["danger zone button", "Button"],
			["user avatar", "Avatar"],
			["status badge", "Badge"],
			["role select", "Select"],
			["plan card", "Card"],
			["page heading", "Heading"],
			["section title", "Heading"],
			["bio text area", "Text Area"],
			["name text input", "Text Input"],
			["storage progress bar", "Progress"],
			["connected apps list", "List"],
			["member list item", "List Item"],
			["more actions menu", "Menu"],
			["hero image", "Image"],
			["api key code", "Code"],
			["collapsible section", "Collapsible"],
			["keyboard shortcut", "Kbd"],
			["footer links", "Link"],
			["header avatar", "Avatar"],
		]) {
			expect(`${need} → ${verdict(need)}`).toBe(`${need} → matched: ${component}`);
		}
	});

	it("reports which words the match rests on", () => {
		expect(one("danger zone button").component!.matchedOn).toEqual(["button"]);
	});

	it("reads the last UI word as what the thing is, and a longer component name as the better fit", () => {
		expect(verdict("theme toggle group")).toBe("matched: Toggle Group");
		expect(verdict("checkbox group")).toBe("matched: Checkbox Group");
		expect(verdict("avatar group")).toBe("matched: Avatar Group");
		expect(verdict("navigation menu")).toBe("matched: NavigationMenu");
		expect(verdict("top navigation")).toBe("matched: NavigationMenu"); // its Link / Trigger parts aren't rivals
		expect(verdict("toast notification")).toBe("matched: Toast");
		// No "Chip Group" in the system: a group of chips is chips.
		expect(verdict("chip group")).toBe("matched: Chip");
		expect(verdict("role select field")).toBe("matched: Select");
	});
});

describe("still a question, or still a gap", () => {
	it("keeps a second UI word that qualifies the kind as a question", () => {
		// A star rating input is not a text input; an icon button may not be the Button.
		expect(verdict("star rating input")).toBe("possible: Text Input, Field, Number Input");
		expect(verdict("date input")).toBe("possible: Text Input, Field, Number Input");
		expect(verdict("icon button")).toMatch(/^possible: Button/);
		expect(verdict("card title")).toBe("possible: Heading, Card");
		expect(verdict("notification settings fieldset")).toMatch(/^possible: Fieldset, Toast/);
	});

	it("keeps real gaps as gaps", () => {
		for (const need of ["date picker", "data table", "sidebar", "logo", "rating stars", "video player", "stepper"]) {
			expect(`${need}: ${one(need).status}`).toBe(`${need}: gap`);
		}
	});

	it("still picks the icon that was asked for", () => {
		expect(verdict("plus icon")).toBe("matched: Icon/Plus");
		expect(verdict("close icon")).toBe("matched: Icon/Close");
		// An icon named "Message" doesn't make "message" a kind of UI.
		expect(verdict("message list")).toBe("matched: List");
	});

	it("flags a real tie between two components for the same word", () => {
		expect(verdict("dropdown field")).toBe("possible: Combobox, Select");
		expect(verdict("status tag")).toBe("possible: Badge, Chip");
	});
});

describe("wider readings (only ever \"possible\")", () => {
	it("offers the text components for text content that has no component of its own", () => {
		const stat = one("large statistic");
		expect(stat).toMatchObject({ status: "possible", via: "text-content" });
		expect(stat.candidates.map((c) => c.name)).toEqual(["Heading", "Text", "Dek"]);
		expect(one("product name").candidates.map((c) => c.name)).toEqual(["Heading", "Text", "Dek"]);
		expect(one("customer quote").candidates.map((c) => c.name)).toEqual(["Text", "Dek", "Heading"]);
		expect(one("page description")).toMatchObject({ status: "possible", via: "text-content" });
	});

	it("lets a description vouch for a text component", () => {
		const withDocs = catalog.map((c) => (c.name === "Kicker" ? { ...c, description: "A short statistic or label set above a heading." } : c));
		const r = one("statistic", withDocs);
		expect(r).toMatchObject({ status: "possible", via: "text-content" });
		expect(r.candidates[0]).toMatchObject({ name: "Kicker", matchedOn: ["statistic"], score: 0.6 });
	});

	it("offers a general input for a search field the system doesn't have", () => {
		const r = one("search field");
		expect(r).toMatchObject({ status: "possible", via: "broader-concept" });
		expect(r.candidates.map((c) => c.name)).toEqual(["Field", "Text Input", "Number Input"]);
	});

	it("uses the real component when the system has one", () => {
		const withSearch = [...catalog, { name: "Search Field", key: "k-sf", type: "COMPONENT_SET", source: "local" } as CatalogEntry];
		expect(verdict("search field", withSearch)).toBe("matched: Search Field");
		const withStat = [...catalog, { name: "Statistic", key: "k-st", type: "COMPONENT_SET", source: "local" } as CatalogEntry];
		expect(verdict("large statistic", withStat)).toBe("matched: Statistic");
	});

	it("has nothing to offer when the system has no text components", () => {
		expect(one("statistic", [{ name: "Button", key: "b", type: "COMPONENT", source: "local" }]).status).toBe("gap");
	});
});

describe("role words stay inside need matching", () => {
	it("leaves the shared synonym table as it was", () => {
		expect(tokenize("caption")).toEqual(["caption"]);
		expect(tokenize("Subtitle")).toEqual(["subtitle"]);
		expect(tokenize("keyboard shortcut")).toEqual(["keyboard", "shortcut"]);
	});

	it("doesn't pair a Figma Dek with a code Subtitle, or call a local Caption a re-implemented Text", () => {
		const dek: CatalogEntry = { name: "Dek", key: "d", type: "COMPONENT", source: "local" };
		expect(pairLibraries([dek], ["Subtitle"]).pairs).toEqual([]);
		const r = auditCode([{ path: "a.tsx", content: "export function Caption() {\n  return <p className=\"caption\" />;\n}\n" }], { components: ["Text"] });
		expect(r.findings.filter((f) => f.rule === "reimplements-component")).toEqual([]);
	});
});

describe("figma_resolve_components output", () => {
	type Handler = (args: any, ctx?: any) => Promise<any>;
	const run = async (needs: string[]) => {
		const tools: Record<string, Handler> = {};
		const server = { getClientCapabilities: () => undefined, registerTool: (n: string, _c: any, h: Handler) => (tools[n] = h) };
		const conn = { executeCodeViaUI: async () => ({ success: true, result: [] }) };
		registerAdherenceTools(server as any, { getDesktopConnector: async () => conn, getLocalCatalog: async () => catalog });
		return JSON.parse((await tools.figma_resolve_components({ needs, askUser: false })).content[0].text);
	};

	it("builds with the library on a list like the one from the test (no false gaps, few questions)", async () => {
		const needs = [
			"product name heading", "primary navigation", "user avatar", "breadcrumbs", "page title heading", "standfirst paragraph",
			"primary button", "tabs", "search field", "role select", "member list item", "role badge", "more actions button",
			"pagination", "seats progress bar", "plan card", "callout", "actions menu", "toast", "three-way toggle", "keyboard hint", "caption",
		];
		const r = await run(needs);
		expect(r.summary).toEqual({ needs: 22, matched: 21, possible: 1, gaps: 0 });
		expect(r.items.filter((i: any) => i.action === "ask-user").map((i: any) => i.need)).toEqual(["search field"]);
	});

	it("passes alsoConsider and the wider-reading note through", async () => {
		const r = await run(["three-way toggle", "large statistic"]);
		expect(r.items[0]).toMatchObject({ status: "matched", action: "build-with-component", alsoConsider: ["Toggle Group", "Switch"] });
		expect(r.items[1]).toMatchObject({ status: "possible", action: "ask-user", via: "text-content" });
		expect(r.items[1].note).toMatch(/text content/);
		expect(r.rules[0]).toMatch(/matchedOn/);
	});
});
