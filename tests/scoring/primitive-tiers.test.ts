/**
 * Primitive-tier detection decides which tokens the naming and layering
 * checks judge. It must not mistake a large multi-mode semantic collection
 * for the primitive tier just because it holds the most raw values.
 */
import { scoreNamingSemantics } from "../../src/apps/design-system-dashboard/scoring/naming-semantics";
import { scoreTokenArchitecture } from "../../src/apps/design-system-dashboard/scoring/token-architecture";
import { detectPrimitiveTiers, isScaleStep, isVisualColorName } from "../../src/apps/design-system-dashboard/scoring/tiers";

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
		// Colors with intent names and raw values: they count toward alias usage.
		expect(tiers.sources.has("tok")).toBe(false);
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

	// Regressions from review of the first version of this rule.
	it("treats a palette-only library file as primitive (unnamed, nothing aliases into it)", () => {
		const data = {
			...base,
			collections: [{ id: "c", name: "Colors" }],
			variables: ["blue/500", "blue/600", "red/300", "grey/100"].map((name, i) => ({
				id: `c${i}`, name, resolvedType: "COLOR", variableCollectionId: "c", valuesByMode: { m: raw },
			})),
		};
		expect(detectPrimitiveTiers(data).ids.has("c")).toBe(true);
		const f = scoreNamingSemantics(data).findings.find((x) => x.id === "naming-variable-semantic")!;
		expect(f.score).toBe(100);
		expect(f.details).toMatch(/primitive collections \(Colors\)/);
	});

	it("still checks a semantic 'Brand' collection that aliases into primitives", () => {
		const data = {
			...base,
			collections: [{ id: "p", name: "Primitives" }, { id: "b", name: "Brand" }],
			variables: [
				{ id: "p1", name: "blue/500", resolvedType: "COLOR", variableCollectionId: "p", valuesByMode: { m: raw } },
				{ id: "b1", name: "bg/accent", resolvedType: "COLOR", variableCollectionId: "b", valuesByMode: { x: alias("p1"), y: alias("p1") } },
				{ id: "b2", name: "bg/blue", resolvedType: "COLOR", variableCollectionId: "b", valuesByMode: { x: alias("p1"), y: alias("p1") } },
			],
		};
		const tiers = detectPrimitiveTiers(data);
		expect(tiers.ids.has("b")).toBe(false);
		const f = scoreNamingSemantics(data).findings.find((x) => x.id === "naming-variable-semantic")!;
		expect(f.examples).toEqual(["bg/blue"]);
	});

	it("doesn't excuse hard-coded semantic tokens because component tokens alias into them", () => {
		const sem = Array.from({ length: 9 }, (_, i) => ({
			id: `s${i}`, name: `bg/role-${i}`, resolvedType: "COLOR", variableCollectionId: "sem", valuesByMode: { m: raw },
		}));
		const data = {
			...base,
			collections: [{ id: "sem", name: "Semantic" }, { id: "cmp", name: "Component" }],
			variables: [
				...sem,
				{ id: "s9", name: "bg/role-9", resolvedType: "COLOR", variableCollectionId: "sem", valuesByMode: { m: alias("s0") } },
				{ id: "k1", name: "button/bg", resolvedType: "COLOR", variableCollectionId: "cmp", valuesByMode: { m: alias("s1") } },
			],
		};
		expect(detectPrimitiveTiers(data).ids.has("sem")).toBe(false);
		// 2 aliases of 11 values: the hard-coded semantic values count against layering.
		const f = scoreTokenArchitecture(data).findings.find((x) => x.id === "token-alias-usage")!;
		expect(f.score).toBe(18);
	});

	it("skips spaced and suffixed scale steps", () => {
		const data = {
			...base,
			collections: [{ id: "sem", name: "Theme" }],
			variables: ["Color / Blue / 500", "blue/500A", "blue/50-alpha", "text/primary"].map((name, i) => ({
				id: `v${i}`, name, resolvedType: "COLOR", variableCollectionId: "sem", valuesByMode: { m: alias("x") },
			})),
		};
		const f = scoreNamingSemantics(data).findings.find((x) => x.id === "naming-variable-semantic")!;
		expect(f.examples).toEqual(["Color / Blue / 500", "blue/500A", "blue/50-alpha"]);
	});

	it("treats an all-raw size scale other collections alias into as primitive, and a timing set as a source", () => {
		const data = {
			...base,
			collections: [{ id: "sz", name: "Size" }, { id: "sp", name: "Spacing" }, { id: "mo", name: "Motion" }],
			variables: [
				{ id: "z1", name: "size/4", resolvedType: "FLOAT", variableCollectionId: "sz", valuesByMode: { m: 4 } },
				{ id: "p1", name: "space/sm", resolvedType: "FLOAT", variableCollectionId: "sp", valuesByMode: { m: alias("z1") } },
				{ id: "m1", name: "duration/fast", resolvedType: "FLOAT", variableCollectionId: "mo", valuesByMode: { m: 0.1 } },
			],
		};
		const tiers = detectPrimitiveTiers(data);
		expect(tiers.ids.has("sz")).toBe(true);
		expect(tiers.sources.has("mo")).toBe(true);
		expect(tiers.ids.has("sp")).toBe(false);
	});

	// Regressions from the second review.
	const palette = (id: string, name: string, names: string[]) =>
		names.map((n, i) => ({ id: `${id}${i}`, name: n, resolvedType: "COLOR", variableCollectionId: id, valuesByMode: { m: raw } }));

	it("recognizes a role-named palette (primary/100 … neutral/900) by its scale steps", () => {
		const names = ["primary", "secondary", "success", "danger", "neutral"].flatMap((h) => [100, 300, 500, 700, 900].map((n) => `${h}/${n}`));
		const data = {
			...base,
			collections: [{ id: "p", name: "Primitives" }, { id: "s", name: "Semantic" }],
			variables: [
				...palette("p", "Primitives", names),
				{ id: "s1", name: "text/default", resolvedType: "COLOR", variableCollectionId: "s", valuesByMode: { m: alias("p0") } },
				{ id: "s2", name: "bg/danger", resolvedType: "COLOR", variableCollectionId: "s", valuesByMode: { m: alias("p15") } },
			],
		};
		expect(detectPrimitiveTiers(data).ids.has("p")).toBe(true);
		const usage = scoreTokenArchitecture(data).findings.find((x) => x.id === "token-alias-usage")!;
		expect(usage.score).toBe(100);
		expect(usage.examples).toBeUndefined();
		const naming = scoreNamingSemantics(data).findings.find((x) => x.id === "naming-variable-semantic")!;
		expect(naming.details).toMatch(/All 2 color variables use semantic names/);
	});

	it("flags a hard-coded theme with appearance names instead of excusing it as a palette", () => {
		const data = {
			...base,
			collections: [{ id: "t", name: "Theme" }],
			variables: palette("t", "Theme", ["text/gray", "bg/white", "border/gray", "button/blue", "link/blue", "bg/black"]),
		};
		expect(detectPrimitiveTiers(data).ids.has("t")).toBe(false);
		const naming = scoreNamingSemantics(data).findings.find((x) => x.id === "naming-variable-semantic")!;
		expect(naming.score).toBe(0);
	});

	it("reads Material, Radix and camelCase hue names as appearance names", () => {
		const data = {
			...base,
			collections: [{ id: "t", name: "Theme" }],
			variables: ["blue/A100", "blueA/9", "lightBlue/500", "deepPurple/500", "surface/raised"].map((name, i) => ({
				id: `v${i}`, name, resolvedType: "COLOR", variableCollectionId: "t", valuesByMode: { m: alias("x") },
			})),
		};
		const naming = scoreNamingSemantics(data).findings.find((x) => x.id === "naming-variable-semantic")!;
		expect(naming.examples).toEqual(["blue/A100", "blueA/9", "lightBlue/500", "deepPurple/500"]);
	});

	it("reports a primitives-only library as not applicable for alias usage, not a failure", () => {
		const data = { ...base, collections: [{ id: "p", name: "Palette" }], variables: palette("p", "Palette", ["blue/100", "blue/500", "red/500"]) };
		const usage = scoreTokenArchitecture(data).findings.find((x) => x.id === "token-alias-usage")!;
		expect(usage.score).toBe(100);
		expect(usage.severity).toBe("info");
	});

	it("reports the same ratio in the details as in the score", () => {
		const data = {
			...base,
			collections: [{ id: "p", name: "Palette" }, { id: "s", name: "Semantic" }],
			variables: [
				...palette("p", "Palette", Array.from({ length: 9 }, (_, i) => `blue/${(i + 1) * 100}`)),
				{ id: "s1", name: "bg/accent", resolvedType: "COLOR", variableCollectionId: "s", valuesByMode: { m: alias("p0") } },
			],
		};
		const usage = scoreTokenArchitecture(data).findings.find((x) => x.id === "token-alias-usage")!;
		expect(usage.score).toBe(100);
		expect(usage.details).toMatch(/^1 of 1 values outside the primitive tier are aliases \(100%\)/);
	});

	it("matches tier names written as _Primitives, baseTokens or core_tokens", () => {
		for (const name of ["_Primitives", "baseTokens", "core_tokens"]) {
			const data = {
				...base,
				collections: [{ id: "c", name }],
				variables: [
					{ id: "a", name: "radius/round", resolvedType: "FLOAT", variableCollectionId: "c", valuesByMode: { m: 8 } },
					{ id: "b", name: "radius/pill", resolvedType: "FLOAT", variableCollectionId: "c", valuesByMode: { m: 999 } },
					{ id: "c2", name: "radius/default", resolvedType: "FLOAT", variableCollectionId: "c", valuesByMode: { m: 4 } },
					{ id: "c3", name: "radius/ref", resolvedType: "FLOAT", variableCollectionId: "c", valuesByMode: { m: alias("a") } },
					{ id: "c4", name: "radius/x", resolvedType: "FLOAT", variableCollectionId: "c", valuesByMode: { m: 2 } },
				],
			};
			expect(detectPrimitiveTiers(data).ids.has("c")).toBe(true);
		}
	});

	// Regressions from the third review.
	const one = [{ modeId: "m", name: "Default" }];
	const two = [{ modeId: "l", name: "Light" }, { modeId: "d", name: "Dark" }];

	it("keeps a Primitives collection that aliases a Brand root, and the Brand root", () => {
		const data = {
			...base,
			collections: [{ id: "b", name: "Brand", modes: one }, { id: "p", name: "Primitives", modes: one }, { id: "s", name: "Semantic", modes: two }],
			variables: [
				...["brand/primary", "brand/secondary", "brand/accent"].map((n, i) => ({ id: `b${i}`, name: n, resolvedType: "COLOR", variableCollectionId: "b", valuesByMode: { m: raw } })),
				...["blue/100", "blue/500", "gray/100", "gray/900"].map((n, i) => ({ id: `p${i}`, name: n, resolvedType: "COLOR", variableCollectionId: "p", valuesByMode: { m: raw } })),
				{ id: "p4", name: "brand/500", resolvedType: "COLOR", variableCollectionId: "p", valuesByMode: { m: alias("b0") } },
				{ id: "p5", name: "brand/600", resolvedType: "COLOR", variableCollectionId: "p", valuesByMode: { m: alias("b1") } },
				{ id: "s1", name: "bg/accent", resolvedType: "COLOR", variableCollectionId: "s", valuesByMode: { l: alias("p1"), d: alias("p1") } },
			],
		};
		const tiers = detectPrimitiveTiers(data);
		expect([...tiers.ids].sort()).toEqual(["b", "p"]);
		expect(scoreTokenArchitecture(data).findings.find((x) => x.id === "token-alias-usage")!.score).toBe(100);
	});

	it("recognizes a 'Colors' palette without numeric steps when the semantic layer aliases into it", () => {
		const data = {
			...base,
			collections: [{ id: "c", name: "Colors", modes: one }, { id: "s", name: "Semantic", modes: two }],
			variables: [
				...["blue/light", "blue/dark", "red/light", "red/dark", "white", "black"].map((n, i) => ({ id: `c${i}`, name: n, resolvedType: "COLOR", variableCollectionId: "c", valuesByMode: { m: raw } })),
				{ id: "s1", name: "bg/accent", resolvedType: "COLOR", variableCollectionId: "s", valuesByMode: { l: alias("c0"), d: alias("c1") } },
			],
		};
		expect(detectPrimitiveTiers(data).ids.has("c")).toBe(true);
		expect(scoreNamingSemantics(data).findings.find((x) => x.id === "naming-variable-semantic")!.score).toBe(100);
	});

	it("doesn't excuse a hard-coded Light/Dark theme because its names end in numbers", () => {
		const data = {
			...base,
			collections: [{ id: "t", name: "Theme", modes: two }],
			variables: ["text/gray/900", "bg/white/0", "border/gray/200", "link/blue/600"].map((n, i) => ({
				id: `t${i}`, name: n, resolvedType: "COLOR", variableCollectionId: "t", valuesByMode: { l: raw, d: raw },
			})),
		};
		expect(detectPrimitiveTiers(data).ids.has("t")).toBe(false);
		expect(scoreTokenArchitecture(data).findings.find((x) => x.id === "token-alias-usage")!.score).toBe(0);
		expect(scoreNamingSemantics(data).findings.find((x) => x.id === "naming-variable-semantic")!.score).toBe(0);
	});

	it("matches Globals, Refs and DSPrimitives as tier names", () => {
		for (const name of ["Globals", "Refs", "DSPrimitives"]) {
			const data = {
				...base,
				collections: [{ id: "g", name, modes: one }],
				variables: ["sky", "sea", "sand"].map((n, i) => ({ id: `g${i}`, name: `color/${n}`, resolvedType: "COLOR", variableCollectionId: "g", valuesByMode: { m: raw } })),
			};
			expect(detectPrimitiveTiers(data).ids.has("g")).toBe(true);
		}
	});

	it("doesn't call a motion-only file primitive", () => {
		const data = {
			...base,
			collections: [{ id: "mo", name: "Motion", modes: one }],
			variables: [{ id: "m1", name: "duration/fast", resolvedType: "FLOAT", variableCollectionId: "mo", valuesByMode: { m: 0.1 } }],
		};
		const usage = scoreTokenArchitecture(data).findings.find((x) => x.id === "token-alias-usage")!;
		expect(usage.score).toBe(0);
		expect(usage.details).not.toMatch(/primitive collections/);
	});

	it("reads s/m/l as scale steps but not h1–h6", () => {
		expect(isScaleStep("m")).toBe(true);
		expect(isScaleStep("s")).toBe(true);
		expect(isScaleStep("h1")).toBe(false);
		expect(isScaleStep("A100")).toBe(true);
	});

	it("keeps intent names that mention a color semantic, and catches lowercase compounds", () => {
		for (const n of ["text/onWhite", "bg/neutralSubtle", "label/coral/fgColor/active"]) expect(isVisualColorName(n)).toBe(false);
		for (const n of ["lightblue/500", "darkgray", "neutral/900", "lightBlue/500", "cyan-bright"]) expect(isVisualColorName(n)).toBe(true);
	});

	// From the before/after comparison on real systems.
	it("treats multi-mode primitives named under primitive/… in a 'Tier 1 | Theme' collection as primitives", () => {
		const nine = Array.from({ length: 9 }, (_, i) => ({ modeId: `b${i}`, name: `brand ${i}` }));
		const vals = (r: number) => Object.fromEntries(nine.map((m, i) => [m.modeId, i < r ? raw : alias("x0")]));
		const data = {
			...base,
			collections: [{ id: "t1", name: "Tier 1 | Theme", modes: nine }, { id: "x", name: "Tier 1 | Primitive", modes: one }, { id: "s", name: "Tier 2 | Semantic", modes: one }],
			variables: [
				{ id: "x0", name: "primitive/color/gray/100", resolvedType: "COLOR", variableCollectionId: "x", valuesByMode: { m: raw } },
				...[0, 100, 200, 300].map((n, i) => ({ id: `t${i}`, name: `primitive/color/brand/primary/${n}`, resolvedType: "COLOR", variableCollectionId: "t1", valuesByMode: vals(5) })),
				{ id: "s1", name: "semantic/color/background/primary", resolvedType: "COLOR", variableCollectionId: "s", valuesByMode: { m: alias("t0") } },
			],
		};
		const usage = scoreTokenArchitecture(data).findings.find((x) => x.id === "token-alias-usage")!;
		expect(usage.score).toBe(100);
		expect(usage.examples).toBeUndefined();
	});

	it("keeps primitive/… tokens out of the checks even in a semantic-named collection", () => {
		const data = {
			...base,
			collections: [{ id: "m", name: "Tokens", modes: two }],
			variables: [
				{ id: "a", name: "primitive/blue/500", resolvedType: "COLOR", variableCollectionId: "m", valuesByMode: { l: raw, d: raw } },
				{ id: "b", name: "bg/accent", resolvedType: "COLOR", variableCollectionId: "m", valuesByMode: { l: alias("a"), d: alias("a") } },
			],
		};
		expect(scoreNamingSemantics(data).findings.find((x) => x.id === "naming-variable-semantic")!.details).toMatch(/All 1 color variables use semantic names/);
		expect(scoreTokenArchitecture(data).findings.find((x) => x.id === "token-alias-usage")!.score).toBe(100);
	});
});
