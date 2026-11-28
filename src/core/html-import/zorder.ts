/**
 * Z-order (spec §8.3). Figma paints children in list order and a subtree can't interleave with
 * its parent's siblings; browsers paint by stacking contexts. So the order comes from Chrome's
 * paint order (DOMSnapshot `po`, carried in the spec meta): siblings are sorted by it, and a
 * descendant that the browser paints above a later sibling of its ancestor (or below its
 * ancestor's own background) is hoisted to the level where Figma can place it, unless a clipping
 * ancestor would be lost on the way.
 *
 * Without a snapshot, synthesizePaintOrder() estimates `po` from computed styles (CSS 2.1
 * Appendix E) and the same rules apply (`zOrder: "approximated"`).
 *
 * Order of use (frame-spec.ts): synthesize (fallback only) → sortByPaintOrder → hoistOverlays →
 * layout inference → orderChildren.
 */

import { overlaps, sv, unionBox } from "./spec-util.js";
import { warnSpec } from "./spec-warnings.js";
import type {
	Box,
	FrameSpec,
	FrameSpecRoot,
	SpecNode,
	SpecNodeMeta,
} from "./types.js";
import type { WarningCollector } from "./warnings.js";

/** Spec §8.3 step 3: at most this many hoists per frame (OVERLAY_HOISTED). */
export const HOIST_CAP = 200;
/**
 * Overlap comparisons (one descendant against one later sibling) per frame, both passes: a page
 * controls how many there are (thousands of cards each with a z-indexed badge), and they run
 * synchronously. Past this, hoisting stops and says so; about a second of work on a laptop.
 */
export const HOIST_WORK_MAX = 10_000_000;

type MetaMap = Map<string, SpecNodeMeta>;

function key(
	meta: MetaMap,
	n: SpecNode,
	i: number,
): { pin: number; po: number; dom: number } {
	const m = meta.get(n.id);
	return { pin: m?.pin ? 0 : 1, po: m?.po ?? 0, dom: m?.dom ?? i };
}

/** Sorts one frame's children: pinned synthetic children first, then paint order, ties by DOM order. */
export function sortSiblings(f: FrameSpec, meta: MetaMap): void {
	const keyed = f.children.map((c, i) => ({ c, k: key(meta, c, i) }));
	keyed.sort(
		(a, b) => a.k.pin - b.k.pin || a.k.po - b.k.po || a.k.dom - b.k.dom,
	);
	f.children = keyed.map((x) => x.c);
}

/** Step 1 for every frame (fixed children of the root stay last). */
export function sortByPaintOrder(frame: FrameSpecRoot): void {
	const meta = frame.meta;
	if (!meta) return;
	const visit = (f: FrameSpec) => {
		for (const c of f.children) if (c.type === "FRAME") visit(c);
		if (f.isRoot) {
			const fixed = f.children.filter((c) => c.flow === "fixed");
			f.children = f.children.filter((c) => c.flow !== "fixed");
			sortSiblings(f, meta);
			const tmp: FrameSpec = { ...f, children: fixed };
			sortSiblings(tmp, meta);
			f.children.push(...tmp.children);
		} else sortSiblings(f, meta);
	};
	visit(frame.root);
}

function subtreeBox(n: SpecNode, memo: Map<string, Box>): Box {
	const hit = memo.get(n.id);
	if (hit) return hit;
	let b = n.box;
	if (n.type === "FRAME" && n.children.length && !n.clips) {
		b =
			unionBox([n.box, ...n.children.map((c) => subtreeBox(c, memo))]) ?? n.box;
	}
	memo.set(n.id, b);
	return b;
}

function minPo(n: SpecNode, meta: MetaMap, memo: Map<string, number>): number {
	const hit = memo.get(n.id);
	if (hit !== undefined) return hit;
	let v = meta.get(n.id)?.po ?? 0;
	if (n.type === "FRAME")
		for (const c of n.children) v = Math.min(v, minPo(c, meta, memo));
	memo.set(n.id, v);
	return v;
}

export interface HoistStats {
	hoisted: number;
	clipped: number;
	/** Comparisons made so far (shared by both passes through `opts.stats`). */
	work?: number;
	/** HOIST_WORK_MAX was reached: the rest of the frame keeps its order. */
	budgetHit?: boolean;
}

export interface HoistOptions {
	/**
	 * Run on the finished tree (after layout inference and orderChildren): "later siblings" are
	 * the final paint sequence (layout order, reversed for first-on-top stacks), and only
	 * descendants that are already out of flow move, so no verified layout changes.
	 */
	afterLayout?: boolean;
	/** Counts are added here (finishFrame sums both passes and reports once). */
	stats?: HoistStats;
	/** Tests: a smaller comparison budget than HOIST_WORK_MAX. */
	workMax?: number;
}

/** The order a frame's children paint in, bottom to top. */
function paintSequence(f: FrameSpec): SpecNode[] {
	const reverse =
		f.layout && f.layout.mode !== "GRID" && !!f.layout.itemReverseZIndex;
	return reverse ? [...f.children].reverse() : f.children;
}

/**
 * Step 3 escapes, bottom-up. D (a descendant of child A of P) leaves A when (a) it paints above a
 * later sibling B whose subtree overlaps it, or (b) it paints below A's own visible fill that it
 * overlaps. It moves to P as an absolute child placed by paint order, unless an ancestor between D
 * and P clips (PAINT_ORDER_CLIPPED).
 */
export function hoistOverlays(
	frame: FrameSpecRoot,
	warnings?: WarningCollector,
	opts: HoistOptions = {},
): HoistStats {
	const meta = frame.meta;
	const stats: HoistStats = opts.stats ?? { hoisted: 0, clipped: 0 };
	if (!meta) return stats;
	const before = { ...stats };
	const after = !!opts.afterLayout;
	const clippedSeen = new Set<string>();
	const poOf = (n: SpecNode) => meta.get(n.id)?.po ?? 0;

	const workMax = opts.workMax ?? HOIST_WORK_MAX;
	stats.work ??= 0;
	const spend = (n: number): boolean => {
		stats.work = (stats.work ?? 0) + n;
		if ((stats.work ?? 0) > workMax) stats.budgetHit = true;
		return !stats.budgetHit;
	};

	/** Scans P's children from index `from`; on a hoist returns A's index and the moved node. */
	const tryParent = (
		P: FrameSpec,
		from: number,
	): { i: number; D: SpecNode } | null => {
		const boxMemo = new Map<string, Box>();
		const minMemo = new Map<string, number>();
		const kids = after ? paintSequence(P) : P.children;
		const suffixMin: number[] = new Array(kids.length + 1).fill(
			Number.POSITIVE_INFINITY,
		);
		for (let i = kids.length - 1; i >= 0; i--)
			suffixMin[i] = Math.min(
				suffixMin[i + 1] as number,
				minPo(kids[i] as SpecNode, meta, minMemo),
			);
		for (let i = from; i < kids.length; i++) {
			const A = kids[i] as SpecNode;
			if (A.type !== "FRAME" || !A.children.length || A.flow === "fixed")
				continue;
			const poA = poOf(A);
			const laterMin = suffixMin[i + 1] as number;
			// Walk A's descendants with the clip state of the path from A down.
			const stack: Array<{
				node: SpecNode;
				parent: FrameSpec;
				clipped: boolean;
			}> = A.children.map((c) => ({
				node: c,
				parent: A,
				clipped: A.clips,
			}));
			while (stack.length) {
				const {
					node: D,
					parent,
					clipped,
				} = stack.pop() as (typeof stack)[number];
				const m = meta.get(D.id);
				const poD = m?.po ?? 0;
				let escapes = false;
				if (!spend(1)) return null;
				if (!m?.pin && (!after || D.flow === "abs")) {
					if (poD > laterMin) {
						if (!spend(kids.length - i - 1)) return null;
						for (let j = i + 1; j < kids.length && !escapes; j++) {
							const B = kids[j] as SpecNode;
							if (
								poD > minPo(B, meta, minMemo) &&
								overlaps(D.box, subtreeBox(B, boxMemo))
							)
								escapes = true;
						}
					}
					if (!escapes && poD < poA && A.fills.length && overlaps(A.box, D.box))
						escapes = true;
				}
				if (escapes) {
					if (clipped) {
						if (!clippedSeen.has(D.id)) {
							clippedSeen.add(D.id);
							stats.clipped++;
						}
						continue;
					}
					if (stats.hoisted >= HOIST_CAP) continue;
					parent.children = parent.children.filter((c) => c !== D);
					D.flow = "abs";
					D.inset = { left: D.box.x - P.box.x, top: D.box.y - P.box.y };
					if (m) m.hoisted = true;
					P.children.push(D);
					if (after) {
						// The tree is final: give D its place as an absolute child of P now.
						D.child = {
							positioning: P.layout ? "ABSOLUTE" : "AUTO",
							sizingH: D.child?.sizingH === "HUG" ? "HUG" : "FIXED",
							sizingV: D.child?.sizingV === "HUG" ? "HUG" : "FIXED",
							constraints: { horizontal: "MIN", vertical: "MIN" },
						};
					}
					stats.hoisted++;
					return { i, D };
				}
				if (D.type === "FRAME")
					for (const c of D.children)
						stack.push({ node: c, parent: D, clipped: clipped || D.clips });
			}
		}
		return null;
	};

	const resort = (P: FrameSpec) => {
		if (after) {
			orderFrame(P, meta);
			return;
		}
		if (P.isRoot) {
			const fixed = P.children.filter((c) => c.flow === "fixed");
			P.children = P.children.filter((c) => c.flow !== "fixed");
			sortSiblings(P, meta);
			P.children.push(...fixed);
		} else sortSiblings(P, meta);
	};
	const visit = (P: FrameSpec) => {
		for (const c of [...P.children]) if (c.type === "FRAME") visit(c);
		if (stats.budgetHit) return;
		if (!after) sortSiblings(P, meta);
		let guard = 0;
		let from = 0;
		while (guard++ < HOIST_CAP + 1) {
			const hit = tryParent(P, from);
			if (!hit) break;
			resort(P);
			if (stats.hoisted >= HOIST_CAP || stats.budgetHit) break;
			// First pass: sortSiblings is stable, so only D moved, and no child before
			// min(A, D) can gain an escape (D's box and paint order were inside A's). Resume
			// there instead of rescanning P. After layout, orderFrame can reorder others too.
			if (after) from = 0;
			else {
				const d = P.children.indexOf(hit.D);
				from = Math.max(0, Math.min(hit.i, d < 0 ? hit.i : d));
			}
		}
	};
	visit(frame.root);
	if (warnings)
		reportHoists(
			{
				hoisted: stats.hoisted - before.hoisted,
				clipped: stats.clipped - before.clipped,
				budgetHit: stats.budgetHit && !before.budgetHit,
			},
			warnings,
		);
	return stats;
}

/** OVERLAY_HOISTED / PAINT_ORDER_CLIPPED for a frame's hoist totals. */
export function reportHoists(
	stats: HoistStats,
	warnings?: WarningCollector,
): void {
	if (stats.hoisted)
		warnSpec(warnings, "OVERLAY_HOISTED", {
			count: stats.hoisted,
			message: `${stats.hoisted} overlapping element${stats.hoisted === 1 ? " was" : "s were"} moved up the layer tree to keep the browser's stacking order${stats.hoisted >= HOIST_CAP ? ` (capped at ${HOIST_CAP}; the rest stay in place)` : ""}.`,
		});
	if (stats.clipped)
		warnSpec(warnings, "PAINT_ORDER_CLIPPED", { count: stats.clipped });
	if (stats.budgetHit) warnSpec(warnings, "PAINT_ORDER_PARTIAL");
}

function zIndexOf(style: Readonly<Record<string, string>>): number | null {
	const z = sv(style, "zi");
	if (z === "auto") return null;
	const n = Number.parseInt(z, 10);
	return Number.isFinite(n) ? n : null;
}

/** Stacking-context roots from computed styles (spec §8.3 fallback). */
export function isStackingContext(
	style: Readonly<Record<string, string>>,
	m: SpecNodeMeta | undefined,
	parentStyle: Readonly<Record<string, string>>,
): boolean {
	const pos = sv(style, "po");
	const z = zIndexOf(style);
	if ((pos === "relative" || pos === "absolute") && z !== null) return true;
	if (pos === "fixed" || pos === "sticky") return true;
	const op = Number.parseFloat(sv(style, "op"));
	if (Number.isFinite(op) && op < 1) return true;
	if (m?.transformed) return true;
	if (sv(style, "fi") !== "none" || sv(style, "bf") !== "none") return true;
	if (sv(style, "mbm") !== "normal") return true;
	const pd = sv(parentStyle, "d");
	if (z !== null && /flex|grid/.test(pd)) return true;
	return false;
}

/**
 * Fallback paint order (no DOMSnapshot): CSS 2.1 Appendix E per stacking context — negative z
 * (by z, then DOM) → in-flow non-positioned → floats → positioned / z auto or 0 (DOM) → positive z.
 * Writes synthetic `po` values into the meta so the primary rules apply unchanged.
 */
export function synthesizePaintOrder(frame: FrameSpecRoot): void {
	const meta = frame.meta;
	if (!meta) return;
	let counter = 0;
	const styleOf = (n: SpecNode) => meta.get(n.id)?.style ?? {};
	const setPo = (n: SpecNode) => {
		const m = meta.get(n.id);
		if (m) m.po = ++counter;
	};
	interface Layer {
		node: SpecNode;
		parentStyle: Readonly<Record<string, string>>;
		z: number;
		dom: number;
	}
	const paintContext = (root: SpecNode) => {
		setPo(root);
		if (root.type !== "FRAME") return;
		const neg: Layer[] = [];
		const zero: Layer[] = [];
		const pos: Layer[] = [];
		const flow: SpecNode[] = [];
		const floats: SpecNode[] = [];
		const gather = (f: FrameSpec) => {
			const ps = styleOf(f);
			for (const c of f.children) {
				const st = styleOf(c);
				const m = meta.get(c.id);
				const position = sv(st, "po");
				const positioned = position !== "static" && position !== "";
				const dom = m?.dom ?? 0;
				if (m?.pin) {
					flow.push(c);
					continue;
				}
				if (positioned || isStackingContext(st, m, ps)) {
					const z = zIndexOf(st) ?? 0;
					const layer = { node: c, parentStyle: ps, z, dom };
					if (z < 0) neg.push(layer);
					else if (z === 0) zero.push(layer);
					else pos.push(layer);
					continue;
				}
				if (sv(st, "fl") !== "none") {
					floats.push(c);
					continue;
				}
				flow.push(c);
				if (c.type === "FRAME") gather(c);
			}
		};
		gather(root);
		const byZ = (a: Layer, b: Layer) => a.z - b.z || a.dom - b.dom;
		for (const l of neg.sort(byZ)) paintContext(l.node);
		for (const n of flow) setPo(n);
		for (const n of floats) paintContext(n);
		for (const l of zero.sort((a, b) => a.dom - b.dom)) paintContext(l.node);
		for (const l of pos.sort(byZ)) paintContext(l.node);
	};
	paintContext(frame.root);
}

function rankMap(
	nodes: readonly SpecNode[],
	meta: MetaMap,
): Map<string, number> {
	const ranked = nodes
		.map((n, i) => ({
			n,
			po: meta.get(n.id)?.po ?? 0,
			dom: meta.get(n.id)?.dom ?? i,
		}))
		.sort((a, b) => a.po - b.po || a.dom - b.dom);
	const out = new Map<string, number>();
	ranked.forEach((r, k) => {
		out.set(r.n.id, k);
	});
	return out;
}

/**
 * Final child order (spec §8.3 step 2 and 4), after layout inference: auto-layout frames keep
 * in-flow children in layout order and place absolute children by paint order (above the
 * overlapping in-flow children that paint below them); other frames sort by paint order; the
 * root keeps page-level fixed children last. Synthetic first children stay first (last when the
 * stack paints first-on-top).
 */
export function orderChildren(frame: FrameSpecRoot): void {
	const meta = frame.meta;
	if (!meta) return;
	const visit = (f: FrameSpec) => {
		for (const c of f.children) if (c.type === "FRAME") visit(c);
		orderFrame(f, meta);
	};
	visit(frame.root);
}

/** orderChildren for one frame. */
export function orderFrame(f: FrameSpec, meta: MetaMap): void {
	const pinned = f.children.filter((c) => meta.get(c.id)?.pin);
	const fixed = f.isRoot
		? f.children.filter((c) => c.flow === "fixed" && !meta.get(c.id)?.pin)
		: [];
	const rest = f.children.filter(
		(c) => !meta.get(c.id)?.pin && !(f.isRoot && c.flow === "fixed"),
	);
	let ordered: SpecNode[];
	const reverse =
		f.layout && f.layout.mode !== "GRID" && !!f.layout.itemReverseZIndex;
	if (f.layout) {
		const inflow = rest.filter((c) => c.child?.positioning !== "ABSOLUTE");
		const abs = rest.filter((c) => c.child?.positioning === "ABSOLUTE");
		const rank = rankMap(rest, meta);
		// Paint sequence bottom → top: the list itself, or its reverse when first is on top.
		const seq = reverse ? [...inflow].reverse() : [...inflow];
		const absSorted = [...abs].sort(
			(a, b) => (rank.get(a.id) as number) - (rank.get(b.id) as number),
		);
		for (const x of absSorted) {
			const rx = rank.get(x.id) as number;
			// Above everything that paints below it, but never above an overlapping child that
			// paints above it (the only case where the position in the list is visible).
			let at = -1;
			for (let i = 0; i < seq.length; i++)
				if ((rank.get((seq[i] as SpecNode).id) ?? -1) < rx) at = i;
			const blocker = seq.findIndex(
				(c) => (rank.get(c.id) ?? -1) > rx && overlaps(c.box, x.box),
			);
			if (blocker !== -1 && blocker <= at) at = blocker - 1;
			seq.splice(at + 1, 0, x);
		}
		ordered = reverse ? seq.reverse() : seq;
	} else {
		const tmp: FrameSpec = { ...f, children: rest };
		sortSiblings(tmp, meta);
		ordered = tmp.children;
	}
	if (fixed.length) {
		const tmp: FrameSpec = { ...f, children: fixed };
		sortSiblings(tmp, meta);
		fixed.splice(0, fixed.length, ...tmp.children);
	}
	f.children = reverse
		? [...ordered, ...pinned, ...fixed]
		: [...pinned, ...ordered, ...fixed];
	if (f.isRoot) {
		if (fixed.length) f.fixedChildren = fixed.length;
		else delete f.fixedChildren;
	}
}
