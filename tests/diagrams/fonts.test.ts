import { FONT_KEYS, FONT_SET, fontId, fontKeyFor, resolveEffectiveFonts, type FontKey } from "../../src/core/diagrams/fonts";

const loaded = (...keys: FontKey[]) => new Set<FontKey>(keys);

describe("FONT_SET", () => {
	it("is the one table of Inter styles", () => {
		expect(FONT_SET.medium).toEqual({ family: "Inter", style: "Medium" });
		expect(FONT_SET.bold).toEqual({ family: "Inter", style: "Bold" });
		expect(FONT_SET.italic).toEqual({ family: "Inter", style: "Medium Italic" });
		expect(FONT_SET.boldItalic).toEqual({ family: "Inter", style: "Bold Italic" });
		expect(FONT_SET.regular).toEqual({ family: "Inter", style: "Regular" });
		expect(FONT_KEYS).toEqual(["medium", "bold", "italic", "boldItalic", "regular"]);
	});
});

describe("resolveEffectiveFonts", () => {
	it("uses every font as-is when all load", () => {
		const r = resolveEffectiveFonts(loaded(...FONT_KEYS));
		expect(r.fallbacks).toEqual([]);
		for (const k of FONT_KEYS) expect(r.fonts[k]).toEqual(FONT_SET[k]);
	});

	it("bold italic → bold", () => {
		const r = resolveEffectiveFonts(loaded("medium", "bold", "italic", "regular"));
		expect(r.fonts.boldItalic).toEqual(FONT_SET.bold);
		expect(r.fallbacks).toEqual(["boldItalic"]);
	});

	it("bold italic → bold → medium", () => {
		const r = resolveEffectiveFonts(loaded("medium", "italic", "regular"));
		expect(r.fonts.boldItalic).toEqual(FONT_SET.medium);
		expect(r.fonts.bold).toEqual(FONT_SET.medium);
		expect(r.fallbacks).toEqual(["bold", "boldItalic"]);
	});

	it("italic → medium", () => {
		const r = resolveEffectiveFonts(loaded("medium", "bold", "boldItalic", "regular"));
		expect(r.fonts.italic).toEqual(FONT_SET.medium);
		expect(r.fallbacks).toEqual(["italic"]);
	});

	it("regular → medium", () => {
		const r = resolveEffectiveFonts(loaded("medium", "bold", "italic", "boldItalic"));
		expect(r.fonts.regular).toEqual(FONT_SET.medium);
		expect(r.fallbacks).toEqual(["regular"]);
	});

	it("only medium loads: everything is medium", () => {
		const r = resolveEffectiveFonts({ medium: true });
		for (const k of FONT_KEYS) expect(r.fonts[k]).toEqual(FONT_SET.medium);
	});

	it("nothing loads: the node's default font is used", () => {
		const def = { family: "Comic Sans", style: "Regular" };
		const r = resolveEffectiveFonts(loaded(), def);
		for (const k of FONT_KEYS) expect(r.fonts[k]).toEqual(def);
		expect(r.fallbacks).toEqual(FONT_KEYS);
	});

	it("covers every failure combination deterministically", () => {
		for (let mask = 0; mask < 1 << FONT_KEYS.length; mask++) {
			const set = loaded(...FONT_KEYS.filter((_, i) => mask & (1 << i)));
			const r = resolveEffectiveFonts(set);
			for (const k of FONT_KEYS) {
				// The effective font is always one that loaded, unless none in its chain did.
				const id = fontId(r.fonts[k]);
				const loadedIds = [...set].map((x) => fontId(FONT_SET[x]));
				if (set.has("medium") || set.has("regular")) expect(loadedIds).toContain(id);
				if (set.has(k)) expect(r.fallbacks).not.toContain(k);
				else expect(r.fallbacks).toContain(k);
			}
		}
	});
});

describe("fontKeyFor", () => {
	it("maps run emphasis to font keys", () => {
		expect(fontKeyFor(false, false)).toBe("medium");
		expect(fontKeyFor(true, false)).toBe("bold");
		expect(fontKeyFor(false, true)).toBe("italic");
		expect(fontKeyFor(true, true)).toBe("boldItalic");
		expect(fontKeyFor(false, true, "bold")).toBe("boldItalic");
		expect(fontKeyFor(false, false, "regular")).toBe("regular");
	});
});

describe("FONT_SET in the generated scripts", () => {
	it("the measure and build script builders both read FONT_SET (a changed entry changes both scripts)", () => {
		const read = (changed: boolean) => {
			let out: { measure: string; build: string } = { measure: "", build: "" };
			jest.isolateModules(() => {
				if (changed) {
					jest.doMock("../../src/core/diagrams/fonts", () => {
						const actual = jest.requireActual("../../src/core/diagrams/fonts");
						return { ...actual, FONT_SET: { ...actual.FONT_SET, bold: { family: "Changed Family", style: "Heavy" } } };
					});
				}
				// eslint-disable-next-line @typescript-eslint/no-require-imports
				const scripts = require("../../src/core/diagrams/plugin-scripts");
				// eslint-disable-next-line @typescript-eslint/no-require-imports
				const helpers = require("./script-helpers");
				const plan = helpers.planFor(helpers.modelFor("flowchart LR\n a --> b")).plan;
				out = { measure: scripts.measureScript(scripts.measurePayload([], { probesFor: null })), build: scripts.buildScript(plan) };
			});
			jest.dontMock("../../src/core/diagrams/fonts");
			return out;
		};
		const before = read(false);
		const after = read(true);
		expect(before.measure).not.toContain("Changed Family");
		expect(before.build).not.toContain("Changed Family");
		expect(after.measure).toContain("Changed Family");
		expect(after.build).toContain("Changed Family");
	});

	it("the plugin resolves effective fonts exactly as resolveEffectiveFonts does, for every failure combination", async () => {
		const { FakeFigJam } = await import("./fake-figjam");
		const { measurePayload, measureScript } = await import("../../src/core/diagrams/plugin-scripts");
		const code = measureScript(measurePayload([], null));
		for (let mask = 0; mask < 1 << FONT_KEYS.length; mask++) {
			const failing = FONT_KEYS.filter((_, i) => mask & (1 << i));
			const fake = new FakeFigJam({ fontFailures: failing.map((k) => fontId(FONT_SET[k])) });
			const out = (await fake.run(code)) as { fonts: Record<FontKey, unknown>; fontFallbacks: FontKey[] };
			const expected = resolveEffectiveFonts(new Set(FONT_KEYS.filter((k) => !failing.includes(k))));
			expect(out.fonts).toEqual(expected.fonts);
			expect(out.fontFallbacks).toEqual(expected.fallbacks);
		}
	});
});
