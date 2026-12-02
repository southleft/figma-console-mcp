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
import { resolveVariableAliases } from "../src/core/figma-tools";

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
