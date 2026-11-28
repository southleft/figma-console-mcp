/**
 * Messages for the warnings the normalize / layout / z-order / font stages report (spec §6–§9).
 *
 * One table so each code has one wording wherever it's raised, and so the result's warnings read
 * as plain statements for the person, not internal jargon. Examples are page-derived (layer
 * names), so WarningCollector truncates them.
 */

import type { WarningCollector } from "./warnings.js";

export const SPEC_WARNING_MESSAGES = {
	BORDER_STYLE_APPROXIMATED:
		"Double, groove, ridge, inset and outset borders were drawn as solid strokes.",
	SPREAD_DROPPED:
		"Box-shadow spread was dropped on layers without a fill (Figma applies spread only to filled, clipped frames).",
	FILTER_IGNORED:
		"CSS filters other than blur and drop-shadow were ignored (turn on rasterizeUnsupported to capture them as images).",
	BACKDROP_FILTER_IGNORED: "Backdrop filters other than blur were ignored.",
	CLIP_PATH_IGNORED:
		"Clip paths other than circles and rounded insets were ignored.",
	DECORATION_STYLE_APPROXIMATED:
		"Dashed text decorations became dotted and double ones solid (Figma has no dashed or double underline).",
	INLINE_DECORATION_APPROXIMATED:
		"Padding on highlighted inline text (badges, code spans) can't be reproduced inside a text layer; the highlight boxes are approximate.",
	LIST_MARKERS_APPROXIMATED:
		"Some list markers have no Figma equivalent and were written as numbers.",
	VERTICAL_ALIGN_IGNORED: "Subscript and superscript positioning was ignored.",
	PSEUDO_SKIPPED:
		"Some ::before/::after content couldn't be placed and was left out.",
	ICON_FONT_MISSING:
		"An icon font isn't available in Figma, so those icons were imported as images.",
	SKEW_IGNORED: "Skew transforms were ignored.",
	SCALE_APPROXIMATED:
		"Scaled elements were resized, but their text keeps its original font size.",
	HEIGHT_CAPPED: "The page is taller than maxHeight; content below it was cut.",
	HORIZONTAL_OVERFLOW:
		"The page is wider than the viewport; content past the right edge is clipped by the frame.",
	TRUNCATED_LAYERS:
		"The page has more layers than the budget; the rest was imported as images.",
	RASTER_CAP:
		"More parts needed rasterizing than the per-frame cap; the rest are placeholders.",
	CONTENT_HIDDEN_BY_OPACITY:
		"Large sections were invisible (opacity 0), often scroll-reveal animations that hide content again after scrolling. Try actions: [{type:'scrollTo', selector:…}] or freezeAnimations.",
	GRADIENT_HINT_DROPPED:
		"Gradient midpoint hints were dropped (Figma gradients interpolate evenly between stops).",
	GRADIENT_UNSUPPORTED: "A gradient couldn't be parsed and was left out.",
	COLOR_UNSUPPORTED: "A color in an unsupported color space was left out.",
	PAINT_ORDER_APPROXIMATED:
		"Chrome's paint order wasn't available, so layer stacking was estimated from CSS.",
	PAINT_ORDER_CLIPPED:
		"Some layers paint above neighbouring content in the browser but sit inside a clipping container, so they keep their place.",
	PAINT_ORDER_PARTIAL:
		"The page has too many overlapping layers to check them all, so some keep their place in the layer tree even where the browser stacks them differently.",
	OVERLAY_HOISTED:
		"Overlapping elements (dropdowns, badges, negative z-index layers) were moved up the layer tree to keep the browser's stacking order.",
	IMAGE_PLACEHOLDER:
		"Some images had no source and were replaced by placeholders.",
	FONT_FALLBACK:
		"None of a text's font families exist in Figma; the fallback font was used.",
} as const;

export type SpecWarningCode = keyof typeof SPEC_WARNING_MESSAGES;

/** Adds one occurrence of a normalize-stage warning (no-op without a collector). */
export function warnSpec(
	warnings: WarningCollector | undefined,
	code: SpecWarningCode,
	opts?: { example?: string; count?: number; message?: string },
): void {
	if (!warnings) return;
	const add: { example?: string; count?: number } = {};
	if (opts?.example !== undefined) add.example = opts.example;
	if (opts?.count !== undefined) add.count = opts.count;
	warnings.add(code, opts?.message ?? SPEC_WARNING_MESSAGES[code], add);
}
