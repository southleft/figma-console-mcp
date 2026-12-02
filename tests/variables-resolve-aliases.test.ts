/**
 * figma_get_variables resolveAliases: the value under each mode name must be
 * that mode's value.
 *
 * Every alias target used to be read in its own collection's DEFAULT mode,
 * also when the chain stayed in, or came back to, the collection being
 * resolved. Seen on a real library: "semantic/color/layer/control" came back as
 * Light #FFFFFF, Dark #E6E6E6, Accent #E6E6E6, while the variable it points to
 * in the same collection is Light #E6E6E6, Dark #444444, Accent #001F42 — the
 * Dark and Accent entries were the target's Light value.
 */
import { registerFigmaAPITools, resolveVariableAliases } from "../src/core/figma-tools";

const hex = (h: string) => {
	const n = parseInt(h.slice(1), 16);
	return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255, a: 1 };
};
const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });
const color = (id: string, name: string, collection: string, valuesByMode: Record<string, unknown>) => ({
	id,
	name,
	resolvedType: "COLOR",
	variableCollectionId: collection,
	valuesByMode,
});
const collection = (id: string, name: string, modes: Array<[string, string]>, extra: Record<string, unknown> = {}) => ({
	id,
	name,
	modes: modes.map(([modeId, modeName]) => ({ modeId, name: modeName })),
	defaultModeId: modes[0][0],
	...extra,
});

function resolve(variables: any[], collections: any[], ids?: string[]) {
	const out = resolveVariableAliases(
		ids ? variables.filter((v) => ids.includes(v.id)) : variables,
		new Map(variables.map((v) => [v.id, v])),
		new Map(collections.map((c) => [c.id, c])),
	);
	const byName: Record<string, Record<string, unknown>> = {};
	for (const v of out) byName[v.name] = Object.fromEntries(Object.entries(v.resolvedValuesByMode).map(([mode, r]: [string, any]) => [mode, r.value]));
	return byName;
}

describe("resolveVariableAliases: each mode's own value", () => {
	const scheme = collection("S", "Color Scheme", [["l", "Light"], ["d", "Dark"], ["a", "Accent"]]);

	it("reads an alias target of the same collection in the mode being resolved", () => {
		const vars = [
			color("strong", "background/strong", "S", { l: hex("#E6E6E6"), d: hex("#444444"), a: hex("#001F42") }),
			color("control", "layer/control", "S", { l: hex("#FFFFFF"), d: alias("strong"), a: alias("strong") }),
		];
		expect(resolve(vars, [scheme]).control).toBeUndefined();
		expect(resolve(vars, [scheme])["layer/control"]).toEqual({ Light: "#FFFFFF", Dark: "#444444", Accent: "#001F42" });
	});

	it("keeps that mode when the chain leaves the collection and comes back to it", () => {
		// layer/control (Color Scheme) -> Contrast -> background/strong (Color Scheme)
		const contrast = collection("K", "Contrast", [["k", "Default"], ["h", "High"]]);
		const vars = [
			color("strong", "background/strong", "S", { l: hex("#E6E6E6"), d: hex("#444444"), a: hex("#001F42") }),
			color("via", "contrast/layer/control", "K", { k: alias("strong"), h: hex("#000000") }),
			color("control", "layer/control", "S", { l: hex("#FFFFFF"), d: alias("via"), a: alias("via") }),
		];
		expect(resolve(vars, [scheme, contrast])["layer/control"]).toEqual({ Light: "#FFFFFF", Dark: "#444444", Accent: "#001F42" });
	});

	it("follows a chain of several aliases inside the collection, mode by mode", () => {
		const vars = [
			color("p", "primitive", "S", { l: hex("#111111"), d: hex("#222222"), a: hex("#333333") }),
			color("m", "middle", "S", { l: alias("p"), d: alias("p"), a: alias("p") }),
			color("t", "top", "S", { l: alias("m"), d: alias("m"), a: alias("m") }),
		];
		expect(resolve(vars, [scheme]).top).toEqual({ Light: "#111111", Dark: "#222222", Accent: "#333333" });
	});

	it("reads a target in ANOTHER collection in that collection's default mode", () => {
		// Nothing says which mode of the other collection applies: its default it is.
		const primitives = collection("P", "Primitives", [["p1", "Brand A"], ["p2", "Brand B"]]);
		const vars = [
			color("blue", "blue/500", "P", { p1: hex("#0000FF"), p2: hex("#00FFFF") }),
			color("accent", "accent", "S", { l: alias("blue"), d: alias("blue"), a: alias("blue") }),
		];
		expect(resolve(vars, [scheme, primitives]).accent).toEqual({ Light: "#0000FF", Dark: "#0000FF", Accent: "#0000FF" });
	});

	it("resolves the parts of a composed color in the mode being resolved", () => {
		const vars = [
			color("grey", "grey", "S", { l: hex("#262626"), d: hex("#FFFFFF"), a: hex("#262626") }),
			color("overlay", "overlay", "S", {
				l: { color: alias("grey"), opacity: 50 },
				d: { color: alias("grey"), opacity: 20 },
				a: { color: alias("grey"), opacity: 50 },
			}),
		];
		expect(resolve(vars, [scheme]).overlay).toEqual({ Light: "#26262680", Dark: "#FFFFFF33", Accent: "#26262680" });
	});

	it("still stops at a circular alias", () => {
		const vars = [
			color("x", "x", "S", { l: alias("y"), d: alias("y"), a: alias("y") }),
			color("y", "y", "S", { l: alias("x"), d: alias("x"), a: alias("x") }),
		];
		expect(resolve(vars, [scheme]).x).toEqual({ Light: null, Dark: null, Accent: null });
	});
});

describe("resolveVariableAliases: extended collections", () => {
	// A brand theme extends the base collection: its modes map to the parent's,
	// and it overrides one primitive in its dark mode only.
	const base = collection("P", "Theme", [["l", "Light"], ["d", "Dark"]]);
	const brand = collection("E", "Theme (Brand)", [["el", "Light"], ["ed", "Dark"]], {
		isExtension: true,
		parentVariableCollectionId: "P",
		variableOverrides: { surface: { ed: hex("#101820") } },
		variableIds: ["surface", "card"],
	});
	brand.modes[0] = { ...brand.modes[0], parentModeId: "l" } as any;
	brand.modes[1] = { ...brand.modes[1], parentModeId: "d" } as any;
	const vars = [
		color("surface", "surface", "P", { l: hex("#FFFFFF"), d: hex("#000000") }),
		color("card", "card", "P", { l: alias("surface"), d: alias("surface") }),
	];

	it("resolves an alias as the extended collection sees its target: parent mode, own overrides", () => {
		// The variable as it appears in the extended collection (its values keyed by that collection's modes).
		const cardInBrand = { ...vars[1], variableCollectionId: "E", definedInCollectionId: "P", valuesByMode: { el: alias("surface"), ed: alias("surface") } };
		const out = resolveVariableAliases([cardInBrand], new Map(vars.map((v) => [v.id, v])), new Map([base, brand].map((c) => [c.id, c])));
		const values = Object.fromEntries(Object.entries(out[0].resolvedValuesByMode).map(([m, r]: [string, any]) => [m, r.value]));
		expect(values).toEqual({ Light: "#FFFFFF", Dark: "#101820" });
	});

	it("leaves the base collection's own values alone", () => {
		expect(resolve(vars, [base, brand]).card).toEqual({ Light: "#FFFFFF", Dark: "#000000" });
	});
});

// ---------------------------------------------------------------------------
// aliasTo: which variable, when several share the name
//
// A library can hold "semantic/color/background/weak" in two collections, the
// one aliasing the other. aliasTo was the bare name, so the row read as an
// alias to itself.
// ---------------------------------------------------------------------------

describe("resolveVariableAliases: aliasTo names the collection when the name is not unique", () => {
	const scheme = collection("S", "Color Scheme", [["l", "Light"], ["d", "Dark"]]);
	const contrast = collection("K", "Contrast", [["k", "Default"]]);
	const aliasTo = (variables: any[], collections: any[], id: string) => {
		const [row] = resolveVariableAliases(
			variables.filter((v) => v.id === id),
			new Map(variables.map((v) => [v.id, v])),
			new Map(collections.map((c) => [c.id, c])),
		);
		return Object.fromEntries(Object.entries(row.resolvedValuesByMode).map(([mode, r]: [string, any]) => [mode, r.aliasTo]));
	};

	it("writes Collection/name for a target whose name exists in two collections", () => {
		const vars = [
			color("weakK", "semantic/color/background/weak", "K", { k: hex("#F5F5F5") }),
			color("weakS", "semantic/color/background/weak", "S", { l: alias("weakK"), d: hex("#222222") }),
		];
		// was "semantic/color/background/weak": the row's own name
		expect(aliasTo(vars, [scheme, contrast], "weakS")).toEqual({ Light: "Contrast/semantic/color/background/weak", Dark: undefined });
	});

	it("keeps the bare name when it is the only variable called that", () => {
		const vars = [
			color("grey", "primitive/grey/100", "K", { k: hex("#F5F5F5") }),
			color("weakK", "semantic/color/background/weak", "K", { k: alias("grey") }),
			color("weakS", "semantic/color/background/weak", "S", { l: alias("grey"), d: alias("grey") }),
		];
		expect(aliasTo(vars, [scheme, contrast], "weakS")).toEqual({ Light: "primitive/grey/100", Dark: "primitive/grey/100" });
	});

	it("adds the id when two collections share their name as well", () => {
		const twin = collection("K2", "Contrast", [["k2", "Default"]]);
		const vars = [
			color("weakK", "background/weak", "K", { k: hex("#F5F5F5") }),
			color("weakK2", "background/weak", "K2", { k2: hex("#EEEEEE") }),
			color("weakS", "background/weak", "S", { l: alias("weakK"), d: alias("weakK2") }),
		];
		expect(aliasTo(vars, [scheme, contrast, twin], "weakS")).toEqual({ Light: "Contrast/background/weak (weakK)", Dark: "Contrast/background/weak (weakK2)" });
	});
});

// ---------------------------------------------------------------------------
// Through the tool: every row shape gets its values
//
// verbosity "inventory" with resolveAliases returned resolvedValuesByMode {}
// for every variable: inventory rows name their collection `collectionId`, and
// the resolver looked for `variableCollectionId`. The rows of an extended
// collection came back empty at inventory and summary for a second reason:
// their values live on the parent collection, under the parent's mode ids.
// ---------------------------------------------------------------------------

/** The value per mode name, whichever way the row writes it ({ value } or bare). */
const valuesOf = (row: any): Record<string, unknown> =>
	Object.fromEntries(
		Object.entries(row?.resolvedValuesByMode ?? {}).map(([mode, r]: [string, any]) => [mode, r !== null && typeof r === "object" && "value" in r ? r.value : r]),
	);

const FILE_URL = "https://www.figma.com/design/abc123/Test-File";

function desktopFixture() {
	const variables = [
		color("strong", "background/strong", "S", { l: hex("#E6E6E6"), d: hex("#444444") }),
		color("control", "layer/control", "S", { l: hex("#FFFFFF"), d: alias("strong") }),
		{ id: "pad", name: "space/pad", resolvedType: "FLOAT", variableCollectionId: "S", valuesByMode: { l: 8, d: 12 } },
	];
	const ids = variables.map((v) => v.id);
	const variableCollections = [
		{ ...collection("S", "Color Scheme", [["l", "Light"], ["d", "Dark"]]), variableIds: ids },
		{ ...collection("E", "Brand theme", [["el", "Light"], ["ed", "Dark"]]), variableIds: ids },
	];
	// What the Plugin API adds for the extended collection: it overrides one value.
	const extensions = [{
		id: "E", name: "Brand theme", isExtension: true, parentVariableCollectionId: "S", rootVariableCollectionId: "S", defaultModeId: "el",
		modes: [{ modeId: "el", name: "Light", parentModeId: "l" }, { modeId: "ed", name: "Dark", parentModeId: "d" }],
		variableIds: ids,
		variableOverrides: { strong: { ed: hex("#101820") } },
	}];
	return { variables, variableCollections, extensions };
}

function desktopTool() {
	const f = desktopFixture();
	const payload = () => JSON.parse(JSON.stringify({ success: true, variables: f.variables, variableCollections: f.variableCollections }));
	const tools: Record<string, any> = {};
	const server = { registerTool: (name: string, ...rest: any[]) => { tools[name] = rest[rest.length - 1]; } };
	const connector = {
		getTransportType: () => "websocket",
		getVariablesFromPluginUI: jest.fn(async () => payload()),
		getVariables: jest.fn(async () => payload()),
		executeCodeViaUI: jest.fn(async () => ({ success: true, result: JSON.parse(JSON.stringify(f.extensions)) })),
	};
	registerFigmaAPITools(server as any, async () => ({}) as any, () => FILE_URL, new Map(), undefined, async () => connector as any);
	return async (args: any) => {
		const res = await tools.figma_get_variables({ includePublished: false, enrich: false, ...args });
		const body = JSON.parse(res.content[0].text);
		return body.data ?? body;
	};
}

describe.each([
	["freshly fetched", false],
	["served from cache", true],
])("figma_get_variables resolveAliases, every verbosity (%s)", (_label, warmCache) => {
	async function call(args: any) {
		const get = desktopTool();
		if (warmCache) await get({ format: "summary" });
		const data = await get({ format: "filtered", resolveAliases: true, ...args });
		return Object.fromEntries(data.variables.map((v: any) => [v.name, v]));
	}

	it("inventory rows carry their values (were: resolvedValuesByMode {})", async () => {
		const rows = await call({ verbosity: "inventory" });
		expect(rows["layer/control"].collectionId).toBe("S");
		expect(valuesOf(rows["layer/control"])).toEqual({ Light: "#FFFFFF", Dark: "#444444" });
		// no resolvedType on an inventory row: the color still reads as a hex string
		expect(valuesOf(rows["background/strong"])).toEqual({ Light: "#E6E6E6", Dark: "#444444" });
		expect(valuesOf(rows["space/pad"])).toEqual({ Light: 8, Dark: 12 });
	});

	it("summary rows carry their values", async () => {
		const rows = await call({ verbosity: "summary" });
		expect(valuesOf(rows["layer/control"])).toEqual({ Light: "#FFFFFF", Dark: "#444444" });
	});

	it("follows an alias whose target the name filter or the page left out", async () => {
		const filtered = await call({ verbosity: "summary", namePattern: "layer" });
		expect(Object.keys(filtered)).toEqual(["layer/control"]);
		expect(valuesOf(filtered["layer/control"]).Dark).toBe("#444444");
		const paged = await call({ verbosity: "standard", page: 2, pageSize: 1 });
		expect(Object.keys(paged)).toEqual(["layer/control"]);
		expect(valuesOf(paged["layer/control"]).Dark).toBe("#444444");
	});

	it.each(["inventory", "summary", "standard"])("an extended collection's rows carry its own values at %s verbosity", async (verbosity) => {
		const rows = await call({ verbosity, collection: "Brand theme" });
		// The extension overrides background/strong in Dark; layer/control aliases it there.
		expect(valuesOf(rows["background/strong"])).toEqual({ Light: "#E6E6E6", Dark: "#101820" });
		expect(valuesOf(rows["layer/control"])).toEqual({ Light: "#FFFFFF", Dark: "#101820" });
		expect(valuesOf(rows["space/pad"])).toEqual({ Light: 8, Dark: 12 });
	});
});

// ---------------------------------------------------------------------------
// REST (Enterprise) paths: the lookup maps were built from what the filter,
// the verbosity and the page had left in the response.
// ---------------------------------------------------------------------------

describe("figma_get_variables resolveAliases over REST", () => {
	const savedToken = process.env.FIGMA_ACCESS_TOKEN;
	beforeAll(() => { process.env.FIGMA_ACCESS_TOKEN = "test-token"; });
	afterAll(() => {
		if (savedToken === undefined) delete process.env.FIGMA_ACCESS_TOKEN;
		else process.env.FIGMA_ACCESS_TOKEN = savedToken;
	});

	const restData = () => ({
		local: {
			variableCollections: {
				S: { name: "Color Scheme", key: "kS", modes: [{ modeId: "l", name: "Light" }, { modeId: "d", name: "Dark" }], defaultModeId: "l", variableIds: ["strong", "control"] },
			},
			variables: {
				strong: { name: "background/strong", key: "k1", resolvedType: "COLOR", variableCollectionId: "S", valuesByMode: { l: hex("#E6E6E6"), d: hex("#444444") } },
				control: { name: "layer/control", key: "k2", resolvedType: "COLOR", variableCollectionId: "S", valuesByMode: { l: hex("#FFFFFF"), d: alias("strong") } },
			},
		},
		// The published endpoint lists the same ids with no values and no modes.
		published: {
			variableCollections: { S: { name: "Color Scheme", key: "kS" } },
			variables: {
				strong: { name: "background/strong", key: "k1", variableCollectionId: "S", resolvedDataType: "COLOR" },
				control: { name: "layer/control", key: "k2", variableCollectionId: "S", resolvedDataType: "COLOR" },
			},
		},
	});

	function restTool(opts: { bridgeFails?: boolean } = {}) {
		const tools: Record<string, any> = {};
		const server = { registerTool: (name: string, ...rest: any[]) => { tools[name] = rest[rest.length - 1]; } };
		const api = { getAllVariables: jest.fn(async () => restData()) };
		// No Desktop Bridge: REST is the first choice. A bridge that fails: REST is the fallback.
		const connector = opts.bridgeFails
			? async () => ({ getTransportType: () => "websocket", getVariablesFromPluginUI: async () => { throw new Error("plugin not open"); }, getVariables: async () => { throw new Error("plugin not open"); } }) as any
			: undefined;
		registerFigmaAPITools(server as any, async () => api as any, () => FILE_URL, new Map(), undefined, connector);
		return async (args: any) => {
			const res = await tools.figma_get_variables({ enrich: false, format: "filtered", resolveAliases: true, ...args });
			const body = JSON.parse(res.content[0].text);
			return Object.fromEntries((body.local ?? body.data?.local).variables.map((v: any) => [v.name, v]));
		};
	}

	it("follows an alias whose target the name filter left out", async () => {
		const rows = await restTool()({ includePublished: false, verbosity: "standard", namePattern: "layer" });
		expect(Object.keys(rows)).toEqual(["layer/control"]);
		expect(valuesOf(rows["layer/control"])).toEqual({ Light: "#FFFFFF", Dark: "#444444" });
	});

	it("resolves rows whose values the verbosity removed", async () => {
		const rows = await restTool()({ includePublished: false, verbosity: "summary" });
		expect(valuesOf(rows["layer/control"])).toEqual({ Light: "#FFFFFF", Dark: "#444444" });
		const inventory = await restTool()({ includePublished: false, verbosity: "inventory" });
		expect(valuesOf(inventory["background/strong"])).toEqual({ Light: "#E6E6E6", Dark: "#444444" });
	});

	it("follows an alias to a variable on another page", async () => {
		const rows = await restTool()({ includePublished: false, verbosity: "standard", page: 2, pageSize: 1 });
		expect(Object.keys(rows)).toEqual(["layer/control"]);
		expect(valuesOf(rows["layer/control"]).Dark).toBe("#444444");
	});

	it("keeps the local values when the published list has the same variables", async () => {
		// includePublished is the default. Its entries (no values, no modes) used
		// to replace the local ones in the lookup, leaving nothing to resolve.
		const rows = await restTool()({ includePublished: true, verbosity: "standard" });
		expect(valuesOf(rows["layer/control"])).toEqual({ Light: "#FFFFFF", Dark: "#444444" });
	});

	it("does the same on the fallback path, when the Desktop Bridge fails", async () => {
		const rows = await restTool({ bridgeFails: true })({ includePublished: false, verbosity: "summary", namePattern: "layer" });
		expect(valuesOf(rows["layer/control"])).toEqual({ Light: "#FFFFFF", Dark: "#444444" });
	});
});
