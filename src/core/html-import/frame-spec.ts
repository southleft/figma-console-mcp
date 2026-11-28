/**
 * The per-frame refinement chain (spec §12.1 step 8: normalize → layout inference → simplify →
 * naming → z-order), in the order the stages depend on each other:
 *
 * 1. paint order: synthesized from CSS when there is no DOM snapshot (§8.3 fallback);
 * 2. siblings sorted by paint order and escapes hoisted (§8.3 steps 1, 3) — before layout, so a
 *    hoisted dropdown is an absolute child of the level that can paint it, and its old parent is
 *    verified without it;
 * 3. one post-order walk: for each container, simplify its children (§8.1), then infer and verify
 *    its layout (§7). Empty frames are tried out of the stack first and kept as "Spacer" only
 *    when the stack needs them;
 * 4. layer budget: the largest subtrees past maxLayers become rasters (§6.7);
 * 5. HUG legality (§7.4), final child order (§8.3 steps 2, 4), then a second hoist pass on that
 *    final order (auto layout restores layout order, which can cover a positioned descendant;
 *    only out-of-flow descendants move then, so no verified layout changes), stats.
 *
 * Names are assigned by normalize (§8.2) and kept by simplify's "better name" rule.
 */

import {
	type AutoLayoutMode,
	enforceHugLegality,
	inferContainer,
} from "./layout-infer.js";
import { sanitizeName } from "./naming.js";
import {
	type NormalizeContext,
	type NormalizeResult,
	normalizeCapture,
} from "./normalize.js";
import {
	absorbSingleChild,
	collapseChildren,
	flattenAbsoluteChildren,
	isEmptyFrame,
	occupiesMainAxis,
	type SimplifyLevel,
} from "./simplify.js";
import {
	layerCount,
	postOrderFrames,
	unionBox,
	walkSpec,
} from "./spec-util.js";
import { warnSpec } from "./spec-warnings.js";
import type {
	Box,
	FrameSpec,
	FrameSpecRoot,
	FrameStats,
	ImageSpec,
	RasterRequest,
	RawCapture,
	SpecNode,
	SpecNodeMeta,
} from "./types.js";
import type { WarningCollector } from "./warnings.js";
import {
	type HoistStats,
	hoistOverlays,
	orderChildren,
	reportHoists,
	sortByPaintOrder,
	synthesizePaintOrder,
} from "./zorder.js";

export interface FinishOptions {
	autoLayout: AutoLayoutMode;
	simplify: SimplifyLevel;
	/** Layer budget per frame, after simplify (spec §2.3). */
	maxLayers: number;
	/** Screenshot fallbacks per frame (spec §2.6). */
	rasterMaxCount: number;
	warnings?: WarningCollector;
	/** Raster requests for the layer-budget cut are appended here. */
	rasterRequests?: RasterRequest[];
	/** Document offset of the frame's root (selector roots are shifted to 0,0). */
	origin?: { x: number; y: number };
	/** Prefix for raster request keys (unique per capture). */
	keyPrefix?: string;
}

const RASTER_TILE_PX = 4096;

function mergeCounts(
	into: Record<string, number>,
	from: Record<string, number>,
): void {
	for (const [k, v] of Object.entries(from)) into[k] = (into[k] ?? 0) + v;
}

/** Simplify + infer one container (post-order step). */
function processContainer(
	f: FrameSpec,
	frame: FrameSpecRoot,
	meta: Map<string, SpecNodeMeta>,
	opts: FinishOptions,
): void {
	const level = opts.simplify;
	if (level === "aggressive") absorbSingleChild(f, meta);
	collapseChildren(f, level, meta);
	const isRoot = !!f.isRoot;
	const empties =
		level === "none"
			? []
			: f.children.filter((c) => isEmptyFrame(c) && c.flow === "in");
	const removeEmpties = () => {
		const drop = new Set(empties.map((e) => e.id));
		f.children = f.children.filter((c) => !drop.has(c.id) || !isEmptyFrame(c));
		for (const e of empties) meta.delete(e.id);
	};
	// Empty absolute frames never hold space; drop them outright.
	if (level !== "none") {
		f.children = f.children.filter((c) => {
			if (isEmptyFrame(c) && c.flow !== "in") {
				meta.delete(c.id);
				return false;
			}
			return true;
		});
	}
	const run = (exclude?: ReadonlySet<string>) => {
		const fallbacks: Record<string, number> = {};
		const out = inferContainer(f, meta, {
			autoLayout: opts.autoLayout,
			fallbacks,
			isRoot,
			...(exclude ? { exclude } : {}),
		});
		return { out, fallbacks };
	};
	let result: ReturnType<typeof run>;
	if (!empties.length) result = run();
	else {
		const others = f.children.some(
			(c) => c.flow === "in" && !empties.includes(c as FrameSpec),
		);
		const without = run(new Set(empties.map((e) => e.id)));
		if (without.out.ok && without.out.kind !== "absolute") {
			for (const e of empties) meta.delete(e.id);
			result = without;
		} else {
			const withEmpties = others ? run() : null;
			if (withEmpties?.out.ok && withEmpties.out.kind === "stack") {
				for (const e of empties) if (occupiesMainAxis(f, e)) e.name = "Spacer";
				result = withEmpties;
			} else {
				removeEmpties();
				result = run();
			}
		}
	}
	if (
		level === "aggressive" &&
		!f.layout &&
		flattenAbsoluteChildren(f, meta) > 0
	)
		result = run();
	mergeCounts(frame.layoutFallbacks, result.fallbacks);
}

function countRasters(root: SpecNode): number {
	let n = 0;
	walkSpec(root, (x) => {
		if (x.type === "IMAGE" && x.raster) n++;
		return true;
	});
	return n;
}

/**
 * Spec §6.7: past maxLayers (after simplify), content becomes rasters within the per-frame cap.
 * First the largest subtrees that hold at most half the budget each (a cut never swallows the
 * whole page), while such cuts can still finish within the raster cap; then, for flat pages
 * (thousands of small siblings), the content past the budget in document order ("deeper content
 * beyond it is rasterized") is replaced by one raster per tree level.
 */
export function cutToMaxLayers(
	frame: FrameSpecRoot,
	opts: FinishOptions,
): number {
	let total = layerCount(frame.root);
	if (total <= opts.maxLayers) return 0;
	let rasters = countRasters(frame.root);
	let cuts = 0;
	const scale = Math.max(frame.viewport.deviceScaleFactor || 1, 2);
	const origin = opts.origin ?? { x: 0, y: 0 };
	const half = Math.max(2, Math.floor(opts.maxLayers / 2));
	let guard = 0;
	while (
		total > opts.maxLayers &&
		guard++ < 500 &&
		rasters < opts.rasterMaxCount
	) {
		let best: {
			node: FrameSpec;
			parent: FrameSpec;
			size: number;
			dom: number;
		} | null = null;
		walkSpec(frame.root, (n, parent) => {
			if (
				!parent ||
				n.type !== "FRAME" ||
				!n.children.length ||
				n.flow === "fixed"
			)
				return true;
			const size = layerCount(n);
			if (size <= 1) return true;
			const dom = frame.meta?.get(n.id)?.dom ?? 0;
			if (
				size <= half &&
				(!best || size > best.size || (size === best.size && dom > best.dom))
			) {
				best = { node: n, parent, size, dom };
				return false;
			}
			return true;
		});
		if (!best) break;
		const { node, parent, size } = best as {
			node: FrameSpec;
			parent: FrameSpec;
			size: number;
		};
		// Cuts this small can't bring the frame under budget before the raster cap: leave the rest
		// to the tail phase, which needs one raster per level.
		const left = opts.rasterMaxCount - rasters;
		if ((size - 1) * Math.max(1, left - 8) < total - opts.maxLayers) break;
		const replacement = rasterFor(node, scale, origin, opts);
		parent.children = parent.children.map((c) =>
			c === node ? replacement : c,
		);
		frame.meta?.set(replacement.id, {
			...(frame.meta?.get(node.id) as SpecNodeMeta),
			raw: -1,
		});
		total -= size - layerCount(replacement);
		rasters++;
		cuts++;
	}
	if (total > opts.maxLayers)
		cuts += cutTail(frame, opts, scale, origin, opts.rasterMaxCount - rasters);
	if (cuts) {
		frame.truncated = true;
		warnSpec(opts.warnings, "TRUNCATED_LAYERS", { count: cuts });
	}
	return cuts;
}

/**
 * The tail phase: walk the tree in document order to the node where the budget runs out, then
 * replace that node and everything after it, at its level and every level above, with one
 * absolute raster of their union per level. Each parent keeps its measured size (FIXED), so the
 * auto layout of what stays is unchanged. Past the raster cap the tails become placeholders.
 */
function cutTail(
	frame: FrameSpecRoot,
	opts: FinishOptions,
	scale: number,
	origin: { x: number; y: number },
	rasterBudget: number,
): number {
	const path: Array<{ parent: FrameSpec; index: number }> = [];
	// Layers one tail raster at this level can take: tall ones are tiled (4096 px per tile).
	const maxCss = Math.max(1, Math.floor(RASTER_TILE_PX / scale));
	const reserveFor = (f: FrameSpec) => {
		const tiles = Math.ceil(Math.max(1, f.box.h) / maxCss);
		return tiles > 1 ? tiles + 1 : 1;
	};
	let reserve = 0;
	let count = 0;
	let found: Array<{ parent: FrameSpec; index: number }> | null = null;
	const visit = (n: SpecNode): boolean => {
		count += 1 + (n.type === "FRAME" ? (n.sideOverlays?.length ?? 0) : 0);
		if (count > opts.maxLayers - reserve) {
			found = path.map((p) => ({ ...p }));
			return false;
		}
		if (n.type !== "FRAME") return true;
		const r = reserveFor(n);
		for (let i = 0; i < n.children.length; i++) {
			const c = n.children[i] as SpecNode;
			if (n.isRoot && c.flow === "fixed") continue;
			path.push({ parent: n, index: i });
			reserve += r;
			const go = visit(c);
			reserve -= r;
			path.pop();
			if (!go) return false;
		}
		return true;
	};
	visit(frame.root);
	const levels = found as Array<{ parent: FrameSpec; index: number }> | null;
	if (!levels?.length) return 0;
	let cuts = 0;
	let budget = rasterBudget;
	for (let depth = levels.length - 1; depth >= 0; depth--) {
		const { parent, index } = levels[depth] as {
			parent: FrameSpec;
			index: number;
		};
		// The deepest level loses the node that overflowed; levels above keep their path node.
		const from = depth === levels.length - 1 ? index : index + 1;
		const tail = parent.children
			.slice(from)
			.filter(
				(c) =>
					!(parent.isRoot && c.flow === "fixed") && !frame.meta?.get(c.id)?.pin,
			);
		if (!tail.length) continue;
		const union = unionBox(tail.map((c) => c.box)) as Box;
		const id = `${parent.id}~tail`;
		let node: SpecNode;
		if (budget > 0) {
			node = rasterFor(
				{
					id,
					name: "Raster — layer budget",
					tag: "#raster",
					box: union,
					flow: "abs",
				},
				scale,
				origin,
				opts,
			);
			budget--;
		} else {
			warnSpec(opts.warnings, "RASTER_CAP");
			node = {
				type: "RECT",
				id,
				name: "Raster — layer budget",
				tag: "#raster",
				box: union,
				flow: "abs",
				fills: [
					{
						type: "SOLID",
						color: { r: 0xe5 / 255, g: 0xe7 / 255, b: 0xeb / 255, a: 1 },
					},
				],
				synthetic: "placeholder",
			};
		}
		node.child = {
			positioning: parent.layout ? "ABSOLUTE" : "AUTO",
			sizingH: "FIXED",
			sizingV: "FIXED",
			constraints: { horizontal: "MIN", vertical: "MIN" },
		};
		const drop = new Set(tail.map((c) => c.id));
		parent.children = [...parent.children.filter((c) => !drop.has(c.id)), node];
		frame.meta?.set(node.id, {
			raw: -1,
			dom: Number.MAX_SAFE_INTEGER - depth,
			po: Math.max(...tail.map((c) => frame.meta?.get(c.id)?.po ?? 0)),
			nameRank: 6,
			style: {},
			childStyle: {},
			transformed: false,
			translate: [0, 0],
		});
		// What stays keeps today's geometry: no hugging on a level that lost children.
		if (parent.layout) {
			parent.layout.sizingH = "FIXED";
			parent.layout.sizingV = "FIXED";
		}
		if (parent.child?.sizingH === "HUG") parent.child.sizingH = "FIXED";
		if (parent.child?.sizingV === "HUG") parent.child.sizingV = "FIXED";
		cuts++;
	}
	return cuts;
}

interface RasterSource {
	id: string;
	name: string;
	tag: string;
	box: Box;
	flow: SpecNode["flow"];
	inset?: SpecNode["inset"];
	child?: SpecNode["child"];
	transform?: SpecNode["transform"];
	radius?: FrameSpec["radius"];
}

function rasterFor(
	node: RasterSource,
	scale: number,
	origin: { x: number; y: number },
	opts: FinishOptions,
): SpecNode {
	const prefix = opts.keyPrefix ?? "";
	const maxCss = Math.max(1, Math.floor(RASTER_TILE_PX / scale));
	const tiles: Box[] = [];
	for (let dy = 0; dy < node.box.h; dy += maxCss)
		tiles.push({
			x: node.box.x,
			y: node.box.y + dy,
			w: node.box.w,
			h: Math.min(maxCss, node.box.h - dy),
		});
	if (!tiles.length) tiles.push({ ...node.box });
	const make = (id: string, b: Box, name: string): ImageSpec => {
		const key = `${prefix}raster:${id}`;
		opts.rasterRequests?.push({
			key,
			rect: { x: b.x + origin.x, y: b.y + origin.y, width: b.w, height: b.h },
			scale,
			reason: "layer-budget",
			nodeId: id,
		});
		return {
			type: "IMAGE",
			id,
			name,
			tag: node.tag,
			box: { ...b },
			flow: "in",
			image: key,
			scaleMode: "FILL",
			raster: "layer-budget",
		};
	};
	const keepChild = (n: SpecNode) => {
		n.flow = node.flow;
		if (node.inset) n.inset = { ...node.inset };
		if (node.child) {
			n.child = { ...node.child };
			if (n.child.sizingH === "HUG") n.child.sizingH = "FIXED";
			if (n.child.sizingV === "HUG") n.child.sizingV = "FIXED";
		}
		if (node.transform) n.transform = { ...node.transform };
	};
	const label = node.name.startsWith("Raster")
		? node.name
		: `Raster — ${node.name}`;
	if (tiles.length === 1) {
		const img = make(`${node.id}~raster`, tiles[0] as Box, sanitizeName(label));
		if (node.radius) img.radius = { ...node.radius };
		keepChild(img);
		return img;
	}
	const frame: FrameSpec = {
		type: "FRAME",
		id: `${node.id}~raster`,
		name: sanitizeName(label),
		tag: node.tag,
		box: { ...node.box },
		flow: "in",
		fills: [],
		clips: false,
		padding: { top: 0, right: 0, bottom: 0, left: 0 },
		children: tiles.map((b, k) => {
			const img = make(`${node.id}~raster${k}`, b, `Raster ${k + 1}`);
			img.flow = "abs";
			img.child = {
				positioning: "AUTO",
				sizingH: "FIXED",
				sizingV: "FIXED",
				constraints: { horizontal: "MIN", vertical: "MIN" },
			};
			return img;
		}),
	};
	keepChild(frame);
	return frame;
}

export function computeStats(root: FrameSpec): FrameStats {
	const s: FrameStats = {
		layers: layerCount(root),
		text: 0,
		images: 0,
		vectors: 0,
		rasters: 0,
		autoLayoutFrames: 0,
		gridFrames: 0,
		absoluteFrames: 0,
	};
	walkSpec(root, (n) => {
		switch (n.type) {
			case "TEXT":
				s.text++;
				break;
			case "SVG":
				s.vectors++;
				break;
			case "IMAGE":
				if (n.raster) s.rasters++;
				else s.images++;
				break;
			case "RECT":
				if (n.fills.some((p) => p.type === "IMAGE")) s.images++;
				break;
			case "FRAME":
				if (n.fills.some((p) => p.type === "IMAGE")) s.images++;
				if (n.layout?.mode === "GRID") s.gridFrames++;
				else if (n.layout) s.autoLayoutFrames++;
				else if (n.children.length) s.absoluteFrames++;
				break;
		}
		return true;
	});
	return s;
}

/** Runs the refinement chain on one normalized frame (in place) and drops its meta. */
export function finishFrame(
	frame: FrameSpecRoot,
	opts: FinishOptions,
): FrameSpecRoot {
	const meta = frame.meta;
	if (!meta) return frame;
	if (frame.zOrder === "approximated") synthesizePaintOrder(frame);
	sortByPaintOrder(frame);
	const hoists: HoistStats = { hoisted: 0, clipped: 0 };
	hoistOverlays(frame, undefined, { stats: hoists });
	postOrderFrames(frame.root, (f) => processContainer(f, frame, meta, opts));
	cutToMaxLayers(frame, opts);
	frame.root.child = {
		positioning: "AUTO",
		sizingH: "FIXED",
		sizingV: "FIXED",
	};
	enforceHugLegality(frame.root);
	orderChildren(frame);
	// Auto layout put in-flow children back in layout order, which can place a later sibling
	// over a positioned descendant the browser paints on top: one more pass on the final order.
	hoistOverlays(frame, undefined, { afterLayout: true, stats: hoists });
	reportHoists(hoists, opts.warnings);
	frame.stats = computeStats(frame.root);
	delete frame.meta;
	return frame;
}

export type FrameSpecOptions = Omit<
	FinishOptions,
	"rasterRequests" | "origin" | "keyPrefix"
>;

/**
 * RawCapture → finished FrameSpecRoots plus every image / raster / SVG-image request: normalize
 * (§6), then finishFrame on each frame. The pipeline's single entry point for one viewport.
 */
export function buildFrameSpecs(
	raw: RawCapture,
	ctx: NormalizeContext,
	opts: FrameSpecOptions,
): NormalizeResult {
	const res = normalizeCapture(raw, ctx);
	res.frames.forEach((frame, k) => {
		const rootIdx = raw.roots[k];
		const rootNode = rootIdx === undefined ? undefined : raw.nodes[rootIdx];
		const selector = !!raw.rootSelectors?.length;
		finishFrame(frame, {
			...opts,
			...(ctx.warnings ? { warnings: ctx.warnings } : {}),
			rasterRequests: res.rasterRequests,
			origin:
				selector && rootNode
					? { x: rootNode.r[0], y: rootNode.r[1] }
					: { x: 0, y: 0 },
			keyPrefix: `v${ctx.frameIndex}:`,
		});
	});
	return res;
}
