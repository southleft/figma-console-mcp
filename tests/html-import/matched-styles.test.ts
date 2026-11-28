/**
 * Cascade var() hints from CSS.getMatchedStylesForNode (html.md §4.4.10, §16 matched-styles.test):
 * replies shaped like Chrome 158's (inline style, matched rules in ascending priority with
 * `layers` innermost-first, `important` flags, inherited entries nearest-ancestor first).
 */
import {
	type CascadeCdp,
	cascadeAvailable,
	collectCascadeHints,
	hintsFromMatchedStyles,
	layerOrderMap,
	type MatchedStylesReply,
	shorthandComponent,
	varRefOf,
} from "../../src/core/html-import/cdp/matched-styles";

// biome-ignore lint/suspicious/noExplicitAny: recorded CDP payloads are untyped.
type Any = any;

function prop(name: string, value: string, important = false) {
	return { name, value, ...(important ? { important: true } : {}) };
}

function rule(
	props: Array<ReturnType<typeof prop>>,
	o: { layers?: string[]; origin?: string; matching?: number[] } = {},
) {
	return {
		rule: {
			origin: o.origin ?? "regular",
			selectorList: { selectors: [{ text: ".x" }], text: ".x" },
			style: { cssProperties: props, shorthandEntries: [] },
			...(o.layers ? { layers: o.layers.map((text) => ({ text })) } : {}),
		},
		matchingSelectors: o.matching ?? [0],
	};
}

/** getLayersForNode for `@layer theme, base, utilities;`. */
const LAYERS = layerOrderMap({
	name: "implicit outer layer",
	order: 0,
	subLayers: [
		{ name: "theme", order: 1 },
		{ name: "base", order: 2 },
		{ name: "utilities", order: 3 },
	],
} as Any);

describe("values", () => {
	it("varRefOf accepts only a whole var() reference", () => {
		expect(varRefOf("var(--brand)")).toBe("--brand");
		expect(varRefOf(" var(--brand, #fff) ")).toBe("--brand");
		expect(varRefOf("var(--a, var(--b))")).toBe("--a");
		expect(varRefOf("calc(var(--a) * 2)")).toBeNull();
		expect(varRefOf("var(--a) var(--b)")).toBeNull();
		expect(varRefOf("#fff")).toBeNull();
	});

	it("maps shorthands positionally (padding, radius, gap, border, outline, background)", () => {
		expect(
			shorthandComponent("padding", "var(--a) var(--b)", "padding-top"),
		).toBe("var(--a)");
		expect(
			shorthandComponent("padding", "var(--a) var(--b)", "padding-left"),
		).toBe("var(--b)");
		expect(shorthandComponent("padding", "1px 2px 3px", "padding-left")).toBe(
			"2px",
		);
		expect(
			shorthandComponent(
				"border-radius",
				"var(--r) 0 / 4px",
				"border-bottom-right-radius",
			),
		).toBe("var(--r)");
		expect(shorthandComponent("gap", "var(--g)", "column-gap")).toBe(
			"var(--g)",
		);
		expect(
			shorthandComponent("border", "1px solid var(--line)", "border-top-color"),
		).toBe("var(--line)");
		expect(
			shorthandComponent("border", "var(--w) solid red", "border-top-width"),
		).toBe("var(--w)");
		expect(
			shorthandComponent(
				"border-bottom",
				"var(--w) solid var(--c)",
				"border-bottom-color",
			),
		).toBe("var(--c)");
		expect(
			shorthandComponent("border-left", "1px solid red", "border-top-color"),
		).toBeUndefined();
		expect(
			shorthandComponent("outline", "2px solid var(--ring)", "outline-color"),
		).toBe("var(--ring)");
		expect(
			shorthandComponent("background", "var(--bg)", "background-color"),
		).toBe("var(--bg)");
		expect(
			shorthandComponent(
				"background",
				"url(a.png) var(--bg)",
				"background-color",
			),
		).toBeNull();
		expect(
			shorthandComponent("margin", "var(--m)", "padding-top"),
		).toBeUndefined();
	});
});

describe("winner per property (§4.4.10 steps 4–6)", () => {
	it("own rule var() → hint", () => {
		const reply: MatchedStylesReply = {
			matchedCSSRules: [rule([prop("color", "var(--muted)")])],
		};
		expect(hintsFromMatchedStyles(reply, ["color"])).toEqual({
			color: "--muted",
		});
	});

	it("inline var() beats rules", () => {
		const reply: MatchedStylesReply = {
			inlineStyle: {
				cssProperties: [prop("background-color", "var(--inline)")],
			},
			matchedCSSRules: [rule([prop("background-color", "var(--rule)")])],
		};
		expect(hintsFromMatchedStyles(reply, ["background-color"])).toEqual({
			"background-color": "--inline",
		});
	});

	it("a later-layer rule beats an earlier layer (Tailwind v4 @layer utilities over @layer base)", () => {
		const reply: MatchedStylesReply = {
			matchedCSSRules: [
				rule([prop("color", "var(--base)")], { layers: ["base"] }),
				rule([prop("color", "var(--util)")], { layers: ["utilities"] }),
			],
		};
		expect(hintsFromMatchedStyles(reply, ["color"], LAYERS)).toEqual({
			color: "--util",
		});
	});

	it("unlayered beats layered for normal declarations, reversed for !important", () => {
		const normal: MatchedStylesReply = {
			matchedCSSRules: [
				rule([prop("color", "var(--util)")], { layers: ["utilities"] }),
				rule([prop("color", "var(--plain)")]),
			],
		};
		expect(hintsFromMatchedStyles(normal, ["color"], LAYERS)).toEqual({
			color: "--plain",
		});
		const important: MatchedStylesReply = {
			matchedCSSRules: [
				rule([prop("color", "var(--base)", true)], { layers: ["base"] }),
				rule([prop("color", "var(--util)", true)], { layers: ["utilities"] }),
				rule([prop("color", "var(--plain)", true)]),
			],
		};
		expect(hintsFromMatchedStyles(important, ["color"], LAYERS)).toEqual({
			color: "--base",
		});
	});

	it("!important beats inline normal; inline !important beats everything", () => {
		// Chrome 158 keeps " !important" in the value of an important declaration (measured).
		const a: MatchedStylesReply = {
			inlineStyle: { cssProperties: [prop("color", "var(--inline)")] },
			matchedCSSRules: [rule([prop("color", "var(--hi) !important", true)])],
		};
		expect(hintsFromMatchedStyles(a, ["color"])).toEqual({ color: "--hi" });
		const b: MatchedStylesReply = {
			inlineStyle: { cssProperties: [prop("color", "var(--inline)", true)] },
			matchedCSSRules: [rule([prop("color", "var(--hi)", true)])],
		};
		expect(hintsFromMatchedStyles(b, ["color"])).toEqual({ color: "--inline" });
	});

	it("inherited color from .card (depth 0) beats body (depth 1); non-inherited properties never inherit", () => {
		const reply: MatchedStylesReply = {
			matchedCSSRules: [rule([prop("margin-top", "0px")])],
			inherited: [
				{
					matchedCSSRules: [
						rule([
							prop("color", "var(--muted)"),
							prop("padding-top", "var(--p)"),
						]),
					],
				},
				{ matchedCSSRules: [rule([prop("color", "var(--fg)")])] },
			],
		};
		expect(hintsFromMatchedStyles(reply, ["color", "padding-top"])).toEqual({
			color: "--muted",
		});
	});

	it("a non-var() winner yields no hint even if a lower-priority var() resolves to the same value", () => {
		const reply: MatchedStylesReply = {
			matchedCSSRules: [
				rule([prop("color", "var(--fg)")]),
				rule([prop("color", "#111827")]),
			],
		};
		expect(hintsFromMatchedStyles(reply, ["color"])).toEqual({});
	});

	it("shorthand padding: var(--a) var(--b) → positional sides; Chrome's empty expanded longhands are skipped", () => {
		const reply: MatchedStylesReply = {
			matchedCSSRules: [
				rule([
					prop("padding", "var(--a) var(--b)"),
					prop("padding-top", ""),
					prop("padding-right", ""),
				]),
			],
		};
		expect(
			hintsFromMatchedStyles(reply, [
				"padding-top",
				"padding-right",
				"padding-bottom",
				"padding-left",
			]),
		).toEqual({
			"padding-top": "--a",
			"padding-right": "--b",
			"padding-bottom": "--a",
			"padding-left": "--b",
		});
	});

	it("ignores rules without matching selectors and disabled or unparsed properties", () => {
		const reply: MatchedStylesReply = {
			matchedCSSRules: [
				rule([prop("color", "var(--ok)")]),
				rule([prop("color", "var(--nomatch)")], { matching: [] }),
				rule([{ ...prop("color", "var(--off)"), disabled: true } as Any]),
				rule([{ ...prop("color", "var(--bad)"), parsedOk: false } as Any]),
			],
		};
		expect(hintsFromMatchedStyles(reply, ["color"])).toEqual({ color: "--ok" });
	});

	it("reads nested layer paths innermost-first (@layer a { @layer b { … } })", () => {
		const map = layerOrderMap({
			subLayers: [
				{ name: "a", order: 2, subLayers: [{ name: "b", order: 1 }] },
				{ name: "c", order: 3 },
			],
		} as Any);
		expect([...map.entries()]).toEqual([
			["a", 2],
			["a.b", 1],
			["c", 3],
		]);
		const reply: MatchedStylesReply = {
			matchedCSSRules: [
				rule([prop("color", "var(--c)", true)], { layers: ["c"] }),
				rule([prop("color", "var(--ab)", true)], { layers: ["b", "a"] }),
			],
		};
		expect(hintsFromMatchedStyles(reply, ["color"], map)).toEqual({
			color: "--ab",
		});
	});
});

describe("collectCascadeHints (driver side)", () => {
	function fakeCdp(
		replies: Record<number, MatchedStylesReply>,
		o: { failMatched?: boolean; delayMs?: number } = {},
	): CascadeCdp & { calls: Array<[string, Any]> } {
		const calls: Array<[string, Any]> = [];
		return {
			calls,
			async send<T>(method: string, params: Any = {}): Promise<T> {
				calls.push([method, params]);
				if (o.delayMs) await new Promise((r) => setTimeout(r, o.delayMs));
				switch (method) {
					case "DOM.getDocument":
						return { root: { nodeId: 1 } } as T;
					case "DOM.querySelector": {
						if (params.selector === ":root") return { nodeId: 2 } as T;
						const m = /data-fh-i="(\d+)"/.exec(params.selector);
						return { nodeId: m ? 1000 + Number(m[1]) : 0 } as T;
					}
					case "DOM.pushNodesByBackendIdsToFrontend":
						return {
							nodeIds: params.backendNodeIds.map((b: number) => b + 5000),
						} as T;
					case "CSS.getLayersForNode":
						return {
							rootLayer: {
								subLayers: [
									{ name: "base", order: 1 },
									{ name: "utilities", order: 2 },
								],
							},
						} as T;
					case "CSS.getMatchedStylesForNode": {
						if (o.failMatched) throw new Error("CSS agent is not enabled");
						const id = params.nodeId as number;
						const raw = id >= 5000 ? id - 5000 - 100 : id - 1000;
						return (replies[raw] ?? {}) as T;
					}
					default:
						return {} as T;
				}
			},
		};
	}

	const brand: MatchedStylesReply = {
		matchedCSSRules: [rule([prop("background-color", "var(--brand)")])],
	};

	it("makes one CDP call per signature and reuses the result for every node with it", async () => {
		const cdp = fakeCdp({ 3: brand });
		const r = await collectCascadeHints(
			cdp,
			[
				{ index: 3, sig: "7", props: ["background-color"] },
				{ index: 4, sig: "7", props: ["background-color"] },
				{ index: 5, sig: "7", props: ["background-color"] },
			],
			{ maxNodes: 100, maxMs: 1000 },
		);
		expect(
			cdp.calls.filter((c) => c[0] === "CSS.getMatchedStylesForNode"),
		).toHaveLength(1);
		expect([...r.hints.entries()]).toEqual([
			[3, { "background-color": "--brand" }],
			[4, { "background-color": "--brand" }],
			[5, { "background-color": "--brand" }],
		]);
		expect(r.partial).toBe(false);
	});

	it("resolves node ids from the snapshot's backend ids in one batch (queries as the fallback)", async () => {
		const cdp = fakeCdp({ 3: brand, 9: brand });
		const r = await collectCascadeHints(
			cdp,
			[
				{ index: 3, sig: "1", props: ["background-color"] },
				{ index: 9, sig: "2", props: ["background-color"] },
			],
			{ maxNodes: 100, maxMs: 1000, backendNodeIds: new Map([[3, 103]]) },
		);
		expect(
			cdp.calls.filter((c) => c[0] === "DOM.pushNodesByBackendIdsToFrontend"),
		).toEqual([
			["DOM.pushNodesByBackendIdsToFrontend", { backendNodeIds: [103] }],
		]);
		expect(
			cdp.calls.some(
				(c) =>
					c[0] === "DOM.querySelector" && c[1].selector === '[data-fh-i="9"]',
			),
		).toBe(true);
		expect(r.hints.size).toBe(2);
	});

	it("stops at varHintNodesMax and at varHintMs (partial)", async () => {
		const reqs = Array.from({ length: 5 }, (_, i) => ({
			index: i,
			sig: String(i),
			props: ["background-color"],
		}));
		const capped = await collectCascadeHints(
			fakeCdp({ 0: brand, 1: brand, 2: brand }),
			reqs,
			{
				maxNodes: 2,
				maxMs: 1000,
			},
		);
		expect(capped.partial).toBe(true);
		expect([...capped.hints.keys()].sort()).toEqual([0, 1]);
		let t = 0;
		const slow = await collectCascadeHints(fakeCdp({ 0: brand }), reqs, {
			maxNodes: 100,
			maxMs: 10,
			now: () => {
				t += 20;
				return t;
			},
		});
		expect(slow.partial).toBe(true);
	});

	it("cascadeAvailable is one call on documentElement; an error means the page matcher is needed", async () => {
		const ok = fakeCdp({});
		expect(await cascadeAvailable(ok)).toBe(true);
		expect(
			ok.calls.filter((c) => c[0] === "CSS.getMatchedStylesForNode"),
		).toEqual([["CSS.getMatchedStylesForNode", { nodeId: 2 }]]);
		expect(await cascadeAvailable(fakeCdp({}, { failMatched: true }))).toBe(
			false,
		);
	});
});
