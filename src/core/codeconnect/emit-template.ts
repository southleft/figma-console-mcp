/**
 * MappingPlan → parserless Code Connect template (`.figma.ts` / `.figma.js`,
 * spec §4.12).
 *
 * Every Figma- or repo-derived string reaches the file through one of the
 * text-safety helpers: comments through commentText, directive values through
 * directiveValue (which refuses line breaks instead of rewriting them), string
 * literals through jsString, fixed text inside the example through
 * templateText. Generated templates use only the subset the static renderer
 * understands, and never interpolate a raw boolean or undefined.
 */

import * as nodePath from "node:path";
import type { LoadedConfig } from "./config.js";
import type { FsPort } from "./fs-port.js";
import { createMatcher, staticPrefix } from "./glob.js";
import type { Binding, CodeValue, MappingPlan } from "./mapping.js";
import { pathFor, fromRepoRelative } from "./paths.js";
import type { CodeConnectIndex } from "./scan.js";
import { commentText, directiveValue, jsString, templateText } from "./text-safety.js";
import type { CliInfo, CodeModel, FigmaComponentContext, FigmaProp, FigmaPropType } from "./types.js";

const posix = nodePath.posix;

export interface EmitTemplateContext {
	url: string;
	source?: string;
	/** `// component=` value: the JSX identifier, or the custom element tag. */
	component: string;
	codeModel: CodeModel | null;
	importLine?: string;
	templateId: string;
	language: "ts" | "js";
	framework: "react" | "web-components" | "other";
	typesReference?: string;
	figmaName: string;
	/** Needed for skeletons, which declare an accessor for every property. */
	figma?: FigmaComponentContext;
}

const RESERVED = new Set([
	"break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "enum",
	"export", "extends", "false", "finally", "for", "function", "if", "import", "in", "instanceof", "new", "null",
	"return", "super", "switch", "this", "throw", "true", "try", "typeof", "var", "void", "while", "with", "yield",
	"let", "static", "implements", "interface", "package", "private", "protected", "public", "await", "arguments",
	"eval", "undefined", "NaN", "Infinity", "figma", "instance", "require", "module", "exports",
]);

const IDENT = /^[A-Za-z_$][\w$]*$/;

/** camelCase identifier for a code prop or layer name. */
export function variableBase(name: string): string {
	const words = String(name)
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.split(/[^A-Za-z0-9]+/)
		.filter(Boolean);
	if (words.length === 0) return "value";
	let id = words
		.map((w, i) => (i === 0 ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1).toLowerCase()))
		.join("");
	// Keep the code prop's own casing when it is already an identifier (readOnly, helperText).
	if (IDENT.test(name) && name[0] === name[0].toLowerCase()) id = name;
	if (/^[0-9]/.test(id)) id = `_${id}`;
	return id;
}

class Names {
	private readonly used = new Set<string>(["instance", "figma"]);
	take(base: string): string {
		let id = variableBase(base);
		if (RESERVED.has(id)) id = `_${id}`;
		let candidate = id;
		for (let n = 2; this.used.has(candidate); n++) candidate = `${id}${n}`;
		this.used.add(candidate);
		return candidate;
	}
}

function keyLiteral(k: string): string {
	return IDENT.test(k) ? k : jsString(k);
}

function valueLiteral(v: CodeValue): string {
	if (v === undefined) return "undefined";
	if (typeof v === "string") return jsString(v);
	if (typeof v === "number") return Number.isFinite(v) ? String(v) : "undefined";
	return v ? "true" : "false";
}

function mapLiteral(entries: Array<{ key: string; value: CodeValue; comment?: string }>, indent = ""): string {
	if (entries.length === 0) return "{}";
	const lines = entries.map((e) => `${indent}  ${keyLiteral(e.key)}: ${valueLiteral(e.value)},${e.comment ? ` // ${commentText(e.comment, 80)}` : ""}`);
	return `{\n${lines.join("\n")}\n${indent}}`;
}

function typeLabel(t: FigmaPropType): string {
	return t;
}

function figmaComment(f: FigmaProp, target: string): string {
	const what = f.via ? `${commentText(f.via.layer, 80)} → ${commentText(f.base, 80)}` : commentText(f.base, 120);
	return `// Figma ${what} (${typeLabel(f.type)}) → ${commentText(target, 160)}`;
}

interface Attr {
	codeProp: string;
	attribute: string;
	variable: string;
	kind: "value" | "boolean" | "node";
}

interface Child {
	expr: string;
	/** Text children sit inline; node children get their own line. */
	inline: boolean;
}

/**
 * HTML assigns a light-DOM child to `<slot name="x">` only through its
 * `slot="x"` attribute; a child without one lands in the default slot. So
 * content for a named web-component slot is wrapped in `<span slot="x">`,
 * and only when there is content (no empty span for an unset swap).
 */
function namedSlotChild(variable: string, slot: string): Child {
	const name = slot.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
	return { expr: `${variable} ? figma.code\`<span slot="${templateText(name)}">\${${variable}}</span>\` : ''`, inline: false };
}

/** The named CEM slot a binding targets ("" is the default slot, which takes plain children). */
function namedSlot(target: Extract<Binding, { kind: "instance" | "slot" }>["target"]): string | undefined {
	return typeof target === "object" && "slot" in target && target.slot ? target.slot : undefined;
}

/**
 * Emit the template text. Throws CC_UNSAFE_NAME (from directiveValue) when a
 * url, source or component value contains a line break or control character.
 */
export function emitTemplate(plan: MappingPlan, ctx: EmitTemplateContext): string {
	const url = directiveValue(ctx.url);
	const source = ctx.source ? directiveValue(ctx.source) : undefined;
	const component = directiveValue(ctx.component);
	const head: string[] = [`// url=${url}`];
	if (source) head.push(`// source=${source}`);
	head.push(`// component=${component}`);
	if (ctx.typesReference) head.push(`/// <reference types=${JSON.stringify(directiveValue(ctx.typesReference))} />`);
	head.push(`// Generated by Figma Console MCP from Figma component ${commentText(ctx.figmaName)}. Review the mapping notes below before publishing.`);
	head.push("import figma from 'figma'", "", "const instance = figma.selectedInstance", "");

	const names = new Names();
	const blocks: string[] = [];
	const attrs: Attr[] = [];
	const children: Child[] = [];
	const layerVars = new Map<string, string>();
	const wc = ctx.framework === "web-components";
	const attrName = (codeProp: string) => (wc ? (ctx.codeModel?.props.find((p) => p.name === codeProp)?.attribute ?? codeProp) : codeProp);

	/** `instance` or a guarded exposed-layer receiver. */
	const receiver = (f: FigmaProp): { pre: string[]; open: (call: string) => string } => {
		if (!f.via) return { pre: [], open: (call) => `instance.${call}` };
		let v = layerVars.get(f.via.layer);
		const pre: string[] = [];
		if (!v) {
			v = names.take(`${f.via.layer} Layer`);
			layerVars.set(f.via.layer, v);
			pre.push(`const ${v} = instance.findInstance(${jsString(f.via.layer)})`);
		}
		const lv = v;
		return { pre, open: (call) => `${lv}.type === 'INSTANCE' ? ${lv}.${call} : undefined` };
	};

	if (plan.status === "skeleton") {
		blocks.push(...skeletonBlocks(ctx.figma, names));
	}

	for (const b of plan.bindings) {
		switch (b.kind) {
			case "enum": {
				const v = names.take(b.codeProp);
				const r = receiver(b.figma);
				const entries = b.values.map((x) => ({
					key: x.figma,
					value: x.code,
					comment: x.how === "default-omitted" ? "code default" : x.how === "unmatched" ? "no code value" : undefined,
				}));
				blocks.push(figmaComment(b.figma, b.codeProp), ...r.pre, `const ${v} = ${r.open(`getEnum(${jsString(b.figma.base)}, ${mapLiteral(entries)})`)}`);
				attrs.push({ codeProp: b.codeProp, attribute: attrName(b.codeProp), variable: v, kind: "value" });
				break;
			}
			case "boolean": {
				const v = names.take(b.codeProp);
				const r = receiver(b.figma);
				let call: string;
				if (b.figma.type === "VARIANT") {
					const opts = b.figma.options ?? [];
					const on = opts.find((o) => /^(true|yes|on)$/i.test(o.trim())) ?? opts[0] ?? "true";
					call = `getEnum(${jsString(b.figma.base)}, ${mapLiteral(opts.map((o) => ({ key: o, value: o === on ? !b.invert : b.invert ? true : undefined })))})`;
				} else if (b.invert) call = `getBoolean(${jsString(b.figma.base)}, { true: undefined, false: true })`;
				else call = `getBoolean(${jsString(b.figma.base)})`;
				blocks.push(figmaComment(b.figma, b.invert ? `${b.codeProp} (inverted)` : b.codeProp), ...r.pre, `const ${v} = ${r.open(call)}`);
				attrs.push({ codeProp: b.codeProp, attribute: attrName(b.codeProp), variable: v, kind: "boolean" });
				break;
			}
			case "flags": {
				const byProp = new Map<string, string[]>();
				for (const f of b.flags) byProp.set(f.codeProp, [...(byProp.get(f.codeProp) ?? []), f.figmaValue]);
				blocks.push(figmaComment(b.figma, [...byProp.keys()].join(", ")));
				const r = receiver(b.figma);
				blocks.push(...r.pre);
				for (const [codeProp, values] of byProp) {
					const v = names.take(codeProp);
					blocks.push(`const ${v} = ${r.open(`getEnum(${jsString(b.figma.base)}, ${mapLiteral(values.map((x) => ({ key: x, value: true })))})`)}`);
					attrs.push({ codeProp, attribute: attrName(codeProp), variable: v, kind: "boolean" });
				}
				break;
			}
			case "string": {
				const v = names.take(b.codeProp);
				const r = receiver(b.figma);
				blocks.push(figmaComment(b.figma, b.codeProp), ...r.pre, `const ${v} = ${r.open(`getString(${jsString(b.figma.base)})`)}`);
				attrs.push({ codeProp: b.codeProp, attribute: attrName(b.codeProp), variable: v, kind: "value" });
				break;
			}
			case "children-text": {
				const v = names.take(b.figma.via ? b.figma.via.layer : b.figma.base);
				const r = receiver(b.figma);
				blocks.push(figmaComment(b.figma, "children"), ...r.pre, `const ${v} = ${r.open(`getString(${jsString(b.figma.base)})`)}`);
				children.push({ expr: b.figma.via ? `${v} ?? ''` : v, inline: true });
				break;
			}
			case "instance": {
				const targetName = typeof b.target === "string" ? b.figma.base : "prop" in b.target ? b.target.prop : b.figma.base;
				const v = names.take(targetName);
				const code = names.take(`${targetName} Code`);
				const swap = `instance.getInstanceSwap(${jsString(b.figma.base)})`;
				const expr = b.gate ? `instance.getBoolean(${jsString(b.gate.base)}) ? ${swap} : undefined` : swap;
				const label = typeof b.target === "string" ? "children" : "prop" in b.target ? b.target.prop : `slot "${b.target.slot}"`;
				blocks.push(
					figmaComment(b.figma, b.gate ? `${label} (shown when ${b.gate.base} is on)` : label),
					`const ${v} = ${expr}`,
					`let ${code}`,
					`if (${v} && ${v}.type === 'INSTANCE') {`,
					`  ${code} = ${v}.executeTemplate().example`,
					"}",
				);
				const slotName = namedSlot(b.target);
				if (typeof b.target === "object" && "prop" in b.target) attrs.push({ codeProp: b.target.prop, attribute: attrName(b.target.prop), variable: code, kind: "node" });
				else if (wc && slotName !== undefined) children.push(namedSlotChild(code, slotName));
				else children.push({ expr: wc ? `${code} ?? ''` : `figma.helpers.react.renderChildren(${code})`, inline: false });
				break;
			}
			case "slot": {
				const targetName = typeof b.target === "string" ? b.figma.base : "prop" in b.target ? b.target.prop : b.figma.base;
				const v = names.take(targetName);
				const label = typeof b.target === "string" ? "children" : "prop" in b.target ? b.target.prop : `slot "${b.target.slot}"`;
				blocks.push(figmaComment(b.figma, label), `const ${v} = instance.getSlot(${jsString(b.figma.base)})`);
				const slotName = namedSlot(b.target);
				if (typeof b.target === "object" && "prop" in b.target) attrs.push({ codeProp: b.target.prop, attribute: attrName(b.target.prop), variable: v, kind: "node" });
				else if (wc && slotName !== undefined) children.push(namedSlotChild(v, slotName));
				else children.push({ expr: wc ? `${v} ?? ''` : v, inline: false });
				break;
			}
			case "nested": {
				const comp = b.component ?? b.layer;
				if (b.multiple && b.templateId) {
					const v = names.take(b.layer.endsWith("s") ? b.layer : `${b.layer}s`);
					blocks.push(
						`// Figma ${commentText(b.layer, 120)} (nested ${commentText(comp, 80)} instances) → children`,
						`const ${v} = instance.findConnectedInstances((node) => node.codeConnectId() === ${jsString(b.templateId)}).map((node) => node.executeTemplate().example)`,
					);
					children.push({ expr: v, inline: false });
				} else {
					const v = names.take(b.layer);
					const code = names.take(`${b.layer} Code`);
					blocks.push(
						`// Figma ${commentText(b.layer, 120)} (nested ${commentText(comp, 80)}) → children`,
						`const ${v} = instance.findInstance(${jsString(b.layer)})`,
						`let ${code}`,
						`if (${v} && ${v}.type === 'INSTANCE') {`,
						`  ${code} = ${v}.executeTemplate().example`,
						"}",
					);
					children.push({ expr: wc ? `${code} ?? ''` : `figma.helpers.react.renderChildren(${code})`, inline: false });
				}
				break;
			}
			case "omitted":
				blocks.push(figmaComment(b.figma, `omitted: ${b.reason}`));
				break;
		}
		blocks.push("");
	}
	for (const u of plan.unmatchedFigma) {
		if (plan.status === "skeleton") break;
		blocks.push(`// Not mapped: Figma ${commentText(u.name, 120)} (${u.type}) — ${commentText(u.reason, 160)}`);
	}
	if (blocks.length && blocks[blocks.length - 1] !== "") blocks.push("");

	const example = plan.status === "skeleton" ? skeletonExample(ctx) : wc ? wcExample(ctx, attrs, children) : reactExample(ctx, attrs, children);
	const tail: string[] = ["export default {", `  example: figma.code\`${example}\`,`];
	if (ctx.importLine) tail.push(`  imports: [${jsString(ctx.importLine)}],`);
	tail.push(`  id: ${jsString(ctx.templateId)},`, "  metadata: { nestable: true },", "}", "");
	return [...head, ...blocks, ...tail].join("\n");
}

function tagFor(ctx: EmitTemplateContext): string {
	const raw = ctx.framework === "web-components" ? (ctx.codeModel?.tagName ?? ctx.component) : (ctx.codeModel?.componentName ?? ctx.component);
	// A tag or identifier goes into template text: escape it even though both are validated upstream.
	return templateText(/^[A-Za-z_$][\w$.-]*$/.test(raw) ? raw : "Component");
}

function childLines(children: Child[]): string[] {
	return children.map((c) => `  \${${c.expr}}`);
}

function reactExample(ctx: EmitTemplateContext, attrs: Attr[], children: Child[]): string {
	const tag = tagFor(ctx);
	const attrText = attrs.map((a) => `\${figma.helpers.react.renderProp(${jsString(a.codeProp)}, ${a.variable})}`).join("");
	if (children.length === 0) return `<${tag}${attrText} />`;
	if (children.length === 1 && children[0].inline) return `<${tag}${attrText}>\${${children[0].expr}}</${tag}>`;
	return `<${tag}${attrText}>\n${childLines(children).join("\n")}\n</${tag}>`;
}

function wcExample(ctx: EmitTemplateContext, attrs: Attr[], children: Child[]): string {
	const tag = tagFor(ctx);
	const attrText = attrs
		.map((a) => {
			const name = templateText(/^[A-Za-z_:][\w:.-]*$/.test(a.attribute) ? a.attribute : variableBase(a.attribute));
			if (a.kind === "boolean") return `\${${a.variable} ? ${jsString(` ${name}`)} : ''}`;
			if (a.kind === "node") return `\${${a.variable} ?? ''}`;
			return `\${${a.variable} ? \` ${name}="\${${a.variable}}"\` : ''}`;
		})
		.join("");
	if (children.length === 0) return `<${tag}${attrText}></${tag}>`;
	if (children.length === 1 && children[0].inline) return `<${tag}${attrText}>\${${children[0].expr}}</${tag}>`;
	return `<${tag}${attrText}>\n${childLines(children).join("\n")}\n</${tag}>`;
}

function skeletonExample(ctx: EmitTemplateContext): string {
	const tag = tagFor(ctx);
	return ctx.framework === "web-components" ? `<${tag}></${tag}>` : `<${tag} />`;
}

/** Skeletons declare one accessor per Figma property so the author can wire them. */
function skeletonBlocks(figma: FigmaComponentContext | undefined, names: Names): string[] {
	const out: string[] = ["// No code component was found. Wire these accessors to your component's props."];
	for (const p of figma?.properties ?? []) {
		const v = names.take(p.base);
		out.push(`// Figma ${commentText(p.base, 120)} (${p.type})`);
		switch (p.type) {
			case "VARIANT":
				out.push(`const ${v} = instance.getEnum(${jsString(p.base)}, ${mapLiteral((p.options ?? []).map((o) => ({ key: o, value: o })))})`);
				break;
			case "BOOLEAN":
				out.push(`const ${v} = instance.getBoolean(${jsString(p.base)})`);
				break;
			case "TEXT":
				out.push(`const ${v} = instance.getString(${jsString(p.base)})`);
				break;
			case "INSTANCE_SWAP":
				out.push(`const ${v} = instance.getInstanceSwap(${jsString(p.base)})`);
				break;
			case "SLOT":
				out.push(`const ${v} = instance.getSlot(${jsString(p.base)})`);
				break;
		}
	}
	out.push("");
	return out;
}

// ---------------------------------------------------------------------------
// Template ids, output paths, language
// ---------------------------------------------------------------------------

export function kebabCase(name: string): string {
	return (
		String(name)
			.replace(/([a-z0-9])([A-Z])/g, "$1-$2")
			.replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
			.replace(/[^A-Za-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.toLowerCase() || "component"
	);
}

/**
 * Kebab-case id, unique among same-label docs of other nodes in the index
 * (suffix -2, -3… with a warning).
 */
export function templateIdFor(
	componentName: string,
	opts: { index?: CodeConnectIndex | null; label: string; nodeKey?: string; taken?: ReadonlySet<string> },
): { id: string; warning?: string } {
	const base = kebabCase(componentName).slice(0, 100);
	const clash = (id: string) =>
		(opts.taken?.has(id) ?? false) ||
		(opts.index?.byId.get(id) ?? []).some((d) => d.label === opts.label && (!opts.nodeKey || `${d.fileKey}:${d.nodeId}` !== opts.nodeKey));
	if (!clash(base)) return { id: base };
	for (let n = 2; n < 1000; n++) {
		const id = `${base}-${n}`;
		if (!clash(id)) return { id, warning: `Template id '${base}' is already used by another component's Code Connect (label ${opts.label}); using '${id}'.` };
	}
	return { id: `${base}-${Date.now().toString(36)}` };
}

/**
 * Default output path (spec §6.1.3): next to the code component when the
 * include matches there; else under the first include glob's static prefix;
 * else next to the code component; else `<project>/figma/`.
 */
export function defaultOutputPath(opts: {
	cfg: LoadedConfig;
	componentName: string;
	ext: "ts" | "js" | "tsx" | "jsx";
	codePath?: string;
}): string {
	const { cfg } = opts;
	const fileName = `${opts.componentName}.figma.${opts.ext}`;
	const project = cfg.projectDir;
	const relToProject = (p: string) => (project === "." ? p : p.startsWith(`${project}/`) ? p.slice(project.length + 1) : p);
	const inProject = (rel: string) => (project === "." ? rel : `${project}/${rel}`);
	const include = cfg.effective.include ?? [];
	const matcher = include.length ? createMatcher(include, cfg.effective.exclude) : null;
	if (opts.codePath) {
		const nextTo = posix.join(posix.dirname(opts.codePath), fileName);
		if (matcher?.test(relToProject(nextTo)) && (project === "." || nextTo.startsWith(`${project}/`))) return nextTo;
	}
	if (include.length && cfg.effective.includeSource === "config") {
		const prefix = staticPrefix(include[0]);
		const candidate = prefix ? `${prefix}/${fileName}` : fileName;
		if (matcher?.test(candidate)) return inProject(candidate);
	}
	if (opts.codePath && (project === "." || opts.codePath.startsWith(`${project}/`))) return posix.join(posix.dirname(opts.codePath), fileName);
	return inProject(`figma/${fileName}`);
}

/** `ts` when the project or the repo root has a tsconfig.json, else `js`. */
export async function defaultTemplateLanguage(fs: FsPort, root: string, projectDir: string): Promise<"ts" | "js"> {
	const p = pathFor(fs);
	for (const dir of new Set([projectDir, "."])) {
		const st = await fs.lstat(p.join(fromRepoRelative(root, dir, p), "tsconfig.json"));
		if (st?.isFile) return "ts";
	}
	return "js";
}

/**
 * The `/// <reference types>` line for generated templates (spec §6.1.1 step
 * 10, R23): only when the repo's CLI package ships
 * `figma-types-no-require.d.ts` (1.4.9+). Never a reference to a file that
 * isn't there (TS2688 in the project's own tsc, which skipLibCheck doesn't
 * silence), and never to `figma-types`: a triple-slash reference is
 * program-wide, and that file's global `require` declaration overrides Node's
 * and breaks `require.resolve`/`require.cache` typing in unrelated files.
 */
export function typesReferenceFor(
	cli: Pick<CliInfo, "hasNoRequireTypes" | "hasRequireTypes" | "version"> | null,
	mode: "auto" | "never" = "auto",
): { reference?: string; warning?: string } {
	if (mode === "never") return {};
	if (!cli) return { warning: "Install @figma/code-connect for editor types in .figma.ts files." };
	if (cli.hasNoRequireTypes) return { reference: "@figma/code-connect/figma-types-no-require" };
	return {
		warning: cli.hasRequireTypes
			? `No types reference was added: the repo's @figma/code-connect ${cli.version} ships only figma-types.d.ts, whose global require declaration conflicts with Node's types across the whole project. Upgrade @figma/code-connect (1.4.9+ ships figma-types-no-require) for editor types in .figma.ts files.`
			: `No types reference was added: the repo's @figma/code-connect ${cli.version} ships no conflict-free types file (figma-types-no-require.d.ts). Upgrade @figma/code-connect (1.4.9+) for editor types in .figma.ts files.`,
	};
}

/** Binding kinds the emitted example renders through, for tests and reports. */
export function bindingKinds(plan: MappingPlan): Array<Binding["kind"]> {
	return plan.bindings.map((b) => b.kind);
}
