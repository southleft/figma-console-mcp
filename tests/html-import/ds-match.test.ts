/**
 * Design-system snapping (html.md §10, §16 ds-match.test.ts): catalog and modes, scope-aware
 * value matching, hints and drift, text / effect styles, composed colors, coverage and reporting.
 */
import {
	buildCatalog,
	chooseModes,
	createDesignSystemStage,
	hintLengthPx,
	normalizeTokenName,
	OPACITY_VARIABLE_SCALE,
	planDesignSystem,
	resolveVariableValues,
} from "../../src/core/html-import/ds-match";
import type { FigmaFontList } from "../../src/core/html-import/fonts";
import { planFontsForFrames } from "../../src/core/html-import/plan";
import type {
	AutoLayoutSpec,
	FrameSpecRoot,
	GridLayoutSpec,
	ProbeDesignSystem,
	ResolvedDesignSystem,
	SpecNode,
	TextSpec,
} from "../../src/core/html-import/types";
import { WarningCollector } from "../../src/core/html-import/warnings";
import { BINDABLE_FIELDS } from "../../src/core/token-binding-tools";
import {
	collection,
	dsOptions,
	figmaColor,
	frameNode,
	probeDs,
	rgba,
	rootOf,
	run,
	shadow,
	textNode,
	variable,
} from "./ds-builders";

const FONTS: FigmaFontList = [
	["Inter", ["Regular", "Medium", "Semi Bold", "Bold", "Italic"]],
];

function plan(
	frames: FrameSpecRoot[],
	ds: ProbeDesignSystem | undefined,
	o: {
		ds?: Partial<ResolvedDesignSystem>;
		colorScheme?: "light" | "dark";
		dryRun?: boolean;
		warnings?: WarningCollector;
		fonts?: FigmaFontList;
	} = {},
) {
	const fontPlan = planFontsForFrames(frames, o.fonts ?? FONTS, {
		fontMap: [],
		fontFallback: "Inter",
	});
	return planDesignSystem(
		frames,
		{ ds },
		{
			designSystem: dsOptions(o.ds),
			colorScheme: o.colorScheme ?? "light",
			dryRun: o.dryRun ?? false,
			fontPlan,
			hintSource: "cascade",
			...(o.warnings ? { warnings: o.warnings } : {}),
		},
	);
}

const COLORS = collection("C:colors", "Color");
const SPACE = collection("C:space", "Space");

describe("catalog: values and modes (§10.1)", () => {
	const prim = collection("C:prim", "Primitives");
	const theme = collection("C:theme", "Theme", ["Light", "Dark"]);
	const white = variable(prim, "white", "COLOR", figmaColor(255, 255, 255));
	const gray = variable(prim, "gray/900", "COLOR", figmaColor(17, 24, 39));
	const fg = variable(prim, "fg", "COLOR", { alias: gray.id });
	const surface = variable(theme, "bg/surface", "COLOR", [
		{ alias: white.id },
		{ alias: gray.id },
	]);
	const textPrimary = variable(theme, "text/primary", "COLOR", {
		alias: fg.id,
	});
	const a = variable(prim, "loop/a", "COLOR", {
		alias: "VariableID:C:prim/loop/b",
	});
	const b = variable(prim, "loop/b", "COLOR", { alias: a.id });

	it("resolves alias chains across collections in each collection's chosen mode; cycles → null", () => {
		const vars = [white, gray, fg, surface, textPrimary, a, b];
		const modes = chooseModes([prim, theme], {
			explicit: [],
			colorScheme: "dark",
		});
		const r = resolveVariableValues(vars, [prim, theme], modes);
		expect(r.get(surface.id)).toEqual({
			value: figmaColor(17, 24, 39),
			aliasOf: gray.id,
		});
		expect(r.get(textPrimary.id)?.value).toEqual(figmaColor(17, 24, 39));
		expect(r.get(textPrimary.id)?.aliasOf).toBe(fg.id);
		expect(r.get(a.id)?.value).toBeNull();
		expect(r.get(b.id)?.value).toBeNull();
		const light = resolveVariableValues(
			vars,
			[prim, theme],
			chooseModes([prim, theme], { explicit: [], colorScheme: "light" }),
		);
		expect(light.get(surface.id)?.value).toEqual(figmaColor(255, 255, 255));
	});

	it("stops alias chains deeper than 10 hops", () => {
		const chain = [variable(prim, "c0", "FLOAT", 4, { id: "c0" })];
		for (let i = 1; i <= 12; i++)
			chain.push(
				variable(
					prim,
					`c${i}`,
					"FLOAT",
					{ alias: `c${i - 1}` },
					{ id: `c${i}` },
				),
			);
		const r = resolveVariableValues(
			chain,
			[prim],
			chooseModes([prim], { explicit: [], colorScheme: "light" }),
		);
		expect(r.get("c10")?.value).toBe(4);
		expect(r.get("c12")?.value).toBeNull();
	});

	it("chooses modes: explicit > colorScheme (Dark, Night) > default, MODE_NOT_FOUND for unknown names", () => {
		const t = collection("C:t", "Theme", ["Light", "Dark", "Night"]);
		const n = collection("C:n", "Brand", ["Day", "Night"]);
		const plain = collection("C:p", "Size", ["Mode 1"]);
		const warnings = new WarningCollector();
		const dark = chooseModes(
			[t, n, plain],
			{
				explicit: [{ collection: "theme", mode: "NIGHT" }],
				colorScheme: "dark",
			},
			warnings,
		);
		expect(dark.map((m) => [m.collection, m.mode, m.reason])).toEqual([
			["Theme", "Night", "explicit"],
			["Brand", "Night", "colorScheme"],
			["Size", "Mode 1", "default"],
		]);
		const light = chooseModes([t, n], { explicit: [], colorScheme: "light" });
		expect(light.map((m) => m.mode)).toEqual(["Light", "Day"]);
		chooseModes(
			[t],
			{
				explicit: [{ collection: "Nope", mode: "Dark" }],
				colorScheme: "light",
			},
			warnings,
		);
		expect(warnings.list().map((w) => w.code)).toEqual(["MODE_NOT_FOUND"]);
		expect(warnings.list()[0]?.examples).toEqual(["Nope/Dark"]);
	});

	it("excludes variables hidden from pickers (scopes []) and hidden remote ones, keeps their values for aliases", () => {
		const hidden = variable(prim, "hidden", "COLOR", figmaColor(1, 2, 3), {
			scopes: [],
		});
		const remoteHidden = variable(prim, "lib", "COLOR", figmaColor(1, 2, 3), {
			remote: true,
			hidden: true,
		});
		const sem = variable(prim, "sem", "COLOR", { alias: hidden.id });
		const cat = buildCatalog(probeDs([prim], [hidden, remoteHidden, sem]), {
			explicitModes: [],
			colorScheme: "light",
		});
		expect(cat.variables.map((v) => v.name)).toEqual(["sem"]);
		expect(cat.variables[0]?.value).toEqual(figmaColor(1, 2, 3));
		expect(cat.variables[0]?.label).toBe("Primitives/sem");
	});
});

describe("composed colors (§10.1)", () => {
	const prim = collection("C:prim", "Primitives");
	const black = variable(prim, "black", "COLOR", figmaColor(0, 0, 0));
	const faint = variable(prim, "black/20", "COLOR", figmaColor(0, 0, 0, 0.2));
	const half = variable(prim, "opacity/50", "FLOAT", 50, {
		scopes: ["OPACITY"],
	});
	const cases: Array<[string, ReturnType<typeof variable>, number | null]> = [
		[
			"alias + number",
			variable(prim, "scrim", "COLOR", {
				composed: { color: { alias: black.id }, opacity: 50 },
			}),
			0.5,
		],
		[
			"alias + alias (opacity from a FLOAT variable)",
			variable(prim, "scrim2", "COLOR", {
				composed: { color: { alias: black.id }, opacity: { alias: half.id } },
			}),
			0.5,
		],
		[
			"literal + alias",
			variable(prim, "scrim3", "COLOR", {
				composed: { color: figmaColor(0, 0, 0), opacity: { alias: half.id } },
			}),
			0.5,
		],
		[
			"a semi-transparent color part ignores the opacity (Figma's rule)",
			variable(prim, "scrim4", "COLOR", {
				composed: { color: { alias: faint.id }, opacity: 50 },
			}),
			0.2,
		],
		[
			"an unresolvable library part → null",
			variable(prim, "scrim5", "COLOR", {
				composed: { color: { alias: "VariableID:lib/missing" }, opacity: 50 },
			}),
			null,
		],
	];

	it.each(cases)("%s", (_name, v, alpha) => {
		const r = resolveVariableValues(
			[black, faint, half, v],
			[prim],
			chooseModes([prim], { explicit: [], colorScheme: "light" }),
		).get(v.id);
		if (alpha === null) expect(r?.value).toBeNull();
		else expect((r?.value as { a: number }).a).toBeCloseTo(alpha, 6);
		expect(r?.aliasOf).toBeDefined();
	});

	it("a composed scrim binds a CSS rgba(0,0,0,.5) overlay as an exact match", () => {
		const scrim = cases[0]?.[1] as ReturnType<typeof variable>;
		const overlay = frameNode({
			name: "Overlay",
			fills: [{ type: "SOLID", color: rgba(0, 0, 0, 0.5) }],
		});
		const out = plan([rootOf([overlay])], probeDs([prim], [black, scrim]));
		expect(overlay.bind?.fills).toEqual([scrim.id]);
		expect(out.tokens.coverage.color).toMatchObject({ bound: 1, exact: 1 });
		// The variable carries the alpha: the paint itself renders opaque (alpha 0.5 / 0.5).
		const p = overlay.fills[0] as { color: { a: number }; opacity?: number };
		expect(p.color.a * (p.opacity ?? 1)).toBeCloseTo(1, 6);
	});
});

describe("value matching (§10.2, §10.3)", () => {
	it("respects scopes: a TEXT_FILL variable never binds a frame fill", () => {
		const red = variable(COLORS, "text/red", "COLOR", figmaColor(255, 0, 0), {
			scopes: ["TEXT_FILL"],
		});
		const box = frameNode({
			fills: [{ type: "SOLID", color: rgba(255, 0, 0) }],
		});
		const label = textNode([run({ color: rgba(255, 0, 0) })]);
		plan([rootOf([box, label])], probeDs([COLORS], [red]));
		expect(box.bind).toBeUndefined();
		expect(label.runs[0]?.bind?.fields?.fill).toBe(red.id);
	});

	it("exact vs ΔE ≤ 1 (nearest) vs over tolerance (unmatched with the nearest token)", () => {
		const blue = variable(
			COLORS,
			"blue/500",
			"COLOR",
			figmaColor(59, 130, 246),
		);
		const exact = frameNode({
			name: "Exact",
			fills: [{ type: "SOLID", color: rgba(59, 130, 246) }],
		});
		const near = frameNode({
			name: "Near",
			fills: [{ type: "SOLID", color: rgba(60, 130, 246) }],
		});
		const far = frameNode({
			name: "Far",
			fills: [{ type: "SOLID", color: rgba(90, 130, 246) }],
		});
		const out = plan([rootOf([exact, near, far])], probeDs([COLORS], [blue]));
		expect(exact.bind?.fills).toEqual([blue.id]);
		expect(near.bind?.fills).toEqual([blue.id]);
		expect(far.bind).toBeUndefined();
		expect(out.tokens.coverage.color).toEqual({
			values: 3,
			bound: 2,
			exact: 1,
			nearest: 1,
			unmatched: 1,
		});
		const um = out.tokens.unmatched.find((u) => u.kind === "color");
		expect(um).toMatchObject({ value: "#5a82f6", count: 1, examples: ["Far"] });
		expect(um?.nearest?.token).toBe("Color/blue/500");
		expect(um?.nearest?.distance).toBeGreaterThan(1);
		// colorTolerance 0 = exact only.
		const near2 = frameNode({
			fills: [{ type: "SOLID", color: rgba(60, 130, 246) }],
		});
		plan([rootOf([near2])], probeDs([COLORS], [blue]), {
			ds: { colorTolerance: 0 },
		});
		expect(near2.bind).toBeUndefined();
	});

	it("alpha: an opaque variable matches a translucent CSS color on RGB and the paint keeps the CSS alpha; an exact RGBA variable ranks above it", () => {
		const black = variable(COLORS, "black", "COLOR", figmaColor(0, 0, 0));
		const box = frameNode({
			fills: [{ type: "SOLID", color: rgba(0, 0, 0, 0.4) }],
		});
		plan([rootOf([box])], probeDs([COLORS], [black]));
		expect(box.bind?.fills).toEqual([black.id]);
		expect(box.fills[0]).toEqual({ type: "SOLID", color: rgba(0, 0, 0, 0.4) });
		const scrim = variable(COLORS, "scrim", "COLOR", figmaColor(0, 0, 0, 0.4));
		const box2 = frameNode({
			fills: [{ type: "SOLID", color: rgba(0, 0, 0, 0.4) }],
		});
		plan([rootOf([box2])], probeDs([COLORS], [black, scrim]));
		expect(box2.bind?.fills).toEqual([scrim.id]);
		// An opaque CSS color never matches a translucent variable.
		const solid = frameNode({
			fills: [{ type: "SOLID", color: rgba(0, 0, 0) }],
		});
		plan([rootOf([solid])], probeDs([COLORS], [scrim]));
		expect(solid.bind).toBeUndefined();
	});

	it("lengths: exact and within lengthTolerance; GAP scope for padding; pill radius → radius/full", () => {
		const s4 = variable(SPACE, "space/4", "FLOAT", 16, { scopes: ["GAP"] });
		const r8 = variable(SPACE, "radius/md", "FLOAT", 8, {
			scopes: ["CORNER_RADIUS"],
		});
		const full = variable(SPACE, "radius/full", "FLOAT", 9999, {
			scopes: ["CORNER_RADIUS"],
		});
		const card = frameNode({
			name: "Card",
			radius: {
				topLeft: 7.8,
				topRight: 7.8,
				bottomRight: 7.8,
				bottomLeft: 7.8,
			},
			layout: {
				mode: "VERTICAL",
				wrap: false,
				itemSpacing: 16,
				primaryAlign: "MIN",
				counterAlign: "MIN",
				padding: { top: 16, right: 16, bottom: 16, left: 16 },
				sizingH: "FIXED",
				sizingV: "HUG",
				strokesIncludedInLayout: true,
				source: "flex",
			},
		});
		const pill = frameNode({
			name: "Pill",
			box: { x: 0, y: 0, w: 120, h: 40 },
			radius: { topLeft: 20, topRight: 20, bottomRight: 20, bottomLeft: 20 },
		});
		const out = plan([rootOf([card, pill])], probeDs([SPACE], [s4, r8, full]));
		expect(card.bind?.fields).toMatchObject({
			itemSpacing: s4.id,
			paddingTop: s4.id,
			paddingLeft: s4.id,
			topLeftRadius: r8.id,
			bottomRightRadius: r8.id,
		});
		expect(pill.bind?.fields?.topLeftRadius).toBe(full.id);
		expect(out.tokens.coverage.spacing).toMatchObject({
			values: 5,
			bound: 5,
			exact: 5,
		});
		expect(out.tokens.coverage.radius).toMatchObject({
			values: 2,
			bound: 2,
			exact: 1,
			nearest: 1,
		});
		// A radius-scoped variable is never used for spacing.
		const pad = frameNode({
			layout: {
				...(card.layout as AutoLayoutSpec),
				itemSpacing: 8,
				padding: { top: 8, right: 0, bottom: 0, left: 0 },
			},
		});
		plan([rootOf([pad])], probeDs([SPACE], [r8]));
		expect(pad.bind).toBeUndefined();
	});

	it("SPACE_AROUND stacks bind no main-axis padding and no itemSpacing (the planner moves the edge space there)", () => {
		const s4 = variable(SPACE, "space/4", "FLOAT", 16, { scopes: ["GAP"] });
		const row = frameNode({
			layout: {
				mode: "HORIZONTAL",
				wrap: false,
				itemSpacing: 16,
				primaryAlign: "SPACE_AROUND",
				counterAlign: "CENTER",
				padding: { top: 16, right: 16, bottom: 16, left: 16 },
				sizingH: "FIXED",
				sizingV: "FIXED",
				strokesIncludedInLayout: true,
				source: "flex",
			},
		});
		plan([rootOf([row])], probeDs([SPACE], [s4]));
		expect(Object.keys(row.bind?.fields ?? {}).sort()).toEqual([
			"paddingBottom",
			"paddingTop",
		]);
	});

	it("grid frames bind their row and column gaps (gridRowGap / gridColumnGap, GAP scope)", () => {
		const s4 = variable(SPACE, "space/4", "FLOAT", 16, { scopes: ["GAP"] });
		const s6 = variable(SPACE, "space/6", "FLOAT", 24, { scopes: ["GAP"] });
		const r8 = variable(SPACE, "radius/md", "FLOAT", 8, { scopes: ["CORNER_RADIUS"] });
		const grid = frameNode({
			name: "Cards",
			layout: {
				mode: "GRID",
				columns: [{ type: "FLEX", value: 1 }, { type: "FLEX", value: 1 }],
				rows: [{ type: "HUG" }],
				rowGap: 16,
				columnGap: 24,
				padding: { top: 0, right: 0, bottom: 0, left: 0 },
				sizingH: "FIXED",
				sizingV: "HUG",
				strokesIncludedInLayout: true,
			},
		});
		const out = plan([rootOf([grid])], probeDs([SPACE], [s4, s6, r8]));
		expect(grid.bind?.fields).toEqual({ gridRowGap: s4.id, gridColumnGap: s6.id });
		expect(out.tokens.coverage.spacing).toMatchObject({ values: 2, bound: 2, exact: 2 });
		// A gap with no GAP-scoped variable is reported, never bound to a radius token.
		const odd = frameNode({ layout: { ...(grid.layout as GridLayoutSpec), rowGap: 8, columnGap: 0 } });
		const missed = plan([rootOf([odd])], probeDs([SPACE], [r8]));
		expect(odd.bind).toBeUndefined();
		expect(missed.tokens.coverage.spacing).toMatchObject({ values: 1, bound: 0, unmatched: 1 });
	});

	it("opacity variables are compared as percent only (0.5 doesn't match CSS opacity 0.5; 50 does)", () => {
		expect(OPACITY_VARIABLE_SCALE).toBe(100);
		const fraction = variable(SPACE, "opacity/fraction", "FLOAT", 0.5, {
			scopes: ["OPACITY"],
		});
		const a = frameNode({ opacity: 0.5 });
		plan([rootOf([a])], probeDs([SPACE], [fraction]));
		expect(a.bind).toBeUndefined();
		const pct = variable(SPACE, "opacity/50", "FLOAT", 50, {
			scopes: ["OPACITY"],
		});
		const b = frameNode({ opacity: 0.5 });
		const out = plan([rootOf([b])], probeDs([SPACE], [fraction, pct]));
		expect(b.bind?.fields).toEqual({ opacity: pct.id });
		expect(out.tokens.coverage.opacity).toMatchObject({ values: 1, bound: 1 });
	});
});

describe("hints, palette, scoring, ambiguity and drift (§10.3, §10.4)", () => {
	const white = variable(COLORS, "white", "COLOR", figmaColor(255, 255, 255));
	const card = variable(COLORS, "bg/card", "COLOR", figmaColor(255, 255, 255));
	const surface = variable(COLORS, "bg/surface", "COLOR", { alias: white.id });

	it("a verified CSS var hint wins over a same-valued (even semantic) variable", () => {
		const n = frameNode({
			fills: [{ type: "SOLID", color: rgba(255, 255, 255) }],
			hints: { varRefs: { bg: ["--bg-card", "#fff"] } },
		});
		plan([rootOf([n])], probeDs([COLORS], [white, card, surface]));
		expect(n.bind?.fills).toEqual([card.id]);
	});

	it("an unverified hint (its value isn't the computed one) is ignored; then the semantic alias wins", () => {
		const n = frameNode({
			fills: [{ type: "SOLID", color: rgba(255, 255, 255) }],
			hints: { varRefs: { bg: ["--bg-card", "#000"] } },
		});
		const out = plan([rootOf([n])], probeDs([COLORS], [white, card, surface]));
		expect(n.bind?.fills).toEqual([surface.id]);
		expect(out.tokens.drift).toEqual([]);
	});

	it("matches a hint by WEB code syntax and by path suffix (+60)", () => {
		const web = variable(
			COLORS,
			"brand primary",
			"COLOR",
			figmaColor(255, 255, 255),
			{
				web: "var(--x-brand)",
			},
		);
		const a = frameNode({
			fills: [{ type: "SOLID", color: rgba(255, 255, 255) }],
			hints: { varRefs: { bg: ["--x-brand", "#ffffff"] } },
		});
		const b = frameNode({
			fills: [{ type: "SOLID", color: rgba(255, 255, 255) }],
			hints: { varRefs: { bg: ["--surface", "#ffffff"] } },
		});
		plan([rootOf([a, b])], probeDs([COLORS], [white, card, surface, web]));
		expect(a.bind?.fills).toEqual([web.id]);
		expect(b.bind?.fills).toEqual([surface.id]);
	});

	it("verifies rem-valued hints against the root font size", () => {
		expect(hintLengthPx("1rem", { rootPx: 16 })).toBe(16);
		expect(hintLengthPx("0.5em", { rootPx: 16, emPx: 20 })).toBe(10);
		expect(
			hintLengthPx("1.5", { rootPx: 16, emPx: 20, unitlessEm: true }),
		).toBe(30);
		expect(hintLengthPx("calc(1rem + 2px)", { rootPx: 16 })).toBeNull();
		const a = variable(SPACE, "space/a", "FLOAT", 16, { scopes: ["GAP"] });
		const four = variable(SPACE, "space/4", "FLOAT", 16, { scopes: ["GAP"] });
		const n = frameNode({
			hints: { varRefs: { pt: ["--space-4", "1rem"] } },
			layout: {
				mode: "VERTICAL",
				wrap: false,
				itemSpacing: 0,
				primaryAlign: "MIN",
				counterAlign: "MIN",
				padding: { top: 16, right: 0, bottom: 0, left: 0 },
				sizingH: "FIXED",
				sizingV: "FIXED",
				strokesIncludedInLayout: true,
				source: "block",
			},
		});
		plan(
			[
				rootOf([n], {
					dsContext: { palette: { root: [], scopes: [] }, rootFontPx: 16 },
				}),
			],
			probeDs([SPACE], [a, four]),
		);
		expect(n.bind?.fields?.paddingTop).toBe(four.id);
	});

	it("a palette hint (+20) picks the variable whose name is the one custom property with that value", () => {
		const blue = variable(
			COLORS,
			"blue/500",
			"COLOR",
			figmaColor(59, 130, 246),
		);
		const brand = variable(COLORS, "brand", "COLOR", figmaColor(59, 130, 246));
		const without = frameNode({
			fills: [{ type: "SOLID", color: rgba(59, 130, 246) }],
		});
		plan([rootOf([without])], probeDs([COLORS], [blue, brand]));
		expect(without.bind?.fills).toEqual([blue.id]);
		const withPalette = frameNode({
			fills: [{ type: "SOLID", color: rgba(59, 130, 246) }],
			hints: { palette: 0 },
		});
		plan(
			[
				rootOf([withPalette], {
					dsContext: {
						palette: {
							root: [["--space", "8px"]],
							scopes: [{ node: 3, vars: [["--brand", "#3b82f6"]] }],
						},
						rootFontPx: 16,
					},
				}),
			],
			probeDs([COLORS], [blue, brand]),
		);
		expect(withPalette.bind?.fills).toEqual([brand.id]);
	});

	it("prefers the semantic (alias) variable, and records ambiguity when two candidates tie", () => {
		const n = frameNode({
			fills: [{ type: "SOLID", color: rgba(255, 255, 255) }],
		});
		plan([rootOf([n])], probeDs([COLORS], [white, card, surface]));
		expect(n.bind?.fills).toEqual([surface.id]);
		// "bg/card" has the frame-fill name affinity (+1), so it isn't a tie with "white"…
		const m = frameNode({
			name: "Box",
			fills: [{ type: "SOLID", color: rgba(255, 255, 255) }],
		});
		const out = plan([rootOf([m])], probeDs([COLORS], [white, card]));
		expect(m.bind?.fills).toEqual([card.id]);
		expect(out.tokens.ambiguous).toEqual([]);
		// …while two equally good names are: the first alphabetically is bound, both reported.
		const paper = variable(COLORS, "paper", "COLOR", figmaColor(255, 255, 255));
		const t = frameNode({
			name: "Box",
			fills: [{ type: "SOLID", color: rgba(255, 255, 255) }],
		});
		const tie = plan([rootOf([t])], probeDs([COLORS], [white, paper]));
		expect(t.bind?.fills).toEqual([paper.id]);
		expect(tie.tokens.ambiguous).toEqual([
			{
				value: "#ffffff",
				chosen: "Color/paper",
				alternatives: ["Color/white"],
				count: 1,
			},
		]);
	});

	it("reports drift when a hinted variable's value differs; bindOnNameMatch binds it anyway", () => {
		const blue = variable(
			COLORS,
			"blue/500",
			"COLOR",
			figmaColor(59, 130, 246),
		);
		const brand = variable(COLORS, "brand", "COLOR", figmaColor(37, 99, 235));
		const mk = () =>
			frameNode({
				fills: [{ type: "SOLID", color: rgba(59, 130, 246) }],
				hints: { varRefs: { bg: ["--brand", "#3b82f6"] } },
			});
		const a = mk();
		const out = plan([rootOf([a])], probeDs([COLORS], [blue, brand]));
		expect(a.bind?.fills).toEqual([blue.id]);
		expect(out.tokens.drift).toEqual([
			{
				cssVar: "--brand",
				cssValue: "#3b82f6",
				token: "Color/brand",
				tokenValue: "#2563eb",
				count: 1,
			},
		]);
		const b = mk();
		const out2 = plan([rootOf([b])], probeDs([COLORS], [blue, brand]), {
			ds: { bindOnNameMatch: true },
		});
		expect(b.bind?.fills).toEqual([brand.id]);
		expect(out2.tokens.drift).toHaveLength(1);
	});
});

describe("text styles and typography (§10.3)", () => {
	const body = {
		id: "S:body",
		name: "Body/M",
		fontName: { family: "Inter", style: "Regular" },
		fontSize: 16,
		lineHeight: { unit: "PERCENT" as const, value: 150 },
		letterSpacing: { unit: "PERCENT" as const, value: 2 },
		textCase: "ORIGINAL",
		textDecoration: "NONE",
		remote: false,
	};

	it("matches with PERCENT lineHeight / letterSpacing conversions; a textCase mismatch rejects", () => {
		const a = textNode([run({ letterSpacing: 0.32 })]);
		const b = textNode([run({ letterSpacing: 0.32, textCase: "UPPER" })]);
		const out = plan([rootOf([a, b])], probeDs([], [], { textStyles: [body] }));
		expect(a.runs[0]?.bind?.textStyleId).toBe("S:body");
		// A styled run carries no typography fields, only a fill binding.
		expect(Object.keys(a.runs[0]?.bind?.fields ?? {})).toEqual([]);
		expect(b.runs[0]?.bind?.textStyleId).toBeUndefined();
		expect(out.tokens.coverage.typography).toMatchObject({
			values: 2,
			bound: 1,
		});
		expect(out.tokens.textStylesApplied).toBe(0);
	});

	it("a style whose paragraph settings differ from the node's isn't bound (applying it would move the text)", () => {
		const flat = { ...body, letterSpacing: { unit: "PIXELS" as const, value: 0 }, lineHeight: { unit: "PIXELS" as const, value: 24 } };
		const trimmed = { ...flat, id: "S:trim", paragraph: { leadingTrim: "CAP_HEIGHT" } };
		const indented = { ...flat, id: "S:indent", paragraph: { paragraphIndent: 0 } };
		const listy = { ...flat, id: "S:list", paragraph: { listSpacing: 0 } };
		const spaced = { ...flat, id: "S:para", paragraph: { paragraphSpacing: 12 } };
		const ok = { ...flat, id: "S:ok", paragraph: { leadingTrim: "NONE", paragraphIndent: 0, listSpacing: 8, paragraphSpacing: 0 } };
		const cases: Array<[TextSpec, Array<typeof flat>, string | undefined]> = [
			[textNode([run()]), [trimmed], undefined],
			[textNode([run()], { paragraphIndent: 32 }), [indented], undefined],
			[textNode([run({ end: 11 })], { characters: "one\ntwo\nab", list: { type: "UNORDERED", spacing: 8, ranges: [[0, 4], [4, 8], [8, 11]] } }), [listy], undefined],
			[textNode([run({ end: 9 })], { characters: "one\ntwo.." }), [spaced], undefined],
			[textNode([run({ end: 11 })], { characters: "one\ntwo\nab", list: { type: "UNORDERED", spacing: 8, ranges: [[0, 4], [4, 8], [8, 11]] } }), [ok], "S:ok"],
		];
		for (const [node, styles, expected] of cases) {
			plan([rootOf([node])], probeDs([], [], { textStyles: styles }));
			expect({ style: styles[0]?.id, got: node.runs[0]?.bind?.textStyleId }).toEqual({ style: styles[0]?.id, got: expected });
		}
	});

	it("a run with custom decoration details (dotted, colored, offset) keeps its own typography", () => {
		const link = { ...body, id: "S:link", textDecoration: "UNDERLINE", letterSpacing: { unit: "PIXELS" as const, value: 0 }, lineHeight: { unit: "PIXELS" as const, value: 24 } };
		const plainLink = textNode([run({ decoration: "UNDERLINE", decorationStyle: "SOLID", decorationOffset: { unit: "AUTO" } })]);
		const dotted = textNode([run({ decoration: "UNDERLINE", decorationStyle: "DOTTED" })]);
		const red = textNode([run({ decoration: "UNDERLINE", decorationStyle: "SOLID", decorationColor: rgba(255, 0, 0) })]);
		const offset = textNode([run({ decoration: "UNDERLINE", decorationStyle: "SOLID", decorationOffset: { unit: "PIXELS", value: 4 } })]);
		plan([rootOf([plainLink, dotted, red, offset])], probeDs([], [], { textStyles: [link] }));
		expect(plainLink.runs[0]?.bind?.textStyleId).toBe("S:link");
		for (const n of [dotted, red, offset]) expect(n.runs[0]?.bind?.textStyleId).toBeUndefined();
	});

	it("never matches runs whose font came from a generic family or the fallback; they land in unmatched", () => {
		const style = {
			...body,
			letterSpacing: { unit: "PIXELS" as const, value: 0 },
		};
		const sohne = textNode([run({ fontStack: ["Söhne"] })], { name: "Hero" });
		const generic = textNode([run({ fontStack: ["sans-serif"] })], {
			name: "Note",
		});
		const out = plan(
			[rootOf([sohne, generic])],
			probeDs([], [], { textStyles: [style] }),
		);
		expect(sohne.runs[0]?.font).toEqual({ family: "Inter", style: "Regular" });
		expect(sohne.runs[0]?.bind).toBeUndefined();
		expect(generic.runs[0]?.bind).toBeUndefined();
		expect(
			out.tokens.unmatched
				.filter((u) => u.kind === "typography")
				.map((u) => u.value)
				.sort(),
		).toEqual([
			"Söhne 16/24 → Inter (not installed)",
			"sans-serif 16/24 → Inter (generic)",
		]);
		expect(out.tokens.coverage.typography).toMatchObject({
			values: 2,
			bound: 0,
			unmatched: 2,
		});
	});

	it("binds typography variables when no style matches; bound = font size + family/style/weight", () => {
		const t = collection("C:type", "Type");
		const size = variable(t, "font/size/md", "FLOAT", 16, {
			scopes: ["FONT_SIZE"],
		});
		const lh = variable(t, "font/lh/md", "FLOAT", 24, {
			scopes: ["LINE_HEIGHT"],
		});
		const fam = variable(t, "font/family/sans", "STRING", "Inter", {
			scopes: ["FONT_FAMILY"],
		});
		const label = textNode([
			run({ varRefs: { fz: ["--font-size-md", "1rem"] } }),
		]);
		const out = plan([rootOf([label])], probeDs([t], [size, lh, fam]));
		expect(label.runs[0]?.bind?.fields).toEqual({
			fontSize: size.id,
			lineHeight: lh.id,
			fontFamily: fam.id,
		});
		expect(out.tokens.coverage.typography).toMatchObject({
			values: 1,
			bound: 1,
		});
	});
});

describe("effect styles and effect bindings (§10.3, §10.5)", () => {
	const two = [
		shadow(0, 1, 3, 0, rgba(0, 0, 0, 0.1)),
		shadow(0, 1, 2, -1, rgba(0, 0, 0, 0.1)),
	];
	const style = {
		id: "S:shadow",
		name: "Shadow/sm",
		remote: false,
		effects: two.map((e) => ({
			type: e.type,
			radius: e.radius,
			visible: true,
			color: figmaColor(0, 0, 0, 0.1),
			offset: { x: 0, y: 1 },
			spread: (e as { spread: number }).spread,
		})),
	};

	it("matches a multi-shadow effect style (same number and order)", () => {
		const a = frameNode({ effects: two.map((e) => ({ ...e })) });
		const reversed = frameNode({ effects: [...two].reverse() });
		const out = plan(
			[rootOf([a, reversed])],
			probeDs([], [], { effectStyles: [style] }),
		);
		expect(a.bind?.effectStyleId).toBe("S:shadow");
		expect(reversed.bind?.effectStyleId).toBeUndefined();
		expect(out.tokens.coverage.effect).toMatchObject({
			values: 2,
			bound: 1,
			unmatched: 1,
		});
		expect(out.tokens.unmatched.find((u) => u.kind === "effect")?.value).toBe(
			"0 1 2 -1 #0000001a, 0 1 3 0 #0000001a",
		);
	});

	it("never binds a translucent shadow to an opaque color variable (an effect has no separate opacity)", () => {
		const c = collection("C:prim", "Primitives");
		const black = variable(c, "black", "COLOR", figmaColor(0, 0, 0));
		const n = frameNode({ effects: [shadow(0, 1, 3, 0, rgba(0, 0, 0, 0.1))] });
		const out = plan([rootOf([n])], probeDs([c], [black]));
		expect(n.bind?.effects?.[0]?.color).toBeUndefined();
		expect(out.tokens.coverage.color.bound).toBe(0);
		// …but an alpha-matching variable still binds, even next to a higher-scored opaque one.
		const fx = collection("C:fx", "Effects");
		const opaque = variable(fx, "ink", "COLOR", figmaColor(0, 0, 0), { scopes: ["EFFECT_COLOR"] });
		const soft = variable(fx, "shadow/soft", "COLOR", figmaColor(0, 0, 0, 0.1));
		const m = frameNode({ effects: [shadow(0, 1, 3, 0, rgba(0, 0, 0, 0.1))] });
		plan([rootOf([m])], probeDs([fx], [opaque, soft]));
		expect(m.bind?.effects?.[0]?.color).toBe(soft.id);
		// Paints keep the CSS alpha as their own opacity, so a fill still binds to the opaque one.
		const fill = frameNode({ fills: [{ type: "SOLID", color: rgba(0, 0, 0, 0.1) }] });
		plan([rootOf([fill])], probeDs([c], [black]));
		expect(fill.bind?.fills?.[0]).toBe(black.id);
	});

	it("binds effect fields (color via EFFECT_COLOR, radius/spread/offsets via EFFECT_FLOAT) only when no style matched", () => {
		const e = collection("C:fx", "Effects");
		const color = variable(
			e,
			"shadow/color",
			"COLOR",
			figmaColor(0, 0, 0, 0.1),
			{ scopes: ["EFFECT_COLOR"] },
		);
		const blur = variable(e, "shadow/blur/sm", "FLOAT", 3, {
			scopes: ["EFFECT_FLOAT"],
		});
		const y = variable(e, "shadow/y/sm", "FLOAT", 1, {
			scopes: ["EFFECT_FLOAT"],
		});
		const gap = variable(e, "space/1", "FLOAT", 1, { scopes: ["GAP"] });
		const n = frameNode({ effects: [shadow(0, 1, 3, 0, rgba(0, 0, 0, 0.1))] });
		plan([rootOf([n])], probeDs([e], [color, blur, y, gap]));
		expect(n.bind?.effects).toEqual([
			{ color: color.id, radius: blur.id, offsetY: y.id },
		]);
		const styled = frameNode({ effects: two.map((x) => ({ ...x })) });
		plan(
			[rootOf([styled])],
			probeDs([e], [color, blur, y], { effectStyles: [style] }),
		);
		expect(styled.bind?.effects).toBeUndefined();
		expect(styled.bind?.effectStyleId).toBe("S:shadow");
	});
});

describe("output, coverage and reporting (§10.5)", () => {
	function richTree(): { root: FrameSpecRoot; text: TextSpec } {
		const text = textNode([run({ color: rgba(17, 24, 39) })]);
		const frame = frameNode({
			fills: [{ type: "SOLID", color: rgba(255, 255, 255) }],
			strokes: {
				color: rgba(229, 231, 235),
				weights: { top: 1, right: 1, bottom: 1, left: 1 },
				style: "SOLID",
				align: "INSIDE",
			},
			sideOverlays: [{ side: "left", color: rgba(59, 130, 246), width: 4 }],
			radius: { topLeft: 8, topRight: 8, bottomRight: 8, bottomLeft: 8 },
			opacity: 0.5,
			effects: [shadow(0, 1, 3, 0, rgba(0, 0, 0, 0.1))],
			child: { positioning: "AUTO", sizingH: "FIXED", sizingV: "FIXED" },
			layout: {
				mode: "HORIZONTAL",
				wrap: true,
				itemSpacing: 8,
				counterAxisSpacing: 8,
				primaryAlign: "MIN",
				counterAlign: "MIN",
				padding: { top: 8, right: 8, bottom: 8, left: 8 },
				sizingH: "FIXED",
				sizingV: "FIXED",
				strokesIncludedInLayout: true,
				source: "flex",
			},
			children: [text],
		});
		return { root: rootOf([frame]), text };
	}
	function richDs(): ProbeDesignSystem {
		const all = collection("C:all", "Tokens");
		return probeDs(
			[all],
			[
				variable(all, "bg", "COLOR", figmaColor(255, 255, 255)),
				variable(all, "border", "COLOR", figmaColor(229, 231, 235)),
				variable(all, "accent", "COLOR", figmaColor(59, 130, 246)),
				variable(all, "fg", "COLOR", figmaColor(17, 24, 39)),
				variable(all, "shadow", "COLOR", figmaColor(0, 0, 0, 0.1)),
				variable(all, "space/2", "FLOAT", 8),
				variable(all, "one", "FLOAT", 1),
				variable(all, "three", "FLOAT", 3),
				variable(all, "half", "FLOAT", 50),
				variable(all, "size/200", "FLOAT", 200),
				variable(all, "size/100", "FLOAT", 100),
				variable(all, "font/16", "FLOAT", 16),
				variable(all, "font/24", "FLOAT", 24),
				variable(all, "font/inter", "STRING", "Inter"),
				variable(all, "font/regular", "STRING", "Regular"),
				variable(all, "font/400", "FLOAT", 400),
			],
		);
	}

	it("coverage buckets are the audit's (color, spacing, radius, effect, typography) plus strokeWidth, size, opacity", () => {
		const { root } = richTree();
		const out = plan([root], richDs(), { ds: { bindSizes: true } });
		expect(Object.keys(out.tokens.coverage)).toEqual([
			"color",
			"spacing",
			"radius",
			"effect",
			"typography",
			"strokeWidth",
			"size",
			"opacity",
		]);
		for (const b of Object.values(out.tokens.coverage)) {
			expect(b.values).toBe(b.bound + b.unmatched);
			expect(b.values).toBeGreaterThan(0);
		}
	});

	it("every bound field name is one of BINDABLE_FIELDS", () => {
		const { root } = richTree();
		plan([root], richDs(), { ds: { bindSizes: true } });
		const fields = new Set<string>();
		const visit = (n: SpecNode) => {
			for (const f of Object.keys(n.bind?.fields ?? {})) fields.add(f);
			if (n.type === "TEXT")
				for (const r of n.runs)
					for (const f of Object.keys(r.bind?.fields ?? {}))
						if (f !== "fill") fields.add(f);
			if (n.type === "FRAME") n.children.forEach(visit);
		};
		visit(root.root);
		expect(fields.size).toBeGreaterThan(10);
		for (const f of fields)
			expect(BINDABLE_FIELDS as readonly string[]).toContain(f);
	});

	it("binds strokes, side overlays and effect colors; compensates the paint alpha of a translucent variable", () => {
		const { root, text } = richTree();
		plan([root], richDs());
		const frame = root.root.children[0] as Extract<SpecNode, { type: "FRAME" }>;
		const ids = (name: string) => `VariableID:C:all/${name}`;
		expect(frame.bind?.strokeColor).toBe(ids("border"));
		expect(frame.bind?.sideOverlays).toEqual({ left: ids("accent") });
		expect(frame.bind?.fields?.strokeTopWeight).toBe(ids("one"));
		expect(frame.bind?.effects?.[0]?.color).toBe(ids("shadow"));
		expect(text.runs[0]?.bind?.fields?.fill).toBe(ids("fg"));
	});

	it("report mode computes the same coverage but binds nothing", () => {
		const a = richTree();
		const bound = plan([a.root], richDs());
		const b = richTree();
		const report = plan([b.root], richDs(), { ds: { mode: "report" } });
		expect(report.tokens.mode).toBe("report");
		expect(report.tokens.coverage).toEqual(bound.tokens.coverage);
		expect(JSON.stringify(b.root)).not.toContain('"bind"');
		expect(report.ds).toEqual({ explicitModes: [], svgColorBindings: {} });
	});

	it("aggregates unmatched values by kind and value with counts, the nearest token and ≤ 3 examples", () => {
		const blue = variable(COLORS, "blue", "COLOR", figmaColor(0, 0, 255));
		const frames = ["A", "B", "C", "D"].map((name) =>
			frameNode({ name, fills: [{ type: "SOLID", color: rgba(250, 0, 0) }] }),
		);
		const out = plan([rootOf(frames)], probeDs([COLORS], [blue]));
		expect(out.tokens.unmatched).toEqual([
			{
				kind: "color",
				value: "#fa0000",
				count: 4,
				nearest: { token: "Color/blue", distance: expect.any(Number) },
				examples: ["A", "B", "C"],
			},
		]);
	});

	it("passes SVG vector colors as svgColorBindings (opaque variables only)", () => {
		const blue = variable(COLORS, "blue", "COLOR", figmaColor(59, 130, 246));
		const black = variable(COLORS, "black", "COLOR", figmaColor(0, 0, 0));
		const scrim = variable(
			COLORS,
			"scrim",
			"COLOR",
			figmaColor(255, 0, 0, 0.5),
		);
		const icon: SpecNode = {
			type: "SVG",
			id: "f0:n90",
			name: "Icon",
			tag: "svg",
			box: { x: 0, y: 0, w: 24, h: 24 },
			flow: "in",
			svg: 0,
		};
		const out = plan(
			[
				rootOf([icon], {
					svgs: [
						'<svg><path fill="rgb(59, 130, 246)"/><path stroke="rgba(0, 0, 0, 0.5)"/><path fill="rgba(255, 0, 0, 0.5)"/></svg>',
					],
				}),
			],
			probeDs([COLORS], [blue, black, scrim]),
		);
		expect(out.ds.svgColorBindings).toEqual({
			"#3b82f6ff": blue.id,
			"#00000080": black.id,
		});
		expect(out.tokens.coverage.color).toMatchObject({ values: 3, bound: 2 });
	});

	it("pins every non-default chosen mode on the roots (explicitModes)", () => {
		const theme = collection("C:theme", "Theme", ["Light", "Dark"]);
		const plain = collection("C:p", "Size", ["Mode 1"]);
		const out = plan([rootOf([])], probeDs([theme, plain], []), {
			colorScheme: "dark",
		});
		expect(out.ds.explicitModes).toEqual([
			{ collectionId: "C:theme", modeId: "C:theme:m1" },
		]);
		expect(out.tokens.modesUsed[0]).toEqual({
			collection: "Theme",
			mode: "Dark",
			reason: "colorScheme",
		});
	});

	it("library note names unchecked libraries (≤ 2 names + '+N more'); empty files get the no-variables note", () => {
		const libs = [
			{ libraryName: "Altitude", collectionName: "Color", key: "k1" },
			{ libraryName: "Altitude", collectionName: "Space", key: "k2" },
			{ libraryName: "Brand", collectionName: "Color", key: "k3" },
			{ libraryName: "Icons", collectionName: "Color", key: "k4" },
		];
		const out = plan([rootOf([])], probeDs([], [], { libraries: libs }));
		expect(out.tokens.note).toBe(
			"This file uses variables from Altitude, Brand (+1 more), which weren't checked. Re-run with designSystem.sources: ['local','library'] to bind them (this adds references to those variables in the file).",
		);
		expect(out.tokens.libraries).toEqual({
			available: libs.map((l) => ({
				library: l.libraryName,
				collection: l.collectionName,
			})),
			checked: false,
		});
		const dry = plan([rootOf([])], probeDs([], [], { libraries: libs }), {
			dryRun: true,
			ds: { sources: ["local", "library"] },
		});
		expect(dry.tokens.note).toContain("allowLibraryImport");
		const imported = plan(
			[rootOf([])],
			probeDs([], [], {
				libraries: libs,
				libraryImported: 12,
				libraryFailed: 1,
			}),
			{
				ds: { sources: ["local", "library"] },
			},
		);
		expect(imported.tokens.libraries).toMatchObject({
			checked: true,
			imported: 12,
			failed: 1,
		});
		expect(imported.tokens.note).toBeUndefined();
		const empty = plan([rootOf([])], probeDs([], []));
		expect(empty.tokens.note).toBe(
			"This file has no variables or styles, so nothing was bound. Add your design system library to the file to match against it.",
		);
		expect(plan([rootOf([])], undefined).tokens.note).toContain(
			"no variables or styles",
		);
	});

	it("normalizeTokenName: strip --, split camelCase, lowercase, split on -_/. and spaces", () => {
		expect(normalizeTokenName("--color-bgSurface")).toBe("color/bg/surface");
		expect(normalizeTokenName("Color/BG Surface")).toBe("color/bg/surface");
		expect(normalizeTokenName("space.4")).toBe("space/4");
		expect(normalizeTokenName("--font_size--lg")).toBe("font/size/lg");
		expect(normalizeTokenName("HTMLColor")).toBe("html/color");
	});

	it("the pipeline stage skips mode off and reports the hint source", () => {
		const stage = createDesignSystemStage();
		const frames = [rootOf([])];
		const fontPlan = planFontsForFrames(frames, FONTS, {
			fontMap: [],
			fontFallback: "Inter",
		});
		const base = {
			designSystem: dsOptions(),
			colorScheme: "light" as const,
			dryRun: false,
		};
		const probe = { ds: probeDs([], []) } as never;
		const warnings = new WarningCollector();
		expect(
			stage.plan(frames, probe, {
				req: { ...base, designSystem: dsOptions({ mode: "off" }) } as never,
				fontPlan,
				warnings,
			}),
		).toEqual({});
		const out = stage.plan(frames, probe, {
			req: base as never,
			fontPlan,
			warnings,
			hintSource: "page-matcher",
		});
		expect(out.tokens?.hintSource).toBe("page-matcher");
	});
});
