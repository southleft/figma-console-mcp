/**
 * Variables from other libraries: a theme whose Light and Dark modes alias two
 * library collections that share a name (as Primer's do). Export must resolve
 * those references, DTCG must carry the library sets and round-trip them, other
 * formats must get the mode-correct value, and import must never plan library
 * sets while still mapping references back to the library variables.
 */
import { computeDiffPlan, findUnmanagedTokenLoss, makeAliasIdResolver, mergeDocuments } from "../src/core/tokens-tools";
import {
	canonicalizeLibraryReferences,
	convertFigmaVariablesToDocument,
	documentForFormat,
	fetchLibraryVariables,
	needsLibraryContext,
	isOpaqueLibraryRef,
	opaqueLibraryId,
	libraryTokenEdits,
	format,
	inlineLibraryReferences,
	isLibraryWarning,
	libraryReader,
	resolveLibraryAliases,
	withRemoteAsLibrary,
	describeLibraryFetch,
	formatDocumentKind,
	isFormatImplemented,
	pickAliasMode,
	skippedWhere,
	skipReferencesToUnresolved,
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
		{ id: "VariableCollectionId:aaa/1:0", name: "base/color", key: "aaaaa1111", modes: [{ modeId: "2:0", name: "default" }], variableIds: [], library: { collectionKey: "aaaaa1111" } },
		{ id: "VariableCollectionId:bbb/1:0", name: "base/color", key: "bbbbb2222", modes: [{ modeId: "3:0", name: "default" }], variableIds: [], library: { collectionKey: "bbbbb2222" } },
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
		expect(names).toEqual(["theme", "other", "base/color (aaaaa1)", "base/color (bbbbb2)"]);
		const reversed = { ...library, collections: [...library.collections].reverse() };
		expect(withLibraryVariables(local, reversed).collections.map((c) => c.name)).toEqual(names);
	});
	it("tags even a unique library name, so a token's name doesn't depend on what else was read", () => {
		const one = { ...library, collections: [library.collections[0]], variables: library.variables.slice(0, 3) };
		const names = withLibraryVariables(local, one).collections.map((c) => c.name);
		expect(names).toContain("base/color (aaaaa1)");
		// Same name whether read alone or alongside its same-named sibling.
		expect(withLibraryVariables(local, library).collections.map((c) => c.name)).toContain("base/color (aaaaa1)");
	});
	it("lengthens the tag when a local collection already has the tagged name", () => {
		const taken = { ...local, collections: [...local.collections, { id: "VariableCollectionId:8:0", name: "Base/Color (AAAAA1)", modes: [{ modeId: "8:0", name: "Default" }], variableIds: [] }] };
		const names = withLibraryVariables(taken, library).collections.map((c) => c.name);
		expect(names).toContain("base/color (aaaaa1111)");
		expect(new Set(names.map((n) => n.toLowerCase())).size).toBe(names.length);
	});
});

describe("export", () => {
	it("resolves references into library sets instead of opaque library IDs", () => {
		const d = doc();
		const accent = d.sets.find((s) => s.name === "theme")!.tokens.find((t) => t.path.join("/") === "fg/accent")!;
		expect(accent.values.Light.reference).toBe("{base-color-aaaaa1.coral.8}");
		expect(accent.values.Dark.reference).toBe("{base-color-bbbbb2.coral.8}");
		expect(d.sets.filter((s) => s.meta?.library).map((s) => s.name)).toEqual(["base/color (aaaaa1)", "base/color (bbbbb2)"]);
	});

	it("DTCG carries the library flag and parses back with it", () => {
		const out = format(doc(), { target: { format: "dtcg" } }).files[0].content;
		// Only the variable that wasn't fetched stays an opaque library reference.
		expect([...new Set(out.match(/__library:[^}"]+/g))]).toEqual(["__library:VariableID:zzz/9:9"]);
		const parsed = parseDtcg({ payload: out }).document;
		const libs = parsed.sets.filter((s) => s.meta?.library);
		expect(libs.map((s) => s.meta!.library!.collectionKey).sort()).toEqual(["aaaaa1111", "bbbbb2222"]);
	});

	it("other formats get the mode-correct library value and no library tokens", () => {
		const { doc: inlined } = inlineLibraryReferences(doc());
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
		expect(resolve("{base-color-bbbbb2.coral.8}")).toEqual({ id: "VariableID:bbb/1:1" });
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
		expect(css).toMatch(/fg-muted: skipped — cross-library alias to VariableID:aaa\/1:3/ /* the variable the chain broke at */);
		expect(css).not.toMatch(/var\(--gray/);
	});

	it("a library chain that leaves a collection and comes back returns in the mode it left in", () => {
		// theme (Light, Dark) → library "scheme" (Light, Dark) → library "contrast"
		// (one mode) → "scheme" again. The way back took its mode from the hop
		// before and landed in the first one, so Dark was written with Light's value.
		const A = "VariableCollectionId:aaa/1:0", B = "VariableCollectionId:bbb/1:0";
		const chained: LibraryVariables = {
			collections: [
				{ id: A, name: "scheme", key: "aaaaa1111", modes: [{ modeId: "2:0", name: "Light" }, { modeId: "2:1", name: "Dark" }], variableIds: [], library: { collectionKey: "aaaaa1111" } },
				{ id: B, name: "contrast", key: "bbbbb2222", modes: [{ modeId: "3:0", name: "Value" }], variableIds: [], library: { collectionKey: "bbbbb2222" } },
			],
			variables: [
				{ id: "VariableID:aaa/1:1", name: "layer/control", key: "k1", resolvedType: "COLOR", variableCollectionId: A, valuesByMode: { "2:0": alias("VariableID:bbb/1:1"), "2:1": alias("VariableID:bbb/1:1") }, remote: true },
				{ id: "VariableID:bbb/1:1", name: "strong", key: "k2", resolvedType: "COLOR", variableCollectionId: B, valuesByMode: { "3:0": alias("VariableID:aaa/1:2") }, remote: true },
				{ id: "VariableID:aaa/1:2", name: "background/strong", key: "k3", resolvedType: "COLOR", variableCollectionId: A, valuesByMode: { "2:0": hex(0.9, 0.9, 0.9), "2:1": hex(0.2, 0.2, 0.2) }, remote: true },
			],
			missing: [],
			truncated: false,
		};
		const file = {
			collections: [{ id: "VariableCollectionId:1:0", name: "theme", modes: [{ modeId: "1:0", name: "Light" }, { modeId: "1:1", name: "Dark" }], variableIds: ["VariableID:1:1"] }],
			variables: [{ id: "VariableID:1:1", name: "surface", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:1:0", valuesByMode: { "1:0": alias("VariableID:aaa/1:1"), "1:1": alias("VariableID:aaa/1:1") } }],
		};
		const d = convertFigmaVariablesToDocument(withLibraryVariables(file, chained), {}).document;
		const { doc: inlined, unresolved } = inlineLibraryReferences(d);
		expect(unresolved).toBe(0);
		expect(inlined.sets[0].tokens[0].values).toMatchObject({ Light: { literal: "#E6E6E6" }, Dark: { literal: "#333333" } });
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
		expect(names).toContain("Theme (aaaaa1)"); // local "theme" and library "Theme" share a slug
	});

	it("DTCG split by mode keeps opaque library references (no sets it can't hold), and re-imports as unchanged", () => {
		const d = doc();
		expect(documentForFormat(d, "dtcg").doc.sets.some((s) => s.meta?.library)).toBe(true);
		const split = documentForFormat(d, "dtcg", { splitByMode: true }).doc;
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

	it("reports variables whose collection couldn't be read as missing", async () => {
		let code = "";
		await fetchLibraryVariables({ executeCodeViaUI: async (c: string) => ((code = c), { success: true, result: { variables: [], collections: [], missing: [], truncated: false } }) } as any, ["x"]);
		expect(code).toMatch(/readCollections\.has\(v\.variableCollectionId\)\) missing\.push/);
	});
});

// From the independent reviews (import safety, export correctness).
describe("independent review fixes", () => {
	// Figma side as import sees it: local variables plus the library, read live.
	const figmaWithLib = () => doc();

	it("a new local collection named like a library collection gets its own aliases, not the library's", () => {
		// Untagged library collection "Primitives" in Figma; the file brings primitives in-house.
		const lib: LibraryVariables = {
			collections: [{ ...library.collections[0], name: "Primitives" }],
			variables: library.variables.slice(0, 3),
			missing: [],
			truncated: false,
		};
		const figmaDoc = convertFigmaVariablesToDocument(withLibraryVariables(local, lib), {}).document;
		const fileDoc = parseDtcg({
			payload: JSON.stringify({
				primitives: { $extensions: { "figma-console-mcp": { originalName: "Primitives" } }, coral: { "8": { $type: "color", $value: "#7E2011" } } },
				brand: { $extensions: { "figma-console-mcp": { originalName: "Brand" } }, accent: { $type: "color", $value: "{primitives.coral.8}" } },
			}),
		}).document;
		const code = canonicalizeLibraryReferences(fileDoc, figmaDoc);
		const resolve = makeAliasIdResolver(
			withoutLibrarySets(canonicalizeLibraryReferences(figmaDoc)),
			withoutLibrarySets(code),
			new Set(["Primitives::coral.8"]),
			new Map(),
		);
		expect(resolve("{primitives.coral.8}")).toEqual({ pending: "Primitives::coral.8" });
	});

	const splitExport = () => {
		const files = format(documentForFormat(figmaWithLib(), "dtcg", { splitByMode: true }).doc, { target: { format: "dtcg", splitByMode: true } }).files;
		const parsed = files.map((f) => parseDtcg({ payload: f.content, sourcePath: f.path }).document);
		const byName = new Map<string, any>();
		for (const set of parsed.flatMap((p) => p.sets)) {
			const prev = byName.get(set.name);
			byName.set(set.name, prev ? { ...prev, modes: [...prev.modes, ...set.modes], tokens: prev.tokens.map((t: any) => ({ ...t, values: { ...t.values, ...set.tokens.find((u: any) => u.path.join(".") === t.path.join("."))?.values } })) } : set);
		}
		return { files, code: { ...parsed[0], sets: [...byName.values()] } };
	};

	it("split-by-mode DTCG has no library set paths anywhere, $extensions included", () => {
		const all = splitExport().files.map((f) => f.content).join("\n");
		expect(all).not.toMatch(/\{base-color-/);
		expect(all).toMatch(/__library:VariableID:aaa\/1:1/);
	});

	it("re-importing a split export plans nothing even when the library can't be read", () => {
		const figmaNoLib = convertFigmaVariablesToDocument(local, {}).document; // library read failed
		const { code } = splitExport();
		const diff = computeDiffPlan(withoutLibrarySets(canonicalizeLibraryReferences(figmaNoLib)), withoutLibrarySets(canonicalizeLibraryReferences(code, figmaNoLib)));
		expect(diff.toUpdate.map((u: any) => u.path)).toEqual([]);
	});

	it("a split export doesn't retarget to a local collection that later took the library's set name", () => {
		const { code } = splitExport();
		// Later: the file gained a local "base/color (aaaaa1)"-slug collection with the same path.
		const laterLocal = {
			...local,
			collections: [...local.collections, { id: "VariableCollectionId:7:0", name: "base/color (aaaaa1)", modes: [{ modeId: "7:0", name: "Default" }], variableIds: ["VariableID:7:1"] }],
			variables: [...local.variables, { id: "VariableID:7:1", name: "coral/8", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:7:0", valuesByMode: { "7:0": hex(0, 0, 0) } }],
		};
		const figmaLater = convertFigmaVariablesToDocument(withLibraryVariables(laterLocal, library), {}).document;
		const codeLocal = withoutLibrarySets(canonicalizeLibraryReferences(code, figmaLater));
		const diff = computeDiffPlan(withoutLibrarySets(canonicalizeLibraryReferences(figmaLater)), codeLocal);
		expect(diff.toUpdate.map((u: any) => u.path)).toEqual([]);
		const resolve = makeAliasIdResolver(withoutLibrarySets(canonicalizeLibraryReferences(figmaLater)), codeLocal, new Set(), new Map());
		const overlay = codeLocal.sets.find((s) => s.name === "theme")!.tokens.find((t) => t.path.join(".") === "bg.overlay")!;
		const colorRef = (overlay.values.Light.composed!.color as { reference: string }).reference;
		expect(resolve(colorRef)).toEqual({ id: "VariableID:aaa/1:1" });
	});

	const withComposed = (opacityId: string) => ({
		...local,
		variables: [
			...local.variables.filter((v) => v.name !== "bg/overlay"),
			{ id: "VariableID:1:3", name: "bg/overlay", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:1:0", valuesByMode: { "1:0": { color: alias("VariableID:aaa/1:1"), opacity: alias(opacityId) }, "1:1": hex(0, 0, 0) } },
		],
	});

	it("a composed color whose opacity can't be read is skipped, not written as the opaque color", () => {
		const d = convertFigmaVariablesToDocument(withLibraryVariables(withComposed("VariableID:gone/9:9"), library), {}).document;
		const css = format(inlineLibraryReferences(d).doc, { target: { format: "css-vars" } }).files[0].content;
		expect(css).not.toMatch(/--bg-overlay: #7E2011;/);
		expect(css).toMatch(/bg-overlay: skipped/);
	});

	it("a library variable that is itself an unresolvable composed color is skipped too", () => {
		const scrimLib: LibraryVariables = {
			...library,
			variables: [
				...library.variables,
				{ id: "VariableID:aaa/1:9", name: "scrim", key: "k9", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:aaa/1:0", valuesByMode: { "2:0": { color: alias("VariableID:aaa/1:1"), opacity: alias("VariableID:gone/9:9") } }, remote: true },
			],
		};
		const withScrim = {
			...local,
			variables: [...local.variables, { id: "VariableID:1:4", name: "bg/scrim", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:1:0", valuesByMode: { "1:0": alias("VariableID:aaa/1:9"), "1:1": hex(0, 0, 0) } }],
		};
		const d = convertFigmaVariablesToDocument(withLibraryVariables(withScrim, scrimLib), {}).document;
		const css = format(inlineLibraryReferences(d).doc, { target: { format: "css-vars" } }).files[0].content;
		expect(css).not.toMatch(/--bg-scrim: #7E2011;/);
		expect(css).toMatch(/bg-scrim: skipped/);
	});

	it("a library token without its recorded ID takes the ID from Figma's side, never {unknown}", () => {
		const figmaDoc = figmaWithLib();
		const fileDoc = parseDtcg({ payload: format(figmaDoc, { target: { format: "dtcg" } }).files[0].content }).document;
		// Hand-edited file: the library token lost its variableId.
		const stripped = {
			...fileDoc,
			sets: fileDoc.sets.map((s) =>
				s.meta?.library
					? { ...s, tokens: s.tokens.map((t) => ({ ...t, extensions: { ...t.extensions, "figma-console-mcp": { ...t.extensions?.["figma-console-mcp"], variableId: undefined } } })) }
					: s,
			),
		};
		const code = canonicalizeLibraryReferences(stripped as any, figmaDoc);
		const all = JSON.stringify(code.sets.filter((s) => !s.meta?.library));
		expect(all).not.toMatch(/\{unknown\}/);
		const diff = computeDiffPlan(withoutLibrarySets(canonicalizeLibraryReferences(figmaDoc)), withoutLibrarySets(code));
		expect(diff.toUpdate).toEqual([]);
	});
});

// From the final code review.
describe("final review fixes", () => {
	const libSet = (name: string, tokens: any[]) => ({ name, modes: ["default"], tokens, meta: { library: { collectionKey: "k" } } });
	const tok = (path: string, values: any, variableId?: string) => ({ path: path.split("."), type: "color", values, extensions: variableId ? { "figma-console-mcp": { variableId } } : undefined });

	it("a composed value with a top-level library reference gets its parts converted too", () => {
		const d: any = {
			sets: [
				libSet("lib", [tok("a", { default: { literal: "#112233" } }, "VariableID:L/1"), tok("op", { default: { literal: 50 } }, "VariableID:L/2")]),
				{ name: "theme", modes: ["Light"], tokens: [tok("fg", { Light: { reference: "{lib.a}", composed: { color: { reference: "{lib.a}" }, opacity: { reference: "{lib.op}" } } } })] },
			],
		};
		const out = JSON.stringify(canonicalizeLibraryReferences(d).sets[1]);
		expect(out).not.toMatch(/\{lib\./);
		expect(out).toMatch(/__library:VariableID:L\/1/);
		expect(out).toMatch(/__library:VariableID:L\/2/);
	});

	it("merging import files keeps a library set and a same-named local set apart, and the local one wins", () => {
		const local1: any = { sets: [{ name: "Primitives", modes: ["Default"], tokens: [tok("blue.500", { Default: { literal: "#0000FF" } })] }] };
		const old: any = { sets: [libSet("Primitives", [tok("blue.500", { default: { literal: "#0000AA" } }, "VariableID:L/9")])] };
		for (const order of [[local1, old], [old, local1]]) {
			const merged = mergeDocuments(order);
			expect(merged.sets.filter((s: any) => s.name === "Primitives")).toHaveLength(2);
			expect(withoutLibrarySets(merged).sets.map((s: any) => s.name)).toEqual(["Primitives"]);
			const withRef = { ...merged, sets: [...merged.sets, { name: "Brand", modes: ["Default"], tokens: [tok("accent", { Default: { reference: "{primitives.blue.500}" } })] }] };
			const brand = canonicalizeLibraryReferences(withRef).sets.find((s: any) => s.name === "Brand")!;
			expect(brand.tokens[0].values.Default.reference).toBe("{primitives.blue.500}"); // stays local
		}
	});

	it("import reads the library only when the file has references it can't map on its own", () => {
		const exported = parseDtcg({ payload: format(doc(), { target: { format: "dtcg" } }).files[0].content }).document;
		expect(needsLibraryContext(exported)).toBe(false); // carries its library sets with IDs
		expect(needsLibraryContext(convertFigmaVariablesToDocument(local, {}).document)).toBe(false); // opaque form
		// A reference that resolves nowhere in the file (a split file imported
		// alone): only the library read can tell whether it names a library token.
		const orphan: any = { sets: [{ name: "theme", modes: ["Light"], tokens: [tok("fg", { Light: { reference: "{base-color-a1b2c3.coral.8}" } })] }] };
		expect(needsLibraryContext(orphan)).toBe(true);
		// An untagged path (a typo, a collection outside the file) can't be a library set's.
		const typo: any = { sets: [{ name: "theme", modes: ["Light"], tokens: [tok("fg", { Light: { reference: "{base-color-zzz.coral.8}" } })] }] };
		expect(needsLibraryContext(typo)).toBe(false);
	});
});

// From the fourth review.
describe("fourth review fixes", () => {
	const libSet = (name: string, modes: string[], tokens: any[]) => ({ name, modes, tokens, meta: { library: { collectionKey: "k" } } });
	const tok = (path: string, values: any, variableId?: string) => ({ path: path.split("."), type: "color", values, extensions: variableId ? { "figma-console-mcp": { variableId } } : undefined });

	it("reports values it couldn't resolve, so callers can say tokens were skipped", () => {
		const d = convertFigmaVariablesToDocument(
			withLibraryVariables(
				{ ...local, variables: local.variables.map((v) => (v.name === "bg/overlay" ? { ...v, valuesByMode: { "1:0": { color: alias("VariableID:aaa/1:1"), opacity: alias("VariableID:gone/9:9") }, "1:1": hex(0, 0, 0) } } : v)) },
				library,
			),
			{},
		).document;
		expect(documentForFormat(d, "css-vars").unresolved).toBeGreaterThan(0);
		expect(documentForFormat(d, "dtcg").unresolved).toBe(0);
	});

	it("only the exact opaque forms count as unreadable, not a collection named 'Unknown …'", () => {
		expect(isOpaqueLibraryRef("{__library:VariableID:x/1}")).toBe(true);
		expect(isOpaqueLibraryRef("{unknown}")).toBe(true);
		expect(isOpaqueLibraryRef("{unknown-states.red}")).toBe(false);
		const d: any = {
			sets: [
				libSet("lib", ["default"], [tok("op", { default: { literal: 50 } }, "VariableID:L/2")]),
				{ name: "Unknown states", modes: ["Light"], tokens: [tok("red", { Light: { literal: "#FF0000" } })] },
				{ name: "theme", modes: ["Light"], tokens: [tok("fg", { Light: { literal: "#FF000080", composed: { color: { reference: "{unknown-states.red}" }, opacity: { reference: "{lib.op}" } } } })] },
			],
		};
		const { doc: out, unresolved } = inlineLibraryReferences(d);
		expect(unresolved).toBe(0);
		const fg = out.sets.find((s: any) => s.name === "theme")!.tokens[0].values.Light;
		expect(fg.composed?.color).toEqual({ reference: "{unknown-states.red}" });
		expect(fg.composed?.opacity).toEqual({ literal: 50 });
	});

	it("matches mode names ignoring case (a library's 'dark' for a theme's 'Dark')", () => {
		const d: any = {
			sets: [
				libSet("palette", ["light", "dark"], [tok("bg", { light: { literal: "#FFFFFF" }, dark: { literal: "#000000" } }, "VariableID:P/1")]),
				{ name: "theme", modes: ["Light", "Dark"], tokens: [tok("surface", { Light: { reference: "{palette.bg}" }, Dark: { reference: "{palette.bg}" } })] },
			],
		};
		const surface = inlineLibraryReferences(d).doc.sets[0].tokens[0].values;
		expect(surface.Light).toEqual({ literal: "#FFFFFF" });
		expect(surface.Dark).toEqual({ literal: "#000000" });
	});

	it("reads the library for references into library tokens that lost their ID, and for references the file can't map", () => {
		const mapped: any = { sets: [libSet("lib", ["default"], [tok("a", { default: { literal: "#000000" } }, "VariableID:L/1")]), { name: "theme", modes: ["Light"], tokens: [tok("fg", { Light: { reference: "{lib.a}" } })] }] };
		expect(needsLibraryContext(mapped)).toBe(false);
		const dangling: any = { sets: [libSet("lib", ["default"], [tok("a", { default: { literal: "#000000" } }, "VariableID:L/1")]), { name: "theme", modes: ["Light"], tokens: [tok("fg", { Light: { reference: "{palette-a1b2c3.missing}" } })] }] };
		expect(needsLibraryContext(dangling)).toBe(true);
		const typo: any = { sets: [{ name: "theme", modes: ["Light"], tokens: [tok("fg", { Light: { reference: "{colors.missing}" } })] }] };
		expect(needsLibraryContext(typo)).toBe(false);
		const lostId: any = { sets: [libSet("lib", ["default"], [tok("a", { default: { literal: "#000000" } })]), { name: "theme", modes: ["Light"], tokens: [tok("fg", { Light: { reference: "{lib.a}" } })] }] };
		expect(needsLibraryContext(lostId)).toBe(true);
	});

	it("a library collection named exactly like an earlier tag still gets a unique name", () => {
		const third = { ...library.collections[0], id: "VariableCollectionId:ccc/1:0", key: "cccccc333", name: "base/color (aaaaa1)" };
		const lib: LibraryVariables = { ...library, collections: [...library.collections, third] };
		const names = withLibraryVariables(local, lib).collections.map((c) => c.name);
		expect(new Set(names).size).toBe(names.length);
	});

	it("refuses a library read that ran in a different file, in the same call", async () => {
		const ran = (fileKey: string | null) => ({ executeCodeViaUI: async () => ({ success: true, result: { variables: [], collections: [], missing: [], truncated: false, fileKey } }) });
		await expect(fetchLibraryVariables(ran("OTHER") as any, ["x"], undefined, { expectFileKey: "MINE" })).rejects.toThrow(/different Figma file/);
		await expect(fetchLibraryVariables(ran("MINE") as any, ["x"], undefined, { expectFileKey: "MINE" })).resolves.toBeTruthy();
		await expect(fetchLibraryVariables(ran(null) as any, ["x"], undefined, { expectFileKey: "MINE" })).resolves.toBeTruthy();
	});

	it("resolveLibraryAliases passes some of the payload's own variables as anchors", async () => {
		let got: any[] = [];
		await resolveLibraryAliases(local, async (_ids, anchors) => ((got = anchors), library));
		expect(got.length).toBeGreaterThan(0);
		expect(got.every((a: any) => local.variables.some((v) => v.id === a.id && v.name === a.name))).toBe(true);
	});
});

// From the fifth review and the independent re-review.
describe("fifth review fixes", () => {
	// theme/fg/accent → library (aaa unreadable in Light); other/x → theme/fg/accent.
	const chained = () => {
		const withAlias = {
			...local,
			variables: [...local.variables.filter((v) => v.name !== "x"), { id: "VariableID:9:1", name: "x", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:9:0", valuesByMode: { "9:0": alias("VariableID:1:1") } }],
		};
		const lib: LibraryVariables = { ...library, variables: library.variables.filter((v) => v.id !== "VariableID:aaa/1:1"), missing: ["VariableID:aaa/1:1"] };
		return { withAlias, lib };
	};
	const defined = (css: string) => new Set([...css.matchAll(/^\s*(--[a-z0-9-]+):/gm)].map((m) => m[1]));
	const used = (css: string) => [...css.matchAll(/var\((--[a-z0-9-]+)\)/g)].map((m) => m[1]);

	it("a token that aliases a skipped token is skipped too, in every format", () => {
		const { withAlias, lib } = chained();
		const d = convertFigmaVariablesToDocument(withLibraryVariables(withAlias, lib), {}).document;
		const { doc: out, unresolved } = documentForFormat(d, "css-vars");
		expect(unresolved).toBeGreaterThanOrEqual(1); // x, skipped because its target is
		const css = format(out, { target: { format: "css-vars" } }).files[0].content;
		expect(used(css).filter((u) => !defined(css).has(u))).toEqual([]);
		const scss = format(documentForFormat(d, "scss").doc, { target: { format: "scss" } }).files[0].content;
		expect(scss).not.toMatch(/\$x: \$fg-accent;/);
		const sd = format(documentForFormat(d, "style-dictionary-v3").doc, { target: { format: "style-dictionary-v3" } }).files[0].content;
		expect(sd).not.toMatch(/"\{fg\.accent\}"/);
	});

	it("does the same for a 'skip' export (no library sets at all)", () => {
		const { withAlias } = chained();
		const d = convertFigmaVariablesToDocument(withAlias, {}).document;
		const css = format(documentForFormat(d, "css-vars").doc, { target: { format: "css-vars" } }).files[0].content;
		expect(used(css).filter((u) => !defined(css).has(u))).toEqual([]);
	});

	it("leaves files without library references byte-identical", () => {
		const plain = { ...local, variables: local.variables.map((v) => ({ ...v, valuesByMode: Object.fromEntries(Object.keys(v.valuesByMode).map((m) => [m, hex(0.1, 0.2, 0.3)])) })) };
		const d = convertFigmaVariablesToDocument(plain, {}).document;
		expect(documentForFormat(d, "css-vars").doc).toBe(d);
	});

	it("DTCG split by collection is self-contained: the theme file imported alone plans nothing", () => {
		const figmaDoc = doc();
		const out = documentForFormat(figmaDoc, "dtcg", { splitByCollection: true }).doc;
		const files = format(out, { target: { format: "dtcg", splitByCollection: true } }).files;
		const themeFile = files.find((f) => /theme/i.test(f.path))!;
		expect(themeFile.content).not.toMatch(/"\{base-color-/);
		const code = parseDtcg({ payload: themeFile.content, sourcePath: themeFile.path }).document;
		const diff = computeDiffPlan(withoutLibrarySets(canonicalizeLibraryReferences(figmaDoc)), withoutLibrarySets(canonicalizeLibraryReferences(code, figmaDoc)));
		expect(diff.toUpdate.map((u: any) => u.path)).toEqual([]);
	});

	it("DTCG split keeps library references even with resolveAliases (the DTCG writer keeps every alias)", () => {
		const figmaDoc = doc();
		const out = documentForFormat(figmaDoc, "dtcg", { splitByMode: true, resolveAliases: true }).doc;
		const files = format(out, { target: { format: "dtcg", splitByMode: true, resolveAliases: true } }).files;
		const all = files.map((f) => f.content).join("\n");
		expect(all).toMatch(/__library:VariableID:aaa\/1:1/);
		// So the unchanged files, imported together, plan no changes.
		const code = mergeDocuments(files.map((f) => parseDtcg({ payload: f.content, sourcePath: f.path }).document));
		const diff = computeDiffPlan(withoutLibrarySets(canonicalizeLibraryReferences(figmaDoc)), withoutLibrarySets(canonicalizeLibraryReferences(code, figmaDoc)));
		expect(diff.toUpdate.map((u: any) => u.path)).toEqual([]);
	});

	it("reports tokens added or changed inside library sets on import", () => {
		const exported = parseDtcg({ payload: format(doc(), { target: { format: "dtcg" } }).files[0].content }).document;
		expect(libraryTokenEdits(exported)).toEqual([]);
		const edited = {
			...exported,
			sets: exported.sets.map((s) =>
				s.meta?.library && s.name.endsWith("(aaaaa1)")
					? { ...s, tokens: [...s.tokens.map((t) => (t.path.join(".") === "coral.8" ? { ...t, values: { default: { literal: "#123456" } } } : t)), { path: ["new"], type: "color", values: { default: { literal: "#000000" } } } as any] }
					: s,
			),
		};
		expect(libraryTokenEdits(edited).sort()).toEqual(["base/color (aaaaa1)/coral/8", "base/color (aaaaa1)/new"]);
	});

	it("the library walk reports non-remote and truncated variables as missing", async () => {
		let code = "";
		await fetchLibraryVariables({ executeCodeViaUI: async (c: string) => ((code = c), { success: true, result: { variables: [], collections: [], missing: [], truncated: false } }) } as any, ["x"]);
		expect(code).toMatch(/if \(!v\) \{ missing\.push/);
		expect(code).toMatch(/if \(!v\.remote\) \{ local\.push/);
	});

	it("variables past the read limit are reported as not read, not as missing", async () => {
		const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
		const ids = Array.from({ length: 10002 }, (_, i) => `VariableID:lib/1:${i}`);
		const figma = {
			fileKey: null,
			variables: {
				getVariableByIdAsync: async (id: string) => ({ id, name: id, key: id, remote: true, resolvedType: "COLOR", variableCollectionId: "C:lib", valuesByMode: { m: { r: 0, g: 0, b: 0, a: 1 } } }),
				getVariableCollectionByIdAsync: async (id: string) => ({ id, name: "lib", key: "abcde11", modes: [{ modeId: "m", name: "Default" }] }),
			},
		};
		const lib = await fetchLibraryVariables({ executeCodeViaUI: async (code: string) => ({ success: true, result: await new AsyncFunction("figma", code)(figma) }) } as any, ids);
		expect(lib.truncated).toBe(true);
		expect(lib.variables.length).toBe(10000);
		expect(lib.missing).toEqual([]);
		expect(lib.unread).toHaveLength(2);
		expect(describeLibraryFetch(lib).join(" ")).toMatch(/2 referenced variables weren't read/);
	});
});

// From the sixth review.
describe("sixth review fixes", () => {
	const tok = (path: string, values: any) => ({ path: path.split("."), type: "color", values });
	const opaque = "{__library:VariableID:gone/1:1}";

	it("an alias loop across collections with different modes terminates", () => {
		const d: any = {
			sets: [
				{ name: "a", modes: ["Light", "Dark"], tokens: [tok("x", { Light: { reference: "{b.y}" }, Dark: { literal: "#000000" } })] },
				{ name: "b", modes: ["Default"], tokens: [tok("y", { Default: { reference: "{a.x}" } })] },
			],
		};
		expect(() => skipReferencesToUnresolved(d)).not.toThrow();
		expect(skipReferencesToUnresolved(d).skipped).toBe(0);
	});

	it("SCSS and Style Dictionary skip a reference whose target's primary-mode value is skipped; CSS doesn't", () => {
		const d: any = {
			sets: [
				{ name: "theme", modes: ["Light", "Dark"], tokens: [tok("fg", { Light: { reference: opaque }, Dark: { literal: "#FFFFFF" } }), tok("link", { Light: { reference: "{theme.fg}" }, Dark: { reference: "{theme.fg}" } })] },
			],
		};
		const withPrimary = skipReferencesToUnresolved(d, { primaryModeMatters: true }).doc.sets[0].tokens.find((t: any) => t.path[0] === "link")!.values;
		expect(isOpaqueLibraryRef(withPrimary.Dark.reference)).toBe(true); // skipped, like its target
		const css = skipReferencesToUnresolved(d).doc.sets[0].tokens.find((t: any) => t.path[0] === "link")!.values;
		expect(css.Dark.reference).toBe("{theme.fg}");
		const scss = format(documentForFormat(d, "scss").doc, { target: { format: "scss" } }).files[0].content;
		expect(scss).not.toMatch(/"Dark": \$fg\b/); // would reference a skipped variable
	});

	it("isLibraryWarning knows the library messages and nothing else", () => {
		expect(isLibraryWarning("Included 3 variables from 1 library collection (\"x\") so references to them resolve.")).toBe(true);
		expect(isLibraryWarning("Alias to unknown variable ID VariableID:x/1")).toBe(true);
		expect(isLibraryWarning("Token color.bg has no value for mode Dark")).toBe(false);
	});

});

// From the seventh review.
describe("seventh review fixes", () => {
	const tok = (path: string, values: any) => ({ path: path.split("."), type: "color", values });

	it("a modes filter limits which library variables are read", () => {
		// Light aliases aaa/*, Dark aliases bbb/1:1.
		expect(unknownAliasIds(local, ["VariableCollectionId:1:0"], ["Light"]).sort()).toEqual(["VariableID:aaa/1:1", "VariableID:aaa/1:2"]);
		expect(unknownAliasIds(local, ["VariableCollectionId:1:0"], ["Dark"])).toEqual(["VariableID:bbb/1:1"]);
		// A collection with none of the modes exports no values: its aliases aren't read.
		expect(unknownAliasIds(local, undefined, ["Light"])).not.toContain("VariableID:zzz/9:9");
	});

	it("import skips the library read for references to the Figma file's own variables", () => {
		const partial: any = { sets: [{ name: "colors", modes: ["Default"], tokens: [tok("gap", { Default: { reference: "{spacing-a1b2c3.base}" } })] }] };
		const figma: any = { sets: [{ name: "spacing-a1b2c3", modes: ["Default"], tokens: [{ path: ["base"], type: "dimension", values: { Default: { literal: 4 } } }] }] };
		expect(needsLibraryContext(partial)).toBe(true);
		expect(needsLibraryContext(partial, figma)).toBe(false);
	});

	it("the composed-color fallback notes count as library warnings", () => {
		expect(isLibraryWarning("x in CSS: exported as its resolved color because its color is a library variable.")).toBe(true);
		expect(isLibraryWarning("x in CSS: exported as its resolved color because its opacity is a library variable.")).toBe(true);
	});

	it("one rule decides each format's document", () => {
		expect(formatDocumentKind("dtcg")).toBe("dtcg");
		expect(formatDocumentKind("dtcg", { splitByMode: true })).toBe("dtcg-split");
		expect(formatDocumentKind("dtcg", { splitByCollection: true, resolveAliases: true })).toBe("dtcg-split");
		expect(formatDocumentKind("css-vars")).toBe("values:mode");
		expect(formatDocumentKind("tailwind-v4")).toBe("values:mode");
		expect(formatDocumentKind("scss")).toBe("values:primary");
		expect(formatDocumentKind("style-dictionary-v3")).toBe("values:written");
		expect(formatDocumentKind("style-dictionary-v3", { splitByCollection: true })).toBe("values:written-per-set");
		for (const f of ["json-flat", "ts-module", "tailwind-v3", "tokens-studio"]) expect(formatDocumentKind(f)).toBe("values:mode");
	});

	it("references into a tagged library set use the tagged path (as the docs show)", () => {
		const content = format(doc(), { target: { format: "dtcg" } }).files[0].content;
		expect(content).toMatch(/"\{base-color-aaaaa1\.coral\.8\}"/);
	});
});

// From the eighth review.
describe("eighth review fixes", () => {
	const lib: LibraryVariables = {
		collections: [{ id: "VariableCollectionId:p/1:0", name: "palette", key: "pppppp1", modes: [{ modeId: "p:0", name: "light" }, { modeId: "p:1", name: "dark" }], variableIds: [], library: { collectionKey: "pppppp1" } }],
		variables: [{ id: "VariableID:p/1:1", name: "grey/900", key: "kp", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:p/1:0", valuesByMode: { "p:0": hex(1, 1, 1), "p:1": hex(0, 0, 0) }, remote: true }],
		missing: [],
		truncated: false,
	};
	const theme = (target: string) => ({
		collections: [{ id: "VariableCollectionId:t", name: "theme", modes: [{ modeId: "t:0", name: "Light" }, { modeId: "t:1", name: "Dark" }], variableIds: ["VariableID:t:1"] }],
		variables: [{ id: "VariableID:t:1", name: "scrim", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:t", valuesByMode: { "t:0": { color: alias(target), opacity: 50 }, "t:1": { color: alias(target), opacity: 50 } } }],
	});

	it("a composed color aliasing a library matches its modes ignoring case, like plain aliases", () => {
		const d = convertFigmaVariablesToDocument(withLibraryVariables(theme("VariableID:p/1:1"), lib), {}).document;
		const out = documentForFormat(d, "json-flat").doc;
		const scrim = out.sets.find((s: any) => s.name === "theme")!.tokens[0].values;
		expect(String(scrim.Dark.literal).toUpperCase()).toMatch(/^#000000/);
		expect(String(scrim.Light.literal).toUpperCase()).toMatch(/^#FFFFFF/);
	});

	it("local collections keep exact mode matching (files without libraries are unchanged)", () => {
		const localPalette = { ...lib.collections[0], id: "VariableCollectionId:lp", library: undefined } as any;
		const payload = theme("VariableID:lp:1");
		payload.collections.push({ ...localPalette, variableIds: ["VariableID:lp:1"] });
		(payload.variables as any[]).push({ ...lib.variables[0], id: "VariableID:lp:1", variableCollectionId: "VariableCollectionId:lp", remote: undefined });
		const d = convertFigmaVariablesToDocument(payload, {}).document;
		const scrim = d.sets.find((s: any) => s.name === "theme")!.tokens[0].values;
		// "Dark" doesn't exactly match "dark": the default (first) mode, as before.
		expect(String(scrim.Dark.literal).toUpperCase()).toMatch(/^#FFFFFF/);
	});
});

// From the eighth /code-review.
describe("eighth code-review fixes", () => {
	const tok = (path: string, values: any) => ({ path: path.split("."), type: "color", values });
	const opaque = "{__library:VariableID:gone/1:1}";

	it("SCSS's primary mode is the one the writer picks (Light, even when Dark comes first)", () => {
		const d: any = {
			sets: [
				{ name: "brand", modes: ["Dark", "Light"], tokens: [tok("fg", { Dark: { literal: "#000000" }, Light: { reference: opaque } })] },
				{ name: "semantic", modes: ["Dark", "Light"], tokens: [tok("text", { Dark: { reference: "{brand.fg}" }, Light: { literal: "#FFFFFF" } })] },
			],
		};
		const scss = format(documentForFormat(d, "scss").doc, { target: { format: "scss" } }).files.map((f) => f.content).join("\n");
		const defined = new Set([...scss.matchAll(/^\s*(\$[A-Za-z0-9_-]+)\s*:/gm)].map((m) => m[1]));
		const used = [...scss.matchAll(/"[^"]+":\s*(\$[A-Za-z0-9_-]+)|:\s(\$[A-Za-z0-9_-]+);/g)].map((m) => m[1] ?? m[2]);
		expect(used.filter((u) => !defined.has(u))).toEqual([]);
	});

	it("formats that resolve each mode keep a value whose own mode resolves (JSON)", () => {
		const d: any = {
			sets: [
				{ name: "brand", modes: ["Light", "Dark"], tokens: [tok("fg", { Light: { reference: opaque }, Dark: { literal: "#000000" } })] },
				{ name: "semantic", modes: ["Light", "Dark"], tokens: [tok("text", { Light: { reference: "{brand.fg}" }, Dark: { reference: "{brand.fg}" } })] },
			],
		};
		const json = format(documentForFormat(d, "json-flat").doc, { target: { format: "json-flat" } }).files[0].content;
		expect(json).toMatch(/"text--dark": "#000000"/);
	});

	it("a plain alias and a composed color over the same library chain agree on the mode", () => {
		// theme (Light/Dark) -> L1 (single "Default") -> L2 (Light/Dark).
		const lib: LibraryVariables = {
			collections: [
				{ id: "VariableCollectionId:l1/1:0", name: "l1", key: "l1l1l1", modes: [{ modeId: "a:0", name: "Default" }], variableIds: [], library: { collectionKey: "l1l1l1" } },
				{ id: "VariableCollectionId:l2/1:0", name: "l2", key: "l2l2l2", modes: [{ modeId: "b:0", name: "Light" }, { modeId: "b:1", name: "Dark" }], variableIds: [], library: { collectionKey: "l2l2l2" } },
			],
			variables: [
				{ id: "VariableID:l1/1:1", name: "mid", key: "k1", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:l1/1:0", valuesByMode: { "a:0": alias("VariableID:l2/1:1") }, remote: true },
				{ id: "VariableID:l2/1:1", name: "end", key: "k2", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:l2/1:0", valuesByMode: { "b:0": hex(1, 1, 1), "b:1": hex(0, 0, 0) }, remote: true },
			],
			missing: [],
			truncated: false,
		};
		const theme = {
			collections: [{ id: "VariableCollectionId:t", name: "theme", modes: [{ modeId: "t:0", name: "Light" }, { modeId: "t:1", name: "Dark" }], variableIds: ["VariableID:t:1", "VariableID:t:2"] }],
			variables: [
				{ id: "VariableID:t:1", name: "plain", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:t", valuesByMode: { "t:0": alias("VariableID:l1/1:1"), "t:1": alias("VariableID:l1/1:1") } },
				{ id: "VariableID:t:2", name: "scrim", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:t", valuesByMode: { "t:0": { color: alias("VariableID:l1/1:1"), opacity: 100 }, "t:1": { color: alias("VariableID:l1/1:1"), opacity: 100 } } },
			],
		};
		const d = convertFigmaVariablesToDocument(withLibraryVariables(theme, lib), {}).document;
		const vals = documentForFormat(d, "json-flat").doc.sets.find((s: any) => s.name === "theme")!.tokens;
		const plain = String(vals.find((t: any) => t.path[0] === "plain")!.values.Dark.literal).toUpperCase().slice(0, 7);
		const scrim = String(vals.find((t: any) => t.path[0] === "scrim")!.values.Dark.literal).toUpperCase().slice(0, 7);
		expect(plain).toBe(scrim);
	});

	it("isLibraryWarning matches the converter's own library note", () => {
		const payload = { ...local, variables: local.variables.filter((v) => v.name === "bg/overlay").map((v) => ({ ...v, valuesByMode: { "1:0": { color: alias("VariableID:gone/1:1"), opacity: 50 }, "1:1": hex(0, 0, 0) } })) };
		const { warnings } = convertFigmaVariablesToDocument(payload, {});
		const note = warnings.find((w) => /combines a color and an opacity/.test(w));
		expect(note).toBeDefined();
		expect(isLibraryWarning(note!)).toBe(true);
	});

	it("the export loss guard protects tokens added by hand inside a library set", () => {
		const libGroup = (tokens: any) => ({ $extensions: { "figma-console-mcp": { library: { collectionKey: "k" } } }, ...tokens });
		const stamped = { $value: "#000000", $type: "color", $extensions: { "figma-console-mcp": { variableId: "VariableID:L/1" } } };
		const before = JSON.stringify({ "palette (k)": libGroup({ a: stamped, mine: { $value: "#123456", $type: "color" } }) });
		const after = JSON.stringify({ "palette (k)": libGroup({ a: stamped }) });
		expect(findUnmanagedTokenLoss(before, after, new Set())?.codeOnly).toEqual(["palette (k).mine"]);
		// An exported library token that's no longer read isn't loss: it's regenerated.
		expect(findUnmanagedTokenLoss(before.replace(',"mine":{"$value":"#123456","$type":"color"}', ""), JSON.stringify({}), new Set())).toBeNull();
	});
});

// From the ninth review round.
describe("ninth review fixes", () => {
	const tok = (path: string, values: any) => ({ path: path.split("."), type: "color", values });

	it("the skipped count includes values already in the opaque form, and what aliases them", () => {
		const d: any = {
			sets: [{ name: "theme", modes: ["Light"], tokens: [tok("a", { Light: { reference: "{__library:VariableID:x/1:1}" } }), tok("b", { Light: { reference: "{theme.a}" } })] }],
		};
		expect(documentForFormat(d, "css-vars").unresolved).toBe(2);
		expect(documentForFormat(d, "dtcg").unresolved).toBe(0);
	});

	it("a scoped export reads library variables reached through an out-of-scope local collection", () => {
		const payload = {
			collections: [
				{ id: "C:theme", name: "theme", modes: [{ modeId: "t", name: "Light" }], variableIds: ["V:t"] },
				{ id: "C:brand", name: "brand", modes: [{ modeId: "b", name: "Default" }], variableIds: ["V:b"] },
			],
			variables: [
				{ id: "V:t", name: "scrim", resolvedType: "COLOR", variableCollectionId: "C:theme", valuesByMode: { t: { color: alias("V:b"), opacity: 50 } } },
				{ id: "V:b", name: "x", resolvedType: "COLOR", variableCollectionId: "C:brand", valuesByMode: { b: alias("VariableID:lib/1:1") } },
			],
		};
		expect(unknownAliasIds(payload, ["C:theme"])).toEqual(["VariableID:lib/1:1"]);
	});

	it("REST's remote collections become library sets (flagged, tagged, never planned on import)", () => {
		const payload = {
			collections: [
				{ id: "C:theme", name: "theme", modes: [{ modeId: "t", name: "Light" }], variableIds: ["V:t"] },
				{ id: "C:lib", name: "palette", key: "abcde1123", remote: true, modes: [{ modeId: "p", name: "Default" }], variableIds: ["V:p"] },
			],
			variables: [
				{ id: "V:t", name: "fg", resolvedType: "COLOR", variableCollectionId: "C:theme", valuesByMode: { t: alias("V:p") } },
				{ id: "V:p", name: "blue", resolvedType: "COLOR", variableCollectionId: "C:lib", valuesByMode: { p: hex(0, 0, 1) }, remote: true },
			],
		};
		const d = convertFigmaVariablesToDocument(withRemoteAsLibrary(payload), {}).document;
		const libSet = d.sets.find((s: any) => s.meta?.library)!;
		expect(libSet.name).toBe("palette (abcde1)");
		expect(withoutLibrarySets(d).sets.map((s: any) => s.name)).toEqual(["theme"]);
		expect(withRemoteAsLibrary(local)).toBe(local); // no remote collections: unchanged
	});

	it("an unknown local variable ID isn't counted as a library warning", () => {
		expect(isLibraryWarning("Alias to unknown variable ID VariableID:12:34 (likely a cross-library reference). Original ID preserved in reference for round-trip.")).toBe(false);
		expect(isLibraryWarning("Alias to unknown variable ID VariableID:abc/12:34 (likely a cross-library reference). Original ID preserved in reference for round-trip.")).toBe(true);
	});

	it("alias targets that turn out to be local variables aren't reported as missing library variables", async () => {
		const lib = await fetchLibraryVariables(
			{ executeCodeViaUI: async () => ({ success: true, result: { variables: [], collections: [], missing: [], local: ["VariableID:9:9"], truncated: false } }) } as any,
			["VariableID:9:9"],
		);
		expect(lib.missing).toEqual([]);
		const notes = describeLibraryFetch(lib);
		expect(notes.join(" ")).toMatch(/variable in this file that wasn't in the variables read/);
		expect(notes.some(isLibraryWarning)).toBe(false);
	});
});

// From the tenth review round.
describe("tenth review fixes", () => {
	it("a token aliasing a composed color whose part ends in an unreadable library variable is skipped too", () => {
		const payload = {
			collections: [{ id: "C:t", name: "theme", modes: [{ modeId: "t", name: "Light" }], variableIds: ["V:a", "V:x", "V:t"] }],
			variables: [
				{ id: "V:a", name: "a", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { t: alias("VariableID:gone/1:1") } },
				{ id: "V:x", name: "x", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { t: { color: alias("V:a"), opacity: 50 } } },
				{ id: "V:t", name: "t", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { t: alias("V:x") } },
			],
		};
		const d = convertFigmaVariablesToDocument(payload, {}).document;
		for (const f of ["css-vars", "scss", "tailwind-v4"]) {
			const out = format(documentForFormat(d, f).doc, { target: { format: f as any } }).files.map((x) => x.content).join("\n");
			expect(out).not.toMatch(/var\(--x\)|:\s*\$x\b/);
		}
	});

	it("with a modes filter, a cross-collection alias's fallback mode is read too", () => {
		const payload = {
			collections: [
				{ id: "C:x", name: "x", modes: [{ modeId: "n", name: "Night" }], variableIds: ["V:x"] },
				{ id: "C:y", name: "y", modes: [{ modeId: "l", name: "Light" }, { modeId: "d", name: "Dark" }], variableIds: ["V:y"] },
			],
			variables: [
				{ id: "V:x", name: "scrim", resolvedType: "COLOR", variableCollectionId: "C:x", valuesByMode: { n: { color: alias("V:y"), opacity: 50 } } },
				{ id: "V:y", name: "t", resolvedType: "COLOR", variableCollectionId: "C:y", valuesByMode: { l: alias("VariableID:lib/1:1"), d: hex(0, 0, 0) } },
			],
		};
		expect(unknownAliasIds(payload, undefined, ["Night", "Dark"])).toEqual(["VariableID:lib/1:1"]);
	});
});

// From the tenth /code-review: one skip rule, so nothing references a skipped token.
describe("one skip rule", () => {
	const scssDangling = (out: string) => {
		const defined = new Set([...out.matchAll(/^\s*(\$[A-Za-z0-9_-]+)\s*:/gm)].map((m) => m[1]));
		const used = [...out.matchAll(/"[^"]+":\s*(\$[A-Za-z0-9_-]+)|:\s(\$[A-Za-z0-9_-]+)\s*;/g)].map((m) => m[1] ?? m[2]);
		return used.filter((u) => !defined.has(u));
	};
	const cssDangling = (out: string) => {
		const defined = new Set([...out.matchAll(/^\s*(--[A-Za-z0-9_-]+)\s*:/gm)].map((m) => m[1]));
		return [...out.matchAll(/var\((--[A-Za-z0-9_-]+)/g)].map((m) => m[1]).filter((u) => !defined.has(u));
	};
	const render = (payload: any, f: string) =>
		format(documentForFormat(convertFigmaVariablesToDocument(payload, {}).document, f).doc, { target: { format: f as any } }).files.map((x) => x.content).join("\n");

	it("a composed color with a resolved literal and a skipped part stays (as its literal), and so do references to it", () => {
		const payload = {
			collections: [
				{ id: "C:p", name: "prim", modes: [{ modeId: "pd", name: "Default" }, { modeId: "pa", name: "Alt" }], variableIds: ["V:b"] },
				{ id: "C:t", name: "theme", modes: [{ modeId: "tl", name: "Light" }], variableIds: ["V:a", "V:c"] },
			],
			variables: [
				{ id: "V:b", name: "b", resolvedType: "COLOR", variableCollectionId: "C:p", valuesByMode: { pd: hex(1, 0, 0), pa: alias("VariableID:gone/1:1") } },
				{ id: "V:a", name: "a", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { tl: { color: alias("V:b"), opacity: 50 } } },
				{ id: "V:c", name: "c", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { tl: alias("V:a") } },
			],
		};
		const css = render(payload, "css-vars");
		expect(cssDangling(css)).toEqual([]);
		expect(css).toMatch(/--a:/); // written as its resolved color, not skipped
		expect(scssDangling(render(payload, "scss"))).toEqual([]);
	});

	it("SCSS: a primary-mode composed color skipped through its opacity chain takes its references with it", () => {
		const payload = {
			collections: [{ id: "C:t", name: "theme", modes: [{ modeId: "l", name: "Light" }, { modeId: "d", name: "Dark" }], variableIds: ["V:o2", "V:o", "V:a", "V:c"] }],
			variables: [
				{ id: "V:o2", name: "o2", resolvedType: "FLOAT", variableCollectionId: "C:t", valuesByMode: { l: alias("VariableID:gone/1:1"), d: 50 } },
				{ id: "V:o", name: "o", resolvedType: "FLOAT", variableCollectionId: "C:t", valuesByMode: { l: alias("V:o2"), d: alias("V:o2") } },
				{ id: "V:a", name: "a", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { l: { color: hex(1, 0, 0), opacity: alias("V:o") }, d: { color: hex(1, 0, 0), opacity: alias("V:o") } } },
				{ id: "V:c", name: "c", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { l: hex(0, 0, 0), d: alias("V:a") } },
			],
		};
		expect(scssDangling(render(payload, "scss"))).toEqual([]);
		expect(cssDangling(render(payload, "css-vars"))).toEqual([]);
	});

	it("with a modes filter, aliases followed from a fallback-mode target are followed in every mode", () => {
		const payload = {
			collections: [
				{ id: "C:a", name: "a", modes: [{ modeId: "al", name: "Light" }], variableIds: ["V:a"] },
				{ id: "C:x", name: "x", modes: [{ modeId: "xd", name: "Dark" }, { modeId: "xl", name: "Light" }], variableIds: ["V:t", "V:t2"] },
			],
			variables: [
				{ id: "V:a", name: "a", resolvedType: "COLOR", variableCollectionId: "C:a", valuesByMode: { al: { color: alias("V:t"), opacity: 50 } } },
				{ id: "V:t", name: "t", resolvedType: "COLOR", variableCollectionId: "C:x", valuesByMode: { xd: alias("V:t2") } },
				{ id: "V:t2", name: "t2", resolvedType: "COLOR", variableCollectionId: "C:x", valuesByMode: { xd: alias("VariableID:lib/1:1"), xl: hex(0, 0, 0) } },
			],
		};
		expect(unknownAliasIds(payload, undefined, ["Light"])).toEqual(["VariableID:lib/1:1"]);
	});
});

describe("library warnings are recognized in every format", () => {
	it("every warning a formatter gives for an unresolvable library value counts as a library warning", () => {
		const payload = {
			collections: [{ id: "C:t", name: "theme", modes: [{ modeId: "l", name: "Light" }, { modeId: "d", name: "Dark" }], variableIds: ["V:a", "V:b", "V:c", "V:d"] }],
			variables: [
				// A plain alias to a library variable that wasn't read.
				{ id: "V:a", name: "a", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { l: alias("VariableID:gone/1:1"), d: alias("VariableID:gone/1:1") } },
				// A token aliasing it.
				{ id: "V:b", name: "b", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { l: alias("V:a"), d: alias("V:a") } },
				// Composed colors over a library part, with and without a resolvable literal.
				{ id: "V:c", name: "c", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { l: { color: alias("VariableID:gone/1:1"), opacity: 50 }, d: { color: hex(1, 0, 0), opacity: alias("VariableID:gone/1:2") } } },
				{ id: "V:d", name: "d", resolvedType: "FLOAT", variableCollectionId: "C:t", valuesByMode: { l: alias("VariableID:gone/1:3"), d: 4 } },
			],
		};
		const { document, warnings: convertWarnings } = convertFigmaVariablesToDocument(payload, {});
		const library = [...convertWarnings];
		for (const f of ["css-vars", "tailwind-v4", "tailwind-v3", "scss", "ts-module", "json-flat", "json-nested", "style-dictionary-v3", "tokens-studio"]) { // every implemented non-DTCG format (DTCG keeps library references; less isn't implemented)
			library.push(...format(documentForFormat(document, f).doc, { target: { format: f as any } }).warnings);
		}
		expect(library.length).toBeGreaterThan(0);
		expect(library.filter((w) => !isLibraryWarning(w))).toEqual([]);
	});
});

describe("Style Dictionary's written mode", () => {
	it("a single-file export doesn't reference a token whose written (global-primary) value is skipped", () => {
		const tok = (path: string, values: any) => ({ path: path.split("."), type: "color", values });
		const d: any = {
			sets: [
				{ name: "a", modes: ["Brand"], tokens: [tok("a", { Brand: { literal: "#111111" } })] },
				{ name: "tt", modes: ["Dark", "Brand"], tokens: [tok("t", { Dark: { literal: "#000000" }, Brand: { reference: "{__library:VariableID:gone/1:1}" } })] },
				{ name: "ss", modes: ["Dark"], tokens: [tok("s", { Dark: { reference: "{tt.t}" } })] },
			],
		};
		const out = format(documentForFormat(d, "style-dictionary-v3").doc, { target: { format: "style-dictionary-v3" } }).files.map((f) => f.content).join("\n");
		const json = JSON.parse(out);
		// t is written from Brand (the primary across all sets), which is skipped: so is s.
		expect(json.t).toBeUndefined();
		expect(JSON.stringify(json)).not.toMatch(/\{t\}/);
	});

	it("counts skipped values only in the mode it writes", () => {
		const tok = (path: string, values: any) => ({ path: path.split("."), type: "color", values });
		const d: any = {
			sets: [
				{ name: "tt", modes: ["Light", "Dark"], tokens: [tok("t", { Light: { literal: "#FFFFFF" }, Dark: { reference: "{__library:VariableID:gone/1:1}" } })] },
				{ name: "ss", modes: ["Light", "Dark"], tokens: [tok("s", { Light: { reference: "{tt.t}" }, Dark: { reference: "{tt.t}" } })] },
			],
		};
		// Single-file Style Dictionary writes Light: nothing it writes is skipped.
		expect(documentForFormat(d, "style-dictionary-v3").unresolved).toBe(0);
		expect(documentForFormat(d, "css-vars").unresolved).toBe(2);
	});
});

// From the twelfth /code-review.
describe("twelfth review fixes", () => {
	it("anchors are spread across collections", async () => {
		let got: any[] = [];
		const payload = {
			collections: [{ id: "C:1", name: "one", modes: [] }, { id: "C:2", name: "two", modes: [] }],
			variables: [
				...Array.from({ length: 12 }, (_, i) => ({ id: `V:1:${i}`, name: `a/${i}`, variableCollectionId: "C:1", valuesByMode: { m: alias("VariableID:lib/1:1") } })),
				{ id: "V:2:0", name: "b/0", variableCollectionId: "C:2", valuesByMode: { m: 1 } },
			],
		};
		await resolveLibraryAliases(payload, async (_ids, anchors) => ((got = anchors), { collections: [], variables: [], missing: [], truncated: false }));
		expect(got.length).toBe(10);
		expect(got.map((a) => a.id)).toContain("V:2:0");
	});

	it("Tailwind v3 counts skipped values only in each set's primary mode", () => {
		const tok = (path: string, values: any) => ({ path: path.split("."), type: "color", values });
		const d: any = { sets: [{ name: "theme", modes: ["Light", "Dark"], tokens: [tok("a", { Light: { reference: "{__library:VariableID:x/1:1}" }, Dark: { reference: "{__library:VariableID:x/1:1}" } })] }] };
		expect(documentForFormat(d, "tailwind-v3").unresolved).toBe(1);
		expect(documentForFormat(d, "tailwind-v3", { splitByMode: true }).unresolved).toBe(1); // it has no per-mode split
		expect(documentForFormat(d, "css-vars").unresolved).toBe(2);
	});

	it("documents of one kind are built once", () => {
		const d = doc();
		expect(documentForFormat(d, "scss").doc).toBe(documentForFormat(d, "scss").doc);
		expect(documentForFormat(d, "css-vars").doc).toBe(documentForFormat(d, "tailwind-v4").doc);
	});
});

// From the twelfth independent review.
describe("thirteenth review fixes", () => {
	it("SCSS split by mode references the same mode, so it doesn't over-skip", () => {
		const tok = (path: string, values: any) => ({ path: path.split("."), type: "color", values });
		const d: any = {
			sets: [
				{ name: "uu", modes: ["Light", "Dark"], tokens: [tok("u", { Light: { reference: "{__library:VariableID:gone/1:1}" }, Dark: { literal: "#000000" } })] },
				{ name: "tt", modes: ["Light", "Dark"], tokens: [tok("t", { Light: { literal: "#FFFFFF" }, Dark: { reference: "{uu.u}" } })] },
			],
		};
		expect(formatDocumentKind("scss", { splitByMode: true })).toBe("values:mode");
		const t = documentForFormat(d, "scss", { splitByMode: true }).doc.sets.find((s: any) => s.name === "tt")!.tokens[0].values;
		expect(t.Dark.reference).toBe("{uu.u}");
		// One file: $t's Dark entry references $u, whose primary (Light) is skipped.
		expect(isOpaqueLibraryRef(documentForFormat(d, "scss").doc.sets.find((s: any) => s.name === "tt")!.tokens[0].values.Dark.reference)).toBe(true);
	});

	it("the plugin script checks the file before walking, by key or (without one) by anchors", async () => {
		// Run the real script against a fake plugin API.
		const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
		const lookups: string[] = [];
		const figmaWith = (fileKey: string | null, vars: Record<string, any>) => ({
			fileKey,
			variables: {
				getVariableByIdAsync: async (id: string) => (lookups.push(id), vars[id] ?? null),
				getVariableCollectionByIdAsync: async (id: string) => ({ id, name: "lib", key: "abcde11", modes: [{ modeId: "m", name: "Default" }] }),
			},
		});
		const libVar = { id: "VariableID:lib/1:1", name: "red", key: "k", remote: true, resolvedType: "COLOR", variableCollectionId: "C:lib", valuesByMode: { m: { r: 1, g: 0, b: 0, a: 1 } } };
		const anchor = { id: "VariableID:1:1", name: "color/bg" };
		const run = async (opts: any, figma: any) =>
			fetchLibraryVariables({ executeCodeViaUI: async (code: string) => ({ success: true, result: await new AsyncFunction("figma", code)(figma) }) } as any, ["VariableID:lib/1:1"], undefined, opts);

		// A different file by key: refused before any variable is read.
		lookups.length = 0;
		await expect(run({ expectFileKey: "MINE", anchors: [anchor] }, figmaWith("OTHER", { [libVar.id]: libVar }))).rejects.toThrow(/different Figma file/);
		expect(lookups).toEqual([]);
		// The right file by key: anchors aren't needed (a stale one doesn't refuse it).
		await expect(run({ expectFileKey: "MINE", anchors: [anchor] }, figmaWith("MINE", { [libVar.id]: libVar }))).resolves.toMatchObject({ variables: [{ id: libVar.id }] });
		// No key reported: the anchor decides, by ID and name.
		const local = { [anchor.id]: { id: anchor.id, name: "color/bg", remote: false } };
		await expect(run({ anchors: [anchor] }, figmaWith(null, { ...local, [libVar.id]: libVar }))).resolves.toMatchObject({ variables: [{ id: libVar.id }] });
		await expect(run({ anchors: [anchor] }, figmaWith(null, { [anchor.id]: { id: anchor.id, name: "something/else", remote: false }, [libVar.id]: libVar }))).rejects.toThrow(/different Figma file/);
	});

	it("a library chain that breaks at a later hop is skipped naming the variable it broke at", () => {
		const lib: LibraryVariables = {
			collections: [{ id: "VariableCollectionId:l/1:0", name: "l", key: "abcde11", modes: [{ modeId: "a", name: "Default" }], variableIds: [], library: { collectionKey: "abcde11" } }],
			variables: [{ id: "VariableID:l/1:1", name: "mid", key: "k", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:l/1:0", valuesByMode: { a: alias("VariableID:gone/2:2") }, remote: true }],
			missing: ["VariableID:gone/2:2"],
			truncated: false,
		};
		const theme = {
			collections: [{ id: "C:t", name: "theme", modes: [{ modeId: "t", name: "Light" }], variableIds: ["V:t"] }],
			variables: [{ id: "V:t", name: "fg", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { t: alias("VariableID:l/1:1") } }],
		};
		const d = convertFigmaVariablesToDocument(withLibraryVariables(theme, lib), {}).document;
		const fg = documentForFormat(d, "css-vars").doc.sets.find((s: any) => s.name === "theme")!.tokens[0].values.Light;
		expect(fg.reference).toBe("{__library:VariableID:gone/2:2}");
	});
});

describe("withLibraryVariables", () => {
	it("returns the same payload when the read added nothing", () => {
		expect(withLibraryVariables(local, { collections: [], variables: [], missing: ["VariableID:x/1:1"], truncated: false })).toBe(local);
	});
});

describe("shared library pipeline", () => {
	it("resolveLibraryAliases turns listed remote collections into library sets for every caller, once", async () => {
		const payload = {
			collections: [
				{ id: "C:t", name: "theme", modes: [{ modeId: "t", name: "Light" }], variableIds: ["V:t"] },
				{ id: "C:lib", name: "palette", key: "abcde1123", remote: true, modes: [{ modeId: "p", name: "Default" }], variableIds: ["V:p"] },
			],
			variables: [
				{ id: "V:t", name: "fg", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { t: alias("V:p") } },
				{ id: "V:p", name: "blue", resolvedType: "COLOR", variableCollectionId: "C:lib", valuesByMode: { p: hex(0, 0, 1) }, remote: true },
			],
		};
		const read = jest.fn();
		const out = await resolveLibraryAliases(payload, read as any);
		expect(read).not.toHaveBeenCalled(); // nothing left to read
		expect(out.payload.collections.find((c: any) => c.id === "C:lib")).toMatchObject({ name: "palette (abcde1)", library: { collectionKey: "abcde1123" } });
		// Running it again changes nothing.
		expect(withRemoteAsLibrary(out.payload)).toBe(out.payload);
	});
});

describe("modes filter edge cases", () => {
	it("reads the library variables behind a mode a variable falls back to", () => {
		const payload = {
			collections: [{ id: "C:t", name: "theme", modes: [{ modeId: "d", name: "Default" }, { modeId: "l", name: "Light" }], variableIds: ["V:a", "V:b"] }],
			variables: [
				// a.Light aliases b, which has no Light value: the converter uses b.Default.
				{ id: "V:a", name: "a", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { d: hex(0, 0, 0), l: alias("V:b") } },
				{ id: "V:b", name: "b", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { d: alias("VariableID:lib/1:1") } },
			],
		};
		expect(unknownAliasIds(payload, undefined, ["Light"])).toEqual(["VariableID:lib/1:1"]);
	});
});

describe("where skipped values are marked", () => {
	it("names comments only for formats that write them", () => {
		expect(skippedWhere("css-vars")).toMatch(/comments/);
		expect(skippedWhere("scss")).toMatch(/comments/);
		expect(skippedWhere("json-flat")).toMatch(/null/);
		expect(skippedWhere("ts-module")).toMatch(/null/);
		expect(skippedWhere("style-dictionary-v3")).toMatch(/left out/);
	});
});

describe("modes filter and library collections", () => {
	it("doesn't narrow a library collection's modes (the converter keeps them all)", () => {
		const payload = {
			collections: [
				{ id: "C:t", name: "theme", modes: [{ modeId: "t", name: "Light" }], variableIds: ["V:t"] },
				{ id: "C:lib", name: "palette", key: "abcde11", library: { collectionKey: "abcde11" }, modes: [{ modeId: "p", name: "default" }], variableIds: ["V:p"] },
			],
			variables: [
				// No exported token aliases it, but DTCG still writes the whole library set.
				{ id: "V:t", name: "fg", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { t: hex(0, 0, 0) } },
				{ id: "V:p", name: "blue", resolvedType: "COLOR", variableCollectionId: "C:lib", remote: true, valuesByMode: { p: alias("VariableID:lib/9:9") } },
			],
		};
		expect(unknownAliasIds(payload, undefined, ["Light"])).toEqual(["VariableID:lib/9:9"]);
	});
});

describe("libraryReader", () => {
	it("routes by file key only where the connector can (Local), and always checks it", async () => {
		const calls: Array<{ fileKey?: string; code: string }> = [];
		const connector = { executeCodeViaUI: async (code: string, _t: number, fileKey?: string) => (calls.push({ fileKey, code }), { success: true, result: { variables: [], collections: [], missing: [], truncated: false } }) };
		await libraryReader(async () => connector as any, { routesByFileKey: true })(["x"], "KEY");
		await libraryReader(async () => connector as any, { routesByFileKey: false })(["x"], "KEY");
		expect(calls.map((c) => c.fileKey)).toEqual(["KEY", undefined]);
		expect(calls.every((c) => c.code.includes('const expectedKey = "KEY"'))).toBe(true);
	});
});

describe("bare references aren't library references", () => {
	it("a bare path stays as written even when only a library set has it", () => {
		const tok = (path: string, values: any, variableId?: string) => ({ path: path.split("."), type: "color", values, extensions: variableId ? { "figma-console-mcp": { variableId } } : undefined });
		const d: any = {
			sets: [
				{ name: "Theme", modes: ["Light"], tokens: [tok("accent", { Light: { reference: "{color.blue.500}" } }), tok("brand", { Light: { reference: "{palette-a1b2c3.color.blue.500}" } })] },
				{ name: "palette (a1b2c3)", modes: ["Default"], meta: { library: { collectionKey: "a1b2c3" } }, tokens: [tok("color.blue.500", { Default: { literal: "#0000FF" } }, "VariableID:lib/1:2")] },
			],
		};
		const theme = canonicalizeLibraryReferences(d).sets.find((s: any) => s.name === "Theme")!.tokens;
		// Meant for a local variable the file doesn't hold: left for import to map.
		expect(theme[0].values.Light.reference).toBe("{color.blue.500}");
		// The qualified one is the library's.
		expect(theme[1].values.Light.reference).toBe("{__library:VariableID:lib/1:2}");
	});
});

describe("opaque references", () => {
	it("{__library:} with no ID is an unknown library reference: skipped, never written as var()", () => {
		expect(isOpaqueLibraryRef("{__library:}")).toBe(true);
		expect(opaqueLibraryId("{__library:}")).toBe("unknown");
		const d: any = { sets: [{ name: "theme", modes: ["Light"], tokens: [{ path: ["x"], type: "color", values: { Light: { reference: "{__library:}" } } }] }] };
		const r = documentForFormat(d, "css-vars");
		expect(r.unresolved).toBe(1);
		const css = format(r.doc, { target: { format: "css-vars" } }).files[0].content;
		expect(css).not.toMatch(/var\(--__library/);
		expect(css).toMatch(/skipped/);
	});
});

describe("Style Dictionary references its target's written value", () => {
	it("keeps a reference whose target's written value resolves, even if another mode of it doesn't", () => {
		const tok = (path: string, values: any) => ({ path: path.split("."), type: "color", values });
		const d: any = {
			sets: [
				{ name: "tt", modes: ["Light", "Dark"], tokens: [tok("t", { Light: { literal: "#FFFFFF" }, Dark: { reference: "{__library:VariableID:gone/1:1}" } })] },
				{ name: "ss", modes: ["Dark"], tokens: [tok("s", { Dark: { reference: "{tt.t}" } })] },
			],
		};
		const json = JSON.parse(format(documentForFormat(d, "style-dictionary-v3").doc, { target: { format: "style-dictionary-v3" } }).files[0].content);
		// t is written from Light (fine), so s's {t} resolves.
		expect(json.t?.value).toBe("#FFFFFF");
		expect(json.s?.value).toBe("{t}");
	});
});

describe("composed colors Figma resolved", () => {
	it("stay as Figma's resolved color when a library part can't be walked", () => {
		const tok = (path: string, values: any, variableId?: string) => ({ path: path.split("."), type: "color", values, extensions: variableId ? { "figma-console-mcp": { variableId } } : undefined });
		const d: any = {
			sets: [
				{ name: "lib (abcde1)", modes: ["Default"], meta: { library: { collectionKey: "abcde1" } }, tokens: [tok("c", { Default: { reference: "{__library:VariableID:gone/1:1}" } }, "VariableID:lib/1:1")] },
				{ name: "theme", modes: ["Light"], tokens: [tok("scrim", { Light: { literal: "#FF000080", composed: { color: { reference: "{lib-abcde1.c}" }, opacity: { literal: 50 } } } })] },
			],
		};
		const r = documentForFormat(d, "css-vars");
		expect(r.unresolved).toBe(0);
		const css = format(r.doc, { target: { format: "css-vars" } }).files[0].content;
		expect(css).toMatch(/--scrim:/);
		expect(css).not.toMatch(/--scrim: skipped/);
	});
});

describe("library read triggers and notes", () => {
	const tok = (path: string, values: any) => ({ path: path.split("."), type: "color", values });
	const one = (ref: string): any => ({ sets: [{ name: "theme", modes: ["Light"], tokens: [tok("fg", { Light: { reference: ref } })] }] });
	it("a tag is 6+ hex characters with a digit (any length: keys, or IDs without one)", () => {
		expect(needsLibraryContext(one("{palette-a1b2c3.blue}"))).toBe(true);
		expect(needsLibraryContext(one("{palette-a1b2c3d4e5f6.blue}"))).toBe(true);
		expect(needsLibraryContext(one("{brand-facade12a.bg}"))).toBe(true); // 9 characters, from a keyless ID
		expect(needsLibraryContext(one("{brand-facade.bg}"))).toBe(false); // no digit: a name, not a tag
	});
	it("resolveLibraryAliases gives its problems apart from the summary", async () => {
		const out = await resolveLibraryAliases(local, async () => ({ ...library, missing: ["VariableID:gone/1:1"] }));
		expect(out.warnings.some((w) => /^Included /.test(w))).toBe(true);
		expect(out.problems.some((w) => /^Included /.test(w))).toBe(false);
		expect(out.problems.some((w) => /couldn't be read/.test(w))).toBe(true);
	});
});

describe("library set tags import can recognize", () => {
	const tok = (path: string, values: any) => ({ path: path.split("."), type: "color", values });
	const one = (ref: string): any => ({ sets: [{ name: "theme", modes: ["Light"], tokens: [tok("fg", { Light: { reference: ref } })] }] });
	it("a library collection named without ASCII letters slugs to its tag alone, still recognized", () => {
		expect(needsLibraryContext(one("{a1b2c3.blue}"))).toBe(true);
	});
	it("a collection without a key gets a tag from its ID's alphanumerics", () => {
		const payload = {
			collections: [
				{ id: "C:t", name: "theme", modes: [{ modeId: "t", name: "Light" }], variableIds: ["V:t"] },
				{ id: "VariableCollectionId:abc123def456/12:3", name: "palette", remote: true, modes: [{ modeId: "p", name: "Default" }], variableIds: ["V:p"] },
			],
			variables: [
				{ id: "V:t", name: "fg", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { t: alias("V:p") } },
				{ id: "V:p", name: "blue", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:abc123def456/12:3", remote: true, valuesByMode: { p: hex(0, 0, 1) } },
			],
		};
		// Local collections already hold the short tags, so the full one is used.
		payload.collections.push(
			{ id: "C:x", name: "palette (abc123)", modes: [{ modeId: "x", name: "Default" }], variableIds: [] } as any,
			{ id: "C:y", name: "palette (abc123def456)", modes: [{ modeId: "y", name: "Default" }], variableIds: [] } as any,
		);
		const name = withRemoteAsLibrary(payload).collections.find((c: any) => c.remote)!.name;
		expect(name).toBe("palette (abc123def456123)");
		expect(needsLibraryContext(one("{palette-abc123def456123.blue}"))).toBe(true);
	});
});

describe("twenty-first review fixes", () => {
	it("a reference into one of the Figma file's own collections never triggers a library read", () => {
		const tok = (path: string, values: any) => ({ path: path.split("."), type: "color", values });
		const code: any = { sets: [{ name: "theme", modes: ["Light"], tokens: [tok("fg", { Light: { reference: "{release-202406.color.gone}" } })] }] };
		const figma: any = { sets: [{ name: "Release 202406", modes: ["Light"], tokens: [tok("color.kept", { Light: { literal: "#000000" } })] }] };
		expect(needsLibraryContext(code)).toBe(true); // looks like a tag on its own
		expect(needsLibraryContext(code, figma)).toBe(false); // but it's a local collection
	});

	it("a remote variable whose collection isn't listed keeps its value as a library token", () => {
		const payload = {
			collections: [{ id: "C:t", name: "theme", modes: [{ modeId: "t", name: "Light" }], variableIds: ["V:t"] }],
			variables: [
				{ id: "V:t", name: "fg", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { t: alias("VariableID:aaa/1:1") } },
				{ id: "VariableID:aaa/1:1", name: "coral/8", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:aaa/1:0", remote: true, valuesByMode: { x: hex(1, 0, 0) } },
			],
		};
		const withLib = withRemoteAsLibrary(payload);
		expect(unknownAliasIds(withLib)).toEqual([]); // nothing to read: REST gave the value
		const d = convertFigmaVariablesToDocument(withLib, {}).document;
		const css = format(documentForFormat(d, "css-vars").doc, { target: { format: "css-vars" } }).files[0].content;
		expect(css).toMatch(/--fg: #FF0000/i);
		expect(css).not.toMatch(/var\(--coral-8\)/);
	});
});

describe("isFormatImplemented", () => {
	it("knows a stub formatter from a real one", () => {
		expect(isFormatImplemented("less")).toBe(false);
		expect(isFormatImplemented("css-vars")).toBe(true);
		expect(isFormatImplemented("dtcg")).toBe(true);
	});
});

describe("twenty-third review fixes", () => {
	it("a composed color whose library parts resolve gets the color it renders, for formats that need one value", () => {
		const tok = (path: string, values: any, variableId?: string) => ({ path: path.split("."), type: "color", values, extensions: variableId ? { "figma-console-mcp": { variableId } } : undefined });
		const d: any = {
			sets: [
				{ name: "lib (abcde1)", modes: ["Default"], meta: { library: { collectionKey: "abcde1" } }, tokens: [tok("red", { Default: { literal: "#FF0000" } }, "VariableID:lib/1:1")] },
				// No literal (the converter couldn't resolve it), a library color part at 50%.
				{ name: "theme", modes: ["Light"], tokens: [tok("scrim", { Light: { composed: { color: { reference: "{lib-abcde1.red}" }, opacity: { literal: 50 } } } })] },
			],
		};
		const r = documentForFormat(d, "json-flat");
		const scrim = r.doc.sets.find((s: any) => s.name === "theme")!.tokens[0].values.Light;
		expect(String(scrim.literal).toUpperCase()).toBe("#FF000080");
		expect(format(r.doc, { target: { format: "json-flat" } }).files[0].content).toMatch(/"scrim": "#FF000080"/i);
	});

	it("duplicate mode names resolve to the first mode in both the converter and the library walk", () => {
		const payload = {
			collections: [
				{ id: "C:t", name: "theme", modes: [{ modeId: "t", name: "Dark" }], variableIds: ["V:t", "V:s"] },
				{ id: "C:p", name: "palette", modes: [{ modeId: "p1", name: "Dark" }, { modeId: "p2", name: "Dark" }], variableIds: ["V:p"] },
			],
			variables: [
				{ id: "V:p", name: "c", resolvedType: "COLOR", variableCollectionId: "C:p", valuesByMode: { p1: hex(1, 0, 0), p2: hex(0, 0, 1) } },
				{ id: "V:t", name: "scrim", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { t: { color: alias("V:p"), opacity: 100 } } },
			],
		};
		const d = convertFigmaVariablesToDocument(payload, {}).document;
		const scrim = d.sets.find((s: any) => s.name === "theme")!.tokens.find((t: any) => t.path[0] === "scrim")!.values.Dark;
		expect(String(scrim.literal).toUpperCase()).toBe("#FF0000"); // p1, the first "Dark"
	});
});

describe("converter reports values pointing outside the file as data", () => {
	it("lists unknown alias targets and composed colors without a value", () => {
		const r = convertFigmaVariablesToDocument(local, {});
		expect(r.outside.aliases.map((a) => a.id)).toContain("VariableID:zzz/9:9");
		expect(r.outside.aliases.every((a) => r.warnings.includes(a.note))).toBe(true);
		expect(r.outside.composed.length).toBeGreaterThan(0); // bg/overlay's library color part
	});
});

describe("pickAliasMode", () => {
	it("falls back to the first mode with a value when the first mode has none", () => {
		const values: Record<string, unknown> = { Dark: "#000000" };
		expect(pickAliasMode(["Light", "Dark"], "Brand", true, (m) => values[m] !== undefined)).toBe("Dark");
		expect(pickAliasMode(["Light", "Dark"], "Brand", true, () => true)).toBe("Light");
		expect(pickAliasMode(["Light", "Dark"], "dark", true, () => true)).toBe("Dark");
		expect(pickAliasMode(["Light", "Dark"], "dark", false, () => true)).toBe("Light");
	});
});

describe("twenty-sixth review fixes", () => {
	it("a key whose first 6 characters have no digit gets a longer tag import recognizes", () => {
		const lib: LibraryVariables = {
			collections: [{ id: "VariableCollectionId:x/1:0", name: "palette", key: "abcdef12aaaa", modes: [{ modeId: "p", name: "Default" }], variableIds: [], library: { collectionKey: "abcdef12aaaa" } }],
			variables: [],
			missing: [],
			truncated: false,
		};
		const name = withLibraryVariables({ collections: [], variables: [] }, { ...lib, variables: [{ id: "VariableID:x/1:1", name: "a", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:x/1:0", valuesByMode: { p: hex(0, 0, 0) }, remote: true }] }).collections[0].name;
		expect(name).toBe("palette (abcdef12aaaa)");
		const one: any = { sets: [{ name: "theme", modes: ["Light"], tokens: [{ path: ["fg"], type: "color", values: { Light: { reference: "{palette-abcdef12aaaa.a}" } } }] }] };
		expect(needsLibraryContext(one)).toBe(true);
	});

	it("a composed color resolved from parts records whether its color part is opaque", () => {
		const tok = (path: string, values: any, variableId?: string) => ({ path: path.split("."), type: "color", values, extensions: variableId ? { "figma-console-mcp": { variableId } } : undefined });
		const d: any = {
			sets: [
				{ name: "lib (a1b2c3)", modes: ["Default"], meta: { library: { collectionKey: "a1b2c3" } }, tokens: [tok("glass", { Default: { literal: "#11223380" } }, "VariableID:lib/1:1")] },
				{ name: "theme", modes: ["Light"], tokens: [tok("scrim", { Light: { composed: { color: { reference: "{lib-a1b2c3.glass}" }, opacity: { literal: 50 } } } })] },
			],
		};
		const scrim = documentForFormat(d, "css-vars").doc.sets.find((s: any) => s.name === "theme")!.tokens[0].values.Light;
		expect(scrim.composed?.colorOpaque).toBe(false);
		expect(String(scrim.literal).toUpperCase()).toBe("#11223380"); // the color's own alpha, as Figma renders it
	});
});

describe("twenty-seventh review fixes", () => {
	it("a file with part of a library set still maps a reference to a token it left out", () => {
		const tok = (path: string, values: any, variableId?: string) => ({ path: path.split("."), type: "color", values, extensions: variableId ? { "figma-console-mcp": { variableId } } : undefined });
		const libMeta = { library: { collectionKey: "a1b2c3" } };
		const code: any = {
			sets: [
				{ name: "palette (a1b2c3)", modes: ["Default"], meta: libMeta, tokens: [tok("blue.500", { Default: { literal: "#0000FF" } }, "VariableID:lib/1:1")] },
				{ name: "theme", modes: ["Light"], tokens: [tok("fg", { Light: { reference: "{palette-a1b2c3.green.500}" } })] },
			],
		};
		const figma: any = {
			sets: [
				{ name: "palette (a1b2c3)", modes: ["Default"], meta: libMeta, tokens: [tok("blue.500", { Default: { literal: "#0000FF" } }, "VariableID:lib/1:1"), tok("green.500", { Default: { literal: "#00FF00" } }, "VariableID:lib/1:2")] },
			],
		};
		const fg = canonicalizeLibraryReferences(code, figma).sets.find((s: any) => s.name === "theme")!.tokens[0].values.Light;
		expect(fg.reference).toBe("{__library:VariableID:lib/1:2}");
	});

	it("skip notes that name only local (deleted) variable IDs aren't library notes", () => {
		expect(isLibraryWarning("Skipped x in CSS — references cross-library variable VariableID:12:34.")).toBe(false);
		expect(isLibraryWarning("Skipped x in CSS — references cross-library variable VariableID:abc/12:34.")).toBe(true);
		expect(isLibraryWarning("Skipped x in Style Dictionary v3 — cross-library alias unresolved.")).toBe(true);
	});
});

describe("twenty-eighth review fixes", () => {
	const orphanPayload = () => ({
		collections: [{ id: "C:t", name: "theme", modes: [{ modeId: "t", name: "Dark" }], variableIds: ["V:t"] }],
		variables: [
			{ id: "V:t", name: "bg", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { t: alias("VariableID:lib/1:1") } },
			// REST lists the remote variable, not its collection.
			{ id: "VariableID:lib/1:1", name: "surface", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:lib/1:0", remote: true, valuesByMode: { "m:0": hex(1, 1, 1), "m:1": hex(0, 0, 0) } },
		],
	});
	const realCollection = { id: "VariableCollectionId:lib/1:0", name: "palette", key: "a1b2c3d4", modes: [{ modeId: "m:0", name: "Light" }, { modeId: "m:1", name: "Dark" }], variableIds: ["VariableID:lib/1:1"], library: { collectionKey: "a1b2c3d4" } };

	it("a remote variable listed without its collection is read, so it gets the real mode names", async () => {
		let asked: string[] = [];
		const out = await resolveLibraryAliases(orphanPayload(), async (ids) => {
			asked = ids;
			return { collections: [realCollection], variables: [{ ...orphanPayload().variables[1], key: "k" }], missing: [], truncated: false };
		});
		expect(asked).toEqual(["VariableID:lib/1:1"]);
		const d = convertFigmaVariablesToDocument(out.payload, {}).document;
		const css = format(documentForFormat(d, "css-vars").doc, { target: { format: "css-vars" } }).files[0].content;
		expect(css).toMatch(/--bg: #000000/i); // Dark, by name
	});

	it("without a read, an unnamed multi-mode value is skipped, never given another mode's value", async () => {
		const out = await resolveLibraryAliases(orphanPayload(), async () => {
			throw new Error("no plugin");
		});
		const d = convertFigmaVariablesToDocument(out.payload, {}).document;
		const css = format(documentForFormat(d, "css-vars").doc, { target: { format: "css-vars" } }).files[0].content;
		expect(css).not.toMatch(/--bg: #FFFFFF/i); // not the first mode's (Light) value
		expect(css).toMatch(/--bg: skipped/);
	});

	it("without a read, a single-mode value is kept (nothing to choose)", async () => {
		const p = orphanPayload();
		p.variables[1] = { ...p.variables[1], valuesByMode: { "m:0": hex(0, 0, 0) } } as any;
		const out = await resolveLibraryAliases(p, async () => {
			throw new Error("no plugin");
		});
		const d = convertFigmaVariablesToDocument(out.payload, {}).document;
		expect(format(documentForFormat(d, "css-vars").doc, { target: { format: "css-vars" } }).files[0].content).toMatch(/--bg: #000000/i);
	});

	it("a composed color unresolved for reasons inside the file isn't reported as a library matter", () => {
		const payload = {
			collections: [{ id: "C:t", name: "theme", modes: [{ modeId: "t", name: "Light" }], variableIds: ["V:a", "V:b", "V:s"] }],
			variables: [
				{ id: "V:a", name: "a", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { t: alias("V:b") } },
				{ id: "V:b", name: "b", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { t: alias("V:a") } },
				{ id: "V:s", name: "scrim", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { t: { color: alias("V:a"), opacity: 50 } } },
			],
		};
		const r = convertFigmaVariablesToDocument(payload, {});
		expect(r.outside.composed).toEqual([]);
		expect(r.warnings.some((w) => /couldn't be resolved in this file/.test(w))).toBe(true);
		expect(r.warnings.some((w) => isLibraryWarning(w) && /scrim/.test(w))).toBe(false);
	});

	it("library set names stay unique even when every tag is taken", () => {
		const lib = (id: string): any => ({ id, name: "palette", key: "abc", modes: [{ modeId: "p", name: "Default" }], variableIds: [], library: { collectionKey: "abc" } });
		const names = withLibraryVariables({ collections: [], variables: [] }, { collections: [lib("C:1"), lib("C:2")], variables: [], missing: [], truncated: false }).collections.map((c: any) => c.name);
		expect(new Set(names).size).toBe(2);
	});
});

describe("twenty-ninth review fixes", () => {
	it("a deleted local alias target isn't reported as a library variable", () => {
		const notes = describeLibraryFetch({ collections: [], variables: [], missing: ["VariableID:12:34", "VariableID:lib/1:1"], truncated: false });
		expect(notes.some((n) => /^1 referenced library variable couldn't be read/.test(n))).toBe(true);
		expect(notes.some((n) => /^1 alias target is a variable deleted from this file/.test(n))).toBe(true);
	});
});

describe("thirtieth review fixes", () => {
	it("a local set shadows a library set whose name has the same slug", () => {
		const tok = (path: string, values: any, variableId?: string) => ({ path: path.split("."), type: "color", values, extensions: variableId ? { "figma-console-mcp": { variableId } } : undefined });
		const d: any = {
			sets: [
				{ name: "primitives (a1b2c3)", modes: ["Default"], tokens: [tok("blue", { Default: { literal: "#000088" } }, "VariableID:1:1")] },
				// Indexed last, the library set would win the shared slug.
				{ name: "Primitives (a1b2c3)", modes: ["Default"], meta: { library: { collectionKey: "a1b2c3" } }, tokens: [tok("blue", { Default: { literal: "#0000FF" } }, "VariableID:lib/1:1")] },
				{ name: "theme", modes: ["Default"], tokens: [tok("fg", { Default: { reference: "{primitives-a1b2c3.blue}" } })] },
			],
		};
		const fg = canonicalizeLibraryReferences(d).sets.find((s: any) => s.name === "theme")!.tokens[0].values.Default;
		expect(fg.reference).toBe("{primitives-a1b2c3.blue}"); // the local token, not the library's ID
		// The reference resolves (to the local set), so import needs no library read for it.
		expect(needsLibraryContext(d)).toBe(false);
	});
});

describe("thirty-first review fixes", () => {
	it("a failed read for a deleted local alias isn't reported as a library failure", async () => {
		const payload = {
			collections: [{ id: "C:t", name: "theme", modes: [{ modeId: "t", name: "Light" }], variableIds: ["V:t"] }],
			variables: [{ id: "V:t", name: "fg", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { t: alias("VariableID:12:34") } }],
		};
		const out = await resolveLibraryAliases(payload, async () => {
			throw new Error("no plugin");
		});
		expect(out.summary).toMatchObject({ referenced: 0, failed: false });
		expect(out.warnings.some((w) => /in other libraries/.test(w))).toBe(false);
		expect(out.warnings.some(isLibraryWarning)).toBe(false);
	});
});

describe("thirty-second review fixes", () => {
	it("a pinned figmaFile resolves with or without a scheme, branch forms included", () => {
		const { extractFileKey } = require("../src/core/tokens-tools");
		expect(extractFileKey("figma.com/design/ABC123/Tokens")).toBe("ABC123");
		expect(extractFileKey("www.figma.com/file/ABC123/Tokens")).toBe("ABC123");
		expect(extractFileKey("https://www.figma.com/design/ABC123/Tokens?branch-id=XYZ789")).toBe("XYZ789");
		expect(extractFileKey("https://www.figma.com/design/ABC123/branch/XYZ789/Tokens")).toBe("XYZ789");
		expect(extractFileKey("ABC123")).toBe("ABC123");
	});

	it("'points outside this file' follows the mode being converted", () => {
		const payload = {
			collections: [
				{ id: "C:t", name: "theme", modes: [{ modeId: "l", name: "Light" }], variableIds: ["V:s"] },
				{ id: "C:x", name: "x", modes: [{ modeId: "xl", name: "Light" }, { modeId: "xd", name: "Dark" }], variableIds: ["V:x", "V:y"] },
			],
			variables: [
				// x.Light loops locally (x ↔ y); x.Dark aliases a library variable.
				{ id: "V:x", name: "x", resolvedType: "COLOR", variableCollectionId: "C:x", valuesByMode: { xl: alias("V:y"), xd: alias("VariableID:lib/1:1") } },
				{ id: "V:y", name: "y", resolvedType: "COLOR", variableCollectionId: "C:x", valuesByMode: { xl: alias("V:x"), xd: hex(0, 0, 0) } },
				{ id: "V:s", name: "scrim", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { l: { color: alias("V:x"), opacity: 50 } } },
			],
		};
		const r = convertFigmaVariablesToDocument(payload, {});
		expect(r.outside.composed.filter((n) => /scrim/.test(n))).toEqual([]);
	});
});


describe("thirty-third review fixes", () => {
	const tok = (path: string, values: any, variableId?: string, type = "color") => ({ path: path.split("."), type, values, extensions: variableId ? { "figma-console-mcp": { variableId } } : undefined });
	const doc = (color: string): any => ({
		sets: [
			{ name: "lib (abcde1)", modes: ["Default"], meta: { library: { collectionKey: "abcde1" } }, tokens: [tok("c", { Default: { literal: color } }, "VariableID:lib/1:1")] },
			{
				name: "theme",
				modes: ["Light"],
				tokens: [
					tok("alpha", { Light: { literal: 50 } }, "V:o", "number"),
					// Figma couldn't resolve it (library color), so no literal; the opacity is a local variable.
					tok("scrim", { Light: { reference: "{__library:VariableID:lib/1:1}", composed: { color: { reference: "{lib-abcde1.c}" }, opacity: { reference: "{theme.alpha}" } } } }),
				],
			},
		],
	});

	it("a library color at a local opacity variable gets its resolved color, so single-value formats write it", () => {
		const r = documentForFormat(doc("#FF0000"), "json-flat");
		expect(r.unresolved).toBe(0);
		const json = format(r.doc, { target: { format: "json-flat" } }).files[0].content;
		expect(json).toMatch(/#FF000080/i);
		// CSS still writes the expression over the opacity variable.
		const css = format(documentForFormat(doc("#FF0000"), "css-vars").doc, { target: { format: "css-vars" } }).files[0].content;
		expect(css).toMatch(/--scrim:.*--alpha/);
	});

	it("a composed color with no color to write is skipped with a comment, not dropped", () => {
		const r = documentForFormat(doc("not-a-color"), "json-flat");
		expect(r.unresolved).toBe(1);
		const scrim = r.doc.sets.find((s: any) => s.name === "theme")!.tokens.find((t: any) => t.path[0] === "scrim")!.values.Light;
		expect(scrim.reference).toBe("{__library:VariableID:lib/1:1}");
	});

	it("a multi-mode remote variable the read doesn't return is reported missing", async () => {
		const payload = {
			collections: [{ id: "C:t", name: "theme", modes: [{ modeId: "t", name: "Dark" }], variableIds: ["V:t"] }],
			variables: [
				{ id: "V:t", name: "bg", resolvedType: "COLOR", variableCollectionId: "C:t", valuesByMode: { t: alias("VariableID:lib/1:1") } },
				{ id: "VariableID:lib/1:1", name: "surface", resolvedType: "COLOR", variableCollectionId: "VariableCollectionId:lib/1:0", remote: true, valuesByMode: { "m:0": hex(1, 1, 1), "m:1": hex(0, 0, 0) } },
			],
		};
		const read = async () => ({ collections: [], variables: [], missing: ["VariableID:lib/1:1"], truncated: false });
		const out = await resolveLibraryAliases(payload, read);
		expect(out.summary.missing).toBe(1);
		expect(out.warnings.some((w) => /couldn't be read/.test(w))).toBe(true);
		// A single-mode one keeps its value, so it isn't missing.
		const single = { ...payload, variables: [payload.variables[0], { ...payload.variables[1], valuesByMode: { "m:0": hex(0, 0, 0) } }] };
		expect((await resolveLibraryAliases(single, read)).summary.missing).toBe(0);
	});

	it("a library set with the numbered fallback tag is recognized", () => {
		const one: any = { sets: [{ name: "theme", modes: ["Light"], tokens: [tok("fg", { Light: { reference: "{palette-a1b2c3-2.blue}" } })] }] };
		expect(needsLibraryContext(one)).toBe(true);
	});
});

describe("thirty-third review fixes, continued", () => {
	it("a local color part that runs into a library records whether it's opaque", () => {
		const tok = (path: string, values: any, variableId?: string) => ({ path: path.split("."), type: "color", values, extensions: variableId ? { "figma-console-mcp": { variableId } } : undefined });
		const d: any = {
			sets: [
				{ name: "lib (abcde1)", modes: ["Default"], meta: { library: { collectionKey: "abcde1" } }, tokens: [tok("c", { Default: { literal: "#FF000080" } }, "VariableID:lib/1:1"), { path: ["o"], type: "number", values: { Default: { literal: 50 } }, extensions: { "figma-console-mcp": { variableId: "VariableID:lib/1:2" } } }] },
				{
					name: "theme",
					modes: ["Light"],
					tokens: [
						tok("base", { Light: { reference: "{lib-abcde1.c}" } }, "V:b"),
						// The opacity is a library variable; the color is local but runs into the library.
						tok("scrim", { Light: { reference: "{__library:VariableID:lib/1:2}", composed: { color: { reference: "{theme.base}" }, opacity: { reference: "{lib-abcde1.o}" } } } }),
					],
				},
			],
		};
		const r = documentForFormat(d, "css-vars");
		const scrim = r.doc.sets.find((s: any) => s.name === "theme")!.tokens.find((t: any) => t.path[0] === "scrim")!.values.Light;
		expect(scrim.composed?.colorOpaque).toBe(false);
		expect(scrim.literal).toMatch(/^#FF000080$/i); // the color's own alpha wins, as in Figma
	});
});
