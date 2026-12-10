/**
 * figma_get_variables, format "filtered": one shape per call, values that cost
 * what a value costs, and a mode filter that reads each collection's own mode.
 *
 * Seen on a real library (three builds, five calls with verbosity "summary" and
 * resolveAliases): 250 to 780 characters per variable, because every mode was
 * written as { value, aliasTo } and every semantic variable is an alias in
 * every mode. The same call answered from the five-minute cache added
 * modeNames and modeCount to every variable; answered fresh it did not. And
 * `mode` was matched once, in the first collection that had such a mode, then
 * that mode id was read from every variable: five collections of that file
 * have a mode called "Default".
 */
import { matchMode, registerFigmaAPITools } from "../src/core/figma-tools";

const hex = (h: string) => {
	const n = parseInt(h.slice(1), 16);
	return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255, a: 1 };
};
const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });
const FILE_URL = "https://www.figma.com/design/abc123/Test-File";

// Ids as long as Figma's, so the size checks mean something.
const SCHEME = "VariableCollectionId:12:1";
const SIZE = "VariableCollectionId:12:2";
const DENSITY = "VariableCollectionId:12:3";
const PRIMS = "VariableCollectionId:12:4";

function fixture() {
	const variables: any[] = [];
	const add = (id: string, name: string, type: string, collectionId: string, valuesByMode: Record<string, unknown>) => {
		const v = { id: `VariableID:12:${id}`, name, key: `key-${id}`, resolvedType: type, variableCollectionId: collectionId, valuesByMode, scopes: ["ALL_SCOPES"], codeSyntax: {}, description: "", hiddenFromPublishing: false };
		variables.push(v);
		return v.id;
	};
	// Primitives: one mode, called Default.
	const grey = [["100", "#F5F5F5"], ["300", "#E6E6E6"], ["700", "#444444"], ["900", "#001F42"]].map(([step, value], i) => add(`10${i}`, `primitive/color/grey/${step}`, "COLOR", PRIMS, { "12:40": hex(value) }));
	// Color Scheme: three modes, every variable an alias in every mode.
	const names = ["layer/base", "layer/raised", "layer/overlay", "layer/control", "background/weak", "background/strong"];
	names.forEach((name, i) => add(`20${i}`, `semantic/color/${name}`, "COLOR", SCHEME, { "12:10": alias(grey[i % 2]), "12:11": alias(grey[2]), "12:12": alias(grey[3]) }));
	// Two more collections whose first mode is also called Default.
	add("300", "semantic/size/control", "FLOAT", SIZE, { "12:20": 40, "12:21": 48 });
	add("301", "semantic/size/icon", "FLOAT", SIZE, { "12:20": 16, "12:21": 20 });
	add("400", "semantic/space/gap", "FLOAT", DENSITY, { "12:30": 4, "12:31": 8 });
	const idsIn = (c: string) => variables.filter((v) => v.variableCollectionId === c).map((v) => v.id);
	const collection = (id: string, name: string, modes: Array<[string, string]>) => ({ id, name, key: `key-${name}`, modes: modes.map(([modeId, modeName]) => ({ modeId, name: modeName })), defaultModeId: modes[0][0], variableIds: idsIn(id) });
	const variableCollections = [
		collection(SCHEME, "Color Scheme", [["12:10", "Light"], ["12:11", "Dark"], ["12:12", "Accent"]]),
		collection(SIZE, "Size", [["12:20", "Default"], ["12:21", "Large"]]),
		// "Default" is this collection's SECOND mode: its id is not the first one found.
		collection(DENSITY, "Density", [["12:30", "Compact"], ["12:31", "Default"]]),
		collection(PRIMS, "Primitives", [["12:40", "Default"]]),
	];
	return { variables, variableCollections };
}

function tool() {
	const f = fixture();
	const payload = () => JSON.parse(JSON.stringify({ success: true, timestamp: 1, variables: f.variables, variableCollections: f.variableCollections }));
	const tools: Record<string, any> = {};
	const schemas: Record<string, any> = {};
	const server = { registerTool: (name: string, config: any, handler: any) => { tools[name] = handler; schemas[name] = config?.inputSchema; } };
	const connector = {
		getTransportType: () => "websocket",
		getVariablesFromPluginUI: jest.fn(async () => payload()),
		getVariables: jest.fn(async () => payload()),
		executeCodeViaUI: jest.fn(async () => ({ success: true, result: [] })),
	};
	registerFigmaAPITools(server as any, async () => ({}) as any, () => FILE_URL, new Map(), undefined, async () => connector as any);
	const call = async (args: any) => JSON.parse((await tools.figma_get_variables({ includePublished: false, enrich: false, ...args })).content[0].text);
	return { call, schemas };
}

/** The same call answered fresh, then from the cache. */
async function freshThenCached(args: any) {
	const { call } = tool();
	const fresh = await call(args);
	const cached = await call(args);
	expect(fresh.source).toBe("desktop_connection");
	expect(cached.source).toBe("cache");
	return { fresh, cached };
}

const FILTERED = { format: "filtered", pageSize: 100 };
const byName = (body: any) => Object.fromEntries(body.data.variables.map((v: any) => [v.name, v]));

describe("figma_get_variables filtered: the cache does not change the shape", () => {
	const verbosities = ["inventory", "summary", "standard", "full"];
	const variants: Array<[string, any]> = [
		["plain", {}],
		["resolveAliases", { resolveAliases: true }],
		["a mode filter", { mode: "Default" }],
		["a mode filter and resolveAliases", { mode: "Dark", resolveAliases: true }],
		["a name pattern on page 2", { namePattern: "semantic", page: 2, pageSize: 4, resolveAliases: true }],
	];
	for (const verbosity of verbosities) {
		it.each(variants)(`${verbosity} verbosity, %s: fresh and cached answers are the same data`, async (_label, extra) => {
			const { fresh, cached } = await freshThenCached({ ...FILTERED, verbosity, ...extra });
			expect(fresh.data.variables.length).toBeGreaterThan(0);
			expect(cached.data).toEqual(fresh.data);
			expect(cached.pagination).toEqual(fresh.pagination);
		});
	}

	it("no variable repeats its collection's modes (were: modeNames and modeCount from the cache, modeMetadata when fresh)", async () => {
		for (const verbosity of ["inventory", "summary", "standard"]) {
			const { fresh, cached } = await freshThenCached({ ...FILTERED, verbosity, resolveAliases: true });
			for (const body of [fresh, cached]) {
				const text = JSON.stringify(body.data.variables);
				expect(text).not.toMatch(/"modeNames"|"modeCount"|"modeMetadata"/);
			}
		}
	});

	it("the modes are stated once, on the collection", async () => {
		const { fresh } = await freshThenCached({ ...FILTERED, verbosity: "summary", namePattern: "layer" });
		expect(fresh.data.variableCollections).toEqual([
			{ id: SCHEME, name: "Color Scheme", modes: [{ modeId: "12:10", name: "Light" }, { modeId: "12:11", name: "Dark" }, { modeId: "12:12", name: "Accent" }] },
		]);
	});

	it.each(["inventory", "summary", "standard", "full"])("a collection never comes with its variableIds list (%s; was: only when freshly read)", async (verbosity) => {
		const { fresh, cached } = await freshThenCached({ ...FILTERED, verbosity });
		for (const body of [fresh, cached]) {
			expect(body.data.variableCollections.length).toBe(4);
			for (const c of body.data.variableCollections) expect(c.variableIds).toBeUndefined();
		}
	});

	it("standard verbosity keeps the variable's own facts on both paths (scopes were dropped from the cache)", async () => {
		const { fresh, cached } = await freshThenCached({ ...FILTERED, verbosity: "standard", namePattern: "size/control" });
		for (const body of [fresh, cached]) {
			expect(body.data.variables).toEqual([
				{ id: "VariableID:12:300", name: "semantic/size/control", resolvedType: "FLOAT", valuesByMode: { "12:20": 40, "12:21": 48 }, description: "", variableCollectionId: SIZE, scopes: ["ALL_SCOPES"] },
			]);
			expect(body.data.variableCollections).toEqual([
				{ id: SIZE, name: "Size", modes: [{ modeId: "12:20", name: "Default" }, { modeId: "12:21", name: "Large" }], defaultModeId: "12:20" },
			]);
		}
	});
});

describe("figma_get_variables resolveAliases: a value costs what a value costs", () => {
	it("summary verbosity writes the bare value per mode, no aliasTo", async () => {
		const { fresh, cached } = await freshThenCached({ ...FILTERED, verbosity: "summary", resolveAliases: true, namePattern: "^semantic/color/" });
		for (const body of [fresh, cached]) {
			expect(body.data.variables).toHaveLength(6);
			expect(byName(body)["semantic/color/layer/control"]).toEqual({
				id: "VariableID:12:203",
				name: "semantic/color/layer/control",
				resolvedType: "COLOR",
				variableCollectionId: SCHEME,
				resolvedValuesByMode: { Light: "#E6E6E6", Dark: "#444444", Accent: "#001F42" },
			});
			expect(JSON.stringify(body.data.variables)).not.toContain("aliasTo");
		}
	});

	it("inventory verbosity carries the values too, as bare values", async () => {
		const { fresh } = await freshThenCached({ ...FILTERED, verbosity: "inventory", resolveAliases: true, namePattern: "layer/base" });
		expect(fresh.data.variables).toEqual([
			{ id: "VariableID:12:200", name: "semantic/color/layer/base", collectionId: SCHEME, resolvedValuesByMode: { Light: "#F5F5F5", Dark: "#444444", Accent: "#001F42" } },
		]);
	});

	it("three modes of an aliased color take about 55 characters, and the whole row under 230", async () => {
		// Was { "Light": { "value": "#E6E6E6", "aliasTo": "primitive/color/grey/300" }, … }:
		// 190 characters for the same three values, plus modeNames and modeCount from the cache.
		const { fresh, cached } = await freshThenCached({ ...FILTERED, verbosity: "summary", resolveAliases: true, namePattern: "^semantic/color/" });
		for (const body of [fresh, cached]) {
			for (const v of body.data.variables) {
				expect(JSON.stringify(v.resolvedValuesByMode).length).toBeLessThan(60);
				expect(JSON.stringify(v).length).toBeLessThan(230);
			}
		}
	});

	it("standard verbosity still says what each value is an alias to", async () => {
		const { fresh, cached } = await freshThenCached({ ...FILTERED, verbosity: "standard", resolveAliases: true, namePattern: "layer/control" });
		for (const body of [fresh, cached]) {
			expect(body.data.variables[0].resolvedValuesByMode).toEqual({
				Light: { value: "#E6E6E6", aliasTo: "primitive/color/grey/300" },
				Dark: { value: "#444444", aliasTo: "primitive/color/grey/700" },
				Accent: { value: "#001F42", aliasTo: "primitive/color/grey/900" },
			});
		}
	});

	it("a value that is not an alias reads the same way", async () => {
		const { fresh } = await freshThenCached({ ...FILTERED, verbosity: "summary", resolveAliases: true, namePattern: "size/icon" });
		expect(fresh.data.variables[0].resolvedValuesByMode).toEqual({ Default: 16, Large: 20 });
	});
});

describe("figma_get_variables mode filter: each collection's own mode", () => {
	it("with resolveAliases, keeps that mode only (summary verbosity could not be narrowed)", async () => {
		const { fresh, cached } = await freshThenCached({ ...FILTERED, verbosity: "summary", resolveAliases: true, mode: "Dark" });
		for (const body of [fresh, cached]) {
			expect(body.data.variables).toHaveLength(6); // only Color Scheme has a Dark mode
			for (const v of body.data.variables) expect(Object.keys(v.resolvedValuesByMode)).toEqual(["Dark"]);
			expect(byName(body)["semantic/color/background/weak"].resolvedValuesByMode).toEqual({ Dark: "#444444" });
		}
	});

	it("reads a mode named in several collections from each one (was: the first collection's mode id for all)", async () => {
		const { fresh, cached } = await freshThenCached({ ...FILTERED, verbosity: "standard", mode: "Default" });
		for (const body of [fresh, cached]) {
			const rows = byName(body);
			// Size, Density and Primitives each have a "Default"; Color Scheme has none.
			expect(Object.keys(rows).sort()).toEqual([
				"primitive/color/grey/100", "primitive/color/grey/300", "primitive/color/grey/700", "primitive/color/grey/900",
				"semantic/size/control", "semantic/size/icon", "semantic/space/gap",
			]);
			expect(rows["semantic/size/control"].valuesByMode).toEqual({ "12:20": 40 });
			expect(rows["semantic/size/control"].selectedMode).toEqual({ modeId: "12:20", modeName: "Default" });
			// Density's Default is its second mode, with its own id
			expect(rows["semantic/space/gap"].valuesByMode).toEqual({ "12:31": 8 });
			expect(rows["semantic/space/gap"].selectedMode).toEqual({ modeId: "12:31", modeName: "Default" });
			expect(rows["primitive/color/grey/700"].valuesByMode).toEqual({ "12:40": hex("#444444") });
		}
	});

	it("and resolves that mode in each of them", async () => {
		const { fresh } = await freshThenCached({ ...FILTERED, verbosity: "inventory", mode: "Default", resolveAliases: true });
		const rows = byName(fresh);
		expect(rows["semantic/space/gap"].resolvedValuesByMode).toEqual({ Default: 8 });
		expect(rows["semantic/size/icon"].resolvedValuesByMode).toEqual({ Default: 16 });
		expect(rows["primitive/color/grey/900"].resolvedValuesByMode).toEqual({ Default: "#001F42" });
	});

	it("still takes a mode id", async () => {
		const { fresh } = await freshThenCached({ ...FILTERED, verbosity: "standard", mode: "12:21", resolveAliases: true });
		const rows = byName(fresh);
		expect(Object.keys(rows).sort()).toEqual(["semantic/size/control", "semantic/size/icon"]);
		expect(rows["semantic/size/icon"].valuesByMode).toEqual({ "12:21": 20 });
		expect(rows["semantic/size/icon"].resolvedValuesByMode).toEqual({ Large: { value: 20 } });
	});

	it("matchMode: the id, then the exact name, then a name that contains the text", () => {
		const c = { modes: [{ modeId: "1", name: "Dark dimmed" }, { modeId: "2", name: "Dark" }, { modeId: "3", name: "Light" }] };
		expect(matchMode(c, "Dark")).toEqual({ modeId: "2", name: "Dark" });
		expect(matchMode(c, "dark")).toEqual({ modeId: "2", name: "Dark" });
		expect(matchMode(c, "dim")).toEqual({ modeId: "1", name: "Dark dimmed" });
		expect(matchMode(c, "3")).toEqual({ modeId: "3", name: "Light" });
		expect(matchMode(c, "Sepia")).toBeNull();
		expect(matchMode(undefined, "Dark")).toBeNull();
	});
});

describe("figma_get_variables: what the parameters say", () => {
	it("summary verbosity no longer promises values it does not carry", () => {
		const { schemas } = tool();
		const shape = schemas.figma_get_variables.shape;
		expect(shape.verbosity.description).toContain("summary (names; values with resolveAliases)");
		expect(shape.resolveAliases.description).not.toMatch(/instead of alias references/);
	});
});
