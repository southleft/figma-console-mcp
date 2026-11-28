/**
 * classDef / class / `:::` / style statements for the state and ER parsers,
 * applied the way the flowchart parser applies them (spec §9.4 Styling):
 * `classDef default` for nodes with no class, then classes in order, then
 * `style` statements. Everything resolves at the end of parsing, so styling
 * may come before the elements it names; unknown ids warn STYLE_IGNORED.
 */

import type { WarningSink } from "../errors.js";
import type { StyleSpec } from "../model.js";
import { mergeStyles, parseMermaidCss } from "../style.js";
import type { GraphBuilder } from "./graph-builder.js";

export const CLASS_NAME_RE = /[A-Za-z0-9_-]/;

export class StyleCollector {
	private readonly classDefs = new Map<string, { style: StyleSpec; line: number }>();
	private readonly classAssign: Array<{ id: string; classes: string[]; line: number }> = [];
	private readonly styleStmts: Array<{ id: string; style: StyleSpec; line: number }> = [];

	constructor(private readonly warnings: WarningSink) {}

	classDef(names: readonly string[], css: string, line: number): void {
		const style = parseMermaidCss(css, { warnings: this.warnings, line, example: `classDef ${names.join(",")}` });
		for (const n of names) this.classDefs.set(n, { style, line });
	}

	assign(ids: readonly string[], classes: readonly string[], line: number): void {
		for (const id of ids) this.classAssign.push({ id, classes: [...classes], line });
	}

	style(ids: readonly string[], css: string, line: number): void {
		const style = parseMermaidCss(css, { warnings: this.warnings, line, example: `style ${ids.join(",")}` });
		for (const id of ids) this.styleStmts.push({ id, style, line });
	}

	apply(b: GraphBuilder, skipDefault?: (nodeId: string) => boolean): void {
		const known = (id: string) => b.hasNode(id) || b.hasGroup(id);
		const nodeClasses = new Map<string, string[]>();
		for (const a of this.classAssign) {
			if (!known(a.id)) {
				this.warnings.add("STYLE_IGNORED", { example: `class on unknown id '${a.id}'`, line: a.line });
				continue;
			}
			const list = nodeClasses.get(a.id) ?? [];
			for (const c of a.classes) if (!list.includes(c)) list.push(c);
			nodeClasses.set(a.id, list);
		}
		const styleFor = new Map<string, StyleSpec[]>();
		for (const s of this.styleStmts) {
			if (!known(s.id)) {
				this.warnings.add("STYLE_IGNORED", { example: `style on unknown id '${s.id}'`, line: s.line });
				continue;
			}
			const list = styleFor.get(s.id) ?? [];
			list.push(s.style);
			styleFor.set(s.id, list);
		}
		const classStyles = (id: string, classes: string[]): StyleSpec[] =>
			classes.map((c) => {
				const def = this.classDefs.get(c);
				if (!def) {
					this.warnings.add("STYLE_IGNORED", { example: `class '${c}' (on ${id}) has no classDef` });
					return {};
				}
				return def.style;
			});
		const defaultStyle = this.classDefs.get("default")?.style;
		for (const n of b.nodes()) {
			const classes = nodeClasses.get(n.id) ?? [];
			n.classes = classes;
			const useDefault = classes.length === 0 && !(skipDefault && skipDefault(n.id));
			n.style = mergeStyles(n.style, useDefault ? defaultStyle : undefined, ...classStyles(n.id, classes), ...(styleFor.get(n.id) ?? []));
		}
		for (const g of b.groups()) {
			const classes = nodeClasses.get(g.id) ?? [];
			g.style = mergeStyles(g.style, ...classStyles(g.id, classes), ...(styleFor.get(g.id) ?? []));
		}
	}
}

/** Reads a comma-separated name list at `p` in `text`; returns the names and the end position. */
export function readNameList(text: string, p: number, re: RegExp): { names: string[]; end: number } | null {
	const names: string[] = [];
	let q = p;
	for (;;) {
		const start = q;
		while (q < text.length && re.test(text[q])) q++;
		if (q === start) return null;
		names.push(text.slice(start, q));
		let r = q;
		while (text[r] === " " || text[r] === "\t") r++;
		if (text[r] === ",") {
			q = r + 1;
			while (text[q] === " " || text[q] === "\t") q++;
			continue;
		}
		return { names, end: q };
	}
}
