/**
 * figma_audit_adherence: looks-hand-built must not fire on plain layout frames.
 *
 * The audit warned (and lowered componentCoverage) for any frame whose name
 * contained a UI word. On a screen built in a library with no sidebar and no
 * search component, the layout frames "Sidebar", "Sidebar panel" and "Search
 * and account" each got "Looks like a hand-built sidebar/search" and the score
 * dropped to 98.
 *
 * Now: a warning only when the system really has that component and the frame
 * holds no instance of it; an info note that says the match is by name when it
 * has none. The tool-level tests run the real plugin audit script.
 */
import { registerAdherenceTools } from "../src/core/adherence-tools";
import { UI_VOCABULARY, buildAuditCode } from "../src/core/adherence/audit-code";
import { SANDBOX_REJECTED_SOURCE } from "../src/core/html-import/sandbox-source";
import { type CatalogEntry, componentsNamedLike } from "../src/core/adherence/matching";
import { type N, fakeFigma, instantiate, mk, runPluginScript } from "./helpers/figma-doc";

/** The scripts that read the component catalog (the audit script searches for nested instances too). */
const CATALOG_SCRIPT = 'findAllWithCriteria({ types: ["COMPONENT_SET", "COMPONENT"] })';

const entry = (name: string, extra: Partial<CatalogEntry> = {}): CatalogEntry => ({ name, key: `k-${name}`, nodeId: `n-${name}`, type: "COMPONENT_SET", source: "local", ...extra });

/** A library shaped like the one in the test: no sidebar, no search field, no date picker. */
const NAMES = ["Button", "Card", "Badge", "Chip", "Text Input", "Field", "NavigationMenu", "Menu", "Tabs", "Toast", "Toggle Group", "Avatar", "Text", "Heading", "Callout"];
const catalog: CatalogEntry[] = [
	...NAMES.map((n) => entry(n)),
	entry("Icon/Check", { type: "COMPONENT", iconLike: true }),
	entry("Icon/Plus", { type: "COMPONENT", iconLike: true }),
	entry(".Button", {}),
];

describe("componentsNamedLike", () => {
	const cover = componentsNamedLike(UI_VOCABULARY, catalog);

	it("finds nothing for UI words the library has no component for", () => {
		expect(cover.sidebar.components).toEqual([]);
		expect(cover.search.components).toEqual([]);
		expect(cover["date picker"].components).toEqual([]);
		expect(cover.slider.components).toEqual([]);
	});

	it("finds the component for words it has, through names and synonyms", () => {
		expect(cover.card.components).toEqual(["Card"]);
		expect(cover.button.components[0]).toBe("Button");
		expect(cover.tag.components).toEqual(expect.arrayContaining(["Badge", "Chip"]));
		expect(cover.tab.components).toEqual(["Tabs"]);
		expect(cover.alert.components).toEqual(["Callout"]);
		expect(cover.input.components).toEqual(expect.arrayContaining(["Text Input", "Field"]));
	});

	it("never offers private components, and counts icons by folder or shape", () => {
		expect(cover.button.components).not.toContain(".Button");
		expect(cover.icon.components).toEqual(["Icon/Check", "Icon/Plus"]);
		expect(componentsNamedLike(["icon"], [entry("ArrowRight", { iconLike: true })]).icon.components).toEqual(["ArrowRight"]);
		expect(componentsNamedLike(["icon"], [entry("Card")]).icon.components).toEqual([]);
	});

	it("an icon OF a thing isn't that thing", () => {
		expect(componentsNamedLike(["search"], [entry("Icons/Search", { iconLike: true })]).search.components).toEqual([]);
	});

	it("names the nearest component when nothing matches outright", () => {
		expect(cover["nav bar"]).toEqual({ components: [], closest: "NavigationMenu" });
	});
});

describe("the audit script and library names", () => {
	it("stays runnable in Figma's sandbox when a component name looks like an import or eval call", async () => {
		// The sandbox refuses a whole script whose text matches these, even inside a string.
		const hostile = [entry("Import (CSV) Button"), entry("Eval(uation) Card"), entry("Icon/Arrow --> Right", { iconLike: true }), entry("Tabs <!-- old -->")];
		const vocabulary = componentsNamedLike(UI_VOCABULARY, hostile);
		expect(vocabulary.button.components).toEqual(["Import (CSV) Button"]);
		const code = buildAuditCode({ nodeId: "1:1", maxNodes: 5000, componentNames: hostile.map((c) => c.name.toLowerCase()), vocabulary });
		expect(SANDBOX_REJECTED_SOURCE.test(code)).toBe(false);
		// …and the names still read back intact inside the script.
		const screen = mk("FRAME", "Screen", { id: "1:1" }, [mk("FRAME", "Button row", { id: "60:1" }, [mk("TEXT", "Label", { id: "60:2", fills: [], textStyleId: "S:1" })])]);
		const out = await runPluginScript(code, fakeFigma({ roots: [screen] }));
		expect(out.findings.find((f: any) => f.rule === "looks-hand-built")).toMatchObject({ component: "Import (CSV) Button", severity: "warning" });
	});
});

type Handler = (args: any, ctx?: any) => Promise<any>;
function tool(opts: { catalog: CatalogEntry[]; screen: N; library: N }) {
	const tools: Record<string, Handler> = {};
	const server = { getClientCapabilities: () => undefined, registerTool: (n: string, _c: any, h: Handler) => (tools[n] = h) };
	const figma = fakeFigma({ roots: [opts.screen, opts.library] });
	const conn = {
		executeCodeViaUI: async (code: string) => {
			if (code.includes(CATALOG_SCRIPT)) return { success: true, result: [] };
			return { success: true, result: await runPluginScript(code, figma) };
		},
	};
	registerAdherenceTools(server as any, { getDesktopConnector: async () => conn, getLocalCatalog: async () => opts.catalog });
	return async (args: any = {}) => JSON.parse((await tools.figma_audit_adherence({ nodeId: opts.screen.id, ...args })).content[0].text);
}

function fixture() {
	let n = 0;
	const comp = (name: string) => mk("COMPONENT", name, { id: `50:${++n}` });
	const C = Object.fromEntries(["Card", "Chip", "Text Input", "Avatar", "Text", "Icon/Plus", "Button"].map((name) => [name, comp(name)]));
	const library = mk("PAGE", "Components", { id: "0:2" }, Object.values(C));
	let i = 0;
	const inst = (name: string) => instantiate(C[name], `70:${++i}`);
	const frame = (name: string, children: N[]) => mk("FRAME", name, { id: `60:${++i}` }, children);
	const screen = mk("FRAME", "Run 1: Account settings", { id: "1:1" }, [
		frame("Top bar", [frame("Search and account", [inst("Text Input"), inst("Avatar")])]),
		frame("Body", [frame("Sidebar", [frame("Sidebar panel", [inst("Text"), inst("Button")])])]),
		frame("Card grid", [inst("Card"), inst("Card")]),
		frame("Tag row", [inst("Chip"), inst("Chip")]),
		frame("Icon wrapper", [inst("Icon/Plus")]),
		frame("Toast area", [inst("Text")]),
	]);
	return { screen, library };
}
const handBuilt = (r: any) => r.findings.filter((f: any) => f.rule === "looks-hand-built");

describe("figma_audit_adherence: looks-hand-built", () => {
	it("is an info note, by name, when the library has no such component — and doesn't cost score", async () => {
		const r = await tool({ catalog, ...fixture() })();
		const notes = handBuilt(r).filter((f: any) => f.severity === "info");
		expect(notes.map((f: any) => f.name)).toEqual(["Search and account", "Sidebar", "Sidebar panel"]);
		for (const f of notes) expect(f).toMatchObject({ matchedBy: "name", type: "FRAME" });
		expect(notes[1].message).toBe(
			"Named like a sidebar, but the design system has no sidebar component. This is a match on the layer name only: nothing to fix if it's layout; if it's meant to be a sidebar, report the gap.",
		);
		expect(r.stats.nameOnlyMatches).toBe(3);
	});

	it("leaves a frame alone when it holds real instances of the component it's named after", async () => {
		const names = handBuilt(await tool({ catalog, ...fixture() })()).map((f: any) => f.name);
		expect(names).not.toContain("Card grid"); // Card instances
		expect(names).not.toContain("Tag row"); // Chip instances: a tag, by synonym
		expect(names).not.toContain("Icon wrapper"); // an Icon/… instance
	});

	it("still warns when the library has the component and the frame has no instance of it", async () => {
		const r = await tool({ catalog, ...fixture() })();
		const warnings = handBuilt(r).filter((f: any) => f.severity === "warning");
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toMatchObject({ name: "Toast area", looksLike: "toast", component: "Toast", matchedBy: "name" });
		expect(warnings[0].message).toBe(
			'Looks like a hand-built toast by its name (not an instance), and the system has "Toast". Use an instance of it, or rename the frame if it\'s only layout.',
		);
		expect(r.stats.suspects).toBe(1);
		// 10 instances ÷ (10 + 1 suspect): the three name-only notes aren't in the denominator.
		expect(r.componentCoverage).toBe(0.909);
		expect(r.counts).toMatchObject({ errors: 0, warnings: 1, info: 3 });
	});

	it("scores 100 when the only matches are name-only notes (the reported screen scored 98)", async () => {
		const { screen, library } = fixture();
		screen.children = screen.children.filter((c: N) => c.name !== "Toast area");
		const r = await tool({ catalog, screen, library })();
		expect(r.score).toBe(100);
		expect(r.pass).toBe(true);
		expect(r.counts.warnings).toBe(0);
	});

	it("names the closest component in the note when one comes near", async () => {
		const library = mk("PAGE", "Components", { id: "0:2" }, [mk("COMPONENT", "Text", { id: "50:1" })]);
		const screen = mk("FRAME", "Screen", { id: "1:1" }, [mk("FRAME", "Navbar", { id: "60:1" }, [instantiate(library.children[0], "70:1")])]);
		const [f] = handBuilt(await tool({ catalog, screen, library })());
		expect(f.severity).toBe("info");
		expect(f.message).toContain('has no navbar component (closest: "NavigationMenu")');
	});

	it("keeps the warning, and says the system couldn't be read, when there is no catalog", async () => {
		const r = await tool({ catalog: [], ...fixture() })();
		const all = handBuilt(r);
		expect(all.every((f: any) => f.severity === "warning")).toBe(true);
		expect(all.map((f: any) => f.name)).toEqual(expect.arrayContaining(["Sidebar", "Search and account", "Card grid"]));
		expect(all[0].message).toMatch(/The system's components couldn't be read to check/);
	});

	it("an exact component name on a frame is still an imitation (error)", async () => {
		const { screen, library } = fixture();
		screen.children.push(mk("FRAME", "Card", { id: "60:99", parent: screen }, [mk("TEXT", "Title", { id: "60:98", fills: [], textStyleId: "S:1" })]));
		const r = await tool({ catalog, screen, library })();
		expect(r.findings.find((f: any) => f.rule === "imitates-component")).toMatchObject({ name: "Card", severity: "error" });
		expect(r.pass).toBe(false);
	});
});
