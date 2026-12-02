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
function setup(opts: { catalog: any[]; anatomy?: any; audit?: any }) {
	const tools: Record<string, Handler> = {};
	const server = { getClientCapabilities: () => undefined, registerTool: (n: string, _c: any, h: Handler) => (tools[n] = h) };
	const conn = {
		executeCodeViaUI: async (code: string) => {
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
		expect(r.ai_instruction).toBeUndefined();
		expect(r.gapNotes.map((g: any) => g.name)).toEqual(["GAP: pagination"]);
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
		expect(card.missingParts[0].placeholderNote).toBe('image: "Card" has no property, variant or layer named for it, and no slot or swap to hold it. This is where the image would go.');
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

	it("a SLOT or INSTANCE_SWAP property keeps a part unverified with the layers read too", () => {
		const layers = { layers: [{ name: "Header" }], textLayers: 0 };
		expect(checkParts(["image"], { properties: [{ name: "Content", type: "SLOT" }] }, layers)[0]).toEqual({ part: "image", status: "unverified", foundIn: 'may fit slot "Content"' });
		expect(checkParts(["badge"], { properties: [{ name: "Icon", type: "INSTANCE_SWAP" }] }, layers)[0]).toEqual({ part: "badge", status: "unverified", foundIn: 'may fit swap "Icon"' });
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
