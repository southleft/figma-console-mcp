/**
 * Figma composed color values (VariableComposedColor), shared by the token exporter
 * (figma-converter.ts) and HTML import's design-system matching (html-import/ds-match.ts).
 *
 * A composed COLOR value is `{ color: RGB | RGBA | VariableAlias, opacity: number | VariableAlias }`
 * with at least one part an alias. Its opacity is a percent (0–100). Figma applies that opacity only
 * when the color part is fully opaque: a semi-transparent color keeps its own alpha (live-validated
 * in v1.40.9). Both callers must render the same alpha, so the rule lives here once.
 *
 * Pure and dependency-free: the Worker bundles it through html-import.
 */

export interface VariableAliasValue {
	type: "VARIABLE_ALIAS";
	id: string;
}

/** Figma's VariableComposedColor: { color: RGB|RGBA|alias, opacity: number|alias }. */
export function isComposedColor(
	value: unknown,
): value is { color: unknown; opacity: unknown } {
	return (
		typeof value === "object" &&
		value !== null &&
		"color" in value &&
		"opacity" in value &&
		!("r" in value)
	);
}

export function isVariableAlias(value: unknown): value is VariableAliasValue {
	return (
		typeof value === "object" &&
		value !== null &&
		"type" in value &&
		(value as { type: string }).type === "VARIABLE_ALIAS"
	);
}

/**
 * The alpha Figma renders for a composed color: the color part's own alpha when it is below 1,
 * otherwise the opacity percent as 0–1 (clamped). Callers pass a finite opacity; the exporter's
 * historical behavior for anything else (NaN in, NaN out) is kept so the refactor is exact.
 */
export function composedAlpha(
	colorAlpha: number | undefined,
	opacityPercent: number,
): number {
	const base = colorAlpha ?? 1;
	return base < 1 ? base : Math.max(0, Math.min(1, opacityPercent / 100));
}
