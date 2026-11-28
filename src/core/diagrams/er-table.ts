/**
 * ER table columns (spec §13.4), shared by the parser (which counts table
 * cells while parsing) and the layout (which sizes the table).
 */

import type { ErAttribute } from "./model.js";

export type ErColumn = "type" | "name" | "keys" | "comment";

/** type, name, then keys and comment only when some attribute in the entity has them. */
export function erColumns(attrs: readonly ErAttribute[]): ErColumn[] {
	const cols: ErColumn[] = ["type", "name"];
	if (attrs.some((a) => a.keys.length > 0)) cols.push("keys");
	if (attrs.some((a) => a.comment !== undefined && a.comment !== "")) cols.push("comment");
	return cols;
}
