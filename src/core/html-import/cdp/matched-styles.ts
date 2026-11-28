/**
 * Cascade hints for CSS variables (spec §4.4.10): which `var(--x)` produced each bindable value,
 * from Chrome's own cascade (`CSS.getMatchedStylesForNode`): inline style, matched rules with
 * their authored values, `!important` flags, each rule's `@layer` chain and the rules inherited
 * from every ancestor. That is the strongest design-system signal (§10.3); the in-page matcher in
 * collector.ts is only the fallback when the CSS domain is unavailable.
 *
 * One CDP call per unique element signature (tag | class | style | parent signature, computed by
 * the collector), budgeted by varHintNodesMax / varHintMs (VAR_ATTRIBUTION_PARTIAL past either).
 * The result is names only; the caller verifies each against the computed value (VAR_RESOLVE).
 *
 * Worker-safe: talks to a PageCdp-like `send` only.
 */

import type { CascadeHintRequest, CascadeHints } from "../types.js";

/** The part of PageCdp this module uses. */
export interface CascadeCdp {
	send<T = unknown>(
		method: string,
		params?: object,
		timeoutMs?: number,
	): Promise<T>;
}

interface CdpProperty {
	name?: string;
	value?: string;
	important?: boolean;
	disabled?: boolean;
	parsedOk?: boolean;
}

interface CdpStyle {
	cssProperties?: CdpProperty[];
}

interface CdpRuleMatch {
	rule?: {
		origin?: string;
		style?: CdpStyle;
		/** Innermost layer first (CDP CSSRule.layers). */
		layers?: Array<{ text?: string }>;
	};
	matchingSelectors?: number[];
}

/** The subset of CSS.getMatchedStylesForNode's reply the winner rule reads. */
export interface MatchedStylesReply {
	inlineStyle?: CdpStyle;
	matchedCSSRules?: CdpRuleMatch[];
	inherited?: Array<{
		inlineStyle?: CdpStyle;
		matchedCSSRules?: CdpRuleMatch[];
	}>;
}

interface LayerData {
	name?: string;
	order?: number;
	subLayers?: LayerData[];
}

/** Properties that inherit (spec §4.4.10 step 5). */
export const INHERITED_PROPERTIES: ReadonlySet<string> = new Set([
	"color",
	"font-family",
	"font-size",
	"font-weight",
	"font-style",
	"line-height",
	"letter-spacing",
	"text-transform",
	"-webkit-text-fill-color",
	"text-align",
]);

const CALL_TIMEOUT_MS = 5_000;
const CONCURRENCY = 8;

// ---------------------------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------------------------

/**
 * `var(--name)` or `var(--name, fallback)` as the whole token → "--name"; anything else (calc(),
 * a literal, two tokens) → null.
 */
export function varRefOf(token: string): string | null {
	const t = token.trim();
	const m = /^var\(\s*(--[^\s,()]+)\s*(,|\))/.exec(t);
	if (!m) return null;
	// The var( must close at the very end of the token.
	let depth = 0;
	for (let i = 3; i < t.length; i++) {
		const ch = t[i];
		if (ch === "(") depth++;
		else if (ch === ")") {
			depth--;
			if (depth === 0) return i === t.length - 1 ? (m[1] as string) : null;
		}
	}
	return null;
}

/** Splits a value at top-level whitespace (parentheses and quotes kept together). */
export function splitComponents(value: string): string[] {
	const out: string[] = [];
	let cur = "";
	let depth = 0;
	let quote = "";
	for (const ch of value) {
		if (quote) {
			cur += ch;
			if (ch === quote) quote = "";
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			cur += ch;
		} else if (ch === "(") {
			depth++;
			cur += ch;
		} else if (ch === ")") {
			depth = Math.max(0, depth - 1);
			cur += ch;
		} else if (depth === 0 && /\s/.test(ch)) {
			if (cur) out.push(cur);
			cur = "";
		} else cur += ch;
	}
	if (cur) out.push(cur);
	return out;
}

/** CSS 1–4 value box shorthand → [top, right, bottom, left]. */
function box4(parts: string[]): [string, string, string, string] | null {
	if (parts.length < 1 || parts.length > 4) return null;
	const [a, b = a, c = a, d = b] = parts as [string, string?, string?, string?];
	return [a, b as string, c as string, d as string];
}

const BORDER_STYLES = new Set([
	"none",
	"hidden",
	"dotted",
	"dashed",
	"solid",
	"double",
	"groove",
	"ridge",
	"inset",
	"outset",
]);

function isWidthToken(t: string): boolean {
	return (
		/^(thin|medium|thick)$/i.test(t) ||
		/^[+-]?(\d+\.?\d*|\.\d+)(px|rem|em|%)?$/i.test(t)
	);
}

/**
 * `border[-side]` / `outline`: `<width> <style> <color>` in any order. The var() components are
 * the unknowns: with a literal width present a single var() is the color; with a literal color
 * present it's the width; two var()s read as width then color (the common authoring order).
 */
function borderComponent(
	value: string,
	want: "color" | "width",
): string | null {
	const parts = splitComponents(value);
	if (!parts.length || parts.length > 3) return null;
	const vars = parts.filter((p) => varRefOf(p));
	const literals = parts.filter((p) => !varRefOf(p));
	const hasWidth = literals.some(isWidthToken);
	const hasColor = literals.some(
		(p) => !isWidthToken(p) && !BORDER_STYLES.has(p.toLowerCase()),
	);
	let color: string | undefined;
	let width: string | undefined;
	if (vars.length === 1) {
		if (hasWidth || !hasColor) color = vars[0];
		else width = vars[0];
	} else if (vars.length === 2) {
		width = vars[0];
		color = vars[1];
	}
	if (want === "color")
		return (
			color ??
			literals.find(
				(p) => !isWidthToken(p) && !BORDER_STYLES.has(p.toLowerCase()),
			) ??
			null
		);
	return width ?? literals.find(isWidthToken) ?? null;
}

const SIDE_INDEX: Record<string, number> = {
	top: 0,
	right: 1,
	bottom: 2,
	left: 3,
};
const CORNER_INDEX: Record<string, number> = {
	"top-left": 0,
	"top-right": 1,
	"bottom-right": 2,
	"bottom-left": 3,
};

/**
 * The component of a shorthand declaration that sets longhand `prop`, or undefined when the
 * shorthand doesn't cover it (spec §5.3.4 step 2 positional mapping).
 */
export function shorthandComponent(
	shorthand: string,
	value: string,
	prop: string,
): string | null | undefined {
	let m = /^padding-(top|right|bottom|left)$/.exec(prop);
	if (m) {
		if (shorthand !== "padding") return undefined;
		const b = box4(splitComponents(value));
		return b ? b[SIDE_INDEX[m[1] as string] as number] : null;
	}
	m = /^border-(top-left|top-right|bottom-right|bottom-left)-radius$/.exec(
		prop,
	);
	if (m) {
		if (shorthand !== "border-radius") return undefined;
		const b = box4(splitComponents(value.split("/")[0] ?? ""));
		return b ? b[CORNER_INDEX[m[1] as string] as number] : null;
	}
	if (prop === "row-gap" || prop === "column-gap") {
		if (shorthand !== "gap") return undefined;
		const parts = splitComponents(value);
		if (parts.length < 1 || parts.length > 2) return null;
		return prop === "row-gap"
			? (parts[0] as string)
			: ((parts[1] ?? parts[0]) as string);
	}
	m = /^border-(top|right|bottom|left)-(color|width)$/.exec(prop);
	if (m) {
		const side = m[1] as string;
		const kind = m[2] as "color" | "width";
		if (shorthand === `border-${kind}`) {
			const b = box4(splitComponents(value));
			return b ? b[SIDE_INDEX[side] as number] : null;
		}
		if (shorthand === `border-${side}` || shorthand === "border")
			return borderComponent(value, kind);
		return undefined;
	}
	if (prop === "outline-color") {
		if (shorthand !== "outline") return undefined;
		return borderComponent(value, "color");
	}
	if (prop === "background-color") {
		if (shorthand !== "background") return undefined;
		const parts = splitComponents(value);
		return parts.length === 1 ? (parts[0] as string) : null;
	}
	return undefined;
}

interface Declaration {
	value: string;
	important: boolean;
}

/**
 * Chrome 158 reports an important declaration's value with its flag still attached
 * ("var(--x) !important", important: true); measured on the cascade fixture.
 */
function withoutImportant(v: string): string {
	return v.replace(/\s*!\s*important\s*$/i, "");
}

/** The declaration of `prop` in one style block (important beats normal; later beats earlier). */
export function declarationIn(
	style: CdpStyle | undefined,
	prop: string,
): Declaration | null {
	let best: Declaration | null = null;
	for (const p of style?.cssProperties ?? []) {
		if (!p?.name || p.disabled || p.parsedOk === false) continue;
		const raw = withoutImportant(p.value ?? "");
		let value: string | null | undefined;
		if (p.name === prop) {
			// A longhand Chrome expanded from a var() shorthand has no value of its own.
			if (!raw) continue;
			value = raw;
		} else {
			value = shorthandComponent(p.name, raw, prop);
			if (value === undefined) continue;
			if (value === null) value = raw;
		}
		const d: Declaration = { value, important: p.important === true };
		if (!best || d.important || !best.important) best = d;
	}
	return best;
}

function layerPath(
	layers: Array<{ text?: string }> | undefined,
): string | null {
	if (!layers?.length) return null;
	return [...layers]
		.reverse()
		.map((l) => (l.text ?? "").trim())
		.join(".");
}

/** CSS.getLayersForNode's tree → "a.b" → order (higher = higher priority for normal rules). */
export function layerOrderMap(
	root: LayerData | undefined,
): Map<string, number> {
	const out = new Map<string, number>();
	const visit = (n: LayerData, prefix: string, depth: number) => {
		if (depth > 32) return;
		for (const s of n.subLayers ?? []) {
			const name = (s.name ?? "").trim();
			const path = prefix ? `${prefix}.${name}` : name;
			if (typeof s.order === "number") out.set(path, s.order);
			visit(s, path, depth + 1);
		}
	};
	if (root) visit(root, "", 0);
	return out;
}

interface Candidate {
	value: string;
	important: boolean;
	inline: boolean;
	/** Layer order; unlayered = +Infinity. */
	layer: number;
	/** Position in matchedCSSRules (inline: -1). */
	index: number;
}

function candidatesIn(
	entry: { inlineStyle?: CdpStyle; matchedCSSRules?: CdpRuleMatch[] },
	prop: string,
	layers: ReadonlyMap<string, number>,
): Candidate[] {
	const out: Candidate[] = [];
	const inline = declarationIn(entry.inlineStyle, prop);
	if (inline)
		out.push({
			value: inline.value,
			important: inline.important,
			inline: true,
			layer: Number.POSITIVE_INFINITY,
			index: -1,
		});
	(entry.matchedCSSRules ?? []).forEach((m, index) => {
		if (!m?.rule || !m.matchingSelectors?.length) return;
		const d = declarationIn(m.rule.style, prop);
		if (!d) return;
		const path = layerPath(m.rule.layers);
		const layer =
			path === null
				? Number.POSITIVE_INFINITY
				: (layers.get(path) ?? layers.get(path.split(".").pop() ?? "") ?? 0);
		out.push({
			value: d.value,
			important: d.important,
			inline: false,
			layer,
			index,
		});
	});
	return out;
}

/**
 * The winning declaration (spec §4.4.10 step 4), highest first: inline !important → rule
 * !important with the lower layer first (unlayered last), ties by later position → inline normal
 * → rule normal in reverse matchedCSSRules order (Chrome's ascending priority already accounts for
 * layers, specificity and source order; VERIFY on the layers fixture).
 */
export function winner(cands: readonly Candidate[]): Candidate | null {
	if (!cands.length) return null;
	const rank = (c: Candidate): number =>
		c.important ? (c.inline ? 0 : 1) : c.inline ? 2 : 3;
	return [...cands].sort((a, b) => {
		const ra = rank(a);
		const rb = rank(b);
		if (ra !== rb) return ra - rb;
		if (ra === 1 && a.layer !== b.layer) return a.layer - b.layer;
		return b.index - a.index;
	})[0] as Candidate;
}

/**
 * Hints for one node: property → "--name" when the winning declaration (own, or for inherited
 * properties the nearest ancestor's) is exactly a var() reference.
 */
export function hintsFromMatchedStyles(
	reply: MatchedStylesReply,
	props: readonly string[],
	layers: ReadonlyMap<string, number> = new Map(),
): Record<string, string> {
	const out: Record<string, string> = {};
	for (const prop of props) {
		let win = winner(candidatesIn(reply, prop, layers));
		if (!win && INHERITED_PROPERTIES.has(prop)) {
			for (const entry of reply.inherited ?? []) {
				win = winner(candidatesIn(entry, prop, layers));
				if (win) break;
			}
		}
		const name = win ? varRefOf(win.value) : null;
		if (name) out[prop] = name;
	}
	return out;
}

// ---------------------------------------------------------------------------------------------
// Driver side
// ---------------------------------------------------------------------------------------------

async function rootNodeIds(
	cdp: CascadeCdp,
): Promise<{ document: number; html: number | null }> {
	const doc = await cdp.send<{ root?: { nodeId?: number } }>(
		"DOM.getDocument",
		{ depth: 0 },
		CALL_TIMEOUT_MS,
	);
	const document = doc?.root?.nodeId;
	if (typeof document !== "number") throw new Error("no document node");
	const q = await cdp
		.send<{ nodeId?: number }>(
			"DOM.querySelector",
			{ nodeId: document, selector: ":root" },
			CALL_TIMEOUT_MS,
		)
		.catch(() => null);
	const html = q?.nodeId;
	return { document, html: typeof html === "number" && html > 0 ? html : null };
}

/** One cheap call on documentElement; false when the CSS domain can't answer (spec §4.4.10). */
export async function cascadeAvailable(cdp: CascadeCdp): Promise<boolean> {
	try {
		const ids = await rootNodeIds(cdp);
		if (ids.html === null) return false;
		await cdp.send(
			"CSS.getMatchedStylesForNode",
			{ nodeId: ids.html },
			CALL_TIMEOUT_MS,
		);
		return true;
	} catch {
		return false;
	}
}

export interface CollectCascadeOptions {
	maxNodes: number;
	maxMs: number;
	/** Raw index → backend node id, from the DOM snapshot (one batched push instead of queries). */
	backendNodeIds?: ReadonlyMap<number, number>;
	now?: () => number;
	signal?: AbortSignal;
}

/**
 * Steps 1–6 of spec §4.4.10. Returns raw index → property → "--name"; `partial` when the
 * signature or time budget stopped it early.
 */
export async function collectCascadeHints(
	cdp: CascadeCdp,
	reqs: readonly CascadeHintRequest[],
	o: CollectCascadeOptions,
): Promise<CascadeHints> {
	const now = o.now ?? Date.now;
	const t0 = now();
	const hints = new Map<number, Record<string, string>>();
	let partial = false;
	const groups = new Map<
		string,
		{ rep: number; props: Set<string>; members: number[] }
	>();
	for (const r of reqs) {
		if (!r.props.length) continue;
		let g = groups.get(r.sig);
		if (!g) {
			if (groups.size >= o.maxNodes) {
				partial = true;
				continue;
			}
			g = { rep: r.index, props: new Set(), members: [] };
			groups.set(r.sig, g);
		}
		for (const p of r.props) g.props.add(p);
		g.members.push(r.index);
	}
	if (!groups.size) return { hints, partial };

	const ids = await rootNodeIds(cdp);
	let layers = new Map<string, number>();
	if (ids.html !== null) {
		const l = await cdp
			.send<{ rootLayer?: LayerData }>(
				"CSS.getLayersForNode",
				{ nodeId: ids.html },
				CALL_TIMEOUT_MS,
			)
			.catch(() => null);
		layers = layerOrderMap(l?.rootLayer);
	}

	const list = [...groups.values()];
	const nodeIds = new Map<number, number>();
	const backend = list
		.map((g) => ({ rep: g.rep, b: o.backendNodeIds?.get(g.rep) }))
		.filter((x): x is { rep: number; b: number } => typeof x.b === "number");
	if (backend.length) {
		try {
			const r = await cdp.send<{ nodeIds?: number[] }>(
				"DOM.pushNodesByBackendIdsToFrontend",
				{ backendNodeIds: backend.map((x) => x.b) },
				CALL_TIMEOUT_MS,
			);
			backend.forEach((x, i) => {
				const id = r?.nodeIds?.[i];
				if (typeof id === "number" && id > 0) nodeIds.set(x.rep, id);
			});
		} catch {
			// Fall back to per-node queries below.
		}
	}

	const resolveNode = async (rep: number): Promise<number | null> => {
		const known = nodeIds.get(rep);
		if (known) return known;
		const q = await cdp
			.send<{ nodeId?: number }>(
				"DOM.querySelector",
				// rep is a number we produced, so the selector carries no page data.
				{ nodeId: ids.document, selector: `[data-fh-i="${Math.floor(rep)}"]` },
				CALL_TIMEOUT_MS,
			)
			.catch(() => null);
		return typeof q?.nodeId === "number" && q.nodeId > 0 ? q.nodeId : null;
	};

	let next = 0;
	const worker = async (): Promise<void> => {
		for (;;) {
			if (o.signal?.aborted) return;
			if (now() - t0 > o.maxMs) {
				if (next < list.length) partial = true;
				return;
			}
			const g = list[next++];
			if (!g) return;
			const nodeId = await resolveNode(g.rep);
			if (nodeId === null) continue;
			let reply: MatchedStylesReply | null = null;
			try {
				reply = await cdp.send<MatchedStylesReply>(
					"CSS.getMatchedStylesForNode",
					{ nodeId },
					CALL_TIMEOUT_MS,
				);
			} catch {
				reply = null;
			}
			if (!reply) continue;
			const h = hintsFromMatchedStyles(reply, [...g.props], layers);
			if (!Object.keys(h).length) continue;
			for (const m of g.members) hints.set(m, h);
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(CONCURRENCY, list.length) }, worker),
	);
	return { hints, partial };
}
