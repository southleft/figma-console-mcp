/**
 * Design-system snapping (spec §10): binds the imported frames' colors, spacing, radii, strokes,
 * typography, shadows, opacity and (optionally) sizes to the probed file's variables, text styles
 * and effect styles, and reports coverage, unmatched values, code↔Figma drift and ambiguity.
 *
 * Matching respects variable scopes, prefers semantic (alias / composed) variables, uses the CSS
 * custom property that produced each value (cascade or page-matcher hints, verified against the
 * computed value) and the page's palette as hints, and reads every variable in the mode the import
 * pins on its roots (dark when capturing dark). Opacity variables are compared in percent only.
 *
 * Pure (no I/O); Worker-safe. Mutates the frames only in "bind" mode (node.bind, run.bind and the
 * alpha of paints bound to semi-transparent variables); "report" computes the same matches for the
 * coverage numbers and leaves the frames alone.
 */

import { composedAlpha } from "../tokens/composed-value.js";
import { deltaESrgb, toHex } from "./color.js";
import {
	parseColor,
	parseFontFamilyList,
	parseFontWeight,
} from "./css-values.js";
import {
	type FontPlan,
	familyKey,
	fontKey,
	runFontVia,
	textStyleEligible,
} from "./fonts.js";
import type { DsPlan } from "./plan.js";
import type {
	BindSpec,
	EffectSpec,
	FrameSpec,
	FrameSpecRoot,
	ImportHtmlTokensResult,
	ImportRequest,
	PaintSpec,
	ProbeCollection,
	ProbeDesignSystem,
	ProbeResult,
	ProbeVariable,
	ProbeVariableValue,
	RawPalette,
	ResolvedDesignSystem,
	RGBA,
	RunBindSpec,
	SpecNode,
	StrokeSpec,
	TextRun,
	TextSpec,
	TokenBucket,
} from "./types.js";
import type { WarningCollector } from "./warnings.js";

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

/**
 * Node opacity variables are percent (CSS 0.5 ↔ 50), the unit Figma uses for composed-color
 * opacity. Live VERIFY (spec §10.2): if Figma's node opacity binding turns out to be 0–1, this is
 * the one constant to change.
 */
export const OPACITY_VARIABLE_SCALE = 100;
/** Percent points within which an opacity variable is a nearest match. */
const OPACITY_TOLERANCE = 0.5;
/** Hint verification tolerance for lengths (spec §10.4). */
const HINT_LENGTH_TOLERANCE = 0.5;
/** Alias chains deeper than this resolve to null (spec §10.1). */
const ALIAS_DEPTH_MAX = 10;
const TEXT_STYLE_SIZE_TOLERANCE = 0.5;
const TEXT_STYLE_LETTER_SPACING_TOLERANCE = 0.1;
const EFFECT_LENGTH_TOLERANCE = 0.5;
const EFFECT_ALPHA_TOLERANCE = 0.02;
const COLOR_ALPHA_TOLERANCE = 0.01;
const UNMATCHED_PER_KIND = 25;
const UNMATCHED_TOTAL = 60;
const DRIFT_MAX = 25;
const AMBIGUOUS_MAX = 15;
const LIBRARIES_LISTED = 10;
const MODES_LISTED = 20;
const EXAMPLES_MAX = 3;
const PALETTE_ENTRIES_MAX = 3000;

const BUCKETS: readonly TokenBucket[] = [
	"color",
	"spacing",
	"radius",
	"effect",
	"typography",
	"strokeWidth",
	"size",
	"opacity",
];

// ---------------------------------------------------------------------------------------------
// Catalog (spec §10.1)
// ---------------------------------------------------------------------------------------------

export type DsValue = RGBA | number | string | boolean | null;

export interface DsVariable {
	id: string;
	key: string;
	name: string;
	collectionId: string;
	collectionName: string;
	type: "COLOR" | "FLOAT" | "STRING";
	scopes: string[];
	web?: string;
	remote: boolean;
	/** First alias hop (or the composed color's alias part): a semantic token. */
	aliasOf?: string;
	/** Resolved in the chosen mode; null when unresolvable (cycle, library part not imported). */
	value: RGBA | number | string | null;
	/** "Collection/name", for results and alphabetical tie-breaks. */
	label: string;
}

export interface ModeChoice {
	collectionId: string;
	collection: string;
	modeId: string;
	mode: string;
	reason: "default" | "colorScheme" | "explicit";
	isDefault: boolean;
}

export interface DsTextStyle {
	id: string;
	name: string;
	fontName: { family: string; style: string };
	fontSize: number;
	lineHeight: { unit: "AUTO" } | { unit: "PIXELS" | "PERCENT"; value: number };
	letterSpacing: { unit: "PIXELS" | "PERCENT"; value: number };
	textCase: string;
	textDecoration: string;
	/** Paragraph settings the style also applies (probe); absent → not read, treated as defaults. */
	paragraph?: {
		paragraphIndent?: number;
		paragraphSpacing?: number;
		listSpacing?: number;
		leadingTrim?: string;
		textWrapStyle?: string;
		hangingList?: boolean;
		hangingPunctuation?: boolean;
	};
}

export interface DsEffectStyle {
	id: string;
	name: string;
	/** Visible effects only, in the style's order. */
	effects: ProbeDesignSystem["effectStyles"][number]["effects"];
}

export interface DsCatalog {
	variables: DsVariable[];
	modes: ModeChoice[];
	textStyles: DsTextStyle[];
	effectStyles: DsEffectStyle[];
}

/**
 * Mode per collection (spec §10.1): an explicit designSystem.modes entry (names compared
 * case-insensitively; unknown names → MODE_NOT_FOUND), else the colorScheme's mode (dark: first
 * mode named like dark/night/dim; light: light/day/default), else the collection default.
 */
export function chooseModes(
	collections: readonly ProbeCollection[],
	o: {
		explicit: ReadonlyArray<{ collection: string; mode: string }>;
		colorScheme: "light" | "dark";
	},
	warnings?: WarningCollector,
): ModeChoice[] {
	const lc = (s: string) => s.trim().toLowerCase();
	const explicit = new Map<string, string>();
	for (const e of o.explicit) {
		const col = collections.find((c) => lc(c.name) === lc(e.collection));
		const mode = col?.modes.find((m) => lc(m.name) === lc(e.mode));
		if (!col || !mode) {
			warnings?.add(
				"MODE_NOT_FOUND",
				"A designSystem.modes entry names a collection or mode this file doesn't have; that collection's mode was picked automatically.",
				{ example: `${e.collection}/${e.mode}` },
			);
			continue;
		}
		explicit.set(col.id, mode.modeId);
	}
	const schemeRe =
		o.colorScheme === "dark" ? /dark|night|dim/i : /light|day|default/i;
	return collections.map((c) => {
		const def = c.modes.find((m) => m.modeId === c.defaultModeId) ?? c.modes[0];
		const pick = (modeId: string, reason: ModeChoice["reason"]): ModeChoice => {
			const m = c.modes.find((x) => x.modeId === modeId);
			return {
				collectionId: c.id,
				collection: c.name,
				modeId,
				mode: m?.name ?? modeId,
				reason,
				isDefault: modeId === c.defaultModeId,
			};
		};
		const ex = explicit.get(c.id);
		if (ex) return pick(ex, "explicit");
		const scheme = c.modes.find((m) => schemeRe.test(m.name));
		if (scheme) return pick(scheme.modeId, "colorScheme");
		return pick(def?.modeId ?? c.defaultModeId, "default");
	});
}

function isRgbaObject(
	v: unknown,
): v is { r: number; g: number; b: number; a: number } {
	return (
		!!v &&
		typeof v === "object" &&
		"r" in v &&
		"g" in v &&
		"b" in v &&
		typeof (v as { r: unknown }).r === "number"
	);
}

function aliasId(v: unknown): string | null {
	return !!v &&
		typeof v === "object" &&
		"alias" in v &&
		typeof (v as { alias: unknown }).alias === "string"
		? (v as { alias: string }).alias
		: null;
}

/**
 * Each variable's value in its collection's chosen mode (spec §10.1). Aliases are followed into
 * the target collection's chosen mode (the import pins every chosen mode on its roots), up to
 * ALIAS_DEPTH_MAX hops; a cycle or a missing target (a library variable that wasn't imported)
 * resolves to null. Composed colors resolve both parts and apply Figma's alpha rule
 * (composedAlpha, shared with the token exporter).
 */
export function resolveVariableValues(
	variables: readonly ProbeVariable[],
	collections: readonly ProbeCollection[],
	modes: readonly ModeChoice[],
): Map<string, { value: DsValue; aliasOf?: string }> {
	const byId = new Map(variables.map((v) => [v.id, v]));
	const colById = new Map(collections.map((c) => [c.id, c]));
	const chosen = new Map(modes.map((m) => [m.collectionId, m.modeId]));
	const modeOf = (v: ProbeVariable): string | undefined => {
		const want = chosen.get(v.collectionId);
		if (want && v.values[want] !== undefined) return want;
		const def = colById.get(v.collectionId)?.defaultModeId;
		if (def && v.values[def] !== undefined) return def;
		return Object.keys(v.values)[0];
	};
	const resolveId = (
		id: string,
		depth: number,
		seen: ReadonlySet<string>,
	): DsValue => {
		if (depth > ALIAS_DEPTH_MAX || seen.has(id)) return null;
		const v = byId.get(id);
		if (!v) return null;
		const m = modeOf(v);
		if (m === undefined) return null;
		const next = new Set(seen);
		next.add(id);
		return resolveRaw(v.values[m] ?? null, depth, next);
	};
	const resolveRaw = (
		raw: ProbeVariableValue,
		depth: number,
		seen: ReadonlySet<string>,
	): DsValue => {
		if (raw === null || raw === undefined) return null;
		if (typeof raw !== "object") return raw;
		const a = aliasId(raw);
		if (a) return resolveId(a, depth + 1, seen);
		if ("composed" in raw) {
			const color = resolveRaw(
				raw.composed.color as ProbeVariableValue,
				depth + 1,
				seen,
			);
			const opacity = resolveRaw(
				raw.composed.opacity as ProbeVariableValue,
				depth + 1,
				seen,
			);
			if (!isRgbaObject(color) || typeof opacity !== "number") return null;
			if (!Number.isFinite(opacity)) return null;
			return {
				r: color.r,
				g: color.g,
				b: color.b,
				a: composedAlpha(color.a, opacity),
			};
		}
		if (isRgbaObject(raw))
			return { r: raw.r, g: raw.g, b: raw.b, a: raw.a ?? 1 };
		return null;
	};
	const out = new Map<string, { value: DsValue; aliasOf?: string }>();
	for (const v of variables) {
		const m = modeOf(v);
		const raw = m === undefined ? null : (v.values[m] ?? null);
		let aliasOf: string | undefined;
		const direct = aliasId(raw);
		if (direct) aliasOf = direct;
		else if (raw && typeof raw === "object" && "composed" in raw)
			aliasOf =
				aliasId(raw.composed.color) ??
				aliasId(raw.composed.opacity) ??
				undefined;
		const value = resolveId(v.id, 0, new Set());
		out.set(v.id, aliasOf ? { value, aliasOf } : { value });
	}
	return out;
}

/** Catalog from the probe: resolved values, matchable variables, styles. */
export function buildCatalog(
	ds: ProbeDesignSystem | undefined,
	o: {
		explicitModes: ReadonlyArray<{ collection: string; mode: string }>;
		colorScheme: "light" | "dark";
		warnings?: WarningCollector;
	},
): DsCatalog {
	if (!ds)
		return { variables: [], modes: [], textStyles: [], effectStyles: [] };
	const modes = chooseModes(
		ds.collections,
		{ explicit: o.explicitModes, colorScheme: o.colorScheme },
		o.warnings,
	);
	const resolved = resolveVariableValues(ds.variables, ds.collections, modes);
	const colName = new Map(ds.collections.map((c) => [c.id, c.name]));
	const variables: DsVariable[] = [];
	for (const v of ds.variables) {
		if (v.type !== "COLOR" && v.type !== "FLOAT" && v.type !== "STRING")
			continue;
		// Hidden from every picker, or hidden from publishing in a library: never a binding target.
		if (!v.scopes.length) continue;
		if (v.remote && v.hidden) continue;
		const r = resolved.get(v.id);
		const raw = r?.value ?? null;
		let value: DsVariable["value"] = null;
		if (v.type === "COLOR" && isRgbaObject(raw)) value = raw;
		else if (v.type === "FLOAT" && typeof raw === "number") value = raw;
		else if (v.type === "STRING" && typeof raw === "string") value = raw;
		const collectionName = colName.get(v.collectionId) ?? "";
		const dv: DsVariable = {
			id: v.id,
			key: v.key,
			name: v.name,
			collectionId: v.collectionId,
			collectionName,
			type: v.type,
			scopes: v.scopes,
			remote: v.remote,
			value,
			label: collectionName ? `${collectionName}/${v.name}` : v.name,
		};
		if (v.web) dv.web = v.web;
		if (r?.aliasOf) dv.aliasOf = r.aliasOf;
		variables.push(dv);
	}
	return {
		variables,
		modes,
		textStyles: ds.textStyles
			.filter((s) => s?.fontName && typeof s.fontSize === "number")
			.map((s) => ({
				id: s.id,
				name: s.name,
				fontName: { ...s.fontName },
				fontSize: s.fontSize,
				lineHeight: s.lineHeight,
				letterSpacing: s.letterSpacing,
				textCase: s.textCase,
				textDecoration: s.textDecoration,
				...(s.paragraph ? { paragraph: { ...s.paragraph } } : {}),
			})),
		effectStyles: ds.effectStyles.map((s) => ({
			id: s.id,
			name: s.name,
			effects: s.effects.filter((e) => e.visible !== false),
		})),
	};
}

// ---------------------------------------------------------------------------------------------
// Names (spec §10.3)
// ---------------------------------------------------------------------------------------------

/**
 * `--color-bgSurface` / `Color/BG Surface` → `color/bg/surface`: strip a leading `--`, split
 * camelCase, lowercase, split on `[-_/. ]+`, drop empty parts, join with `/`.
 */
export function normalizeTokenName(s: string): string {
	return s
		.replace(/^--/, "")
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
		.toLowerCase()
		.split(/[-_/. ]+/)
		.filter(Boolean)
		.join("/");
}

/** `var(--x)`, `var(--x, fallback)` or `--x` → `--x`; anything else → null. */
function cssVarOfWeb(web: string): string | null {
	const w = web.trim();
	const m = /^var\(\s*(--[^,\s)]+)/.exec(w);
	if (m) return m[1] as string;
	return w.startsWith("--") ? w : null;
}

interface NameIndex {
	web: Map<string, DsVariable[]>;
	full: Map<string, DsVariable[]>;
	suffix: Map<string, DsVariable[]>;
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
	const list = m.get(k);
	if (list) {
		if (!list.includes(v)) list.push(v);
	} else m.set(k, [v]);
}

function buildNameIndex(vars: readonly DsVariable[]): NameIndex {
	const idx: NameIndex = { web: new Map(), full: new Map(), suffix: new Map() };
	for (const v of vars) {
		if (v.web) {
			const css = cssVarOfWeb(v.web);
			if (css) push(idx.web, css, v);
		}
		const names = [normalizeTokenName(v.name)];
		if (v.collectionName)
			names.push(normalizeTokenName(`${v.collectionName}/${v.name}`));
		for (const n of names) {
			if (!n) continue;
			push(idx.full, n, v);
			const parts = n.split("/");
			for (let k = 1; k < parts.length; k++)
				push(idx.suffix, parts.slice(k).join("/"), v);
		}
	}
	return idx;
}

/**
 * Variables a CSS custom property name maps to (spec §10.3): 100 for the WEB code syntax or an
 * equal normalized name, 60 when one is a path suffix of the other ("bg/surface" vs
 * "color/bg/surface").
 */
function namedVariables(idx: NameIndex, cssVar: string): Map<string, number> {
	const out = new Map<string, number>();
	const set = (v: DsVariable, s: number) => {
		if ((out.get(v.id) ?? 0) < s) out.set(v.id, s);
	};
	for (const v of idx.web.get(cssVar) ?? []) set(v, 100);
	const n = normalizeTokenName(cssVar);
	if (!n) return out;
	for (const v of idx.full.get(n) ?? []) set(v, 100);
	for (const v of idx.suffix.get(n) ?? []) set(v, 60);
	const parts = n.split("/");
	for (let k = 1; k < parts.length; k++)
		for (const v of idx.full.get(parts.slice(k).join("/")) ?? []) set(v, 60);
	return out;
}

// ---------------------------------------------------------------------------------------------
// Usages and scopes (spec §10.2)
// ---------------------------------------------------------------------------------------------

export type Usage =
	| "frameFill"
	| "shapeFill"
	| "textFill"
	| "stroke"
	| "effectColor"
	| "effectFloat"
	| "gap"
	| "padding"
	| "radius"
	| "strokeWeight"
	| "size"
	| "opacity"
	| "fontSize"
	| "lineHeight"
	| "letterSpacing"
	| "fontFamily"
	| "fontStyle"
	| "fontWeight";

const USAGE: Readonly<
	Record<
		Usage,
		{
			type: DsVariable["type"];
			specific: string;
			fills?: true;
			affinity?: RegExp;
		}
	>
> = {
	frameFill: {
		type: "COLOR",
		specific: "FRAME_FILL",
		fills: true,
		affinity: /bg|background|surface|canvas|fill/i,
	},
	shapeFill: { type: "COLOR", specific: "SHAPE_FILL", fills: true },
	textFill: {
		type: "COLOR",
		specific: "TEXT_FILL",
		fills: true,
		affinity: /text|fg|foreground|content|on-/i,
	},
	stroke: {
		type: "COLOR",
		specific: "STROKE_COLOR",
		affinity: /border|stroke|outline|divider/i,
	},
	effectColor: { type: "COLOR", specific: "EFFECT_COLOR" },
	effectFloat: { type: "FLOAT", specific: "EFFECT_FLOAT" },
	gap: {
		type: "FLOAT",
		specific: "GAP",
		affinity: /space|spacing|gap|padding|inset/i,
	},
	padding: {
		type: "FLOAT",
		specific: "GAP",
		affinity: /space|spacing|gap|padding|inset/i,
	},
	radius: {
		type: "FLOAT",
		specific: "CORNER_RADIUS",
		affinity: /radius|corner|round/i,
	},
	strokeWeight: { type: "FLOAT", specific: "STROKE_FLOAT" },
	size: { type: "FLOAT", specific: "WIDTH_HEIGHT" },
	opacity: { type: "FLOAT", specific: "OPACITY" },
	fontSize: { type: "FLOAT", specific: "FONT_SIZE" },
	lineHeight: { type: "FLOAT", specific: "LINE_HEIGHT" },
	letterSpacing: { type: "FLOAT", specific: "LETTER_SPACING" },
	fontFamily: { type: "STRING", specific: "FONT_FAMILY" },
	fontStyle: { type: "STRING", specific: "FONT_STYLE" },
	fontWeight: { type: "FLOAT", specific: "FONT_WEIGHT" },
};

/** +3 specific scope, +2 ALL_FILLS (fills only), +1 ALL_SCOPES; -1 = not allowed. */
function scopeScore(v: DsVariable, usage: Usage): number {
	const u = USAGE[usage];
	if (v.type !== u.type) return -1;
	if (v.scopes.includes(u.specific)) return 3;
	if (u.fills && v.scopes.includes("ALL_FILLS")) return 2;
	if (v.scopes.includes("ALL_SCOPES")) return 1;
	return -1;
}

// ---------------------------------------------------------------------------------------------
// Value matching (spec §10.3)
// ---------------------------------------------------------------------------------------------

type Tier = "exact" | "rgb+opacity" | "nearest" | "name";

interface Candidate {
	v: DsVariable;
	tier: Tier;
	distance: number;
}

interface BaseMatch {
	candidates: Candidate[];
	nearest?: { v: DsVariable; distance: number };
}

function byte(v: number): number {
	return Math.round(Math.max(0, Math.min(1, v)) * 255);
}

function sameRgba8(a: RGBA, b: RGBA): boolean {
	return (
		byte(a.r) === byte(b.r) &&
		byte(a.g) === byte(b.g) &&
		byte(a.b) === byte(b.b) &&
		byte(a.a) === byte(b.a)
	);
}

function sameRgb8(a: RGBA, b: RGBA): boolean {
	return (
		byte(a.r) === byte(b.r) &&
		byte(a.g) === byte(b.g) &&
		byte(a.b) === byte(b.b)
	);
}

function dE(a: RGBA, b: RGBA): number {
	return deltaESrgb([a.r, a.g, a.b], [b.r, b.g, b.b]);
}

/**
 * Exact if 8-bit RGBA equal; else ΔE2000 ≤ tolerance. A variable with alpha < 1 needs |Δa| ≤
 * 0.01; an opaque variable matching a translucent CSS color on RGB is tier "rgb+opacity" (the
 * paint keeps the CSS alpha as its opacity).
 */
export function matchColorCandidates(
	value: RGBA,
	vars: readonly DsVariable[],
	tolerance: number,
): BaseMatch {
	const out: BaseMatch = { candidates: [] };
	for (const v of vars) {
		const w = v.value as RGBA;
		const d = dE(value, w);
		const da = Math.abs(value.a - w.a);
		const nearestD = d + da * 100;
		if (!out.nearest || nearestD < out.nearest.distance)
			out.nearest = { v, distance: nearestD };
		if (sameRgba8(value, w)) {
			out.candidates.push({ v, tier: "exact", distance: 0 });
			continue;
		}
		if (byte(w.a) === 255 && byte(value.a) < 255) {
			if (sameRgb8(value, w))
				out.candidates.push({ v, tier: "rgb+opacity", distance: 0 });
			else if (tolerance > 0 && d <= tolerance)
				out.candidates.push({ v, tier: "rgb+opacity", distance: d });
			continue;
		}
		if (da > COLOR_ALPHA_TOLERANCE) continue;
		if (tolerance > 0 && d <= tolerance)
			out.candidates.push({ v, tier: "nearest", distance: d });
	}
	return out;
}

/**
 * A shadow's color carries its own alpha and an effect has no separate opacity, so binding a
 * translucent shadow to an opaque variable would draw it solid: for effect colors only candidates
 * whose alpha matches count (the "rgb+opacity" tier is for paints, which keep the CSS alpha).
 */
function effectColorCandidates(usage: string, m: BaseMatch): BaseMatch {
	if (usage !== "effectColor") return m;
	return {
		...m,
		candidates: m.candidates.filter((c) => c.tier !== "rgb+opacity"),
	};
}

/**
 * |Δ| ≤ 0.01 → exact; ≤ tolerance → nearest. Radius pill rule: a radius ≥ min(w,h)/2 matches a
 * variable ≥ 100 named like full/pill/round/circle/max (exact tier).
 */
export function matchNumberCandidates(
	value: number,
	vars: readonly DsVariable[],
	tolerance: number,
	pill = false,
): BaseMatch {
	const out: BaseMatch = { candidates: [] };
	for (const v of vars) {
		const w = v.value as number;
		const d = Math.abs(w - value);
		if (!out.nearest || d < out.nearest.distance)
			out.nearest = { v, distance: d };
		if (d <= 0.01) out.candidates.push({ v, tier: "exact", distance: 0 });
		else if (pill && w >= 100 && /full|pill|round|circle|max/i.test(v.name))
			out.candidates.push({ v, tier: "exact", distance: 0 });
		else if (tolerance > 0 && d <= tolerance)
			out.candidates.push({ v, tier: "nearest", distance: d });
	}
	return out;
}

function matchStringCandidates(
	value: string,
	vars: readonly DsVariable[],
): BaseMatch {
	const out: BaseMatch = { candidates: [] };
	const want = value.trim().toLowerCase();
	for (const v of vars) {
		const w = String(v.value).trim().toLowerCase();
		if (w === want) out.candidates.push({ v, tier: "exact", distance: 0 });
		else if (!out.nearest) out.nearest = { v, distance: 1 };
	}
	return out;
}

function tierScore(c: Candidate): number {
	switch (c.tier) {
		case "exact":
			return 10;
		case "rgb+opacity":
			return 6 - c.distance;
		case "nearest":
			return 5 - c.distance;
		case "name":
			return 0;
	}
}

// ---------------------------------------------------------------------------------------------
// Hints (spec §10.4) and palettes (§5.3.4)
// ---------------------------------------------------------------------------------------------

type ValueKind =
	| "color"
	| "length"
	| "family"
	| "weight"
	| "string"
	| "percent";

/** px, unitless 0, rem (root font size), em (when the element font size is known). */
export function hintLengthPx(
	value: string,
	o: { rootPx: number; emPx?: number; unitlessEm?: boolean },
): number | null {
	const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+))(px|rem|em)?\s*$/i.exec(value);
	if (!m) return null;
	const n = Number(m[1]);
	if (!Number.isFinite(n)) return null;
	const unit = (m[2] ?? "").toLowerCase();
	if (unit === "px") return n;
	if (unit === "rem") return n * o.rootPx;
	if (unit === "em") return o.emPx === undefined ? null : n * o.emPx;
	if (n === 0) return 0;
	// Unitless line-height is a multiplier of the font size.
	if (o.unitlessEm && o.emPx !== undefined) return n * o.emPx;
	return null;
}

interface ValueCtx {
	rootPx: number;
	emPx?: number;
	/** Run font stack (family verification). */
	fontStack?: readonly string[];
}

/** Does a hint's resolved custom-property value equal the computed value? */
function hintMatchesValue(
	kind: ValueKind,
	resolved: string,
	value: RGBA | number | string,
	ctx: ValueCtx,
	lineHeight = false,
): boolean {
	if (!resolved) return false;
	switch (kind) {
		case "color": {
			const c = parseColor(resolved);
			return !!c && sameRgba8(c, value as RGBA);
		}
		case "length":
		case "percent": {
			const n = hintLengthPx(resolved, {
				rootPx: ctx.rootPx,
				...(ctx.emPx !== undefined ? { emPx: ctx.emPx } : {}),
				unitlessEm: lineHeight,
			});
			const want = kind === "percent" ? (value as number) / 100 : value;
			return (
				n !== null && Math.abs(n - (want as number)) <= HINT_LENGTH_TOLERANCE
			);
		}
		case "family": {
			const fam = parseFontFamilyList(resolved)[0];
			const first = ctx.fontStack?.[0];
			return !!fam && !!first && familyKey(fam) === familyKey(first);
		}
		case "weight":
			return parseFontWeight(resolved) === value;
		case "string":
			return resolved.trim().toLowerCase() === String(value).toLowerCase();
	}
}

interface PaletteIndex {
	colors: Map<string, string[]>;
	lengths: Map<string, string[]>;
}

function lengthKey(n: number): string {
	return (Math.round(n * 100) / 100).toFixed(2);
}

function colorKey(c: RGBA): string {
	return `${byte(c.r)},${byte(c.g)},${byte(c.b)},${byte(c.a)}`;
}

/** Effective palette per scope (root ← … ← scope), indexed by parsed value; built lazily. */
class Palettes {
	private readonly cache = new Map<number, PaletteIndex>();
	constructor(
		private readonly palette: RawPalette,
		private readonly rootPx: number,
	) {}

	private entries(scope: number, depth: number): Map<string, string> {
		// Captures from older collectors (and hand-written fixtures) may carry no palette.
		const root = this.palette?.root ?? [];
		if (scope < 0 || depth > 50) return new Map(root);
		const s = this.palette?.scopes?.[scope];
		if (!s) return new Map(root);
		const base = this.entries(s.up ?? -1, depth + 1);
		for (const [k, v] of s.vars) base.set(k, v);
		return base;
	}

	index(scope: number | undefined): PaletteIndex {
		const key = scope ?? -1;
		let idx = this.cache.get(key);
		if (idx) return idx;
		idx = { colors: new Map(), lengths: new Map() };
		let n = 0;
		for (const [name, value] of this.entries(key, 0)) {
			if (n++ >= PALETTE_ENTRIES_MAX) break;
			const c = parseColor(value);
			if (c) {
				push(idx.colors, colorKey(c), name);
				continue;
			}
			const len = hintLengthPx(value, { rootPx: this.rootPx });
			if (len !== null) push(idx.lengths, lengthKey(len), name);
		}
		this.cache.set(key, idx);
		return idx;
	}
}

// ---------------------------------------------------------------------------------------------
// Text and effect styles (spec §10.3)
// ---------------------------------------------------------------------------------------------

function styleLineHeightPx(s: DsTextStyle): number | "AUTO" {
	if (s.lineHeight.unit === "AUTO") return "AUTO";
	if (s.lineHeight.unit === "PERCENT")
		return (s.lineHeight.value / 100) * s.fontSize;
	return s.lineHeight.value;
}

function styleLetterSpacingPx(s: DsTextStyle): number {
	return s.letterSpacing.unit === "PERCENT"
		? (s.letterSpacing.value / 100) * s.fontSize
		: s.letterSpacing.value;
}

/** A run's typography equals the style's (spec §10.3 text styles). */
export function textStyleMatches(run: TextRun, s: DsTextStyle): boolean {
	const f = run.font;
	if (!f) return false;
	if (
		f.family.toLowerCase() !== s.fontName.family.toLowerCase() ||
		f.style.toLowerCase() !== s.fontName.style.toLowerCase()
	)
		return false;
	if (Math.abs(run.size - s.fontSize) > TEXT_STYLE_SIZE_TOLERANCE) return false;
	const lh = styleLineHeightPx(s);
	if (run.lineHeight.unit === "AUTO") {
		if (lh !== "AUTO") return false;
	} else if (
		lh === "AUTO" ||
		Math.abs(run.lineHeight.value - lh) > TEXT_STYLE_SIZE_TOLERANCE
	)
		return false;
	if (
		Math.abs(run.letterSpacing - styleLetterSpacingPx(s)) >
		TEXT_STYLE_LETTER_SPACING_TOLERANCE
	)
		return false;
	if ((run.textCase || "ORIGINAL") !== (s.textCase || "ORIGINAL")) return false;
	if ((run.decoration || "NONE") !== (s.textDecoration || "NONE")) return false;
	return true;
}

/**
 * Applying a text style also replaces the range's paragraph settings (TextStyle: paragraph
 * indent and spacing, list spacing, leading trim, wrap style, hanging list/punctuation). A style
 * fits a text node only when those equal what the import sets, so binding it never moves the
 * text: no leading trim, the node's own indent, its list spacing (native lists of several items),
 * no paragraph spacing between its lines, default wrapping and no hanging list or punctuation.
 */
export function textStyleFitsNode(
	s: DsTextStyle,
	t: Pick<TextSpec, "characters" | "paragraphIndent" | "list">,
): boolean {
	const p = s.paragraph ?? {};
	if (p.leadingTrim !== undefined && p.leadingTrim !== "NONE") return false;
	if (Math.abs((p.paragraphIndent ?? 0) - (t.paragraphIndent ?? 0)) > 0.5)
		return false;
	if (p.hangingPunctuation === true) return false;
	if (p.textWrapStyle !== undefined && p.textWrapStyle !== "AUTO") return false;
	if (t.characters.includes("\n") && Math.abs(p.paragraphSpacing ?? 0) > 0.5)
		return false;
	if (t.list) {
		if (p.hangingList === true) return false;
		if (
			t.list.ranges.length > 1 &&
			Math.abs((p.listSpacing ?? 0) - (t.list.spacing ?? 0)) > 0.5
		)
			return false;
	}
	return true;
}

/**
 * A text style has no decoration style, color, thickness, offset or skip-ink: a run that sets any
 * of them (a dotted or colored underline) keeps its own typography instead of the style.
 */
export function decorationDetailsDefault(run: TextRun): boolean {
	if ((run.decoration || "NONE") === "NONE") return true;
	if (run.decorationStyle && run.decorationStyle !== "SOLID") return false;
	if (run.decorationColor) return false;
	if (typeof run.decorationThickness === "number") return false;
	if (run.decorationOffset && run.decorationOffset.unit !== "AUTO") return false;
	if (run.decorationSkipInk === false) return false;
	return true;
}

/** Same number and order of effects; each within ±0.5 and ΔE ≤ tolerance, |Δa| ≤ 0.02. */
export function effectStyleMatches(
	effects: readonly EffectSpec[],
	s: DsEffectStyle,
	colorTolerance: number,
): boolean {
	if (effects.length !== s.effects.length || !effects.length) return false;
	for (let i = 0; i < effects.length; i++) {
		const a = effects[i] as EffectSpec;
		const b = s.effects[i] as DsEffectStyle["effects"][number];
		if (a.type !== b.type) return false;
		if (Math.abs(a.radius - b.radius) > EFFECT_LENGTH_TOLERANCE) return false;
		if (a.type === "DROP_SHADOW" || a.type === "INNER_SHADOW") {
			const off = b.offset ?? { x: 0, y: 0 };
			if (
				Math.abs(a.offset.x - off.x) > EFFECT_LENGTH_TOLERANCE ||
				Math.abs(a.offset.y - off.y) > EFFECT_LENGTH_TOLERANCE ||
				Math.abs(a.spread - (b.spread ?? 0)) > EFFECT_LENGTH_TOLERANCE
			)
				return false;
			if (!b.color) return false;
			const bc: RGBA = { ...b.color, a: b.color.a ?? 1 };
			if (Math.abs(a.color.a - bc.a) > EFFECT_ALPHA_TOLERANCE) return false;
			if (!sameRgb8(a.color, bc) && dE(a.color, bc) > colorTolerance)
				return false;
		}
	}
	return true;
}

// ---------------------------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------------------------

export interface DsMatchOptions {
	designSystem: ResolvedDesignSystem;
	colorScheme: "light" | "dark";
	dryRun: boolean;
	fontPlan: FontPlan;
	hintSource: ImportHtmlTokensResult["hintSource"];
	warnings?: WarningCollector;
}

interface Choice {
	v: DsVariable;
	tier: Tier;
}

/** Stand-in "variable" for parts matched by a text or effect style (coverage only). */
const STYLE_PSEUDO_VAR: DsVariable = {
	id: "",
	key: "",
	name: "",
	collectionId: "",
	collectionName: "",
	type: "STRING",
	scopes: [],
	remote: false,
	value: null,
	label: "",
};

interface UnmatchedAgg {
	kind: string;
	value: string;
	count: number;
	nearest?: { token: string; distance: number };
	examples: string[];
}

function fmtNumber(n: number): string {
	const r = Math.round(n * 100) / 100;
	return Object.is(r, -0) ? "0" : String(r);
}

function fmtValue(v: DsVariable["value"]): string {
	if (v === null) return "";
	if (typeof v === "object") return toHex(v);
	return typeof v === "number" ? fmtNumber(v) : String(v).slice(0, 80);
}

function fmtEffect(e: EffectSpec): string {
	if (e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW")
		return `${e.type === "INNER_SHADOW" ? "inset " : ""}${fmtNumber(e.offset.x)} ${fmtNumber(e.offset.y)} ${fmtNumber(e.radius)} ${fmtNumber(e.spread)} ${toHex(e.color)}`;
	return `${e.type === "LAYER_BLUR" ? "blur" : "backdrop-blur"} ${fmtNumber(e.radius)}`;
}

/** The binding target and what to report, for one value of one node. */
interface ValueReq {
	usage: Usage;
	bucket: TokenBucket;
	kind: ValueKind;
	value: RGBA | number | string;
	/** Display for unmatched / drift / ambiguous. */
	display: string;
	hint?: [string, string];
	palette?: number;
	ctx: ValueCtx;
	pill?: boolean;
	/** Layer name for examples. */
	layer: string;
	/** Count this value in coverage (false: a sub-value of a per-node unit). */
	counted: boolean;
	/**
	 * List it in tokens.unmatched when nothing matches. Default: when counted. Radius and stroke
	 * sides are worth listing on their own; effect and typography parts are summarized per node.
	 */
	listUnmatched?: boolean;
}

/** Coverage accounting for one (node, field) unit. */
interface Unit {
	bucket: TokenBucket;
	parts: Array<Choice | null>;
	/** Unit-level unmatched entry when some part didn't match. */
	unmatched?: { kind: string; value: string; layer: string };
}

class Planner {
	readonly cat: DsCatalog;
	readonly names: NameIndex;
	private readonly byUsage = new Map<Usage, DsVariable[]>();
	private readonly baseCache = new Map<string, BaseMatch>();
	readonly coverage: ImportHtmlTokensResult["coverage"];
	private readonly unmatched = new Map<string, UnmatchedAgg>();
	private readonly drift = new Map<
		string,
		ImportHtmlTokensResult["drift"][number]
	>();
	private readonly ambiguous = new Map<
		string,
		ImportHtmlTokensResult["ambiguous"][number]
	>();
	readonly svgColorBindings: Record<string, string> = {};
	textStylesMatched = 0;
	effectStylesMatched = 0;
	private palettes: Palettes | null = null;

	private readonly byId: Map<string, DsVariable>;

	constructor(
		cat: DsCatalog,
		readonly o: DsMatchOptions,
	) {
		this.cat = cat;
		this.byId = new Map(cat.variables.map((v) => [v.id, v]));
		this.names = buildNameIndex(cat.variables);
		this.coverage = Object.fromEntries(
			BUCKETS.map((b) => [
				b,
				{ values: 0, bound: 0, exact: 0, nearest: 0, unmatched: 0 },
			]),
		) as ImportHtmlTokensResult["coverage"];
	}

	get bind(): boolean {
		return this.o.designSystem.mode === "bind";
	}

	setFrame(f: FrameSpecRoot): void {
		this.palettes = f.dsContext
			? new Palettes(f.dsContext.palette, f.dsContext.rootFontPx || 16)
			: null;
	}

	rootPx(f: FrameSpecRoot): number {
		return f.dsContext?.rootFontPx || 16;
	}

	private vars(usage: Usage): DsVariable[] {
		let list = this.byUsage.get(usage);
		if (!list) {
			list = this.cat.variables.filter(
				(v) => v.value !== null && scopeScore(v, usage) >= 0,
			);
			this.byUsage.set(usage, list);
		}
		return list;
	}

	private base(r: ValueReq): BaseMatch {
		const ds = this.o.designSystem;
		const valueKey =
			r.kind === "color"
				? colorKey(r.value as RGBA)
				: typeof r.value === "number"
					? lengthKey(r.value)
					: String(r.value).toLowerCase();
		const key = `${r.usage}|${valueKey}|${r.pill ? 1 : 0}`;
		let m = this.baseCache.get(key);
		if (m) return m;
		const vars = this.vars(r.usage);
		if (r.kind === "color")
			m = effectColorCandidates(
				r.usage,
				matchColorCandidates(r.value as RGBA, vars, ds.colorTolerance),
			);
		else if (r.kind === "family" || r.kind === "string")
			m = matchStringCandidates(String(r.value), vars);
		else if (r.kind === "percent")
			m = matchNumberCandidates(r.value as number, vars, OPACITY_TOLERANCE);
		else if (r.kind === "weight")
			m = matchNumberCandidates(r.value as number, vars, 0);
		else
			m = matchNumberCandidates(
				r.value as number,
				vars,
				ds.lengthTolerance,
				r.pill,
			);
		this.baseCache.set(key, m);
		return m;
	}

	/** One variable against one value, with the usage's tolerance (scopes ignored). */
	private valueMatches(v: DsVariable, r: ValueReq): boolean {
		const ds = this.o.designSystem;
		const one = [v];
		if (r.kind === "color")
			return (
				effectColorCandidates(
					r.usage,
					matchColorCandidates(r.value as RGBA, one, ds.colorTolerance),
				).candidates.length > 0
			);
		if (r.kind === "family" || r.kind === "string")
			return matchStringCandidates(String(r.value), one).candidates.length > 0;
		const tol =
			r.kind === "percent"
				? OPACITY_TOLERANCE
				: r.kind === "weight"
					? 0
					: ds.lengthTolerance;
		return (
			matchNumberCandidates(r.value as number, one, tol, r.pill).candidates
				.length > 0
		);
	}

	private paletteName(r: ValueReq): string | null {
		if (!this.palettes || r.palette === undefined) return null;
		const idx = this.palettes.index(r.palette);
		let names: string[] | undefined;
		if (r.kind === "color") names = idx.colors.get(colorKey(r.value as RGBA));
		else if (r.kind === "length")
			names = idx.lengths.get(lengthKey(r.value as number));
		return names && names.length === 1 ? (names[0] as string) : null;
	}

	/** Picks the variable for one value (or null) and records drift / ambiguity / unmatched. */
	match(r: ValueReq): Choice | null {
		const ds = this.o.designSystem;
		const base = this.base(r);
		const hint =
			r.hint &&
			hintMatchesValue(
				r.kind,
				r.hint[1],
				r.value,
				r.ctx,
				r.usage === "lineHeight",
			)
				? r.hint[0]
				: null;
		const named = hint ? namedVariables(this.names, hint) : null;
		const palName = this.paletteName(r);
		const palNamed = palName ? namedVariables(this.names, palName) : null;
		const scored = base.candidates.map((c) => {
			let s = scopeScore(c.v, r.usage) + tierScore(c);
			if (c.v.aliasOf) s += 2;
			const aff = USAGE[r.usage].affinity;
			if (aff?.test(c.v.name)) s += 1;
			const h = named?.get(c.v.id);
			if (h) s += h;
			if (palNamed?.has(c.v.id)) s += 20;
			return { c, s };
		});
		scored.sort((a, b) => b.s - a.s || a.c.v.label.localeCompare(b.c.v.label));
		let choice: Choice | null = scored[0]
			? { v: scored[0].c.v, tier: scored[0].c.tier }
			: null;
		// A verified hint names a variable whose value doesn't match: drift (spec §10.4). The value
		// is compared whatever the variable's scopes, so a scope mismatch is never reported as drift.
		if (hint && named && named.size) {
			const typed = [...named.entries()]
				.map(([id, s]) => ({ v: this.byId.get(id), s }))
				.filter(
					(x): x is { v: DsVariable; s: number } =>
						!!x.v && x.v.type === USAGE[r.usage].type && x.v.value !== null,
				);
			if (typed.length && !typed.some((x) => this.valueMatches(x.v, r))) {
				const target = typed.sort(
					(a, b) => b.s - a.s || a.v.label.localeCompare(b.v.label),
				)[0];
				if (target) {
					const k = `${hint}|${target.v.id}|${r.display}`;
					const d = this.drift.get(k) ?? {
						cssVar: hint,
						cssValue: r.hint?.[1].slice(0, 80) ?? r.display,
						token: target.v.label,
						tokenValue: fmtValue(target.v.value),
						count: 0,
					};
					d.count++;
					this.drift.set(k, d);
					if (ds.bindOnNameMatch && scopeScore(target.v, r.usage) >= 0)
						choice = { v: target.v, tier: "name" };
				}
			}
		}
		if (
			choice &&
			choice.tier !== "name" &&
			scored.length > 1 &&
			Math.abs((scored[0]?.s ?? 0) - (scored[1]?.s ?? 0)) < 1e-9
		) {
			const k = `${r.display}|${choice.v.id}`;
			const a = this.ambiguous.get(k) ?? {
				value: r.display,
				chosen: choice.v.label,
				alternatives: scored
					.slice(1)
					.filter((x) => Math.abs(x.s - (scored[0]?.s ?? 0)) < 1e-9)
					.slice(0, 3)
					.map((x) => x.c.v.label),
				count: 0,
			};
			a.count++;
			this.ambiguous.set(k, a);
		}
		if (!choice && (r.listUnmatched ?? r.counted))
			this.addUnmatched(r.bucket, r.display, r.layer, base.nearest);
		return choice;
	}

	/** Several text / effect styles fit equally well: the first is applied, all are reported. */
	addAmbiguousStyle(
		value: string,
		chosen: string,
		alternatives: string[],
	): void {
		const k = `${value}|style:${chosen}`;
		const a = this.ambiguous.get(k) ?? {
			value,
			chosen,
			alternatives,
			count: 0,
		};
		a.count++;
		this.ambiguous.set(k, a);
	}

	addUnmatched(
		kind: string,
		value: string,
		layer: string,
		nearest?: { v: DsVariable; distance: number },
	): void {
		const k = `${kind}|${value}`;
		const u = this.unmatched.get(k) ?? {
			kind,
			value,
			count: 0,
			examples: [],
		};
		u.count++;
		if (
			nearest &&
			(!u.nearest || nearest.distance < u.nearest.distance) &&
			Number.isFinite(nearest.distance)
		)
			u.nearest = {
				token: nearest.v.label,
				distance: Math.round(nearest.distance * 100) / 100,
			};
		const ex = layer.slice(0, 60);
		if (ex && u.examples.length < EXAMPLES_MAX && !u.examples.includes(ex))
			u.examples.push(ex);
		this.unmatched.set(k, u);
	}

	/** Coverage for one unit: bound when every part matched; exact when every part was exact. */
	count(u: Unit): void {
		const c = this.coverage[u.bucket];
		c.values++;
		const parts = u.parts;
		if (parts.length && parts.every((p) => p)) {
			c.bound++;
			if (parts.every((p) => p?.tier === "exact" || p?.tier === "rgb+opacity"))
				c.exact++;
			else if (parts.some((p) => p?.tier === "nearest")) c.nearest++;
		} else {
			c.unmatched++;
			if (u.unmatched)
				this.addUnmatched(
					u.unmatched.kind,
					u.unmatched.value,
					u.unmatched.layer,
				);
		}
	}

	unmatchedList(): ImportHtmlTokensResult["unmatched"] {
		const perKind = new Map<string, number>();
		const out: ImportHtmlTokensResult["unmatched"] = [];
		for (const u of [...this.unmatched.values()].sort(
			(a, b) => b.count - a.count || a.value.localeCompare(b.value),
		)) {
			const n = perKind.get(u.kind) ?? 0;
			if (n >= UNMATCHED_PER_KIND || out.length >= UNMATCHED_TOTAL) continue;
			perKind.set(u.kind, n + 1);
			const e: ImportHtmlTokensResult["unmatched"][number] = {
				kind: u.kind,
				value: u.value,
				count: u.count,
				examples: u.examples,
			};
			if (u.nearest) e.nearest = u.nearest;
			out.push(e);
		}
		return out;
	}

	driftList(): ImportHtmlTokensResult["drift"] {
		return [...this.drift.values()]
			.sort((a, b) => b.count - a.count)
			.slice(0, DRIFT_MAX);
	}

	ambiguousList(): ImportHtmlTokensResult["ambiguous"] {
		return [...this.ambiguous.values()]
			.sort((a, b) => b.count - a.count)
			.slice(0, AMBIGUOUS_MAX);
	}
}

function hintOf(
	refs: Record<string, [string, string]> | undefined,
	...keys: string[]
): [string, string] | undefined {
	if (!refs) return undefined;
	for (const k of keys) {
		const h = refs[k];
		if (h && typeof h[0] === "string" && h[0].startsWith("--")) return h;
	}
	return undefined;
}

const CORNERS = [
	["topLeft", "topLeftRadius", "rtl"],
	["topRight", "topRightRadius", "rtr"],
	["bottomRight", "bottomRightRadius", "rbr"],
	["bottomLeft", "bottomLeftRadius", "rbl"],
] as const;

const SIDES = [
	["top", "Top", "t"],
	["right", "Right", "r"],
	["bottom", "Bottom", "b"],
	["left", "Left", "l"],
] as const;

/** Alpha the paint must keep so that (paint alpha × variable alpha) = the CSS alpha. */
function compensated(cssAlpha: number, v: DsVariable): number {
	const va = (v.value as RGBA).a;
	if (va >= 0.999 || va <= 0) return cssAlpha;
	return Math.max(0, Math.min(1, cssAlpha / va));
}

function nodeBind(n: SpecNode): BindSpec {
	n.bind ??= {};
	return n.bind;
}

function setField(n: SpecNode, field: string, id: string): void {
	const b = nodeBind(n);
	b.fields ??= {};
	b.fields[field] = id;
}

class FrameWalker {
	constructor(
		private readonly p: Planner,
		private readonly f: FrameSpecRoot,
	) {}

	private ctx(): ValueCtx {
		return { rootPx: this.p.rootPx(this.f) };
	}

	private req(
		n: SpecNode,
		o: Omit<ValueReq, "layer" | "ctx" | "palette" | "counted"> &
			Partial<Pick<ValueReq, "ctx" | "counted" | "listUnmatched">>,
	): ValueReq {
		const r: ValueReq = {
			...o,
			layer: n.name,
			ctx: o.ctx ?? this.ctx(),
			counted: o.counted ?? true,
		};
		const pal = n.hints?.palette;
		if (pal !== undefined) r.palette = pal;
		return r;
	}

	walk(): void {
		this.visit(this.f.root, true);
	}

	private visit(n: SpecNode, isRoot: boolean): void {
		switch (n.type) {
			case "FRAME":
				this.fills(n, n.fills, "frameFill");
				this.strokes(n, n.strokes);
				this.sideOverlays(n);
				this.radius(n, n.radius);
				this.layout(n);
				this.effects(n, n.effects);
				break;
			case "RECT":
				if (n.synthetic !== "placeholder") this.fills(n, n.fills, "shapeFill");
				this.strokes(n, n.strokes);
				this.radius(n, n.radius);
				this.effects(n, n.effects);
				break;
			case "IMAGE":
				this.strokes(n, n.strokes);
				this.radius(n, n.radius);
				this.effects(n, n.effects);
				break;
			case "SVG":
				this.svg(n);
				break;
			case "TEXT":
				this.text(n);
				this.effects(n, n.effects);
				break;
		}
		this.opacity(n);
		if (!isRoot && this.p.o.designSystem.bindSizes) this.size(n);
		if (n.type === "FRAME") for (const c of n.children) this.visit(c, false);
	}

	private fills(
		n: SpecNode,
		fills: PaintSpec[],
		usage: "frameFill" | "shapeFill",
	): void {
		const ids: Array<string | null> = fills.map(() => null);
		fills.forEach((paint, i) => {
			if (paint.type !== "SOLID") return;
			const color: RGBA = {
				...paint.color,
				a: paint.color.a * (paint.opacity ?? 1),
			};
			if (color.a <= 0) return;
			const hint = i === 0 ? hintOf(n.hints?.varRefs, "bg") : undefined;
			const r = this.req(n, {
				usage,
				bucket: "color",
				kind: "color",
				value: color,
				display: toHex(color),
				...(hint ? { hint } : {}),
			});
			const choice = this.p.match(r);
			this.p.count({ bucket: "color", parts: [choice] });
			if (choice && this.p.bind) {
				ids[i] = choice.v.id;
				const k = compensated(color.a, choice.v);
				if (k !== color.a)
					paint.opacity = paint.color.a > 0 ? k / paint.color.a : k;
			}
		});
		if (this.p.bind && ids.some((x) => x)) nodeBind(n).fills = ids;
	}

	private strokes(n: SpecNode, s: StrokeSpec | undefined): void {
		if (!s) return;
		const w = s.weights;
		const visible = w.top > 0 || w.right > 0 || w.bottom > 0 || w.left > 0;
		if (!visible) return;
		if (s.color.a > 0) {
			const hint =
				s.align === "OUTSIDE"
					? hintOf(n.hints?.varRefs, "olc")
					: hintOf(n.hints?.varRefs, "btc", "brc", "bbc", "blc");
			const r = this.req(n, {
				usage: "stroke",
				bucket: "color",
				kind: "color",
				value: s.color,
				display: toHex(s.color),
				...(hint ? { hint } : {}),
			});
			const choice = this.p.match(r);
			this.p.count({ bucket: "color", parts: [choice] });
			if (choice && this.p.bind) {
				nodeBind(n).strokeColor = choice.v.id;
				s.color = { ...s.color, a: compensated(s.color.a, choice.v) };
			}
		}
		// strokeWidth: one unit per node, its sides as parts (each bound on its own field).
		const parts: Array<Choice | null> = [];
		for (const [side, Cap, k] of SIDES) {
			const v = w[side];
			if (!(v > 0)) continue;
			const hint =
				s.align === "OUTSIDE" ? undefined : hintOf(n.hints?.varRefs, `b${k}w`);
			const r = this.req(n, {
				usage: "strokeWeight",
				bucket: "strokeWidth",
				kind: "length",
				value: v,
				display: `${fmtNumber(v)}px`,
				counted: false,
				listUnmatched: true,
				...(hint ? { hint } : {}),
			});
			const choice = this.p.match(r);
			parts.push(choice);
			if (choice && this.p.bind) setField(n, `stroke${Cap}Weight`, choice.v.id);
		}
		this.p.count({ bucket: "strokeWidth", parts });
	}

	private sideOverlays(n: FrameSpec): void {
		for (const o of n.sideOverlays ?? []) {
			if (o.color.a <= 0) continue;
			const k = SIDES.find((s) => s[0] === o.side)?.[2] ?? "t";
			const hint = hintOf(n.hints?.varRefs, `b${k}c`);
			const r = this.req(n, {
				usage: "shapeFill",
				bucket: "color",
				kind: "color",
				value: o.color,
				display: toHex(o.color),
				...(hint ? { hint } : {}),
			});
			const choice = this.p.match(r);
			this.p.count({ bucket: "color", parts: [choice] });
			if (choice && this.p.bind) {
				const b = nodeBind(n);
				b.sideOverlays ??= {};
				b.sideOverlays[o.side] = choice.v.id;
				o.color = { ...o.color, a: compensated(o.color.a, choice.v) };
			}
		}
	}

	private radius(n: SpecNode, rad: FrameSpec["radius"]): void {
		if (!rad) return;
		const parts: Array<Choice | null> = [];
		const pill =
			Math.max(rad.topLeft, rad.topRight, rad.bottomRight, rad.bottomLeft) >=
			Math.min(n.box.w, n.box.h) / 2 - 0.01;
		for (const [corner, field, key] of CORNERS) {
			const v = rad[corner];
			if (!(v > 0)) continue;
			const hint = hintOf(n.hints?.varRefs, key);
			const r = this.req(n, {
				usage: "radius",
				bucket: "radius",
				kind: "length",
				value: v,
				display: `${fmtNumber(v)}px`,
				counted: false,
				listUnmatched: true,
				pill,
				...(hint ? { hint } : {}),
			});
			const choice = this.p.match(r);
			parts.push(choice);
			if (choice && this.p.bind) setField(n, field, choice.v.id);
		}
		if (parts.length) this.p.count({ bucket: "radius", parts });
	}

	private layout(n: FrameSpec): void {
		const L = n.layout;
		if (!L) return;
		const pad = L.padding;
		const spaced =
			L.mode !== "GRID" &&
			(L.primaryAlign === "SPACE_AROUND" || L.primaryAlign === "SPACE_EVENLY");
		const horizontal = L.mode === "HORIZONTAL";
		const spacing = (
			field: string,
			value: number,
			usage: "gap" | "padding",
			hintKey: string,
		) => {
			if (!(value > 0)) return;
			const hint = hintOf(n.hints?.varRefs, hintKey);
			const r = this.req(n, {
				usage,
				bucket: "spacing",
				kind: "length",
				value,
				display: `${fmtNumber(value)}px`,
				...(hint ? { hint } : {}),
			});
			const choice = this.p.match(r);
			this.p.count({ bucket: "spacing", parts: [choice] });
			if (choice && this.p.bind) setField(n, field, choice.v.id);
		};
		if (L.mode === "GRID") {
			spacing("gridRowGap", L.rowGap, "gap", "rg");
			spacing("gridColumnGap", L.columnGap, "gap", "cg");
		} else {
			// SPACE_* stacks: Figma ignores itemSpacing, and plan.ts grows the main-axis padding.
			if (
				L.primaryAlign === "MIN" ||
				L.primaryAlign === "MAX" ||
				L.primaryAlign === "CENTER"
			)
				spacing("itemSpacing", L.itemSpacing, "gap", horizontal ? "cg" : "rg");
			if (L.wrap && typeof L.counterAxisSpacing === "number")
				spacing(
					"counterAxisSpacing",
					L.counterAxisSpacing,
					"gap",
					horizontal ? "rg" : "cg",
				);
		}
		for (const [side, Cap, k] of SIDES) {
			const mainAxis = horizontal
				? side === "left" || side === "right"
				: side === "top" || side === "bottom";
			if (spaced && mainAxis) continue;
			spacing(`padding${Cap}`, pad[side], "padding", `p${k}`);
		}
	}

	private effects(n: SpecNode, effects: EffectSpec[] | undefined): void {
		if (!effects?.length) return;
		const ds = this.p.o.designSystem;
		const shHint = hintOf(n.hints?.varRefs, "sh");
		if (ds.effectStyles) {
			const hits = this.p.cat.effectStyles.filter((s) =>
				effectStyleMatches(effects, s, Math.max(ds.colorTolerance, 0)),
			);
			if (hits.length) {
				const hintName = shHint ? normalizeTokenName(shHint[0]) : "";
				const score = (s: DsEffectStyle) => {
					const nn = normalizeTokenName(s.name);
					if (!hintName) return 0;
					if (nn === hintName) return 100;
					return nn.endsWith(`/${hintName}`) || hintName.endsWith(`/${nn}`)
						? 60
						: 0;
				};
				hits.sort(
					(a, b) =>
						score(b) - score(a) ||
						a.name.length - b.name.length ||
						a.name.localeCompare(b.name),
				);
				const best = hits[0] as DsEffectStyle;
				const second = hits[1];
				if (
					second &&
					score(second) === score(best) &&
					second.name.length === best.name.length
				)
					this.p.addAmbiguousStyle(
						effects.map(fmtEffect).join(", "),
						best.name,
						hits.slice(1, 4).map((h) => h.name),
					);
				this.p.effectStylesMatched++;
				this.p.count({
					bucket: "effect",
					parts: [{ v: STYLE_PSEUDO_VAR, tier: "exact" }],
				});
				if (this.p.bind) nodeBind(n).effectStyleId = best.id;
				return;
			}
		}
		// No effect style: bind the effects' own fields where variables match.
		const binds: NonNullable<BindSpec["effects"]> = effects.map(() => null);
		let any = false;
		let allExact = true;
		effects.forEach((e, i) => {
			const b: NonNullable<NonNullable<BindSpec["effects"]>[number]> = {};
			const num = (
				field: "radius" | "spread" | "offsetX" | "offsetY",
				v: number,
			) => {
				if (!(Math.abs(v) > 0)) return;
				const r = this.req(n, {
					usage: "effectFloat",
					bucket: "effect",
					kind: "length",
					value: v,
					display: `${fmtNumber(v)}px`,
					counted: false,
				});
				const choice = this.p.match(r);
				if (choice) {
					b[field] = choice.v.id;
					any = true;
					if (choice.tier !== "exact") allExact = false;
				}
			};
			if (e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW") {
				const r = this.req(n, {
					usage: "effectColor",
					bucket: "color",
					kind: "color",
					value: e.color,
					display: toHex(e.color),
				});
				const choice = this.p.match(r);
				this.p.count({ bucket: "color", parts: [choice] });
				if (choice) {
					b.color = choice.v.id;
					any = true;
				}
				num("radius", e.radius);
				num("spread", e.spread);
				num("offsetX", e.offset.x);
				num("offsetY", e.offset.y);
			} else num("radius", e.radius);
			if (Object.keys(b).length) binds[i] = b;
		});
		// Bound when any effect field is (figma_audit_adherence counts bound effects that way).
		this.p.count({
			bucket: "effect",
			parts: [
				any
					? { v: STYLE_PSEUDO_VAR, tier: allExact ? "exact" : "nearest" }
					: null,
			],
			...(any
				? {}
				: {
						unmatched: {
							kind: "effect",
							value: effects.map(fmtEffect).join(", ").slice(0, 120),
							layer: n.name,
						},
					}),
		});
		if (this.p.bind && binds.some((x) => x)) nodeBind(n).effects = binds;
	}

	private opacity(n: SpecNode): void {
		if (typeof n.opacity !== "number" || !(n.opacity < 1) || n.opacity <= 0)
			return;
		const pct = n.opacity * OPACITY_VARIABLE_SCALE;
		const r = this.req(n, {
			usage: "opacity",
			bucket: "opacity",
			kind: "percent",
			value: pct,
			display: `${fmtNumber(pct)}%`,
		});
		const choice = this.p.match(r);
		this.p.count({ bucket: "opacity", parts: [choice] });
		if (choice && this.p.bind) setField(n, "opacity", choice.v.id);
	}

	private size(n: SpecNode): void {
		if (n.type === "TEXT") return;
		if (n.type === "RECT" && n.synthetic !== "background") return;
		const fixed = (axis: "H" | "V"): boolean => {
			const child = axis === "H" ? n.child?.sizingH : n.child?.sizingV;
			if (child && child !== "FIXED") return false;
			if (n.type === "FRAME" && n.layout) {
				const own = axis === "H" ? n.layout.sizingH : n.layout.sizingV;
				if (own !== "FIXED") return false;
			}
			return true;
		};
		for (const [axis, field, value] of [
			["H", "width", n.box.w],
			["V", "height", n.box.h],
		] as const) {
			if (!fixed(axis) || !(value > 0)) continue;
			const r = this.req(n, {
				usage: "size",
				bucket: "size",
				kind: "length",
				value,
				display: `${fmtNumber(value)}px`,
			});
			const choice = this.p.match(r);
			this.p.count({ bucket: "size", parts: [choice] });
			if (choice && this.p.bind) setField(n, field, choice.v.id);
		}
	}

	/**
	 * SVG vector colors (spec §10.5): our serializer writes normalized rgb()/rgba() fill and stroke
	 * attributes; each distinct color is matched as shapeFill / stroke and passed to the builder as
	 * "#rrggbbaa" → variable for the created vectors' SOLID paints. Only opaque variables: the
	 * builder rebinds the paint as is, so its opacity (the SVG alpha) would multiply a variable's
	 * own alpha.
	 */
	private svg(n: Extract<SpecNode, { type: "SVG" }>): void {
		const markup = n.svg >= 0 ? this.f.svgs[n.svg] : undefined;
		if (typeof markup !== "string") return;
		const seen = new Set<string>();
		const re = /\b(fill|stroke)="(rgba?\([^"]{1,80}\))"/g;
		let m = re.exec(markup);
		let guard = 0;
		while (m && guard++ < 500) {
			const attr = m[1] as "fill" | "stroke";
			const c = parseColor(m[2] as string);
			m = re.exec(markup);
			if (!c || c.a <= 0) continue;
			const key = `#${toHex({ ...c, a: 1 }).slice(1, 7)}${byte(c.a).toString(16).padStart(2, "0")}`;
			if (seen.has(key)) continue;
			seen.add(key);
			const r = this.req(n, {
				usage: attr === "fill" ? "shapeFill" : "stroke",
				bucket: "color",
				kind: "color",
				value: c,
				display: toHex(c),
			});
			const choice = this.p.match(r);
			const usable = choice && (choice.v.value as RGBA).a >= 0.999;
			this.p.count({ bucket: "color", parts: [usable ? choice : null] });
			if (usable && choice && this.p.bind && !this.p.svgColorBindings[key])
				this.p.svgColorBindings[key] = choice.v.id;
		}
	}

	private text(t: TextSpec): void {
		const p = this.p;
		const ds = p.o.designSystem;
		const whole = !!t.fills?.length;
		const fontPlan = p.o.fontPlan;
		const typoParts: Array<Choice | null> = [];
		let typoUnmatched: string | undefined;
		for (const run of t.runs) {
			if (!(run.end > run.start)) continue;
			const refs = run.varRefs;
			const ctx: ValueCtx = {
				rootPx: p.rootPx(this.f),
				emPx: run.size,
				fontStack: run.fontStack,
			};
			const bind: RunBindSpec = {};
			// Text fill (not with background-clip:text gradients, which replace the run fills).
			if (!whole && run.color.a > 0) {
				const hint = hintOf(refs, "c", "tfc");
				const r = this.req(t, {
					usage: "textFill",
					bucket: "color",
					kind: "color",
					value: run.color,
					display: toHex(run.color),
					ctx,
					...(hint ? { hint } : {}),
				});
				const choice = p.match(r);
				p.count({ bucket: "color", parts: [choice] });
				if (choice) {
					bind.fields = { fill: choice.v.id };
					if (p.bind)
						run.color = { ...run.color, a: compensated(run.color.a, choice.v) };
				}
			}
			const via = runFontVia(run, fontPlan);
			const choiceFont = fontPlan.byKey.get(
				fontKey(run.fontStack, run.weight, run.italic),
			);
			const sizeLabel = `${fmtNumber(run.size)}/${run.lineHeight.unit === "AUTO" ? "auto" : fmtNumber(run.lineHeight.value)}`;
			if (!textStyleEligible(via)) {
				const requested = choiceFont?.requested ?? run.fontStack[0] ?? "font";
				const used = run.font?.family ?? fontPlan.fallback.family;
				typoUnmatched ??= `${requested} ${sizeLabel} → ${used} (${via === "generic" ? "generic" : "not installed"})`;
				typoParts.push(null);
				if (p.bind && bind.fields) run.bind = bind;
				continue;
			}
			let styled = false;
			if (ds.textStyles) {
				const hits = decorationDetailsDefault(run)
					? p.cat.textStyles.filter(
							(s) => textStyleMatches(run, s) && textStyleFitsNode(s, t),
						)
					: [];
				if (hits.length) {
					const hintNames = [hintOf(refs, "fz"), hintOf(refs, "ff")]
						.filter((h): h is [string, string] => !!h)
						.map((h) => normalizeTokenName(h[0]));
					const score = (s: DsTextStyle) => {
						const nn = normalizeTokenName(s.name);
						let best = 0;
						for (const h of hintNames) {
							if (nn === h) best = Math.max(best, 100);
							else if (nn.endsWith(`/${h}`) || h.endsWith(`/${nn}`))
								best = Math.max(best, 60);
						}
						return best;
					};
					hits.sort(
						(a, b) =>
							score(b) - score(a) ||
							a.name.length - b.name.length ||
							a.name.localeCompare(b.name),
					);
					const best = hits[0] as DsTextStyle;
					const second = hits[1];
					if (
						second &&
						score(second) === score(best) &&
						second.name.length === best.name.length
					)
						p.addAmbiguousStyle(
							`${run.font?.family ?? ""} ${sizeLabel}`,
							best.name,
							hits.slice(1, 4).map((h) => h.name),
						);
					bind.textStyleId = best.id;
					p.textStylesMatched++;
					typoParts.push({ v: STYLE_PSEUDO_VAR, tier: "exact" });
					styled = true;
				}
			}
			if (!styled) {
				const fields: NonNullable<RunBindSpec["fields"]> = {};
				let sizeBound = false;
				let faceBound = false;
				let tierAll: Tier = "exact";
				const one = (
					field:
						| "fontSize"
						| "lineHeight"
						| "letterSpacing"
						| "fontFamily"
						| "fontStyle"
						| "fontWeight",
					kind: ValueKind,
					value: number | string,
					hintKey?: string,
				): Choice | null => {
					const hint = hintKey ? hintOf(refs, hintKey) : undefined;
					const r = this.req(t, {
						usage: field,
						bucket: "typography",
						kind,
						value,
						display:
							typeof value === "number"
								? `${fmtNumber(value)}px`
								: String(value),
						ctx,
						counted: false,
						...(hint ? { hint } : {}),
					});
					const choice = p.match(r);
					if (choice) {
						fields[field] = choice.v.id;
						if (choice.tier === "nearest") tierAll = "nearest";
					}
					return choice;
				};
				sizeBound = !!one("fontSize", "length", run.size, "fz");
				if (run.lineHeight.unit === "PIXELS")
					one("lineHeight", "length", run.lineHeight.value, "lh");
				if (run.letterSpacing !== 0)
					one("letterSpacing", "length", run.letterSpacing, "ls");
				if (run.font) {
					if (one("fontFamily", "family", run.font.family, "ff"))
						faceBound = true;
					if (one("fontStyle", "string", run.font.style)) faceBound = true;
				}
				if (one("fontWeight", "weight", run.weight, "fwt")) faceBound = true;
				if (Object.keys(fields).length)
					bind.fields = { ...(bind.fields ?? {}), ...fields };
				// figma_audit_adherence counts text as bound with font size + family/style/weight.
				if (sizeBound && faceBound)
					typoParts.push({ v: STYLE_PSEUDO_VAR, tier: tierAll });
				else {
					typoParts.push(null);
					typoUnmatched ??=
						`${run.font?.family ?? run.fontStack[0] ?? "font"} ${run.font?.style ?? ""} ${sizeLabel}`
							.replace(/\s+/g, " ")
							.trim();
				}
			}
			if (p.bind && (bind.textStyleId || bind.fields)) run.bind = bind;
		}
		if (typoParts.length)
			p.count({
				bucket: "typography",
				parts: typoParts,
				...(typoUnmatched
					? {
							unmatched: {
								kind: "typography",
								value: typoUnmatched,
								layer: t.name,
							},
						}
					: {}),
			});
	}
}

/**
 * tokens.note (spec §10.5), in priority order: libraries listed but not checked; then a file with
 * nothing to match against. When the import was attempted but read nothing, libraries.failed says
 * so and no re-run hint is given (re-running wouldn't help).
 */
function libraryNote(
	ds: ProbeDesignSystem | undefined,
	o: { checked: boolean; attempted: boolean; sourcesHaveLibrary: boolean },
	catalogEmpty: boolean,
): string | undefined {
	const libs = ds?.libraries ?? [];
	if (libs.length && !o.checked && !o.attempted) {
		const names = [...new Set(libs.map((l) => l.libraryName))];
		const shown = names.slice(0, 2).join(", ");
		const more = names.length > 2 ? ` (+${names.length - 2} more)` : "";
		// sources already lists 'library': this was a dry run or mode 'report' without allowLibraryImport.
		return o.sourcesHaveLibrary
			? `This file uses variables from ${shown}${more}, which weren't checked. Re-run with designSystem.allowLibraryImport: true, or build without dryRun in mode 'bind', to check them (this adds references to those variables in the file).`
			: `This file uses variables from ${shown}${more}, which weren't checked. Re-run with designSystem.sources: ['local','library'] to bind them (this adds references to those variables in the file).`;
	}
	if (catalogEmpty && !libs.length)
		return "This file has no variables or styles, so nothing was bound. Add your design system library to the file to match against it.";
	return undefined;
}

/**
 * Matches every frame against the probed design system (spec §10). In "bind" mode it sets
 * node.bind / run.bind on the frames and returns the explicit modes and SVG color bindings for
 * the planner; in "report" mode only the result's numbers.
 */
export function planDesignSystem(
	frames: readonly FrameSpecRoot[],
	probe: Pick<ProbeResult, "ds">,
	o: DsMatchOptions,
): { tokens: ImportHtmlTokensResult; ds: DsPlan } {
	const dsOpts = o.designSystem;
	const mode: "bind" | "report" = dsOpts.mode === "report" ? "report" : "bind";
	const cat = buildCatalog(probe.ds, {
		explicitModes: dsOpts.modes,
		colorScheme: o.colorScheme,
		...(o.warnings ? { warnings: o.warnings } : {}),
	});
	const planner = new Planner(cat, {
		...o,
		designSystem: { ...dsOpts, mode },
	});
	for (const f of frames) {
		planner.setFrame(f);
		new FrameWalker(planner, f).walk();
	}
	const sourcesHaveLibrary = dsOpts.sources.includes("library");
	const importLibrary =
		sourcesHaveLibrary &&
		((dsOpts.mode === "bind" && !o.dryRun) || dsOpts.allowLibraryImport);
	const imported = probe.ds?.libraryImported ?? 0;
	const failed = probe.ds?.libraryFailed ?? 0;
	const checked = importLibrary && imported > 0;
	const libraries: ImportHtmlTokensResult["libraries"] = {
		available: (probe.ds?.libraries ?? [])
			.slice(0, LIBRARIES_LISTED)
			.map((l) => ({ library: l.libraryName, collection: l.collectionName })),
		checked,
	};
	if (importLibrary) {
		libraries.imported = imported;
		libraries.failed = failed;
	}
	const catalogEmpty =
		!cat.variables.length && !cat.textStyles.length && !cat.effectStyles.length;
	const note = libraryNote(
		probe.ds,
		{ checked, attempted: importLibrary, sourcesHaveLibrary },
		catalogEmpty,
	);
	const modesUsed = [...cat.modes]
		.sort((a, b) => Number(a.isDefault) - Number(b.isDefault))
		.slice(0, MODES_LISTED)
		.map((m) => ({ collection: m.collection, mode: m.mode, reason: m.reason }));
	const tokens: ImportHtmlTokensResult = {
		mode,
		modesUsed,
		coverage: planner.coverage,
		textStylesApplied: 0,
		effectStylesApplied: 0,
		unmatched: planner.unmatchedList(),
		drift: planner.driftList(),
		ambiguous: planner.ambiguousList(),
		libraries,
		hintSource: o.hintSource,
	};
	if (note) tokens.note = note;
	const explicitModes =
		mode === "bind"
			? cat.modes
					.filter((m) => !m.isDefault)
					.slice(0, MODES_LISTED)
					.map((m) => ({ collectionId: m.collectionId, modeId: m.modeId }))
			: [];
	return {
		tokens,
		ds: {
			explicitModes,
			svgColorBindings: mode === "bind" ? { ...planner.svgColorBindings } : {},
		},
	};
}

/** The pipeline's design-system stage (PipelineDeps.designSystem). */
export function createDesignSystemStage(): {
	plan(
		frames: FrameSpecRoot[],
		probe: ProbeResult,
		ctx: {
			req: ImportRequest;
			fontPlan: FontPlan;
			warnings: WarningCollector;
			hintSource?: ImportHtmlTokensResult["hintSource"];
		},
	): { tokens?: ImportHtmlTokensResult; ds?: DsPlan };
} {
	return {
		plan(frames, probe, ctx) {
			if (ctx.req.designSystem.mode === "off") return {};
			return planDesignSystem(frames, probe, {
				designSystem: ctx.req.designSystem,
				colorScheme: ctx.req.colorScheme,
				dryRun: ctx.req.dryRun,
				fontPlan: ctx.fontPlan,
				hintSource: ctx.hintSource ?? "none",
				warnings: ctx.warnings,
			});
		},
	};
}
