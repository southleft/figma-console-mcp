/**
 * Primitive-tier detection decides which tokens the naming and layering
 * checks judge. It must not mistake a large multi-mode semantic collection
 * for the primitive tier just because it holds the most raw values.
 */
import { scoreNamingSemantics } from "../../src/apps/design-system-dashboard/scoring/naming-semantics";
import { scoreTokenArchitecture } from "../../src/apps/design-system-dashboard/scoring/token-architecture";
import { detectPrimitiveTiers } from "../../src/apps/design-system-dashboard/scoring/tiers";

const raw = { r: 0.1, g: 0.2, b: 0.3, a: 1 };
const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });
const base = { components: [], componentSets: [], styles: [] } as any;

/** A theme collection with many modes, mostly aliases into a library that isn't in the file, some raw values. */
function themeLike() {
	const modes = Array.from({ length: 9 }, (_, i) => ({ modeId: `m${i}`, name: `mode ${i}` }));
	const variables: any[] = [];
	for (let i = 0; i < 300; i++) {
		const valuesByMode: Record<string, unknown> = {};
		modes.forEach((m, j) => (valuesByMode[m.modeId] = j < 7 ? alias(`VariableID:lib/${i}`) : raw));
		variables.push({ id: `t${i}`, name: i < 30 ? `fgColor/blue/${i}` : `fgColor/accent-${i}`, resolvedType: "COLOR", variableCollectionId: "theme", valuesByMode });
	}
	// A small all-raw size scale: the old rule would never pick it, but it is a pure source.
	for (let i = 0; i < 10; i++) variables.push({ id: `s${i}`, name: `size/${i}`, resolvedType: "FLOAT", variableCollectionId: "size", valuesByMode: { d: i * 4 } });
	return { ...base, variables, collections: [{ id: "theme", name: "mode", modes }, { id: "size", name: "size", modes: [{ modeId: "d", name: "default" }] }] };
}

describe("primitive tiers", () => {
	it("doesn't treat a mostly-alias theme collection as primitive, even with the most raw values", () => {
		const data = themeLike();
		const tiers = detectPrimitiveTiers(data);
		expect(tiers.stats.get("theme")!.raw).toBeGreaterThan(tiers.stats.get("size")!.raw);
		expect(tiers.ids.has("theme")).toBe(false);
		expect(tiers.sources.has("size")).toBe(true); // zero aliases: a source, left out of layering
	});

	it("judges the theme's color names instead of reporting no color variables", () => {
		const f = scoreNamingSemantics(themeLike()).findings.find((x) => x.id === "naming-variable-semantic")!;
		expect(f.details).toMatch(/30 of 300 color variables use visual names/);
		expect(f.score).toBe(90);
		expect(f.examples?.[0]).toMatch(/blue/);
	});

	it("recognizes a mostly-raw collection that others alias into as primitive", () => {
		const data = {
			...base,
			collections: [{ id: "pal", name: "Colors" }, { id: "sem", name: "Theme" }],
			variables: [
				...Array.from({ length: 9 }, (_, i) => ({ id: `p${i}`, name: `blue/${i}00`, resolvedType: "COLOR", variableCollectionId: "pal", valuesByMode: { a: raw } })),
				// one alias inside the palette (a duplicate), so it isn't zero-alias
				{ id: "p9", name: "blue/default", resolvedType: "COLOR", variableCollectionId: "pal", valuesByMode: { a: alias("p5") } },
				{ id: "s1", name: "bg/accent", resolvedType: "COLOR", variableCollectionId: "sem", valuesByMode: { a: alias("p5") } },
			],
		};
		expect(detectPrimitiveTiers(data).ids.has("pal")).toBe(true);
		const f = scoreNamingSemantics(data).findings.find((x) => x.id === "naming-variable-semantic")!;
		expect(f.score).toBe(100);
		expect(f.details).toMatch(/All 1 color variables use semantic names/);
	});

	it("says when every color is in a primitive collection, instead of 'no color variables'", () => {
		const data = {
			...base,
			collections: [{ id: "pal", name: "Palette" }],
			variables: [{ id: "p1", name: "blue/500", resolvedType: "COLOR", variableCollectionId: "pal", valuesByMode: { a: raw } }],
		};
		const f = scoreNamingSemantics(data).findings.find((x) => x.id === "naming-variable-semantic")!;
		expect(f.details).toMatch(/All 1 color variables are in primitive collections \(Palette\)/);
	});

	it("alias usage measures the theme's layering instead of excluding it", () => {
		const f = scoreTokenArchitecture(themeLike()).findings.find((x) => x.id === "token-alias-usage")!;
		// 2100 aliases of 2700 theme values (the raw size scale is excluded as a source).
		expect(f.score).toBe(78);
	});

	it("doesn't call a flat, intent-named token set a palette", () => {
		const data = {
			...base,
			collections: [{ id: "tok", name: "Tokens" }],
			variables: [
				{ id: "a", name: "icon/default", resolvedType: "COLOR", variableCollectionId: "tok", valuesByMode: { m: raw } },
				{ id: "b", name: "icon/accent", resolvedType: "COLOR", variableCollectionId: "tok", valuesByMode: { m: raw } },
			],
		};
		const tiers = detectPrimitiveTiers(data);
		expect(tiers.ids.has("tok")).toBe(false);
		expect(tiers.sources.has("tok")).toBe(true);
		const f = scoreNamingSemantics(data).findings.find((x) => x.id === "naming-variable-semantic")!;
		expect(f.details).toMatch(/All 2 color variables use semantic names/);
	});

	it("flags color/blue/500, skipping the scale step, but not a scheme name earlier in the path", () => {
		const data = {
			...base,
			collections: [{ id: "sem", name: "Theme" }],
			variables: [
				{ id: "a", name: "color/blue/500", resolvedType: "COLOR", variableCollectionId: "sem", valuesByMode: { m: alias("x") } },
				{ id: "b", name: "label/coral/fgColor/active", resolvedType: "COLOR", variableCollectionId: "sem", valuesByMode: { m: alias("x") } },
			],
		};
		const f = scoreNamingSemantics(data).findings.find((x) => x.id === "naming-variable-semantic")!;
		expect(f.examples).toEqual(["color/blue/500"]);
	});
});
