/**
 * How an image sits in its box (spec §6.5): `<img>` object-fit / object-position and CSS
 * background-size / position / repeat → Figma scaleMode, imageTransform and scalingFactor.
 *
 * Figma's CROP `imageTransform` maps the node's unit square into the image's unit square (a
 * scale below 1 zooms in). For an image drawn at (ox, oy) with size (sw, sh) inside a w×h box,
 * node point (u·w, v·h) shows image point ((u·w − ox)/sw, (v·h − oy)/sh), hence
 * M = [[w/sw, 0, −ox/sw], [0, h/sh, −oy/sh]].
 *
 * Pure: the images pipeline calls resolveBackgroundFit() once it knows the natural size.
 */

import {
	type PositionComponent,
	parseLength,
	parsePosition,
	positionOffset,
	splitSpaces,
	splitTopLevel,
} from "./css-values.js";
import type { BackgroundFit, ImageScaleMode, Matrix2x3 } from "./types.js";

export interface ImageFit {
	scaleMode: ImageScaleMode;
	imageTransform?: Matrix2x3;
	scalingFactor?: number;
	/** CSS `fill` stretched a mismatched aspect (CROP + identity; VERIFY live). */
	stretched?: boolean;
}

export const IDENTITY_TRANSFORM: Matrix2x3 = [
	[1, 0, 0],
	[0, 1, 0],
];

function r6(v: number): number {
	const x = Math.round(v * 1e6) / 1e6;
	return Object.is(x, -0) ? 0 : x;
}

/** CROP transform for an image drawn at (ox, oy) size (sw, sh) in a w×h box. */
export function cropTransform(
	w: number,
	h: number,
	ox: number,
	oy: number,
	sw: number,
	sh: number,
): Matrix2x3 {
	const SW = Math.max(sw, 1e-6);
	const SH = Math.max(sh, 1e-6);
	return [
		[r6(w / SW), 0, r6(-ox / SW)],
		[0, r6(h / SH), r6(-oy / SH)],
	];
}

function isCenter(p: { x: PositionComponent; y: PositionComponent }): boolean {
	return (
		Math.abs(p.x.frac - 0.5) < 1e-6 &&
		Math.abs(p.y.frac - 0.5) < 1e-6 &&
		Math.abs(p.x.px) < 0.01 &&
		Math.abs(p.y.px) < 0.01
	);
}

/**
 * `<img>` object-fit (spec §6.5): cover → FILL (CROP when object-position isn't centered),
 * contain → FIT, fill → FILL when the aspect matches within 1% else stretched CROP, none → CROP at
 * the natural size, scale-down → whichever of FIT / none is smaller.
 */
export function objectFitToImage(
	fit: string | undefined,
	position: string | undefined,
	natural: [number, number] | undefined,
	box: { w: number; h: number },
): ImageFit {
	const f = (fit ?? "fill").toLowerCase();
	const pos = parsePosition(position ?? "50% 50%") ?? {
		x: { frac: 0.5, px: 0 },
		y: { frac: 0.5, px: 0 },
	};
	const nw = natural?.[0] ?? 0;
	const nh = natural?.[1] ?? 0;
	const known = nw > 0 && nh > 0 && box.w > 0 && box.h > 0;
	const placed = (sw: number, sh: number): ImageFit => ({
		scaleMode: "CROP",
		imageTransform: cropTransform(
			box.w,
			box.h,
			positionOffset(pos.x, box.w, sw),
			positionOffset(pos.y, box.h, sh),
			sw,
			sh,
		),
	});
	switch (f) {
		case "cover": {
			if (!known || isCenter(pos)) return { scaleMode: "FILL" };
			const s = Math.max(box.w / nw, box.h / nh);
			return placed(nw * s, nh * s);
		}
		case "contain":
			return { scaleMode: "FIT" };
		case "none":
			return known ? placed(nw, nh) : { scaleMode: "FILL" };
		case "scale-down": {
			if (!known) return { scaleMode: "FIT" };
			return nw <= box.w && nh <= box.h ? placed(nw, nh) : { scaleMode: "FIT" };
		}
		default: {
			if (!known) return { scaleMode: "FILL" };
			const imgAspect = nw / nh;
			const boxAspect = box.w / box.h;
			if (Math.abs(imgAspect / boxAspect - 1) <= 0.01)
				return { scaleMode: "FILL" };
			return {
				scaleMode: "CROP",
				imageTransform: IDENTITY_TRANSFORM,
				stretched: true,
			};
		}
	}
}

/** The i-th entry of a comma-separated background list, repeating the list as CSS does. */
export function layerValue(
	list: string | undefined,
	index: number,
	fallback: string,
): string {
	if (!list) return fallback;
	const parts = splitTopLevel(list);
	if (!parts.length) return fallback;
	return parts[index % parts.length] ?? fallback;
}

/** Rendered size of one background layer (CSS Backgrounds 3 §3.9). */
export function backgroundLayerSize(
	size: string,
	area: { w: number; h: number },
	natural: [number, number] | undefined,
): { w: number; h: number } | null {
	const s = size.trim().toLowerCase();
	const nw = natural?.[0] ?? 0;
	const nh = natural?.[1] ?? 0;
	const hasNatural = nw > 0 && nh > 0;
	if (s === "cover" || s === "contain") {
		if (!hasNatural) return null;
		const k =
			s === "cover"
				? Math.max(area.w / nw, area.h / nh)
				: Math.min(area.w / nw, area.h / nh);
		return { w: nw * k, h: nh * k };
	}
	const toks = splitSpaces(s);
	const wTok = toks[0] ?? "auto";
	const hTok = toks[1] ?? "auto";
	const w = wTok === "auto" ? null : parseLength(wTok, area.w);
	const h = hTok === "auto" ? null : parseLength(hTok, area.h);
	if (w !== null && h !== null) return { w, h };
	if (!hasNatural) return null;
	if (w !== null) return { w, h: (w * nh) / nw };
	if (h !== null) return { w: (h * nw) / nh, h };
	return { w: nw, h: nh };
}

export interface BackgroundFitResult extends ImageFit {
	/**
	 * The image is drawn once (no-repeat) and doesn't cover the node: it needs its own rect at
	 * `rect` (node-relative) instead of a fill, because a CROP fill can't leave empty space.
	 */
	rect?: { x: number; y: number; w: number; h: number };
	/** The natural size is required and wasn't given (fit is still pending). */
	needsNatural?: boolean;
}

/**
 * CSS background layer → Figma fit (spec §6.5): cover → FILL, contain → FIT, repeat → TILE with
 * scalingFactor = rendered tile width / natural width, an explicit size or position without
 * repeat → CROP (or an own rect when the image leaves part of the node uncovered).
 */
export function resolveBackgroundFit(
	fit: BackgroundFit,
	natural?: [number, number],
): BackgroundFitResult {
	const size = fit.size.trim().toLowerCase();
	const repeat = fit.repeat.trim().toLowerCase();
	const noRepeat = /no-repeat/.test(repeat) || repeat === "no-repeat no-repeat";
	const pos = parsePosition(fit.position) ?? {
		x: { frac: 0, px: 0 },
		y: { frac: 0, px: 0 },
	};
	const atOrigin =
		pos.x.frac === 0 && pos.y.frac === 0 && pos.x.px === 0 && pos.y.px === 0;
	const areaCoversNode =
		Math.abs(fit.area.x) < 0.5 &&
		Math.abs(fit.area.y) < 0.5 &&
		Math.abs(fit.area.w - fit.node.w) < 0.5 &&
		Math.abs(fit.area.h - fit.node.h) < 0.5;
	if (size === "cover" && (isCenter(pos) || atOrigin) && areaCoversNode)
		return { scaleMode: "FILL" };
	if (size === "contain" && isCenter(pos) && areaCoversNode && noRepeat)
		return { scaleMode: "FIT" };
	const rendered = backgroundLayerSize(size, fit.area, natural);
	if (!rendered || rendered.w <= 0 || rendered.h <= 0) {
		// Without the natural size only cover/contain are decidable; keep a sensible default.
		if (size === "cover") return { scaleMode: "FILL", needsNatural: true };
		if (size === "contain") return { scaleMode: "FIT", needsNatural: true };
		return noRepeat
			? { scaleMode: "FILL", needsNatural: true }
			: { scaleMode: "TILE", scalingFactor: 1, needsNatural: true };
	}
	if (!noRepeat) {
		// Figma's scalingFactor is relative to the image's natural size, so an explicit CSS tile
		// size still needs it: without it the fit stays pending (resolved by the images stage).
		if (!natural || !(natural[0] > 0))
			return { scaleMode: "TILE", scalingFactor: 1, needsNatural: true };
		const nw = natural[0];
		return {
			scaleMode: "TILE",
			scalingFactor: r6(nw > 0 ? rendered.w / nw : 1),
		};
	}
	const ox = fit.area.x + positionOffset(pos.x, fit.area.w, rendered.w);
	const oy = fit.area.y + positionOffset(pos.y, fit.area.h, rendered.h);
	const covers =
		ox <= 0.5 &&
		oy <= 0.5 &&
		ox + rendered.w >= fit.node.w - 0.5 &&
		oy + rendered.h >= fit.node.h - 0.5;
	if (!covers)
		return {
			scaleMode: "FILL",
			rect: { x: ox, y: oy, w: rendered.w, h: rendered.h },
		};
	return {
		scaleMode: "CROP",
		imageTransform: cropTransform(
			fit.node.w,
			fit.node.h,
			ox,
			oy,
			rendered.w,
			rendered.h,
		),
	};
}
