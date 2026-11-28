/**
 * MappingPlan → legacy React parser file (`.figma.tsx`, spec §4.13), for repos
 * pinned to CLI 1.x that already use `figma.connect`. CLI 2.x can't publish
 * these, so generate refuses this format there.
 *
 * Same text-safety rules as the template emitter: every string literal goes
 * through jsString, every comment through commentText, and identifiers are
 * validated rather than escaped.
 */

import { CcError } from "./errors.js";
import type { Binding, CodeValue, MappingPlan } from "./mapping.js";
import { commentText, directiveValue, jsString } from "./text-safety.js";
import type { FigmaProp } from "./types.js";
import { variableBase } from "./emit-template.js";

export interface EmitReactParserContext {
	url: string;
	componentName: string;
	exportKind: "named" | "default" | "unknown";
	/** Relative path from the .figma.tsx to the source, no extension ("./Button"). */
	importPath: string;
	figmaName: string;
}

const IDENT = /^[A-Za-z_$][\w$]*$/;
const RESERVED = new Set(["default", "class", "function", "const", "let", "var", "new", "delete", "import", "export", "figma", "props", "example", "children", "true", "false", "null", "undefined", "this", "return", "if", "else", "for", "while", "do", "switch", "case", "in", "of", "typeof", "void", "with", "yield", "await", "enum", "super", "extends", "static", "try", "catch", "finally", "throw", "break", "continue", "debugger", "instanceof"]);

function key(k: string): string {
	return IDENT.test(k) ? k : jsString(k);
}

function lit(v: CodeValue): string {
	if (v === undefined) return "undefined";
	if (typeof v === "string") return jsString(v);
	if (typeof v === "number") return Number.isFinite(v) ? String(v) : "undefined";
	return v ? "true" : "false";
}

function inlineMap(entries: Array<[string, string]>): string {
	return `{ ${entries.map(([k, v]) => `${key(k)}: ${v}`).join(", ")} }`;
}

export function emitReactParser(plan: MappingPlan, ctx: EmitReactParserContext): string {
	if (!IDENT.test(ctx.componentName)) {
		throw new CcError("CC_UNSAFE_NAME", "The component name isn't a JavaScript identifier, so it can't go into figma.connect.");
	}
	const url = directiveValue(ctx.url);
	const used = new Set<string>();
	const name = (base: string) => {
		let id = variableBase(base);
		if (RESERVED.has(id)) id = `_${id}`;
		let c = id;
		for (let n = 2; used.has(c); n++) c = `${id}${n}`;
		used.add(c);
		return c;
	};
	const props: string[] = [];
	const attrs: string[] = [];
	const children: string[] = [];
	const notes: string[] = [];
	const nestedByLayer = new Map<string, { v: string; entries: Array<[string, string]> }>();

	const attr = (codeProp: string, v: string) => attrs.push(`${codeProp}={${v}}`);
	const viaEntry = (f: FigmaProp, codeProp: string, helper: string): string => {
		const layer = (f.via as { layer: string }).layer;
		let group = nestedByLayer.get(layer);
		if (!group) {
			group = { v: name(`${layer} Props`), entries: [] };
			nestedByLayer.set(layer, group);
		}
		const k = variableBase(codeProp);
		group.entries.push([k, helper]);
		return `${group.v}.${k}`;
	};

	for (const b of plan.bindings as Binding[]) {
		switch (b.kind) {
			case "enum": {
				const helper = `figma.enum(${jsString(b.figma.base)}, ${inlineMap(b.values.map((x) => [x.figma, lit(x.code)]))})`;
				if (b.figma.via) attr(b.codeProp, viaEntry(b.figma, b.codeProp, helper));
				else {
					const v = name(b.codeProp);
					props.push(`${v}: ${helper}`);
					attr(b.codeProp, v);
				}
				break;
			}
			case "boolean": {
				let helper: string;
				if (b.figma.type === "VARIANT") {
					const opts = b.figma.options ?? [];
					const on = opts.find((o) => /^(true|yes|on)$/i.test(o.trim())) ?? opts[0] ?? "true";
					helper = `figma.enum(${jsString(b.figma.base)}, ${inlineMap(opts.map((o) => [o, o === on ? String(!b.invert) : b.invert ? "true" : "undefined"]))})`;
				} else helper = b.invert ? `figma.boolean(${jsString(b.figma.base)}, { true: undefined, false: true })` : `figma.boolean(${jsString(b.figma.base)})`;
				if (b.figma.via) attr(b.codeProp, viaEntry(b.figma, b.codeProp, helper));
				else {
					const v = name(b.codeProp);
					props.push(`${v}: ${helper}`);
					attr(b.codeProp, v);
				}
				break;
			}
			case "flags": {
				const byProp = new Map<string, string[]>();
				for (const f of b.flags) byProp.set(f.codeProp, [...(byProp.get(f.codeProp) ?? []), f.figmaValue]);
				for (const [codeProp, values] of byProp) {
					const v = name(codeProp);
					props.push(`${v}: figma.enum(${jsString(b.figma.base)}, ${inlineMap(values.map((x) => [x, "true"]))})`);
					attr(codeProp, v);
				}
				break;
			}
			case "string": {
				const helper = `figma.string(${jsString(b.figma.base)})`;
				if (b.figma.via) attr(b.codeProp, viaEntry(b.figma, b.codeProp, helper));
				else {
					const v = name(b.codeProp);
					props.push(`${v}: ${helper}`);
					attr(b.codeProp, v);
				}
				break;
			}
			case "children-text": {
				const helper = `figma.string(${jsString(b.figma.base)})`;
				if (b.figma.via) children.push(`{${viaEntry(b.figma, "text", helper)}}`);
				else {
					const v = name(b.figma.base);
					props.push(`${v}: ${helper}`);
					children.push(`{${v}}`);
				}
				break;
			}
			case "instance": {
				const inst = `figma.instance(${jsString(b.figma.base)})`;
				const helper = b.gate ? `figma.boolean(${jsString(b.gate.base)}, { true: ${inst}, false: undefined })` : inst;
				const target = typeof b.target === "object" && "prop" in b.target ? b.target.prop : undefined;
				const v = name(target ?? b.figma.base);
				props.push(`${v}: ${helper}`);
				if (target) attr(target, v);
				else children.push(`{${v}}`);
				break;
			}
			case "slot": {
				const target = typeof b.target === "object" && "prop" in b.target ? b.target.prop : undefined;
				const v = name(target ?? b.figma.base);
				props.push(`${v}: figma.slot(${jsString(b.figma.base)})`);
				if (target) attr(target, v);
				else children.push(`{${v}}`);
				break;
			}
			case "nested": {
				const v = name(b.layer);
				props.push(`${v}: figma.children(${jsString(b.layer)})`);
				children.push(`{${v}}`);
				break;
			}
			case "omitted":
				notes.push(`// Figma ${commentText(b.figma.base, 120)} (${b.figma.type}) → omitted: ${commentText(b.reason, 160)}`);
				break;
		}
	}
	for (const [layer, group] of nestedByLayer) {
		props.push(`${group.v}: figma.nestedProps(${jsString(layer)}, ${inlineMap(group.entries)})`);
	}
	for (const u of plan.unmatchedFigma) notes.push(`// Not mapped: Figma ${commentText(u.name, 120)} (${u.type}) — ${commentText(u.reason, 160)}`);

	const importLine =
		ctx.exportKind === "default"
			? `import ${ctx.componentName} from ${jsString(ctx.importPath)}`
			: `import { ${ctx.componentName} } from ${jsString(ctx.importPath)}`;
	const params = props.map((p) => p.slice(0, p.indexOf(":")));
	const open = `<${ctx.componentName}${attrs.map((a) => ` ${a}`).join("")}`;
	const jsx = children.length ? `${open}>${children.join("")}</${ctx.componentName}>` : `${open} />`;
	const out: string[] = [
		"import figma from '@figma/code-connect'",
		importLine,
		"",
		`// Generated by Figma Console MCP from Figma component ${commentText(ctx.figmaName)}. Review the mapping notes below before publishing.`,
		...notes,
		`figma.connect(${ctx.componentName}, ${jsString(url)}, {`,
		"  props: {",
		...props.map((p) => `    ${p},`),
		"  },",
		`  example: (${params.length ? `{ ${params.join(", ")} }` : ""}) => (`,
		`    ${jsx}`,
		"  ),",
		"})",
		"",
	];
	return out.join("\n");
}
