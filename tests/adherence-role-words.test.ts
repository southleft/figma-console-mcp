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
 * The catalog below has the public component names of the library in that
 * test, including the parts whose extra word doesn't count ("Select Item",
 * "Tabs Tab"): those tied with their own component until they were recognised
 * as parts of it.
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
	"Accordion Item", "Breadcrumbs Item", "Combobox Item", "Context Menu Item", "NavigationMenu Popup", "Pagination Item",
	"Pagination Nav", "Select Item", "Tabs Tab",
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

	it("reads price, timestamp, footnote and a copyright line as text, not as gaps", () => {
		// The list of text roles was closed and only a need's last word was tested, so each
		// of these came back as a gap: a GAP note where a line of text belongs.
		// A price is usually set large, so the heading leads; the rest is running text.
		expect(verdict("price")).toBe("possible: Heading, Text, Dek");
		expect(one("plan price").via).toBe("text-content");
		expect(verdict("timestamp")).toBe("possible: Text, Dek, Heading");
		expect(verdict("footnote")).toBe("possible: Text, Dek, Heading");
		expect(verdict("copyright line")).toBe("possible: Text, Dek, Heading");
		expect(verdict("footer copyright notice")).toBe("possible: Text, Dek, Heading");
		// The role is what counts, not the word after it: these are still not text.
		expect(verdict("status line")).toMatch(/^gap/);
		expect(verdict("price slider")).toBe("matched: Slider");
		expect(verdict("timestamp badge")).toBe("matched: Badge");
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
		// The two rivals come first; Combobox Item is a part of one of them.
		expect(verdict("dropdown field")).toBe("possible: Combobox, Select, Combobox Item");
		expect(verdict("status tag")).toBe("possible: Badge, Chip");
	});
});

describe("parts, places, wrappers and items", () => {
	it("a part after \"with\" that the component doesn't mention costs nothing", () => {
		// One unmentioned part used to take a clear match under the line; three made it 0.625.
		expect(verdict("top navigation with links")).toBe("matched: NavigationMenu");
		expect(verdict("card with image, heading and button")).toBe("matched: Card");
		expect(verdict("tabs with icons and badges")).toBe("matched: Tabs");
		expect(one("top navigation with links").component!.score).toBe(one("top navigation").component!.score);
		expect(one("card with image, heading and button").component!.score).toBe(one("card").component!.score);
	});

	it("a part the variants mention supports the match, and is listed in matchedOn", () => {
		const withMedia = catalog.map((c) => (c.name === "Card" ? { ...c, variantAxes: [{ name: "Media", values: ["image", "none"] }] } : c));
		const r = one("plan card with image", withMedia);
		expect(r).toMatchObject({ status: "matched", component: { name: "Card", matchedOn: ["card", "image"] } });
		expect(r.component!.score).toBeGreaterThanOrEqual(one("plan card", withMedia).component!.score);
	});

	it("reads the rest on its own when a place is the need's only UI word", () => {
		// "top bar" found the navigation components at 0.7, so the product name was never read as text.
		for (const need of ["top bar product name", "header tagline", "header product name"]) {
			const r = one(need);
			expect(`${need}: ${r.status} via ${r.via}`).toBe(`${need}: possible via text-content`);
			expect(r.candidates.map((c) => c.name)).toEqual(["Heading", "Text", "Dek"]);
		}
		// The place is still the thing when nothing else is asked for.
		expect(verdict("top bar")).toMatch(/^possible: NavigationMenu/);
		// And a component the system has for the place is left alone.
		const withHeader = [...catalog, { name: "Header", key: "k-h", type: "COMPONENT_SET", source: "local" } as CatalogEntry];
		expect(verdict("header product name", withHeader)).toBe("matched: Header");
	});

	it("tells a control from its wrapper when their words are synonyms", () => {
		// "text input" and "field" are both inputs: Field 0.9 tied with Text Input 0.9.
		expect(verdict("text input field")).toBe("matched: Text Input");
		expect(one("text input field").alsoConsider).toEqual(["Field"]);
		expect(verdict("text input field with label")).toBe("matched: Text Input");
		expect(one("text input field with label").alsoConsider).toEqual(["Field"]);
		expect(verdict("number input field")).toBe("matched: Number Input");
		// The wrapper itself, and a need that doesn't say which.
		expect(verdict("email field")).toBe("matched: Field");
		expect(verdict("input field")).toBe("possible: Field, Text Input, Number Input");
	});

	it("a list row is a List Item", () => {
		expect(verdict("list row")).toBe("matched: List Item");
		expect(verdict("member list row")).toBe("matched: List Item");
		expect(verdict("list")).toBe("matched: List");
	});

	it("a part named with a word that isn't counted is a part, not a rival", () => {
		for (const [need, component, part] of [
			["role select", "Select", "Select Item"],
			["country combobox", "Combobox", "Combobox Item"],
			["settings tabs", "Tabs", "Tabs Tab"],
			["faq accordion", "Accordion", "Accordion Item"],
			["page breadcrumbs", "Breadcrumbs", "Breadcrumbs Item"],
		]) {
			expect(`${need} → ${verdict(need)}`).toBe(`${need} → matched: ${component}`);
			expect(one(need).alsoConsider).toContain(part);
		}
		// Asking for the part still gets the part.
		expect(verdict("select item")).toBe("matched: Select Item");
		expect(verdict("accordion item")).toBe("matched: Accordion Item");
		// Two different components for one word are still a tie.
		expect(verdict("role filter dropdown")).toBe("possible: Combobox, Select, Combobox Item");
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
	const run = async (needs: string[], extra: Record<string, unknown> = {}) => {
		const tools: Record<string, Handler> = {};
		const server = { getClientCapabilities: () => undefined, registerTool: (n: string, _c: any, h: Handler) => (tools[n] = h) };
		const conn = { executeCodeViaUI: async () => ({ success: true, result: [] }) };
		registerAdherenceTools(server as any, { getDesktopConnector: async () => conn, getLocalCatalog: async () => catalog });
		return JSON.parse((await tools.figma_resolve_components({ needs, askUser: false, ...extra })).content[0].text);
	};

	it("builds with the library on a list like the one from the test (no false gaps, few questions)", async () => {
		const needs = [
			"product name heading", "primary navigation", "user avatar", "breadcrumbs", "page title heading", "standfirst paragraph",
			"primary button", "tabs", "search field", "role select", "member list item", "role badge", "more actions button",
			"pagination", "seats progress bar", "plan card", "callout", "actions menu", "toast", "three-way toggle", "keyboard hint", "caption",
		];
		const r = await run(needs);
		expect(r.summary).toEqual({ needs: 22, matched: 21, possible: 1, gaps: 0 });
		// The one unsettled item has candidates to build with: nothing waits for a person.
		expect(r.items.filter((i: any) => i.action !== "build-with-component").map((i: any) => `${i.need}: ${i.action}`)).toEqual(["search field: build-with-candidate"]);
		expect(r.ai_instruction).toBeUndefined();
	});

	it("REPORTED: an unattended run gets one instruction per item, not three that disagree", async () => {
		// With askUser: false, 10 of 80 needs came back "ask-user". For the ones with only
		// nearest candidates the item said ask, a rule said build ONLY build-with-component
		// items, and the note said "build it with one if it fits". Nothing said what to do
		// when nobody can be asked.
		const r = await run(["search field", "large statistic", "dropdown field", "primary button"]);
		expect(r.items.map((i: any) => i.action)).toEqual(["build-with-candidate", "build-with-candidate", "ask-user", "build-with-component"]);
		// Nearest candidates only: the action, the note and the rule say the same thing.
		expect(r.items[0].note).toBe("No component is named for this. These are the nearest general components: build it with one if it fits.");
		expect(r.items[1].note).toMatch(/build it with one if it fits\.$/);
		expect(r.rules.filter((x: string) => x.startsWith("For action build-with-candidate"))).toHaveLength(1);
		expect(r.rules.join(" ")).not.toMatch(/Build ONLY/);
		expect(r.items[0].fallbackNote).toBeUndefined();
		// A real tie stays a question, and carries the note to place when nobody can answer it.
		expect(r.items[2].fallbackNote).toEqual({
			name: "GAP: dropdown field",
			note: 'dropdown field: no clear match in the design system (closest: "Combobox", "Select", "Combobox Item"). This is where it would go.',
		});
		expect(r.ai_instruction).toMatch(/^Before building, settle the unclear matches: dropdown field\. /);
		expect(r.ai_instruction).toMatch(/if one clearly fits the need, build with it and say which and why/);
		expect(r.ai_instruction).toMatch(/if nobody can be asked, put the item's fallbackNote there as a gap note/);
	});

	it("says nothing about build-with-candidate when no item has that action", async () => {
		const r = await run(["primary button", "dropdown field"]);
		expect(r.rules.join(" ")).not.toMatch(/build-with-candidate/);
	});

	it("onUnclear: placeholder notes a tie, not text the text components cover", async () => {
		// It used to turn every unsettled item into a GAP note, including these.
		const r = await run(["large statistic", "search field", "dropdown field"], { onUnclear: "placeholder" });
		expect(r.items.map((i: any) => i.action)).toEqual(["build-with-candidate", "build-with-candidate", "placeholder"]);
		expect(r.items[2]).toMatchObject({ placeholderName: "GAP: dropdown field", decidedBy: "onUnclear" });
		expect(r.items[2].placeholderNote).toMatch(/closest: "Combobox", "Select", "Combobox Item"/);
		expect(r.gapNotes.map((g: any) => g.name)).toEqual(["GAP: dropdown field"]);
	});

	it("passes alsoConsider and the wider-reading note through", async () => {
		const r = await run(["three-way toggle", "large statistic"]);
		expect(r.items[0]).toMatchObject({ status: "matched", action: "build-with-component", alsoConsider: ["Toggle Group", "Switch"] });
		expect(r.items[1]).toMatchObject({ status: "possible", action: "build-with-candidate", via: "text-content" });
		expect(r.items[1].note).toMatch(/text content/);
		expect(r.rules[0]).toMatch(/matchedOn/);
	});
});
