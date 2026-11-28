/**
 * Plugin scripts (CONTEXT / MAP / INVENTORY / KEY_LOOKUP) against a fake Plugin
 * API, the REST providers against a fake REST API built from the same
 * document, and provider selection (spec §4.8, §4.9).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
	bridgeContext,
	bridgeInventory,
	bridgeKeyLookup,
	bridgeMap,
	getFigmaContext,
	getLintContexts,
	getMapCaptures,
	pickProvider,
	restContext,
	restInventory,
	restMap,
	runBridgeScript,
} from "../../src/core/codeconnect/figma-context";
import {
	buildContextScript,
	buildInventoryScript,
	buildKeyLookupScript,
	buildMapScript,
	jsonParam,
	SCRIPT_LABELS,
} from "../../src/core/codeconnect/figma-scripts";
import { clearLibraryCacheForTesting, resolveLibraryLocations } from "../../src/core/codeconnect/resolve-library";
import type { CapturedInstance, FigmaComponentContext } from "../../src/core/codeconnect/types";
import { fakeConnector, type FakeFigmaOptions, type FakeNodeInit, HTML_COMMENT, IMPORT_CALL, makeFigma, runScript } from "./fake-figma";
import { acmeDocument } from "./figma-doc";
import { makeRest } from "./fake-rest";
import { FILE_KEY, FIXTURES } from "./helpers";

// Some tests spawn real child processes or read whole fixture repos; under a loaded CI
// machine the default 5 s per test is too tight. Timing assertions inside stay explicit.
jest.setTimeout(60_000);

const LIB_KEY = "LibraryFileKey0001";

function fixtureContext(name: string): FigmaComponentContext {
	return JSON.parse(fs.readFileSync(path.join(FIXTURES, "figma-contexts", `${name}.json`), "utf8"));
}

afterEach(() => clearLibraryCacheForTesting());

describe("CONTEXT_SCRIPT", () => {
	it("set → base names, options, defaults, default variant; variant → set; instance → main → set", async () => {
		const { figma } = makeFigma(acmeDocument());
		const batch = await bridgeContext(fakeConnector(figma), ["10:30", "10:31", "20:2"], { publishTimeoutMs: 20 });
		expect(batch.fileKey).toBe(FILE_KEY);
		expect(batch.fileName).toBe("Acme UI");
		const [set, variant, inst] = batch.results;
		expect(set.ok && set.context?.resolvedFrom).toBe("set");
		const ctx = set.context as FigmaComponentContext;
		expect(ctx.properties.map((p) => [p.name, p.base, p.type])).toEqual([
			["Variant", "Variant", "VARIANT"],
			["Size", "Size", "VARIANT"],
			["State", "State", "VARIANT"],
			["Show Icon#12:3", "Show Icon", "BOOLEAN"],
			["Icon#12:4", "Icon", "INSTANCE_SWAP"],
			["Label#12:5", "Label", "TEXT"],
		]);
		expect(ctx.properties[1].options).toEqual(["Small", "Medium", "Large"]);
		expect(ctx.properties[1].defaultValue).toBe("Medium");
		expect(ctx.properties[3].defaultValue).toBe(false);
		expect(ctx.defaultVariant).toEqual({ id: "10:31", name: "Variant=Primary, Size=Medium, State=Default", values: { Variant: "Primary", Size: "Medium", State: "Default" } });
		expect(ctx.variantCount).toBe(3);
		expect(ctx.key).toBe("btnset");
		expect(ctx.publishStatus).toBe("CURRENT");

		expect(variant.context?.resolvedFrom).toBe("variant");
		expect(variant.context?.nodeId).toBe("10:30");
		expect(variant.main).toEqual({ id: "10:31", key: "btn-1", remote: false, name: "Variant=Primary, Size=Medium, State=Default" });

		expect(inst.context?.resolvedFrom).toBe("instance");
		expect(inst.context?.nodeId).toBe("10:30");
		expect(inst.main?.id).toBe("10:37");
		expect(inst.setKey).toBe("btnset");
	});

	it("matches the checked-in figma-contexts fixtures", async () => {
		const { figma } = makeFigma(acmeDocument());
		const names: Record<string, string> = { button: "10:30", card: "10:50", input: "10:70", "button-group": "10:90", "acme-button": "10:110", badge: "10:20" };
		const batch = await bridgeContext(fakeConnector(figma), Object.values(names), { publishTimeoutMs: 20 });
		Object.keys(names).forEach((name, i) => {
			expect(batch.results[i].context).toEqual(fixtureContext(name));
		});
	});

	it("remote main without parent → maybeVariant and server-side REST resolution to its set", async () => {
		const doc = acmeDocument();
		const { figma } = makeFigma(doc);
		const raw = await bridgeContext(fakeConnector(figma), ["20:5"], { publishTimeoutMs: 20 });
		expect(raw.results[0].maybeVariant).toBe(true);
		expect(raw.results[0].context?.partial).toMatch(/remote variant/);
		expect(raw.results[0].context?.properties.map((p) => p.base)).toEqual(["Size", "Label"]);

		// The library file holds the real set; REST resolves the key to it and refetches.
		const libDoc = acmeDocument({ fileKey: LIB_KEY });
		const api = makeRest(libDoc, {
			fileKey: LIB_KEY,
			published: { remotevariantkey: { file_key: LIB_KEY, node_id: "10:31", setNodeId: "10:30" } },
		});
		const { results } = await getFigmaContext(
			{ getDesktopConnector: async () => fakeConnector(figma), getFigmaAPI: async () => api, getConnectedFiles: () => [{ fileKey: FILE_KEY, isActive: true }] },
			{ targets: [{ nodeId: "20:5" }] },
		);
		expect(results[0].ok).toBe(true);
		expect(results[0].library).toEqual({ fileKey: LIB_KEY, nodeId: "10:30", by: "rest" });
		expect(results[0].context?.source).toBe("rest");
		expect(results[0].context?.type).toBe("COMPONENT_SET");
		expect(results[0].context?.partial).toBeUndefined();
		expect(results[0].context?.fileKey).toBe(LIB_KEY);
		expect(api.calls.map((c) => c.method)).toEqual(["getComponentByKey", "getNodes"]);
	});

	it("remote without a token → CC_REMOTE_UNRESOLVED", async () => {
		const { figma } = makeFigma(acmeDocument());
		const { results } = await getFigmaContext({ getDesktopConnector: async () => fakeConnector(figma) }, { targets: [{ nodeId: "20:5" }] });
		expect(results[0].ok).toBe(false);
		expect(results[0].error?.code).toBe("CC_REMOTE_UNRESOLVED");
		expect(results[0].error?.message).toMatch(/library_assets:read/);
	});

	it("descendants BFS: a shallow nested instance is kept when deep text nodes would exceed the cap; doesn't descend into instances/slots; visit counter stops at the cap", async () => {
		const deepTexts: FakeNodeInit[] = Array.from({ length: 70 }, (_, i) => ({ id: `60:${100 + i}`, type: "TEXT", name: `T${i}`, characters: "x" }));
		const comp: FakeNodeInit = {
			id: "60:1",
			type: "COMPONENT",
			name: "Deep",
			key: "deep",
			componentPropertyDefinitions: {},
			children: [
				{ id: "60:2", type: "FRAME", name: "Wrapper", children: deepTexts },
				{
					id: "60:3",
					type: "INSTANCE",
					name: "Shallow",
					mainId: "10:20",
					children: [{ id: "60:4", type: "TEXT", name: "InsideInstance", characters: "no" }],
				},
				{ id: "60:5", type: "SLOT", name: "Slot", children: [{ id: "60:6", type: "TEXT", name: "InsideSlot", characters: "no" }] },
			],
		};
		const { figma } = makeFigma({ pages: [{ name: "P", children: [comp, { id: "10:20", type: "COMPONENT", name: "Badge", key: "b" }] }] });
		const r = (await bridgeContext(fakeConnector(figma), ["60:1"])).results[0];
		const d = r.context?.descendants ?? [];
		expect(d).toHaveLength(60);
		expect(r.context?.descendantsTruncated).toBe(true);
		expect(d.map((x) => x.name)).toContain("Shallow");
		expect(d.map((x) => x.name)).toContain("Slot");
		expect(d.map((x) => x.name)).not.toContain("InsideInstance");
		expect(d.map((x) => x.name)).not.toContain("InsideSlot");
		expect(d.find((x) => x.name === "T0")?.path).toEqual(["Wrapper"]);

		const small = await runScript(buildContextScript({ ids: ["60:1"], maxVisit: 5 }), figma);
		const res = (small as { results: Array<{ component: { descendants: unknown[]; descendantsTruncated: boolean; layerNamesTruncated: boolean } }> }).results[0];
		expect(res.component.descendantsTruncated).toBe(true);
		expect(res.component.descendants.length).toBeLessThanOrEqual(5);
		expect(res.component.layerNamesTruncated).toBe(true);
	});

	it("drives includes slotContentId; SLOT name fallback when the key is absent", () => {
		const card = fixtureContext("card");
		const footer = card.properties.find((p) => p.base === "Footer");
		const content = card.properties.find((p) => p.base === "Content");
		expect(content?.drives).toEqual([{ field: "slotContentId", layerPath: ["Content"], layerType: "SLOT" }]);
		// The Footer SLOT layer has only a visible reference; its slotContentId came from the name.
		expect(footer?.drives).toEqual([{ field: "slotContentId", layerPath: ["Footer"], layerType: "SLOT" }]);
		expect(card.descendants.find((d) => d.name === "Footer")?.boundTo).toEqual({ visible: "Show Footer", slotContentId: "Footer" });
		expect(card.publishStatus).toBe("UNPUBLISHED");
	});

	it("publish status times out to unknown; FRAME → error; non-design editor → error", async () => {
		const hang: FakeNodeInit = { id: "70:1", type: "COMPONENT", name: "Slow", key: "slow", publishStatus: "hang", componentPropertyDefinitions: {} };
		const { figma } = makeFigma({ pages: [{ name: "P", children: [hang, { id: "70:2", type: "FRAME", name: "Frame" }] }] });
		const batch = await bridgeContext(fakeConnector(figma), ["70:1", "70:2", "70:9"], { publishTimeoutMs: 10 });
		expect(batch.results[0].context?.publishStatus).toBe("unknown");
		expect(batch.results[1].ok).toBe(false);
		expect(batch.results[1].error).toEqual({ code: "CC_NODE_NOT_COMPONENT", message: expect.stringMatching(/is a FRAME/) });
		expect(batch.results[2].error?.code).toBe("CC_NODE_NOT_FOUND");
		expect(batch.results[2].error?.message).toBe("Node 70:9 wasn't found in Acme UI.");

		const fj = makeFigma({ pages: [{ name: "P", children: [hang] }], editorType: "figjam" });
		await expect(bridgeContext(fakeConnector(fj.figma), ["70:1"])).rejects.toMatchObject({ code: "CC_SCRIPT_ERROR", message: expect.stringMatching(/figjam/) });
	});

	it("script-level { error } after a successful envelope surfaces as CC_SCRIPT_ERROR; failed envelope → CC_BRIDGE_FAILED", async () => {
		const ok = { executeCodeViaUI: async () => ({ success: true, result: { error: "Nothing is selected." } }) };
		await expect(runBridgeScript(ok, "return 1", 1000)).rejects.toMatchObject({ code: "CC_SCRIPT_ERROR", message: "Nothing is selected." });
		const failed = { executeCodeViaUI: async () => ({ success: false, error: "Execution timed out" }) };
		await expect(runBridgeScript(failed, "return 1", 1000)).rejects.toMatchObject({ code: "CC_BRIDGE_FAILED", message: "Execution timed out" });
		const threw = { executeCodeViaUI: async () => Promise.reject(new Error("No plugin connected")) };
		await expect(runBridgeScript(threw, "return 1", 1000)).rejects.toMatchObject({ code: "CC_BRIDGE_FAILED" });
	});

	it("parameters enter only through one JSON-encoded line", () => {
		const hostile = "1:2'); figma.closePlugin(); ('";
		const code = buildContextScript({ ids: [hostile] });
		const [label, pLine, ...rest] = code.split("\n");
		expect(label).toBe(SCRIPT_LABELS.context);
		expect(pLine).toBe(`const P = ${jsonParam({ ids: [hostile], maxDescendants: 60, maxLayerNames: 2000, maxVisit: 20000, wantPublishStatus: true, publishTimeoutMs: 3000 })};`);
		expect(rest.join("\n")).not.toContain(hostile);
		const ls = String.fromCharCode(0x2028);
		expect(jsonParam({ s: `a${ls}b</script>` })).toBe('{"s":"a\\u2028b\\u003c\\u002fscript\\u003e"}');
	});

	it("selection is used when the id is null", async () => {
		const { figma } = makeFigma(acmeDocument({ selection: ["20:3"] }));
		const r = (await bridgeContext(fakeConnector(figma), [null])).results[0];
		expect(r.requested).toBeNull();
		expect(r.context?.name).toBe("Card");
		const none = makeFigma(acmeDocument());
		const r2 = (await bridgeContext(fakeConnector(none.figma), [null])).results[0];
		expect(r2.error?.message).toMatch(/Nothing is selected/);
	});
});

describe("MAP_SCRIPT", () => {
	const docWithSelection = () => makeFigma(acmeDocument({ selection: ["20:1"] }));

	it("selection vs ids; empty selection error", async () => {
		const { figma } = docWithSelection();
		const viaSel = await bridgeMap(fakeConnector(figma), { ids: null, maxInstances: 100, includeNested: false });
		const viaIds = await bridgeMap(fakeConnector(figma), { ids: ["20:1"], maxInstances: 100, includeNested: false });
		expect(viaSel.instances.map((i) => i.id)).toEqual(["20:2", "20:3", "20:4", "20:5"]);
		expect(viaIds.instances).toEqual(viaSel.instances);
		const empty = makeFigma(acmeDocument());
		await expect(bridgeMap(fakeConnector(empty.figma), { ids: null, maxInstances: 100, includeNested: false })).rejects.toMatchObject({
			code: "CC_SCRIPT_ERROR",
			message: "Nothing is selected. Select a frame or instances in Figma, or pass nodeId.",
		});
	});

	it("captures props/refs/nested/texts/slots", async () => {
		const { figma } = docWithSelection();
		const { instances } = await bridgeMap(fakeConnector(figma), { ids: ["20:1"], maxInstances: 100, includeNested: false });
		const button = instances[0];
		expect(button.path).toEqual(["Checkout"]);
		expect(button.props).toEqual({
			Variant: { type: "VARIANT", value: "Primary" },
			Size: { type: "VARIANT", value: "Large" },
			State: { type: "VARIANT", value: "Disabled" },
			"Show Icon": { type: "BOOLEAN", value: true },
			Icon: { type: "INSTANCE_SWAP", value: "5:2" },
			Label: { type: "TEXT", value: "Save" },
		});
		expect(button.main).toEqual({ id: "10:37", name: "Variant=Primary, Size=Large, State=Disabled", key: "btn-3", remote: false, set: { id: "10:30", name: "Button", key: "btnset" } });
		expect(button.nested.map((n) => [n.name, n.refs])).toEqual([["Icon", { mainComponent: "Icon", visible: "Show Icon" }]]);
		expect(button.nested[0].main?.name).toBe("Icon/Plus");
		expect(button.texts).toEqual([{ name: "Label", path: [], characters: "Save" }]);
		const card = instances[1];
		expect(card.slots.map((s) => [s.name, s.prop, s.children.map((c) => c.name)])).toEqual([
			["Content", "Content", ["Badge"]],
			["Footer", "Footer", ["Button"]],
		]);
		expect(card.slots[0].children[0].props.Variant).toEqual({ type: "VARIANT", value: "Success" });
		// Slot children belong to the slot, not to nested.
		expect(card.nested).toEqual([]);
		const promo = instances[2];
		expect(promo.nested.map((n) => n.name)).toEqual(["Badge"]);
	});

	it("component root → virtual instance with default values", async () => {
		const { figma } = makeFigma(acmeDocument());
		const { instances } = await bridgeMap(fakeConnector(figma), { ids: ["10:30"], maxInstances: 100, includeNested: false });
		expect(instances).toHaveLength(1);
		expect(instances[0].kind).toBe("component");
		expect(instances[0].props.Size).toEqual({ type: "VARIANT", value: "Medium" });
		expect(instances[0].props["Show Icon"]).toEqual({ type: "BOOLEAN", value: false });
		expect(instances[0].main?.id).toBe("10:31");
		expect(instances[0].nested.map((n) => n.name)).toEqual(["Icon"]);
	});

	it("truncated past maxInstances; includeNested lists nested instances too", async () => {
		const { figma } = makeFigma(acmeDocument());
		const r = await bridgeMap(fakeConnector(figma), { ids: ["20:1"], maxInstances: 2, includeNested: false });
		expect(r.instances).toHaveLength(2);
		expect(r.truncated).toBe(true);
		const nested = await bridgeMap(fakeConnector(figma), { ids: ["20:1"], maxInstances: 100, includeNested: true });
		expect(nested.instances.map((i) => i.name)).toEqual(expect.arrayContaining(["Button", "Card", "Promo", "Remote Button", "Icon", "Badge"]));
		const tiny = await runScript(buildMapScript({ ids: ["20:1"], maxVisit: 3 }), figma);
		expect((tiny as { truncated: boolean }).truncated).toBe(true);
	});
});

describe("INVENTORY_SCRIPT and KEY_LOOKUP_SCRIPT", () => {
	it("excludes variants; marks private; publish budget", async () => {
		const { figma } = makeFigma(acmeDocument());
		const inv = await bridgeInventory(fakeConnector(figma), { maxComponents: 100, wantPublishStatus: true });
		const names = inv.components.map((c) => c.name);
		expect(names).toEqual(["Icon/Star", "Icon/Plus", "Button", "Card", "Badge", "Label", "Input", "ButtonGroup", "Acme Button", "Promo Banner", "_Internal"]);
		expect(names).not.toContain("Variant=Primary, Size=Medium, State=Default");
		expect(inv.components.find((c) => c.name === "_Internal")?.private).toBe(true);
		expect(inv.components.find((c) => c.name === "Card")?.publishStatus).toBe("UNPUBLISHED");
		expect(inv.components.find((c) => c.name === "Button")?.propertyCount).toBe(6);
		expect(inv.publishStatusComplete).toBe(true);
		expect(inv.components.find((c) => c.name === "Button")?.page).toBe("Components");

		const noBudget = await bridgeInventory(fakeConnector(figma), { maxComponents: 100, wantPublishStatus: true, publishBudgetMs: 0 });
		expect(noBudget.publishStatusComplete).toBe(false);
		expect(noBudget.components.every((c) => c.publishStatus === "unknown")).toBe(true);
		const capped = await bridgeInventory(fakeConnector(figma), { maxComponents: 3, wantPublishStatus: false });
		expect(capped.components).toHaveLength(3);
		expect(capped.truncated).toBe(true);
	});

	it("KEY_LOOKUP finds set ids for variant keys", async () => {
		const { figma } = makeFigma(acmeDocument());
		const found = await bridgeKeyLookup(fakeConnector(figma), FILE_KEY, ["btn-3", "card", "nope"]);
		expect(found.get("btn-3")).toEqual({ nodeId: "10:37", setNodeId: "10:30" });
		expect(found.get("card")).toEqual({ nodeId: "10:50" });
		expect(found.has("nope")).toBe(false);
	});
});

describe("REST providers", () => {
	it("REST context and REST map providers produce the same shapes from fixtures", async () => {
		const doc = acmeDocument();
		const { figma } = makeFigma(doc);
		const api = makeRest(doc);
		const bridge = await bridgeContext(fakeConnector(figma), ["10:30", "10:50", "10:70", "10:31", "20:2"], { publishTimeoutMs: 20 });
		const rest = await restContext(api, FILE_KEY, ["10:30", "10:50", "10:70", "10:31", "20:2"]);
		const shape = (c: FigmaComponentContext | undefined) =>
			c && {
				nodeId: c.nodeId,
				type: c.type,
				name: c.name,
				key: c.key,
				properties: c.properties,
				variantCount: c.variantCount,
				descendants: c.descendants,
				defaultVariant: c.defaultVariant,
				layerNames: [...c.layerNames].sort(),
				resolvedFrom: c.resolvedFrom,
			};
		bridge.results.forEach((b, i) => {
			expect(shape(rest.results[i].context)).toEqual(shape(b.context));
		});
		expect(rest.results[0].context?.source).toBe("rest");
		expect(rest.results[0].context?.publishStatus).toBe("unknown");

		const bridgeMapResult = await bridgeMap(fakeConnector(figma), { ids: ["20:1"], maxInstances: 100, includeNested: false });
		const restMapResult = await restMap(api, FILE_KEY, "20:1", { maxInstances: 100, includeNested: false });
		const strip = (c: CapturedInstance): unknown => ({ ...c, nested: c.nested.map(strip), slots: c.slots.map((s) => ({ ...s, children: s.children.map(strip) })) });
		expect(restMapResult.instances.map(strip)).toEqual(bridgeMapResult.instances.map(strip));
		expect(restMapResult.source).toBe("rest");
	});

	it("REST map of a component → virtual instance; depth limit is reported", async () => {
		const doc = acmeDocument();
		const api = makeRest(doc);
		const r = await restMap(api, FILE_KEY, "10:30", { maxInstances: 10, includeNested: false });
		expect(r.instances[0].kind).toBe("component");
		expect(r.instances[0].props.Size).toEqual({ type: "VARIANT", value: "Medium" });
		const deep: FakeNodeInit = { id: "80:1", type: "FRAME", name: "L0", children: [] };
		let cur = deep;
		for (let i = 1; i <= 14; i++) {
			const next: FakeNodeInit = { id: `80:${i + 1}`, type: "FRAME", name: `L${i}`, children: [] };
			cur.children = [next];
			cur = next;
		}
		const deepApi = makeRest({ pages: [{ name: "P", children: [deep] }] });
		const d = await restMap(deepApi, FILE_KEY, "80:1", { maxInstances: 10, includeNested: false });
		expect(d.truncated).toBe(true);
		expect(d.notes[0]).toMatch(/REST depth 12 reached/);
	});

	it("403 → CC_REST_FORBIDDEN with the needed scope; missing node → CC_NODE_NOT_FOUND per target", async () => {
		const api = makeRest(acmeDocument(), { failWith: 403 });
		await expect(restContext(api, FILE_KEY, ["10:30"])).rejects.toMatchObject({ code: "CC_REST_FORBIDDEN", hint: expect.stringMatching(/file_content:read/) });
		const ok = makeRest(acmeDocument());
		const r = await restContext(ok, FILE_KEY, ["99:99", "20:1"]);
		expect(r.results[0].error?.code).toBe("CC_NODE_NOT_FOUND");
		expect(r.results[1].error?.code).toBe("CC_NODE_NOT_COMPONENT");
	});

	it("REST inventory lists published sets and non-variant components", async () => {
		const inv = await restInventory(makeRest(acmeDocument()), FILE_KEY, { maxComponents: 100 });
		expect(inv.publishedOnly).toBe(true);
		expect(inv.components.map((c) => c.name)).toEqual(expect.arrayContaining(["Button", "Card", "_Internal"]));
		expect(inv.components.map((c) => c.name)).not.toContain("Variant=Primary, Size=Medium, State=Default");
	});
});

describe("provider selection and library resolution", () => {
	const doc = acmeDocument();
	const { figma } = makeFigma(doc);

	it("bridge when connected to the requested file; REST when the bridge is on another file; else CC_NOT_CONNECTED", async () => {
		const api = makeRest(doc);
		const deps = {
			getDesktopConnector: async () => fakeConnector(figma),
			getFigmaAPI: async () => api,
			getConnectedFiles: () => [{ fileKey: "OtherFileKey00001", isActive: true }],
		};
		expect((await pickProvider(deps, {})).kind).toBe("bridge");
		expect((await pickProvider(deps, { fileKey: FILE_KEY })).kind).toBe("rest");
		expect((await pickProvider({ ...deps, getConnectedFiles: () => [{ fileKey: FILE_KEY }] }, { fileKey: FILE_KEY })).kind).toBe("bridge");
		await expect(pickProvider({ getDesktopConnector: async () => Promise.reject(new Error("no")) }, {})).rejects.toMatchObject({ code: "CC_NOT_CONNECTED" });
		await expect(pickProvider({ getFigmaAPI: async () => api }, {})).rejects.toMatchObject({ code: "CC_NOT_CONNECTED" });
		await expect(pickProvider(deps, { fileKey: FILE_KEY, figmaSource: "bridge" })).rejects.toMatchObject({ code: "CC_NOT_CONNECTED" });
		expect((await pickProvider(deps, { figmaSource: "rest", fileKey: FILE_KEY })).kind).toBe("rest");

		const viaUrl = await getMapCaptures(deps, { figmaUrl: `https://www.figma.com/design/${FILE_KEY}/Acme?node-id=20-1` });
		expect(viaUrl.source).toBe("rest");
		expect(viaUrl.instances).toHaveLength(4);
	});

	it("without connected-file info, the bridge's own file key is checked and REST is used on a mismatch", async () => {
		const other = makeFigma(acmeDocument({ fileKey: "OtherFileKey00001" }));
		const api = makeRest(doc);
		const deps = { getDesktopConnector: async () => fakeConnector(other.figma), getFigmaAPI: async () => api };
		const r = await getMapCaptures(deps, { figmaUrl: `https://www.figma.com/design/${FILE_KEY}/Acme?node-id=20-1` });
		expect(r.source).toBe("rest");
		const lint = await getLintContexts(deps, FILE_KEY, ["10:30"]);
		expect(lint.source).toBe("rest");
	});

	it("lint contexts: variants, instances and missing nodes are reported, not resolved", async () => {
		const deps = { getDesktopConnector: async () => fakeConnector(figma) };
		const { contexts } = await getLintContexts(deps, FILE_KEY, ["10:30", "10:31", "20:2", "99:1", "20:1"]);
		expect((contexts.get(`${FILE_KEY}:10:30`) as FigmaComponentContext).name).toBe("Button");
		expect(contexts.get(`${FILE_KEY}:10:31`)).toEqual({ variantOf: "10:30" });
		expect(contexts.get(`${FILE_KEY}:20:2`)).toEqual({ notComponent: "INSTANCE" });
		expect(contexts.get(`${FILE_KEY}:99:1`)).toEqual({ missing: true });
		expect(contexts.get(`${FILE_KEY}:20:1`)).toEqual({ notComponent: "FRAME" });
	});

	it("library resolution: same file, connected library via KEY_LOOKUP, REST, cache, unresolved", async () => {
		const lookups: string[] = [];
		const keyLookup = async (fk: string, keys: string[]) => {
			lookups.push(fk);
			return bridgeKeyLookup(fakeConnector(figma), fk, keys);
		};
		const api = makeRest(doc, { published: { restonly: { file_key: LIB_KEY, node_id: "7:7" } } });
		const r = await resolveLibraryLocations(
			[
				{ key: "local", id: "1:1", remote: false, set: { id: "1:0" } },
				{ key: "btn-3", id: "X:1", remote: true },
				{ key: "restonly", id: "X:2", remote: true },
				{ key: "unknown", id: "X:3", remote: true, name: "Mystery" },
			],
			{ activeFileKey: "Consumer000000001", keyLookup, connectedFiles: [{ fileKey: "Consumer000000001" }, { fileKey: FILE_KEY }], docFileKeys: [FILE_KEY], api },
		);
		expect(r.get("local")).toEqual({ fileKey: "Consumer000000001", nodeId: "1:0", by: "same-file" });
		expect(r.get("btn-3")).toEqual({ fileKey: FILE_KEY, nodeId: "10:30", by: "connected-library" });
		expect(r.get("restonly")).toEqual({ fileKey: LIB_KEY, nodeId: "7:7", by: "rest" });
		expect(r.get("unknown")).toEqual({ unresolved: expect.stringMatching(/isn't published/) });
		expect(lookups).toEqual([FILE_KEY]);
		// Second call: served from the cache, no lookups.
		const again = await resolveLibraryLocations([{ key: "btn-3", id: "X:1", remote: true }], { activeFileKey: null });
		expect(again.get("btn-3")).toEqual({ fileKey: FILE_KEY, nodeId: "10:30", by: "connected-library" });
		const none = await resolveLibraryLocations([{ key: "zzz", id: "X:9", remote: true, name: "Zed" }], { activeFileKey: null });
		expect(none.get("zzz")).toEqual({ unresolved: expect.stringMatching(/isn't open in Figma with the Desktop Bridge, and looking it up over REST \(library_assets:read\) wasn't possible/) });
		// Both modes reach this text, so it names no Local-only setting.
		expect(JSON.stringify(none.get("zzz"))).not.toContain("FIGMA_ACCESS_TOKEN");
	});
});

// ---------------------------------------------------------------------------
// Review fixes (regressions)
// ---------------------------------------------------------------------------

describe("review fixes", () => {
	it("without a connected-file list (Cloud) a requested file is never routed; it's verified instead. With the list it's routed.", async () => {
		const { figma } = makeFigma(acmeDocument());
		const connector = fakeConnector(figma);
		const cloud = await pickProvider({ getDesktopConnector: async () => connector }, { fileKey: FILE_KEY });
		expect(cloud).toMatchObject({ kind: "bridge", verify: true });
		expect("routeKey" in cloud && cloud.routeKey).toBeFalsy();
		const local = await pickProvider({ getDesktopConnector: async () => connector, getConnectedFiles: () => [{ fileKey: FILE_KEY }] }, { fileKey: FILE_KEY });
		expect(local).toMatchObject({ kind: "bridge", routeKey: FILE_KEY, verify: false });
		const plain = await pickProvider({ getDesktopConnector: async () => connector }, {});
		expect(plain).toMatchObject({ kind: "bridge", verify: false });
	});

	it("REST map of a variant root matches the bridge: main.set is the set, props come from the set's definitions", async () => {
		const doc = acmeDocument();
		const { figma } = makeFigma(doc);
		const bridge = (await bridgeMap(fakeConnector(figma), { ids: ["10:31"], maxInstances: 10, includeNested: false })).instances[0];
		const rest = (await restMap(makeRest(doc), FILE_KEY, "10:31", { maxInstances: 10, includeNested: false })).instances[0];
		expect(rest.main).toEqual(bridge.main);
		expect(rest.main?.set).toEqual({ id: "10:30", name: "Button", key: "btnset" });
		expect(rest.props).toEqual(bridge.props);
		expect(rest.id).toBe("10:31");
		// A failing set fetch still keeps the set id (enough to find the doc).
		const flaky = makeRest(doc);
		const getNodes = flaky.getNodes.bind(flaky);
		let n = 0;
		flaky.getNodes = async (...a: Parameters<typeof getNodes>) => {
			if (n++ > 0) throw new Error("Figma API error (500): flaky");
			return getNodes(...a);
		};
		const partial = (await restMap(flaky, FILE_KEY, "10:31", { maxInstances: 10, includeNested: false })).instances[0];
		expect(partial.main?.set?.id).toBe("10:30");
	});

	it("INVENTORY: a stalled getPublishStatusAsync can't hold the script past its budget; that item is unknown and the result says so", async () => {
		const hang: FakeNodeInit = { id: "70:1", type: "COMPONENT", name: "Slow", key: "slow", publishStatus: "hang", componentPropertyDefinitions: {} };
		const fine: FakeNodeInit = { id: "70:2", type: "COMPONENT", name: "Fine", key: "fine", componentPropertyDefinitions: {} };
		const { figma } = makeFigma({ pages: [{ name: "P", children: [hang, fine] }] });
		// The plugin's own timeout would be 120 s; the race below fails the test instead of hanging it.
		const run = runScript(buildInventoryScript({ maxComponents: 10, wantPublishStatus: true, publishBudgetMs: 2_000, publishTimeoutMs: 50 }), figma);
		const raced = await Promise.race([run, new Promise((r) => setTimeout(() => r("still running"), 20_000))]);
		expect(raced).not.toBe("still running");
		const inv = raced as { components: Array<{ name: string; publishStatus: string }>; publishStatusComplete: boolean };
		expect(inv.components.find((c) => c.name === "Slow")?.publishStatus).toBe("unknown");
		expect(inv.components.find((c) => c.name === "Fine")?.publishStatus).toBe("CURRENT");
		expect(inv.publishStatusComplete).toBe(false);
	});

	it("the Desktop Bridge's activity log labels each script by its fixed first line (the read-only context script never reads as 'Set text')", () => {
		const html = fs.readFileSync(path.join(__dirname, "..", "..", "figma-desktop-bridge", "ui.html"), "utf8");
		const start = html.indexOf("var FIGMA_API_PATTERNS");
		const end = html.indexOf("// Wrap sendPluginCommand");
		expect(start).toBeGreaterThan(0);
		expect(end).toBeGreaterThan(start);
		const summarise = new Function(`var COMMAND_LABELS = {};\n${html.slice(start, end)}\nreturn summariseCommand;`)() as (t: string, p: { code: string }) => string;
		const scripts: Array<[string, string]> = [
			[buildContextScript({ ids: ["1:2"] }), SCRIPT_LABELS.context],
			[buildContextScript({ ids: [null] }), SCRIPT_LABELS.context],
			[buildMapScript({ ids: ["1:2"] }), SCRIPT_LABELS.map],
			[buildInventoryScript({}), SCRIPT_LABELS.inventory],
			[buildKeyLookupScript({ keys: ["k"] }), SCRIPT_LABELS.keyLookup],
		];
		for (const [code, label] of scripts) {
			expect(code.split("\n")[0]).toBe(label);
			const shown = summarise("EXECUTE_CODE", { code });
			expect(shown).toBe(label.replace(/^\/\/\s*/, ""));
			expect(shown).not.toMatch(/^Set |Create|Remove/);
		}
		for (const label of Object.values(SCRIPT_LABELS)) expect(label.replace(/^\/\/\s*/, "").length).toBeLessThanOrEqual(60);
	});

	it("lint contexts: a bridge call that fails mid-lint falls back to REST when a token is set", async () => {
		const doc = acmeDocument();
		const broken = { executeCodeViaUI: async () => ({ success: false, error: "Execution timed out after 30000ms" }) };
		const api = makeRest(doc);
		const r = await getLintContexts(
			{ getDesktopConnector: async () => broken, getFigmaAPI: async () => api, getConnectedFiles: () => [{ fileKey: FILE_KEY }] },
			FILE_KEY,
			["10:30", "10:31"],
		);
		expect(r.source).toBe("rest");
		expect(r.contexts.get(`${FILE_KEY}:10:30`)).toMatchObject({ name: "Button" });
		expect(r.contexts.get(`${FILE_KEY}:10:31`)).toEqual({ variantOf: "10:30" });
		await expect(
			getLintContexts({ getDesktopConnector: async () => broken, getConnectedFiles: () => [{ fileKey: FILE_KEY }] }, FILE_KEY, ["10:30"]),
		).rejects.toMatchObject({ code: "CC_BRIDGE_FAILED" });
		await expect(
			getLintContexts({ getDesktopConnector: async () => broken, getFigmaAPI: async () => api, getConnectedFiles: () => [{ fileKey: FILE_KEY }] }, FILE_KEY, ["10:30"], { figmaSource: "bridge" }),
		).rejects.toMatchObject({ code: "CC_BRIDGE_FAILED" });
	});
});

describe("Figma's sandbox rule: no import( text in any script", () => {
	// Found live 2026-11-28: Design files refuse a whole script whose source contains "import" + "("
	// ("Syntax error: possible import expression rejected"), even inside a string. runScript in
	// fake-figma.ts refuses such scripts the same way, so every bridge test here enforces the rule.
	// Plus the forms Realms-shim's checks also refuse (not verified live): import before // or /*, and HTML comments.
	const ODD = [
		"import (x)",
		"Import(CSV)",
		"reimport  (old)",
		"import\t(x)",
		"dynamic import\n(x)",
		"reimport/**/(legacy)",
		"import // x",
		"import/*x*/",
		"a <!-- b",
		"c --> d",
	];

	/** A library whose names, options, descriptions, keys and texts all contain import( forms. */
	function importDoc(): FakeFigmaOptions {
		const set: FakeNodeInit = {
			id: "70:1",
			type: "COMPONENT_SET",
			name: "Button import (x)",
			key: "set import (x)",
			description: "Use for IMPORT(CSV) rows",
			defaultVariantId: "70:2",
			componentPropertyDefinitions: {
				"Mode import (x)": { type: "VARIANT", defaultValue: "import (x)", variantOptions: ["import (x)", "reimport  (old)"] },
				"Label import (x)#1:2": { type: "TEXT", defaultValue: "dynamic import\n(x)" },
			},
			children: [
				{
					id: "70:2",
					type: "COMPONENT",
					name: "Mode import (x)=import (x)",
					key: "variant import (x)",
					variantProperties: { "Mode import (x)": "import (x)" },
					children: [
						{
							id: "70:3",
							type: "TEXT",
							name: "label import (x)",
							characters: "dynamic import\n(x)",
							componentPropertyReferences: { characters: "Label import (x)#1:2" },
						},
					],
				},
				{
					id: "70:4",
					type: "COMPONENT",
					name: "Mode import (x)=reimport  (old)",
					key: "variant reimport (old)",
					variantProperties: { "Mode import (x)": "reimport  (old)" },
					children: [],
				},
			],
		};
		const instance: FakeNodeInit = {
			id: "71:2",
			type: "INSTANCE",
			name: "import (x) instance",
			mainId: "70:4",
			componentProperties: {
				"Mode import (x)": { type: "VARIANT", value: "reimport  (old)" },
				"Label import (x)#1:2": { type: "TEXT", value: "Import(CSV)" },
			},
			children: [{ id: "71:3", type: "TEXT", name: "label import (x)", characters: "Import(CSV)" }],
		};
		return {
			fileName: "Library import (x)",
			pages: [{ name: "Page import (x)", children: [set, { id: "71:1", type: "FRAME", name: "Screen import (x)", children: [instance] }] }],
		};
	}

	it("the fake sandbox refuses import( text like a Design file does", async () => {
		await expect(runScript("const s = 'import (x)'; return s;", {})).rejects.toThrow("possible import expression rejected");
		await expect(runScript("const s = 'import // x'; return s;", {})).rejects.toThrow("possible import expression rejected");
		await expect(runScript("const s = 'import /* x */'; return s;", {})).rejects.toThrow("possible import expression rejected");
		await expect(runScript("const s = 'a --> b'; return s;", {})).rejects.toThrow("possible html comment syntax rejected");
		await expect(runScript("return 1;", {})).resolves.toBe(1);
	});

	it("payload ids and keys with import( are escaped and decode to the same values", async () => {
		const { figma } = makeFigma(importDoc());
		const scripts = [
			buildContextScript({ ids: ODD }),
			buildMapScript({ ids: ODD }),
			buildKeyLookupScript({ keys: ODD }),
			buildInventoryScript({}),
		];
		for (const code of scripts) {
			expect(IMPORT_CALL.test(code)).toBe(false);
			expect(HTML_COMMENT.test(code)).toBe(false);
			// Every "(", "/", "<" and ">" in the payload line is escaped, whatever sits between "import" and it.
			expect(code.split("\n")[1]).not.toMatch(/[(/<>]/);
		}
		expect(jsonParam({ s: "import (x)" })).toBe('{"s":"import \\u0028x)"}');
		expect(jsonParam({ s: "import // x" })).toBe('{"s":"import \\u002f\\u002f x"}');
		// The escapes decode back to the same data.
		for (const s of ODD) expect(JSON.parse(jsonParam({ s }))).toEqual({ s });

		// The ids reach the script intact: each comes back in its not-found message.
		const ctx = (await runScript(buildContextScript({ ids: ODD, publishTimeoutMs: 20 }), figma)) as { results: Array<{ requested: string; error: string }> };
		expect(ctx.results.map((r) => r.requested)).toEqual(ODD);
		expect(ctx.results[0].error).toBe("Node import (x) wasn't found in Library import (x).");
		const map = (await runScript(buildMapScript({ ids: ["import (x)"] }), figma)) as { error: string };
		expect(map.error).toBe("Node import (x) wasn't found in Library import (x).");
		const keys = (await runScript(buildKeyLookupScript({ keys: ["set import (x)", "variant import (x)", ...ODD] }), figma)) as { found: Record<string, unknown> };
		expect(keys.found).toEqual({ "set import (x)": { nodeId: "70:1" }, "variant import (x)": { nodeId: "70:2", setNodeId: "70:1" } });
	});

	it("component, property, option and layer names with import( round-trip through every script", async () => {
		const { figma } = makeFigma(importDoc());
		const conn = fakeConnector(figma);

		const batch = await bridgeContext(conn, ["70:1", "71:2"], { publishTimeoutMs: 20 });
		const [set, inst] = batch.results;
		expect(batch.fileName).toBe("Library import (x)");
		expect(set.ok && set.context?.name).toBe("Button import (x)");
		expect(set.context?.description).toBe("Use for IMPORT(CSV) rows");
		expect(set.context?.properties.map((p) => [p.name, p.base, p.type, p.defaultValue])).toEqual([
			["Mode import (x)", "Mode import (x)", "VARIANT", "import (x)"],
			["Label import (x)#1:2", "Label import (x)", "TEXT", "dynamic import\n(x)"],
		]);
		expect(set.context?.properties[0].options).toEqual(["import (x)", "reimport  (old)"]);
		expect(set.context?.defaultVariant?.values).toEqual({ "Mode import (x)": "import (x)" });
		expect(set.context?.descendants).toEqual([
			expect.objectContaining({ name: "label import (x)", characters: "dynamic import\n(x)", boundTo: { characters: "Label import (x)" } }),
		]);
		expect(set.context?.layerNames).toEqual(["label import (x)"]);
		expect(inst.context?.resolvedFrom).toBe("instance");
		expect(inst.main?.name).toBe("Mode import (x)=reimport  (old)");

		const map = await bridgeMap(conn, { ids: ["71:1"], maxInstances: 10, includeNested: false });
		expect(map.instances).toHaveLength(1);
		expect(map.instances[0]).toMatchObject({
			name: "import (x) instance",
			path: ["Screen import (x)"],
			props: { "Mode import (x)": { type: "VARIANT", value: "reimport  (old)" }, "Label import (x)": { type: "TEXT", value: "Import(CSV)" } },
			texts: [{ name: "label import (x)", path: [], characters: "Import(CSV)" }],
		});
		expect(map.instances[0].main).toMatchObject({ name: "Mode import (x)=reimport  (old)", set: { name: "Button import (x)", key: "set import (x)" } });

		const inv = await bridgeInventory(conn, { maxComponents: 10, wantPublishStatus: false });
		expect(inv.components.map((c) => [c.name, c.key, c.page, c.description])).toEqual([
			["Button import (x)", "set import (x)", "Page import (x)", "Use for IMPORT(CSV) rows"],
		]);

		const keys = await bridgeKeyLookup(conn, FILE_KEY, ["variant reimport (old)"]);
		expect(keys.get("variant reimport (old)")).toEqual({ nodeId: "70:4", setNodeId: "70:1" });

		// Every script the bridge received obeyed the rule (the fake would have refused it otherwise).
		expect(conn.calls.length).toBe(4);
		for (const c of conn.calls) expect(IMPORT_CALL.test(c.code)).toBe(false);
	});

	it("no fixed label or static script text contains import(", () => {
		for (const label of Object.values(SCRIPT_LABELS)) expect({ label, hasImportCall: IMPORT_CALL.test(label) }).toEqual({ label, hasImportCall: false });
		const defaults = [buildContextScript({ ids: [null] }), buildMapScript({ ids: null }), buildInventoryScript({}), buildKeyLookupScript({ keys: [] })];
		for (const code of defaults) expect(IMPORT_CALL.test(code)).toBe(false);
	});
});
