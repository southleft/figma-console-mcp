import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createChildLogger } from "./logger.js";
import { confirmStep, fingerprint, notConfirmedResult } from "./confirm.js";
import { sandboxSafeJson } from "./html-import/sandbox-source.js";

const logger = createChildLogger({ component: "write-tools" });

export const MOTION_VALUE_DOC =
	"TIMING values are seconds (a number like 0.3, or '300ms' / '0.3s'). EASING values are 'cubic-bezier(x1, y1, x2, y2)', a Figma easing name (EASE_IN, EASE_OUT, EASE_IN_AND_OUT, LINEAR, EASE_IN_BACK, EASE_OUT_BACK, EASE_IN_AND_OUT_BACK, GENTLE, QUICK, BOUNCY, SLOW, HOLD) or 'spring(bounce)' with bounce 0–1.";

/** A hex color the Desktop Bridge plugin's own fill/stroke handlers parse. */
export const HEX_COLOR_RE = /^#?([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

export const CSS_COLOR_DOC =
	"Hex ('#FF0000', '#FF000080') or any CSS color: rgb(), hsl(), oklch(), oklab(), lab(), lch() or color(display-p3 …). Fully opaque wide-gamut colors keep their source color space in Figma.";

/**
 * Plugin script for fills/strokes given as CSS colors. Hex-only calls keep
 * going through the plugin's SET_NODE_FILLS / SET_NODE_STROKES handlers;
 * anything else is parsed by figma.util.solidPaint, which keeps OKLCH / P3
 * source colors. Variable bindings work the same way as the hex path.
 */
export const CSS_PAINT_BODY = `
const node = await figma.getNodeByIdAsync(P.nodeId);
if (!node) throw new Error('Node not found: ' + P.nodeId);
if (!(P.target in node)) throw new Error('Node type ' + node.type + ' does not support ' + P.target);
const paints = [];
const requested = [];
for (const item of P.paints) {
  let paint;
  try { paint = figma.util.solidPaint(item.color || '#000000'); requested.push(paint.color.sourceColor ? paint.color.sourceColor.space : 'SRGB'); }
  catch (e) { throw new Error('Could not read color ' + JSON.stringify(item.color) + '. Use hex or a CSS color such as oklch(60% 0.2 250) or color(display-p3 1 0 0).'); }
  // A color's own alpha and the paint's opacity multiply (same rule as the hex path).
  if (typeof item.opacity === 'number') paint = Object.assign({}, paint, { opacity: (paint.opacity === undefined ? 1 : paint.opacity) * Math.max(0, Math.min(1, item.opacity)) });
  if (item.variableId) {
    const v = await figma.variables.getVariableByIdAsync(item.variableId);
    if (!v) throw new Error('Variable not found: "' + item.variableId + '". Pass a local variable id from figma_get_variables (e.g. "VariableID:1:23"). Library variables must be imported first via figma_import_library_variable.');
    paint = figma.variables.setBoundVariableForPaint(paint, 'color', v);
  }
  paints.push(paint);
}
node[P.target] = paints;
// Figma stores opacity 1 for a paint with a bound color variable, whatever the
// paint carried. Assigning a copy with the opacity again keeps the binding.
if (node[P.target].some((p, i) => p.type === 'SOLID' && Math.abs((p.opacity === undefined ? 1 : p.opacity) - (paints[i].opacity === undefined ? 1 : paints[i].opacity)) > 1e-6)) {
  node[P.target] = node[P.target].map((p, i) => (p.type === 'SOLID' ? Object.assign({}, p, { opacity: paints[i].opacity === undefined ? 1 : paints[i].opacity }) : p));
}
if (P.strokeWeight !== undefined) node.strokeWeight = P.strokeWeight;
const spaces = node[P.target].map(p => (p.color && p.color.sourceColor ? p.color.sourceColor.space : 'SRGB'));
const out = { node: { id: node.id, name: node.name }, colorSpaces: spaces };
const profile = figma.root.documentColorProfile;
if (profile) out.documentColorProfile = profile;
const notes = [];
const dropped = requested.map((s, i) => (s !== 'SRGB' && spaces[i] === 'SRGB' && !P.paints[i].variableId ? i : -1)).filter(i => i >= 0);
if (dropped.length) notes.push('Figma keeps an OKLCH or Display P3 source color only on fully opaque paints, so ' + P.target + ' ' + dropped.join(', ') + ' (below 100% opacity) ' + (dropped.length > 1 ? 'are' : 'is') + ' stored as sRGB.');
if (profile === 'SRGB' && spaces.some(s => s !== 'SRGB')) notes.push('This file uses the sRGB color profile, so wide-gamut colors display clamped to sRGB. The source color is kept and shows in full in a Display P3 file.');
if (notes.length) out.note = notes.join(' ');
return out;
`;

/**
 * Plugin script for the text options that need the Plugin API directly:
 * text wrap style and variable-font axes, plus font size/family/style when
 * figma_set_text is called without new text.
 */
export const TEXT_STYLE_BODY = `
const node = await figma.getNodeByIdAsync(P.nodeId);
if (!node) throw new Error('Node not found: ' + P.nodeId);
if (node.type !== 'TEXT') throw new Error('Node ' + P.nodeId + ' is a ' + node.type + ', not a TEXT node');
const len = node.characters.length;
for (const f of (len ? node.getRangeAllFontNames(0, len) : [node.fontName])) { if (f !== figma.mixed) await figma.loadFontAsync(f); }
const current = node.fontName !== figma.mixed ? node.fontName : null;
const family = P.fontFamily || (current && current.family);
const style = P.fontStyle ? P.fontStyle.replace(/^(Semi|Extra|Ultra|Demi)(Bold|Light)$/i, '$1 $2') : undefined;
if (P.fontVariations) {
  if (!family) throw new Error('This text uses several fonts. Pass fontFamily to set font variations.');
  const axes = figma.getFontFamilyVariationAxes(family);
  if (!axes) throw new Error(family + ' is not a variable font, so it has no variation axes.');
  const unknown = Object.keys(P.fontVariations).filter(a => !axes.includes(a));
  if (unknown.length) throw new Error(family + ' has no ' + unknown.join(', ') + ' axis. Its axes are: ' + axes.join(', ') + '.');
  const font = { family, variationSettings: P.fontVariations };
  if (style) font.style = style;
  await figma.loadFontAsync(font);
  node.fontName = font;
} else if (P.fontFamily || style) {
  if (!family) throw new Error('This text uses several fonts. Pass fontFamily too.');
  const font = { family, style: style || (current && current.family === family ? current.style : 'Regular') };
  await figma.loadFontAsync(font);
  node.fontName = font;
}
if (P.fontSize !== undefined) node.fontSize = P.fontSize;
if (P.textWrapStyle !== undefined) node.textWrapStyle = P.textWrapStyle;
const fn = node.fontName !== figma.mixed ? node.fontName : 'mixed';
return { node: { id: node.id, name: node.name }, fontName: fn, fontSize: node.fontSize !== figma.mixed ? node.fontSize : 'mixed', textWrapStyle: node.textWrapStyle };
`;

/**
 * Where new nodes go. The Plugin API creates every node (figma.createFrame(),
 * component.createInstance(), node.clone()) on figma.currentPage: the page
 * open in Figma, which is not necessarily the page being worked on. With
 * `parentId`, figma_execute runs the caller's code inside this wrapper: every
 * node the script leaves at the top level of that page is moved into the
 * target when it ends (also when it throws, so partial work is found where
 * it's expected). The open page is never switched. It returns the caller's
 * result with what was moved.
 */
export function wrapWithParent(code: string, parentId: string): string {
	// The id is the caller's text: keep it from adding anything Figma's script scanner refuses.
	const id = sandboxSafeJson(JSON.stringify(parentId));
	return `const __fcTarget = await figma.getNodeByIdAsync(${id});
if (!__fcTarget) throw new Error('parentId ' + ${id} + ' was not found in this file.');
if (typeof __fcTarget.appendChild !== 'function') throw new Error('parentId ' + ${id} + ' is a ' + __fcTarget.type + ', which cannot hold other nodes. Pass a page, section or frame.');
if (__fcTarget.type === 'PAGE' && typeof __fcTarget.loadAsync === 'function') await __fcTarget.loadAsync();
const __fcPage = figma.currentPage;
const __fcBefore = {};
for (const n of __fcPage.children) __fcBefore[n.id] = true;
const __fcPlace = () => {
  const moved = [], notMoved = [];
  if (__fcTarget.id === __fcPage.id) return { moved, notMoved };
  for (const n of __fcPage.children.slice()) {
    if (__fcBefore[n.id]) continue;
    try { __fcTarget.appendChild(n); moved.push(n.id); }
    catch (e) { notMoved.push({ id: n.id, name: n.name, error: e && e.message ? e.message : String(e) }); }
  }
  return { moved, notMoved };
};
let __fcResult;
try {
  __fcResult = await (async () => {
${code}
  })();
} catch (e) {
  __fcPlace();
  throw e;
}
const __fcPlaced = __fcPlace();
const __fcPlacement = { parentId: __fcTarget.id, parentName: __fcTarget.name, parentType: __fcTarget.type, fromPage: __fcPage.name, moved: __fcPlaced.moved, notMoved: __fcPlaced.notMoved };
if (figma.currentPage.id !== __fcPage.id) __fcPlacement.note = 'The script changed the open page to "' + figma.currentPage.name + '". Only nodes left at the top level of "' + __fcPage.name + '" were moved; move anything created after the change yourself.';
return { __figmaConsolePlacement: __fcPlacement, result: __fcResult };`;
}

/** The plugin's own check for results that usually mean "nothing found", for a result the wrapper returned inside an envelope. */
export function analyzeExecuteResult(result: unknown): { type: string; isNull: boolean; isUndefined: boolean; isEmpty: boolean; warning: string | null } {
	const analysis = { type: typeof result, isNull: result === null, isUndefined: result === undefined, isEmpty: false, warning: null as string | null };
	if (Array.isArray(result)) {
		analysis.isEmpty = result.length === 0;
		if (analysis.isEmpty) analysis.warning = "Code returned an empty array. If you were searching for nodes, none were found.";
	} else if (result !== null && typeof result === "object") {
		const r = result as Record<string, any>;
		analysis.isEmpty = Object.keys(r).length === 0;
		if (analysis.isEmpty) analysis.warning = "Code returned an empty object. The operation may not have found what it was looking for.";
		if (r.length === 0 || r.count === 0 || r.foundCount === 0 || (r.nodes && r.nodes.length === 0)) {
			analysis.warning = "Code returned a result indicating nothing was found (count/length is 0).";
		}
	} else if (result === null) analysis.warning = "Code returned null. The requested node or resource may not exist.";
	else if (result === undefined) analysis.warning = "Code returned undefined. Make sure your code has a return statement.";
	return analysis;
}

/**
 * Plugin script for figma_clone_node. node.clone() puts the copy on
 * figma.currentPage whatever page the original is on, so the copy is placed
 * explicitly: in `parentId` when given, else right after the original in its
 * own parent.
 */
export const CLONE_NODE_BODY = `
const node = await figma.getNodeByIdAsync(P.nodeId);
if (!node) throw new Error('Node not found: ' + P.nodeId);
if (typeof node.clone !== 'function') throw new Error('Node type ' + node.type + ' does not support cloning');
let parent = node.parent;
if (P.parentId) {
  parent = await figma.getNodeByIdAsync(P.parentId);
  if (!parent) throw new Error('parentId ' + P.parentId + ' was not found in this file.');
  if (typeof parent.appendChild !== 'function') throw new Error('parentId ' + P.parentId + ' is a ' + parent.type + ', which cannot hold other nodes. Pass a page, section or frame.');
  if (parent.type === 'PAGE' && typeof parent.loadAsync === 'function') await parent.loadAsync();
}
const clone = node.clone();
if (parent && clone.parent !== parent) {
  try {
    const at = !P.parentId && typeof parent.insertChild === 'function' ? parent.children.indexOf(node) : -1;
    if (at >= 0) parent.insertChild(at + 1, clone);
    else parent.appendChild(clone);
  } catch (e) {
    clone.remove();
    throw new Error('Could not place the copy in ' + parent.type + ' "' + parent.name + '": ' + (e && e.message ? e.message : String(e)) + (P.parentId ? '' : ' Pass parentId to put it somewhere else.'));
  }
}
let page = clone;
while (page && page.type !== 'PAGE') page = page.parent;
return { id: clone.id, name: clone.name, x: clone.x, y: clone.y, parent: clone.parent ? { id: clone.parent.id, name: clone.parent.name, type: clone.parent.type } : null, page: page ? page.name : null };
`;

/**
 * Plugin-side converter for motion variable values (see MOTION_VALUE_DOC).
 * Non-motion types pass through unchanged. Inlined into variable scripts.
 */
export const MOTION_VALUE_JS = `
function motionValue(type, value) {
  if (type === 'TIMING') {
    if (typeof value === 'number') return value;
    const m = String(value).trim().match(/^(\\d*\\.?\\d+)\\s*(ms|s)?$/i);
    if (!m) throw new Error('TIMING value ' + JSON.stringify(value) + ' is not a duration (use seconds, "300ms" or "0.3s")');
    return m[2] && m[2].toLowerCase() === 'ms' ? Number(m[1]) / 1000 : Number(m[1]);
  }
  if (type === 'EASING') {
    if (value && typeof value === 'object') return value;
    const str = String(value).trim();
    const bez = str.match(/^cubic-bezier\\(([^)]*)\\)$/i);
    if (bez) {
      const n = bez[1].split(',').map(Number);
      if (n.length !== 4 || n.some(isNaN)) throw new Error('Invalid cubic-bezier: ' + str);
      return { type: 'CUSTOM_CUBIC_BEZIER', easingFunctionCubicBezier: { x1: n[0], y1: n[1], x2: n[2], y2: n[3] } };
    }
    const spring = str.match(/^spring\\(\\s*(\\d*\\.?\\d+)\\s*\\)$/i);
    if (spring) return { type: 'CUSTOM_SPRING', easingFunctionSpring: { bounce: Number(spring[1]) } };
    const named = ['EASE_IN','EASE_OUT','EASE_IN_AND_OUT','LINEAR','EASE_IN_BACK','EASE_OUT_BACK','EASE_IN_AND_OUT_BACK','GENTLE','QUICK','BOUNCY','SLOW','HOLD'];
    if (named.indexOf(str.toUpperCase()) !== -1) return { type: str.toUpperCase() };
    throw new Error('EASING value ' + JSON.stringify(value) + ' is not cubic-bezier(...), spring(bounce) or a Figma easing name');
  }
  return value;
}
`;

/**
 * Register write/manipulation tools that require a Desktop Bridge connector.
 * Used by both local mode (src/local.ts) and cloud mode (src/index.ts).
 */
async function setCssPaints(
	connector: any,
	payload: {
		nodeId: string;
		target: "fills" | "strokes";
		paints: unknown[];
		strokeWeight?: number;
	},
	message: string,
) {
	const result = await connector.executeCodeViaUI(
		`const P = ${JSON.stringify(payload)};\n${CSS_PAINT_BODY}`,
		15000,
	);
	if (!result?.success)
		throw new Error(result?.error || `Failed to set ${payload.target}`);
	return {
		content: [
			{
				type: "text" as const,
				text: JSON.stringify({ success: true, message, ...result.result }),
			},
		],
	};
}


/**
 * Name, size and owning file of a collection, for the delete confirmation.
 * null = checked, and it isn't a local collection in the target file;
 * undefined = couldn't check (e.g. code execution unavailable).
 */
async function describeCollection(
	connector: any,
	collectionId: string,
): Promise<{ name: string; variableCount: number; modeCount: number; fileKey: string | null; fileName: string } | null | undefined> {
	try {
		const code = `const c = await figma.variables.getVariableCollectionByIdAsync(${JSON.stringify(collectionId)});
return c && !c.remote ? { name: c.name, variableCount: c.variableIds.length, modeCount: c.modes.length, fileKey: figma.fileKey || null, fileName: figma.root.name } : null;`;
		const res = await connector.executeCodeViaUI(code, 10000);
		if (res && typeof res === "object" && res.success === false) return undefined;
		const value = res && typeof res === "object" && "result" in res ? res.result : res;
		if (value === null) return null;
		return value && typeof value.name === "string" ? value : undefined;
	} catch {
		return undefined;
	}
}

export function registerWriteTools(
	server: McpServer,
	getDesktopConnector: () => Promise<any>,
) {
	// ============================================================================
	// EXECUTION TOOL
	// ============================================================================

	server.registerTool(
		"figma_execute",
		{
			description: `Run JavaScript in the Figma plugin context (full figma API) for anything other tools don't cover. Can modify the document.
- Instances: set content through component properties where the component has them (figma_set_instance_properties). Many components have no property for a text: then edit the text layer inside the instance, e.g. const t = instance.findOne(n => n.type === 'TEXT'); await figma.loadFontAsync(t.fontName); t.characters = '…'. It works once the font is loaded, and throws if it isn't.
- New nodes (figma.createFrame(), createInstance(), clone()) land on the page open in Figma (figma.currentPage), which may not be the page you're working on. Pass parentId to have them moved into that page, section or frame when the script ends, without switching the open page.
- Check resultAnalysis.warning for silent failures (empty or null results).
- Before creating, screenshot the page and pick clear space; build inside a named Section or Frame, never overlapping existing work. Screenshot after.
- Reuse an existing page with the same name instead of creating another. On failure, remove partial artifacts (node.remove()) before retrying.
- fileKey runs it in another open file without changing the active one (Local Mode).`,
			inputSchema: z.object({
				code: z
					.string()
					.describe(
						"Code with the 'figma' global; return a value, e.g. 'return figma.currentPage.selection.length;'",
					),
				timeout: z
					.number()
					.optional()
					.default(5000)
					.describe(
						"Timeout in ms (default 5000, max 300000).",
					),
				fileKey: z
					.string()
					.optional()
					.describe(
						"Local Mode: run in this open file (see figma_list_open_files) without changing the active file.",
					),
				parentId: z
					.string()
					.optional()
					.describe(
						"Page, section or frame id. Nodes the script leaves at the top level of the open page are moved here when it ends (placement.moved lists them).",
					),
			}),
		},
		async ({ code, timeout, fileKey, parentId }) => {
			try {
				const connector = await getDesktopConnector();
				const result = await connector.executeCodeViaUI(
					parentId ? wrapWithParent(code, parentId) : code,
					Math.min(timeout, 300000),
					fileKey,
				);

				// With parentId the script's own result comes back inside the
				// wrapper's envelope, next to what was moved.
				let scriptResult = result.result;
				let resultAnalysis = result.resultAnalysis;
				let placement: Record<string, unknown> | undefined;
				if (
					parentId &&
					scriptResult &&
					typeof scriptResult === "object" &&
					"__figmaConsolePlacement" in scriptResult
				) {
					const p = (scriptResult as any).__figmaConsolePlacement;
					placement = p.notMoved && p.notMoved.length ? p : { ...p, notMoved: undefined };
					scriptResult = (scriptResult as any).result;
					resultAnalysis = analyzeExecuteResult(scriptResult);
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: result.success,
								result: scriptResult,
								error: result.error,
								resultAnalysis,
								...(placement ? { placement } : {}),
								fileContext: result.fileContext,
								timestamp: Date.now(),
							}),
						},
					],
				};
			} catch (error) {
				logger.error(
					{ error },
					"Failed to execute code in Figma plugin context",
				);
				const errorMessage =
					error instanceof Error ? error.message : String(error);
				const busy = /timed out|still busy/.test(errorMessage);
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: errorMessage,
								message: "Failed to execute code in Figma plugin context",
								hint: busy
									? "Figma can't stop a running script. Wait for it to finish (or close and reopen the Desktop Bridge plugin), then retry. For long scripts, pass a larger timeout (up to 300000 ms) or split the work into smaller calls."
									: "Make sure the Desktop Bridge plugin is running in Figma",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// ============================================================================
	// VARIABLE MANAGEMENT TOOLS
	// ============================================================================

	// Tool: Update a variable's value
	server.registerTool(
		"figma_update_variable",
		{
			description:
				"Update a single variable's value and/or its description. Pass modeId+value to change the value in a mode; pass description to set the 'How to use this variable' text shown in the Variables panel (and exported as DTCG $description). At least one of {modeId+value} or {description} is required. For many value updates at once, use figma_batch_update_variables (10-50x faster). Use figma_get_variables first for IDs. COLOR: hex '#FF0000', FLOAT: number, STRING: text, BOOLEAN: true/false. Requires Desktop Bridge plugin.",
			inputSchema: z.object({
				variableId: z
					.string()
					.describe(
						"The variable ID to update (e.g., 'VariableID:123:456'). Get this from figma_get_variables.",
					),
				modeId: z
					.string()
					.optional()
					.describe(
						"The mode ID to update the value in (e.g., '1:0'). Required when updating a value. Get this from the variable's collection modes.",
					),
				value: z
					.union([z.string(), z.number(), z.boolean()])
					.optional()
					.describe(
						"The new value (requires modeId). For COLOR: hex string like '#FF0000'. For FLOAT: number. For STRING: text. For BOOLEAN: true/false.",
					),
				description: z
					.string()
					.optional()
					.describe(
						"Set the variable's description (the 'How to use this variable' field; exported as DTCG $description). Pass an empty string to clear it.",
					),
			}),
		},
		async ({ variableId, modeId, value, description }) => {
			try {
				const connector = await getDesktopConnector();

				const hasValueUpdate = modeId !== undefined && value !== undefined;
				const hasDescriptionUpdate = description !== undefined;

				if ((modeId !== undefined) !== (value !== undefined)) {
					throw new Error(
						"Both modeId and value are required together to update a value.",
					);
				}
				if (!hasValueUpdate && !hasDescriptionUpdate) {
					throw new Error(
						"Nothing to update: provide modeId+value to change the value, and/or description to set the description.",
					);
				}

				let variable: any;
				const updated: string[] = [];

				if (hasValueUpdate) {
					const result = await connector.updateVariable(
						variableId,
						modeId as string,
						value,
					);
					variable = result.variable;
					updated.push("value");
				}

				if (hasDescriptionUpdate) {
					const result = await connector.setVariableDescription(
						variableId,
						description as string,
					);
					variable = result.variable || variable;
					updated.push("description");
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: `Variable "${variable?.name ?? variableId}" updated successfully (${updated.join(" + ")})`,
								variable,
								timestamp: Date.now(),
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to update variable");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								message: "Failed to update variable",
								hint: "Make sure the Desktop Bridge plugin is running and the variable ID is correct",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Create a new variable
	server.registerTool(
		"figma_create_variable",
		{
			description:
				"Create a single Figma variable. For multiple variables, use figma_batch_create_variables instead (10-50x faster). Use figma_get_variables first to get collection IDs. Supports COLOR, FLOAT, STRING, BOOLEAN, and motion TIMING/EASING. Requires Desktop Bridge plugin.",
			inputSchema: z.object({
				name: z
					.string()
					.describe("Name for the new variable (e.g., 'primary-blue')"),
				collectionId: z
					.string()
					.describe(
						"The collection ID to create the variable in (e.g., 'VariableCollectionId:123:456'). Get this from figma_get_variables.",
					),
				resolvedType: z
					.enum(["COLOR", "FLOAT", "STRING", "BOOLEAN", "TIMING", "EASING"])
					.describe(
						`The variable type: COLOR, FLOAT, STRING, BOOLEAN, or the motion types TIMING and EASING. ${MOTION_VALUE_DOC}`,
					),
				description: z
					.string()
					.optional()
					.describe("Optional description for the variable"),
				valuesByMode: z
					.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
					.optional()
					.describe(
						"Optional initial values by mode ID. Example: { '1:0': '#FF0000', '1:1': '#0000FF' }",
					),
			}),
		},
		async ({ name, collectionId, resolvedType, description, valuesByMode }) => {
			try {
				const connector = await getDesktopConnector();
				let result;
				if (resolvedType === "TIMING" || resolvedType === "EASING") {
					// The bridge's CREATE_VARIABLE handler predates motion types;
					// run the create here so no plugin update is needed.
					const run = await connector.executeCodeViaUI(
						`${MOTION_VALUE_JS}
const collection = await figma.variables.getVariableCollectionByIdAsync(${JSON.stringify(collectionId)});
if (!collection) throw new Error('Collection not found: ' + ${JSON.stringify(collectionId)});
const variable = figma.variables.createVariable(${JSON.stringify(name)}, collection, ${JSON.stringify(resolvedType)});
${description ? `variable.description = ${JSON.stringify(description)};` : ""}
const values = ${JSON.stringify(valuesByMode ?? {})};
for (const modeId of Object.keys(values)) variable.setValueForMode(modeId, motionValue(variable.resolvedType, values[modeId]));
return { id: variable.id, name: variable.name, resolvedType: variable.resolvedType, valuesByMode: variable.valuesByMode, variableCollectionId: variable.variableCollectionId };`,
						10000,
					);
					if (!run.success)
						throw new Error(run.error || "Failed to create variable");
					result = { variable: run.result };
				} else {
					result = await connector.createVariable(
						name,
						collectionId,
						resolvedType,
						{
							description,
							valuesByMode,
						},
					);
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: `Variable "${name}" created successfully`,
								variable: result.variable,
								timestamp: Date.now(),
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to create variable");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								message: "Failed to create variable",
								hint: "Make sure the Desktop Bridge plugin is running and the collection ID is correct",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Create a new variable collection
	server.registerTool(
		"figma_create_variable_collection",
		{
			description:
				"Create an empty variable collection. To create a collection WITH variables and modes in one step, use figma_setup_design_tokens instead. Requires Desktop Bridge plugin.",
			inputSchema: z.object({
				name: z
					.string()
					.describe("Name for the new collection (e.g., 'Brand Colors')"),
				initialModeName: z
					.string()
					.optional()
					.describe(
						"Name for the initial mode (default mode is created automatically). Example: 'Light'",
					),
				additionalModes: z
					.array(z.string())
					.optional()
					.describe(
						"Additional mode names to create. Example: ['Dark', 'High Contrast']",
					),
			}),
		},
		async ({ name, initialModeName, additionalModes }) => {
			try {
				const connector = await getDesktopConnector();
				const result = await connector.createVariableCollection(name, {
					initialModeName,
					additionalModes,
				});

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: `Collection "${name}" created successfully`,
								collection: result.collection,
								timestamp: Date.now(),
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to create collection");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								message: "Failed to create variable collection",
								hint: "Make sure the Desktop Bridge plugin is running in Figma",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Delete a variable
	server.registerTool(
		"figma_delete_variable",
		{
			description:
				"Delete a Figma variable. WARNING: This is a destructive operation that cannot be undone (except with Figma's undo). Use figma_get_variables first to get variable IDs. Requires the Desktop Bridge plugin to be running.",
			inputSchema: z.object({
				variableId: z
					.string()
					.describe(
						"The variable ID to delete (e.g., 'VariableID:123:456'). Get this from figma_get_variables.",
					),
			}),
		},
		async ({ variableId }) => {
			try {
				const connector = await getDesktopConnector();
				const result = await connector.deleteVariable(variableId);

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: `Variable "${result.deleted.name}" deleted successfully`,
								deleted: result.deleted,
								timestamp: Date.now(),
								warning:
									"This action cannot be undone programmatically. Use Figma's Edit > Undo if needed.",
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to delete variable");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								message: "Failed to delete variable",
								hint: "Make sure the Desktop Bridge plugin is running and the variable ID is correct",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Delete a variable collection
	server.registerTool(
		"figma_delete_variable_collection",
		{
			description:
				"Delete a Figma variable collection and ALL its variables. WARNING: This is a destructive operation that deletes all variables in the collection and cannot be undone (except with Figma's undo). Requires the Desktop Bridge plugin to be running.",
			inputSchema: z.object({
				collectionId: z
					.string()
					.describe(
						"The collection ID to delete (e.g., 'VariableCollectionId:123:456'). Get this from figma_get_variables.",
					),
			}),
		},
		async ({ collectionId }, ctx) => {
			try {
				const connector = await getDesktopConnector();

				// The person confirms before a whole collection disappears (when the
				// client can show a form; otherwise behavior is unchanged). The answer
				// arrives on a re-run of this handler — possibly minutes later — so
				// nothing above writes, and the key is bound to the file + collection:
				// if the active file changed meanwhile, the user is asked again.
				const info = await describeCollection(connector, collectionId);
				if (info === null) {
					return {
						content: [
							{
								type: "text" as const,
								text: JSON.stringify({
									error: `Collection ${collectionId} isn't a local collection in the file Figma Console is targeting. Nothing was deleted.`,
									hint: "Check the active file with figma_list_open_files (switch with figma_navigate, or pin it with lock: true), and get collection IDs from figma_get_variables in that file.",
								}),
							},
						],
						isError: true,
					};
				}
				const n = info?.variableCount;
				const what = info
					? `In "${info.fileName}", delete the variable collection "${info.name}" (${n} variable${n === 1 ? "" : "s"}, ${info.modeCount} mode${info.modeCount === 1 ? "" : "s"})?`
					: `Delete the variable collection ${collectionId} in the active Figma file?`;
				const step = confirmStep(
					server,
					ctx,
					`confirm_delete_collection_${fingerprint(info?.fileKey, info?.fileName, collectionId, n)}`,
					{
						message: `${what} Every variable in it is deleted, and anything bound to them loses the binding. Only Figma's Undo can bring it back.`,
						fields: {
							confirm: {
								type: "boolean",
								title: info ? `Delete "${info.name}"` : "Delete this collection",
								default: false,
							},
						},
						required: ["confirm"],
					},
				);
				if (step.status === "ask") return step.result as any;
				if (step.status === "declined" || step.status === "cancelled") {
					return notConfirmedResult("the collection delete", step);
				}
				if (step.status === "accepted" && step.content.confirm !== true) {
					return notConfirmedResult("the collection delete", { status: "declined" });
				}

				const result = await connector.deleteVariableCollection(collectionId);

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: `Collection "${result?.deleted?.name ?? info?.name ?? collectionId}" and ${result?.deleted?.variableCount ?? n ?? "its"} variables deleted successfully`,
								deleted: result.deleted,
								timestamp: Date.now(),
								warning:
									"This action cannot be undone programmatically. Use Figma's Edit > Undo if needed.",
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to delete collection");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								message: "Failed to delete variable collection",
								hint: "Make sure the Desktop Bridge plugin is running and the collection ID is correct",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Rename a variable
	server.registerTool(
		"figma_rename_variable",
		{
			description:
				"Rename an existing Figma variable. This updates the variable's name while preserving all its values and settings. Requires the Desktop Bridge plugin to be running.",
			inputSchema: z.object({
				variableId: z
					.string()
					.describe(
						"The variable ID to rename (e.g., 'VariableID:123:456'). Get this from figma_get_variables.",
					),
				newName: z
					.string()
					.describe(
						"The new name for the variable. Can include slashes for grouping (e.g., 'colors/primary/background').",
					),
			}),
		},
		async ({ variableId, newName }) => {
			try {
				const connector = await getDesktopConnector();
				const result = await connector.renameVariable(variableId, newName);

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: `Variable renamed from "${result.oldName}" to "${result.variable.name}"`,
								oldName: result.oldName,
								variable: result.variable,
								timestamp: Date.now(),
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to rename variable");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								message: "Failed to rename variable",
								hint: "Make sure the Desktop Bridge plugin is running and the variable ID is correct",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Add a mode to a collection
	server.registerTool(
		"figma_add_mode",
		{
			description:
				"Add a new mode to an existing Figma variable collection. Modes allow variables to have different values for different contexts (e.g., Light/Dark themes, device sizes). Requires the Desktop Bridge plugin to be running.",
			inputSchema: z.object({
				collectionId: z
					.string()
					.describe(
						"The collection ID to add the mode to (e.g., 'VariableCollectionId:123:456'). Get this from figma_get_variables.",
					),
				modeName: z
					.string()
					.describe(
						"The name for the new mode (e.g., 'Dark', 'Mobile', 'High Contrast').",
					),
			}),
		},
		async ({ collectionId, modeName }) => {
			try {
				const connector = await getDesktopConnector();
				const result = await connector.addMode(collectionId, modeName);

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: `Mode "${modeName}" added to collection "${result.collection.name}"`,
								newMode: result.newMode,
								collection: result.collection,
								timestamp: Date.now(),
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to add mode");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								message: "Failed to add mode to collection",
								hint: "Make sure the Desktop Bridge plugin is running, the collection ID is correct, and you haven't exceeded Figma's mode limit",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Rename a mode in a collection
	server.registerTool(
		"figma_rename_mode",
		{
			description:
				"Rename an existing mode in a Figma variable collection. Requires the Desktop Bridge plugin to be running.",
			inputSchema: z.object({
				collectionId: z
					.string()
					.describe(
						"The collection ID containing the mode (e.g., 'VariableCollectionId:123:456'). Get this from figma_get_variables.",
					),
				modeId: z
					.string()
					.describe(
						"The mode ID to rename (e.g., '123:0'). Get this from the collection's modes array in figma_get_variables.",
					),
				newName: z
					.string()
					.describe(
						"The new name for the mode (e.g., 'Dark Theme', 'Tablet').",
					),
			}),
		},
		async ({ collectionId, modeId, newName }) => {
			try {
				const connector = await getDesktopConnector();
				const result = await connector.renameMode(
					collectionId,
					modeId,
					newName,
				);

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: `Mode renamed from "${result.oldName}" to "${newName}"`,
								oldName: result.oldName,
								collection: result.collection,
								timestamp: Date.now(),
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to rename mode");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								message: "Failed to rename mode",
								hint: "Make sure the Desktop Bridge plugin is running, the collection ID and mode ID are correct",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// ============================================================================
	// BATCH OPERATIONS (Performance-Optimized)
	// ============================================================================
	// Execute multiple variable operations in a single roundtrip,
	// reducing per-operation overhead from ~60-170ms to near-zero.
	// Use these instead of calling individual tools repeatedly.

	// Tool: Batch create variables
	server.registerTool(
		"figma_batch_create_variables",
		{
			description:
				"Create multiple variables in one operation. Use instead of calling figma_create_variable repeatedly — up to 50x faster for bulk operations. Get collection IDs from figma_get_variables first. Requires Desktop Bridge plugin.",
			inputSchema: z.object({
				collectionId: z
					.string()
					.describe(
						"Collection ID to create all variables in (e.g., 'VariableCollectionId:123:456')",
					),
				variables: z
					.array(
						z.object({
							name: z.string().describe("Variable name (e.g., 'primary-blue')"),
							resolvedType: z
								.enum([
									"COLOR",
									"FLOAT",
									"STRING",
									"BOOLEAN",
									"TIMING",
									"EASING",
								])
								.describe(`Variable type. ${MOTION_VALUE_DOC}`),
							description: z
								.string()
								.optional()
								.describe("Optional description"),
							valuesByMode: z
								.record(
									z.string(),
									z.union([z.string(), z.number(), z.boolean()]),
								)
								.optional()
								.describe(
									"Values by mode ID. For COLOR: hex like '#FF0000'. To alias another variable, pass its ID (e.g. 'VariableID:1:23') as the value. Example: { '1:0': '#FF0000' }",
								),
						}),
					)
					.min(1)
					.max(100)
					.describe("Array of variables to create (1-100)"),
			}),
		},
		async ({ collectionId, variables }) => {
			try {
				const connector = await getDesktopConnector();

				const script = `
const results = [];
const collectionId = ${JSON.stringify(collectionId)};
const vars = ${JSON.stringify(variables)};

${MOTION_VALUE_JS}
function hexToRgba(hex) {
  hex = hex.replace('#', '');
  if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
  return {
    r: parseInt(hex.substring(0, 2), 16) / 255,
    g: parseInt(hex.substring(2, 4), 16) / 255,
    b: parseInt(hex.substring(4, 6), 16) / 255,
    a: hex.length === 8 ? parseInt(hex.substring(6, 8), 16) / 255 : 1
  };
}

const collection = await figma.variables.getVariableCollectionByIdAsync(collectionId);
if (!collection) return { created: 0, failed: vars.length, results: vars.map(v => ({ success: false, name: v.name, error: 'Collection not found: ' + collectionId })) };

for (const v of vars) {
  try {
    const variable = figma.variables.createVariable(v.name, collection, v.resolvedType);
    if (v.description) variable.description = v.description;
    if (v.valuesByMode) {
      for (const [modeId, value] of Object.entries(v.valuesByMode)) {
        const processed = typeof value === 'string' && value.startsWith('VariableID:')
          ? { type: 'VARIABLE_ALIAS', id: value }
          : v.resolvedType === 'COLOR' && typeof value === 'string' ? hexToRgba(value) : motionValue(v.resolvedType, value);
        variable.setValueForMode(modeId, processed);
      }
    }
    results.push({ success: true, name: v.name, id: variable.id });
  } catch (err) {
    results.push({ success: false, name: v.name, error: String(err) });
  }
}

return {
  created: results.filter(r => r.success).length,
  failed: results.filter(r => !r.success).length,
  results
};`;

				const timeout = Math.max(5000, variables.length * 200);
				const result = await connector.executeCodeViaUI(
					script,
					Math.min(timeout, 30000),
				);

				if (result.error) {
					return {
						content: [
							{
								type: "text" as const,
								text: JSON.stringify({
									error: result.error,
									message: "Batch create failed during execution",
									hint: "Check that the collection ID is valid and the Desktop Bridge plugin is running",
								}),
							},
						],
						isError: true,
					};
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: `Batch created ${result.result?.created ?? 0} variables (${result.result?.failed ?? 0} failed)`,
								...result.result,
								timestamp: Date.now(),
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to batch create variables");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								message: "Failed to batch create variables",
								hint: "Make sure the Desktop Bridge plugin is running and the collection ID is correct",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Batch update variables
	server.registerTool(
		"figma_batch_update_variables",
		{
			description:
				"Update multiple variable values in one operation. Use instead of calling figma_update_variable repeatedly — up to 50x faster for bulk updates. Get variable/mode IDs from figma_get_variables first. Requires Desktop Bridge plugin.",
			inputSchema: z.object({
				updates: z
					.array(
						z.object({
							variableId: z
								.string()
								.describe("Variable ID (e.g., 'VariableID:123:456')"),
							modeId: z.string().describe("Mode ID (e.g., '1:0')"),
							value: z
								.union([z.string(), z.number(), z.boolean()])
								.describe(
									"New value. COLOR: hex like '#FF0000'. FLOAT: number. STRING: text. BOOLEAN: true/false.",
								),
						}),
					)
					.min(1)
					.max(100)
					.describe("Array of updates to apply (1-100)"),
			}),
		},
		async ({ updates }) => {
			try {
				const connector = await getDesktopConnector();

				const script = `
const results = [];
const updates = ${JSON.stringify(updates)};

${MOTION_VALUE_JS}
function hexToRgba(hex) {
  hex = hex.replace('#', '');
  if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
  return {
    r: parseInt(hex.substring(0, 2), 16) / 255,
    g: parseInt(hex.substring(2, 4), 16) / 255,
    b: parseInt(hex.substring(4, 6), 16) / 255,
    a: hex.length === 8 ? parseInt(hex.substring(6, 8), 16) / 255 : 1
  };
}

for (const u of updates) {
  try {
    const variable = await figma.variables.getVariableByIdAsync(u.variableId);
    if (!variable) throw new Error('Variable not found: ' + u.variableId);
    const isColor = variable.resolvedType === 'COLOR';
    const processed = isColor && typeof u.value === 'string' ? hexToRgba(u.value) : motionValue(variable.resolvedType, u.value);
    variable.setValueForMode(u.modeId, processed);
    results.push({ success: true, variableId: u.variableId, name: variable.name });
  } catch (err) {
    results.push({ success: false, variableId: u.variableId, error: String(err) });
  }
}

return {
  updated: results.filter(r => r.success).length,
  failed: results.filter(r => !r.success).length,
  results
};`;

				const timeout = Math.max(5000, updates.length * 150);
				const result = await connector.executeCodeViaUI(
					script,
					Math.min(timeout, 30000),
				);

				if (result.error) {
					return {
						content: [
							{
								type: "text" as const,
								text: JSON.stringify({
									error: result.error,
									message: "Batch update failed during execution",
									hint: "Check that variable IDs and mode IDs are valid",
								}),
							},
						],
						isError: true,
					};
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: `Batch updated ${result.result?.updated ?? 0} variables (${result.result?.failed ?? 0} failed)`,
								...result.result,
								timestamp: Date.now(),
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to batch update variables");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								message: "Failed to batch update variables",
								hint: "Make sure the Desktop Bridge plugin is running and variable/mode IDs are correct",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Setup design tokens (collection + modes + variables atomically)
	server.registerTool(
		"figma_setup_design_tokens",
		{
			description:
				"Create a complete design token structure in one operation: collection, modes, and all variables. Ideal for importing CSS custom properties or design tokens into Figma. Values may be literals OR DTCG-style brace references ('{color.blue.600}', or set-qualified '{primitives.color.blue.600}') that resolve to variable ALIASES — first against variables created in this same call, then against existing local variables. Unresolvable references skip that value with a per-item warning (the rest of the batch still applies), so semantic collections referencing primitives no longer need raw figma_execute. Requires Desktop Bridge plugin.",
			inputSchema: z.object({
				collectionName: z
					.string()
					.describe("Name for the token collection (e.g., 'Brand Tokens')"),
				modes: z
					.array(z.string())
					.min(1)
					.max(4)
					.describe(
						"Mode names (first becomes default). Example: ['Light', 'Dark']",
					),
				tokens: z
					.array(
						z.object({
							name: z.string().describe("Token name (e.g., 'color/primary')"),
							resolvedType: z
								.enum([
									"COLOR",
									"FLOAT",
									"STRING",
									"BOOLEAN",
									"TIMING",
									"EASING",
								])
								.describe(`Token type. ${MOTION_VALUE_DOC}`),
							description: z
								.string()
								.optional()
								.describe("Optional description"),
							values: z
								.record(
									z.string(),
									z.union([z.string(), z.number(), z.boolean()]),
								)
								.describe(
									"Values keyed by mode NAME (not ID). Example: { 'Light': '#FFFFFF', 'Dark': '#000000' }. A string value wrapped in braces is an ALIAS reference resolved to another variable: '{color.blue.600}' matches variable name 'color/blue/600' — first among variables created in THIS call, then existing local variables (exact match, then case-insensitive). Set-qualified references ('{primitives.color.blue.600}') strip the leading collection name. Unresolvable references skip that value and surface in the response's warnings[]. A name that exists in several collections resolves to the first of them, and warnings[] names each with the reference that selects it.",
								),
						}),
					)
					.min(1)
					.max(100)
					.describe("Token definitions (1-100)"),
			}),
		},
		async ({ collectionName, modes, tokens }) => {
			try {
				const connector = await getDesktopConnector();

				const script = `
const collectionName = ${JSON.stringify(collectionName)};
const modeNames = ${JSON.stringify(modes)};
const tokenDefs = ${JSON.stringify(tokens)};

${MOTION_VALUE_JS}
function hexToRgba(hex) {
  hex = hex.replace('#', '');
  if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
  return {
    r: parseInt(hex.substring(0, 2), 16) / 255,
    g: parseInt(hex.substring(2, 4), 16) / 255,
    b: parseInt(hex.substring(4, 6), 16) / 255,
    a: hex.length === 8 ? parseInt(hex.substring(6, 8), 16) / 255 : 1
  };
}

// Step 1: Create collection
const collection = figma.variables.createVariableCollection(collectionName);
const modeMap = {};

// Step 2: Set up modes - first mode uses the default mode that was auto-created
const defaultModeId = collection.modes[0].modeId;
collection.renameMode(defaultModeId, modeNames[0]);
modeMap[modeNames[0]] = defaultModeId;

for (let i = 1; i < modeNames.length; i++) {
  const newModeId = collection.addMode(modeNames[i]);
  modeMap[modeNames[i]] = newModeId;
}

// Step 3: Create all variables FIRST (values apply in a second pass so
// brace-reference values can alias variables created later in this call).
const results = [];
const warnings = [];
const resultByName = {};       // ONE results entry per token name — value-phase
                               // problems attach to it as valueErrors instead of
                               // pushing extra entries (which inflated created+failed
                               // past the token count).
const createdByName = {};      // exact name -> variable (this call)
const createdByLower = {};     // lowercased name -> variable (this call)
const createdDefs = [];        // { def, variable } for the value pass
for (const t of tokenDefs) {
  try {
    const variable = figma.variables.createVariable(t.name, collection, t.resolvedType);
    if (t.description) variable.description = t.description;
    createdByName[t.name] = variable;
    createdByLower[t.name.toLowerCase()] = variable;
    createdDefs.push({ def: t, variable: variable });
    const entry = { success: true, name: t.name, id: variable.id };
    resultByName[t.name] = entry;
    results.push(entry);
  } catch (err) {
    results.push({ success: false, name: t.name, error: String(err) });
  }
}

// Reference resolution: '{color.blue.600}' -> variable named 'color/blue/600'.
// Priority: created-in-this-call (exact, then case-insensitive; optionally
// set-qualified by THIS collection's name), then existing local variables
// (exact, then case-insensitive; optionally set-qualified by an existing
// collection's name).
function isReference(value) {
  return typeof value === 'string' && /^\\{[^{}]+\\}$/.test(value.trim());
}
let existingVars = null;
let existingCollections = null;
async function ensureExistingLoaded() {
  if (existingVars === null) {
    existingVars = await figma.variables.getLocalVariablesAsync();
    existingCollections = await figma.variables.getLocalVariableCollectionsAsync();
  }
}
function findCreated(name) {
  return createdByName[name] || createdByLower[name.toLowerCase()] || null;
}
async function resolveReference(raw) {
  const inner = raw.trim().slice(1, -1);
  const segments = inner.split('.').filter(function (s) { return s.length > 0; });
  if (segments.length === 0) return null;
  const fullName = segments.join('/');

  // 1. Variables created in THIS call.
  let match = findCreated(fullName);
  if (match) return match;
  if (segments.length > 1 && segments[0].toLowerCase() === collectionName.toLowerCase()) {
    match = findCreated(segments.slice(1).join('/'));
    if (match) return match;
  }

  // 2. Existing local variables: exact name, then ignoring case. One name can
  // exist in several collections. The first is taken, as documented, and the
  // caller is told which that was and how to name each of the others: it used
  // to be taken silently, so the alias could sit on the wrong collection's
  // variable with nothing to show for it.
  await ensureExistingLoaded();
  let hits = existingVars.filter(function (v) { return v.name === fullName; });
  if (hits.length === 0) {
    const lowerName = fullName.toLowerCase();
    hits = existingVars.filter(function (v) { return v.name.toLowerCase() === lowerName; });
  }
  // 2b. Set-qualified: first segment names an existing collection.
  if (hits.length === 0 && segments.length > 1) {
    const restName = segments.slice(1).join('/');
    const restLower = restName.toLowerCase();
    const setLower = segments[0].toLowerCase();
    for (const c of existingCollections) {
      if (c.name.toLowerCase() !== setLower) continue;
      let m = existingVars.filter(function (v) { return v.variableCollectionId === c.id && v.name === restName; });
      if (m.length === 0) m = existingVars.filter(function (v) { return v.variableCollectionId === c.id && v.name.toLowerCase() === restLower; });
      hits = hits.concat(m);
    }
  }
  if (hits.length > 1) noteSeveral(raw.trim(), hits);
  return hits.length > 0 ? hits[0] : null;
}
// The reference that selects exactly this variable: the collection first, or
// the variable's id where that form cannot name it (two collections with one
// name, a "." in the collection's name, or a variable that is itself named
// "Collection/name").
function selectingForm(v) {
  let collection = null;
  for (const c of existingCollections) if (c.id === v.variableCollectionId) collection = c;
  if (!collection || !collection.name || /[.{}]/.test(collection.name)) return v.id;
  const lower = collection.name.toLowerCase();
  if (existingCollections.filter(function (c) { return c.name.toLowerCase() === lower; }).length !== 1) return v.id;
  const qualified = collection.name + '/' + v.name;
  const shadowed = findCreated(qualified) || (lower === collectionName.toLowerCase() && findCreated(v.name))
    || existingVars.some(function (x) { return x.name.toLowerCase() === qualified.toLowerCase(); });
  return shadowed ? v.id : '{' + collection.name + '.' + v.name.split('/').join('.') + '}';
}
const severalByReference = {};
function noteSeveral(reference, hits) {
  if (severalByReference[reference]) return;
  severalByReference[reference] = true;
  const others = hits.slice(1, 6).map(selectingForm);
  warnings.push('Reference ' + reference + ' matches ' + hits.length + ' variables. The alias points at the first, ' + selectingForm(hits[0])
    + '. To point it at another, use ' + others.join(' or ') + (hits.length > 6 ? ' (' + (hits.length - 6) + ' more not listed)' : '') + ' as the value.');
}

// Step 4: Apply values — literals directly, brace references as aliases.
// Value-phase problems attach to the token's EXISTING results entry (as
// valueErrors) + warnings; they never add a second entry for the same name.
function noteValueProblem(name, message) {
  const entry = resultByName[name];
  if (entry) {
    entry.valueErrors = entry.valueErrors || [];
    entry.valueErrors.push(message);
  }
  warnings.push('Token "' + name + '": ' + message);
}
for (const entry of createdDefs) {
  const t = entry.def;
  const variable = entry.variable;
  for (const [modeName, value] of Object.entries(t.values)) {
    const modeId = modeMap[modeName];
    if (!modeId) { noteValueProblem(t.name, 'Unknown mode: ' + modeName + ' — value skipped.'); continue; }
    try {
      if (isReference(value)) {
        const target = await resolveReference(value);
        if (!target) {
          warnings.push('Unresolvable reference ' + value + ' for token "' + t.name + '" (mode "' + modeName + '") — no matching variable in this call or the local file. Value skipped.');
          continue;
        }
        variable.setValueForMode(modeId, figma.variables.createVariableAlias(target));
      } else {
        const processed = typeof value === 'string' && value.startsWith('VariableID:')
          ? { type: 'VARIABLE_ALIAS', id: value }
          : t.resolvedType === 'COLOR' && typeof value === 'string' ? hexToRgba(value) : motionValue(t.resolvedType, value);
        variable.setValueForMode(modeId, processed);
      }
    } catch (err) {
      noteValueProblem(t.name, 'mode "' + modeName + '": ' + String(err));
    }
  }
}

return {
  collectionId: collection.id,
  collectionName: collectionName,
  modes: modeMap,
  created: results.filter(r => r.success).length,
  failed: results.filter(r => !r.success).length,
  results,
  warnings
};`;

				const timeout = Math.max(
					10000,
					tokens.length * 200 + modes.length * 500,
				);
				const result = await connector.executeCodeViaUI(
					script,
					Math.min(timeout, 30000),
				);

				if (result.error) {
					return {
						content: [
							{
								type: "text" as const,
								text: JSON.stringify({
									error: result.error,
									message: "Design token setup failed during execution",
									hint: "Check the token definitions and ensure the Desktop Bridge plugin is running",
								}),
							},
						],
						isError: true,
					};
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: `Created collection "${collectionName}" with ${modes.length} mode(s) and ${result.result?.created ?? 0} tokens`,
								...result.result,
								timestamp: Date.now(),
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to setup design tokens");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								message: "Failed to setup design tokens",
								hint: "Make sure the Desktop Bridge plugin is running in Figma",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// ============================================================================
	// COMPONENT INSTANTIATION & PROPERTY TOOLS
	// ============================================================================

	// Tool: Instantiate Component
	server.registerTool(
		"figma_instantiate_component",
		{
			description: "Place an instance of a component. Pass BOTH componentKey and nodeId from a search or resolve result from this session (node IDs go stale between sessions); unpublished components need nodeId. Pass parentId (a page, section or frame): without it the instance lands on the page open in Figma, which may not be the one you're working on. Screenshot afterwards to check placement.",
			inputSchema: z.object({
				componentKey: z
					.string()
					.optional()
					.describe(
						"Component (or variant) key from search/resolve.",
					),
				nodeId: z
					.string()
					.optional()
					.describe(
						"Component node ID from search/resolve (pass with componentKey).",
					),
				variant: z
					.record(z.string(), z.string())
					.optional()
					.describe(
						"Variant values, e.g. { Size: 'Large' }.",
					),
				overrides: z
					.record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
					.optional()
					.describe(
						"Component property values, e.g. { Label: 'Save' }.",
					),
				position: z
					.object({
						x: z.number(),
						y: z.number(),
					})
					.optional()
					.describe("Canvas position (default 0,0)."),
				parentId: z
					.string()
					.optional()
					.describe("Page, section or frame to place it in (default: the page open in Figma)."),
			}),
		},
		async ({
			componentKey,
			nodeId,
			variant,
			overrides,
			position,
			parentId,
		}) => {
			try {
				if (!componentKey && !nodeId) {
					throw new Error("Either componentKey or nodeId is required");
				}
				const connector = await getDesktopConnector();
				const result = await connector.instantiateComponent(
					componentKey || "",
					{
						nodeId,
						position,
						overrides,
						variant,
						parentId,
					},
				);

				if (!result.success) {
					throw new Error(result.error || "Failed to instantiate component");
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message:
									result.warnings && result.warnings.length
										? "Component instantiated, but some overrides did not apply (see warnings)"
										: "Component instantiated successfully",
								instance: result.instance,
								...(result.warnings && result.warnings.length
									? { warnings: result.warnings }
									: {}),
								timestamp: Date.now(),
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to instantiate component");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								message: "Failed to instantiate component",
								hint: "Make sure the component key is correct and the Desktop Bridge plugin is running",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// ============================================================================
	// Component Property Management Tools
	// ============================================================================

	// Tool: Set Node Description
	server.registerTool(
		"figma_set_description",
		{
			description:
				"Set the description text on a component, component set, or style. Descriptions appear in Dev Mode and help document design intent. Supports plain text and markdown formatting.",
			inputSchema: z.object({
				nodeId: z
					.string()
					.describe(
						"The node ID of the component or style to update (e.g., '123:456')",
					),
				description: z.string().describe("The plain text description to set"),
				descriptionMarkdown: z
					.string()
					.optional()
					.describe("Optional rich text description using markdown formatting"),
			}),
		},
		async ({ nodeId, description, descriptionMarkdown }) => {
			try {
				const connector = await getDesktopConnector();
				const result = await connector.setNodeDescription(
					nodeId,
					description,
					descriptionMarkdown,
				);

				if (!result.success) {
					throw new Error(result.error || "Failed to set description");
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: "Description set successfully",
								node: result.node,
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to set description");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								hint: "Make sure the node supports descriptions (components, component sets, styles)",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Add Component Property
	server.registerTool(
		"figma_add_component_property",
		{
			description:
				"Add a new component property to a component or component set. Properties enable dynamic content and behavior in component instances. Supported types: BOOLEAN (toggle), TEXT (string), INSTANCE_SWAP (component swap), VARIANT (variant selection), SLOT (freeform slot — prefer figma_create_slot for new slots).",
			inputSchema: z.object({
				nodeId: z.string().describe("The component or component set node ID"),
				propertyName: z
					.string()
					.describe(
						"Name for the new property (e.g., 'Show Icon', 'Button Label', 'Content')",
					),
				type: z
					.enum(["BOOLEAN", "TEXT", "INSTANCE_SWAP", "VARIANT", "SLOT"])
					.describe(
						"Property type: BOOLEAN for toggles, TEXT for strings, INSTANCE_SWAP for component swaps, VARIANT for variant selection, SLOT for freeform slot areas",
					),
				defaultValue: z
					.union([z.string(), z.number(), z.boolean()])
					.optional()
					.describe(
						"Default value. Required for TEXT (string), INSTANCE_SWAP (component id), and VARIANT (a non-empty variant option name — Figma rejects empty). Optional for BOOLEAN (defaults false). Omit for SLOT.",
					),
				description: z
					.string()
					.optional()
					.describe("Property description (SLOT properties only)"),
				preferredValues: z
					.array(
						z.object({
							type: z.enum(["COMPONENT", "COMPONENT_SET"]),
							key: z.string(),
						}),
					)
					.optional()
					.describe("Preferred components (INSTANCE_SWAP and SLOT only)"),
			}),
		},
		async ({
			nodeId,
			propertyName,
			type,
			defaultValue,
			description,
			preferredValues,
		}) => {
			try {
				const connector = await getDesktopConnector();
				const options: Record<string, unknown> = {};
				if (description) options.description = description;
				if (preferredValues) options.preferredValues = preferredValues;

				// SLOT is the only type that takes no default. VARIANT requires a
				// non-empty default (Figma rejects ''), and TEXT/INSTANCE_SWAP fail
				// deep in the plugin with opaque errors when the default is missing —
				// validate here so the caller gets an actionable message.
				if (
					(type === "TEXT" || type === "INSTANCE_SWAP" || type === "VARIANT") &&
					(defaultValue === undefined || defaultValue === "")
				) {
					throw new Error(
						`defaultValue is required for ${type} properties` +
							(type === "INSTANCE_SWAP"
								? " (a component id)"
								: type === "VARIANT"
									? " (a non-empty variant option name)"
									: ""),
					);
				}
				const resolvedDefault =
					type === "SLOT"
						? ""
						: (defaultValue ?? (type === "BOOLEAN" ? false : ""));

				const result = await connector.addComponentProperty(
					nodeId,
					propertyName,
					type,
					resolvedDefault,
					Object.keys(options).length > 0 ? options : undefined,
				);

				if (!result.success) {
					throw new Error(result.error || "Failed to add property");
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: "Component property added",
								propertyName: result.propertyName,
								hint: "The property name includes a unique suffix (e.g., 'Show Icon#123:456'). Use the full name for editing/deleting.",
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to add component property");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								hint: "Cannot add properties to variant components. Add to the parent component set instead.",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Edit Component Property
	server.registerTool(
		"figma_edit_component_property",
		{
			description:
				"Edit an existing component property. Can change the name, default value, or preferred values (for INSTANCE_SWAP). Use the full property name including the unique suffix.",
			inputSchema: z.object({
				nodeId: z.string().describe("The component or component set node ID"),
				propertyName: z
					.string()
					.describe(
						"The full property name with suffix (e.g., 'Show Icon#123:456')",
					),
				newValue: z
					.object({
						name: z.string().optional().describe("New name for the property"),
						defaultValue: z
							.union([z.string(), z.number(), z.boolean()])
							.optional()
							.describe("New default value"),
						preferredValues: z
							.array(
								z.object({
									type: z
										.enum(["COMPONENT", "COMPONENT_SET"])
										.describe("Type of preferred value"),
									key: z.string().describe("Component or component set key"),
								}),
							)
							.optional()
							.describe("Preferred values (INSTANCE_SWAP only)"),
					})
					.describe("Object with the values to update"),
			}),
		},
		async ({ nodeId, propertyName, newValue }) => {
			try {
				const connector = await getDesktopConnector();
				const result = await connector.editComponentProperty(
					nodeId,
					propertyName,
					newValue,
				);

				if (!result.success) {
					throw new Error(result.error || "Failed to edit property");
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: "Component property updated",
								propertyName: result.propertyName,
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to edit component property");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Delete Component Property
	server.registerTool(
		"figma_delete_component_property",
		{
			description:
				"Delete a component property. Works with BOOLEAN, TEXT, INSTANCE_SWAP, and SLOT properties (not VARIANT). This is a destructive operation.",
			inputSchema: z.object({
				nodeId: z.string().describe("The component or component set node ID"),
				propertyName: z
					.string()
					.describe(
						"The full property name with suffix (e.g., 'Show Icon#123:456')",
					),
			}),
		},
		async ({ nodeId, propertyName }) => {
			try {
				const connector = await getDesktopConnector();
				const result = await connector.deleteComponentProperty(
					nodeId,
					propertyName,
				);

				if (!result.success) {
					throw new Error(result.error || "Failed to delete property");
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: "Component property deleted",
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to delete component property");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								hint: "Cannot delete VARIANT properties. BOOLEAN, TEXT, INSTANCE_SWAP, and SLOT can be deleted.",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// ============================================================================
	// Node Manipulation Tools
	// ============================================================================

	// Tool: Resize Node
	server.registerTool(
		"figma_resize_node",
		{
			description:
				"Resize a node to specific dimensions. By default respects child constraints; use withConstraints=false to ignore them. In auto layout, a width or height set to Hug or Fill is not resized: the call fails and changes nothing, because resizing would switch that axis to Fixed. Pass allowSizingChange=true to switch it to Fixed on purpose. For Hug/Fill/Fixed sizing itself, use figma_set_layout.",
			inputSchema: z.object({
				nodeId: z.string().describe("The node ID to resize"),
				width: z.number().describe("New width in pixels"),
				height: z.number().describe("New height in pixels"),
				withConstraints: z
					.boolean()
					.optional()
					.default(true)
					.describe(
						"Whether to apply child constraints during resize (default: true)",
					),
				allowSizingChange: z
					.boolean()
					.optional()
					.default(false)
					.describe(
						"Switch a Hug or Fill axis to Fixed so the new size applies (default: false, which refuses instead)",
					),
			}),
		},
		async ({ nodeId, width, height, withConstraints, allowSizingChange }) => {
			try {
				const connector = await getDesktopConnector();
				const result = await connector.resizeNode(
					nodeId,
					width,
					height,
					withConstraints,
					allowSizingChange,
				);

				if (!result.success) {
					throw new Error(result.error || "Failed to resize node");
				}

				// Report what the node is, not what was asked: an older plugin (or a
				// min/max size) can leave it at a different size than requested.
				const round = (n: number) => Math.round(n * 100) / 100;
				const node = result.node ?? {};
				const actualW = typeof node.width === "number" ? node.width : width;
				const actualH = typeof node.height === "number" ? node.height : height;
				const response: Record<string, unknown> = {
					success: true,
					message: `Node resized to ${round(actualW)}x${round(actualH)}`,
					node: result.node,
				};
				if (Array.isArray(result.sizingChanged) && result.sizingChanged.length) {
					response.sizingChanged = result.sizingChanged;
				}
				if (Math.abs(actualW - width) > 0.5 || Math.abs(actualH - height) > 0.5) {
					response.warning = `Requested ${round(width)}x${round(height)}, but the node is ${round(actualW)}x${round(actualH)}. An axis set to Hug or Fill, or a min/max size, kept it from changing. Re-import the Desktop Bridge plugin if this version doesn't refuse Hug/Fill resizes.`;
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify(response),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to resize node");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Move Node
	server.registerTool(
		"figma_move_node",
		{
			description: "Move a node to a new position within its parent.",
			inputSchema: z.object({
				nodeId: z.string().describe("The node ID to move"),
				x: z.number().describe("New X position"),
				y: z.number().describe("New Y position"),
			}),
		},
		async ({ nodeId, x, y }) => {
			try {
				const connector = await getDesktopConnector();
				const result = await connector.moveNode(nodeId, x, y);

				if (!result.success) {
					throw new Error(result.error || "Failed to move node");
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: `Node moved to (${x}, ${y})`,
								node: result.node,
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to move node");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Set Node Fills
	server.registerTool(
		"figma_set_fills",
		{
			description:
				"Set the fill colors on a node. Accepts hex or CSS colors, including oklch() and color(display-p3 …). To bind a fill to a design token / color variable, pass that fill's variableId — the variable drives the color and this works on any Figma plan via the bridge (no raw figma_execute needed).",
			inputSchema: z.object({
				nodeId: z.string().describe("The node ID to modify"),
				fills: z
					.array(
						z.object({
							type: z
								.literal("SOLID")
								.describe("Fill type (currently only SOLID supported)"),
							color: z
								.string()
								.optional()
								.describe(
									`${CSS_COLOR_DOC} Optional when variableId is provided.`,
								),
							opacity: z
								.number()
								.optional()
								.describe("Opacity 0-1 (default: 1)"),
							variableId: z
								.string()
								.optional()
								.describe(
									"Bind this fill's color to a Figma variable by id (e.g. 'VariableID:1:23' from figma_get_variables). When set, the variable drives the color. Import library variables first via figma_import_library_variable.",
								),
						}),
					)
					.describe("Array of fill objects"),
			}),
		},
		async ({ nodeId, fills }) => {
			try {
				const connector = await getDesktopConnector();
				if (
					fills.some(
						(f) => f.color !== undefined && !HEX_COLOR_RE.test(f.color.trim()),
					)
				) {
					return await setCssPaints(
						connector,
						{ nodeId, target: "fills", paints: fills },
						"Fills updated",
					);
				}
				const result = await connector.setNodeFills(nodeId, fills);

				if (!result.success) {
					throw new Error(result.error || "Failed to set fills");
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: "Fills updated",
								node: result.node,
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to set fills");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Set Image Fill on nodes
	server.registerTool(
		"figma_set_image_fill",
		{
			description:
				"Set an image fill on one or more Figma nodes. The imageData parameter accepts a base64-encoded " +
				"image string (JPEG/PNG). The image is decoded in the browser bridge and passed " +
				"as raw bytes to the Figma plugin. Requires Desktop Bridge plugin.",
			inputSchema: z.object({
				nodeIds: z
					.array(z.string())
					.describe("Array of node IDs to apply the image fill to"),
				imageData: z.string().describe("Base64-encoded image data (JPEG/PNG)"),
				scaleMode: z
					.enum(["FILL", "FIT", "CROP", "TILE"])
					.optional()
					.describe("How the image fills the node (default: FILL)"),
			}),
		},
		async ({ nodeIds, imageData, scaleMode }) => {
			try {
				const connector = await getDesktopConnector();
				const result = await connector.setImageFill(
					nodeIds,
					imageData,
					scaleMode || "FILL",
				);

				if (!result.success) {
					throw new Error(result.error || "Failed to set image fill");
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: `Image fill applied to ${result.updatedCount || 0} node(s)`,
								imageHash: result.imageHash,
								nodes: result.nodes,
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to set image fill");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Set Node Strokes
	server.registerTool(
		"figma_set_strokes",
		{
			description:
				"Set the stroke (border) on a node. Accepts hex or CSS colors (including oklch() and color(display-p3 …)) and an optional stroke weight. To bind a stroke to a design token / color variable, pass that stroke's variableId — works on any Figma plan via the bridge.",
			inputSchema: z.object({
				nodeId: z.string().describe("The node ID to modify"),
				strokes: z
					.array(
						z.object({
							type: z.literal("SOLID").describe("Stroke type"),
							color: z
								.string()
								.optional()
								.describe(
									`${CSS_COLOR_DOC} Optional when variableId is provided.`,
								),
							opacity: z.number().optional().describe("Opacity 0-1"),
							variableId: z
								.string()
								.optional()
								.describe(
									"Bind this stroke's color to a Figma variable by id (e.g. 'VariableID:1:23' from figma_get_variables). When set, the variable drives the color.",
								),
						}),
					)
					.describe("Array of stroke objects"),
				strokeWeight: z
					.number()
					.optional()
					.describe("Stroke thickness in pixels"),
			}),
		},
		async ({ nodeId, strokes, strokeWeight }) => {
			try {
				const connector = await getDesktopConnector();
				if (
					strokes.some(
						(f) => f.color !== undefined && !HEX_COLOR_RE.test(f.color.trim()),
					)
				) {
					return await setCssPaints(
						connector,
						{ nodeId, target: "strokes", paints: strokes, strokeWeight },
						"Strokes updated",
					);
				}
				const result = await connector.setNodeStrokes(
					nodeId,
					strokes,
					strokeWeight,
				);

				if (!result.success) {
					throw new Error(result.error || "Failed to set strokes");
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: "Strokes updated",
								node: result.node,
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to set strokes");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Clone Node
	server.registerTool(
		"figma_clone_node",
		{
			description:
				"Duplicate a node. The copy goes right after the original in the same parent, at the same position, or into parentId (a page, section or frame) when given. It never lands on whatever page happens to be open.",
			inputSchema: z.object({
				nodeId: z.string().describe("The node ID to clone"),
				parentId: z
					.string()
					.optional()
					.describe("Page, section or frame to put the copy in (default: the original's parent)."),
			}),
		},
		async ({ nodeId, parentId }) => {
			try {
				const connector = await getDesktopConnector();
				// Run as a script, not the plugin's CLONE_NODE command: that one calls
				// node.clone() alone, which leaves the copy on figma.currentPage.
				const result = await connector.executeCodeViaUI(
					`const P = ${sandboxSafeJson(JSON.stringify({ nodeId, parentId: parentId ?? null }))};\n${CLONE_NODE_BODY}`,
					15000,
				);

				if (!result?.success) {
					throw new Error(result?.error || "Failed to clone node");
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: "Node cloned",
								clonedNode: result.result,
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to clone node");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Delete Node
	server.registerTool(
		"figma_delete_node",
		{
			description:
				"Delete a node from the canvas. WARNING: This is a destructive operation (can be undone with Figma's undo).",
			inputSchema: z.object({
				nodeId: z.string().describe("The node ID to delete"),
			}),
		},
		async ({ nodeId }) => {
			try {
				const connector = await getDesktopConnector();
				const result = await connector.deleteNode(nodeId);

				if (!result.success) {
					throw new Error(result.error || "Failed to delete node");
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: "Node deleted",
								deleted: result.deleted,
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to delete node");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Rename Node
	server.registerTool(
		"figma_rename_node",
		{
			description: "Rename a node in the layer panel.",
			inputSchema: z.object({
				nodeId: z.string().describe("The node ID to rename"),
				newName: z.string().describe("The new name for the node"),
			}),
		},
		async ({ nodeId, newName }) => {
			try {
				const connector = await getDesktopConnector();
				const result = await connector.renameNode(nodeId, newName);

				if (!result.success) {
					throw new Error(result.error || "Failed to rename node");
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: `Node renamed to "${newName}"`,
								node: result.node,
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to rename node");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Set Text Content
	server.registerTool(
		"figma_set_text",
		{
			description: "Set a text node's content and optionally its font size, family/style ('Semi Bold'; no-space forms are auto-corrected), wrap style (BALANCE, PRETTY) and variable-font axes. Leave out text to change only styling. Works on a text layer inside an instance too (its fonts are loaded first): use it when the component has no text property for that text, and figma_set_instance_properties when it has.",
			inputSchema: z.object({
				nodeId: z.string().describe("The text node ID"),
				text: z
					.string()
					.optional()
					.describe(
						"New text (omit to change only styling).",
					),
				fontSize: z.number().optional().describe("Optional font size to set"),
				fontFamily: z
					.string()
					.optional()
					.describe("Font family, e.g. 'Inter'."),
				fontStyle: z
					.string()
					.optional()
					.describe(
						"Font style, e.g. 'Semi Bold'.",
					),
				textWrapStyle: z
					.enum(["AUTO", "BALANCE", "PRETTY"])
					.optional()
					.describe(
						"AUTO, BALANCE (even lines) or PRETTY (no lone last word).",
					),
				fontVariations: z
					.record(z.string(), z.number())
					.optional()
					.describe(
						"Variable-font axes, e.g. {wght: 550}.",
					),
			}),
		},
		async ({
			nodeId,
			text,
			fontSize,
			fontFamily,
			fontStyle,
			textWrapStyle,
			fontVariations,
		}) => {
			try {
				const connector = await getDesktopConnector();
				const styleOnly = text === undefined;
				if (
					styleOnly &&
					fontSize === undefined &&
					!fontFamily &&
					!fontStyle &&
					!textWrapStyle &&
					!fontVariations
				) {
					throw new Error(
						"Nothing to change: pass text, or a font or wrap option",
					);
				}
				let node: unknown;
				if (!styleOnly) {
					// Variable-font axes are set by the follow-up script, so the
					// family and style go there too when fontVariations is given.
					const fontOpts = fontVariations
						? fontSize !== undefined
							? { fontSize }
							: undefined
						: fontSize || fontFamily || fontStyle
							? { fontSize, fontFamily, fontStyle }
							: undefined;
					const result = await connector.setTextContent(nodeId, text, fontOpts);
					if (!result.success) {
						throw new Error(result.error || "Failed to set text");
					}
					node = result.node;
				}
				let styling: Record<string, unknown> | undefined;
				if (styleOnly || textWrapStyle || fontVariations) {
					const payload = styleOnly
						? {
								nodeId,
								fontSize,
								fontFamily,
								fontStyle,
								textWrapStyle,
								fontVariations,
							}
						: {
								nodeId,
								textWrapStyle,
								fontVariations,
								...(fontVariations ? { fontFamily, fontStyle } : {}),
							};
					const res = await connector.executeCodeViaUI(
						`const P = ${JSON.stringify(payload)};\n${TEXT_STYLE_BODY}`,
						15000,
					);
					if (!res?.success)
						throw new Error(res?.error || "Failed to set text styling");
					styling = res.result;
					node = node ?? res.result.node;
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: styleOnly
									? "Text styling updated"
									: "Text content updated",
								node,
								...(styling
									? {
											fontName: styling.fontName,
											fontSize: styling.fontSize,
											textWrapStyle: styling.textWrapStyle,
										}
									: {}),
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to set text content");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Create Child Node
	server.registerTool(
		"figma_create_child",
		{
			description:
				"Create a new child node inside a parent container. Always place inside an existing Section or Frame — never on a bare page. If no suitable parent exists, create a Section first. Clean up any empty or orphaned nodes if the operation fails.",
			inputSchema: z.object({
				parentId: z.string().describe("The parent node ID"),
				nodeType: z
					.enum(["RECTANGLE", "ELLIPSE", "FRAME", "TEXT", "LINE"])
					.describe("Type of node to create"),
				properties: z
					.object({
						name: z.string().optional().describe("Name for the new node"),
						x: z.number().optional().describe("X position within parent"),
						y: z.number().optional().describe("Y position within parent"),
						width: z.number().optional().describe("Width (default: 100)"),
						height: z.number().optional().describe("Height (default: 100)"),
						fills: z
							.array(
								z.object({
									type: z.literal("SOLID"),
									color: z.string(),
								}),
							)
							.optional()
							.describe("Fill colors (hex strings)"),
						text: z
							.string()
							.optional()
							.describe("Text content (for TEXT nodes only)"),
					})
					.optional()
					.describe("Properties for the new node"),
			}),
		},
		async ({ parentId, nodeType, properties }) => {
			try {
				const connector = await getDesktopConnector();
				const result = await connector.createChildNode(
					parentId,
					nodeType,
					properties,
				);

				if (!result.success) {
					throw new Error(result.error || "Failed to create node");
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: `Created ${nodeType} node`,
								node: result.node,
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to create child node");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								hint: "Make sure the parent node supports children (frames, groups, etc.)",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// ============================================================================
	// Component Set Arrangement Tool
	// ============================================================================

	// Builds the in-place grid arrangement script. Shared by
	// figma_arrange_component_set and figma_create_component_set (autoArrange).
	const buildArrangeComponentSetCode = (
		componentSetId: string | null,
		componentSetName: string | null,
		options?: { gap?: number; cellPadding?: number; columnProperty?: string },
	): string => `
// ============================================================================
// COMPONENT SET ARRANGEMENT WITH PROPER LABELS AND CONTAINER
// Creates: White container frame -> Row labels (left) -> Column headers (top) -> Component set (center)
// Uses auto-layout for proper alignment of labels with grid cells
// NON-DESTRUCTIVE: variants are repositioned in place on the existing set, so
// the set's node ID is preserved and placed instances are unaffected.
// ============================================================================

// Configuration
const config = ${JSON.stringify(options || {})};
const gap = config.gap ?? 24;
const cellPadding = config.cellPadding ?? 20;
const columnProperty = config.columnProperty || null;

// Layout constants
const LABEL_FONT_SIZE = 12;
const LABEL_COLOR = { r: 0.4, g: 0.4, b: 0.4 };  // Gray text
const TITLE_FONT_SIZE = 24;
const TITLE_COLOR = { r: 0.1, g: 0.1, b: 0.1 };  // Dark text
const CONTAINER_PADDING = 40;
const LABEL_GAP = 16;  // Gap between labels and component set
const COLUMN_HEADER_HEIGHT = 32;

// Find the component set
let componentSet = null;
const csId = ${JSON.stringify(componentSetId || null)};
const csName = ${JSON.stringify(componentSetName || null)};

if (csId) {
	componentSet = await figma.getNodeByIdAsync(csId);
} else if (csName) {
	const allNodes = figma.currentPage.findAll(n => n.type === "COMPONENT_SET" && n.name === csName);
	componentSet = allNodes[0];
} else {
	const selection = figma.currentPage.selection;
	componentSet = selection.find(n => n.type === "COMPONENT_SET");
}

if (!componentSet || componentSet.type !== "COMPONENT_SET") {
	return { error: "Component set not found. Provide componentSetId, componentSetName, or select a component set." };
}

const page = figma.currentPage;
// Absolute page coordinates — the set may be nested inside a previous
// arrangement container, so relative x/y would be wrong for placement
const csAbsX = componentSet.absoluteTransform[0][2];
const csAbsY = componentSet.absoluteTransform[1][2];
const csOriginalName = componentSet.name;

// Get all variant components
const variants = componentSet.children.filter(n => n.type === "COMPONENT");
if (variants.length === 0) {
	return { error: "No variants found in component set" };
}

// Parse variant properties from names
const parseVariantName = (name) => {
	const props = {};
	const parts = name.split(", ");
	for (const part of parts) {
		const [key, value] = part.split("=");
		if (key && value) {
			props[key.trim()] = value.trim();
		}
	}
	return props;
};

// Collect all properties and their unique values (preserving order)
const propertyValues = {};
const propertyOrder = [];
for (const variant of variants) {
	const props = parseVariantName(variant.name);
	for (const [key, value] of Object.entries(props)) {
		if (!propertyValues[key]) {
			propertyValues[key] = new Set();
			propertyOrder.push(key);
		}
		propertyValues[key].add(value);
	}
}
for (const key of Object.keys(propertyValues)) {
	propertyValues[key] = Array.from(propertyValues[key]);
}

// Determine grid structure: columns = last property (usually State), rows = other properties
const columnProp = columnProperty || propertyOrder[propertyOrder.length - 1];
const columnValues = propertyValues[columnProp] || [];
const rowProps = propertyOrder.filter(p => p !== columnProp);

// Generate all row combinations
const generateRowCombinations = (props, values) => {
	if (props.length === 0) return [{}];
	if (props.length === 1) {
		return values[props[0]].map(v => ({ [props[0]]: v }));
	}
	const result = [];
	const firstProp = props[0];
	const restProps = props.slice(1);
	const restCombos = generateRowCombinations(restProps, values);
	for (const value of values[firstProp]) {
		for (const combo of restCombos) {
			result.push({ [firstProp]: value, ...combo });
		}
	}
	return result;
};
const rowCombinations = generateRowCombinations(rowProps, propertyValues);

const totalCols = columnValues.length;
const totalRows = rowCombinations.length;

// Calculate max variant dimensions
let maxVariantWidth = 0;
let maxVariantHeight = 0;
for (const v of variants) {
	if (v.width > maxVariantWidth) maxVariantWidth = v.width;
	if (v.height > maxVariantHeight) maxVariantHeight = v.height;
}

// Calculate cell dimensions (each cell in the grid)
const cellWidth = Math.ceil(maxVariantWidth + cellPadding);
const cellHeight = Math.ceil(maxVariantHeight + cellPadding);

// Calculate component set dimensions
const edgePadding = 24;  // Padding inside component set
const csWidth = (totalCols * cellWidth) + ((totalCols - 1) * gap) + (edgePadding * 2);
const csHeight = (totalRows * cellHeight) + ((totalRows - 1) * gap) + (edgePadding * 2);

// ============================================================================
// STEP 1: Remove THIS set's previous arrangement (and only this set's).
// Other sets' "Component Container" frames hold those component sets, so a
// page-wide cleanup deleted every other arranged set with its variants (#53).
// ============================================================================
const ARRANGED_SET_KEY = "arrangedComponentSetId";
const isArrangementContainer = (n) => n.type === "FRAME" && n.name === "Component Container";

// Re-run case: the set lives inside its previous container. Pull it out to the
// page first, then remove that container.
const previousContainers = [];
let ancestor = componentSet.parent;
while (ancestor && ancestor.type !== "PAGE") {
	if (isArrangementContainer(ancestor)) previousContainers.push(ancestor);
	ancestor = ancestor.parent;
}
if (previousContainers.length > 0) {
	page.appendChild(componentSet);
}
// A previous container of this set that it was later moved out of (tagged
// by this tool since #53).
for (const n of page.children) {
	if (isArrangementContainer(n) && n.getPluginData(ARRANGED_SET_KEY) === componentSet.id && previousContainers.indexOf(n) === -1) {
		previousContainers.push(n);
	}
}
// Never remove a container that still holds another component set: a
// duplicated container (Figma copies pluginData) or a hand-nested layout
// would otherwise take that set and its variants with it.
for (const el of previousContainers) {
	if (el.removed) continue;
	const holdsOtherSet = el.findAllWithCriteria({ types: ["COMPONENT_SET"] }).some((n) => n.id !== componentSet.id);
	if (!holdsOtherSet) el.remove();
}

// ============================================================================
// STEP 2: Prepare the EXISTING component set for manual grid positioning.
// No clone/remove/combineAsVariants — the set keeps its node ID, so all
// placed instances survive.
// ============================================================================

// Auto-layout would ignore manual x/y on children — disable it if present
if ("layoutMode" in componentSet && componentSet.layoutMode !== "NONE") {
	componentSet.layoutMode = "NONE";
}

// Apply purple dashed border (Figma's native component set styling)
componentSet.strokes = [{
	type: 'SOLID',
	color: { r: 151/255, g: 71/255, b: 255/255 }  // Figma's purple: #9747FF
}];
componentSet.dashPattern = [10, 5];
componentSet.strokeWeight = 1;
componentSet.strokeAlign = "INSIDE";

// ============================================================================
// STEP 3: Arrange variants in grid pattern inside component set (in place)
// ============================================================================
for (const variant of variants) {
	const props = parseVariantName(variant.name);
	const colValue = props[columnProp];
	const colIdx = columnValues.indexOf(colValue);

	// Find matching row
	let rowIdx = -1;
	for (let i = 0; i < rowCombinations.length; i++) {
		const combo = rowCombinations[i];
		let match = true;
		for (const [key, value] of Object.entries(combo)) {
			if (props[key] !== value) {
				match = false;
				break;
			}
		}
		if (match) {
			rowIdx = i;
			break;
		}
	}

	if (colIdx >= 0 && rowIdx >= 0) {
		// Calculate cell position
		const cellX = edgePadding + colIdx * (cellWidth + gap);
		const cellY = edgePadding + rowIdx * (cellHeight + gap);

		// Center variant within cell
		const variantX = Math.round(cellX + (cellWidth - variant.width) / 2);
		const variantY = Math.round(cellY + (cellHeight - variant.height) / 2);

		variant.x = variantX;
		variant.y = variantY;
	}
}

// Resize component set to fit grid
componentSet.resize(csWidth, csHeight);

// ============================================================================
// STEP 4: Create white container frame with proper structure
// ============================================================================

// Load font for labels
await figma.loadFontAsync({ family: "Inter", style: "Regular" });
await figma.loadFontAsync({ family: "Inter", style: "Semi Bold" });

// Create the main container frame (white background)
const containerFrame = figma.createFrame();
containerFrame.name = "Component Container";
containerFrame.setPluginData(ARRANGED_SET_KEY, componentSet.id);
containerFrame.fills = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }];  // White
containerFrame.cornerRadius = 8;
containerFrame.layoutMode = 'VERTICAL';
containerFrame.primaryAxisSizingMode = 'AUTO';
containerFrame.counterAxisSizingMode = 'AUTO';
containerFrame.paddingTop = CONTAINER_PADDING;
containerFrame.paddingRight = CONTAINER_PADDING;
containerFrame.paddingBottom = CONTAINER_PADDING;
containerFrame.paddingLeft = CONTAINER_PADDING;
containerFrame.itemSpacing = 24;

// Add title
const titleText = figma.createText();
titleText.name = "Title";
titleText.characters = csOriginalName;
titleText.fontSize = TITLE_FONT_SIZE;
titleText.fontName = { family: "Inter", style: "Semi Bold" };
titleText.fills = [{ type: 'SOLID', color: TITLE_COLOR }];
// Append to parent FIRST, then set layoutSizing
containerFrame.appendChild(titleText);
titleText.layoutSizingHorizontal = 'HUG';
titleText.layoutSizingVertical = 'HUG';

// Create content row (horizontal: row labels + grid column)
const contentRow = figma.createFrame();
contentRow.name = "Content Row";
contentRow.fills = [];  // Transparent
contentRow.layoutMode = 'HORIZONTAL';
contentRow.primaryAxisSizingMode = 'AUTO';
contentRow.counterAxisSizingMode = 'AUTO';
contentRow.itemSpacing = LABEL_GAP;
contentRow.counterAxisAlignItems = 'MIN';  // Align to top
containerFrame.appendChild(contentRow);

// ============================================================================
// STEP 5: Create row labels column (left side)
// ============================================================================
const rowLabelsFrame = figma.createFrame();
rowLabelsFrame.name = "Row Labels";
rowLabelsFrame.fills = [];  // Transparent
rowLabelsFrame.layoutMode = 'VERTICAL';
rowLabelsFrame.primaryAxisSizingMode = 'AUTO';
rowLabelsFrame.counterAxisSizingMode = 'AUTO';
rowLabelsFrame.counterAxisAlignItems = 'MAX';  // Right-align text
rowLabelsFrame.itemSpacing = 0;  // No spacing - we'll use fixed heights

// Add spacer for column headers alignment
// Must account for: column header height + gap + component set's internal edgePadding
const rowLabelSpacer = figma.createFrame();
rowLabelSpacer.name = "Spacer";
rowLabelSpacer.fills = [];
rowLabelSpacer.resize(10, COLUMN_HEADER_HEIGHT + gap + edgePadding);  // Align with first row inside component set
rowLabelsFrame.appendChild(rowLabelSpacer);
// IMPORTANT: Set layoutSizing AFTER appendChild (node must be in auto-layout parent first)
rowLabelSpacer.layoutSizingVertical = 'FIXED';

// Create row labels - each with VERTICAL layout for direct vertical centering
// Using VERTICAL layout: primaryAxis = vertical, counterAxis = horizontal
// So primaryAxisAlignItems = 'CENTER' directly controls vertical centering
for (let i = 0; i < rowCombinations.length; i++) {
	const combo = rowCombinations[i];
	const labelText = rowProps.map(p => combo[p]).join(" / ");
	const isLastRow = (i === rowCombinations.length - 1);

	// Create a frame to hold the label with VERTICAL layout
	const rowLabelContainer = figma.createFrame();
	rowLabelContainer.name = "Row: " + labelText;
	rowLabelContainer.fills = [];
	rowLabelContainer.layoutMode = 'VERTICAL';  // VERTICAL so primaryAxis controls Y
	rowLabelContainer.primaryAxisSizingMode = 'FIXED';  // CRITICAL: Don't hug content, maintain fixed height
	rowLabelContainer.primaryAxisAlignItems = 'CENTER';  // CENTER = vertically centered within fixed height
	rowLabelContainer.counterAxisAlignItems = 'MAX';  // MAX = right-aligned horizontally

	// Fixed height = cellHeight only (gap handled separately below)
	rowLabelContainer.resize(10, cellHeight);

	const label = figma.createText();
	label.characters = labelText;
	label.fontSize = LABEL_FONT_SIZE;
	label.fontName = { family: "Inter", style: "Regular" };
	label.fills = [{ type: 'SOLID', color: LABEL_COLOR }];
	label.textAlignHorizontal = 'RIGHT';
	rowLabelContainer.appendChild(label);

	// Append to parent FIRST, then set layoutSizing properties
	rowLabelsFrame.appendChild(rowLabelContainer);
	rowLabelContainer.layoutSizingHorizontal = 'HUG';
	rowLabelContainer.layoutSizingVertical = 'FIXED';

	// Add gap spacer AFTER the row label (except for the last row)
	// This separates the gap from the centering calculation entirely
	if (!isLastRow) {
		const gapSpacer = figma.createFrame();
		gapSpacer.name = "Row Gap";
		gapSpacer.fills = [];
		gapSpacer.resize(1, gap);
		rowLabelsFrame.appendChild(gapSpacer);
		// Plain frames can only use FIXED or FILL (not HUG)
		gapSpacer.layoutSizingHorizontal = 'FIXED';
		gapSpacer.layoutSizingVertical = 'FIXED';
	}
}

contentRow.appendChild(rowLabelsFrame);

// ============================================================================
// STEP 6: Create grid column (column headers + component set)
// ============================================================================
const gridColumn = figma.createFrame();
gridColumn.name = "Grid Column";
gridColumn.fills = [];  // Transparent
gridColumn.layoutMode = 'VERTICAL';
gridColumn.primaryAxisSizingMode = 'AUTO';
gridColumn.counterAxisSizingMode = 'AUTO';
gridColumn.itemSpacing = gap;

// Create column headers row
const columnHeadersRow = figma.createFrame();
columnHeadersRow.name = "Column Headers";
columnHeadersRow.fills = [];
columnHeadersRow.layoutMode = 'HORIZONTAL';
columnHeadersRow.resize(csWidth, COLUMN_HEADER_HEIGHT);
columnHeadersRow.itemSpacing = 0;  // No spacing - we control widths precisely
columnHeadersRow.paddingLeft = edgePadding;  // Match component set edge padding
columnHeadersRow.paddingRight = edgePadding;

// Create column header labels - each with width matching cell + gap
for (let i = 0; i < columnValues.length; i++) {
	const colValue = columnValues[i];
	const isLastCol = (i === columnValues.length - 1);

	const colHeaderContainer = figma.createFrame();
	colHeaderContainer.name = "Col: " + colValue;
	colHeaderContainer.fills = [];
	colHeaderContainer.layoutMode = 'HORIZONTAL';
	colHeaderContainer.primaryAxisAlignItems = 'CENTER';  // Center horizontally
	colHeaderContainer.counterAxisAlignItems = 'MAX';  // Align to bottom

	// Set width to match cell + gap (except last column)
	// Use paddingRight to push the gap to the RIGHT of the centered text area
	const colWidth = isLastCol ? cellWidth : cellWidth + gap;
	colHeaderContainer.resize(colWidth, COLUMN_HEADER_HEIGHT);
	if (!isLastCol) {
		colHeaderContainer.paddingRight = gap;  // Gap goes right, text centers in cellWidth
	}

	const label = figma.createText();
	label.characters = colValue;
	label.fontSize = LABEL_FONT_SIZE;
	label.fontName = { family: "Inter", style: "Regular" };
	label.fills = [{ type: 'SOLID', color: LABEL_COLOR }];
	label.textAlignHorizontal = 'CENTER';
	colHeaderContainer.appendChild(label);

	// Append to parent FIRST, then set layoutSizing
	columnHeadersRow.appendChild(colHeaderContainer);
	colHeaderContainer.layoutSizingHorizontal = 'FIXED';
	colHeaderContainer.layoutSizingVertical = 'FILL';
}

// Append to parent FIRST, then set layoutSizing
gridColumn.appendChild(columnHeadersRow);
columnHeadersRow.layoutSizingHorizontal = 'FIXED';
columnHeadersRow.layoutSizingVertical = 'FIXED';

// Create a wrapper frame to hold the component set (since component sets don't work well in auto-layout)
const componentSetWrapper = figma.createFrame();
componentSetWrapper.name = "Component Set Wrapper";
componentSetWrapper.fills = [];
componentSetWrapper.resize(csWidth, csHeight);

// Move the existing component set inside wrapper (reparenting preserves the
// node ID — placed instances are unaffected)
componentSetWrapper.appendChild(componentSet);
componentSet.x = 0;
componentSet.y = 0;

// Append to parent FIRST, then set layoutSizing
gridColumn.appendChild(componentSetWrapper);
componentSetWrapper.layoutSizingHorizontal = 'FIXED';
componentSetWrapper.layoutSizingVertical = 'FIXED';

contentRow.appendChild(gridColumn);

// Position container at original location
containerFrame.x = csAbsX - CONTAINER_PADDING - 120;  // Account for row labels width
containerFrame.y = csAbsY - CONTAINER_PADDING - TITLE_FONT_SIZE - 24 - COLUMN_HEADER_HEIGHT - gap;

// Select and zoom to show result
figma.currentPage.selection = [containerFrame];
figma.viewport.scrollAndZoomIntoView([containerFrame]);

return {
	success: true,
	message: "Component set arranged in place with proper container, labels, and alignment. Set identity preserved — placed instances unaffected.",
	containerId: containerFrame.id,
	componentSetId: componentSet.id,
	componentSetName: componentSet.name,
	grid: {
		rows: totalRows,
		columns: totalCols,
		cellWidth: cellWidth,
		cellHeight: cellHeight,
		gap: gap,
		columnProperty: columnProp,
		columnValues: columnValues,
		rowProperties: rowProps,
		rowLabels: rowCombinations.map(combo => rowProps.map(p => combo[p]).join(" / "))
	},
	componentSetSize: { width: csWidth, height: csHeight },
	variantCount: variants.length,
	structure: {
		container: "White frame with title, row labels, column headers, and component set",
		rowLabels: "Vertically aligned with each row's center",
		columnHeaders: "Horizontally aligned with each column's center"
	}
};
`;

	// Tool: Arrange Component Set (Professional Layout with Native Visualization)
	// Rearranges variants IN PLACE (sets x/y on existing children) so the component
	// set's identity is preserved and placed instances are unaffected
	server.registerTool(
		"figma_arrange_component_set",
		{
			description: `Organize a component set with Figma's native purple dashed visualization. Use after creating variants, adding states (hover/disabled/pressed), or when component sets need cleanup.

Non-destructive: rearranges the existing variants in place (grid positions on the existing set's children), so the component set keeps its node ID and all placed instances remain intact. Arranges variants in a labeled grid (columns = last property like State, rows = other properties like Type+Size) and wraps the set in a white container with title, row/column labels. Safe to run on component sets with placed instances, and safe to re-run.`,
			inputSchema: z.object({
				componentSetId: z
					.string()
					.optional()
					.describe(
						"Node ID of the component set to arrange. If not provided, will look for a selected component set.",
					),
				componentSetName: z
					.string()
					.optional()
					.describe(
						"Name of the component set to find. Used if componentSetId not provided.",
					),
				options: z
					.object({
						gap: z
							.number()
							.optional()
							.default(24)
							.describe("Gap between grid cells in pixels (default: 24)"),
						cellPadding: z
							.number()
							.optional()
							.default(20)
							.describe(
								"Padding inside each cell around the variant (default: 20)",
							),
						columnProperty: z
							.string()
							.optional()
							.describe(
								"Property to use for columns (default: auto-detect last property, usually 'State')",
							),
					})
					.optional()
					.describe("Layout options"),
			}),
		},
		async ({ componentSetId, componentSetName, options }) => {
			try {
				const connector = await getDesktopConnector();

				const code = buildArrangeComponentSetCode(
					componentSetId ?? null,
					componentSetName ?? null,
					options,
				);

				const result = await connector.executeCodeViaUI(code, 25000);

				if (!result.success) {
					throw new Error(result.error || "Failed to arrange component set");
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								...result.result,
								hint: result.result?.success
									? "Component set arranged in place (same node ID, placed instances unaffected) inside a white container frame with properly aligned row and column labels. The purple dashed border is visible. Use figma_capture_screenshot to validate the layout."
									: undefined,
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to arrange component set");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								hint: "Make sure the Desktop Bridge plugin is running and a component set exists.",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Create Component Set with variants (structured command — no hand-written
	// figma_execute scripts, no 30s execution-cap juggling for callers)
	server.registerTool(
		"figma_create_component_set",
		{
			description: `Create a component set with variants in one call — replaces hand-written figma.combineAsVariants scripts.

Two modes:
1. **Generate from a base component**: pass baseComponentId + properties (variant axes). The base is cloned for every combination of the axes ({ State: ['default','hover','disabled'], Size: ['sm','lg'] } → 6 variants), each named 'Prop=Value' comma-joined (e.g. 'State=hover, Size=sm'), then combined into a set. The base component itself becomes the FIRST variant (same node ID), so existing instances of the base survive as instances of that variant.
2. **Combine existing components**: pass componentIds, optionally with variantProperties (aligned 1:1) to rename each component to Prop=Value form before combining.

Figma derives the variant property definitions from the names; they live on the SET (componentPropertyDefinitions), not on individual variants. The result includes each variant's key — instantiate with a VARIANT's key/nodeId via figma_instantiate_component, not the set's key.

Set autoArrange:true to lay the new set out as a labeled grid inside a white container (same layout as figma_arrange_component_set). Requires Desktop Bridge plugin.

SIZE GUIDANCE: hard cap 100 variants. The timeout auto-scales with variant count (~1.2s/variant, 30s floor / 2min cap), but above ~40 variants the single-pass clone+combine gets slow and heavy base components may still push the limit — prefer splitting large matrices into multiple sets (e.g. one set per Size).`,
			inputSchema: z.object({
				baseComponentId: z
					.string()
					.optional()
					.describe(
						"Node ID of an existing COMPONENT to use as the base. Cloned per property combination; becomes the set's first variant (keeps its node ID, so placed instances survive). Mutually exclusive with componentIds.",
					),
				properties: z
					.record(z.string(), z.array(z.string()))
					.optional()
					.describe(
						"Variant property axes — required with baseComponentId. Example: { State: ['default','hover','disabled'], Size: ['sm','lg'] } creates 6 variants. Max 100 combinations. Names and values must not contain '=' or ','.",
					),
				componentIds: z
					.array(z.string())
					.optional()
					.describe(
						"Node IDs of existing COMPONENT nodes to combine as variants. Mutually exclusive with baseComponentId. Components already inside a component set are rejected.",
					),
				variantProperties: z
					.array(z.record(z.string(), z.string()))
					.optional()
					.describe(
						"Only with componentIds: one property map per component, aligned by index — e.g. [{ State: 'default' }, { State: 'hover' }]. Each component is renamed to 'Prop=Value, ...' before combining. Without this, existing names are kept (names lacking '=' become 'Property 1=<name>').",
					),
				name: z
					.string()
					.optional()
					.describe(
						"Name for the component set (e.g., 'Button'). Defaults to Figma's derived name.",
					),
				parentId: z
					.string()
					.optional()
					.describe(
						"Node ID of the container (frame/section) to create the set in. Defaults to the current page.",
					),
				position: z
					.object({ x: z.number(), y: z.number() })
					.optional()
					.describe("Position of the set within its parent."),
				autoArrange: z
					.boolean()
					.optional()
					.default(false)
					.describe(
						"If true, arrange the new set in a labeled grid (columns = last property, rows = other properties) inside a white container — same in-place layout as figma_arrange_component_set.",
					),
				arrangeOptions: z
					.object({
						gap: z
							.number()
							.optional()
							.describe("Gap between grid cells in pixels (default: 24)"),
						cellPadding: z
							.number()
							.optional()
							.describe(
								"Padding inside each cell around the variant (default: 20)",
							),
						columnProperty: z
							.string()
							.optional()
							.describe("Property to use for columns (default: last property)"),
					})
					.optional()
					.describe("Grid layout options, used when autoArrange is true."),
			}),
		},
		async ({
			baseComponentId,
			properties,
			componentIds,
			variantProperties,
			name,
			parentId,
			position,
			autoArrange,
			arrangeOptions,
		}) => {
			try {
				if (!baseComponentId && (!componentIds || componentIds.length === 0)) {
					throw new Error(
						"Provide either baseComponentId + properties (generate variants from a base) or componentIds (combine existing components)",
					);
				}
				if (baseComponentId && componentIds && componentIds.length > 0) {
					throw new Error(
						"baseComponentId and componentIds are mutually exclusive — pick one mode",
					);
				}
				if (
					baseComponentId &&
					(!properties || Object.keys(properties).length === 0)
				) {
					throw new Error(
						"properties is required with baseComponentId. Example: { State: ['default','hover'], Size: ['sm','lg'] }",
					);
				}

				// Variant count drives the connector's scaled timeout; above ~40 the
				// single-pass clone+combine gets slow, so surface a heads-up.
				let requestedVariantCount = componentIds?.length ?? 1;
				if (properties && !componentIds?.length) {
					requestedVariantCount = 1;
					for (const values of Object.values(properties)) {
						requestedVariantCount *= Math.max(1, values?.length ?? 1);
					}
				}
				const sizeWarning =
					requestedVariantCount > 40
						? `${requestedVariantCount} variants requested — large sets are slow to build (timeout scales automatically, ~1.2s/variant, 2min cap) and heavy base components may still time out. Consider splitting into multiple sets (e.g. one per Size).`
						: undefined;

				const connector = await getDesktopConnector();
				const result = await connector.createComponentSet({
					baseComponentId,
					properties,
					componentIds,
					variantProperties,
					name,
					parentId,
					position,
				});

				if (!result.success) {
					throw new Error(result.error || "Failed to create component set");
				}

				const data = result.data || {};

				// Optional in-place grid arrangement — reuses the same script as
				// figma_arrange_component_set. Creation already succeeded, so an
				// arrange failure is reported as a warning, not an error.
				let arrange: any;
				if (autoArrange && data.componentSet?.id) {
					try {
						const arrangeResult = await connector.executeCodeViaUI(
							buildArrangeComponentSetCode(
								data.componentSet.id,
								null,
								arrangeOptions,
							),
							25000,
						);
						if (
							arrangeResult.success &&
							arrangeResult.result &&
							!arrangeResult.result.error
						) {
							arrange = {
								arranged: true,
								containerId: arrangeResult.result.containerId,
								grid: arrangeResult.result.grid,
							};
						} else {
							arrange = {
								arranged: false,
								error:
									arrangeResult.error ||
									arrangeResult.result?.error ||
									"Arrange failed",
							};
						}
					} catch (arrangeError) {
						arrange = {
							arranged: false,
							error:
								arrangeError instanceof Error
									? arrangeError.message
									: String(arrangeError),
						};
					}
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								success: true,
								message: `Created component set "${data.componentSet?.name ?? name ?? ""}" with ${data.variantCount ?? "?"} variants`,
								...data,
								...(sizeWarning ? { sizeWarning } : {}),
								...(arrange ? { arrange } : {}),
								hint: "To place instances, pass a VARIANT's key/nodeId from variants[] to figma_instantiate_component — not the set's key. Property definitions live on the set (componentPropertyDefinitions). Use figma_capture_screenshot to verify the result.",
							}),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to create component set");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								hint: "Make sure the Desktop Bridge plugin is running. baseComponentId/componentIds must reference COMPONENT nodes that are not already inside a component set. Node IDs are session-specific — re-search components if they may be stale.",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Lint Design for accessibility and quality issues
	server.registerTool(
		"figma_lint_design",
		{
			description:
				"Check a node tree (or the current page) for WCAG 2.2 problems — contrast, non-text contrast, color-only meaning, focus indicators, target size, alt text, headings, reflow, reading order, disabled context — plus design-system issues (hardcoded colors, missing text styles, detached components, wrong-role tokens) and layout issues. Findings carry severity, WCAG level, the node's type and path, and definedBy when a component defines the node (fix it there, not by overriding the instance). Naming, style and layout findings on layers inside instances come back apart in designSystemIssues. Hidden layers are skipped. Readability hints (line height, letter spacing…) are opt-in via rules ['best-practice']; they are not WCAG failures.",
			inputSchema: z.object({
				nodeId: z
					.string()
					.optional()
					.describe("Node to lint (default: current page)."),
				rules: z
					.array(z.string())
					.optional()
					.describe(
						"Groups or rule IDs. Default ['wcag','design-system','layout']; also 'best-practice', 'all', or IDs like 'wcag-contrast'.",
					),
				maxDepth: z
					.number()
					.optional()
					.describe("Maximum tree depth to traverse (default: 10)"),
				maxFindings: z
					.number()
					.optional()
					.describe("Maximum findings before stopping (default: 100)"),
			}),
		},
		async ({ nodeId, rules, maxDepth, maxFindings }) => {
			try {
				const connector = await getDesktopConnector();
				const result = await connector.lintDesign(
					nodeId,
					rules || ["wcag", "design-system", "layout"],
					maxDepth || 10,
					maxFindings || 100,
				);

				if (!result.success) {
					throw new Error(result.error || "Lint failed");
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify(result.data || result),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to lint design");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								hint: "Make sure the Desktop Bridge plugin is running in your Figma file.",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);

	// Tool: Audit Component Accessibility
	server.registerTool(
		"figma_audit_component_accessibility",
		{
			description:
				"Deep accessibility audit for a specific component or component set. Produces a scorecard covering: " +
				"state coverage (default/hover/focus/disabled/error/active/loading), focus indicator quality and contrast, " +
				"non-color differentiation (WCAG 1.4.1), target size consistency (WCAG 2.5.8), annotation completeness, " +
				"and color-blind simulation (protanopia/deuteranopia/tritanopia). Returns per-category scores (0-100) " +
				"and prioritized recommendations. Use after designing a component to validate accessibility before handoff. " +
				"Requires Desktop Bridge plugin.",
			inputSchema: z.object({
				nodeId: z
					.string()
					.optional()
					.describe(
						"Node ID of a COMPONENT_SET, COMPONENT, or INSTANCE to audit. Falls back to current selection if omitted.",
					),
				targetSize: z
					.number()
					.optional()
					.describe(
						"Minimum touch target size in px (default: 24 per WCAG 2.5.8). Use 44 for iOS or 48 for Android guidelines.",
					),
			}),
		},
		async ({ nodeId, targetSize }) => {
			try {
				const connector = await getDesktopConnector();
				const result = await connector.auditComponentAccessibility(
					nodeId,
					targetSize,
				);

				if (!result.success) {
					throw new Error(result.error || "Audit failed");
				}

				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify(result.data || result),
						},
					],
				};
			} catch (error) {
				logger.error({ error }, "Failed to audit component accessibility");
				return {
					content: [
						{
							type: "text" as const,
							text: JSON.stringify({
								error: error instanceof Error ? error.message : String(error),
								hint: "Make sure the Desktop Bridge plugin is running. Provide a COMPONENT_SET nodeId or select one in Figma.",
							}),
						},
					],
					isError: true,
				};
			}
		},
	);
}
