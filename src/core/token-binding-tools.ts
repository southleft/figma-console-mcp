/**
 * figma_bind_tokens — bind a node's layout/shape/type properties to EXISTING
 * variables and styles, by name or id. The structured way to satisfy
 * figma_audit_adherence's token checks without raw figma_execute.
 *
 * It never creates a variable or style: an unknown name is an error that lists
 * the closest real names, so a missing token is reported, not invented.
 */
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { createChildLogger } from "./logger.js";

const logger = createChildLogger({ component: "token-binding-tools" });

/** Node fields Figma lets you bind to FLOAT variables (setBoundVariable). */
export const BINDABLE_FIELDS = [
	"paddingLeft", "paddingRight", "paddingTop", "paddingBottom", "itemSpacing", "counterAxisSpacing",
	"gridRowGap", "gridColumnGap",
	"topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius",
	"strokeWeight", "strokeTopWeight", "strokeRightWeight", "strokeBottomWeight", "strokeLeftWeight",
	"width", "height", "minWidth", "maxWidth", "minHeight", "maxHeight", "opacity",
	// text nodes
	"fontSize", "fontFamily", "fontStyle", "fontWeight", "lineHeight", "letterSpacing", "paragraphSpacing", "paragraphIndent",
] as const;

/** Shorthands that expand to several fields. */
export const SHORTHANDS: Record<string, string[]> = {
	padding: ["paddingLeft", "paddingRight", "paddingTop", "paddingBottom"],
	paddingX: ["paddingLeft", "paddingRight"],
	paddingY: ["paddingTop", "paddingBottom"],
	gap: ["itemSpacing"],
	cornerRadius: ["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius"],
	radius: ["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius"],
};

export function expandBindings(bindings: Record<string, string>): { fields: Record<string, string>; unknown: string[] } {
	const fields: Record<string, string> = {};
	const unknown: string[] = [];
	for (const [k, v] of Object.entries(bindings)) {
		if (SHORTHANDS[k]) for (const f of SHORTHANDS[k]) fields[f] = v;
		else if ((BINDABLE_FIELDS as readonly string[]).includes(k)) fields[k] = v;
		else unknown.push(k);
	}
	return { fields, unknown };
}

export function buildCode(args: { nodeId: string; fields: Record<string, string>; textStyle?: string; effectStyle?: string }) {
	return `
const node = await figma.getNodeByIdAsync(${JSON.stringify(args.nodeId)});
if (!node) return { error: "Node " + ${JSON.stringify(args.nodeId)} + " not found in this file." };
const FIELDS = ${JSON.stringify(args.fields)};
const vars = await figma.variables.getLocalVariablesAsync();
const collections = await figma.variables.getLocalVariableCollectionsAsync();
const collName = {}; for (const c of collections) collName[c.id] = c.name;
const norm = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "");
// Library variables aren't local: resolve ids and keys the way figma_set_fills does.
const deadline = (p, ms) => { let t; return Promise.race([p, new Promise((_, no) => { t = setTimeout(() => no(new Error("timed out")), ms); })]).finally(() => clearTimeout(t)); };
async function label(v) {
  if (!(v.variableCollectionId in collName)) {
    const c = await figma.variables.getVariableCollectionByIdAsync(v.variableCollectionId).catch(() => null);
    collName[v.variableCollectionId] = c ? c.name : "";
  }
  return (collName[v.variableCollectionId] ? collName[v.variableCollectionId] + "/" : "") + v.name;
}
async function findVar(ref) {
  const byId = vars.find(v => v.id === ref);
  if (byId) return { v: byId };
  if (String(ref).startsWith("VariableID:")) {
    const lib = await figma.variables.getVariableByIdAsync(ref).catch(() => null);
    return lib ? { v: lib } : { error: "No variable with this id in this file or its enabled libraries." };
  }
  if (/^[0-9a-f]{40}$/i.test(String(ref))) {
    let lib = null, why = "No variable with this key in a library enabled for this file.";
    try { lib = await deadline(figma.variables.importVariableByKeyAsync(ref), 10000); }
    catch (e) { if (String(e && e.message) === "timed out") why = "Figma didn't finish importing this variable within 10 s."; }
    return lib ? { v: lib } : { error: why };
  }
  let hits = vars.filter(v => v.name === ref || (collName[v.variableCollectionId] + "/" + v.name) === ref);
  if (hits.length === 0) hits = vars.filter(v => norm(v.name) === norm(ref));
  if (hits.length === 1) return { v: hits[0] };
  if (hits.length > 1) return { error: "Several variables match — use the collection/name or id.", options: hits.slice(0, 5).map(v => collName[v.variableCollectionId] + "/" + v.name) };
  const words = String(ref).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const close = vars
    .map(v => ({ v, s: words.filter(w => v.name.toLowerCase().includes(w)).length }))
    .filter(x => x.s > 0).sort((a, b) => b.s - a.s).slice(0, 5)
    .map(x => collName[x.v.variableCollectionId] + "/" + x.v.name);
  return { error: "No local variable with this name. For a library variable pass its id or key (figma_get_library_variables lists them).", options: close };
}
const results = [];
// A text style resets the font fields it defines, so apply it BEFORE any
// field bindings — otherwise it would silently undo them.
// Two styles can carry one name; the first used to be applied silently.
async function findStyle(kind, ref) {
  const list = kind === "text" ? await figma.getLocalTextStylesAsync() : await figma.getLocalEffectStylesAsync();
  const byId = list.find(s => s.id === ref || s.key === ref);
  if (byId) return byId;
  let hits = list.filter(s => s.name === ref);
  if (hits.length === 0) hits = list.filter(s => norm(s.name) === norm(ref));
  return hits.length > 1 ? { several: hits.slice(0, 5).map(s => s.id) } : hits[0] || null;
}
const SEVERAL = " styles have this name — use the style id.";
const TEXT_STYLE = ${JSON.stringify(args.textStyle ?? null)};
if (TEXT_STYLE) {
  if (node.type !== "TEXT") results.push({ field: "textStyle", ok: false, error: "Only text nodes take a text style." });
  else {
    const s = await findStyle("text", TEXT_STYLE);
    if (!s) results.push({ field: "textStyle", ok: false, token: TEXT_STYLE, error: "No local text style with this name or id.", options: (await figma.getLocalTextStylesAsync()).filter(x => String(TEXT_STYLE).toLowerCase().split(/[^a-z0-9]+/).some(w => w && x.name.toLowerCase().includes(w))).slice(0, 5).map(x => x.name) });
    else if (s.several) results.push({ field: "textStyle", ok: false, token: TEXT_STYLE, error: "Several text" + SEVERAL, options: s.several });
    else { await figma.loadFontAsync(s.fontName); await node.setTextStyleIdAsync(s.id); results.push({ field: "textStyle", ok: true, token: s.name }); }
  }
}
for (const [field, ref] of Object.entries(FIELDS)) {
  const TEXT_FIELDS = ["fontSize","fontFamily","fontStyle","fontWeight","lineHeight","letterSpacing","paragraphSpacing","paragraphIndent"];
  const textField = node.type === "TEXT" && TEXT_FIELDS.includes(field);
  // TextNode exposes fontName, not fontFamily/fontStyle — range binding handles those.
  if (!textField && !(field in node)) { results.push({ field, ok: false, error: "This " + node.type + " has no " + field + "." }); continue; }
  const f = await findVar(ref);
  if (!f.v) { results.push({ field, ok: false, token: ref, error: f.error, options: f.options }); continue; }
  const v = f.v;
  const isText = node.type === "TEXT";
  const wantsString = field === "fontFamily" || field === "fontStyle";
  if (wantsString ? v.resolvedType !== "STRING" : v.resolvedType !== "FLOAT") {
    results.push({ field, ok: false, token: v.name, error: v.name + " is a " + v.resolvedType + " variable; " + field + " needs " + (wantsString ? "STRING" : "FLOAT") + "." });
    continue;
  }
  try {
    if (textField) {
      const fonts = node.getRangeAllFontNames(0, node.characters.length);
      for (const fn of fonts) await figma.loadFontAsync(fn);
      node.setRangeBoundVariable(0, node.characters.length, field, v);
    } else {
      node.setBoundVariable(field, v);
    }
    results.push({ field, ok: true, token: await label(v) });
  } catch (e) { results.push({ field, ok: false, token: v.name, error: String(e && e.message || e) }); }
}
const EFFECT_STYLE = ${JSON.stringify(args.effectStyle ?? null)};
if (EFFECT_STYLE) {
  const s = await findStyle("effect", EFFECT_STYLE);
  if (!s) results.push({ field: "effectStyle", ok: false, token: EFFECT_STYLE, error: "No local effect style with this name or id." });
  else if (s.several) results.push({ field: "effectStyle", ok: false, token: EFFECT_STYLE, error: "Several effect" + SEVERAL, options: s.several });
  else if (!("setEffectStyleIdAsync" in node)) results.push({ field: "effectStyle", ok: false, error: "This node can't take an effect style." });
  else { await node.setEffectStyleIdAsync(s.id); results.push({ field: "effectStyle", ok: true, token: s.name }); }
}
return { node: { id: node.id, name: node.name, type: node.type }, results };`;
}

export function registerTokenBindingTools(server: McpServer, getDesktopConnector: () => Promise<any>): void {
	server.registerTool(
		"figma_bind_tokens",
		{
			description:
				"Bind a node's spacing, radius, size, stroke weight, opacity and typography to EXISTING variables, and apply a text or effect style, by name or id. Fields: padding, paddingX, paddingY, gap, cornerRadius (shorthands) or exact ones (paddingLeft, itemSpacing, topLeftRadius, width, minWidth, strokeWeight, opacity; on text fontSize, fontFamily, lineHeight, letterSpacing…). Colors go through figma_set_fills / figma_set_strokes. Never creates tokens: an unknown name fails with the closest real names — report the missing token instead of using a raw value. Names match local variables; library variables bind by id or key.",
			inputSchema: z.object({
				nodeId: z.string().describe("Node to bind."),
				bindings: z
					.record(z.string(), z.string())
					.optional()
					.describe('Field → variable name or id, e.g. { "padding": "spacing/md", "gap": "spacing/sm", "cornerRadius": "radius/lg" }.'),
				textStyle: z.string().optional().describe("Local text style name or id (text nodes)."),
				effectStyle: z.string().optional().describe("Local effect style name or id."),
				fileKey: z.string().optional().describe("Run against this connected file instead of the active one."),
			}),
		},
		async (args) => {
			try {
				const { fields, unknown } = expandBindings(args.bindings ?? {});
				if (unknown.length) {
					return {
						content: [{ type: "text" as const, text: JSON.stringify({ error: `Unknown field(s): ${unknown.join(", ")}. Nothing was changed.`, bindableFields: [...Object.keys(SHORTHANDS), ...BINDABLE_FIELDS] }) }],
						isError: true,
					};
				}
				if (Object.keys(fields).length === 0 && !args.textStyle && !args.effectStyle) {
					return { content: [{ type: "text" as const, text: JSON.stringify({ error: "Nothing to bind: pass bindings, textStyle or effectStyle." }) }], isError: true };
				}
				const connector = await getDesktopConnector();
				const res = await connector.executeCodeViaUI(
					buildCode({ nodeId: args.nodeId, fields, textStyle: args.textStyle, effectStyle: args.effectStyle }),
					30000,
					args.fileKey,
				);
				const raw = res && typeof res === "object" && "result" in res ? res.result : res;
				if (!raw || raw.error) {
					return { content: [{ type: "text" as const, text: JSON.stringify({ error: raw?.error ?? res?.error ?? "Binding failed in the plugin." }) }], isError: true };
				}
				const failed = raw.results.filter((r: any) => !r.ok);
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: failed.length === 0,
								node: raw.node,
								bound: raw.results.filter((r: any) => r.ok),
								...(failed.length
									? {
											failed,
											ai_instruction:
												"Some tokens weren't bound. Don't replace them with raw values or new variables: pick from `options` only if one is clearly the intended token, otherwise tell the user which token is missing.",
										}
									: {}),
							}),
						},
					],
					...(failed.length && failed.length === raw.results.length ? { isError: true } : {}),
				};
			} catch (err) {
				logger.error({ err }, "figma_bind_tokens failed");
				return { content: [{ type: "text" as const, text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }], isError: true };
			}
		},
	);
}
