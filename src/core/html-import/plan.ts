/**
 * FrameSpecRoots → BuildPlan (spec §11.2): fonts, placement, one op per node in pre-order (parent
 * before children), the FINALIZE list, and chunks sized for the relay.
 *
 * Ops carry only what the plugin needs to create one node: no ancestor lists. A parent that failed
 * in an earlier chunk is handled server-side by remapFailedParents(), which re-attaches the op to
 * its nearest created ancestor (absolutely positioned there); within a chunk the plugin applies the
 * same rule. Image keys are replaced by Figma hashes here; an image that never resolved becomes a
 * gray placeholder rectangle.
 *
 * Pure (no I/O); Worker-safe.
 */

import {
	applyFontPlan,
	collectFontRequests,
	type FigmaFontList,
	type FontPlan,
	planFonts,
} from "./fonts.js";
import { resolveBackgroundFit } from "./image-fit.js";
import type { ResolvedImage } from "./images.js";
import { enforceHugLegality } from "./layout-infer.js";
import { sanitizeName } from "./naming.js";
import { sandboxSafeJson } from "./sandbox-source.js";
import type {
	AutoLayoutSpec,
	Box,
	BuildChunk,
	BuildOp,
	BuildPlan,
	ChildOp,
	EffectOp,
	EffectSpec,
	FinalizeEntry,
	FrameOp,
	FrameSpec,
	FrameSpecRoot,
	GridLayoutOp,
	GridLayoutSpec,
	ImportRequest,
	ModeLimits,
	OpBind,
	PaintOp,
	PaintSpec,
	ProbeResult,
	RectOp,
	RGBA,
	SpecNode,
	StackLayoutOp,
	StrokeOp,
	StrokeSpec,
	TextOp,
	TextRunOp,
	TextSpec,
} from "./types.js";
import type { WarningCollector } from "./warnings.js";

/** Section padding around its frames and the gaps between frames (spec §11.2, §11.5). */
export const SECTION_PADDING = 80;
export const FRAME_GAP = 120;
/** Selector captures wrap every 4 frames. */
const SELECTOR_ROW = 4;
/** Room for the script body, font list and ids next to the ops (chunkMaxBytes is the whole script). */
const CHUNK_OVERHEAD_BYTES = 64 * 1024;
/**
 * The same room inside a Cloud relay message, where the body's own quotes are escaped again
 * (plan-chunking.test.ts measures the real body against it).
 */
export const RELAY_OVERHEAD_BYTES = 128 * 1024;
const PLACEHOLDER_FILL: Extract<PaintOp, { type: "SOLID" }> = {
	type: "SOLID",
	color: { r: 0xe5 / 255, g: 0xe7 / 255, b: 0xeb / 255 },
	opacity: 1,
};

/** Design-system output the planner applies (spec §10.5); filled by the design-system stage. */
export interface DsPlan {
	/** Collections pinned to a non-default mode on every root frame. */
	explicitModes: Array<{ collectionId: string; modeId: string }>;
	/** "#rrggbbaa" → variable id, for the vectors of created SVGs. */
	svgColorBindings: Record<string, string>;
}

export interface PlanOptions {
	req: Pick<ImportRequest, "placement" | "limits">;
	probe: Pick<ProbeResult, "freeSpace" | "parent"> | null;
	importId: string;
	images: (key: string) => ResolvedImage | null | undefined;
	fontPlan: FontPlan;
	/** Page host or title, for the Section name. */
	sourceName: string;
	ds?: DsPlan;
	/** Reference screenshot tiles per root (spec §2.3 includeReferenceScreenshot). */
	reference?: Map<string, Array<{ key: string; rel: Box }>>;
	warnings?: WarningCollector;
}

// ---------------------------------------------------------------------------------------------
// Fonts (spec §9)
// ---------------------------------------------------------------------------------------------

/** Plans fonts for every run of every frame and sets `run.font`. */
export function planFontsForFrames(
	frames: readonly FrameSpecRoot[],
	fonts: FigmaFontList,
	o: { fontMap: Array<{ from: string; to: string }>; fontFallback: string },
): FontPlan {
	const plan = planFonts(collectFontRequests(frames), fonts, {
		fontMap: o.fontMap,
		fontFallback: o.fontFallback,
	});
	applyFontPlan(frames, plan);
	return plan;
}

// ---------------------------------------------------------------------------------------------
// Spec → op conversion
// ---------------------------------------------------------------------------------------------

function r2(v: number): number {
	const x = Math.round(v * 100) / 100;
	return Object.is(x, -0) ? 0 : x;
}

function rbox(b: Box): Box {
	return {
		x: r2(b.x),
		y: r2(b.y),
		w: r2(Math.max(0, b.w)),
		h: r2(Math.max(0, b.h)),
	};
}

function solidOp(
	c: RGBA,
	opacity = 1,
	blendMode?: PaintOp["blendMode"],
): Extract<PaintOp, { type: "SOLID" }> {
	const p: Extract<PaintOp, { type: "SOLID" }> = {
		type: "SOLID",
		color: { r: c.r, g: c.g, b: c.b },
		opacity: Math.max(0, Math.min(1, c.a * opacity)),
	};
	if (c.css) p.css = c.css;
	if (c.p3) p.p3 = { ...c.p3 };
	if (blendMode) p.blendMode = blendMode;
	return p;
}

interface PaintCtx {
	images: PlanOptions["images"];
	/** Background images that don't cover their node: drawn as their own rect (first child). */
	extraRects: Array<{ rel: Box; paint: PaintOp }>;
	node: { w: number; h: number };
}

function paintOp(p: PaintSpec, ctx: PaintCtx): PaintOp | null {
	switch (p.type) {
		case "SOLID":
			return solidOp(p.color, p.opacity ?? 1, p.blendMode);
		case "GRADIENT_LINEAR":
		case "GRADIENT_RADIAL":
		case "GRADIENT_ANGULAR": {
			const g: PaintOp = {
				type: p.type,
				gradientTransform: p.transform,
				gradientStops: p.stops.map((s) => ({
					position: s.position,
					color: { r: s.color.r, g: s.color.g, b: s.color.b, a: s.color.a },
				})),
				opacity: p.opacity ?? 1,
			};
			if (p.blendMode) g.blendMode = p.blendMode;
			return g;
		}
		case "IMAGE": {
			const img = ctx.images(p.image);
			if (!img) return null;
			let scaleMode = p.scaleMode;
			let imageTransform = p.imageTransform;
			let scalingFactor = p.scalingFactor;
			if (p.fit) {
				const fit = resolveBackgroundFit(p.fit, [img.width, img.height]);
				scaleMode = fit.scaleMode;
				imageTransform = fit.imageTransform;
				scalingFactor = fit.scalingFactor;
				if (fit.rect) {
					const own: PaintOp = {
						type: "IMAGE",
						imageHash: img.hash,
						scaleMode: "FILL",
						opacity: p.opacity ?? 1,
					};
					if (p.blendMode) own.blendMode = p.blendMode;
					ctx.extraRects.push({ rel: rbox(fit.rect), paint: own });
					return null;
				}
			}
			const out: PaintOp = {
				type: "IMAGE",
				imageHash: img.hash,
				scaleMode,
				opacity: p.opacity ?? 1,
			};
			if (scaleMode === "CROP" && imageTransform)
				out.imageTransform = imageTransform;
			if (scaleMode === "TILE" && typeof scalingFactor === "number")
				out.scalingFactor = scalingFactor;
			if (p.blendMode) out.blendMode = p.blendMode;
			return out;
		}
	}
}

/** Paints plus the bound variable per surviving paint (indices stay aligned). */
function paintsOf(
	paints: readonly PaintSpec[] | undefined,
	ctx: PaintCtx,
	bind?: Array<string | null>,
): { paints: PaintOp[]; bind?: Array<string | null> } {
	const out: PaintOp[] = [];
	const b: Array<string | null> = [];
	(paints ?? []).forEach((p, i) => {
		const op = paintOp(p, ctx);
		if (!op) return;
		out.push(op);
		b.push(bind?.[i] ?? null);
	});
	return b.some((x) => x) ? { paints: out, bind: b } : { paints: out };
}

function strokeOp(s: StrokeSpec): StrokeOp {
	const out: StrokeOp = {
		paint: solidOp(s.color),
		weights: { ...s.weights },
		style: s.style,
		align: s.align,
	};
	if (s.dash) out.dash = [s.dash[0], s.dash[1]];
	if (s.cap) out.cap = s.cap;
	return out;
}

function effectOp(e: EffectSpec): EffectOp {
	if (e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW")
		return {
			type: e.type,
			color: { r: e.color.r, g: e.color.g, b: e.color.b, a: e.color.a },
			offset: { x: e.offset.x, y: e.offset.y },
			radius: Math.max(0, e.radius),
			spread: e.spread,
			visible: true,
			blendMode: "NORMAL",
		};
	return { type: e.type, radius: Math.max(0, e.radius), visible: true };
}

/**
 * Figma has no SPACE_AROUND / SPACE_EVENLY. With a fixed main axis (SPACE_* stacks never hug it,
 * §7.4), both equal SPACE_BETWEEN with the edge space moved into padding: around adds s/2 per
 * end, evenly adds s, where s is the measured gap between items.
 */
function stackOp(l: AutoLayoutSpec, f: FrameSpec): StackLayoutOp {
	const padding = { ...l.padding };
	let primary: StackLayoutOp["primaryAlign"];
	if (l.primaryAlign === "SPACE_AROUND" || l.primaryAlign === "SPACE_EVENLY") {
		const H = l.mode === "HORIZONTAL";
		const kids = f.children.filter((c) => c.child?.positioning !== "ABSOLUTE");
		const firstLine =
			l.wrap && kids[0]
				? kids.filter(
						(c) =>
							Math.abs(
								(H ? c.box.y : c.box.x) -
									(H
										? (kids[0] as SpecNode).box.y
										: (kids[0] as SpecNode).box.x),
							) < 1,
					)
				: kids;
		const k = firstLine.length;
		if (k <= 1) primary = "CENTER";
		else {
			const avail =
				(H ? f.box.w : f.box.h) -
				(H ? padding.left + padding.right : padding.top + padding.bottom);
			const total = firstLine.reduce((a, c) => a + (H ? c.box.w : c.box.h), 0);
			const s =
				l.primaryAlign === "SPACE_AROUND"
					? (avail - total) / k
					: (avail - total) / (k + 1);
			const edge = Math.max(0, l.primaryAlign === "SPACE_AROUND" ? s / 2 : s);
			if (H) {
				padding.left += edge;
				padding.right += edge;
			} else {
				padding.top += edge;
				padding.bottom += edge;
			}
			primary = "SPACE_BETWEEN";
		}
	} else primary = l.primaryAlign;
	const out: StackLayoutOp = {
		mode: l.mode,
		wrap: l.wrap && l.mode === "HORIZONTAL",
		itemSpacing: r2(l.itemSpacing),
		primaryAlign: primary,
		counterAlign: l.counterAlign,
		padding: {
			top: r2(padding.top),
			right: r2(padding.right),
			bottom: r2(padding.bottom),
			left: r2(padding.left),
		},
		strokesIncludedInLayout: l.strokesIncludedInLayout,
	};
	if (out.wrap && typeof l.counterAxisSpacing === "number")
		out.counterAxisSpacing = r2(l.counterAxisSpacing);
	if (out.wrap && l.alignContent) out.alignContent = l.alignContent;
	return out;
}

function gridOp(l: GridLayoutSpec): GridLayoutOp {
	return {
		mode: "GRID",
		columns: l.columns.map((t) => ({ ...t })),
		rows: l.rows.map((t) => ({ ...t })),
		columnGap: r2(l.columnGap),
		rowGap: r2(l.rowGap),
		padding: { ...l.padding },
		strokesIncludedInLayout: l.strokesIncludedInLayout,
	};
}

function childOp(n: SpecNode, parentAuto: boolean): ChildOp | undefined {
	const c = n.child;
	if (!c) return undefined;
	const out: ChildOp = {
		positioning: parentAuto ? c.positioning : "AUTO",
		// HUG is applied in FINALIZE, once the node's children exist.
		sizingH: c.sizingH === "FILL" && parentAuto ? "FILL" : "FIXED",
		sizingV: c.sizingV === "FILL" && parentAuto ? "FILL" : "FIXED",
	};
	if (c.constraints) out.constraints = { ...c.constraints };
	if (c.grid && parentAuto && c.positioning !== "ABSOLUTE")
		out.grid = { ...c.grid };
	return out;
}

function opBind(n: SpecNode, fills?: Array<string | null>): OpBind | undefined {
	const b = n.bind;
	const out: OpBind = {};
	if (fills) out.fills = fills;
	if (b?.strokeColor) out.strokeColor = b.strokeColor;
	if (b?.fields) {
		const fields: Record<string, string> = {};
		for (const [k, v] of Object.entries(b.fields))
			if (typeof v === "string" && v) fields[k] = v;
		if (Object.keys(fields).length) out.fields = fields;
	}
	if (b?.effects?.some((e) => e))
		out.effects = b.effects.map((e) => (e ? { ...e } : null));
	return Object.keys(out).length ? out : undefined;
}

function utf8Length(s: string): number {
	let n = 0;
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 0x80) n += 1;
		else if (c < 0x800) n += 2;
		else if (c >= 0xd800 && c < 0xdc00) {
			n += 4;
			i++;
		} else n += 3;
	}
	return n;
}

/**
 * What a JSON text costs once sent (spec §11.0). encodePayload embeds
 * JSON.stringify(sandboxSafeJson(JSON.stringify(payload))), so every `"` and `\` of the JSON is escaped once more
 * inside the script (raw U+2028/U+2029 become `\u2028`); the Cloud relay's EXECUTE_CODE envelope
 * JSON-escapes the script again, so each of those costs 3 extra bytes in the relay message.
 */
export function sentCost(raw: string): { script: number; relay: number } {
	// Measured after the same sandbox rewrite encodePayload applies (each `(` becomes
	// backslash-u-0028, and so on; sandbox-source.ts), so the escapes it adds are counted too.
	const json = sandboxSafeJson(raw);
	let q = 0;
	let ls = 0;
	for (let i = 0; i < json.length; i++) {
		const c = json.charCodeAt(i);
		if (c === 34 || c === 92) q++;
		else if (c === 0x2028 || c === 0x2029) ls++;
	}
	const u = utf8Length(json);
	return { script: u + q + 3 * ls, relay: u + 3 * q + 4 * ls };
}

/** Byte budgets one chunk's payload must stay under (script and, in Cloud, the relay message). */
export function chunkBudget(
	limits: Pick<ModeLimits, "chunkMaxBytes" | "relayMessageMaxBytes">,
): { script: number; relay: number } {
	const relayMax = limits.relayMessageMaxBytes ?? Number.POSITIVE_INFINITY;
	return {
		script: Math.max(32 * 1024, limits.chunkMaxBytes - CHUNK_OVERHEAD_BYTES),
		relay: Number.isFinite(relayMax)
			? Math.max(32 * 1024, relayMax - RELAY_OVERHEAD_BYTES)
			: Number.POSITIVE_INFINITY,
	};
}

/** Ops weigh 1, svg 2, text 3 against chunkMaxOps (spec §11.2). */
export function opWeight(op: BuildOp): number {
	return op.op === "text" ? 3 : op.op === "svg" ? 2 : 1;
}

// ---------------------------------------------------------------------------------------------
// planBuild
// ---------------------------------------------------------------------------------------------

interface Emitter {
	ops: BuildOp[];
	svgs: Map<string, string>;
	finalize: FinalizeEntry[];
	parentOf: Map<string, string>;
	absBox: Map<string, Box>;
	autoLayout: Set<string>;
	topLevel: Set<string>;
	stats: BuildPlan["stats"];
}

/** Root frame placement in container coordinates (Section content, parent, or page). */
export function layoutFrames(
	frames: readonly FrameSpecRoot[],
	origin: { x: number; y: number },
): Box[] {
	const selectors = frames.some((f) => f.selector !== undefined);
	const out: Box[] = [];
	let x = origin.x;
	let y = origin.y;
	let rowH = 0;
	frames.forEach((f, i) => {
		if (selectors && i > 0 && i % SELECTOR_ROW === 0) {
			x = origin.x;
			y += rowH + FRAME_GAP;
			rowH = 0;
		}
		out.push({ x, y, w: f.root.box.w, h: f.root.box.h });
		x += f.root.box.w + FRAME_GAP;
		rowH = Math.max(rowH, f.root.box.h);
	});
	return out;
}

function frameName(f: FrameSpecRoot, base: string | undefined): string {
	if (!base) return f.name;
	const dash = f.name.indexOf(" — ");
	return sanitizeName(
		dash >= 0 ? `${base}${f.name.slice(dash)}` : `${base} — ${f.name}`,
		120,
	);
}

/** Whether the import gets its own Section (spec §11.2: never inside a FRAME parent). */
function sectionFor(
	p: ImportRequest["placement"],
	parent: { type: string } | undefined,
): boolean {
	const sectionAllowed =
		!parent || parent.type === "PAGE" || parent.type === "SECTION";
	return p.section && sectionAllowed;
}

/**
 * Root id → the layer name the build gives each root frame: placement.name replaces the source
 * prefix when there is no Section (the Section carries the name otherwise). Shared by planBuild
 * and the dry-run result, so both report the name the layer really gets.
 */
export function rootLayerNames(
	frames: readonly FrameSpecRoot[],
	p: ImportRequest["placement"],
	parent: { type: string } | undefined,
): Map<string, string> {
	const useSection = sectionFor(p, parent);
	return new Map(
		frames.map((f) => [f.root.id, frameName(f, useSection ? undefined : p.name)]),
	);
}

export function planBuild(frames: FrameSpecRoot[], o: PlanOptions): BuildPlan {
	const p = o.req.placement;
	const parent = o.probe?.parent;
	const useSection = sectionFor(p, parent);
	if (p.section && !useSection)
		o.warnings?.add(
			"SECTION_SKIPPED",
			"Sections can't go inside frames, so the imported frames were placed in the frame directly.",
		);
	const rootNames = rootLayerNames(frames, p, parent);
	const sectionName = sanitizeName(
		p.name ?? `HTML import · ${o.sourceName || "page"}`,
		120,
	);
	const where =
		parent && parent.type !== "PAGE"
			? parent.freeSpace
			: (o.probe?.freeSpace ?? { x: 0, y: 0 });
	const origin = { x: p.x ?? where.x, y: p.y ?? where.y };

	const em: Emitter = {
		ops: [],
		svgs: new Map(),
		finalize: [],
		parentOf: new Map(),
		absBox: new Map(),
		autoLayout: new Set(),
		topLevel: new Set(),
		stats: { ops: 0, text: 0, svgs: 0, images: 0 },
	};
	const fixed: BuildPlan["fixed"] = [];
	const reference: BuildPlan["reference"] = [];
	const roots: string[] = [];

	const inner = layoutFrames(
		frames,
		useSection ? { x: SECTION_PADDING, y: SECTION_PADDING } : origin,
	);
	// A frame parent clips its content by default: frames placed past its edge (the probe's free
	// space is right of its children) would be invisible. Never silent; the parent isn't resized.
	if (
		!useSection &&
		parent?.type === "FRAME" &&
		parent.clips !== false &&
		(parent.layoutMode === undefined || parent.layoutMode === "NONE") &&
		inner.some(
			(b) =>
				b.x < -0.5 ||
				b.y < -0.5 ||
				b.x + b.w > parent.w + 0.5 ||
				b.y + b.h > parent.h + 0.5,
		)
	)
		o.warnings?.add(
			"PLACED_OUTSIDE_PARENT_CLIP",
			`Some imported frames lie outside the visible area of the frame '${sanitizeName(parent.name, 60)}', which clips its content. Pass placement.x/y inside it, resize the frame, or turn off its clip content.`,
		);
	const topParent = parent ? "@parent" : "@page";
	if (useSection) {
		const right = Math.max(0, ...inner.map((b) => b.x + b.w));
		const bottom = Math.max(0, ...inner.map((b) => b.y + b.h));
		em.ops.push({
			op: "container",
			id: "@c",
			parent: topParent,
			name: sectionName,
			rel: rbox({
				x: origin.x,
				y: origin.y,
				w: right + SECTION_PADDING,
				h: bottom + SECTION_PADDING,
			}),
			tag: true,
			keepId: true,
		});
		em.absBox.set("@c", {
			x: 0,
			y: 0,
			w: right + SECTION_PADDING,
			h: bottom + SECTION_PADDING,
		});
		em.topLevel.add("@c");
	}
	const rootParent = useSection ? "@c" : topParent;

	frames.forEach((f, i) => {
		enforceHugLegality(f.root);
		const place = inner[i] as Box;
		const root = f.root;
		roots.push(root.id);
		const ids: string[] = [];
		emitNode(root, {
			em,
			o,
			parentId: rootParent,
			parentBox: {
				x: root.box.x - place.x,
				y: root.box.y - place.y,
				w: 0,
				h: 0,
			},
			parentAuto:
				!useSection &&
				parent?.layoutMode !== undefined &&
				parent.layoutMode !== "NONE",
			absOrigin: { x: place.x - root.box.x, y: place.y - root.box.y },
			frameIndex: f.frameIndex,
			svgTable: f.svgs,
			root: {
				id: root.id,
				name: rootNames.get(root.id) ?? f.name,
				tag: !useSection,
				onFixed: (id) => ids.push(id),
			},
		});
		if (ids.length) fixed.push({ root: root.id, ids });
		const tiles = o.reference?.get(root.id) ?? [];
		const resolved = tiles
			.map((t) => ({ img: o.images(t.key), rel: t.rel }))
			.filter((t): t is { img: ResolvedImage; rel: Box } => !!t.img)
			.map((t) => ({ imageHash: t.img.hash, rel: t.rel }));
		if (resolved.length) reference.push({ root: root.id, tiles: resolved });
	});

	const container: BuildPlan["container"] = useSection
		? { kind: "section", name: sectionName, parent: topParent }
		: parent
			? { kind: "parent", name: parent.name }
			: { kind: "page", name: "" };

	const svgColorBindings = o.ds?.svgColorBindings ?? {};
	return {
		importId: o.importId,
		container,
		chunks: chunkOps(em.ops, em.svgs, o.req.limits, { svgColorBindings }),
		finalize: em.finalize,
		roots,
		rootNames,
		fixed,
		reference,
		parentOf: em.parentOf,
		absBox: em.absBox,
		autoLayout: em.autoLayout,
		topLevel: em.topLevel,
		sectionPadding: SECTION_PADDING,
		svgColorBindings,
		stats: em.stats,
	};
}

interface EmitCtx {
	em: Emitter;
	o: PlanOptions;
	parentId: string;
	/** The parent's box in this frame's document space (rel = node.box − parentBox). */
	parentBox: Box;
	parentAuto: boolean;
	/** The node is its auto-layout parent's only in-flow child. */
	soleChild?: boolean;
	/** Document space → container coordinates. */
	absOrigin: { x: number; y: number };
	frameIndex: number;
	svgTable: string[];
	/** Present only for the root frame op. */
	root?: {
		id: string;
		name: string;
		tag: boolean;
		onFixed: (id: string) => void;
	};
	rootId?: string;
	onFixed?: (id: string) => void;
}

function baseOp(n: SpecNode, ctx: EmitCtx) {
	const rel = rbox(
		ctx.root
			? {
					x: ctx.absOrigin.x + n.box.x,
					y: ctx.absOrigin.y + n.box.y,
					w: n.box.w,
					h: n.box.h,
				}
			: {
					x: n.box.x - ctx.parentBox.x,
					y: n.box.y - ctx.parentBox.y,
					w: n.box.w,
					h: n.box.h,
				},
	);
	const base: Pick<BuildOp, "id" | "parent" | "name" | "rel"> &
		Partial<BuildOp> = {
		id: n.id,
		parent: ctx.parentId,
		name: ctx.root ? ctx.root.name : n.name,
		rel,
	};
	if (ctx.root?.tag) base.tag = true;
	if (n.transform && Math.abs(n.transform.rotation) > 0.01)
		base.rot = {
			angle: n.transform.rotation,
			ox: n.transform.originX,
			oy: n.transform.originY,
		};
	const child = ctx.root ? undefined : childOp(n, ctx.parentAuto);
	if (child) base.child = child;
	if (typeof n.opacity === "number" && n.opacity < 1)
		base.opacity = Math.max(0, n.opacity);
	if (n.blendMode) base.blendMode = n.blendMode;
	ctx.em.parentOf.set(n.id, ctx.parentId);
	ctx.em.absBox.set(n.id, {
		x: ctx.absOrigin.x + n.box.x,
		y: ctx.absOrigin.y + n.box.y,
		w: n.box.w,
		h: n.box.h,
	});
	if (base.tag) ctx.em.topLevel.add(n.id);
	return base;
}

function effectsOf(n: { effects?: EffectSpec[] }): EffectOp[] | undefined {
	return n.effects?.length ? n.effects.map(effectOp) : undefined;
}

function placeholderOp(n: SpecNode, ctx: EmitCtx): RectOp {
	const base = baseOp(n, ctx);
	const op: RectOp = {
		...base,
		op: "rect",
		fills: [PLACEHOLDER_FILL],
	} as RectOp;
	if ((n.type === "IMAGE" || n.type === "RECT") && n.radius)
		op.radius = { ...n.radius };
	return op;
}

function emitNode(n: SpecNode, ctx: EmitCtx): void {
	const { em, o } = ctx;
	em.stats.ops++;
	const paintCtx: PaintCtx = {
		images: o.images,
		extraRects: [],
		node: { w: n.box.w, h: n.box.h },
	};
	switch (n.type) {
		case "FRAME": {
			const base = baseOp(n, ctx);
			const fills = paintsOf(n.fills, paintCtx, n.bind?.fills);
			const op: FrameOp = {
				...base,
				op: "frame",
				fills: fills.paints,
				clips: n.clips,
				keepId: true,
			} as FrameOp;
			if (ctx.root) {
				op.root = true;
				if (o.ds?.explicitModes.length)
					op.explicitModes = o.ds.explicitModes.map((m) => ({ ...m }));
			}
			if (n.strokes) op.strokes = strokeOp(n.strokes);
			if (n.radius) op.radius = { ...n.radius };
			const effects = effectsOf(n);
			if (effects) op.effects = effects;
			if (n.bind?.effectStyleId) op.effectStyleId = n.bind.effectStyleId;
			const bind = opBind(n, fills.bind);
			if (bind) op.bind = bind;
			const auto = !!n.layout;
			if (n.layout) {
				op.layout =
					n.layout.mode === "GRID" ? gridOp(n.layout) : stackOp(n.layout, n);
				em.autoLayout.add(n.id);
			}
			em.ops.push(op);
			// Side borders in another colour and uncovered background images: first children.
			const absChild = (): ChildOp => ({
				positioning: auto ? "ABSOLUTE" : "AUTO",
				sizingH: "FIXED",
				sizingV: "FIXED",
				constraints: { horizontal: "STRETCH", vertical: "STRETCH" },
			});
			// Container-space boxes too, so remapFailedParents can re-place them if this frame fails.
			const frameAbs = em.absBox.get(n.id) as Box;
			const synthAbs = (rel: Box): Box => ({
				x: frameAbs.x + rel.x,
				y: frameAbs.y + rel.y,
				w: rel.w,
				h: rel.h,
			});
			paintCtx.extraRects.forEach((r, k) => {
				em.ops.push({
					op: "rect",
					id: `${n.id}~bg${k}`,
					parent: n.id,
					name: "Background image",
					rel: r.rel,
					fills: [r.paint],
					child: absChild(),
				});
				em.parentOf.set(`${n.id}~bg${k}`, n.id);
				em.absBox.set(`${n.id}~bg${k}`, synthAbs(r.rel));
				em.stats.ops++;
			});
			for (const s of n.sideOverlays ?? []) {
				const w = s.width;
				const rel =
					s.side === "top"
						? { x: 0, y: 0, w: n.box.w, h: w }
						: s.side === "bottom"
							? { x: 0, y: n.box.h - w, w: n.box.w, h: w }
							: s.side === "left"
								? { x: 0, y: 0, w, h: n.box.h }
								: { x: n.box.w - w, y: 0, w, h: n.box.h };
				const id = `${n.id}~border-${s.side}`;
				const sideVar = n.bind?.sideOverlays?.[s.side];
				em.ops.push({
					op: "rect",
					id,
					parent: n.id,
					name: `Border/${s.side}`,
					rel: rbox(rel),
					fills: [solidOp(s.color)],
					child: absChild(),
					...(sideVar ? { bind: { fills: [sideVar] } } : {}),
				});
				em.parentOf.set(id, n.id);
				em.absBox.set(id, synthAbs(rbox(rel)));
				em.stats.ops++;
			}
			// A text that is its auto-layout parent's only in-flow child may take over the parent's
			// alignment if it has to hug (keepOneLine in the build script).
			const inFlow = n.children.filter((c) => c.child?.positioning !== "ABSOLUTE" && c.flow !== "fixed").length;
			for (const c of n.children) {
				if (ctx.root && c.flow === "fixed") ctx.root.onFixed(c.id);
				emitNode(c, {
					...ctx,
					parentId: n.id,
					parentBox: n.box,
					parentAuto: auto,
					soleChild: auto && inFlow === 1,
					root: undefined,
				});
				if (ctx.root && c.flow === "fixed") {
					const last = em.ops.find((x) => x.id === c.id);
					if (last) last.keepId = true;
				}
			}
			const entry: FinalizeEntry = { id: n.id };
			if (n.layout && n.layout.sizingH === "HUG") entry.ownH = true;
			if (n.layout && n.layout.sizingV === "HUG") entry.ownV = true;
			if (!ctx.root && ctx.parentAuto && n.child?.positioning !== "ABSOLUTE") {
				if (n.child?.sizingH === "HUG" && n.layout) entry.childH = "HUG";
				if (n.child?.sizingV === "HUG" && n.layout) entry.childV = "HUG";
			}
			if (n.layout && n.layout.mode !== "GRID" && n.layout.itemReverseZIndex)
				entry.itemReverseZIndex = true;
			if (
				entry.ownH ||
				entry.ownV ||
				entry.childH ||
				entry.childV ||
				entry.itemReverseZIndex
			)
				em.finalize.push(entry);
			return;
		}
		case "TEXT": {
			em.stats.text++;
			em.ops.push(textOp(n, ctx, paintCtx));
			return;
		}
		case "SVG": {
			const markup =
				n.svg >= 0 && !n.svgRequest ? ctx.svgTable[n.svg] : undefined;
			if (typeof markup === "string") {
				const key = `${ctx.frameIndex}:${n.svg}`;
				em.svgs.set(key, markup);
				em.stats.svgs++;
				em.ops.push({ ...baseOp(n, ctx), op: "svg", svg: key } as BuildOp);
				return;
			}
			const fb = n.fallbackImage ? o.images(n.fallbackImage) : null;
			if (fb) {
				em.stats.images++;
				em.ops.push({
					...baseOp(n, ctx),
					op: "image",
					fills: [
						{ type: "IMAGE", imageHash: fb.hash, scaleMode: "FIT", opacity: 1 },
					],
				} as RectOp);
				return;
			}
			em.ops.push(placeholderOp(n, ctx));
			return;
		}
		case "IMAGE": {
			const img = o.images(n.image);
			if (!img) {
				em.ops.push(placeholderOp(n, ctx));
				return;
			}
			em.stats.images++;
			const paint: PaintOp = {
				type: "IMAGE",
				imageHash: img.hash,
				scaleMode: n.scaleMode,
				opacity: 1,
			};
			if (n.scaleMode === "CROP" && n.imageTransform)
				paint.imageTransform = n.imageTransform;
			if (n.scaleMode === "TILE" && typeof n.scalingFactor === "number")
				paint.scalingFactor = n.scalingFactor;
			const op: RectOp = {
				...baseOp(n, ctx),
				op: "image",
				fills: [paint],
			} as RectOp;
			if (n.radius) op.radius = { ...n.radius };
			if (n.strokes) op.strokes = strokeOp(n.strokes);
			const effects = effectsOf(n);
			if (effects) op.effects = effects;
			if (n.bind?.effectStyleId) op.effectStyleId = n.bind.effectStyleId;
			const bind = opBind(n);
			if (bind) op.bind = bind;
			em.ops.push(op);
			return;
		}
		case "RECT": {
			const fills = paintsOf(n.fills, paintCtx, n.bind?.fills);
			const op: RectOp = {
				...baseOp(n, ctx),
				op: "rect",
				fills: fills.paints,
			} as RectOp;
			if (n.strokes) op.strokes = strokeOp(n.strokes);
			if (n.radius) op.radius = { ...n.radius };
			const effects = effectsOf(n);
			if (effects) op.effects = effects;
			if (n.bind?.effectStyleId) op.effectStyleId = n.bind.effectStyleId;
			const bind = opBind(n, fills.bind);
			if (bind) op.bind = bind;
			if (fills.paints.some((x) => x.type === "IMAGE")) em.stats.images++;
			em.ops.push(op);
			return;
		}
	}
}

function textOp(n: TextSpec, ctx: EmitCtx, paintCtx: PaintCtx): TextOp {
	const whole = n.fills?.length
		? paintsOf(n.fills, paintCtx, n.bind?.fills)
		: null;
	const len = n.characters.length;
	const fallback = ctx.o.fontPlan.fallback;
	const runs: TextRunOp[] = [];
	for (const r of n.runs) {
		const s = Math.max(0, Math.min(len, r.start));
		const e = Math.max(s, Math.min(len, r.end));
		if (e <= s && len > 0) continue;
		const run: TextRunOp = {
			s,
			e,
			font: r.font ? { ...r.font } : { ...fallback },
			size: Math.max(1, r.size),
			lh:
				r.lineHeight.unit === "AUTO"
					? { unit: "AUTO" }
					: { unit: "PIXELS", value: r.lineHeight.value },
			ls: r.letterSpacing,
			deco: r.decoration,
			textCase: r.textCase,
		};
		if (!whole) run.fill = solidOp(r.color);
		if (r.decoration !== "NONE") {
			if (r.decorationStyle) run.decoStyle = r.decorationStyle;
			if (r.decorationColor) run.decoColor = solidOp(r.decorationColor);
			if (typeof r.decorationThickness === "number")
				run.decoThickness = r.decorationThickness;
			if (r.decorationOffset)
				run.decoOffset = { ...r.decorationOffset } as TextRunOp["decoOffset"];
			if (typeof r.decorationSkipInk === "boolean")
				run.skipInk = r.decorationSkipInk;
		}
		if (r.href) run.href = r.href;
		if (r.bind?.textStyleId) run.textStyleId = r.bind.textStyleId;
		if (r.bind?.fields) {
			const b: Record<string, string> = {};
			for (const [k, v] of Object.entries(r.bind.fields))
				if (typeof v === "string" && v) b[k] = v;
			if (Object.keys(b).length) run.bind = b;
		}
		runs.push(run);
	}
	if (!runs.length)
		runs.push({
			s: 0,
			e: len,
			font: { ...fallback },
			size: 16,
			lh: { unit: "AUTO" },
			ls: 0,
			deco: "NONE",
			textCase: "ORIGINAL",
		});
	const op: TextOp = {
		...baseOp(n, ctx),
		op: "text",
		characters: n.characters,
		runs,
		align: n.align,
		autoResize: n.autoResize,
	} as TextOp;
	if (ctx.soleChild) op.soleChild = true;
	if (n.truncation) op.truncation = { maxLines: n.truncation.maxLines };
	if (n.paragraphIndent) op.paragraphIndent = n.paragraphIndent;
	if (n.list)
		op.list = {
			type: n.list.type,
			spacing: n.list.spacing,
			ranges: n.list.ranges.map((r) => [r[0], r[1]] as [number, number]),
		};
	if (whole?.paints.length) op.fills = whole.paints;
	const effects = effectsOf(n);
	if (effects) op.effects = effects;
	if (n.stroke)
		op.stroke = { paint: solidOp(n.stroke.color), width: n.stroke.width };
	if (n.bind?.effectStyleId) op.effectStyleId = n.bind.effectStyleId;
	const bind = opBind(n, whole?.bind);
	if (bind) op.bind = bind;
	op.runs = mergeRuns(op.runs);
	return fitTextOp(op, chunkBudget(ctx.o.req.limits), ctx.o.warnings);
}

/** Adjacent runs that differ only in their range become one (highlighted code has thousands). */
function mergeRuns(runs: TextRunOp[]): TextRunOp[] {
	const out: TextRunOp[] = [];
	let prevKey = "";
	for (const r of runs) {
		const { s: _s, e: _e, ...rest } = r;
		const key = JSON.stringify(rest);
		const prev = out[out.length - 1];
		if (prev && prev.e === r.s && key === prevKey) prev.e = r.e;
		else {
			out.push({ ...r });
			prevKey = key;
		}
	}
	return out;
}

function textOpCost(op: TextOp): { script: number; relay: number } {
	return sentCost(JSON.stringify(op));
}

function truncatedTextOp(op: TextOp, len: number): TextOp {
	let n = len;
	const code = op.characters.charCodeAt(n - 1);
	if (n > 0 && code >= 0xd800 && code < 0xdc00) n--;
	const runs = op.runs
		.filter((r) => r.s < n)
		.map((r) => ({ ...r, e: Math.min(r.e, n) }))
		.filter((r) => r.e > r.s);
	const out: TextOp = {
		...op,
		characters: op.characters.slice(0, n),
		runs: runs.length ? runs : op.runs.slice(0, 1).map((r) => ({ ...r, s: 0, e: n })),
	};
	if (op.list) {
		const ranges = op.list.ranges
			.filter((r) => r[0] < n)
			.map((r) => [r[0], Math.min(r[1], n)] as [number, number]);
		if (ranges.length) out.list = { ...op.list, ranges };
		else delete out.list;
	}
	return out;
}

/**
 * A text op is a single plugin op: it can't be split across chunks, so it is bounded by what one
 * chunk can carry, measured as sent. Over that, its characters (and the runs and list ranges in
 * them) are cut to the longest prefix that fits, with TEXT_TRUNCATED. The cut is found from
 * per-character and per-run costs (one stringify of each run, not of the whole op per step), then
 * checked on the real op.
 */
function fitTextOp(
	op: TextOp,
	budget: { script: number; relay: number },
	warnings: WarningCollector | undefined,
): TextOp {
	const fits = (o: TextOp) => {
		const c = textOpCost(o);
		return c.script <= budget.script && c.relay <= budget.relay;
	};
	if (fits(op)) return op;
	const chars = op.characters;
	const base = textOpCost({ ...op, characters: "", runs: [], list: undefined });
	// Prefix costs of the characters, as they appear inside the JSON string.
	const cs = new Float64Array(chars.length + 1);
	const cr = new Float64Array(chars.length + 1);
	for (let i = 0; i < chars.length; i++) {
		const c = sentCost(JSON.stringify(chars[i] as string));
		// Minus the two quotes JSON.stringify added around the single character.
		cs[i + 1] = (cs[i] as number) + c.script - 4;
		cr[i + 1] = (cr[i] as number) + c.relay - 8;
	}
	const runCost = op.runs.map((r) => sentCost(JSON.stringify(r)));
	const rangeCost = (op.list?.ranges ?? []).map((r) => sentCost(JSON.stringify(r)));
	const costAt = (len: number) => {
		let script = base.script + (cs[len] as number);
		let relay = base.relay + (cr[len] as number);
		op.runs.forEach((r, i) => {
			if (r.s >= len) return;
			script += (runCost[i] as { script: number }).script + 1;
			relay += (runCost[i] as { relay: number }).relay + 1;
		});
		(op.list?.ranges ?? []).forEach((r, i) => {
			if (r[0] >= len) return;
			script += (rangeCost[i] as { script: number }).script + 1;
			relay += (rangeCost[i] as { relay: number }).relay + 1;
		});
		return { script, relay };
	};
	// 2% margin for what the estimate leaves out (shorter numbers, the list object itself).
	const target = { script: budget.script * 0.98, relay: budget.relay * 0.98 };
	let lo = 0;
	let hi = chars.length;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		const c = costAt(mid);
		if (c.script <= target.script && c.relay <= target.relay) lo = mid;
		else hi = mid - 1;
	}
	let out = truncatedTextOp(op, lo);
	for (let guard = 0; !fits(out) && lo > 0 && guard < 40; guard++) {
		lo = Math.floor(lo * 0.9);
		out = truncatedTextOp(op, lo);
	}
	warnings?.add(
		"TEXT_TRUNCATED",
		"Some text was too large to send to Figma in one piece and was cut short.",
		{ example: op.name },
	);
	return out;
}

// ---------------------------------------------------------------------------------------------
// Chunking (spec §11.2)
// ---------------------------------------------------------------------------------------------

function varsOf(op: BuildOp, svgBindings: Record<string, string>): string[] {
	const out: string[] = [];
	const b = op.bind;
	if (b) {
		for (const v of b.fills ?? []) if (v) out.push(v);
		if (b.strokeColor) out.push(b.strokeColor);
		for (const v of Object.values(b.fields ?? {})) out.push(v);
		for (const e of b.effects ?? [])
			if (e) for (const v of Object.values(e)) if (v) out.push(v);
	}
	if (op.op === "text")
		for (const r of op.runs)
			for (const v of Object.values(r.bind ?? {})) out.push(v);
	if (op.op === "svg") out.push(...Object.values(svgBindings));
	return out;
}

/**
 * Accumulates ops while the payload stays under chunkMaxBytes (minus room for the script body)
 * and the weighted count under chunkMaxOps. Each chunk carries only the SVG markup, fonts,
 * variables and collections its own ops use.
 */
export function chunkOps(
	ops: readonly BuildOp[],
	svgs: ReadonlyMap<string, string>,
	limits: Pick<
		ModeLimits,
		"chunkMaxBytes" | "chunkMaxOps" | "relayMessageMaxBytes"
	>,
	extra: { svgColorBindings: Record<string, string> },
): BuildChunk[] {
	const budget = chunkBudget(limits);
	const chunks: BuildChunk[] = [];
	let cur: BuildChunk | null = null;
	const fontKeys = new Set<string>();
	const varSet = new Set<string>();
	const colSet = new Set<string>();
	const finish = () => {
		if (!cur) return;
		cur.vars = [...varSet];
		cur.collections = [...colSet];
		chunks.push(cur);
		cur = null;
		fontKeys.clear();
		varSet.clear();
		colSet.clear();
	};
	for (const op of ops) {
		const opCost = sentCost(JSON.stringify(op));
		const svgKey = op.op === "svg" ? op.svg : null;
		const svgCost =
			svgKey && !(cur as BuildChunk | null)?.svgs[svgKey]
				? sentCost(JSON.stringify(svgs.get(svgKey) ?? ""))
				: { script: 0, relay: 0 };
		const w = opWeight(op);
		const c = cur as BuildChunk | null;
		if (
			c?.ops.length &&
			(c.bytes + opCost.script + svgCost.script > budget.script ||
				c.relayBytes + opCost.relay + svgCost.relay > budget.relay ||
				c.weight + w > limits.chunkMaxOps)
		)
			finish();
		if (!cur)
			cur = {
				index: chunks.length,
				ops: [],
				svgs: {},
				fonts: [],
				vars: [],
				collections: [],
				weight: 0,
				bytes: 0,
				relayBytes: 0,
			};
		const chunk = cur as BuildChunk;
		chunk.ops.push(op);
		chunk.weight += w;
		chunk.bytes += opCost.script + svgCost.script;
		chunk.relayBytes += opCost.relay + svgCost.relay;
		if (svgKey && !chunk.svgs[svgKey])
			chunk.svgs[svgKey] = svgs.get(svgKey) ?? "";
		if (op.op === "text")
			for (const r of op.runs) {
				const k = `${r.font.family}|${r.font.style}`;
				if (!fontKeys.has(k)) {
					fontKeys.add(k);
					chunk.fonts.push({ ...r.font });
				}
			}
		for (const v of varsOf(op, extra.svgColorBindings)) varSet.add(v);
		for (const m of op.explicitModes ?? []) colSet.add(m.collectionId);
	}
	finish();
	return chunks;
}

/**
 * The send-time guard's split (pipeline): a chunk whose built script or relay message came out
 * over the cap is sent as two halves, in order (parent ids flow through the results). Null when
 * it holds a single op.
 */
export function splitChunk(
	chunk: BuildChunk,
	extra: { svgColorBindings: Record<string, string> },
): [BuildChunk, BuildChunk] | null {
	if (chunk.ops.length < 2) return null;
	const mid = Math.ceil(chunk.ops.length / 2);
	const svgs = new Map(Object.entries(chunk.svgs));
	const unlimited = {
		chunkMaxBytes: Number.POSITIVE_INFINITY,
		chunkMaxOps: Number.POSITIVE_INFINITY,
		relayMessageMaxBytes: Number.POSITIVE_INFINITY,
	};
	const a = chunkOps(chunk.ops.slice(0, mid), svgs, unlimited, extra)[0];
	const b = chunkOps(chunk.ops.slice(mid), svgs, unlimited, extra)[0];
	if (!a || !b) return null;
	return [
		{ ...a, index: chunk.index },
		{ ...b, index: chunk.index },
	];
}

/**
 * Before sending a chunk: an op whose parent failed in an earlier chunk moves to its nearest
 * created ancestor, with `rel` recomputed from container-space boxes and ABSOLUTE positioning when
 * that ancestor has auto layout. Ancestry never crosses the import container: an op whose only
 * surviving ancestors are the person's page or parent is skipped (and counted as failed so its
 * own children skip too).
 */
export function remapFailedParents(
	chunk: BuildChunk,
	failed: Set<string>,
	plan: Pick<BuildPlan, "parentOf" | "absBox" | "autoLayout">,
): { chunk: BuildChunk; skipped: string[] } {
	const skipped: string[] = [];
	const ops: BuildOp[] = [];
	for (const op of chunk.ops) {
		if (!failed.has(op.parent)) {
			ops.push(op);
			continue;
		}
		let a = op.parent;
		let guard = 0;
		while (failed.has(a) && guard++ < 100000)
			a = plan.parentOf.get(a) ?? "@page";
		if (a === "@page" || a === "@parent") {
			skipped.push(op.id);
			failed.add(op.id);
			continue;
		}
		const own = plan.absBox.get(op.id);
		const anc = plan.absBox.get(a);
		const moved: BuildOp = { ...op, parent: a } as BuildOp;
		if (own && anc)
			moved.rel = rbox({
				x: own.x - anc.x,
				y: own.y - anc.y,
				w: own.w,
				h: own.h,
			});
		moved.child = {
			positioning: plan.autoLayout.has(a) ? "ABSOLUTE" : "AUTO",
			sizingH: "FIXED",
			sizingV: "FIXED",
			constraints: { horizontal: "MIN", vertical: "MIN" },
		};
		ops.push(moved);
	}
	return { chunk: { ...chunk, ops }, skipped };
}
