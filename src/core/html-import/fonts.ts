/**
 * CSS font matching onto the fonts Figma has (spec §9). Pure: the probe supplies Figma's font
 * list; the planner calls planFonts() and applyFontPlan() before chunking.
 *
 * Resolution walks the CSS stack like a browser would: an explicit fontMap entry, an exact
 * family, a known alias (system-ui → SF Pro, `Inter var` → Inter), a fuzzy match without
 * "Variable"/"VF"/"Web" suffixes, and finally the configured fallback. The style is then picked
 * with CSS Fonts 4 §5.2's weight-matching order. `via` records how the family was found, because
 * only runs whose page font really is the Figma font may later match a text style (§10.3).
 */

import { decodeCssEscapes } from "./css-values.js";
import type {
	FontSubstitutionReason,
	FrameSpecRoot,
	SpecNode,
	TextRun,
} from "./types.js";

export type FontVia =
	| "exact"
	| "mapped"
	| "alias"
	| "generic"
	| "fuzzy"
	| "fallback";

export interface FontChoice {
	family: string;
	style: string;
	via: FontVia;
	/** The first family of the CSS stack (what the page asked for). */
	requested: string;
	/** Family-level reason (mapped / generic / not-installed), when the family differs. */
	familyReason?: "mapped" | "generic" | "not-installed";
	weightApprox: boolean;
	italicMissing: boolean;
}

export interface FontRequest {
	fontStack: string[];
	weight: number;
	italic: boolean;
	/** Text sample for the substitution report (≤ 40 chars). */
	sample?: string;
	count?: number;
}

export interface FontSubstitution {
	requested: string;
	used: string;
	reason: FontSubstitutionReason;
	count: number;
	sample?: string;
}

export interface FontPlan {
	byKey: Map<string, FontChoice>;
	/** Aggregated, most frequent first, ≤ 20. */
	substitutions: FontSubstitution[];
	/** Most used first, ≤ 20. */
	used: Array<{ family: string; style: string; count: number }>;
	/** The fallback font the builder loads when a font fails (spec §9 step 6). */
	fallback: { family: string; style: string };
	/**
	 * Per planned font (`family|style`), the fallback family's style nearest in weight and
	 * italic, so a font that fails to load in Figma keeps its weight instead of dropping to
	 * the fallback's Regular. Missing when the fallback family isn't installed.
	 */
	fallbackFor: Record<string, { family: string; style: string }>;
}

export interface FontPlanOptions {
	fontMap?: Array<{ from: string; to: string }>;
	/** Default "Inter". */
	fontFallback?: string;
}

/** Figma's font list from the probe: [[family, [styles…]]…]. */
export type FigmaFontList = ReadonlyArray<readonly [string, readonly string[]]>;

const LIST_MAX = 20;
const SAMPLE_MAX = 40;

/** Lowercase letters and digits only (Unicode-aware, so CJK family names keep a key). */
export function familyKey(name: string): string {
	return name.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

export interface NormalizedFamily {
	name: string;
	key: string;
	/** A next/font fallback variant or a "… Fallback" family: never used for matching. */
	skip: boolean;
}

/**
 * Spec §9 step 1: unquote, trim, collapse spaces, decode escapes; Next.js `__Inter_d65c78` →
 * "Inter"; `__Inter_Fallback_d65c78` and "Inter Fallback" are skipped.
 */
export function normalizeFamily(raw: string): NormalizedFamily {
	let name = raw.trim();
	if (
		name.length >= 2 &&
		(name[0] === '"' || name[0] === "'") &&
		name[name.length - 1] === name[0]
	)
		name = name.slice(1, -1);
	name = decodeCssEscapes(name).replace(/\s+/g, " ").trim();
	let skip = false;
	const next = /^__(.+?)_(Fallback_)?[0-9a-f]{5,}$/i.exec(name);
	if (next) {
		name = (next[1] as string).replace(/_/g, " ").trim();
		skip = !!next[2];
	}
	if (/\sfallback$/i.test(name)) skip = true;
	return { name, key: familyKey(name), skip };
}

interface AliasEntry {
	targets: string[];
	via: "alias" | "generic";
}

const SYSTEM_SANS = [
	"SF Pro Text",
	"SF Pro",
	"SF Pro Display",
	"Inter",
	"Segoe UI",
	"Roboto",
	"Helvetica Neue",
	"Arial",
];
const SERIF = [
	"Georgia",
	"Times New Roman",
	"Noto Serif",
	"Source Serif 4",
	"Source Serif Pro",
];
const MONO = [
	"SF Mono",
	"Menlo",
	"JetBrains Mono",
	"Roboto Mono",
	"Source Code Pro",
	"Fira Code",
	"Courier New",
];

/** Spec §9 step 2.3, keyed by familyKey. Bare generics are `generic`; named aliases `alias`. */
export const FAMILY_ALIASES: ReadonlyMap<string, AliasEntry> = new Map<
	string,
	AliasEntry
>([
	["applesystem", { targets: SYSTEM_SANS, via: "alias" }],
	["blinkmacsystemfont", { targets: SYSTEM_SANS, via: "alias" }],
	["systemui", { targets: SYSTEM_SANS, via: "alias" }],
	["uisansserif", { targets: SYSTEM_SANS, via: "alias" }],
	[
		"sansserif",
		{
			targets: ["Inter", "Helvetica Neue", "Helvetica", "Arial", "Roboto"],
			via: "generic",
		},
	],
	["serif", { targets: SERIF, via: "generic" }],
	["uiserif", { targets: SERIF, via: "alias" }],
	["monospace", { targets: MONO, via: "generic" }],
	["uimonospace", { targets: MONO, via: "alias" }],
	[
		"emoji",
		{
			targets: ["Apple Color Emoji", "Noto Color Emoji", "Segoe UI Emoji"],
			via: "generic",
		},
	],
	["segoeuivariable", { targets: ["Segoe UI"], via: "alias" }],
	["helvetica", { targets: ["Helvetica Neue"], via: "alias" }],
	["helveticaneue", { targets: ["Helvetica"], via: "alias" }],
	["intervar", { targets: ["Inter"], via: "alias" }],
	["intervariable", { targets: ["Inter"], via: "alias" }],
	["geistsans", { targets: ["Geist"], via: "alias" }],
	["geistmono", { targets: ["Geist Mono"], via: "alias" }],
]);

/** Generic families with no reasonable Figma stand-in: skipped, the stack goes on. */
const SKIPPED_GENERICS = new Set(["cursive", "fantasy", "math"]);

interface FontIndex {
	byKey: Map<string, { family: string; styles: string[] }>;
	first?: string;
}

function buildIndex(fonts: FigmaFontList): FontIndex {
	const byKey = new Map<string, { family: string; styles: string[] }>();
	let first: string | undefined;
	for (const entry of fonts.slice(0, 20_000)) {
		const family = String(entry[0] ?? "").slice(0, 200);
		if (!family) continue;
		const key = familyKey(family);
		if (!key) continue;
		first ??= family;
		const styles = (Array.isArray(entry[1]) ? entry[1] : [])
			.slice(0, 200)
			.map((s) => String(s).slice(0, 100));
		const existing = byKey.get(key);
		if (existing)
			existing.styles.push(
				...styles.filter((s) => !existing.styles.includes(s)),
			);
		else byKey.set(key, { family, styles });
	}
	return first === undefined ? { byKey } : { byKey, first };
}

/** Fuzzy step: drop a word-final variable/web suffix from the key. */
function fuzzyKey(key: string): string {
	return key.replace(/(webfont|variable|web|var|vf)$/u, "");
}

interface FamilyHit {
	family: string;
	via: FontVia;
}

function resolveFamily(
	fam: NormalizedFamily,
	index: FontIndex,
	map: Map<string, string>,
): FamilyHit | "skip" | null {
	const mapped = map.get(fam.key);
	if (mapped !== undefined) {
		const hit = index.byKey.get(familyKey(mapped));
		if (hit) return { family: hit.family, via: "mapped" };
	}
	const exact = index.byKey.get(fam.key);
	if (exact) return { family: exact.family, via: "exact" };
	if (SKIPPED_GENERICS.has(fam.key)) return "skip";
	const alias = FAMILY_ALIASES.get(fam.key);
	if (alias) {
		for (const t of alias.targets) {
			const hit = index.byKey.get(familyKey(t));
			if (hit) return { family: hit.family, via: alias.via };
		}
		return alias.via === "generic" ? "skip" : null;
	}
	const fk = fuzzyKey(fam.key);
	if (fk && fk !== fam.key) {
		const hit = index.byKey.get(fk);
		if (hit) return { family: hit.family, via: "fuzzy" };
	}
	return null;
}

/**
 * Resolves a CSS stack to a Figma family (spec §9 steps 2–3). A hit at a later position than the
 * first family means the page's own font is missing, so `via` becomes `fallback` (or `generic`
 * for a bare generic): such runs never match a text style.
 */
export function resolveStack(
	stack: readonly string[],
	fonts: FigmaFontList,
	opts: FontPlanOptions = {},
): FamilyHit & { requested: string } {
	return resolveWithIndex(stack, buildIndex(fonts), fontMapOf(opts), opts);
}

function fontMapOf(opts: FontPlanOptions): Map<string, string> {
	const map = new Map<string, string>();
	for (const m of opts.fontMap ?? [])
		map.set(familyKey(normalizeFamily(m.from).name), m.to);
	return map;
}

function resolveWithIndex(
	stack: readonly string[],
	index: FontIndex,
	map: Map<string, string>,
	opts: FontPlanOptions,
): FamilyHit & { requested: string } {
	const entries = stack.map(normalizeFamily).filter((f) => !f.skip && f.key);
	const requested = entries[0]?.name ?? stack[0] ?? "sans-serif";
	let position = 0;
	for (const fam of entries) {
		const hit = resolveFamily(fam, index, map);
		if (hit === "skip") continue;
		if (hit) {
			if (position === 0 || hit.via === "mapped") return { ...hit, requested };
			return {
				family: hit.family,
				via: hit.via === "generic" ? "generic" : "fallback",
				requested,
			};
		}
		position++;
	}
	const chain = [
		opts.fontFallback ?? "Inter",
		"Inter",
		"Roboto",
		"Arial",
		"Helvetica",
	];
	for (const name of chain) {
		const hit = index.byKey.get(familyKey(name));
		if (hit) return { family: hit.family, via: "fallback", requested };
	}
	return {
		family: index.first ?? opts.fontFallback ?? "Inter",
		via: "fallback",
		requested,
	};
}

export interface ParsedStyle {
	weight: number;
	italic: boolean;
	normalWidth: boolean;
}

const WEIGHT_WORDS: Array<[RegExp, number]> = [
	[/(extra|ultra)black/, 950],
	[/(extra|ultra)bold/, 800],
	[/(semi|demi)bold/, 600],
	[/(extra|ultra)light/, 200],
	[/thin|hairline/, 100],
	[/light/, 300],
	[/medium/, 500],
	[/bold/, 700],
	[/black|heavy/, 900],
	[/regular|normal|book|roman|plain/, 400],
];

/** Spec §9 step 4: weight keywords, italic/oblique, width keywords. */
export function parseStyleName(style: string): ParsedStyle {
	const s = style.toLowerCase().replace(/[\s_-]+/g, "");
	let weight = 400;
	const numeric = /(?:^|\D)([1-9]00|950)(?:\D|$)/.exec(style);
	if (numeric) weight = Number(numeric[1]);
	else {
		for (const [re, w] of WEIGHT_WORDS) {
			if (re.test(s)) {
				weight = w;
				break;
			}
		}
	}
	return {
		weight,
		italic: /italic|oblique/.test(s),
		normalWidth: !/condensed|narrow|compressed|expanded|extended|wide/.test(s),
	};
}

/** CSS Fonts 4 §5.2 weight preference order for a desired weight. */
function weightOrder(available: number[], want: number): number[] {
	const uniq = [...new Set(available)].sort((a, b) => a - b);
	const asc = (xs: number[]) => xs.sort((a, b) => a - b);
	const desc = (xs: number[]) => xs.sort((a, b) => b - a);
	if (want >= 400 && want <= 500) {
		return [
			...asc(uniq.filter((w) => w >= want && w <= 500)),
			...desc(uniq.filter((w) => w < want)),
			...asc(uniq.filter((w) => w > 500)),
		];
	}
	if (want < 400)
		return [
			...desc(uniq.filter((w) => w <= want)),
			...asc(uniq.filter((w) => w > want)),
		];
	return [
		...asc(uniq.filter((w) => w >= want)),
		...desc(uniq.filter((w) => w < want)),
	];
}

export interface PickedStyle {
	style: string;
	weightApprox: boolean;
	italicMissing: boolean;
}

/** Picks a style of one family for (weight, italic), CSS Fonts 4 §5.2 (spec §9 step 4). */
export function pickStyle(
	styles: readonly string[],
	want: { weight: number; italic: boolean },
): PickedStyle | null {
	if (!styles.length) return null;
	const parsed = styles.map((style) => ({ style, ...parseStyleName(style) }));
	let pool = parsed.filter((p) => p.italic === want.italic);
	const italicMissing = want.italic && !pool.length;
	if (!pool.length) pool = parsed;
	const normal = pool.filter((p) => p.normalWidth);
	if (normal.length) pool = normal;
	const order = weightOrder(
		pool.map((p) => p.weight),
		want.weight,
	);
	const best = order[0] as number;
	const candidates = pool.filter((p) => p.weight === best);
	// Prefer the plainest name among equals ("Regular" over "Book", "Bold" over "Bold Display").
	candidates.sort((a, b) => {
		const ra = /^regular$/i.test(a.style) ? -1 : 0;
		const rb = /^regular$/i.test(b.style) ? -1 : 0;
		return (
			ra - rb ||
			a.style.length - b.style.length ||
			a.style.localeCompare(b.style)
		);
	});
	const chosen = candidates[0] as (typeof parsed)[number];
	return {
		style: chosen.style,
		weightApprox: Math.abs(best - want.weight) > 0.5,
		italicMissing,
	};
}

export function fontKey(
	stack: readonly string[],
	weight: number,
	italic: boolean,
): string {
	return `${stack.join(",")}|${Math.round(weight)}|${italic ? 1 : 0}`;
}

function sampleOf(s: string | undefined): string | undefined {
	if (!s) return undefined;
	const t = [...s]
		.map((ch) => {
			const c = ch.charCodeAt(0);
			return c < 0x20 || c === 0x7f ? " " : ch;
		})
		.join("")
		.replace(/\s+/g, " ")
		.trim();
	if (!t) return undefined;
	return t.length > SAMPLE_MAX ? `${t.slice(0, SAMPLE_MAX - 1)}…` : t;
}

/** Spec §9 steps 2–5 for every unique (stack, weight, italic). */
export function planFonts(
	requests: readonly FontRequest[],
	fonts: FigmaFontList,
	opts: FontPlanOptions = {},
): FontPlan {
	const index = buildIndex(fonts);
	const map = fontMapOf(opts);
	const byKey = new Map<string, FontChoice>();
	const subs = new Map<string, FontSubstitution>();
	const used = new Map<
		string,
		{ family: string; style: string; count: number }
	>();
	for (const req of requests) {
		const key = fontKey(req.fontStack, req.weight, req.italic);
		let choice = byKey.get(key);
		if (!choice) {
			const hit = resolveWithIndex(req.fontStack, index, map, opts);
			const styles = index.byKey.get(familyKey(hit.family))?.styles ?? [];
			const picked = pickStyle(styles, req) ?? {
				style: "Regular",
				weightApprox: false,
				italicMissing: false,
			};
			choice = {
				family: hit.family,
				style: picked.style,
				via: hit.via,
				requested: hit.requested,
				weightApprox: picked.weightApprox,
				italicMissing: picked.italicMissing,
			};
			const sameFamily = familyKey(hit.requested) === familyKey(hit.family);
			if (hit.via === "mapped") choice.familyReason = "mapped";
			else if (hit.via === "generic" || (hit.via === "alias" && !sameFamily))
				choice.familyReason = "generic";
			else if (hit.via === "fallback") choice.familyReason = "not-installed";
			byKey.set(key, choice);
		}
		const count = Math.max(1, req.count ?? 1);
		const usedKey = `${choice.family}|${choice.style}`;
		const u = used.get(usedKey) ?? {
			family: choice.family,
			style: choice.style,
			count: 0,
		};
		u.count += count;
		used.set(usedKey, u);
		const reason: FontSubstitutionReason | undefined =
			choice.familyReason ??
			(choice.italicMissing
				? "italic-missing"
				: choice.weightApprox
					? "weight-approx"
					: undefined);
		if (reason) {
			const requested =
				choice.familyReason !== undefined
					? choice.requested
					: `${choice.requested} ${Math.round(req.weight)}${req.italic ? " italic" : ""}`;
			const usedName = `${choice.family} ${choice.style}`;
			const sk = `${requested}|${usedName}|${reason}`;
			const entry = subs.get(sk) ?? {
				requested,
				used: usedName,
				reason,
				count: 0,
			};
			entry.count += count;
			if (!entry.sample) {
				const sample = sampleOf(req.sample);
				if (sample) entry.sample = sample;
			}
			subs.set(sk, entry);
		}
	}
	const fallbackFamily =
		index.byKey.get(familyKey(opts.fontFallback ?? "Inter"))?.family ??
		opts.fontFallback ??
		"Inter";
	const fbStyles = index.byKey.get(familyKey(fallbackFamily))?.styles ?? [];
	const fbStyle =
		pickStyle(fbStyles, { weight: 400, italic: false })?.style ?? "Regular";
	const fallbackFor: Record<string, { family: string; style: string }> = {};
	for (const c of byKey.values()) {
		const k = `${c.family}|${c.style}`;
		if (fallbackFor[k] || familyKey(c.family) === familyKey(fallbackFamily)) continue;
		const picked = pickStyle(fbStyles, parseStyleName(c.style));
		if (picked) fallbackFor[k] = { family: fallbackFamily, style: picked.style };
	}
	return {
		byKey,
		substitutions: [...subs.values()]
			.sort((a, b) => b.count - a.count)
			.slice(0, LIST_MAX),
		used: [...used.values()]
			.sort((a, b) => b.count - a.count)
			.slice(0, LIST_MAX),
		fallback: { family: fallbackFamily, style: fbStyle },
		fallbackFor,
	};
}

function eachText(
	node: SpecNode,
	fn: (t: Extract<SpecNode, { type: "TEXT" }>) => void,
): void {
	if (node.type === "TEXT") fn(node);
	else if (node.type === "FRAME")
		for (const c of node.children) eachText(c, fn);
}

/** One request per run of every text layer in the frames. */
export function collectFontRequests(
	frames: readonly FrameSpecRoot[],
): FontRequest[] {
	const out: FontRequest[] = [];
	for (const f of frames) {
		eachText(f.root, (t) => {
			for (const r of t.runs) {
				const req: FontRequest = {
					fontStack: r.fontStack,
					weight: r.weight,
					italic: r.italic,
				};
				const sample = t.characters.slice(
					r.start,
					Math.min(r.end, r.start + 80),
				);
				if (sample.trim()) req.sample = sample;
				out.push(req);
			}
		});
	}
	return out;
}

/** Sets `run.font` on every run from the plan. */
export function applyFontPlan(
	frames: readonly FrameSpecRoot[],
	plan: FontPlan,
): void {
	for (const f of frames) {
		eachText(f.root, (t) => {
			for (const r of t.runs) {
				const c = plan.byKey.get(fontKey(r.fontStack, r.weight, r.italic));
				r.font = c
					? { family: c.family, style: c.style }
					: { ...plan.fallback };
			}
		});
	}
}

/** The `via` of a run after planning (text-style eligibility, spec §9 step 5 / §10.3). */
export function runFontVia(run: TextRun, plan: FontPlan): FontVia {
	return (
		plan.byKey.get(fontKey(run.fontStack, run.weight, run.italic))?.via ??
		"fallback"
	);
}

/** True when a run's typography may match a text style (§10.3). */
export function textStyleEligible(via: FontVia): boolean {
	return (
		via === "exact" || via === "mapped" || via === "alias" || via === "fuzzy"
	);
}
