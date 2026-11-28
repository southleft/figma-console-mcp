/**
 * RawCapture → LayerSpec (spec §6). Pure: no browser, no Figma.
 *
 * One FrameSpecRoot per captured root (the page, or each selector match). The tree mirrors the
 * composed DOM minus what isn't a layer: inline elements inside text (`inl`) become runs,
 * pseudo-elements are merged in from the DOM snapshot (mergePseudo), and page-level
 * `position: fixed` elements move to the root. Paints, strokes, radii and effects follow the
 * §6.2 table; text follows §6.3 (one node per paragraph, runs, lists, truncation); transforms
 * §6.6 (translation and scale folded into the geometry, rotation kept for the builder).
 *
 * Images and rasters are only *requested* here (keys in the spec); the images pipeline fetches,
 * transcodes and uploads them and substitutes the Figma hashes later.
 */

import { toHex } from "./color.js";
import {
	type Affine,
	decomposeMatrix,
	isTransparent,
	parseBoxShadow,
	parseColor,
	parseFilter,
	parseLength,
	parseRadius,
	parseTransformMatrix,
	px,
	splitTopLevel,
} from "./css-values.js";
import { familyKey, normalizeFamily } from "./fonts.js";
import { parseGradient } from "./gradients.js";
import {
	layerValue,
	objectFitToImage,
	resolveBackgroundFit,
} from "./image-fit.js";
import {
	NAME_RANK,
	nameFor,
	sanitizeName,
	svgTitle,
	textLayerName,
} from "./naming.js";
import { isBlockDisplay, isFlexOrGrid, sv, unionBox } from "./spec-util.js";
import { warnSpec } from "./spec-warnings.js";
import { STYLE_PROPERTY_BY_KEY } from "./style-keys.js";
import {
	buildRun,
	hasPrivateUseChars,
	isKnownListStyle,
	isNativeList,
	listMarker,
	listNumbers,
	median,
	resolveTextAlign,
	runTextShadow,
	runTextStroke,
	textGeometryMode,
} from "./text.js";
import type {
	BlendModeName,
	Box,
	CascadeHints,
	Corners,
	DomSnapshotSummary,
	EffectSpec,
	FrameSpec,
	FrameSpecRoot,
	ImageRequest,
	ImageSpec,
	PaintSpec,
	RasterRequest,
	RawCapture,
	RawNode,
	RawRect,
	RectSpec,
	ResolvedViewport,
	RGBA,
	Sides,
	SpecNode,
	SpecNodeMeta,
	SpecTransform,
	StrokeSpec,
	SvgImageRequest,
	SvgSpec,
	TextRun,
	TextSpec,
} from "./types.js";
import type { WarningCollector } from "./warnings.js";

export interface NormalizeOptions {
	maxHeight: number;
	fullPage: boolean;
	images: "embed" | "placeholder" | "skip";
	rasterizeUnsupported: boolean;
	/** Screenshot fallbacks per frame (collector rasters included). */
	rasterMaxCount: number;
}

export interface NormalizeContext {
	options: NormalizeOptions;
	warnings?: WarningCollector;
	viewport: ResolvedViewport;
	/** Index of this capture's first frame within the call. */
	frameIndex: number;
	snapshot: DomSnapshotSummary | null;
	hints: CascadeHints | null;
	/** Verified values of the cascade hints (raw index → property → value), when known. */
	hintValues?: Map<number, Record<string, string>>;
	/** Figma font families from the probe (absent in a capture-only dry run). */
	availableFamilies?: ReadonlySet<string>;
	/** Page host or title, for frame names. */
	sourceName?: string;
}

export interface NormalizeResult {
	frames: FrameSpecRoot[];
	imageRequests: ImageRequest[];
	rasterRequests: RasterRequest[];
	svgImageRequests: SvgImageRequest[];
}

/** Figma's createImage limit; taller rasters are tiled (spec §6.5). */
/** Characters per text layer (plan.ts also bounds a text op by what one chunk can carry). */
const TEXT_MAX_CHARS = 100_000;
const RASTER_TILE_PX = 4096;
const PLACEHOLDER_GRAY: RGBA = {
	r: 0xe5 / 255,
	g: 0xe7 / 255,
	b: 0xeb / 255,
	a: 1,
};
const WHITE: RGBA = { r: 1, g: 1, b: 1, a: 1 };
const ZERO_SIDES: Sides = { top: 0, right: 0, bottom: 0, left: 0 };

const BLEND_MODES: Readonly<Record<string, BlendModeName>> = {
	multiply: "MULTIPLY",
	screen: "SCREEN",
	overlay: "OVERLAY",
	darken: "DARKEN",
	lighten: "LIGHTEN",
	"color-dodge": "COLOR_DODGE",
	"color-burn": "COLOR_BURN",
	"hard-light": "HARD_LIGHT",
	"soft-light": "SOFT_LIGHT",
	difference: "DIFFERENCE",
	exclusion: "EXCLUSION",
	hue: "HUE",
	saturation: "SATURATION",
	color: "COLOR",
	luminosity: "LUMINOSITY",
	"plus-lighter": "LINEAR_DODGE",
	"plus-darker": "LINEAR_BURN",
};

export function blendModeFor(v: string | undefined): BlendModeName | undefined {
	if (!v) return undefined;
	return BLEND_MODES[v.trim().toLowerCase()];
}

function rectToBox(r: RawRect): Box {
	return { x: r[0], y: r[1], w: Math.max(0, r[2]), h: Math.max(0, r[3]) };
}

function r2(v: number): number {
	const x = Math.round(v * 100) / 100;
	return Object.is(x, -0) ? 0 : x;
}

function roundBox(b: Box): Box {
	return {
		x: r2(b.x),
		y: r2(b.y),
		w: r2(Math.max(0, b.w)),
		h: r2(Math.max(0, b.h)),
	};
}

// ---------------------------------------------------------------------------------------------
// mergePseudo (spec §6, first step)
// ---------------------------------------------------------------------------------------------

export interface MergedCapture {
	/** raw.nodes plus one node per placed pseudo-element (indices ≥ raw.nodes.length). */
	nodes: RawNode[];
	/** Layer children per node index (inline `inl` nodes excluded), pseudo-elements in place. */
	children: number[][];
	/** Pseudo-elements dropped (no snapshot, or no box). */
	skipped: number;
}

function decodeContentString(content: string): string | null {
	const m = /^"((?:[^"\\]|\\.)*)"$/.exec(content.trim());
	if (!m) return null;
	return (m[1] as string).replace(
		/\\([0-9a-fA-F]{1,6})\s?|\\(.)/g,
		(_x, hex, ch) =>
			hex
				? String.fromCodePoint(Math.min(Number.parseInt(hex, 16), 0x10ffff))
				: ch,
	);
}

/**
 * Joins `pseudoStyles` with the snapshot's pseudo boxes: each becomes a RawNode (`pseudo: kind`)
 * placed as the host's first (`before`) or last (`after`) child, with the snapshot's box and
 * generated text (counters resolved by Chrome) and one run of the pseudo's run style. A
 * `content: url(…)` becomes an image node. Entries without a snapshot box are dropped and counted.
 */
export function mergePseudo(
	raw: RawCapture,
	snapshot: DomSnapshotSummary | null,
	warnings?: WarningCollector,
	opts?: {
		availableFamilies?: ReadonlySet<string>;
		rasterizeUnsupported?: boolean;
	},
): MergedCapture {
	const nodes = raw.nodes.slice();
	const children: number[][] = nodes.map(() => []);
	for (const n of raw.nodes) {
		if (n.inl || n.p < 0) continue;
		children[n.p]?.push(n.i);
	}
	const boxes = new Map<string, DomSnapshotSummary["pseudo"][number]>();
	for (const p of snapshot?.pseudo ?? []) {
		if (p.kind === "marker") continue;
		const key = `${p.host}|${p.kind}`;
		if (!boxes.has(key)) boxes.set(key, p);
	}
	const imageByUrl = new Map<string, number>();
	raw.images.forEach((im, idx) => {
		if (!imageByUrl.has(im.url)) imageByUrl.set(im.url, idx);
	});
	const availableKeys = opts?.availableFamilies
		? new Set([...opts.availableFamilies].map((f) => familyKey(f)))
		: null;
	let skipped = 0;
	for (const ps of raw.pseudoStyles ?? []) {
		const host = raw.nodes[ps.host];
		const sp = boxes.get(`${ps.host}|${ps.kind}`);
		if (!host || !sp) {
			skipped++;
			continue;
		}
		const dx = sp.hostBox ? host.r[0] - sp.hostBox[0] : 0;
		const dy = sp.hostBox ? host.r[1] - sp.hostBox[1] : 0;
		const box: RawRect = [sp.box[0] + dx, sp.box[1] + dy, sp.box[2], sp.box[3]];
		const urlMatch = /^url\("((?:[^"\\]|\\.)*)"\)$/.exec(ps.content.trim());
		const text = sp.text ?? (urlMatch ? null : decodeContentString(ps.content));
		if ((box[2] <= 0 || box[3] <= 0) && !text) {
			skipped++;
			continue;
		}
		const i = nodes.length;
		const node: RawNode = {
			i,
			p: ps.host,
			k: "el",
			tag: `::${ps.kind}`,
			r: box,
			s: ps.s,
			sig: host.sig,
			pseudo: ps.kind,
		};
		if (urlMatch) {
			const url = (urlMatch[1] as string).replace(/\\(.)/g, "$1");
			const idx = imageByUrl.get(url);
			if (idx !== undefined) {
				node.k = "img";
				node.img = idx;
			}
		} else if (text) {
			const lines = (sp.lines ?? []).map(
				(l) => [l[0] + dx, l[1] + dy, l[2], l[3]] as RawRect,
			);
			const ub = unionBox(lines.map(rectToBox));
			node.text = {
				chars: text,
				runs: [[0, text.length, ps.rs, i]],
				lines: Math.max(1, lines.length),
				rect: ub ? [ub.x, ub.y, ub.w, ub.h] : box,
				ta: "start",
				ti: "0px",
				ws: "normal",
			};
			const rs = raw.runStyles[ps.rs];
			if (availableKeys && rs && hasPrivateUseChars(text)) {
				const fams = (rs.ff ?? "")
					.split(",")
					.map((f) => normalizeFamily(f))
					.filter(
						(f) =>
							f.key &&
							!/^(sansserif|serif|monospace|systemui|cursive|fantasy|emoji)$/.test(
								f.key,
							),
					);
				if (!fams.some((f) => availableKeys.has(f.key))) {
					warnSpec(warnings, "ICON_FONT_MISSING", {
						example: fams[0]?.name ?? "icon font",
					});
					if (opts?.rasterizeUnsupported) {
						node.k = "raster";
						node.raster = "icon-font";
						delete node.text;
					}
				}
			}
		}
		nodes.push(node);
		children.push([]);
		const list = children[ps.host];
		if (!list) continue;
		if (ps.kind === "before") list.unshift(i);
		else list.push(i);
	}
	if (skipped > 0)
		warnSpec(warnings, "PSEUDO_SKIPPED", {
			count: skipped,
			...(snapshot ? {} : { example: "no-snapshot" }),
		});
	return { nodes, children, skipped };
}

// ---------------------------------------------------------------------------------------------
// Hints
// ---------------------------------------------------------------------------------------------

const KEY_BY_PROPERTY: ReadonlyMap<string, string> = new Map(
	Object.entries(STYLE_PROPERTY_BY_KEY).map(([k, p]) => [p, k]),
);

function attachHints(
	nodes: readonly RawNode[],
	ctx: NormalizeContext,
): Map<number, Record<string, [string, string]>> {
	const out = new Map<number, Record<string, [string, string]>>();
	for (const n of nodes) {
		if (n.vr && Object.keys(n.vr).length) out.set(n.i, { ...n.vr });
	}
	for (const [idx, props] of ctx.hints?.hints ?? []) {
		const values = ctx.hintValues?.get(idx);
		const rec = out.get(idx) ?? {};
		for (const [prop, name] of Object.entries(props)) {
			const key =
				STYLE_PROPERTY_BY_KEY[prop] !== undefined
					? prop
					: KEY_BY_PROPERTY.get(prop);
			if (!key || typeof name !== "string") continue;
			// Cascade hints take precedence over the page-matcher's (spec §6).
			rec[key] = [name, values?.[prop] ?? values?.[key] ?? ""];
		}
		if (Object.keys(rec).length) out.set(idx, rec);
	}
	return out;
}

// ---------------------------------------------------------------------------------------------
// Geometry maps (transforms, selector shift)
// ---------------------------------------------------------------------------------------------

/** Scale + translate (no rotation): p' = (sx·x + tx, sy·y + ty). */
interface GeoMap {
	sx: number;
	sy: number;
	tx: number;
	ty: number;
}

const IDENTITY_MAP: GeoMap = { sx: 1, sy: 1, tx: 0, ty: 0 };

function mapBox(m: GeoMap, r: RawRect): Box {
	return {
		x: m.sx * r[0] + m.tx,
		y: m.sy * r[1] + m.ty,
		w: Math.abs(m.sx) * Math.max(0, r[2]),
		h: Math.abs(m.sy) * Math.max(0, r[3]),
	};
}

function composeMap(outer: GeoMap, inner: GeoMap): GeoMap {
	return {
		sx: outer.sx * inner.sx,
		sy: outer.sy * inner.sy,
		tx: outer.sx * inner.tx + outer.tx,
		ty: outer.sy * inner.ty + outer.ty,
	};
}

interface ParsedTf {
	m: Affine;
	ox: number;
	oy: number;
}

function parseTf(tf: string | undefined): ParsedTf | null {
	if (!tf) return null;
	const bar = tf.lastIndexOf("|");
	const m = parseTransformMatrix(bar >= 0 ? tf.slice(0, bar) : tf);
	if (!m) return null;
	const origin =
		bar >= 0
			? tf
					.slice(bar + 1)
					.trim()
					.split(/\s+/)
			: [];
	return {
		m,
		ox: Number.parseFloat(origin[0] ?? "0") || 0,
		oy: Number.parseFloat(origin[1] ?? "0") || 0,
	};
}

// ---------------------------------------------------------------------------------------------
// Frame builder
// ---------------------------------------------------------------------------------------------

interface Shared {
	raw: RawCapture;
	merged: MergedCapture;
	ctx: NormalizeContext;
	hints: Map<number, Record<string, [string, string]>>;
	imageRequests: Map<string, ImageRequest>;
	rasterRequests: RasterRequest[];
	svgImageRequests: SvgImageRequest[];
	imageByUrl: Map<string, number>;
	truncated: Set<number>;
	keyPrefix: string;
}

interface BuildEnv {
	geo: GeoMap;
	/** Pure translations still rendered on the page (raster screenshot offsets). */
	screenDx: number;
	screenDy: number;
	/** An ancestor has a transform: position:fixed is relative to it, not the viewport. */
	transformedAncestor: boolean;
	/** Cumulative ancestor scale ≠ 1 (SCALE_APPROXIMATED for text). */
	scaled: boolean;
	parentStyle: Readonly<Record<string, string>>;
	parentInlineFlow: boolean;
	/** Content box of the parent (anonymous text geometry). */
	parentContent: Box;
	parentPo: number;
}

interface Paints {
	fills: PaintSpec[];
	strokes?: StrokeSpec;
	sideOverlays?: FrameSpec["sideOverlays"];
	radius?: Corners;
	effects?: EffectSpec[];
	clips: boolean;
	opacity?: number;
	blendMode?: BlendModeName;
	/** Background images that don't cover the node: own rects (pinned first children). */
	extra: RectSpec[];
}

class FrameBuilder {
	readonly meta = new Map<string, SpecNodeMeta>();
	private dom = 0;
	private rasters = 0;
	private readonly fixed: SpecNode[] = [];
	private readonly svgRemap = new Map<number, number>();
	readonly svgs: string[] = [];
	private readonly prefix: string;
	private readonly pageRoot: boolean;
	private rootHeight = Number.POSITIVE_INFINITY;
	private readonly warnings: WarningCollector | undefined;

	constructor(
		private readonly s: Shared,
		readonly frameIndex: number,
		private readonly rootIdx: number,
		private readonly rootOrdinal: number,
	) {
		this.prefix = `f${frameIndex}:`;
		this.pageRoot = !s.raw.rootSelectors?.length;
		this.warnings = s.ctx.warnings;
		this.rasters = s.raw.counts?.raster ?? 0;
	}

	private styleOf(n: RawNode): Readonly<Record<string, string>> {
		return this.s.raw.styles[n.s] ?? {};
	}

	private id(n: RawNode | number, suffix = ""): string {
		const i = typeof n === "number" ? n : n.i;
		return `${this.prefix}n${i}${suffix}`;
	}

	private po(n: RawNode, fallback: number): number {
		const v = this.s.ctx.snapshot?.paintOrder.get(n.i);
		return v === undefined ? fallback : v;
	}

	private setMeta(
		node: SpecNode,
		raw: RawNode | null,
		style: Readonly<Record<string, string>>,
		po: number,
		rank: number,
		extra?: Partial<SpecNodeMeta>,
	): void {
		const own = !!raw && !!this.s.ctx.snapshot?.paintOrder.has(raw.i);
		this.meta.set(node.id, {
			raw: raw ? raw.i : -1,
			dom: this.dom++,
			po,
			...(own ? { ownPo: true } : {}),
			nameRank: rank,
			style,
			childStyle: style,
			transformed: false,
			translate: [0, 0],
			...extra,
		});
	}

	// ---------------------------------------------------------------- names

	private textOf(i: number, max = 80): string {
		let out = "";
		const stack = [i];
		let guard = 0;
		while (stack.length && out.length < max && guard++ < 2000) {
			const k = stack.pop() as number;
			const n = this.s.merged.nodes[k];
			if (!n) continue;
			if (n.text?.chars) out += (out ? " " : "") + n.text.chars;
			else if (n.control?.text) out += (out ? " " : "") + n.control.text;
			const kids = this.s.merged.children[k] ?? [];
			for (let q = kids.length - 1; q >= 0; q--) stack.push(kids[q] as number);
		}
		return out.slice(0, max);
	}

	private headingOf(i: number): string | undefined {
		const stack = [...(this.s.merged.children[i] ?? [])].reverse();
		let guard = 0;
		while (stack.length && guard++ < 2000) {
			const k = stack.pop() as number;
			const n = this.s.merged.nodes[k];
			if (!n) continue;
			if (/^h[1-6]$/.test(n.tag)) return this.textOf(k);
			const kids = this.s.merged.children[k] ?? [];
			for (let q = kids.length - 1; q >= 0; q--) stack.push(kids[q] as number);
		}
		return undefined;
	}

	private nameOf(n: RawNode): { name: string; rank: number } {
		if (n.pseudo) return { name: `::${n.pseudo}`, rank: NAME_RANK.semantic };
		const tag = n.tag.toLowerCase();
		const input: Parameters<typeof nameFor>[0] = { tag };
		if (n.a) input.attrs = n.a;
		const role = (n.a?.role ?? "").toLowerCase();
		if (tag === "a" || tag === "button" || role === "button")
			input.text = this.textOf(n.i);
		else if (n.text?.chars) input.text = n.text.chars;
		if (tag === "section") {
			const h = this.headingOf(n.i);
			if (h) input.heading = h;
		}
		if (n.k === "svg" && n.svg !== undefined) {
			const t = svgTitle(this.s.raw.svgs[n.svg]);
			if (t) input.svgTitle = t;
		}
		return nameFor(input);
	}

	// ---------------------------------------------------------------- paints

	private imageKey(idx: number): string {
		return `${this.s.keyPrefix}${idx}`;
	}

	private requestImage(idx: number, nodeId: string): string | null {
		const im = this.s.raw.images[idx];
		if (!im) return null;
		const key = this.imageKey(idx);
		let req = this.s.imageRequests.get(key);
		if (!req) {
			req = { key, url: im.url, kind: im.kind, nodes: [] };
			if (im.natural) req.natural = [im.natural[0], im.natural[1]];
			if (im.dataUrl) req.dataUrl = im.dataUrl;
			this.s.imageRequests.set(key, req);
		}
		if (req.nodes.length < 200 && !req.nodes.includes(nodeId))
			req.nodes.push(nodeId);
		return key;
	}

	private backgroundPaints(
		style: Readonly<Record<string, string>>,
		box: Box,
		nodeId: string,
		extra: RectSpec[],
		po: number,
	): PaintSpec[] {
		const fills: PaintSpec[] = [];
		const bg = parseColor(style.bg);
		if (style.bg && !bg)
			warnSpec(this.warnings, "COLOR_UNSUPPORTED", { example: style.bg });
		if (bg && !isTransparent(bg)) fills.push({ type: "SOLID", color: bg });
		const bgi = style.bgi;
		if (!bgi || bgi === "none") return fills;
		const layers = splitTopLevel(bgi).slice(0, 16);
		// CSS lists the top layer first; Figma paints the last fill on top.
		for (let k = layers.length - 1; k >= 0; k--) {
			const layer = layers[k] as string;
			const blend = blendModeFor(layerValue(style.bgbm, k, "normal"));
			const withBlend = (p: PaintSpec): PaintSpec =>
				blend ? { ...p, blendMode: blend } : p;
			if (/gradient\(/i.test(layer)) {
				const g = parseGradient(layer, box.w, box.h, this.warnings);
				if (g) fills.push(withBlend(g));
				else
					warnSpec(this.warnings, "GRADIENT_UNSUPPORTED", {
						example: layer.slice(0, 60),
					});
				continue;
			}
			const um = /^url\("((?:[^"\\]|\\.)*)"\)$/.exec(layer.trim());
			if (!um) continue;
			const mode = this.s.ctx.options.images;
			if (mode === "skip") continue;
			if (mode === "placeholder") {
				fills.push({ type: "SOLID", color: { ...PLACEHOLDER_GRAY } });
				continue;
			}
			const url = (um[1] as string).replace(/\\(.)/g, "$1");
			const idx = this.s.imageByUrl.get(url);
			if (idx === undefined) continue;
			const key = this.requestImage(idx, nodeId);
			if (!key) continue;
			const btw = px(style.btw);
			const brw = px(style.brw);
			const bbw = px(style.bbw);
			const blw = px(style.blw);
			const origin = layerValue(style.bgo, k, "padding-box");
			const area: Box = { x: 0, y: 0, w: box.w, h: box.h };
			if (origin !== "border-box") {
				area.x += blw;
				area.y += btw;
				area.w -= blw + brw;
				area.h -= btw + bbw;
			}
			if (origin === "content-box") {
				area.x += px(style.pl);
				area.y += px(style.pt);
				area.w -= px(style.pl) + px(style.pr);
				area.h -= px(style.pt) + px(style.pb);
			}
			area.w = Math.max(0, area.w);
			area.h = Math.max(0, area.h);
			const fit = {
				size: layerValue(style.bgs, k, "auto"),
				position: layerValue(style.bgp, k, "0% 0%"),
				repeat: layerValue(style.bgr, k, "repeat"),
				area,
				node: { w: box.w, h: box.h },
			};
			const natural = this.s.raw.images[idx]?.natural;
			const res = resolveBackgroundFit(fit, natural);
			if (res.rect) {
				const rect: RectSpec = {
					type: "RECT",
					id: `${nodeId}~bg${k}`,
					name: "Background image",
					tag: "#background",
					box: {
						x: box.x + res.rect.x,
						y: box.y + res.rect.y,
						w: res.rect.w,
						h: res.rect.h,
					},
					flow: "abs",
					fills: [withBlend({ type: "IMAGE", image: key, scaleMode: "FILL" })],
					synthetic: "background",
				};
				extra.push(rect);
				this.setMeta(rect, null, {}, po, NAME_RANK.tag, { pin: true });
				continue;
			}
			const paint: PaintSpec = {
				type: "IMAGE",
				image: key,
				scaleMode: res.scaleMode,
			};
			if (res.imageTransform) paint.imageTransform = res.imageTransform;
			if (res.scalingFactor !== undefined)
				paint.scalingFactor = res.scalingFactor;
			if (res.needsNatural) paint.fit = fit;
			fills.push(withBlend(paint));
		}
		return fills;
	}

	private strokesOf(
		style: Readonly<Record<string, string>>,
		box: Box,
	): {
		strokes?: StrokeSpec;
		overlays?: FrameSpec["sideOverlays"];
	} {
		const sides = [
			{
				side: "top" as const,
				w: px(style.btw),
				st: style.bts,
				c: style.btc,
				len: box.w,
			},
			{
				side: "right" as const,
				w: px(style.brw),
				st: style.brs,
				c: style.brc,
				len: box.h,
			},
			{
				side: "bottom" as const,
				w: px(style.bbw),
				st: style.bbs,
				c: style.bbc,
				len: box.w,
			},
			{
				side: "left" as const,
				w: px(style.blw),
				st: style.bls,
				c: style.blc,
				len: box.h,
			},
		].map((x) => ({ ...x, color: parseColor(x.c) }));
		const visible = sides.filter(
			(x) =>
				x.w > 0 &&
				x.st !== undefined &&
				x.st !== "none" &&
				x.st !== "hidden" &&
				x.color !== null &&
				!isTransparent(x.color),
		);
		if (!visible.length) return {};
		const byColor = new Map<
			string,
			{ length: number; sides: typeof visible }
		>();
		for (const x of visible) {
			const k = toHex(x.color as RGBA);
			const e = byColor.get(k) ?? { length: 0, sides: [] };
			e.length += x.len * Math.max(1, x.w);
			e.sides.push(x);
			byColor.set(k, e);
		}
		const main = [...byColor.values()].sort(
			(a, b) => b.length - a.length,
		)[0] as {
			length: number;
			sides: typeof visible;
		};
		const lead = main.sides[0] as (typeof visible)[number];
		const weights: Sides = { ...ZERO_SIDES };
		for (const x of main.sides) weights[x.side] = x.w;
		let style2: StrokeSpec["style"] = "SOLID";
		let dash: [number, number] | undefined;
		let cap: "ROUND" | undefined;
		switch (lead.st) {
			case "dashed":
				style2 = "DASHED";
				dash = [2 * lead.w, 2 * lead.w];
				break;
			case "dotted":
				style2 = "DOTTED";
				dash = [lead.w, lead.w];
				cap = "ROUND";
				break;
			case "solid":
				break;
			default:
				warnSpec(this.warnings, "BORDER_STYLE_APPROXIMATED", {
					example: lead.st,
				});
		}
		const strokes: StrokeSpec = {
			color: lead.color as RGBA,
			weights,
			style: style2,
			align: "INSIDE",
		};
		if (dash) strokes.dash = dash;
		if (cap) strokes.cap = cap;
		const overlays = visible
			.filter((x) => !main.sides.includes(x))
			.map((x) => ({ side: x.side, color: x.color as RGBA, width: x.w }));
		return overlays.length ? { strokes, overlays } : { strokes };
	}

	private radiusOf(
		style: Readonly<Record<string, string>>,
		box: Box,
	): Corners | undefined {
		const c: Corners = {
			topLeft: parseRadius(style.rtl, box.w, box.h),
			topRight: parseRadius(style.rtr, box.w, box.h),
			bottomRight: parseRadius(style.rbr, box.w, box.h),
			bottomLeft: parseRadius(style.rbl, box.w, box.h),
		};
		return c.topLeft || c.topRight || c.bottomRight || c.bottomLeft
			? c
			: undefined;
	}

	private paintsOf(
		n: RawNode,
		style: Readonly<Record<string, string>>,
		box: Box,
		nodeId: string,
		po: number,
		skipBackground = false,
	): Paints {
		const extra: RectSpec[] = [];
		const out: Paints = {
			fills: [],
			clips: false,
			extra,
		};
		const ox = sv(style, "ox");
		const oy = sv(style, "oy");
		out.clips = ox !== "visible" || oy !== "visible";
		const op = Number.parseFloat(sv(style, "op"));
		if (Number.isFinite(op) && op < 1) out.opacity = Math.max(0, op);
		const blend = blendModeFor(style.mbm);
		if (blend) out.blendMode = blend;
		let radius = this.radiusOf(style, box);
		const cp = style.cp;
		if (cp && cp !== "none") {
			const circle = /^circle\(\s*50%\s*(?:at\s+50%\s+50%\s*)?\)$/.exec(cp);
			const inset = /^inset\(\s*0(?:px)?\s+round\s+([^)]+)\)$/.exec(cp);
			if (circle) {
				const r = Math.min(box.w, box.h) / 2;
				radius = { topLeft: r, topRight: r, bottomRight: r, bottomLeft: r };
				out.clips = true;
			} else if (inset) {
				const r = parseRadius(
					(inset[1] as string).trim().split(/\s+/)[0],
					box.w,
					box.h,
				);
				radius = { topLeft: r, topRight: r, bottomRight: r, bottomLeft: r };
				out.clips = true;
			} else
				warnSpec(this.warnings, "CLIP_PATH_IGNORED", {
					example: cp.slice(0, 40),
				});
		}
		if (radius) out.radius = radius;
		if (n.vh) return out;
		if (!skipBackground)
			out.fills = this.backgroundPaints(style, box, nodeId, extra, po);
		const st = this.strokesOf(style, box);
		if (st.strokes) out.strokes = st.strokes;
		if (st.overlays) out.sideOverlays = st.overlays;
		const effects: EffectSpec[] = [];
		const ols = style.ols;
		const olw = px(style.olw);
		const olc = parseColor(style.olc);
		if (ols && ols !== "none" && olw > 0 && olc && !isTransparent(olc)) {
			if (!out.strokes) {
				out.strokes = {
					color: olc,
					weights: { top: olw, right: olw, bottom: olw, left: olw },
					style:
						ols === "dashed" ? "DASHED" : ols === "dotted" ? "DOTTED" : "SOLID",
					align: "OUTSIDE",
				};
				if (ols === "dashed") out.strokes.dash = [2 * olw, 2 * olw];
				if (ols === "dotted") out.strokes.dash = [olw, olw];
			} else {
				effects.push({
					type: "DROP_SHADOW",
					color: olc,
					offset: { x: 0, y: 0 },
					radius: 0,
					spread: Math.max(0, px(style.olo)) + olw,
				});
			}
		}
		const shadows = parseBoxShadow(style.sh);
		for (let k = shadows.length - 1; k >= 0; k--) {
			const s = shadows[k] as (typeof shadows)[number];
			if (isTransparent(s.color)) continue;
			effects.push({
				type: s.inset ? "INNER_SHADOW" : "DROP_SHADOW",
				color: s.color,
				offset: { x: s.x, y: s.y },
				radius: s.blur,
				spread: s.spread,
			});
		}
		if (style.fi && style.fi !== "none") {
			const f = parseFilter(style.fi);
			for (const d of f.dropShadows)
				effects.push({
					type: "DROP_SHADOW",
					color: d.color,
					offset: { x: d.x, y: d.y },
					radius: d.blur,
					spread: 0,
				});
			const blur = f.blur.reduce((a, b) => a + b, 0);
			if (blur > 0) effects.push({ type: "LAYER_BLUR", radius: 2 * blur });
			if (f.unsupported.length)
				warnSpec(this.warnings, "FILTER_IGNORED", {
					example: f.unsupported[0] as string,
				});
		}
		if (style.bf && style.bf !== "none") {
			const f = parseFilter(style.bf);
			const blur = f.blur.reduce((a, b) => a + b, 0);
			if (blur > 0) effects.push({ type: "BACKGROUND_BLUR", radius: 2 * blur });
			if (f.unsupported.length || f.dropShadows.length)
				warnSpec(this.warnings, "BACKDROP_FILTER_IGNORED", {
					example: f.unsupported[0] ?? "drop-shadow",
				});
		}
		if (effects.length) out.effects = effects;
		return out;
	}

	// ---------------------------------------------------------------- tree

	build(): FrameSpecRoot {
		const raw = this.s.raw;
		const ctx = this.s.ctx;
		const rootNode = this.s.merged.nodes[this.rootIdx] as RawNode;
		const vp = ctx.viewport;
		const opts = ctx.options;
		let geo = IDENTITY_MAP;
		let rootBox: Box;
		if (this.pageRoot) {
			const docH = Math.max(raw.doc.h, vp.height);
			const h = opts.fullPage ? Math.min(docH, opts.maxHeight) : vp.height;
			rootBox = { x: 0, y: 0, w: vp.width, h };
			this.rootHeight = h;
			if (opts.fullPage && docH > opts.maxHeight)
				warnSpec(this.warnings, "HEIGHT_CAPPED");
			if (raw.doc.w > vp.width + 1)
				warnSpec(this.warnings, "HORIZONTAL_OVERFLOW");
		} else {
			geo = { sx: 1, sy: 1, tx: -rootNode.r[0], ty: -rootNode.r[1] };
			rootBox = {
				x: 0,
				y: 0,
				w: Math.max(1, rootNode.r[2]),
				h: Math.max(1, rootNode.r[3]),
			};
		}
		const style = this.styleOf(rootNode);
		const rootId = this.id(rootNode);
		const po = this.po(rootNode, 0);
		const named = this.nameOf(rootNode);
		// The page root paints the canvas (html/body background propagation, spec §6.2), not the
		// html element's own background.
		const paints = this.paintsOf(
			rootNode,
			style,
			rootBox,
			rootId,
			po,
			this.pageRoot,
		);
		const sourceName = sanitizeName(
			ctx.sourceName || hostOf(raw.url) || raw.title || "Page",
			60,
		);
		let fills = paints.fills;
		if (this.pageRoot) {
			fills = this.canvasPaints(rootBox, rootId, paints.extra, po);
		} else if (!fills.some((p) => p.type === "SOLID" && p.color.a >= 1)) {
			const inherited =
				parseColor(raw.rootBackgrounds?.[this.rootOrdinal]) ??
				parseColor(raw.canvas.bg);
			const base = inherited && !isTransparent(inherited) ? inherited : WHITE;
			fills = [{ type: "SOLID", color: base }, ...fills];
		}
		const root: FrameSpec = {
			type: "FRAME",
			id: rootId,
			name: this.pageRoot
				? sanitizeName(`${sourceName} — ${vp.name}`, 120)
				: sanitizeName(`${sourceName} — ${named.name} — ${vp.name}`, 120),
			tag: rootNode.tag,
			box: rootBox,
			flow: "in",
			fills,
			clips: true,
			padding: paddingOf(style),
			children: [],
			isRoot: true,
		};
		if (paints.strokes && !this.pageRoot) root.strokes = paints.strokes;
		if (paints.sideOverlays && !this.pageRoot)
			root.sideOverlays = paints.sideOverlays;
		if (paints.radius && !this.pageRoot) root.radius = paints.radius;
		if (paints.effects && !this.pageRoot)
			root.effects = paints.effects.filter((e) => e.type !== "DROP_SHADOW");
		if (root.effects && !root.effects.length) delete root.effects;
		this.setMeta(root, rootNode, style, po, named.rank);
		const env: BuildEnv = {
			geo,
			screenDx: 0,
			screenDy: 0,
			transformedAncestor: false,
			scaled: false,
			parentStyle: style,
			parentInlineFlow: !!rootNode.inlineFlow,
			parentContent: rootNode.cr ? mapBox(geo, rootNode.cr) : rootBox,
			parentPo: po,
		};
		root.children.push(...paints.extra);
		if (rootNode.text) {
			const t = this.textNode(rootNode, rootNode, style, env, rootBox, true);
			if (t) root.children.push(t);
		} else {
			for (const c of this.s.merged.children[rootNode.i] ?? []) {
				const built = this.buildNode(c, env);
				if (built) root.children.push(built);
			}
			this.truncationRaster(rootNode, root, env);
		}
		if (this.fixed.length) {
			root.children.push(...this.fixed);
			root.fixedChildren = this.fixed.length;
		}
		if (this.s.ctx.snapshot) this.liftUntaggedPaintOrder(root);
		const frame: FrameSpecRoot = {
			frameIndex: this.frameIndex,
			name: root.name,
			viewport: { ...vp },
			root,
			svgs: this.svgs,
			zOrder: ctx.snapshot ? "chrome" : "approximated",
			layoutFallbacks: {},
			stats: {
				layers: 0,
				text: 0,
				images: 0,
				vectors: 0,
				rasters: 0,
				autoLayoutFrames: 0,
				gridFrames: 0,
				absoluteFrames: 0,
			},
			truncated: this.s.truncated.size > 0,
			meta: this.meta,
		};
		const sel = raw.rootSelectors?.[this.rootOrdinal];
		if (sel !== undefined) frame.selector = sel;
		return frame;
	}

	/**
	 * Nodes Chrome reported no paint order for (anonymous text, which the collector can't tag)
	 * inherited their parent's. Normal-flow content paints above negative z-index layers of the
	 * same stacking context, so such nodes are lifted just above any negative-z sibling.
	 */
	private liftUntaggedPaintOrder(f: FrameSpec): void {
		let negMax = Number.NEGATIVE_INFINITY;
		for (const c of f.children) {
			const m = this.meta.get(c.id);
			const z = Number.parseInt(sv(m?.childStyle ?? {}, "zi"), 10);
			if (m && Number.isFinite(z) && z < 0) negMax = Math.max(negMax, m.po);
		}
		for (const c of f.children) {
			const m = this.meta.get(c.id);
			if (
				m &&
				!m.ownPo &&
				!m.pin &&
				negMax > Number.NEGATIVE_INFINITY &&
				m.po <= negMax
			)
				m.po = negMax + 0.001;
			if (c.type === "FRAME") this.liftUntaggedPaintOrder(c);
		}
	}

	private canvasPaints(
		box: Box,
		nodeId: string,
		extra: RectSpec[],
		po: number,
	): PaintSpec[] {
		const canvas = this.s.raw.canvas;
		const style: Record<string, string> = {};
		if (canvas.bg) style.bg = canvas.bg;
		if (canvas.bgi) style.bgi = canvas.bgi;
		const fills = this.backgroundPaints(style, box, nodeId, extra, po);
		const opaque = fills.some((p) => p.type === "SOLID" && p.color.a >= 1);
		return opaque ? fills : [{ type: "SOLID", color: { ...WHITE } }, ...fills];
	}

	private transformFor(
		n: RawNode,
		env: BuildEnv,
	): {
		geo: GeoMap;
		transform?: SpecTransform;
		transformed: boolean;
		translate: [number, number];
		pureTranslate: boolean;
		scaled: boolean;
	} {
		const tf = n.k === "raster" ? null : parseTf(n.tf);
		if (!tf)
			return {
				geo: env.geo,
				transformed: false,
				translate: [0, 0],
				pureTranslate: false,
				scaled: false,
			};
		const d = decomposeMatrix(tf.m);
		const pure =
			Math.abs(tf.m.a - 1) < 1e-6 &&
			Math.abs(tf.m.b) < 1e-6 &&
			Math.abs(tf.m.c) < 1e-6 &&
			Math.abs(tf.m.d - 1) < 1e-6;
		let rotation = d.rotation;
		let sx = d.scaleX;
		let sy = d.scaleY;
		// Skew can't be rasterized instead: PREPARE leaves the element untransformed while rasters
		// are screenshotted, so the screenshot would show it unskewed too.
		if (sy < 0) {
			// A mirror (negative determinant) has no rotation+scale equivalent; keep the geometry.
			warnSpec(this.warnings, "SKEW_IGNORED", { example: this.nameOf(n).name });
			rotation = 0;
			sx = 1;
			sy = 1;
		} else if (Math.abs(d.skew) > 0.5) {
			warnSpec(this.warnings, "SKEW_IGNORED", { example: this.nameOf(n).name });
		}
		const O = { x: n.r[0] + tf.ox, y: n.r[1] + tf.oy };
		// p ↦ O + (e, f) + S·(p − O): translation and scale folded into the geometry (spec §6.6).
		const local: GeoMap = {
			sx,
			sy,
			tx: O.x + tf.m.e - sx * O.x,
			ty: O.y + tf.m.f - sy * O.y,
		};
		const geo = composeMap(env.geo, local);
		const scaled = Math.abs(sx - 1) > 1e-3 || Math.abs(sy - 1) > 1e-3;
		const out: ReturnType<FrameBuilder["transformFor"]> = {
			geo,
			transformed: true,
			translate: [tf.m.e, tf.m.f],
			pureTranslate: pure,
			scaled,
		};
		if (Math.abs(rotation) > 0.01) {
			out.transform = {
				rotation: Math.round(rotation * 1000) / 1000,
				scaleX: sx,
				scaleY: sy,
				tx: tf.m.e,
				ty: tf.m.f,
				originX: r2(Math.abs(geo.sx) * tf.ox),
				originY: r2(Math.abs(geo.sy) * tf.oy),
			};
		}
		return out;
	}

	private buildNode(i: number, env: BuildEnv): SpecNode | null {
		const n = this.s.merged.nodes[i];
		if (!n || n.inl) return null;
		const style = this.styleOf(n);
		const tfr = this.transformFor(n, env);
		const box = roundBox(mapBox(tfr.geo, n.r));
		if (this.pageRoot && box.y >= this.rootHeight) return null;
		const po = this.po(n, env.parentPo);
		const position = sv(style, "po");
		let flow: SpecNode["flow"] = "in";
		if (position === "absolute") flow = "abs";
		else if (position === "fixed")
			flow =
				this.pageRoot && !env.transformedAncestor && !tfr.transformed
					? "fixed"
					: "abs";
		const childEnv: BuildEnv = {
			geo: tfr.geo,
			screenDx: env.screenDx + (tfr.pureTranslate ? tfr.translate[0] : 0),
			screenDy: env.screenDy + (tfr.pureTranslate ? tfr.translate[1] : 0),
			transformedAncestor: env.transformedAncestor || tfr.transformed,
			scaled: env.scaled || tfr.scaled,
			parentStyle: style,
			parentInlineFlow: !!n.inlineFlow,
			parentContent: n.cr ? roundBox(mapBox(tfr.geo, n.cr)) : box,
			parentPo: po,
		};
		let node: SpecNode | null;
		switch (n.k) {
			case "svg":
				node = this.svgNode(n, box, style, po);
				break;
			case "img":
				node = this.imageNode(n, box, style, po);
				break;
			case "raster":
				node = this.rasterNode(n, box, style, po, env);
				break;
			case "control":
				node = this.controlNode(n, box, style, po, childEnv);
				break;
			case "text":
				node = this.textNode(n, n, style, env, box, false);
				break;
			default:
				node = this.elementNode(n, box, style, po, env, childEnv);
		}
		if (!node) return null;
		node.flow = node.flow === "abs" && flow === "in" ? "abs" : flow;
		if (flow !== "in") {
			const inset: NonNullable<SpecNode["inset"]> = {};
			for (const [k, side] of [
				["t", "top"],
				["r", "right"],
				["b", "bottom"],
				["l", "left"],
			] as const) {
				const v = parseLength(style[k]);
				if (v !== null) inset[side] = v;
			}
			if (Object.keys(inset).length) node.inset = inset;
		}
		if (tfr.transform) node.transform = tfr.transform;
		const m = this.meta.get(node.id);
		if (m) {
			m.transformed = tfr.transformed;
			m.translate = tfr.translate;
		}
		const hints = this.s.hints.get(n.i);
		if (hints) node.hints = { ...(node.hints ?? {}), varRefs: hints };
		if (n.ps !== undefined)
			node.hints = { ...(node.hints ?? {}), palette: n.ps };
		if (n.a?.role) node.role = n.a.role.slice(0, 40);
		if (tfr.scaled && this.subtreeHasText(node))
			warnSpec(this.warnings, "SCALE_APPROXIMATED", { example: node.name });
		if (flow === "fixed") {
			this.fixed.push(node);
			return null;
		}
		return node;
	}

	private subtreeHasText(node: SpecNode): boolean {
		if (node.type === "TEXT") return true;
		if (node.type !== "FRAME") return false;
		return node.children.some((c) => this.subtreeHasText(c));
	}

	private frameFromPaints(
		n: RawNode,
		id: string,
		name: string,
		box: Box,
		style: Readonly<Record<string, string>>,
		paints: Paints,
	): FrameSpec {
		const f: FrameSpec = {
			type: "FRAME",
			id,
			name,
			tag: n.tag,
			box,
			flow: "in",
			fills: paints.fills,
			clips: paints.clips,
			padding: paddingOf(style),
			children: [...paints.extra],
		};
		if (paints.strokes) f.strokes = paints.strokes;
		if (paints.sideOverlays) f.sideOverlays = paints.sideOverlays;
		if (paints.radius) f.radius = paints.radius;
		if (paints.effects) f.effects = paints.effects;
		if (paints.opacity !== undefined) f.opacity = paints.opacity;
		if (paints.blendMode) f.blendMode = paints.blendMode;
		return f;
	}

	private elementNode(
		n: RawNode,
		box: Box,
		style: Readonly<Record<string, string>>,
		po: number,
		env: BuildEnv,
		childEnv: BuildEnv,
	): SpecNode | null {
		const id = this.id(n);
		const named = this.nameOf(n);
		// body's background moved to the canvas (the root frame), so body itself doesn't repaint it.
		const propagated =
			this.pageRoot &&
			n.tag === "body" &&
			n.p === this.rootIdx &&
			this.s.raw.canvas.from === "body";
		const paints = this.paintsOf(n, style, box, id, po, propagated);
		if (n.list && !n.vh) {
			const list = this.listText(n, style, childEnv);
			if (list) {
				// A list's padding is where its markers sit, so padding alone doesn't need a frame.
				const decorated = hasDecoration(paints, {});
				if (!decorated) {
					list.flow = "in";
					if (paints.opacity !== undefined) list.opacity = paints.opacity;
					if (paints.blendMode) list.blendMode = paints.blendMode;
					return list;
				}
				const f = this.frameFromPaints(n, id, named.name, box, style, paints);
				f.children.push(list);
				this.setMeta(f, n, style, po, named.rank);
				this.applySpreadRule(f);
				return f;
			}
		}
		if (n.text) {
			if (n.vh) {
				const f = this.frameFromPaints(n, id, named.name, box, style, paints);
				this.setMeta(f, n, style, po, named.rank);
				return f;
			}
			// Text with a box of its own (fills, borders, padding, effects) or a flex/grid leaf, or a
			// box taller than its lines: the element is a frame holding the text (spec §6.3).
			const display = sv(style, "d");
			const text = this.textNode(n, n, style, env, box, true);
			if (!text) return null;
			// background-clip:text: the background paints the glyphs (TextSpec.fills), not the box.
			if (text.fills?.length) {
				paints.fills = [];
				paints.extra = [];
			}
			const lineFit =
				Math.abs(text.box.h - box.h) <= Math.max(1.5, 0.15 * text.box.h);
			const glyphs = mapBox(env.geo, n.text.rect);
			const overflows =
				glyphs.x + glyphs.w > box.x + box.w + 1 ||
				glyphs.y + glyphs.h > box.y + box.h + 1;
			// ::before / ::after of a text leaf sit next to its text, so they need a frame to live in.
			const pseudoKids = (this.s.merged.children[n.i] ?? []).filter(
				(c) => this.s.merged.nodes[c]?.pseudo !== undefined,
			);
			const wrap =
				hasDecoration(paints, style) ||
				isFlexOrGrid(display) ||
				!lineFit ||
				pseudoKids.length > 0 ||
				!!n.text.decor?.length ||
				(paints.clips && overflows && !n.text.trunc && !n.text.clamp);
			if (!wrap) {
				if (paints.opacity !== undefined) text.opacity = paints.opacity;
				if (paints.blendMode) text.blendMode = paints.blendMode;
				if (named.rank <= NAME_RANK.aria) text.name = named.name;
				if (paints.effects?.length && !text.effects) {
					const shadows = paints.effects.filter(
						(e) => e.type === "DROP_SHADOW" && e.spread === 0,
					);
					if (shadows.length === paints.effects.length) text.effects = shadows;
				}
				return text;
			}
			// The text moves inside the element's frame: re-key its meta before the frame takes the id.
			const tm = this.meta.get(id);
			this.meta.delete(id);
			text.id = `${id}~text`;
			if (tm)
				this.meta.set(text.id, { ...tm, raw: -1, childStyle: {}, style: {} });
			const f = this.frameFromPaints(n, id, named.name, box, style, paints);
			this.setMeta(f, n, style, po, named.rank);
			if (n.text.decor?.length)
				f.children.push(...this.decorRects(n, text, childEnv, po));
			const pseudo = (kind: "before" | "after") => {
				for (const c of pseudoKids) {
					if (this.s.merged.nodes[c]?.pseudo !== kind) continue;
					const built = this.buildNode(c, childEnv);
					if (built) f.children.push(built);
				}
			};
			pseudo("before");
			f.children.push(text);
			pseudo("after");
			this.applySpreadRule(f);
			return f;
		}
		const f = this.frameFromPaints(n, id, named.name, box, style, paints);
		this.setMeta(
			f,
			n,
			style,
			po,
			named.rank,
			n.inlineFlow ? { inlineFlow: true } : undefined,
		);
		const display = sv(style, "d");
		const m = this.meta.get(id);
		if (m && display === "table-cell") m.tableCell = true;
		for (const c of this.s.merged.children[n.i] ?? []) {
			const built = this.buildNode(c, childEnv);
			if (built) f.children.push(built);
		}
		this.truncationRaster(n, f, childEnv);
		this.applySpreadRule(f);
		return f;
	}

	/**
	 * Spec §6.2 spread rule: Figma applies shadow spread only on a frame with a visible fill and
	 * clipsContent. Clip when nothing overflows; otherwise move the shadows onto a "Shadow" rect
	 * behind the children; without a fill, drop the spread.
	 */
	private applySpreadRule(f: FrameSpec): void {
		const spreadShadows = (f.effects ?? []).filter(
			(e) => e.type === "DROP_SHADOW" && e.spread !== 0,
		);
		if (!spreadShadows.length) return;
		const hasFill = f.fills.length > 0;
		if (!hasFill) {
			for (const e of f.effects ?? [])
				if (e.type === "DROP_SHADOW") e.spread = 0;
			warnSpec(this.warnings, "SPREAD_DROPPED", { example: f.name });
			return;
		}
		const overflow = f.children.some(
			(c) =>
				c.box.x < f.box.x - 0.5 ||
				c.box.y < f.box.y - 0.5 ||
				c.box.x + c.box.w > f.box.x + f.box.w + 0.5 ||
				c.box.y + c.box.h > f.box.y + f.box.h + 0.5,
		);
		if (!overflow) {
			f.clips = true;
			return;
		}
		const drops = (f.effects ?? []).filter((e) => e.type === "DROP_SHADOW");
		const rest = (f.effects ?? []).filter((e) => e.type !== "DROP_SHADOW");
		const shadow: RectSpec = {
			type: "RECT",
			id: `${f.id}~shadow`,
			name: "Shadow",
			tag: "#shadow",
			box: { ...f.box },
			flow: "abs",
			fills: f.fills.map((p) => ({ ...p })),
			effects: drops,
			synthetic: "shadow",
		};
		if (f.radius) shadow.radius = { ...f.radius };
		if (rest.length) f.effects = rest;
		else delete f.effects;
		f.children.unshift(shadow);
		const owner = this.meta.get(f.id);
		this.setMeta(shadow, null, {}, owner?.po ?? 0, NAME_RANK.tag, {
			pin: true,
		});
	}

	private decorRects(
		n: RawNode,
		text: TextSpec,
		env: BuildEnv,
		po: number,
	): RectSpec[] {
		const out: RectSpec[] = [];
		let k = 0;
		for (const d of n.text?.decor ?? []) {
			const ds = this.s.raw.styles[d.s] ?? {};
			if (px(ds.pl) > 0 || px(ds.pr) > 0)
				warnSpec(this.warnings, "INLINE_DECORATION_APPROXIMATED", {
					example: text.name,
				});
			for (const r of d.rects.slice(0, 50)) {
				const box = roundBox(mapBox(env.geo, r));
				const id = `${text.id.replace(/~text$/, "")}~decor${k++}`;
				const plain: RawNode = { ...n };
				delete plain.vh;
				const paints = this.paintsOf(plain, ds, box, id, po);
				const rect: RectSpec = {
					type: "RECT",
					id,
					name: "Highlight",
					tag: "#decor",
					box,
					flow: "abs",
					fills: paints.fills,
					synthetic: "decor",
				};
				if (paints.strokes) rect.strokes = paints.strokes;
				if (paints.radius) rect.radius = paints.radius;
				if (paints.effects) rect.effects = paints.effects;
				this.setMeta(rect, null, {}, po, NAME_RANK.tag, { pin: true });
				out.push(rect);
			}
		}
		return out;
	}

	/** Runs of a raw text node (style lookups, hrefs, hints of the owning elements). */
	private runsOf(n: RawNode): TextRun[] {
		const text = n.text;
		if (!text) return [];
		const out: TextRun[] = [];
		for (const r of text.runs) {
			const [start, end, rs, el, href] = r;
			if (end <= start) continue;
			const rstyle = this.s.raw.runStyles[rs] ?? {};
			const run = buildRun(rstyle, start, end, href, this.warnings);
			const h = this.s.hints.get(el);
			if (h) run.varRefs = h;
			out.push(run);
		}
		return out;
	}

	/**
	 * A text layer for `n` (an element leaf, anonymous text, or a pseudo-element). Geometry per
	 * §6.3: hugging single lines use the glyph rect; block-width text uses the content box; the
	 * vertical extent is the element's content box when it holds exactly the lines, else the
	 * glyph rect grown to whole line boxes.
	 */
	private textNode(
		n: RawNode,
		owner: RawNode,
		style: Readonly<Record<string, string>>,
		env: BuildEnv,
		elementBox: Box,
		isElement: boolean,
	): TextSpec | null {
		const t = n.text;
		if (!t || !t.chars || n.vh) return null;
		const runs = this.runsOf(n);
		if (!runs.length) return null;
		const id = this.id(n);
		const geo = env.geo;
		const rect = roundBox(mapBox(geo, t.rect));
		const display = sv(style, "d");
		const blockLevel = isElement
			? isBlockDisplay(display) && !isFlexOrGrid(display)
			: !env.parentInlineFlow && !isFlexOrGrid(sv(env.parentStyle, "d"));
		const contentBox = isElement
			? owner.cr
				? roundBox(mapBox(geo, owner.cr))
				: elementBox
			: env.parentContent;
		const dir = isElement ? sv(style, "dir") : sv(env.parentStyle, "dir");
		const align = resolveTextAlign(t.ta, dir);
		const mode = textGeometryMode({
			lines: t.lines,
			whiteSpace: t.ws,
			align,
			blockLevel,
			trunc: !!t.trunc,
			clamp: t.clamp ?? 0,
		});
		const first = runs[0] as TextRun;
		const lhPx =
			first.lineHeight.unit === "PIXELS" ? first.lineHeight.value : null;
		const glyphLine = rect.h / Math.max(1, t.lines);
		const estH = lhPx !== null ? lhPx * Math.max(1, t.lines) : rect.h;
		let x: number;
		let w: number;
		if (mode.widthFromBlock && blockLevel) {
			x = contentBox.x;
			w = contentBox.w;
		} else if (mode.widthFromBlock) {
			x = rect.x;
			w = Math.max(rect.w, 1);
		} else {
			// A hugging line starts at its first glyph: an inline ::before or a text-indent sits in
			// front of it, so the content-box edge would overlap them.
			x = rect.x;
			w = rect.w;
		}
		let y: number;
		let h: number;
		const tol = Math.max(1.5, 0.15 * (lhPx ?? glyphLine));
		if (isElement && Math.abs(contentBox.h - estH) <= tol) {
			y = contentBox.y;
			h = contentBox.h;
		} else if (mode.autoResize === "NONE" || (t.clamp ?? 0) > 0) {
			y = contentBox.y;
			h = contentBox.h;
		} else {
			y = rect.y - (estH - rect.h) / 2;
			h = estH;
		}
		const characters = t.chars.slice(0, TEXT_MAX_CHARS);
		const named = textLayerName(
			characters,
			isElement && !n.pseudo ? this.nameOf(owner) : undefined,
		);
		const spec: TextSpec = {
			type: "TEXT",
			id,
			name: n.pseudo ? `::${n.pseudo}` : named.name,
			tag: n.tag,
			box: roundBox({ x, y, w: Math.max(1, w), h: Math.max(1, h) }),
			flow: "in",
			characters,
			runs,
			align,
			autoResize: mode.autoResize,
		};
		if (mode.truncation) spec.truncation = mode.truncation;
		// A hugging line already starts at its indented first glyph; only wrapped text needs it.
		const indent = parseLength(t.ti);
		if (indent && mode.widthFromBlock) spec.paragraphIndent = indent;
		// Node-level effects only when every run shares them (spec §6.3).
		const runStyles = t.runs.map((r) => this.s.raw.runStyles[r[2]] ?? {});
		const tsh = runStyles.map((s) => s.tsh ?? "none");
		if (tsh.every((s) => s === tsh[0]) && tsh[0] !== "none") {
			const sh = runTextShadow(runStyles[0] as Record<string, string>);
			if (sh && !isTransparent(sh.color))
				spec.effects = [
					{
						type: "DROP_SHADOW",
						color: sh.color,
						offset: { x: sh.x, y: sh.y },
						radius: sh.blur,
						spread: 0,
					},
				];
		}
		const stroke = runTextStroke(runStyles[0] as Record<string, string>);
		if (stroke) spec.stroke = stroke;
		if (isElement) {
			const clip = (style.bgc ?? style.wbgc ?? "").toLowerCase();
			const clipText =
				clip === "text" || (style.wbgc ?? "").toLowerCase() === "text";
			if (clipText) {
				const fills = this.backgroundPaints(style, elementBox, id, [], 0);
				if (fills.length) spec.fills = fills;
			}
		}
		this.setMeta(
			spec,
			n,
			isElement ? style : {},
			this.po(n, env.parentPo),
			named.rank,
			{
				blockText: blockLevel,
			},
		);
		return spec;
	}

	private listText(
		n: RawNode,
		style: Readonly<Record<string, string>>,
		env: BuildEnv,
	): TextSpec | null {
		const list = n.list;
		if (!list) return null;
		const items = list.items
			.map((i) => this.s.merged.nodes[i])
			.filter((x): x is RawNode => !!x && !!x.text && !x.vh);
		if (!items.length) return null;
		const native = isNativeList(list);
		if (!native && !isKnownListStyle(list.styleType))
			warnSpec(this.warnings, "LIST_MARKERS_APPROXIMATED", {
				example: list.styleType,
			});
		const numbers = listNumbers(items.length, list.start, list.reversed);
		let chars = "";
		const runs: TextRun[] = [];
		const ranges: Array<[number, number]> = [];
		const boxes: Box[] = [];
		items.forEach((item, k) => {
			const itemRuns = this.runsOf(item);
			if (!itemRuns.length || !item.text) return;
			if (chars) {
				const prev = runs[runs.length - 1];
				if (prev) prev.end += 1;
				chars += "\n";
			}
			const start = chars.length;
			if (!native) {
				const marker = listMarker(list.styleType, numbers[k] as number);
				if (marker) {
					const mrun: TextRun = {
						...(itemRuns[0] as TextRun),
						start,
						end: start + marker.length,
					};
					delete mrun.href;
					runs.push(mrun);
					chars += marker;
				}
			}
			const offset = chars.length;
			for (const r of itemRuns)
				runs.push({ ...r, start: r.start + offset, end: r.end + offset });
			chars += item.text.chars;
			ranges.push([start, chars.length]);
			boxes.push(roundBox(mapBox(env.geo, item.r)));
		});
		if (!chars) return null;
		// The same per-node cap as other text (textSpec): the list's characters, runs and ranges.
		if (chars.length > TEXT_MAX_CHARS) {
			chars = chars.slice(0, TEXT_MAX_CHARS);
			for (let k = runs.length - 1; k >= 0; k--) {
				const r = runs[k] as TextRun;
				if (r.start >= TEXT_MAX_CHARS) runs.splice(k, 1);
				else r.end = Math.min(r.end, TEXT_MAX_CHARS);
			}
			for (let k = ranges.length - 1; k >= 0; k--) {
				const r = ranges[k] as [number, number];
				if (r[0] >= TEXT_MAX_CHARS) ranges.splice(k, 1);
				else r[1] = Math.min(r[1], TEXT_MAX_CHARS);
			}
			boxes.splice(ranges.length);
		}
		const union = unionBox(boxes) as Box;
		const first = runs[0] as TextRun;
		const ulBox = roundBox(mapBox(env.geo, n.r));
		// Chrome's ::marker boxes say exactly where the markers start; without them, assume about
		// 1.5em, within the list's own box.
		let markerX = Number.POSITIVE_INFINITY;
		for (const p of this.s.ctx.snapshot?.pseudo ?? []) {
			if (p.kind !== "marker" || !list.items.includes(p.host)) continue;
			const host = this.s.merged.nodes[p.host];
			const dx = host && p.hostBox ? host.r[0] - p.hostBox[0] : 0;
			markerX = Math.min(markerX, mapBox(env.geo, [p.box[0] + dx, 0, 0, 0]).x);
		}
		const indent = Number.isFinite(markerX)
			? Math.max(0, union.x - markerX)
			: Math.max(0, Math.min(union.x - ulBox.x, Math.round(1.5 * first.size)));
		const gaps: number[] = [];
		for (let k = 1; k < boxes.length; k++) {
			const a = boxes[k - 1] as Box;
			const b = boxes[k] as Box;
			gaps.push(Math.max(0, b.y - (a.y + a.h)));
		}
		const firstItem = items[0] as RawNode;
		const align = resolveTextAlign(firstItem.text?.ta, sv(style, "dir"));
		const spec: TextSpec = {
			type: "TEXT",
			id: this.id(n, "~list"),
			name: textLayerName(chars).name,
			tag: n.tag,
			box: roundBox({
				x: union.x - indent,
				y: union.y,
				w: union.w + indent,
				h: union.h,
			}),
			flow: "in",
			characters: chars,
			runs,
			align,
			autoResize: "HEIGHT",
		};
		if (native)
			spec.list = {
				type: list.ordered ? "ORDERED" : "UNORDERED",
				spacing: r2(median(gaps)),
				ranges,
			};
		this.setMeta(spec, n, style, this.po(n, env.parentPo), NAME_RANK.semantic, {
			blockText: true,
		});
		return spec;
	}

	private svgNode(
		n: RawNode,
		box: Box,
		style: Readonly<Record<string, string>>,
		po: number,
	): SpecNode | null {
		if (n.svg === undefined) return null;
		const markup = this.s.raw.svgs[n.svg];
		if (markup === undefined) return null;
		let idx = this.svgRemap.get(n.svg);
		if (idx === undefined) {
			idx = this.svgs.length;
			this.svgs.push(markup);
			this.svgRemap.set(n.svg, idx);
		}
		const named = this.nameOf(n);
		const spec: SvgSpec = {
			type: "SVG",
			id: this.id(n),
			name: named.name,
			tag: "svg",
			box,
			flow: "in",
			svg: idx,
		};
		const op = Number.parseFloat(sv(style, "op"));
		if (Number.isFinite(op) && op < 1) spec.opacity = op;
		const blend = blendModeFor(style.mbm);
		if (blend) spec.blendMode = blend;
		this.setMeta(spec, n, style, po, named.rank);
		return spec;
	}

	private placeholder(
		n: RawNode,
		box: Box,
		name: string,
		po: number,
		style: Readonly<Record<string, string>>,
	): RectSpec {
		const rect: RectSpec = {
			type: "RECT",
			id: this.id(n),
			name,
			tag: n.tag,
			box,
			flow: "in",
			fills: [{ type: "SOLID", color: { ...PLACEHOLDER_GRAY } }],
			synthetic: "placeholder",
		};
		const radius = this.radiusOf(style, box);
		if (radius) rect.radius = radius;
		this.setMeta(rect, n, style, po, NAME_RANK.semantic);
		return rect;
	}

	private imageNode(
		n: RawNode,
		box: Box,
		style: Readonly<Record<string, string>>,
		po: number,
	): SpecNode | null {
		const mode = this.s.ctx.options.images;
		if (mode === "skip") return null;
		const alt = n.a?.alt ? sanitizeName(n.a.alt, 50) : "";
		const label = alt ? `Image — ${alt}` : "Image";
		const im = n.img !== undefined ? this.s.raw.images[n.img] : undefined;
		if (mode === "placeholder" || !im || n.img === undefined) {
			if (!im && mode === "embed")
				warnSpec(this.warnings, "IMAGE_PLACEHOLDER", { example: label });
			return this.placeholder(n, box, label, po, style);
		}
		const id = this.id(n);
		const key = this.requestImage(n.img, id) as string;
		const named = this.nameOf(n);
		if (im.kind === "svg-img" && !n.pseudo) {
			const svgKey = `${key}~svg`;
			this.s.svgImageRequests.push({
				key: svgKey,
				url: im.url,
				width: box.w,
				height: box.h,
				nodeId: id,
				fallbackImage: key,
			});
			const spec: SvgSpec = {
				type: "SVG",
				id,
				name: named.name,
				tag: n.tag,
				box,
				flow: "in",
				svg: -1,
				svgRequest: svgKey,
				fallbackImage: key,
			};
			this.setMeta(spec, n, style, po, named.rank);
			return spec;
		}
		const fit = objectFitToImage(style.of, style.opp, im.natural, box);
		const spec: ImageSpec = {
			type: "IMAGE",
			id,
			name: named.name,
			tag: n.tag,
			box,
			flow: "in",
			image: key,
			scaleMode: fit.scaleMode,
		};
		if (fit.imageTransform) spec.imageTransform = fit.imageTransform;
		const paints = this.paintsOf(n, style, box, id, po);
		if (paints.radius) spec.radius = paints.radius;
		if (paints.strokes) spec.strokes = paints.strokes;
		if (paints.effects) spec.effects = paints.effects;
		if (paints.opacity !== undefined) spec.opacity = paints.opacity;
		if (paints.blendMode) spec.blendMode = paints.blendMode;
		this.setMeta(spec, n, style, po, named.rank);
		return spec;
	}

	/** Raster request(s) for a document rect; tiles past Figma's 4096 px image limit (spec §6.5). */
	private rasterImages(
		idBase: string,
		name: string,
		reason: string,
		screen: { x: number; y: number; w: number; h: number },
		box: Box,
		po: number,
		style: Readonly<Record<string, string>>,
		rawNode: RawNode | null,
	): SpecNode {
		const scale = Math.max(this.s.ctx.viewport.deviceScaleFactor || 1, 2);
		const maxCss = Math.max(1, Math.floor(RASTER_TILE_PX / scale));
		const tiles: Array<{ dy: number; h: number }> = [];
		for (let dy = 0; dy < screen.h; dy += maxCss)
			tiles.push({ dy, h: Math.min(maxCss, screen.h - dy) });
		if (!tiles.length) tiles.push({ dy: 0, h: screen.h });
		const make = (
			id: string,
			tile: { dy: number; h: number },
			tileName: string,
		): ImageSpec => {
			const key = `${this.s.keyPrefix}raster:${id}`;
			this.s.rasterRequests.push({
				key,
				rect: {
					x: r2(screen.x),
					y: r2(screen.y + tile.dy),
					width: r2(screen.w),
					height: r2(tile.h),
				},
				scale,
				reason,
				nodeId: id,
			});
			const ratio = screen.h > 0 ? box.h / screen.h : 1;
			const img: ImageSpec = {
				type: "IMAGE",
				id,
				name: tileName,
				tag: rawNode?.tag ?? "#raster",
				box: roundBox({
					x: box.x,
					y: box.y + tile.dy * ratio,
					w: box.w,
					h: tile.h * ratio,
				}),
				flow: "in",
				image: key,
				scaleMode: "FILL",
				raster: reason,
			};
			return img;
		};
		if (tiles.length === 1) {
			const img = make(idBase, tiles[0] as { dy: number; h: number }, name);
			const radius = rawNode ? this.radiusOf(style, box) : undefined;
			if (radius) img.radius = radius;
			this.setMeta(img, rawNode, style, po, NAME_RANK.semantic);
			return img;
		}
		const frame: FrameSpec = {
			type: "FRAME",
			id: idBase,
			name,
			tag: rawNode?.tag ?? "#raster",
			box,
			flow: "in",
			fills: [],
			clips: false,
			padding: { ...ZERO_SIDES },
			children: [],
		};
		this.setMeta(frame, rawNode, style, po, NAME_RANK.semantic);
		tiles.forEach((tile, k) => {
			const img = make(`${idBase}~tile${k}`, tile, `${name} ${k + 1}`);
			img.flow = "abs";
			frame.children.push(img);
			this.setMeta(img, null, {}, po, NAME_RANK.tag);
		});
		return frame;
	}

	private rasterNode(
		n: RawNode,
		box: Box,
		style: Readonly<Record<string, string>>,
		po: number,
		env: BuildEnv,
	): SpecNode {
		const reason = n.raster ?? "unsupported";
		const name = `Raster — ${reason}`;
		if (n.ph) return this.placeholder(n, box, name, po, style);
		if (n.pseudo) {
			// Normalizer-added rasters (icon fonts) count against the per-frame cap too.
			if (this.rasters >= this.s.ctx.options.rasterMaxCount) {
				warnSpec(this.warnings, "RASTER_CAP");
				return this.placeholder(n, box, name, po, style);
			}
			this.rasters++;
		}
		const screen = {
			x: n.r[0] + env.screenDx,
			y: n.r[1] + env.screenDy,
			w: Math.max(1, n.r[2]),
			h: Math.max(1, n.r[3]),
		};
		return this.rasterImages(
			this.id(n),
			name,
			reason,
			screen,
			box,
			po,
			style,
			n,
		);
	}

	private controlNode(
		n: RawNode,
		box: Box,
		style: Readonly<Record<string, string>>,
		po: number,
		env: BuildEnv,
	): SpecNode {
		const id = this.id(n);
		const named = this.nameOf(n);
		const paints = this.paintsOf(n, style, box, id, po);
		const f = this.frameFromPaints(n, id, named.name, box, style, paints);
		f.clips = true;
		this.setMeta(f, n, style, po, named.rank);
		const t = n.text;
		const c = n.control;
		if (t && c && !n.vh) {
			const runs = this.runsOf(n);
			if (runs.length) {
				const cb = n.cr ? roundBox(mapBox(env.geo, n.cr)) : box;
				const first = runs[0] as TextRun;
				const lh =
					first.lineHeight.unit === "PIXELS"
						? first.lineHeight.value
						: first.size * 1.2;
				const align = resolveTextAlign(t.ta, sv(style, "dir"));
				const multiline = n.tag === "textarea";
				const centered = align !== "LEFT";
				const text: TextSpec = {
					type: "TEXT",
					id: `${id}~text`,
					name: textLayerName(t.chars).name,
					tag: "#text",
					box: roundBox(
						multiline
							? {
									x: cb.x,
									y: cb.y,
									w: Math.max(1, cb.w),
									h: Math.max(lh, Math.min(cb.h, lh * t.lines)),
								}
							: {
									x: cb.x,
									y: cb.y + (cb.h - lh) / 2,
									w: centered
										? Math.max(1, cb.w)
										: Math.max(
												1,
												Math.min(cb.w, estimateWidth(t.chars, first.size)),
											),
									h: lh,
								},
					),
					flow: "in",
					characters: t.chars,
					runs,
					align,
					autoResize: multiline || centered ? "HEIGHT" : "WIDTH_AND_HEIGHT",
				};
				f.children.push(text);
				this.setMeta(text, null, {}, po, NAME_RANK.semantic, {
					blockText: multiline || centered,
				});
			}
		}
		return f;
	}

	/**
	 * Spec §6.7 truncation: where the collector stopped descending, the part of the element below
	 * its last captured child becomes a raster (TRUNCATED_LAYERS), within the per-frame cap.
	 */
	private truncationRaster(n: RawNode, f: FrameSpec, env: BuildEnv): void {
		if (!this.s.truncated.has(n.i)) return;
		const kids = this.s.merged.children[n.i] ?? [];
		let bottom = n.r[1];
		for (const k of kids) {
			const c = this.s.merged.nodes[k];
			if (c) bottom = Math.max(bottom, c.r[1] + c.r[3]);
		}
		let limit = n.r[1] + n.r[3];
		if (this.pageRoot) limit = Math.min(limit, this.rootHeight - env.geo.ty);
		const h = limit - bottom;
		if (h <= 1 || n.r[2] <= 1) return;
		if (this.rasters >= this.s.ctx.options.rasterMaxCount) {
			warnSpec(this.warnings, "RASTER_CAP");
			return;
		}
		this.rasters++;
		warnSpec(this.warnings, "TRUNCATED_LAYERS");
		const rawRect: RawRect = [n.r[0], bottom, n.r[2], h];
		const box = roundBox(mapBox(env.geo, rawRect));
		const node = this.rasterImages(
			this.id(n, "~truncated"),
			"Raster — truncated",
			"truncated",
			{ x: n.r[0] + env.screenDx, y: bottom + env.screenDy, w: n.r[2], h },
			box,
			env.parentPo,
			{},
			null,
		);
		node.flow = "abs";
		f.children.push(node);
	}
}

function estimateWidth(chars: string, size: number): number {
	return chars.length * size * 0.55;
}

export function paddingOf(style: Readonly<Record<string, string>>): Sides {
	return {
		top: px(style.pt),
		right: px(style.pr),
		bottom: px(style.pb),
		left: px(style.pl),
	};
}

function hasDecoration(
	p: Paints,
	style: Readonly<Record<string, string>>,
): boolean {
	const pad = paddingOf(style);
	return (
		p.fills.length > 0 ||
		!!p.strokes ||
		!!p.sideOverlays?.length ||
		!!p.effects?.length ||
		p.extra.length > 0 ||
		pad.top > 0 ||
		pad.right > 0 ||
		pad.bottom > 0 ||
		pad.left > 0
	);
}

function hostOf(url: string): string {
	try {
		const u = new URL(url);
		if (u.hostname === "html-import.invalid") return "";
		return u.protocol === "file:"
			? (u.pathname.split("/").pop() ?? "")
			: u.host;
	} catch {
		return "";
	}
}

/**
 * Spec §6: RawCapture → one FrameSpecRoot per root, plus the image, raster and SVG-image requests
 * the images pipeline resolves. Layout, simplify, naming refinements and z-order run afterwards
 * (frame-spec.ts finishFrame).
 */
export function normalizeCapture(
	raw: RawCapture,
	ctx: NormalizeContext,
): NormalizeResult {
	const merged = mergePseudo(raw, ctx.snapshot, ctx.warnings, {
		...(ctx.availableFamilies
			? { availableFamilies: ctx.availableFamilies }
			: {}),
		rasterizeUnsupported: ctx.options.rasterizeUnsupported,
	});
	const imageByUrl = new Map<string, number>();
	raw.images.forEach((im, idx) => {
		if (!imageByUrl.has(im.url)) imageByUrl.set(im.url, idx);
	});
	const shared: Shared = {
		raw,
		merged,
		ctx,
		hints: attachHints(merged.nodes, ctx),
		imageRequests: new Map(),
		rasterRequests: [],
		svgImageRequests: [],
		imageByUrl,
		truncated: new Set(raw.truncatedAt ?? []),
		keyPrefix: `v${ctx.frameIndex}:`,
	};
	if (raw.opacityHidden?.length) {
		warnSpec(ctx.warnings, "CONTENT_HIDDEN_BY_OPACITY", {
			count: raw.opacityHidden.length,
			message: `${raw.opacityHidden.length} large section${raw.opacityHidden.length === 1 ? " was" : "s were"} invisible (opacity 0), often scroll-reveal animations that hide content again after scrolling. Try actions: [{type:'scrollTo', selector:…}] or freezeAnimations.`,
			example: raw.opacityHidden[0]?.name ?? "",
		});
	}
	if (!ctx.snapshot) warnSpec(ctx.warnings, "PAINT_ORDER_APPROXIMATED");
	const frames: FrameSpecRoot[] = [];
	raw.roots.forEach((rootIdx, k) => {
		if (!merged.nodes[rootIdx]) return;
		const b = new FrameBuilder(shared, ctx.frameIndex + k, rootIdx, k);
		frames.push(b.build());
	});
	return {
		frames,
		imageRequests: [...shared.imageRequests.values()],
		rasterRequests: shared.rasterRequests,
		svgImageRequests: shared.svgImageRequests,
	};
}
