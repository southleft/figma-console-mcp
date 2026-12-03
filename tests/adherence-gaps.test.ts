/**
 * Gaps are marked where they belong, never filled in: missing components and
 * missing parts of existing components become explained in-place notes, and
 * the audit rejects notes that don't explain themselves or that stand in for
 * a component the system actually has. Invented names throughout.
 */
import { registerAdherenceTools } from "../src/core/adherence-tools";
import { anatomyCode, checkParts } from "../src/core/adherence/parts";
import { fakeFigma, instantiate, mk, runPluginScript } from "./helpers/figma-doc";

/** The scripts that read the component catalog (the audit script searches for nested instances too). */
const CATALOG_SCRIPT = 'findAllWithCriteria({ types: ["COMPONENT_SET", "COMPONENT"] })';

type Handler = (args: any, ctx?: any) => Promise<any>;
function setup(opts: { catalog: any[]; anatomy?: any; audit?: any; scripts?: string[] }) {
	const tools: Record<string, Handler> = {};
	const server = { getClientCapabilities: () => undefined, registerTool: (n: string, _c: any, h: Handler) => (tools[n] = h) };
	const conn = {
		executeCodeViaUI: async (code: string) => {
			opts.scripts?.push(code);
			if (code.includes(CATALOG_SCRIPT)) return { success: true, result: opts.catalog };
			if (code.includes("textLayers")) return { success: true, result: opts.anatomy ?? {} };
			return { success: true, result: opts.audit };
		},
	};
	registerAdherenceTools(server as any, { getDesktopConnector: async () => conn, getLocalCatalog: async () => opts.catalog });
	return tools;
}
const json = (r: any) => JSON.parse(r.content[0].text);
const comp = (name: string, extra: any = {}) => ({ name, key: `k-${name}`, nodeId: `n-${name}`, type: "COMPONENT_SET", source: "local", ...extra });

describe("in-place gap notes", () => {
	it("marks a missing component with an explained placeholder by default, and doesn't stop the build", async () => {
		const t = setup({ catalog: [comp("Gizmo"), comp("Widget")] });
		const r = json(await t.figma_resolve_components({ needs: ["gizmo", "pagination"], askUser: false }));
		const gap = r.items.find((i: any) => i.need === "pagination");
		expect(gap).toMatchObject({ status: "gap", action: "placeholder", placeholderName: "GAP: pagination", decidedBy: "default" });
		expect(gap.placeholderNote).toMatch(/no component/);
		expect(r.gapNotes.map((g: any) => g.name)).toEqual(["GAP: pagination"]);
		expect(r.ai_instruction).toBeUndefined();
	});

	it("still stops for unclear matches unless the person said to note them", async () => {
		const catalog = [comp("Marketing/Gizmo"), comp("Product/Gizmo")];
		const ask = json(await setup({ catalog }).figma_resolve_components({ needs: ["gizmo"], askUser: false }));
		expect(ask.items[0].action).toBe("ask-user");
		expect(ask.ai_instruction).toMatch(/settle the unclear matches/);
		const note = json(await setup({ catalog }).figma_resolve_components({ needs: ["gizmo"], askUser: false, onUnclear: "placeholder" }));
		expect(note.items[0]).toMatchObject({ action: "placeholder", decidedBy: "onUnclear" });
		expect(note.items[0].placeholderNote).toMatch(/Marketing\/Gizmo/);
	});

	it("reports a missing part of a matched component as a part gap", async () => {
		const t = setup({
			catalog: [comp("Card", { properties: [{ name: "Title", type: "TEXT" }] })],
			anatomy: { "n-Card": { layers: [{ name: "Header" }, { name: "Body copy" }], textLayers: 2 } },
		});
		const r = json(await t.figma_resolve_components({ needs: ["card"], askUser: false, parts: [{ need: "card", parts: ["image", "title", "excerpt"] }] }));
		const card = r.items[0];
		expect(card.parts.map((p: any) => `${p.part}:${p.status}`)).toEqual(["image:missing", "title:present", "excerpt:present"]);
		expect(card.missingParts).toEqual([expect.objectContaining({ part: "image", placeholderName: "GAP: card — image" })]);
		// The note says what was looked at.
		expect(card.missingParts[0].placeholderNote).toBe('image: "Card" has no property, variant or layer named for it, and no slot to hold it. This is where the image would go.');
	});
});

describe("counts and notices that match the lists", () => {
	it("summary counts the notes for missing parts beside the whole-need gaps", async () => {
		// The result listed 5 gap notes while its summary said gaps: 1.
		const t = setup({
			catalog: [comp("Card")],
			anatomy: { "n-Card": { layers: [{ name: "Header" }], textLayers: 0 } },
		});
		const r = json(await t.figma_resolve_components({ needs: ["card", "pagination"], askUser: false, parts: [{ need: "card", parts: ["image", "chart"] }] }));
		expect(r.summary).toEqual({ needs: 2, matched: 1, possible: 0, gaps: 1, partGaps: 2 });
		const notes = r.items.flatMap((i: any) => [...(i.action === "placeholder" ? [i.placeholderName] : []), ...(i.missingParts ?? []).map((m: any) => m.placeholderName)]);
		expect(notes).toEqual(["GAP: card — image", "GAP: card — chart", "GAP: pagination"]);
		expect(notes).toHaveLength(r.summary.gaps + r.summary.partGaps);
		// The top-level list holds the same notes: the placeholders, then the missing parts.
		expect(r.gapNotes.map((g: any) => g.name)).toEqual(["GAP: pagination", "GAP: card — image", "GAP: card — chart"]);
		expect(r.gapNotes[1].note).toBe(r.items[0].missingParts[0].placeholderNote);
		// No part gaps: no key.
		const plain = json(await t.figma_resolve_components({ needs: ["card"], askUser: false }));
		expect(plain.summary).toEqual({ needs: 1, matched: 1, possible: 0, gaps: 0 });
	});

	it("sends each fact once", async () => {
		// A set went out with its own key (the one never to instantiate) beside its default
		// variant's, and every component repeated type and source.
		const set = comp("Card", { variantAxes: [{ name: "Size", values: ["sm", "md"] }], defaultVariant: { name: "Size=md", key: "kv-Card", nodeId: "nv-Card" } });
		const single = { name: "Divider", key: "k-Divider", nodeId: "n-Divider", type: "COMPONENT", source: "local" };
		const t = setup({ catalog: [set, single, comp("Marketing/Gizmo"), comp("Product/Gizmo")], anatomy: {} });
		const r = json(await t.figma_resolve_components({ needs: ["card", "divider", "gizmo", "pagination"], askUser: false }));
		const [card, divider, gizmo, pagination] = r.items;
		// A set: its default variant is what gets instantiated.
		expect(card.component).toEqual({
			name: "Card",
			nodeId: "n-Card",
			score: 1,
			matchedOn: ["card"],
			variantAxes: [{ name: "Size", values: ["sm", "md"] }],
			defaultVariant: { name: "Size=md", key: "kv-Card", nodeId: "nv-Card" },
		});
		// A single component: its own key.
		expect(divider.component).toEqual({ name: "Divider", key: "k-Divider", nodeId: "n-Divider", score: 1, matchedOn: ["divider"] });
		// A set whose variants aren't known keeps its key, and says it is a set.
		expect(gizmo.candidates.map((c: any) => [c.name, c.key, c.type, c.source])).toEqual([
			["Marketing/Gizmo", "k-Marketing/Gizmo", "COMPONENT_SET", undefined],
			["Product/Gizmo", "k-Product/Gizmo", "COMPONENT_SET", undefined],
		]);
		expect(r.sources).toEqual([{ source: "local", components: 4 }]);
		// The note is on its item and in the list of notes to place.
		expect(pagination).toMatchObject({ action: "placeholder", placeholderName: "GAP: pagination" });
		expect(r.gapNotes).toEqual([{ name: "GAP: pagination", note: pagination.placeholderNote }]);
		expect(r.thresholds).toBeUndefined();
		expect(r.rules[1]).toMatch(/A component set comes with defaultVariant: instantiate that key \+ nodeId/);
	});

	it("names the source of each component when more than one was searched", async () => {
		const tools: Record<string, any> = {};
		const server = { getClientCapabilities: () => undefined, registerTool: (n: string, _c: any, h: any) => (tools[n] = h) };
		const api = {
			getComponentSets: async () => ({ meta: { component_sets: [{ key: "ks-Tag", node_id: "9:1", name: "Tag" }] } }),
			getComponents: async () => ({ meta: { components: [{ key: "kv-Tag", node_id: "9:2", name: "Size=md", component_set_id: "9:1" }] } }),
		};
		registerAdherenceTools(server as any, {
			getDesktopConnector: async () => ({ executeCodeViaUI: async () => ({ success: true, result: [] }) }),
			getLocalCatalog: async () => [comp("Card")],
			getFigmaAPI: async () => api,
		} as any);
		const r = json(await tools.figma_resolve_components({ needs: ["card", "tag"], askUser: false, libraryFileKeys: ["LIBKEY"] }));
		expect(r.items.map((i: any) => [i.component.name, i.component.source])).toEqual([
			["Card", "local"],
			["Tag", "LIBKEY"],
		]);
		expect(r.items[1].component.defaultVariant).toEqual({ name: "Size=md", key: "kv-Tag", nodeId: "9:2" });
		expect(r.items[1].component.key).toBeUndefined();
	});

	it("says which parts entries were not checked, and why", async () => {
		// Parts for a need without a matched component came back with no parts key and no notice.
		const t = setup({ catalog: [comp("Card"), comp("Marketing/Gizmo"), comp("Product/Gizmo")], anatomy: {} });
		const r = json(
			await t.figma_resolve_components({
				needs: ["card", "gizmo", "pagination"],
				askUser: false,
				parts: [
					{ need: "card", parts: ["image"] },
					{ need: "gizmo", parts: ["label"] },
					{ need: "pagination", parts: ["page size"] },
					{ need: "data table", parts: ["header"] },
				],
			}),
		);
		expect(r.partsNotChecked).toEqual([
			{ need: "gizmo", reason: "action is ask-user: parts are checked once a component is matched" },
			{ need: "pagination", reason: "action is placeholder: parts are checked once a component is matched" },
			{ need: "data table", reason: "not one of the needs" },
		]);
		expect(r.items[0].parts).toBeDefined();
		const all = json(await t.figma_resolve_components({ needs: ["card"], askUser: false, parts: [{ need: "card", parts: ["image"] }] }));
		expect(all.partsNotChecked).toBeUndefined();
	});
});

describe("parts that are components of their own", () => {
	const nav = () => ({
		catalog: [comp("NavigationMenu"), comp("NavigationMenu Trigger"), comp("Link", { defaultVariant: { name: "Size=md", key: "kv-Link", nodeId: "nv-Link" } }), comp("Button"), comp("Skeleton")],
		anatomy: { "n-NavigationMenu": { layers: [{ name: "list" }, { name: "NavigationMenu Trigger" }], textLayers: 0 } },
	});
	const audit = (gapDetails: any[]) => ({
		root: { id: "1:1", name: "Screen", type: "FRAME" },
		file: { name: "F", key: "F" },
		stats: { nodesVisited: 3, truncated: false, instances: 1, localInstances: 1, libraryInstances: 0, styledProps: 0, boundProps: 0, hardcoded: { color: 0, spacing: 0, radius: 0, typography: 0, effect: 0 }, gaps: gapDetails.length, imitations: 0, suspects: 0, newComponents: 0, handDrawnVectors: 0, instancesWithStyleOverrides: 0 },
		componentsUsed: [],
		gaps: gapDetails.map((g) => g.need),
		gapDetails,
		findings: [],
	});

	it("REPORTED: links and a button on a navigation bar get no gap note; the parts name Link and Button", async () => {
		// Resolve proposed "GAP: top navigation bar — links", a note its own audit flags
		// as gap-but-component-exists. The same call had matched Link and Button.
		const r = json(await setup(nav()).figma_resolve_components({ needs: ["top navigation bar"], askUser: false, parts: [{ need: "top navigation bar", parts: ["links", "button"] }] }));
		const item = r.items[0];
		expect(item.component.name).toBe("NavigationMenu");
		expect(item.parts).toEqual([
			// For a set: the default variant's key and node id, the ones to instantiate.
			{ part: "links", status: "missing", separateComponent: { name: "Link", key: "kv-Link", nodeId: "nv-Link" } },
			{ part: "button", status: "missing", separateComponent: { name: "Button", key: "k-Button", nodeId: "n-Button" } },
		]);
		expect(item.missingParts).toBeUndefined();
		expect(r.gapNotes).toBeUndefined();
		expect(r.summary.partGaps).toBeUndefined();
		expect(r.rules.join(" ")).toMatch(/separateComponent has a component of its own/);
	});

	it("names the component for a part that may fit a slot, too", async () => {
		const t = setup({
			catalog: [comp("List Item", { properties: [{ name: "Slot before", type: "BOOLEAN" }] }), comp("Avatar")],
			anatomy: { "n-List Item": { layers: [{ name: "item-slot-before" }, { name: "label", text: true }], textLayers: 1 } },
		});
		const r = json(await t.figma_resolve_components({ needs: ["member list item"], askUser: false, parts: [{ need: "member list item", parts: ["avatar", "email"] }] }));
		expect(r.items[0].parts).toEqual([
			{ part: "avatar", status: "unverified", foundIn: 'may fit slot "Slot before"', separateComponent: { name: "Avatar", key: "k-Avatar", nodeId: "n-Avatar" } },
			{ part: "email", status: "present", foundIn: "text layer (set its content)" },
		]);
	});

	it("names the component for a part found through a synonym too, as the audit does", async () => {
		// Only an exact name (score 1) used to count. "headline" → Heading, "photo" → Image and
		// "cta" → Button are found through the synonym table (0.8): each got a gap note, and
		// the audit flags exactly such a note as gap-but-component-exists.
		const t = setup({
			catalog: [comp("Card"), comp("Heading"), comp("Image"), comp("Button"), comp("Skeleton")],
			anatomy: { "n-Card": { layers: [{ name: "Frame 1" }], textLayers: 0 } },
		});
		const r = json(await t.figma_resolve_components({ needs: ["card"], askUser: false, parts: [{ need: "card", parts: ["headline", "photo", "cta", "placeholder", "chart"] }] }));
		expect(r.items[0].parts.map((p: any) => `${p.part}: ${p.separateComponent?.name ?? "-"}`)).toEqual(["headline: Heading", "photo: Image", "cta: Button", "placeholder: Skeleton", "chart: -"]);
		expect(r.items[0].missingParts).toEqual([
			{ part: "chart", placeholderName: "GAP: card — chart", placeholderNote: 'chart: "Card" has no property, variant or layer named for it, and no slot to hold it. This is where the chart would go.' },
		]);
		expect(r.gapNotes.map((g: any) => g.name)).toEqual(["GAP: card — chart"]);
		expect(r.rules.join(" ")).toMatch(/Leave no gap note for it: the audit rejects one\./);
	});

	it("points a part that could not be checked only to a component named exactly for it", async () => {
		// A library card, layers not read: its "title" is most likely a layer of the card, so a
		// synonym (Heading) is not offered for it. An avatar is still pointed to Avatar.
		const t = setup({ catalog: [comp("Card", { source: "LIBKEY" }), comp("Heading"), comp("Avatar")], anatomy: {} });
		const r = json(await t.figma_resolve_components({ needs: ["card"], askUser: false, parts: [{ need: "card", parts: ["title", "avatar"] }] }));
		expect(r.items[0].parts).toEqual([
			{ part: "title", status: "unverified" },
			{ part: "avatar", status: "unverified", separateComponent: { name: "Avatar", key: "k-Avatar", nodeId: "n-Avatar" } },
		]);
		expect(r.items[0].missingParts).toBeUndefined();
	});

	it("a part that names the component itself is what the component is: present, no note", async () => {
		// "navigation" on a navigation bar resolves to NavigationMenu. A note for it would be
		// flagged by the audit ("the system has NavigationMenu").
		const t = setup({ catalog: [comp("NavigationMenu"), comp("Button")], anatomy: { "n-NavigationMenu": { layers: [{ name: "list" }], textLayers: 0 } } });
		const r = json(await t.figma_resolve_components({ needs: ["top navigation bar"], askUser: false, parts: [{ need: "top navigation bar", parts: ["navigation", "chart"] }] }));
		expect(r.items[0].parts).toEqual([
			{ part: "navigation", status: "present", foundIn: "the component itself" },
			{ part: "chart", status: "missing" },
		]);
		expect(r.items[0].missingParts.map((m: any) => m.part)).toEqual(["chart"]);
	});

	it("proposes a part note exactly where the audit accepts one", async () => {
		const setupOpts = nav();
		const need = "top navigation bar";
		const parts = ["links", "button", "placeholder", "chart", "navigation link", "navigation", "cta", "hyperlink", "sparkline"];
		const r = json(await setup(setupOpts).figma_resolve_components({ needs: [need], askUser: false, parts: [{ need, parts }] }));
		const proposed: string[] = (r.items[0].missingParts ?? []).map((m: any) => m.part);
		// Place a note for EVERY part, proposed or not, and audit them against the same catalog.
		const placed = parts.map((part, i) => ({ nodeId: `9:${i}`, need: `${need} — ${part}`, note: `${part}: the navigation bar has no place for it. This is where the ${part} would go.` }));
		const a = json(await setup({ ...setupOpts, audit: audit(placed) }).figma_audit_adherence({ nodeId: "1:1" }));
		const rejected = a.findings.filter((f: any) => f.rule === "gap-but-component-exists").map((f: any) => String(f.name).split(" — ")[1]);
		expect(rejected).toEqual(["links", "button", "placeholder", "navigation link", "navigation", "cta", "hyperlink"]);
		expect(proposed).toEqual(parts.filter((part) => !rejected.includes(part)));
		expect(proposed).toEqual(["chart", "sparkline"]);
	});

	it("checks the close alternatives when the matched component has none of the parts", async () => {
		// "three-way toggle" matches Toggle; Toggle Group is the one with three options.
		const scripts: string[] = [];
		const t = setup({
			catalog: [comp("Toggle"), comp("Toggle Group"), comp("Switch")],
			anatomy: {
				"n-Toggle": { layers: [{ name: "label", text: true }], textLayers: 1 },
				"n-Toggle Group": { layers: [{ name: "option 1" }, { name: "option 2" }, { name: "option 3" }], textLayers: 3 },
			},
			scripts,
		});
		const r = json(await t.figma_resolve_components({ needs: ["three-way toggle"], askUser: false, parts: [{ need: "three-way toggle", parts: ["three options", "selected state"] }] }));
		const item = r.items[0];
		expect(item).toMatchObject({ component: { name: "Toggle" }, alsoConsider: ["Toggle Group", "Switch"], alsoConsiderHas: { "Toggle Group": ["three options"] } });
		// No note for the part the alternative has; the other one still gets its note.
		expect(item.missingParts.map((m: any) => m.part)).toEqual(["selected state"]);
		expect(r.rules.join(" ")).toMatch(/alsoConsiderHas names an alternative/);
		// One read covers the matched component and its alternatives.
		const reads = scripts.filter((c) => c.includes("textLayers"));
		expect(reads).toHaveLength(1);
		expect(reads[0]).toContain('"n-Toggle","n-Toggle Group","n-Switch"');
	});

	it("leaves the alternatives alone when the matched component has one of the parts", async () => {
		const t = setup({
			catalog: [comp("Toggle"), comp("Toggle Group")],
			anatomy: {
				"n-Toggle": { layers: [{ name: "label", text: true }], textLayers: 1 },
				"n-Toggle Group": { layers: [{ name: "option 1" }], textLayers: 1 },
			},
		});
		const r = json(await t.figma_resolve_components({ needs: ["three-way toggle"], askUser: false, parts: [{ need: "three-way toggle", parts: ["label", "three options"] }] }));
		expect(r.items[0].alsoConsiderHas).toBeUndefined();
		expect(r.items[0].missingParts.map((m: any) => m.part)).toEqual(["three options"]);
		expect(r.rules.join(" ")).not.toMatch(/alsoConsiderHas|separateComponent/);
	});
});

describe("checkParts", () => {
	const anatomy = (layers: string[], extra: any = {}) => ({ layers: layers.map((name) => ({ name })), textLayers: 1, ...extra });
	it("finds parts through properties, variant values, layers, nested instances and image fills", () => {
		const entry = { properties: [{ name: "Show Avatar", type: "BOOLEAN" }], variantAxes: [{ name: "Layout", values: ["Stacked", "With Thumbnail"] }] };
		const r = checkParts(["avatar", "image", "action button", "pagination"], entry, anatomy(["Header", "Button"]));
		expect(r.map((x) => `${x.part}:${x.status}`)).toEqual(["avatar:present", "image:present", "action button:present", "pagination:missing"]);
		expect(checkParts(["photo"], {}, anatomy(["Frame 1"], { imageIn: "Type=Media" }))[0]).toMatchObject({ status: "present", foundIn: "image fill in variant Type=Media" });
	});
	it("says unverified, not missing, when it can't see inside the component", () => {
		expect(checkParts(["image"], {}, undefined)[0].status).toBe("unverified");
		expect(checkParts(["image"], { properties: [{ name: "Content", type: "SLOT" }] }, undefined)[0].status).toBe("unverified");
	});
});

describe("checkParts: slots, text layers and what was read", () => {
	// What the plugin reads from the library's List Item: two slot frames shown by
	// BOOLEAN properties, each holding a swappable icon, and two text layers.
	const listItem = {
		properties: [{ name: "Slot before", type: "BOOLEAN" }, { name: "Slot after", type: "BOOLEAN" }, { name: "Description", type: "BOOLEAN" }],
		variantAxes: [{ name: "State", values: ["default", "hover"] }],
	};
	const listItemLayers = {
		layers: [
			{ name: "item-slot-before" }, { name: "Icon/Message" }, { name: "label", text: true }, { name: "item-description", text: true },
			{ name: "item-slot-after" }, { name: "Icon/ChevronRight" },
		],
		textLayers: 2,
	};
	const verdicts = (r: ReturnType<typeof checkParts>) => r.map((x) => `${x.part}:${x.status}`);

	it("REPORTED: content that fits a slot is unverified with a pointer, not missing", () => {
		// avatar and email came back missing, and badge present in the text layer "label".
		const r = checkParts(["avatar", "name", "email", "badge", "action button"], listItem, listItemLayers);
		expect(verdicts(r)).toEqual(["avatar:unverified", "name:present", "email:present", "badge:unverified", "action button:unverified"]);
		expect(r[0].foundIn).toBe('may fit slot "Slot before" or slot "Slot after"');
		expect(r[2].foundIn).toBe("text layer (set its content)");
	});

	it("finds a slot by a layer name when no property is named for it", () => {
		const r = checkParts(["avatar"], { variantAxes: listItem.variantAxes }, listItemLayers);
		expect(r[0]).toEqual({ part: "avatar", status: "unverified", foundIn: 'may fit slot layer "item-slot-before" or slot layer "item-slot-after"' });
	});

	it("a SLOT property keeps a part unverified with the layers read too", () => {
		const layers = { layers: [{ name: "Header" }], textLayers: 0 };
		expect(checkParts(["image"], { properties: [{ name: "Content", type: "SLOT" }] }, layers)[0]).toEqual({ part: "image", status: "unverified", foundIn: 'may fit slot "Content"' });
	});

	it("a swap property is not a slot unless it is named one", () => {
		// Every INSTANCE_SWAP property counted as a place that may hold the part, so an avatar
		// on a Badge came back "may fit swap Icon" and the gap was never reported.
		const layers = { layers: [{ name: "Header" }], textLayers: 0 };
		const badge = { properties: [{ name: "Icon", type: "INSTANCE_SWAP" }, { name: "Show icon", type: "BOOLEAN" }] };
		expect(checkParts(["avatar"], badge, layers)[0]).toEqual({ part: "avatar", status: "missing" });
		// What the swap is named for is still found in it.
		expect(checkParts(["icon"], badge, layers)[0]).toEqual({ part: "icon", status: "present", foundIn: 'property "Icon" (INSTANCE_SWAP)' });
		// A swap built as a slot says so in its name.
		expect(checkParts(["avatar"], { properties: [{ name: "Slot start", type: "INSTANCE_SWAP" }] }, layers)[0]).toEqual({ part: "avatar", status: "unverified", foundIn: 'may fit swap "Slot start"' });
		// Without the layers nothing is called missing, and no place is offered either.
		expect(checkParts(["avatar"], badge, undefined)[0]).toEqual({ part: "avatar", status: "unverified" });
	});

	it("still reports a part missing from a component read in full that has nowhere to put it", () => {
		const r = checkParts(["image", "pagination"], { properties: [{ name: "Title", type: "TEXT" }] }, { layers: [{ name: "Header" }, { name: "Body copy", text: true }], textLayers: 1 });
		expect(verdicts(r)).toEqual(["image:missing", "pagination:missing"]);
	});

	it("a text layer answers to its own name, not to a synonym of it", () => {
		const layers = (text: boolean) => ({ layers: [{ name: "label", text }], textLayers: text ? 1 : 0 });
		expect(checkParts(["badge"], {}, layers(true))[0].status).toBe("missing");
		expect(checkParts(["role badge"], {}, layers(true))[0].status).toBe("missing");
		expect(checkParts(["label"], {}, layers(true))[0]).toMatchObject({ status: "present", foundIn: 'layer "label"' });
		// A frame or nested instance still counts through the synonym table.
		expect(checkParts(["tag"], {}, { layers: [{ name: "Badge" }], textLayers: 0 })[0]).toMatchObject({ status: "present", foundIn: 'layer "Badge"' });
	});

	it("a word for text is not a word for a component, whatever carries the name", () => {
		// "badge" came back present in "label": the two are synonyms for components, and the
		// rule that kept them apart covered text layers only. A frame, a TEXT or BOOLEAN
		// property or a variant value called "label" answered to "badge" all the same.
		const read = { layers: [{ name: "Frame 1" }], textLayers: 0 };
		for (const entry of [
			{ properties: [{ name: "Label", type: "TEXT" }] },
			{ properties: [{ name: "Show label", type: "BOOLEAN" }] },
			{ variantAxes: [{ name: "Label", values: ["true", "false"] }] },
			{ variantAxes: [{ name: "Content", values: ["Label only", "Icon only"] }] },
		]) {
			expect(checkParts(["badge"], entry, read)[0]).toEqual({ part: "badge", status: "missing" });
			expect(checkParts(["label"], entry, read)[0].status).toBe("present");
		}
		expect(checkParts(["badge"], {}, { layers: [{ name: "label" }], textLayers: 0 })[0]).toEqual({ part: "badge", status: "missing" });
		// The other way round too: a nested Badge is not the label text.
		expect(checkParts(["label"], {}, { layers: [{ name: "Badge" }], textLayers: 0 })[0]).toEqual({ part: "label", status: "missing" });
		// A date picker is not a date, and a date is not a date picker.
		expect(checkParts(["date"], {}, { layers: [{ name: "Date Picker" }], textLayers: 0 })[0].status).toBe("missing");
		expect(checkParts(["date picker"], { properties: [{ name: "Date", type: "TEXT" }] }, read)[0].status).toBe("missing");
		// Two words for text still find each other, and two for a component do.
		expect(checkParts(["title"], { properties: [{ name: "Show heading", type: "BOOLEAN" }] }, read)[0]).toEqual({ part: "title", status: "present", foundIn: 'property "Show heading" (BOOLEAN)' });
		expect(checkParts(["headline"], {}, { layers: [{ name: "title", text: true }], textLayers: 1 })[0]).toEqual({ part: "headline", status: "present", foundIn: 'layer "title"' });
		expect(checkParts(["chip"], { properties: [{ name: "Tag", type: "BOOLEAN" }] }, read)[0]).toEqual({ part: "chip", status: "present", foundIn: 'property "Tag" (BOOLEAN)' });
	});

	it("says unverified when the component was too large to read in full", () => {
		const r = checkParts(["image"], {}, { layers: [{ name: "Header" }], textLayers: 0, truncated: true });
		expect(r[0]).toEqual({ part: "image", status: "unverified", foundIn: "the component is too large to read in full" });
	});
});

describe("anatomy read (plugin script)", () => {
	const icon = mk("COMPONENT", "Icon/Star", { id: "20:1", key: "k-star" });
	const variant = (i: number, extra: any[] = []) =>
		mk("COMPONENT", `Size=${i}`, { id: `30:${i}` }, [mk("TEXT", "label", { id: `31:${i}`, characters: "x" }), mk("FRAME", "label", { id: `32:${i}` }, []), ...extra]);
	const read = async (set: any) => {
		const page = mk("PAGE", "Components", { id: "0:9" }, [icon, set]);
		return (await runPluginScript(anatomyCode([set.id]), fakeFigma({ roots: [page] })))[set.id];
	};

	it("reads every variant of a large set (it used to stop at 24 without saying)", async () => {
		const last = mk("FRAME", "media slot", { id: "40:1" }, [instantiate(icon, "40:2", "icon")]);
		const set = mk("COMPONENT_SET", "Text", { id: "30:0" }, Array.from({ length: 108 }, (_, i) => variant(i + 1, i === 107 ? [last] : [])));
		const a = await read(set);
		expect(a.truncated).toBeUndefined();
		expect(a.textLayers).toBe(108);
		expect(a.layers).toEqual([
			{ name: "label", variant: "Size=1", text: true },
			{ name: "label", variant: "Size=1" },
			{ name: "media slot", variant: "Size=108" },
			{ name: "icon", variant: "Size=108" },
			{ name: "Icon/Star", variant: "Size=108" },
		]);
	});

	it("flags a read that stopped short", async () => {
		const big = mk("FRAME", "grid", { id: "50:1" }, Array.from({ length: 450 }, (_, i) => mk("RECTANGLE", `cell ${i}`, { id: `51:${i}` })));
		const one = mk("COMPONENT", "Heatmap", { id: "50:0" }, [big]);
		expect((await read(one)).truncated).toBe(true);
		const many = mk("COMPONENT_SET", "Matrix", { id: "60:0" }, Array.from({ length: 40 }, (_, v) => mk("COMPONENT", `V=${v}`, { id: `61:${v}` }, Array.from({ length: 300 }, (_, i) => mk("RECTANGLE", "cell", { id: `62:${v}-${i}` })))));
		expect((await read(many)).truncated).toBe(true);
	});
});

describe("audit of gap notes", () => {
	const audit = (gapDetails: any[]) => ({
		root: { id: "1:1", name: "Screen", type: "FRAME" },
		file: { name: "F", key: "F" },
		stats: { nodesVisited: 3, truncated: false, instances: 1, localInstances: 1, libraryInstances: 0, styledProps: 0, boundProps: 0, hardcoded: { color: 0, spacing: 0, radius: 0, typography: 0, effect: 0 }, gaps: gapDetails.length, imitations: 0, suspects: 0, newComponents: 0, handDrawnVectors: 0, instancesWithStyleOverrides: 0 },
		componentsUsed: [],
		gaps: gapDetails.map((g) => g.need),
		gapDetails,
		findings: [],
	});
	it("passes an explained gap for something the system lacks", async () => {
		const t = setup({ catalog: [comp("Gizmo")], audit: audit([{ nodeId: "9:1", need: "pagination", note: "Pagination for the orders table goes here; the system has no pagination component." }]) });
		const r = json(await t.figma_audit_adherence({ nodeId: "1:1" }));
		expect(r.pass).toBe(true);
		expect(r.gapNotes).toHaveLength(1);
	});
	it("warns on a gap note that doesn't explain anything", async () => {
		const t = setup({ catalog: [comp("Gizmo")], audit: audit([{ nodeId: "9:1", need: "pagination", note: "pagination" }]) });
		const r = json(await t.figma_audit_adherence({ nodeId: "1:1" }));
		expect(r.counts.byRule["gap-unexplained"]).toBe(1);
	});
	it("fails a gap note standing in for a component the system has", async () => {
		const t = setup({ catalog: [comp("Gizmo"), comp("Pagination")], audit: audit([{ nodeId: "9:1", need: "pagination", note: "Pagination for the orders table would go here, none in the system." }]) });
		const r = json(await t.figma_audit_adherence({ nodeId: "1:1" }));
		expect(r.pass).toBe(false);
		expect(r.findings.find((f: any) => f.rule === "gap-but-component-exists")).toMatchObject({ severity: "error", component: "Pagination" });
	});
});

describe("checkParts without layers", () => {
	it("never reports a part missing for a component whose layers weren't read (library)", () => {
		const r = checkParts(["image"], { properties: [{ name: "Title", type: "TEXT" }], variantAxes: [{ name: "Size", values: ["S", "L"] }] }, undefined);
		expect(r[0].status).toBe("unverified");
	});
});

describe("icon detection on the cached local catalog", () => {
	it("marks icon-like components so a table icon doesn't beat the data grid", async () => {
		const tools: Record<string, any> = {};
		const server = { getClientCapabilities: () => undefined, registerTool: (n: string, _c: any, h: any) => (tools[n] = h) };
		const catalog = [comp("Table"), comp("Table / Data Grid")];
		const conn = { executeCodeViaUI: async (code: string) => (code.includes("const VEC =") ? { success: true, result: ["k-Table"] } : { success: true, result: [] }) };
		registerAdherenceTools(server as any, { getDesktopConnector: async () => conn, getLocalCatalog: async () => catalog });
		const r = JSON.parse((await tools.figma_resolve_components({ needs: ["data table"], askUser: false })).content[0].text);
		expect(r.items[0]).toMatchObject({ status: "matched", component: { name: "Table / Data Grid" } });
	});
});
