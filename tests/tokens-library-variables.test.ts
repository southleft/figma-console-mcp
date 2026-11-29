/**
 * Variables from other libraries: a theme whose Light and Dark modes alias two
 * library collections that share a name (as Primer's do). Export must resolve
 * those references, DTCG must carry the library sets and round-trip them, other
 * formats must get the mode-correct value, and import must never plan library
 * sets while still mapping references back to the library variables.
 */
import { computeDiffPlan, findUnmanagedTokenLoss, makeAliasIdResolver } from "../src/core/tokens-tools";
import {
	adoptLibraryAliases,
	canonicalizeLibraryReferences,
	convertFigmaVariablesToDocument,
	documentForFormat,
	fetchLibraryVariables,
	format,
	inlineLibraryReferences,
	unknownAliasIds,
	withLibraryVariables,
	withoutLibrarySets,
	type LibraryVariables,
} from "../src/core/tokens";
import { parseDtcg } from "../src/core/tokens/parsers/dtcg";

const hex = (r: number, g: number, b: number) => ({ r, g, b, a: 1 });
const alias = (id: string) => ({ type: "VARIABLE_ALIAS", id });

// Local file: one theme collection, Light/Dark, aliasing remote variables.
const local = {
	collections: [
		{ id: "VariableCollectionId:1:0", name: "theme", modes: [{ modeId: "1:0", name: "Light" }, { modeId: "1:1", name: "Dark" }], variableIds: ["VariableID:1:1", "VariableID:1:2", "VariableID:1:3"] },
		{ id: "VariableCollectionId:9:0", name: "other", modes: [{ modeId: "9:0", name: "Default" }], variableIds: ["VariableID:9:1"] },
	],
	variables: [
		{ id: "VariableID:1:1", name: "fg/accent", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:1:0", valuesByMode: { "1:0": alias("VariableID:aaa/1:1"), "1:1": alias("VariableID:bbb/1:1") } },
		{ id: "VariableID:1:2", name: "fg/muted", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:1:0", valuesByMode: { "1:0": alias("VariableID:aaa/1:2"), "1:1": hex(0.5, 0.5, 0.5) } },
		{ id: "VariableID:1:3", name: "bg/overlay", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:1:0", valuesByMode: { "1:0": { color: alias("VariableID:aaa/1:1"), opacity: 50 }, "1:1": hex(0, 0, 0) } },
		{ id: "VariableID:9:1", name: "x", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:9:0", valuesByMode: { "9:0": alias("VariableID:zzz/9:9") } },
	],
};

// Two library collections with the SAME name ("base/color"), light and dark.
const library: LibraryVariables = {
	collections: [
		{ id: "VariableCollectionId:aaa/1:0", name: "base/color", key: "aaaaaa111", modes: [{ modeId: "2:0", name: "default" }], variableIds: [], library: { collectionKey: "aaaaaa111" } },
		{ id: "VariableCollectionId:bbb/1:0", name: "base/color", key: "bbbbbb222", modes: [{ modeId: "3:0", name: "default" }], variableIds: [], library: { collectionKey: "bbbbbb222" } },
	],
	variables: [
		{ id: "VariableID:aaa/1:1", name: "coral/8", key: "k1", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:aaa/1:0", valuesByMode: { "2:0": hex(0.4941, 0.1255, 0.0667) }, remote: true },
		{ id: "VariableID:aaa/1:2", name: "gray/5", key: "k2", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:aaa/1:0", valuesByMode: { "2:0": alias("VariableID:aaa/1:3") }, remote: true },
		{ id: "VariableID:aaa/1:3", name: "gray/base", key: "k3", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:aaa/1:0", valuesByMode: { "2:0": hex(0.2, 0.2, 0.2) }, remote: true },
		{ id: "VariableID:bbb/1:1", name: "coral/8", key: "k4", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:bbb/1:0", valuesByMode: { "3:0": hex(0.9922, 0.6667, 0.5255) }, remote: true },
	],
	missing: [],
	truncated: false,
};

const doc = () => convertFigmaVariablesToDocument(withLibraryVariables(local, library), { figmaFileKey: "FILE" }).document;

describe("unknownAliasIds", () => {
	it("lists alias targets that aren't local, including composed colors", () => {
		expect(unknownAliasIds(local).sort()).toEqual(["VariableID:aaa/1:1", "VariableID:aaa/1:2", "VariableID:bbb/1:1", "VariableID:zzz/9:9"]);
	});
	it("only counts collections in scope", () => {
		expect(unknownAliasIds(local, ["VariableCollectionId:9:0"])).toEqual(["VariableID:zzz/9:9"]);
		const noOther = { ...local, collections: local.collections.slice(0, 1) };
		expect(unknownAliasIds(noOther)).not.toContain("VariableID:zzz/9:9");
	});
});

describe("withLibraryVariables", () => {
	it("gives same-named library collections distinct, stable names", () => {
		const names = withLibraryVariables(local, library).collections.map((c) => c.name);
		expect(names).toEqual(["theme", "other", "base/color (aaaaaa)", "base/color (bbbbbb)"]);
		const reversed = { ...library, collections: [...library.collections].reverse() };
		expect(withLibraryVariables(local, reversed).collections.map((c) => c.name)).toEqual(names);
	});
	it("keeps a unique library name as is", () => {
		const one = { ...library, collections: [library.collections[0]], variables: library.variables.slice(0, 3) };
		expect(withLibraryVariables(local, one).collections.map((c) => c.name)).toContain("base/color");
	});
});

describe("export", () => {
	it("resolves references into library sets instead of opaque library IDs", () => {
		const d = doc();
		const accent = d.sets.find((s) => s.name === "theme")!.tokens.find((t) => t.path.join("/") === "fg/accent")!;
		expect(accent.values.Light.reference).toBe("{base-color-aaaaaa.coral.8}");
		expect(accent.values.Dark.reference).toBe("{base-color-bbbbbb.coral.8}");
		expect(d.sets.filter((s) => s.meta?.library).map((s) => s.name)).toEqual(["base/color (aaaaaa)", "base/color (bbbbbb)"]);
	});

	it("DTCG carries the library flag and parses back with it", () => {
		const out = format(doc(), { target: { format: "dtcg" } }).files[0].content;
		// Only the variable that wasn't fetched stays an opaque library reference.
		expect([...new Set(out.match(/__library:[^}"]+/g))]).toEqual(["__library:VariableID:zzz/9:9"]);
		const parsed = parseDtcg({ payload: out }).document;
		const libs = parsed.sets.filter((s) => s.meta?.library);
		expect(libs.map((s) => s.meta!.library!.collectionKey).sort()).toEqual(["aaaaaa111", "bbbbbb222"]);
	});

	it("other formats get the mode-correct library value and no library tokens", () => {
		const { doc: inlined, inlined: n } = inlineLibraryReferences(doc());
		expect(n).toBeGreaterThan(0);
		expect(inlined.sets.some((s) => s.meta?.library)).toBe(false);
		const css = format(inlined, { target: { format: "css-vars" } }).files.map((f) => f.content).join("\n");
		// Only the unfetched reference is still skipped.
		expect(css.match(/skipped[^*]*/g)).toEqual(["skipped — cross-library alias to VariableID:zzz/9:9 "]);
		expect(css).toMatch(/--fg-accent: #7E2011;/); // light → light library coral/8
		expect(css).toMatch(/--fg-accent: #FDAA86;/); // dark → dark library coral/8
		expect(css).toMatch(/--fg-muted: #333333;/); // chain inside the library: gray/5 → gray/base
		expect(css).not.toMatch(/coral-8/); // the library token itself isn't emitted
	});

	it("resolves a composed color's library part", () => {
		const { doc: inlined } = inlineLibraryReferences(doc());
		const overlay = inlined.sets.find((s) => s.name === "theme")!.tokens.find((t) => t.path.join("/") === "bg/overlay")!;
		expect(overlay.values.Light.composed?.color).toEqual({ literal: "#7E2011" });
	});
});

describe("import", () => {
	const figmaDoc = doc();
	const fileDoc = parseDtcg({ payload: format(doc(), { target: { format: "dtcg" } }).files[0].content }).document;

	it("plans nothing for an unchanged export, and never plans library sets", () => {
		const diff = computeDiffPlan(withoutLibrarySets(figmaDoc), withoutLibrarySets(fileDoc));
		expect(diff.toCreate).toEqual([]);
		expect(diff.toUpdate).toEqual([]);
		expect(diff.toDelete).toEqual([]);
	});

	it("maps a reference into a library set back to the library variable's ID", () => {
		const resolve = makeAliasIdResolver(figmaDoc, fileDoc, new Set(), new Map());
		expect(resolve("{base-color-bbbbbb.coral.8}")).toEqual({ id: "VariableID:bbb/1:1" });
	});

	it("keeps Figma's library alias when the file has the same value, and keeps a real edit", () => {
		const { doc: inlined } = inlineLibraryReferences(doc());
		const theme = inlined.sets.find((s) => s.name === "theme")!;
		const edited = {
			...inlined,
			sets: [{ ...theme, tokens: theme.tokens.map((t) => (t.path.join("/") === "fg/muted" ? { ...t, values: { ...t.values, Light: { literal: "#123456" } } } : t)) }],
		};
		const { doc: adopted, adopted: n } = adoptLibraryAliases(edited, figmaDoc);
		const tok = (p: string) => adopted.sets[0].tokens.find((t) => t.path.join("/") === p)!;
		// Adopted in the canonical form import compares by.
		expect(tok("fg/accent").values.Light.reference).toBe("{__library:VariableID:aaa/1:1}");
		expect(tok("fg/accent").values.Dark.reference).toBe("{__library:VariableID:bbb/1:1}");
		expect(tok("fg/muted").values.Light).toEqual({ literal: "#123456" });
		expect(n).toBe(2);
	});
});

describe("fetchLibraryVariables", () => {
	it("runs one read-only plugin call, routed by file key, and returns its result", async () => {
		const calls: any[] = [];
		const connector = {
			executeCodeViaUI: async (code: string, timeout?: number, fileKey?: string) => {
				calls.push({ code, timeout, fileKey });
				return { success: true, result: { variables: library.variables, collections: library.collections, missing: ["VariableID:gone/1"], truncated: false } };
			},
		};
		const lib = await fetchLibraryVariables(connector as any, ["VariableID:aaa/1:1"], "FILE");
		expect(calls).toHaveLength(1);
		expect(calls[0].fileKey).toBe("FILE");
		expect(calls[0].code).toMatch(/getVariableByIdAsync/);
		expect(calls[0].code).not.toMatch(/setValueForMode|createVariable|importVariableByKeyAsync|\.remove\(/);
		expect(lib.missing).toEqual(["VariableID:gone/1"]);
	});
	it("does nothing without IDs, and reports a failed read", async () => {
		const never = { executeCodeViaUI: async () => { throw new Error("should not run"); } };
		expect((await fetchLibraryVariables(never as any, [])).variables).toEqual([]);
		const failing = { executeCodeViaUI: async () => ({ success: false, error: "timeout" }) };
		await expect(fetchLibraryVariables(failing as any, ["x"])).rejects.toThrow("timeout");
	});
});

// From code review of the first version.
describe("review fixes", () => {
	it("a modes filter doesn't strip the library sets' own modes", () => {
		const d = convertFigmaVariablesToDocument(withLibraryVariables(local, library), { modes: ["Light"] }).document;
		const lib = d.sets.filter((s) => s.meta?.library);
		expect(lib.every((s) => s.modes.length === 1 && s.tokens.every((t) => Object.keys(t.values).length === 1))).toBe(true);
		const css = format(inlineLibraryReferences(d).doc, { target: { format: "css-vars" } }).files[0].content;
		expect(css).toMatch(/--fg-accent: #7E2011;/);
		expect(css).not.toMatch(/var\(--coral/);
	});

	it("a multi-mode library resolves to its default mode, and an unresolvable reference is skipped with a comment, not a dangling var()", () => {
		const twoModeLib: LibraryVariables = {
			...library,
			collections: [{ ...library.collections[0], modes: [{ modeId: "2:0", name: "Default" }, { modeId: "2:1", name: "Compact" }] }, library.collections[1]],
			variables: [
				{ ...library.variables[0], valuesByMode: { "2:0": hex(0.4941, 0.1255, 0.0667), "2:1": hex(0, 0, 1) } },
				// gray/5's chain target (gray/base) wasn't returned
				library.variables[1],
				library.variables[3],
			],
		};
		const d = convertFigmaVariablesToDocument(withLibraryVariables(local, twoModeLib), {}).document;
		const { doc: inlined, unresolved } = inlineLibraryReferences(d);
		expect(unresolved).toBe(1);
		const css = format(inlined, { target: { format: "css-vars" } }).files[0].content;
		expect(css).toMatch(/--fg-accent: #7E2011;/); // Light → the library's Default mode
		expect(css).toMatch(/fg-muted: skipped — cross-library alias to VariableID:aaa\/1:2/);
		expect(css).not.toMatch(/var\(--gray/);
	});

	it("import compares library references by variable, however the file wrote them", () => {
		const figmaDoc = doc();
		// An export from before this change (or libraryTokens: "skip"): opaque references, no library sets.
		const old = convertFigmaVariablesToDocument(local, {}).document;
		const diffOld = computeDiffPlan(withoutLibrarySets(canonicalizeLibraryReferences(figmaDoc)), withoutLibrarySets(canonicalizeLibraryReferences(old)));
		expect(diffOld.toUpdate).toEqual([]);
		// A scoped export that only saw one of the two same-named libraries (untagged set name).
		const scoped = convertFigmaVariablesToDocument(
			withLibraryVariables(local, { ...library, collections: [library.collections[0]], variables: library.variables.slice(0, 3) }),
			{},
		).document;
		const diffScoped = computeDiffPlan(withoutLibrarySets(canonicalizeLibraryReferences(figmaDoc)), withoutLibrarySets(canonicalizeLibraryReferences(scoped)));
		expect(diffScoped.toUpdate.map((u: any) => u.path)).toEqual([]);
	});

	it("re-exporting without library sets isn't refused as losing tokens", () => {
		const withLib = format(doc(), { target: { format: "dtcg" } }).files[0].content;
		const withoutLib = format(convertFigmaVariablesToDocument(local, {}).document, { target: { format: "dtcg" } }).files[0].content;
		const ids = new Set(["VariableCollectionId:1:0", "VariableCollectionId:9:0"]);
		expect(findUnmanagedTokenLoss(withLib, withoutLib, ids)).toBeNull();
	});

	it("value-only files keep an alias they can't verify; matching is never applied to DTCG", () => {
		const figmaUnfetched = convertFigmaVariablesToDocument(local, {}).document; // library read failed
		const theme = figmaUnfetched.sets.find((s) => s.name === "theme")!;
		const code = { ...figmaUnfetched, sets: [{ ...theme, tokens: theme.tokens.map((t) => ({ ...t, values: { Light: { literal: "#000000" }, Dark: t.values.Dark } })) }] };
		const kept = adoptLibraryAliases(code, figmaUnfetched, { keepUnverifiable: true });
		expect(kept.unverified).toBe(3);
		expect(kept.doc.sets[0].tokens[0].values.Light.reference).toMatch(/^\{__library:/);
		const notKept = adoptLibraryAliases(code, figmaUnfetched);
		expect(notKept.unverified).toBe(0);
		expect(notKept.doc.sets[0].tokens[0].values.Light).toEqual({ literal: "#000000" });
	});

	it("reads each level of the library walk in parallel", async () => {
		let code = "";
		await fetchLibraryVariables({ executeCodeViaUI: async (c: string) => ((code = c), { success: true, result: { variables: [], collections: [], missing: [], truncated: false } }) } as any, ["x"]);
		expect(code).toMatch(/Promise\.all\(level\.map/);
	});
});

// From the second review.
describe("second review fixes", () => {
	it("tags library collections whose names collide by slug, not only exactly", () => {
		const lib: LibraryVariables = { ...library, collections: [{ ...library.collections[0], name: "Theme" }], variables: library.variables.slice(0, 3) };
		const names = withLibraryVariables(local, lib).collections.map((c) => c.name);
		expect(names).toContain("Theme (aaaaaa)"); // local "theme" and library "Theme" share a slug
	});

	it("DTCG split by mode keeps opaque library references (no sets it can't hold), and re-imports as unchanged", () => {
		const d = doc();
		expect(documentForFormat(d, "dtcg").sets.some((s) => s.meta?.library)).toBe(true);
		const split = documentForFormat(d, "dtcg", { splitByMode: true });
		expect(split.sets.some((s) => s.meta?.library)).toBe(false);
		const files = format(split, { target: { format: "dtcg", splitByMode: true } }).files;
		const all = files.map((f) => f.content).join("\n");
		expect(all).toMatch(/__library:VariableID:aaa\/1:1/);
		// Re-importing the split files (parsed back, as import does) plans nothing.
		const reparsed = files.map((f) => parseDtcg({ payload: f.content, sourcePath: f.path }).document);
		const merged = { ...reparsed[0], sets: reparsed.flatMap((r) => r.sets) };
		const byName = new Map<string, any>();
		for (const set of merged.sets) {
			const prev = byName.get(set.name);
			byName.set(set.name, prev ? { ...prev, modes: [...prev.modes, ...set.modes], tokens: prev.tokens.map((t: any) => ({ ...t, values: { ...t.values, ...set.tokens.find((u: any) => u.path.join(".") === t.path.join("."))?.values } })) } : set);
		}
		const code = { ...merged, sets: [...byName.values()] };
		const diff = computeDiffPlan(withoutLibrarySets(canonicalizeLibraryReferences(d)), withoutLibrarySets(canonicalizeLibraryReferences(code, d)));
		expect(diff.toUpdate.map((u: any) => u.path)).toEqual([]);
	});

	it("a value-only re-import with matched library values plans no updates", () => {
		const figmaDoc = doc();
		// What a value-only file holds: plain values (a composed color as the color it renders).
		const inlined = inlineLibraryReferences(figmaDoc).doc;
		const css = {
			...inlined,
			sets: inlined.sets.map((s) => ({
				...s,
				tokens: s.tokens.map((t) => ({
					...t,
					values: Object.fromEntries(Object.entries(t.values).map(([m, v]) => [m, v.composed ? { literal: v.literal } : v])),
				})),
			})),
		};
		const { doc: adopted } = adoptLibraryAliases(css, figmaDoc, { keepUnverifiable: true });
		const diff = computeDiffPlan(withoutLibrarySets(canonicalizeLibraryReferences(figmaDoc)), withoutLibrarySets(canonicalizeLibraryReferences(adopted)));
		expect(diff.toUpdate).toEqual([]);
	});

	it("matches a composed library color by what it renders as", () => {
		const figmaDoc = doc();
		const css = inlineLibraryReferences(figmaDoc).doc;
		const theme = css.sets.find((s) => s.name === "theme")!;
		const flat = { ...css, sets: [{ ...theme, tokens: theme.tokens.map((t) => (t.path.join("/") === "bg/overlay" ? { ...t, values: { ...t.values, Light: { literal: t.values.Light.literal } } } : t)) }] };
		const { doc: adopted } = adoptLibraryAliases(flat, figmaDoc);
		const overlay = adopted.sets[0].tokens.find((t) => t.path.join("/") === "bg/overlay")!;
		expect(overlay.values.Light.composed?.color).toEqual({ reference: "{__library:VariableID:aaa/1:1}" });
	});

	it("applies matching only to the sets a value-only file supplied", () => {
		const figmaUnfetched = convertFigmaVariablesToDocument(local, {}).document;
		const theme = figmaUnfetched.sets.find((s) => s.name === "theme")!;
		const code = { ...figmaUnfetched, sets: [{ ...theme, tokens: theme.tokens.map((t) => ({ ...t, values: { Light: { literal: "#000000" }, Dark: t.values.Dark } })) }] };
		expect(adoptLibraryAliases(code, figmaUnfetched, { keepUnverifiable: true, onlySets: new Set(["other"]) }).unverified).toBe(0);
		expect(adoptLibraryAliases(code, figmaUnfetched, { keepUnverifiable: true, onlySets: new Set(["theme"]) }).unverified).toBe(3);
	});

	it("reports variables whose collection couldn't be read as missing", async () => {
		let code = "";
		await fetchLibraryVariables({ executeCodeViaUI: async (c: string) => ((code = c), { success: true, result: { variables: [], collections: [], missing: [], truncated: false } }) } as any, ["x"]);
		expect(code).toMatch(/readCollections\.has\(v\.variableCollectionId\)\) missing\.push/);
	});
});
