/**
 * Deterministic need → component matching for design-system adherence.
 *
 * Given a plain-language list of the UI a request needs ("primary button",
 * "date picker", "user avatar") and the design system's component catalog,
 * classify each need as:
 *   matched  — a component clearly covers it; build with that component
 *   possible — something might cover it; a PERSON decides (no agent guessing)
 *   gap      — nothing in the system covers it; report it, don't invent it
 *
 * No model judgment is involved: matching is token overlap over component
 * names, descriptions and variant values, with a small UI synonym table. The
 * thresholds are conservative on purpose — a false "gap" costs a question,
 * a false "matched" lets an agent improvise with the wrong component.
 *
 * A need is read as "〈what it's for〉 〈what it is〉": in "invite button",
 * "product name heading" or "storage progress bar" only the words that name a
 * kind of UI (a word in the synonym table, or in one of the system's own
 * component names) decide the match. The rest describe content and don't
 * count against it. `matchedOn` always shows which words a match rests on.
 */

export interface CatalogEntry {
	name: string;
	key: string;
	nodeId?: string;
	type: "COMPONENT" | "COMPONENT_SET";
	description?: string;
	/** Variant axes, e.g. [{ name: "Size", values: ["sm","md"] }] */
	variantAxes?: Array<{ name: string; values: string[] }>;
	/** For component sets: the variant to instantiate by default (instantiate variant keys, not set keys). */
	defaultVariant?: { name: string; key: string; nodeId?: string };
	/** Non-variant component properties (BOOLEAN / TEXT / INSTANCE_SWAP / SLOT), when known. */
	properties?: Array<{ name: string; type: string }>;
	/** "local" (this file) or the library file key it came from */
	source: string;
	/** Small, square and vector-only: an icon, wherever it lives in the file. */
	iconLike?: boolean;
}

export type NeedStatus = "matched" | "possible" | "gap";

/**
 * The variant a person would reach for first: the one whose values say
 * "Default" most often (State=Default, Shape=Default …); ties keep source order.
 */
export function pickDefaultVariant<T extends { name: string }>(variants: T[]): T | undefined {
	let best: T | undefined;
	let bestScore = -1;
	for (const v of variants) {
		const score = (v.name.match(/=\s*Default\b/gi) ?? []).length;
		if (score > bestScore) {
			best = v;
			bestScore = score;
		}
	}
	return best;
}

export interface Candidate {
	name: string;
	key: string;
	nodeId?: string;
	type: CatalogEntry["type"];
	source: string;
	score: number;
	/** Why it matched: the need words found in the component */
	matchedOn: string[];
	variantAxes?: CatalogEntry["variantAxes"];
	defaultVariant?: CatalogEntry["defaultVariant"];
}

export interface NeedResolution {
	need: string;
	status: NeedStatus;
	component?: Candidate;
	candidates: Candidate[];
	/** For a match: other components that fit the same words ("Toggle Group" next to "Toggle"). */
	alsoConsider?: string[];
	/**
	 * Set when no component is named for the need and the candidates come from a
	 * wider reading: "text-content" = it's text (a statistic, a quote, a product
	 * name), so the system's text components are offered; "broader-concept" = a
	 * more general component (a text input for a search field).
	 */
	via?: "text-content" | "broader-concept";
}

export const MATCH_THRESHOLD = 0.75;
export const POSSIBLE_THRESHOLD = 0.34;

const STOPWORDS = new Set([
	"a", "an", "the", "and", "or", "of", "for", "with", "to", "in", "on", "at", "by",
	"my", "your", "our", "their", "this", "that", "these", "those", "some", "any",
	"component", "components", "ui", "element", "widget", "item", "default", "new",
	"primary", "secondary", "tertiary", "small", "medium", "large", "sm", "md", "lg", "xl",
	"variant", "style", "type", "state", "basic", "simple", "standard",
]);

/**
 * Words that name the same UI concept. Each group maps to its first entry.
 * Keep groups tight: merging distinct concepts (e.g. select vs. menu) would
 * turn gaps into false matches.
 */
const SYNONYM_GROUPS: string[][] = [
	["button", "btn", "cta"],
	["input", "textfield", "textinput", "field", "textbox"],
	["textarea", "multiline"],
	["select", "dropdown", "combobox", "picker", "listbox"],
	["checkbox", "check"],
	["radio", "radiobutton", "radiogroup"],
	["toggle", "switch"],
	["modal", "dialog", "popup", "lightbox"],
	["drawer", "sheet", "sidesheet", "bottomsheet"],
	["tooltip", "hint"],
	["popover", "flyout"],
	["badge", "tag", "chip", "pill", "label"],
	["avatar", "profilepicture", "userimage", "profilephoto"],
	["card", "tile"],
	["tab", "tabs", "tabbar"],
	["navbar", "navigation", "nav", "topbar", "appbar", "header"],
	["sidebar", "sidenav", "rail"],
	["breadcrumb", "breadcrumbs"],
	["pagination", "pager", "paginator"],
	["toast", "snackbar", "notification"],
	["alert", "banner", "callout", "inlinemessage"],
	["spinner", "loader", "loading"],
	["progress", "progressbar", "meter"],
	["slider", "range"],
	["table", "datatable", "datagrid", "grid"],
	["list", "listitem", "row"],
	["menu", "menuitem", "contextmenu"],
	["accordion", "collapse", "disclosure", "expander"],
	["divider", "separator", "rule"],
	["icon", "glyph", "symbol"],
	["link", "anchor", "hyperlink"],
	["search", "searchbar", "searchfield"],
	// A calendar is usually a separate component (often a part OF a date picker).
	["datepicker", "date"],
	["calendar"],
	["stepper", "steps", "wizard"],
	["skeleton", "placeholder", "shimmer"],
	["footer", "bottombar"],
	["image", "img", "picture", "photo", "thumbnail", "media"],
	["heading", "title", "headline"],
	["empty", "emptystate", "zerostate"],
	["upload", "dropzone", "fileupload"],
];

const CANON = new Map<string, string>();
for (const group of SYNONYM_GROUPS) for (const w of group) CANON.set(w, group[0]);

/** Compounds written as two words in needs ("date picker", "text field"). */
const COMPOUNDS: Array<[string, string]> = [
	["date picker", "datepicker"],
	["text field", "textfield"],
	["text input", "textinput"],
	["text area", "textarea"],
	["radio button", "radiobutton"],
	["check box", "checkbox"],
	["nav bar", "navbar"],
	["tab bar", "tabbar"],
	["app bar", "appbar"],
	["top bar", "topbar"],
	["side nav", "sidenav"],
	["search bar", "searchbar"],
	["search field", "searchfield"],
	["progress bar", "progressbar"],
	["data table", "datatable"],
	["data grid", "datagrid"],
	["list item", "listitem"],
	["list row", "listitem"],
	["menu item", "menuitem"],
	["empty state", "emptystate"],
	["zero state", "zerostate"],
	["file upload", "fileupload"],
	["drop zone", "dropzone"],
	["bottom sheet", "bottomsheet"],
	["side sheet", "sidesheet"],
	["profile picture", "profilepicture"],
	["profile photo", "profilephoto"],
	["context menu", "contextmenu"],
	["inline message", "inlinemessage"],
];

/**
 * Role words, used only when matching a plain-language need to a component
 * (figma_resolve_components and the audit's name checks). They say what a
 * piece of content IS FOR: a standfirst (dek) is the paragraph under a
 * headline; a caption or a paragraph is set with the system's plain text
 * component; a keyboard shortcut is shown with Kbd. Kept out of the shared
 * table above, which also pairs Figma and code libraries and decides what
 * counts as re-implementing a component in code — "Subtitle" in a codebase is
 * not the system's "Dek".
 */
const ROLE_GROUPS: string[][] = [
	["text", "paragraph", "bodytext", "caption"],
	["dek", "deck", "standfirst", "subheadline", "subheading", "subtitle", "strapline", "lede"],
	["kbd", "shortcut", "hotkey", "keycap", "keystroke", "keybinding"],
];
const ROLE_CANON = new Map<string, string>();
for (const group of ROLE_GROUPS) for (const w of group) ROLE_CANON.set(w, group[0]);
const ROLE_COMPOUNDS: Array<[string, string]> = [
	["body text", "bodytext"],
	["body copy", "bodytext"],
	["keyboard shortcut", "shortcut"],
	["keyboard hint", "kbd"],
	["keyboard key", "kbd"],
	["shortcut hint", "shortcut"],
	["key cap", "keycap"],
	["hot key", "hotkey"],
	["call to action", "cta"],
];

function singular(w: string): string {
	if (w.endsWith("s") && CANON.has(w.slice(0, -1))) return w.slice(0, -1);
	if (w.length > 4 && w.endsWith("ies")) return `${w.slice(0, -3)}y`;
	if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") && !w.endsWith("us")) return w.slice(0, -1);
	return w;
}

/** Lowercase, join known compounds, split camelCase / separators, canonicalize. */
export function tokenize(text: string): string[] {
	return tokenizeDetailed(text).map((t) => t.canon);
}

/**
 * Tokens with both their literal (singularised) form and their synonym-group
 * canon. `roles` also applies the role words (need ↔ component matching only).
 */
export function tokenizeDetailed(text: string, roles = false): Array<{ raw: string; canon: string }> {
	let t = ` ${text
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")} `;
	if (roles) for (const [two, one] of ROLE_COMPOUNDS) t = t.replaceAll(` ${two} `, ` ${one} `);
	for (const [two, one] of COMPOUNDS) t = t.replaceAll(` ${two} `, ` ${one} `);
	const out: Array<{ raw: string; canon: string }> = [];
	const seen = new Set<string>();
	for (const word of t.split(" ")) {
		if (!word || /^\d+$/.test(word)) continue;
		const w = singular(word);
		if (STOPWORDS.has(w) || STOPWORDS.has(word)) continue;
		const canon = CANON.get(w) ?? CANON.get(word) ?? (roles ? ROLE_CANON.get(w) ?? ROLE_CANON.get(word) : undefined) ?? w;
		if (seen.has(canon + "|" + w)) continue;
		seen.add(canon + "|" + w);
		out.push({ raw: w, canon });
	}
	return out;
}

/**
 * Folder words that mark a component as an asset or an example rather than a
 * reusable UI component (common across design systems). A match inside one of
 * these is down-weighted unless the need itself asks for that kind of thing.
 */
const ASSET_FOLDERS = /^(icons?|iconography|glyphs?|illustrations?|logos?|assets?|emojis?|flags?|avatars? images?|images?|graphics?)$/;
const EXAMPLE_FOLDERS = /^(blocks?|examples?|patterns?|templates?|demos?|recipes?|samples?|showcase|playground|docs?|documentation)$/;

type ComponentTerms = ReturnType<typeof computeComponentTerms>;
// Terms are read once per catalog entry: every need (and every UI word the audit
// checks) is scored against every entry, and tokenising dominates that.
const TERMS = new WeakMap<CatalogEntry, ComponentTerms>();
function componentTerms(entry: CatalogEntry): ComponentTerms {
	let t = TERMS.get(entry);
	if (!t) {
		t = computeComponentTerms(entry);
		TERMS.set(entry, t);
	}
	return t;
}

function computeComponentTerms(entry: CatalogEntry) {
	// The last path segment of "Forms/Inputs/Text Field" is the component's
	// real name; earlier segments are folders and count for less.
	const segments = entry.name.split("/").map((s) => s.trim()).filter(Boolean);
	const baseDetailed = tokenizeDetailed(segments[segments.length - 1] ?? entry.name, true);
	const base = new Set(baseDetailed.map((t) => t.canon));
	const baseRaw = new Set(baseDetailed.map((t) => t.raw));
	const pathDetailed = tokenizeDetailed(segments.slice(0, -1).join(" "), true);
	const path = new Set(pathDetailed.map((t) => t.canon));
	const pathRaw = new Set(pathDetailed.map((t) => t.raw));
	const folderWords = segments.slice(0, -1).flatMap((seg) => seg.toLowerCase().split(/[^a-z]+/).filter(Boolean));
	const inAssetFolder = folderWords.some((w) => ASSET_FOLDERS.test(w));
	const inExampleFolder = folderWords.some((w) => EXAMPLE_FOLDERS.test(w));
	const roleTokens = (text: string) => tokenizeDetailed(text, true).map((t) => t.canon);
	const desc = new Set(roleTokens(entry.description ?? ""));
	const variants = new Set(
		roleTokens(
			(entry.variantAxes ?? [])
				.flatMap((a) => [a.name, ...a.values])
				.join(" "),
		),
	);
	return { base, baseRaw, baseTokens: baseDetailed, path, pathRaw, desc, variants, depth: segments.length, folderWords, inAssetFolder, inExampleFolder };
}

/**
 * Score in [0, 1]. Dominated by the need's words appearing in the component's
 * own name; folder path, variant values and description add supporting weight.
 */
export function scoreMatch(needTokens: string[] | string, entry: CatalogEntry): { score: number; matchedOn: string[]; depth: number } {
	const need = typeof needTokens === "string" ? tokenizeDetailed(needTokens, true) : needTokens.map((t) => ({ raw: t, canon: t }));
	const { base, baseRaw, path, pathRaw, desc, variants, depth, folderWords } = componentTerms(entry);
	if (need.length === 0) return { score: 0, matchedOn: [], depth };
	let total = 0;
	let nameHits = 0;
	const matchedOn: string[] = [];
	for (const t of need) {
		let w = 0;
		if (baseRaw.has(t.raw)) w = 1; // the component's own word
		else if (base.has(t.canon)) w = 0.8; // a synonym of it
		else if (pathRaw.has(t.raw)) w = 0.8; // the need names the folder ("check icon" → Icons/Check)
		else if (entry.iconLike && /^(icons?|glyphs?|symbols?)$/.test(t.raw)) w = 0.8; // an icon, by its shape
		else if (variants.has(t.canon)) w = 0.5;
		else if (path.has(t.canon)) w = 0.45;
		else if (desc.has(t.canon)) w = 0.35;
		if (w > 0) matchedOn.push(t.raw);
		if (w >= 0.45) nameHits++;
		total += w;
	}
	let score = total / need.length;
	// Prose alone never makes a candidate: descriptions mention many things.
	if (nameHits === 0) score = Math.min(score, 0.3);
	// A component whose name has words the need doesn't mention is a weaker fit
	// ("Icon Button" for "button"), but only slightly — variants absorb a lot.
	const needCanon = new Set(need.map((t) => t.canon));
	const extraBase = [...base].filter((t) => !needCanon.has(t)).length;
	if (base.size > 0 && extraBase > 0) score *= 1 - Math.min(0.25, (extraBase / base.size) * 0.25);
	// Assets and examples aren't the component itself, unless that's what was asked for.
	const needWords = new Set(need.map((t) => t.raw));
	const askedForIcon = [...needWords].some((w) => /^(icons?|glyphs?|symbols?)$/.test(w));
	const inAsset =
		(folderWords.some((w) => ASSET_FOLDERS.test(w)) && !folderWords.some((w) => needWords.has(w.replace(/s$/, "")))) ||
		(entry.iconLike === true && !askedForIcon);
	const inExample = folderWords.some((w) => EXAMPLE_FOLDERS.test(w)) && !folderWords.some((w) => needWords.has(w.replace(/s$/, "")));
	if (inAsset) score *= 0.5;
	else if (inExample) score *= 0.7;
	return { score: Math.round(score * 1000) / 1000, matchedOn, depth };
}

/**
 * Components a team has retired or hidden: an "archive"/"deprecated" folder or
 * name, or Figma's private-component prefixes ("_" / "."). Never offered.
 */
export function isRetired(entry: CatalogEntry): boolean {
	const segments = entry.name.split("/").map((s) => s.trim().toLowerCase());
	if (segments.some((s) => s.startsWith("_") || s.startsWith("."))) return true;
	return segments.some((s) => /\b(archived?|deprecated|legacy|do not use|old)\b/.test(s));
}

export interface WordCoverage {
	/** Components that carry this word in their name (best first); empty = the system has none. */
	components: string[];
	/** With no match: the nearest component, if any comes close. */
	closest?: string;
}

const ICON_FOLDER = /^(icons?|iconography|glyphs?)$/;

/**
 * For each UI word ("sidebar", "search", "card"): which of the system's
 * components are that thing, by the same scoring figma_resolve_components uses
 * (names, synonyms, folders; assets and examples down-weighted; retired and
 * private components left out). Lets the audit tell "a layout frame whose name
 * happens to contain a UI word" from "a hand-built copy of a component the
 * system has".
 */
export function componentsNamedLike(words: string[], catalog: CatalogEntry[], max = 200): Record<string, WordCoverage> {
	const live = catalog.filter((e) => !isRetired(e));
	const out: Record<string, WordCoverage> = {};
	for (const word of words) {
		const isIconWord = tokenize(word).includes("icon");
		const scored: Array<{ name: string; score: number; depth: number }> = [];
		for (const entry of live) {
			let { score, depth } = scoreMatch(word, entry);
			// Icons are named by folder or by shape ("Icon/Check", "ArrowRight"), not "Icon":
			// any of them answers "does the system have icons".
			if (isIconWord && (entry.iconLike || entry.name.split("/").slice(0, -1).some((seg) => ICON_FOLDER.test(seg.trim().toLowerCase())))) {
				score = Math.max(score, MATCH_THRESHOLD);
			}
			if (score >= POSSIBLE_THRESHOLD) scored.push({ name: entry.name, score, depth });
		}
		scored.sort((a, b) => b.score - a.score || a.depth - b.depth || a.name.localeCompare(b.name));
		const components = [...new Set(scored.filter((x) => x.score >= MATCH_THRESHOLD).map((x) => x.name))].slice(0, max);
		out[word] = components.length ? { components } : scored.length ? { components: [], closest: scored[0].name } : { components: [] };
	}
	return out;
}

type Tok = { raw: string; canon: string };

/** Words that introduce a part or a condition: what follows describes the thing, it isn't the thing. */
const PART_SPLIT = /\b(?:with|without|containing|including|showing|that|which|where|when)\b/i;
/**
 * Last words that say little about the type when a more specific word comes
 * before them. A category ("standfirst paragraph", "badge text") gives way to
 * that word. A container ("chip group", "text area field") gives way too,
 * unless the system has a component for the container itself.
 */
const CATEGORY_HEADS = new Set(["text", "paragraph", "content"]);
const CONTAINER_HEADS = new Set([
	"field", "group", "list", "row", "set", "stack", "collection", "grid", "section", "area",
	"block", "control", "box", "container", "wrapper", "region", "bar",
]);
/**
 * Kinds of control the synonym table has no group for. As the head of a need
 * they simply find nothing; before another UI word they qualify it ("star
 * rating input" is not a text input), which keeps the match a question.
 */
const KIND_WORDS = new Set(["rating", "color", "colour", "swatch", "time", "file", "otp", "pin", "signature", "captcha"]);
/** Where something sits, not what it is: "footer links", "header avatar", "sidebar menu". */
const LOCATION_WORDS = new Set(["footer", "navbar", "sidebar", "header", "toolbar", "page", "hero", "section", "main", "aside"]);
/** A more general component that can stand in when the system has nothing more specific. */
const BROADER: Record<string, string> = { search: "input" };
/** Text content with no component of its own in most systems; it's set with the text components. */
const TEXT_ROLES = new Set([
	"description", "quote", "blockquote", "pullquote", "testimonial", "statistic", "stat", "metric", "kpi",
	"figure", "name", "wordmark", "tagline", "slogan", "byline", "excerpt", "summary", "intro", "introduction",
	"eyebrow", "overline", "kicker", "price", "timestamp", "footnote", "copyright", "disclaimer",
]);
/** Of those, the ones usually set large (with a heading or display style). */
const DISPLAY_ROLES = new Set(["statistic", "stat", "metric", "kpi", "figure", "name", "wordmark", "tagline", "slogan", "price"]);
/** Words that only say "a piece of text" after a role: "copyright line", "copyright notice". */
const TEXT_CARRIERS = new Set(["line", "notice", "note"]);
const TEXT_FAMILY = new Set(["text", "heading", "dek", "kicker", "eyebrow", "overline", "display", "typography", "prose", "blockquote", "quote"]);

function parseNeed(need: string): { main: Tok[]; tail: Tok[] } {
	const m = PART_SPLIT.exec(need);
	if (m && m.index > 0) {
		const main = tokenizeDetailed(need.slice(0, m.index), true);
		if (main.length) return { main, tail: tokenizeDetailed(need.slice(m.index + m[0].length), true) };
	}
	return { main: tokenizeDetailed(need, true), tail: [] };
}

const isAsset = (entry: CatalogEntry) => entry.iconLike === true || componentTerms(entry).inAssetFolder;

/** The words the system's own UI components are named with. Icons and examples name content, not kinds of UI. */
function catalogVocabulary(live: CatalogEntry[]): Set<string> {
	const v = new Set<string>();
	for (const e of live) {
		const t = componentTerms(e);
		if (isAsset(e) || t.inExampleFolder) continue;
		for (const x of t.base) v.add(x);
		for (const x of t.path) v.add(x);
	}
	return v;
}

/** How well a token matches one component (the same ladder scoreMatch uses). */
function tokenWeight(t: Tok, T: ComponentTerms, entry: CatalogEntry): number {
	if (T.baseRaw.has(t.raw)) return 1;
	if (T.base.has(t.canon)) {
		// "input" for a component called "Text Input": its own word, joined into a compound.
		const inCompound = t.raw.length >= 4 && T.baseTokens.some((b) => b.canon === t.canon && b.raw !== t.raw && b.raw.endsWith(t.raw));
		return inCompound ? 0.9 : 0.8;
	}
	if (T.pathRaw.has(t.raw)) return 0.8;
	if (entry.iconLike && /^(icons?|glyphs?|symbols?)$/.test(t.raw)) return 0.8;
	if (T.variants.has(t.canon)) return 0.5;
	if (T.path.has(t.canon)) return 0.45;
	if (T.desc.has(t.canon)) return 0.35;
	return 0;
}

/**
 * 0 unless every word of the component's name is in the need; else 1 when
 * they're the need's own words, 0.8 when some are synonyms.
 */
function containment(T: ComponentTerms, mainRaw: Set<string>, mainCanon: Set<string>): number {
	if (T.baseTokens.length === 0) return 0;
	let strength = 1;
	for (const b of T.baseTokens) {
		if (mainRaw.has(b.raw)) continue;
		if (!mainCanon.has(b.canon)) return 0;
		strength = 0.8;
	}
	return strength;
}

type Scored = Candidate & { depth: number; exact: boolean; base: Set<string>; baseRaw: Set<string>; contained: number };

export function resolveNeeds(
	needs: string[],
	catalog: CatalogEntry[],
	opts: { maxCandidates?: number } = {},
): NeedResolution[] {
	const maxCandidates = opts.maxCandidates ?? 3;
	const live = catalog.filter((e) => !isRetired(e));
	const vocabulary = catalogVocabulary(live);
	return needs.map((need) => resolveOne(need, live, vocabulary, maxCandidates));
}

function resolveOne(need: string, live: CatalogEntry[], vocabulary: Set<string>, maxCandidates: number): NeedResolution {
	const { main, tail } = parseNeed(need);
	// A component named exactly what was asked for is the answer: "tabs" is
	// Tabs, not Tab; "breadcrumbs" is not "Breadcrumbs Item".
	const literal = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
	const needLiteral = literal(need);
	const mainRaw = new Set(main.map((t) => t.raw));
	const mainCanon = new Set(main.map((t) => t.canon));
	const needWords = new Set([...main, ...tail].map((t) => t.raw));
	const askedForIcon = [...needWords].some((w) => /^(icons?|glyphs?|symbols?)$/.test(w));

	// Which words name a kind of UI, and which of them is the head (what the thing IS).
	const isUiWord = (t: Tok) =>
		CANON.has(t.raw) || CANON.has(t.canon) || ROLE_CANON.has(t.raw) || ROLE_CANON.has(t.canon) || vocabulary.has(t.canon) || KIND_WORDS.has(t.raw);
	const isType = main.map(isUiWord);
	const isLocation = main.map((t) => LOCATION_WORDS.has(t.raw) || LOCATION_WORDS.has(t.canon));
	const typeIdx = isType.map((y, i) => (y ? i : -1)).filter((i) => i >= 0);
	const hasType = typeIdx.length > 0;
	let headIdx = hasType ? typeIdx[typeIdx.length - 1] : -1;
	const demoted = new Set<number>();
	let wrapper: string | null = null; // the system's component for a demoted container word ("Field")
	if (typeIdx.length > 1) {
		const head = main[headIdx];
		const category = CATEGORY_HEADS.has(head.raw);
		if (category || CONTAINER_HEADS.has(head.raw)) {
			// Components named with the head word, and components named entirely by the other words.
			let withHead = 0;
			let withHeadName: string | null = null;
			const headWords = new Set<string>(); // every word of the components named with the head
			const headLiteral = new Set<string>(); // the same, as written
			const others: Array<{ e: CatalogEntry; c: number; base: Set<string>; literal: Set<string> }> = [];
			// The need's other words, as written. Where one of them shares the head's
			// synonym group ("text input" and "field" are both inputs), a component
			// named with that word is the other thing, not the head.
			const otherLiteral = new Set(main.filter((_, i) => i !== headIdx).map((t) => t.raw));
			for (const e of live) {
				if (isAsset(e)) continue;
				const T = componentTerms(e);
				const c = containment(T, mainRaw, mainCanon);
				if (c === 0) continue;
				if (T.baseTokens.some((b) => b.raw === head.raw || (b.canon === head.canon && !otherLiteral.has(b.raw)))) {
					if (c > withHead) {
						withHead = c;
						withHeadName = e.name;
					}
					for (const b of T.base) headWords.add(b);
					for (const b of T.baseRaw) headLiteral.add(b);
				} else others.push({ e, c, base: T.base, literal: T.baseRaw });
			}
			// A component named entirely by the other words is the specific thing asked
			// for: "text area field" is a Text Area, "text input field" a Text Input,
			// "standfirst paragraph" a Dek. Not so when it's only part of a name that has
			// the head too ("Toggle" in "toggle group", where the system has Toggle Group).
			const specific = others.some(
				(o) => ![...o.base].every((b) => headWords.has(b)) || [...o.literal].some((w) => otherLiteral.has(w) && !headLiteral.has(w)),
			);
			if (specific || (!category && withHead === 0)) {
				demoted.add(headIdx);
				headIdx = typeIdx[typeIdx.length - 2];
				if (!category) wrapper = withHeadName;
			}
		}
	}
	const head = headIdx >= 0 ? main[headIdx] : null;

	const scored: Scored[] = [];
	for (const entry of live) {
		const T = componentTerms(entry);
		const contained = containment(T, mainRaw, mainCanon);
		const namedByHead = !!head && contained > 0 && T.base.has(head.canon);
		let total = 0;
		let weights = 0;
		let nameHits = 0;
		let extras = 0;
		const matchedOn: string[] = [];
		main.forEach((t, i) => {
			const w = tokenWeight(t, T, entry);
			if (w > 0) matchedOn.push(t.raw);
			let k: number;
			if (!hasType) k = 1; // no UI word at all: every word counts, as a plain overlap
			else if (demoted.has(i)) k = 0;
			else if (i === headIdx) k = 1;
			else if (isType[i]) {
				// Another UI word. Where the head already names this component: a place
				// ("footer links") is context; any other one qualifies the kind ("date
				// input", "icon button"), which keeps the match a question.
				k = namedByHead && w === 0 ? (isLocation[i] ? 0 : 0.5) : 1;
			}
			else k = w >= 0.8 ? 1 : 0; // a describing word counts only where the component's own name carries it
			if (k === 0 && w > 0) extras++;
			if (k > 0 && w >= 0.45) nameHits++;
			total += w * k;
			weights += k;
		});
		// After "with …": parts. They can't name the component, only support it: one the
		// variants or description mention is a nudge, one they don't mention costs nothing
		// (it may be a slot, a layer or a separate component; the parts check looks).
		for (const t of tail) {
			const w = T.variants.has(t.canon) ? 0.5 : T.desc.has(t.canon) ? 0.35 : 0;
			if (w > 0) {
				matchedOn.push(t.raw);
				extras++;
			}
		}
		if (weights === 0) continue;
		let score = total / weights;
		// Prose alone never makes a candidate: descriptions mention many things.
		if (nameHits === 0) score = Math.min(score, 0.3);
		// A component whose name has words the need doesn't mention is a weaker fit
		// ("Icon Button" for "button"), but only slightly — variants absorb a lot.
		const extraBase = [...T.base].filter((b) => !mainCanon.has(b)).length;
		if (T.base.size > 0 && extraBase > 0) score *= 1 - Math.min(0.25, (extraBase / T.base.size) * 0.25);
		// Assets and examples aren't the component itself, unless that's what was asked for.
		const namesFolder = T.folderWords.some((w) => needWords.has(w.replace(/s$/, "")));
		if ((T.inAssetFolder && !namesFolder) || (entry.iconLike === true && !askedForIcon)) score *= 0.5;
		else if (T.inExampleFolder && !namesFolder) score *= 0.7;
		// A describing word found in the variants ("danger" button) is a small nudge between equals.
		if (score > 0 && extras > 0) score = Math.min(1, score + Math.min(0.04, extras * 0.02));
		score = Math.round(score * 1000) / 1000;
		if (score <= 0) continue;
		scored.push({
			name: entry.name,
			key: entry.key,
			nodeId: entry.nodeId,
			type: entry.type,
			source: entry.source,
			score,
			matchedOn,
			variantAxes: entry.variantAxes,
			defaultVariant: entry.defaultVariant,
			depth: T.depth,
			exact: literal(entry.name.split("/").pop() ?? entry.name) === needLiteral,
			base: T.base,
			baseRaw: T.baseRaw,
			contained,
		});
	}
	// Higher score first; among near-equals, the less nested component (a
	// top-level "Tooltip" over "Charts / Tooltip") — a sub-part or a usage
	// example lives deeper than the component itself.
	scored.sort((a, b) => b.score - a.score || Number(b.exact) - Number(a.exact) || a.depth - b.depth || a.name.localeCompare(b.name));
	const best = scored[0];
	const strip = ({ depth, exact, base, baseRaw, contained, ...c }: Scored): Candidate => c;
	// A rival is another component about as good. Not one that is the best plus
	// more words ("NavigationMenu Link" next to "NavigationMenu"): that's a part of it.
	// The added word may be one that isn't counted ("Select Item", "Tabs Tab"), so
	// the names as written are compared too.
	const leaf = (n: string) => (n.split("/").pop() ?? n).trim().toLowerCase();
	const isPartOf = (c: Scored, b: Scored) =>
		(c.base.size > b.base.size && [...b.base].every((x) => c.base.has(x))) ||
		(c.baseRaw.size === b.baseRaw.size && [...b.baseRaw].every((x) => c.baseRaw.has(x)) && leaf(c.name).startsWith(`${leaf(b.name)} `));
	const rivals = best ? scored.filter((c) => c !== best && c.name !== best.name && c.score >= best.score - 0.05 && !isPartOf(c, best)) : [];
	// Not a tie when the best is the only exact name among its rivals, or it's
	// strictly less nested than all of them.
	const tie = best?.exact ? rivals.some((c) => c.exact && c.depth <= best.depth) : rivals.some((c) => c.depth <= best.depth);

	// Among near-equals, the alternatives come before their parts: for "dropdown"
	// that is Combobox, Select, then Combobox Item. (The question put to a person
	// offers the first two.)
	const near = best ? scored.filter((c) => c === best || c.score >= best.score - 0.05) : [];
	const isPart = (c: Scored) => c !== best && near.some((o) => o !== c && isPartOf(c, o));
	const ordered = [...near.filter((c) => !isPart(c)), ...near.filter(isPart), ...scored.slice(near.length)];
	const candidates = ordered.slice(0, maxCandidates).map(strip);
	let status: NeedStatus = "gap";
	if (best && best.score >= MATCH_THRESHOLD) status = tie ? "possible" : "matched";
	else if (best && best.score >= POSSIBLE_THRESHOLD) status = "possible";

	// A place is where something sits, not what it is. When a place is the need's
	// only UI word and nothing matched outright ("top bar product name" found the
	// navigation components), read the rest on its own.
	const placeOnly = status === "possible" && hasType && typeIdx.every((i) => isLocation[i]);
	if (status === "gap" || placeOnly) {
		const wider = widerReading(placeOnly ? main.filter((_, i) => !isLocation[i]) : main, live, maxCandidates);
		if (wider) return { need, ...wider };
	}
	// Where words of the need were set aside, name the close alternatives: for "three-way
	// toggle" the Toggle Group, for "text area field" the Field that can wrap it.
	const setAside = demoted.size > 0 || main.some((t, i) => !isType[i]) || tail.length > 0;
	const alsoConsider =
		status === "matched" && setAside
			? [...new Set([...(wrapper ? [wrapper] : []), ...scored.filter((c) => c !== best && c.score >= MATCH_THRESHOLD).map((c) => c.name)])]
					.filter((n) => n !== best.name)
					.slice(0, 2)
			: [];
	return {
		need,
		status,
		...(status === "matched" ? { component: candidates[0] } : {}),
		candidates: status === "gap" ? candidates.filter((c) => c.score >= POSSIBLE_THRESHOLD / 2) : candidates,
		...(alsoConsider.length ? { alsoConsider } : {}),
	};
}

/**
 * Nothing is named for the need. Two wider readings still point at real
 * components, and are only ever offered as "possible" (a person or the agent
 * confirms; nothing is matched outright):
 *  - a more general component: a search field is a text input with a role;
 *  - text content: a statistic, a quote or a product name has no component in
 *    most systems. It's set with the system's text components.
 */
function widerReading(main: Tok[], live: CatalogEntry[], maxCandidates: number): Pick<NeedResolution, "status" | "candidates" | "via"> | null {
	if (main.length === 0) return null;
	const toCandidate = (entry: CatalogEntry, score: number, matchedOn: string[]): Candidate & { depth: number } => ({
		name: entry.name,
		key: entry.key,
		nodeId: entry.nodeId,
		type: entry.type,
		source: entry.source,
		score,
		matchedOn,
		variantAxes: entry.variantAxes,
		defaultVariant: entry.defaultVariant,
		depth: componentTerms(entry).depth,
	});
	const finish = (list: Array<Candidate & { depth: number }>, via: NeedResolution["via"]) => {
		if (list.length === 0) return null;
		list.sort((a, b) => b.score - a.score || a.depth - b.depth || a.name.localeCompare(b.name));
		return { status: "possible" as const, candidates: list.slice(0, maxCandidates).map(({ depth, ...c }) => c), via };
	};

	for (const t of main) {
		const broader = BROADER[t.canon];
		if (!broader) continue;
		// The general component itself ("Text Input", "Field") ahead of its specialisations ("Number Input").
		const list: Array<Candidate & { depth: number }> = [];
		for (const e of live) {
			const T = componentTerms(e);
			if (isAsset(e) || T.inExampleFolder || !T.base.has(broader)) continue;
			list.push(toCandidate(e, T.base.size === 1 ? 0.5 : 0.4, [t.raw]));
		}
		const out = finish(list, "broader-concept");
		if (out) return out;
	}

	// The role is the last word, or the one before a word that only says "text".
	const before = main[main.length - 2];
	const carried = before && TEXT_CARRIERS.has(main[main.length - 1].raw) && TEXT_ROLES.has(before.raw);
	const last = carried ? before : main[main.length - 1];
	if (TEXT_ROLES.has(last.raw) || TEXT_FAMILY.has(last.canon)) {
		const display = DISPLAY_ROLES.has(last.raw) || last.canon === "heading";
		const list: Array<Candidate & { depth: number }> = [];
		for (const e of live) {
			const T = componentTerms(e);
			if (isAsset(e) || T.inExampleFolder || T.base.size === 0) continue;
			if (![...T.base].every((b) => TEXT_FAMILY.has(b))) continue;
			// Large roles lead with headings, running text with text; a description that
			// names the role vouches for its component.
			const isHeading = T.base.has("heading") || T.base.has("display");
			const isText = T.base.has("text");
			const rank = display ? (isHeading ? 0.5 : isText ? 0.45 : 0.4) : isText ? 0.5 : T.base.has("dek") ? 0.48 : isHeading ? 0.42 : 0.4;
			const vouched = T.desc.has(last.canon);
			list.push(toCandidate(e, vouched ? 0.6 : rank, vouched ? [last.raw] : []));
		}
		return finish(list, "text-content");
	}
	return null;
}

export interface LibraryPair {
	figma: { name: string; key: string; nodeId?: string; source: string };
	code: string;
	/** exact = same name; normalized = same words; concept = same UI concept via synonyms */
	matchedBy: "exact" | "normalized" | "concept";
}

/**
 * Pair a Figma library's components with a code library's components by name.
 * Exact name first, then the same words ignoring case/punctuation/path, then
 * the same UI concept (synonym table) — and only when that concept maps to
 * exactly one component on each side, so nothing gets force-paired.
 */
export function pairLibraries(figma: CatalogEntry[], code: string[]) {
	const live = figma.filter((f) => !isRetired(f));
	const base = (n: string) => n.split("/").pop()!.trim();
	const norm = (n: string) => base(n).toLowerCase().replace(/[^a-z0-9]+/g, "");
	const pairs: LibraryPair[] = [];
	const usedF = new Set<CatalogEntry>();
	const usedC = new Set<string>();
	const take = (f: CatalogEntry, c: string, matchedBy: LibraryPair["matchedBy"]) => {
		pairs.push({ figma: { name: f.name, key: f.key, nodeId: f.nodeId, source: f.source }, code: c, matchedBy });
		usedF.add(f);
		usedC.add(c);
	};
	// When several Figma components share a name (the component itself, an icon
	// of it, a sub-part, a usage example), pair the code component with the one
	// that IS the component: not an asset or example, then the least nested.
	const rank = (f: CatalogEntry) => {
		const segs = f.name.split("/").map((x) => x.trim()).filter(Boolean);
		const folders = segs.slice(0, -1).flatMap((x) => x.toLowerCase().split(/[^a-z]+/).filter(Boolean));
		const asset = f.iconLike || folders.some((w) => ASSET_FOLDERS.test(w)) ? 2 : folders.some((w) => EXAMPLE_FOLDERS.test(w)) ? 1 : 0;
		return asset * 100 + segs.length;
	};
	// An icon or illustration of a thing is never the counterpart of a UI component.
	const ordered = [...live].filter((f) => rank(f) < 200).sort((a, b) => rank(a) - rank(b));
	for (const f of ordered) {
		const c = code.find((x) => !usedC.has(x) && x === base(f.name));
		if (c) take(f, c, "exact");
	}
	for (const f of ordered) {
		if (usedF.has(f)) continue;
		const c = code.find((x) => !usedC.has(x) && norm(x) === norm(f.name));
		if (c) take(f, c, "normalized");
	}
	const key = (n: string) => tokenize(base(n)).join(" ");
	const byKeyF = new Map<string, CatalogEntry[]>();
	for (const f of ordered) if (!usedF.has(f)) byKeyF.set(key(f.name), [...(byKeyF.get(key(f.name)) ?? []), f]);
	const byKeyC = new Map<string, string[]>();
	for (const c of code) if (!usedC.has(c)) byKeyC.set(key(c), [...(byKeyC.get(key(c)) ?? []), c]);
	for (const [k, fs] of byKeyF) {
		const cs = byKeyC.get(k);
		if (k && fs.length === 1 && cs?.length === 1) take(fs[0], cs[0], "concept");
	}
	return {
		pairs,
		figmaOnly: live.filter((f) => !usedF.has(f)).map((f) => ({ name: f.name, key: f.key, nodeId: f.nodeId, source: f.source })),
		codeOnly: code.filter((c) => !usedC.has(c)),
		retiredInFigma: figma.filter((f) => isRetired(f)).map((f) => f.name),
	};
}
