/**
 * Plugin-side walker for figma_audit_adherence, run through the Desktop
 * Bridge's code execution (no plugin update needed).
 *
 * It inventories a composition (a frame/section the agent generated) and
 * reports, per node, whether it's built from the design system:
 *   - instances of components (local or library) — counted. Their internals
 *     belong to the system and aren't scored, but styling overrides are noted,
 *     and so is a component swapped into one of their slots (componentsUsed
 *     lists it with a swappedIn count)
 *   - styling on everything else: fills/strokes/effects/radius/spacing/text,
 *     each either bound (variable or style) or hardcoded
 *   - likely inventions: hand-built frames named like a component, new
 *     components created inside the composition, hand-drawn vectors
 *   - declared gaps: nodes named "GAP: …" — in-place notes for what the system lacks.
 *     Each must explain itself, and must not stand in for a component the system has.
 *
 * Output is raw facts + per-node findings; scoring happens server-side.
 */
import { sandboxSafeJson } from "../html-import/sandbox-source.js";

/**
 * Data embedded in the script. Component names come from the library, and
 * Figma's sandbox refuses a whole script whose text looks like an import or
 * eval call, even inside a string: a component called "Import (CSV)" would
 * stop every audit of that file.
 */
const embed = (value: unknown): string => sandboxSafeJson(JSON.stringify(value));

export interface AuditCodeOptions {
	nodeId?: string;
	maxNodes: number;
	/** Lowercased base names of the system's components (for imitation checks). */
	componentNames: string[];
	/**
	 * For each UI_VOCABULARY word, the system's components that are that thing
	 * (componentsNamedLike). Omit when the catalog couldn't be read: the audit then
	 * can't tell whether the system has such a component, and says so.
	 */
	vocabulary?: Record<string, { components: string[]; closest?: string }>;
}

/** Common UI words — a hand-built frame named like this is probably an imitation. */
export const UI_VOCABULARY = [
	"button", "btn", "input", "textfield", "text field", "select", "dropdown", "checkbox",
	"radio", "toggle", "switch", "modal", "dialog", "tooltip", "popover", "badge", "tag",
	"chip", "pill", "avatar", "card", "tab", "tabs", "navbar", "nav bar", "sidebar",
	"breadcrumb", "pagination", "toast", "snackbar", "alert", "banner", "spinner",
	"slider", "accordion", "menu", "icon", "search", "date picker", "datepicker", "stepper",
];

export const GAP_PREFIX = "GAP:";

export function buildAuditCode(opts: AuditCodeOptions): string {
	return `
const ROOT_ID = ${embed(opts.nodeId ?? null)};
const MAX_NODES = ${Math.max(50, Math.min(opts.maxNodes, 20000))};
const DS_NAMES = new Set(${embed(opts.componentNames.slice(0, 5000))});
const VOCAB = ${JSON.stringify(UI_VOCABULARY)};
const VOCAB_KNOWN = ${JSON.stringify(!!opts.vocabulary)};
const VOCAB_HITS = ${embed(opts.vocabulary ?? {})};
const GAP_PREFIX = ${JSON.stringify(GAP_PREFIX)};

let root = null;
if (ROOT_ID) root = await figma.getNodeByIdAsync(ROOT_ID);
else if (figma.currentPage.selection.length === 1) root = figma.currentPage.selection[0];
if (!root) return { error: ROOT_ID ? "Node " + ROOT_ID + " not found in this file." : "Pass nodeId, or select exactly one frame to audit." };

const findings = [];
const stats = {
  nodesVisited: 0, truncated: false,
  instances: 0, localInstances: 0, libraryInstances: 0,
  styledProps: 0, boundProps: 0,
  hardcoded: { color: 0, spacing: 0, radius: 0, typography: 0, effect: 0 },
  gaps: 0, imitations: 0, suspects: 0, newComponents: 0, handDrawnVectors: 0,
  instancesWithStyleOverrides: 0, styleOverridesUnverified: 0, nameOnlyMatches: 0,
  swappedIn: 0,
};
const used = {};      // component (set key, else component key) -> { name, key, setKey, source, count, nodeIds }
let nestedChecked = 0; // instances inside placed instances looked at for swaps; counts against MAX_NODES
const suspectFrames = []; // frames named with a UI word, judged after the walk
const holds = {};         // frame id -> lowercased component names of the instances anywhere inside it
const gapNames = [];
const gapDetails = [];

function pathOf(n) {
  const parts = [];
  let p = n;
  while (p && p !== root && parts.length < 6) { parts.unshift(p.name); p = p.parent; }
  return parts.join(" / ");
}
function add(node, rule, severity, message, extra) {
  findings.push(Object.assign({ nodeId: node.id, name: node.name, type: node.type, path: pathOf(node), rule, severity, message }, extra || {}));
}
function nameWords(name) {
  return (" " + String(name).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().replace(/[^a-z0-9]+/g, " ") + " ");
}
function isMixed(v) { return typeof v === "symbol"; }
function bv(node, field) {
  const b = node.boundVariables || {};
  const v = b[field];
  return !!(v && (!Array.isArray(v) || v.length > 0));
}

function checkPaints(node, prop, label) {
  const paints = node[prop];
  if (isMixed(paints) || !Array.isArray(paints)) return;
  const visible = paints.filter(p => p.visible !== false && p.type !== "IMAGE" && p.type !== "VIDEO");
  if (visible.length === 0) return;
  stats.styledProps++;
  const styleId = prop === "fills" ? node.fillStyleId : node.strokeStyleId;
  if (typeof styleId === "string" && styleId !== "") { stats.boundProps++; return; }
  const unbound = visible.filter(p => !(p.type === "SOLID" && p.boundVariables && p.boundVariables.color));
  if (unbound.length === 0) { stats.boundProps++; return; }
  stats.hardcoded.color++;
  const p = unbound[0];
  let value = p.type;
  if (p.type === "SOLID") {
    const c = p.color, h = v => Math.round(v * 255).toString(16).padStart(2, "0");
    value = "#" + h(c.r) + h(c.g) + h(c.b) + (p.opacity !== undefined && p.opacity < 1 ? " @" + Math.round(p.opacity * 100) + "%" : "");
  }
  add(node, "hardcoded-color", "warning", label + " color " + value + " isn't a variable or style.", { value });
}

function checkSpacing(node) {
  if (!("layoutMode" in node) || node.layoutMode === "NONE") return;
  const fields = ["paddingLeft", "paddingRight", "paddingTop", "paddingBottom", "itemSpacing"];
  if (node.layoutWrap === "WRAP") fields.push("counterAxisSpacing");
  const bad = [];
  for (const f of fields) {
    const v = node[f];
    if (typeof v !== "number" || v === 0) continue;
    stats.styledProps++;
    if (bv(node, f)) stats.boundProps++;
    else { stats.hardcoded.spacing++; bad.push(f + " " + v); }
  }
  if (bad.length) add(node, "hardcoded-spacing", "warning", "Spacing isn't bound to tokens: " + bad.join(", ") + ".", { value: bad.join(", ") });
}

function checkRadius(node) {
  if (!("cornerRadius" in node)) return;
  const corners = ["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius"];
  const vals = corners.map(c => node[c]).filter(v => typeof v === "number" && v > 0);
  if (vals.length === 0) return;
  stats.styledProps++;
  if (corners.every(c => !(node[c] > 0) || bv(node, c))) { stats.boundProps++; return; }
  stats.hardcoded.radius++;
  add(node, "hardcoded-radius", "warning", "Corner radius " + vals[0] + " isn't bound to a token.", { value: vals[0] });
}

function checkEffects(node) {
  if (!("effects" in node) || isMixed(node.effects) || !node.effects.some(e => e.visible !== false)) return;
  stats.styledProps++;
  if ((typeof node.effectStyleId === "string" && node.effectStyleId !== "") || bv(node, "effects")) { stats.boundProps++; return; }
  stats.hardcoded.effect++;
  add(node, "hardcoded-effect", "warning", "Shadow/blur isn't an effect style or variable.");
}

function checkText(node) {
  stats.styledProps++;
  if (typeof node.textStyleId === "string" && node.textStyleId !== "") { stats.boundProps++; return; }
  if (isMixed(node.textStyleId)) {
    stats.hardcoded.typography++;
    add(node, "mixed-text-style", "warning", "Text mixes styled and unstyled ranges.");
    return;
  }
  if (bv(node, "fontSize") && (bv(node, "fontFamily") || bv(node, "fontStyle") || bv(node, "fontWeight"))) { stats.boundProps++; return; }
  stats.hardcoded.typography++;
  const size = isMixed(node.fontSize) ? "mixed" : node.fontSize;
  add(node, "hardcoded-typography", "warning", "Text (" + size + "px) has no text style or typography variables.", { value: size });
}

// ---- Instance style overrides ----------------------------------------------
// instance.overrides lists every field that differs from the placed instance's
// main component. That includes differences the SYSTEM made: a nested instance
// set to another variant brings that variant's own styling, and a swapped icon
// keeps the colour its parent component gives its icon. So an entry only counts
// as a restyle if the layer's styling differs from its definition:
//   - the same layer (same id path) in the placed instance's main component;
//   - or, when a nested instance on the way was swapped (that id path no longer
//     exists, or the layer is itself the swapped instance): the layer's own
//     component, and each enclosing component's same-named layer. A property
//     that matches at any of those levels is the system's, not an override.
// Bindings are compared (variable ids, style ids), never resolved values, so a
// theme mode on an ancestor doesn't read as a difference.
const STYLE_FIELDS = {
  fills: "fill", fillStyleId: "fill",
  strokes: "stroke", strokeStyleId: "stroke",
  effects: "effect", effectStyleId: "effect",
  cornerRadius: "radius", topLeftRadius: "radius", topRightRadius: "radius", bottomLeftRadius: "radius", bottomRightRadius: "radius",
  paddingLeft: "spacing", paddingRight: "spacing", paddingTop: "spacing", paddingBottom: "spacing", itemSpacing: "spacing", counterAxisSpacing: "spacing",
  fontSize: "text", fontName: "text", textStyleId: "text",
};
const GROUP_LABEL = { fill: "fill", stroke: "stroke", effect: "effect", radius: "radius", spacing: "spacing", text: "text style" };
const idSegs = id => String(id).replace(/^I/, "").split(";");
const idOf = arr => (arr.length === 1 ? arr[0] : "I" + arr.join(";"));
function findIn(M, id) {
  if (!M) return null;
  if (M.id === id) return M;
  try { return "findOne" in M ? M.findOne(x => x.id === id) : null; } catch (e) { return null; }
}
const hexOf = c => "#" + [c.r, c.g, c.b].map(v => Math.round(v * 255).toString(16).padStart(2, "0")).join("").toUpperCase();
const boundId = (n, k) => { const b = n.boundVariables && n.boundVariables[k]; if (!b) return null; return Array.isArray(b) ? (b[0] ? b[0].id : null) : (b.id || null); };
const numOr = (n, k) => { const id = boundId(n, k); return id ? "var:" + id : (typeof n[k] === "number" ? String(Math.round(n[k] * 100) / 100) : ""); };

// One comparable key list per property group; null = the group doesn't apply to this node.
function paintKeys(n, prop) {
  if (!(prop in n)) return null;
  const styleId = prop === "fills" ? n.fillStyleId : n.strokeStyleId;
  if (typeof styleId === "string" && styleId !== "") return ["style:" + styleId];
  const arr = n[prop];
  if (isMixed(arr)) return ["mixed"];
  if (!Array.isArray(arr)) return [];
  if (prop === "strokes" && n.strokeWeight === 0) return [];
  return arr.filter(p => p.visible !== false).map(p => {
    if (p.type === "SOLID") {
      // A bound paint's colour AND opacity come from the variable (and change with its mode).
      const b = p.boundVariables && p.boundVariables.color;
      if (b && b.id) return "var:" + b.id;
      return hexOf(p.color) + (p.opacity !== undefined && p.opacity < 1 ? " @" + Math.round(p.opacity * 100) + "%" : "");
    }
    if (p.type === "IMAGE") return "IMAGE:" + (p.imageHash || "");
    if (Array.isArray(p.gradientStops)) {
      return p.type + ":" + p.gradientStops.map(s => (s.boundVariables && s.boundVariables.color ? "var:" + s.boundVariables.color.id : hexOf(s.color)) + "@" + Math.round(s.position * 100)).join(",");
    }
    return String(p.type);
  });
}
function effectKeys(n) {
  if (!("effects" in n)) return null;
  if (typeof n.effectStyleId === "string" && n.effectStyleId !== "") return ["style:" + n.effectStyleId];
  if (isMixed(n.effects) || !Array.isArray(n.effects)) return [];
  return n.effects.filter(e => e.visible !== false).map(e => {
    const b = e.boundVariables || {};
    const part = (k, raw) => (b[k] && b[k].id ? "var:" + b[k].id : (raw === undefined || raw === null ? "" : String(raw)));
    const color = e.color ? hexOf(e.color) + "@" + Math.round((e.color.a === undefined ? 1 : e.color.a) * 100) : "";
    return [e.type, part("color", color), part("offsetX", e.offset ? e.offset.x : ""), part("offsetY", e.offset ? e.offset.y : ""), part("radius", e.radius), part("spread", e.spread)].join(" ");
  });
}
function radiusKeys(n) {
  if (!("cornerRadius" in n) && !("topLeftRadius" in n)) return null;
  return ["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius"].map(k => numOr(n, k));
}
function spacingKeys(n) {
  if (!("layoutMode" in n) || n.layoutMode === "NONE") return null;
  const keys = ["paddingLeft", "paddingRight", "paddingTop", "paddingBottom", "itemSpacing"];
  if (n.layoutWrap === "WRAP") keys.push("counterAxisSpacing");
  return keys.map(k => numOr(n, k));
}
function textKeys(n) {
  if (n.type !== "TEXT") return null;
  if (isMixed(n.textStyleId)) return ["mixed"];
  if (typeof n.textStyleId === "string" && n.textStyleId !== "") return ["style:" + n.textStyleId];
  const font = n.fontName && !isMixed(n.fontName) ? n.fontName : null;
  const fam = boundId(n, "fontFamily"), sty = boundId(n, "fontStyle") || boundId(n, "fontWeight"), size = boundId(n, "fontSize");
  return [
    fam ? "var:" + fam : (font ? font.family : "mixed"),
    sty ? "var:" + sty : (font ? font.style : "mixed"),
    size ? "var:" + size : (typeof n.fontSize === "number" ? n.fontSize + "px" : "mixed"),
  ];
}
function groupKeys(n, group) {
  if (group === "fill") return paintKeys(n, "fills");
  if (group === "stroke") return paintKeys(n, "strokes");
  if (group === "effect") return effectKeys(n);
  if (group === "radius") return radiusKeys(n);
  if (group === "spacing") return spacingKeys(n);
  return textKeys(n);
}
// Property groups (of the ones asked for) whose styling differs between a layer and a definition of it.
function styleDiff(node, ref, groups) {
  const out = [];
  for (const g of groups) {
    const a = groupKeys(node, g), b = groupKeys(ref, g);
    if (a === null || b === null) continue;
    if (a.join("|") !== b.join("|")) out.push({ group: g, from: b, to: a });
  }
  return out;
}

const loadedPages = {};
async function ensureLoaded(n) {
  let p = n;
  while (p && p.type !== "PAGE") p = p.parent;
  if (!p || loadedPages[p.id]) return;
  loadedPages[p.id] = true;
  try { if (typeof p.loadAsync === "function") await p.loadAsync(); } catch (e) {}
}
const mainCache = {};
async function mainOf(inst) {
  if (inst.id in mainCache) return mainCache[inst.id];
  let m = null;
  try { m = await inst.getMainComponentAsync(); } catch (e) {}
  if (m) await ensureLoaded(m);
  mainCache[inst.id] = m;
  return m;
}
// The same layer in the placed instance's main component (same id path, same type).
function exactRef(target, inst, main) {
  if (target.id === inst.id) return main;
  const rest = idSegs(target.id).slice(idSegs(inst.id).length);
  if (!rest.length) return null;
  const r = findIn(main, idOf(rest));
  return r && r.type === target.type ? r : null;
}
// After a swap: the layer's own component, then each enclosing component's version of it —
// the same id path where it exists, else the same-named layer under the nearest ancestor that does.
async function levelRefs(target, inst) {
  const chain = [];
  let q = target;
  while (q) { if (q.type === "INSTANCE") chain.push(q); if (q.id === inst.id) break; q = q.parent; }
  const tSeg = idSegs(target.id);
  const refs = [];
  for (const A of chain) {
    const M = await mainOf(A);
    if (!M) continue;
    if (A.id === target.id) { refs.push(M); continue; }
    const rel = tSeg.slice(idSegs(A.id).length);
    if (!rel.length) continue;
    let r = findIn(M, idOf(rel));
    if (!(r && r.type === target.type)) {
      r = null;
      for (let k = rel.length - 1; k >= 1; k--) {
        const anc = findIn(M, idOf(rel.slice(0, k)));
        if (anc) { try { r = "findOne" in anc ? anc.findOne(x => x.name === target.name && x.type === target.type) : null; } catch (e) { r = null; } break; }
      }
    }
    if (r) refs.push(r);
  }
  return refs;
}
const labelCache = {};
async function keyLabel(k) {
  if (typeof k !== "string") return String(k);
  if (k in labelCache) return labelCache[k];
  let out = k;
  try {
    if (k.indexOf("var:") === 0) { const v = await figma.variables.getVariableByIdAsync(k.slice(4)); out = v ? v.name : "a variable"; }
    else if (k.indexOf("style:") === 0) { const s = await figma.getStyleByIdAsync(k.slice(6)); out = s ? s.name : "a style"; }
  } catch (e) { out = k.indexOf("var:") === 0 ? "a variable" : (k.indexOf("style:") === 0 ? "a style" : k); }
  labelCache[k] = out;
  return out;
}
async function describeKeys(keys) {
  const parts = [];
  for (const k of keys) if (k !== "") parts.push(await keyLabel(k));
  return parts.length ? parts.join(", ") : "none";
}
// Layers of a placed instance whose styling really differs from the component's.
async function restyledLayers(inst, main) {
  const found = [];
  let unverified = 0;
  for (const o of (inst.overrides || [])) {
    const groups = [];
    for (const f of (o.overriddenFields || [])) { const g = STYLE_FIELDS[f]; if (g && groups.indexOf(g) < 0) groups.push(g); }
    if (!groups.length) continue;
    let target = null;
    try { target = o.id === inst.id ? inst : await figma.getNodeByIdAsync(o.id); } catch (e) {}
    if (!target) { unverified++; continue; }
    let ref = exactRef(target, inst, main);
    if (ref && target.type === "INSTANCE" && target.id !== inst.id) {
      // Same id, another component: this nested instance was swapped, so its own
      // styling is defined by the component it points to now.
      const tm = await mainOf(target), rm = await mainOf(ref);
      if (tm && rm && tm.id !== rm.id) ref = null;
    }
    let changes;
    if (ref) changes = styleDiff(target, ref, groups);
    else {
      const refs = await levelRefs(target, inst);
      if (!refs.length) { unverified++; continue; }
      const diffs = refs.map(r => styleDiff(target, r, groups));
      changes = diffs[0].filter(c => diffs.every(d => d.some(x => x.group === c.group)));
    }
    if (changes.length) found.push({ target, changes });
  }
  return { found, unverified };
}
function pathInside(target, inst) {
  const parts = [];
  let p = target;
  while (p && p.id !== inst.id && parts.length < 8) { parts.unshift(p.name); p = p.parent; }
  return parts.join(" > ");
}

// ---- What was built with ---------------------------------------------------
// One entry per component: a set, or a component outside any set. Keyed by the
// component's own key, not its name: two different components can share a
// name, and under a name key the second was counted as the first (and checked
// against the allowed libraries with the first one's key).
function usedEntry(mc, fallbackName) {
  const set = mc && mc.parent && mc.parent.type === "COMPONENT_SET" ? mc.parent : null;
  const label = set ? set.name : (mc ? mc.name : fallbackName);
  const remote = !!(mc && mc.remote);
  const owner = set || mc;
  const k = (owner ? (owner.key || owner.id) : "missing:" + label) + "|" + (remote ? "library" : "local");
  if (!used[k]) used[k] = { name: label, key: mc ? mc.key : null, setKey: set ? set.key : null, source: remote ? "library" : "local", count: 0, nodeIds: [] };
  return { entry: used[k], label, remote };
}
// Every frame above an instance "holds" that component (for the looks-hand-built check).
function noteHeld(node, label) {
  for (let a = node.parent; a; a = a.parent) {
    (holds[a.id] || (holds[a.id] = {}))[String(label).toLowerCase()] = true;
    if (a === root) break;
  }
}

// ---- Components swapped into a placed instance ------------------------------
// The instances nested in a placed instance are normally the component's own
// (a Button's private ".Button", a row's default icon), so the walk doesn't
// look inside. But a slot is filled by SWAPPING one of them: the Avatar and
// Badge put into a list row were in no list, and never checked against the
// allowed libraries. A nested instance counts as swapped in when it points at
// another component than its definition does: the same id path in the placed
// instance's main component or, where a variant change on the way moved that
// path, in the nearest enclosing instance's component. Another variant of the
// same set is the system's own choice, not a swap. An instance with no
// definition at all that sits in a native slot (a SLOT layer) was added there.
const defInstances = {}; // main component id -> { layer id -> instance layer in it }
function instancesIn(n) {
  try { return n.findAllWithCriteria({ types: ["INSTANCE"] }); }
  catch (e) { try { return n.findAll(x => x.type === "INSTANCE"); } catch (e2) { return []; } }
}
function instanceLayers(M) {
  if (defInstances[M.id]) return defInstances[M.id];
  const map = {};
  for (const x of instancesIn(M)) map[x.id] = x;
  defInstances[M.id] = map;
  return map;
}
const componentOf = m => (m.parent && m.parent.type === "COMPONENT_SET" ? m.parent.id : m.id);
async function definedAs(n, base, baseMain) {
  const seg = idSegs(n.id);
  const at = (A, M) => { const rel = seg.slice(idSegs(A.id).length); return rel.length ? (instanceLayers(M)[idOf(rel)] || null) : null; };
  const direct = at(base, baseMain);
  if (direct) return direct;
  for (let a = n.parent; a && a.id !== base.id; a = a.parent) {
    if (a.type !== "INSTANCE") continue;
    const M = await mainOf(a);
    const r = M ? at(a, M) : null;
    if (r) return r;
  }
  return null;
}
async function swappedInside(inst, main) {
  const out = [];
  const swappedMain = {}; // id of an instance found swapped in -> the component it points at
  for (const n of instancesIn(inst)) {
    if (stats.nodesVisited + nestedChecked >= MAX_NODES) { stats.truncated = true; stats.nestedChecked = nestedChecked; break; }
    nestedChecked++;
    let hidden = false;
    for (let a = n; a && a.id !== inst.id; a = a.parent) if (a.visible === false) { hidden = true; break; }
    if (hidden) continue;
    // Inside a swapped-in instance the layers are that component's: compare against it.
    let base = inst, baseMain = main;
    for (let a = n.parent; a && a.id !== inst.id; a = a.parent) if (swappedMain[a.id]) { base = a; baseMain = swappedMain[a.id]; break; }
    const def = await definedAs(n, base, baseMain);
    const now = await mainOf(n);
    if (!now) continue;
    if (def) {
      const was = await mainOf(def);
      if (!was || componentOf(now) === componentOf(was)) continue;
    } else {
      let inSlot = false;
      for (let a = n.parent; a && a.id !== inst.id; a = a.parent) if (a.type === "SLOT") { inSlot = true; break; }
      if (!inSlot) continue;
    }
    swappedMain[n.id] = now;
    out.push({ node: n, main: now });
  }
  return out;
}

function imitation(node) {
  const words = nameWords(node.name);
  const trimmed = words.trim();
  const last = String(node.name).split("/").pop().trim().toLowerCase();
  if (DS_NAMES.has(trimmed) || DS_NAMES.has(last)) return { kind: "imitation", label: last };
  for (const v of VOCAB) if (words.indexOf(" " + v + " ") >= 0) return { kind: "suspect", label: v };
  return null;
}

const queue = [root];
const VECTORS = new Set(["VECTOR", "BOOLEAN_OPERATION", "STAR", "POLYGON"]);
while (queue.length) {
  const node = queue.shift();
  if (stats.nodesVisited >= MAX_NODES) { stats.truncated = true; break; }
  stats.nodesVisited++;
  if (node.visible === false) continue;

  if (typeof node.name === "string" && node.name.trim().toUpperCase().startsWith(GAP_PREFIX)) {
    stats.gaps++;
    const need = node.name.trim().slice(GAP_PREFIX.length).trim();
    gapNames.push(need);
    let note = "";
    try {
      const texts = node.type === "TEXT" ? [node] : ("findAll" in node ? node.findAll(n => n.type === "TEXT") : []);
      note = texts.map(t => t.characters).join(" ").trim();
    } catch (e) {}
    const parent = node.parent;
    gapDetails.push({ nodeId: node.id, need, note, parentName: parent ? parent.name : null, path: pathOf(node), width: Math.round(node.width || 0), height: Math.round(node.height || 0) });
    continue;
  }

  if (node.type === "INSTANCE") {
    stats.instances++;
    let mc = null;
    try { mc = await node.getMainComponentAsync(); } catch (e) {}
    const placed = usedEntry(mc, node.name);
    const label = placed.label;
    if (placed.remote) stats.libraryInstances++; else stats.localInstances++;
    placed.entry.count++;
    if (placed.entry.nodeIds.length < 5) placed.entry.nodeIds.push(node.id);
    noteHeld(node, label);
    if (!mc) add(node, "missing-main-component", "error", "Instance's main component is missing (deleted or unavailable).");
    if (mc) {
      try {
        await ensureLoaded(mc);
        const res = await restyledLayers(node, mc);
        stats.styleOverridesUnverified += res.unverified;
        if (res.found.length) {
          stats.instancesWithStyleOverrides++;
          const layers = [];
          for (const f of res.found.slice(0, 10)) {
            const changes = [];
            for (const c of f.changes) changes.push(GROUP_LABEL[c.group] + ": " + (await describeKeys(c.from)) + " → " + (await describeKeys(c.to)));
            const own = f.target.id === node.id;
            layers.push({ nodeId: f.target.id, name: own ? "(the instance itself)" : f.target.name, type: f.target.type, path: own ? "" : pathInside(f.target, node), changes });
          }
          const tail = " Check " + (res.found.length === 1 ? "it uses" : "they use") + " tokens, or use a variant instead.";
          let message;
          if (res.found.length === 1) {
            const one = layers[0];
            message = (one.path === "" ? "This " + label + "'s own styling differs" : "\\"" + one.name + "\\" inside this " + label + " has styling that differs") + " from the component (" + one.changes.join("; ") + ")." + tail;
          } else {
            message = res.found.length + " layers inside this " + label + " have styling that differs from the component: " +
              layers.slice(0, 5).map(l => "\\"" + l.name + "\\" (" + l.changes.map(c => c.split(":")[0]).join(", ") + ")").join(", ") +
              (res.found.length > 5 ? ", …" : "") + "." + tail;
          }
          add(node, "style-override", "info", message, Object.assign({ overriddenLayers: res.found.length, layers }, res.found.length > layers.length ? { moreLayers: res.found.length - layers.length } : {}));
        }
      } catch (e) {}
      try {
        for (const sw of await swappedInside(node, mc)) {
          const inner = usedEntry(sw.main, sw.node.name);
          inner.entry.swappedIn = (inner.entry.swappedIn || 0) + 1;
          if (inner.entry.nodeIds.length < 5) inner.entry.nodeIds.push(sw.node.id);
          stats.swappedIn++;
          noteHeld(sw.node, inner.label);
        }
      } catch (e) {}
    }
    continue;
  }

  if (node !== root && (node.type === "COMPONENT" || node.type === "COMPONENT_SET")) {
    stats.newComponents++;
    add(node, "new-component", "error", "A new " + (node.type === "COMPONENT_SET" ? "component set" : "component") + " was created inside the composition. Use an existing component, or report the gap.");
    continue;
  }

  if (node !== root && (node.type === "FRAME" || node.type === "GROUP")) {
    const im = imitation(node);
    if (im && im.kind === "imitation") {
      stats.imitations++;
      add(node, "imitates-component", "error", "Hand-built layer named like the system's \\"" + im.label + "\\" component. Replace it with an instance.", { component: im.label });
    } else if (im && im.kind === "suspect" && "children" in node && node.children.length > 0) {
      suspectFrames.push({ node, label: im.label });
    }
  }

  if (VECTORS.has(node.type)) {
    stats.handDrawnVectors++;
    add(node, "hand-drawn-vector", "warning", "Hand-drawn vector outside any component. Use the system's icon components.");
  }

  if ("fills" in node) checkPaints(node, "fills", node.type === "TEXT" ? "Text" : "Fill");
  if ("strokes" in node) checkPaints(node, "strokes", "Stroke");
  if (node.type === "TEXT") checkText(node);
  else {
    checkSpacing(node);
    checkRadius(node);
    checkEffects(node);
  }

  if ("children" in node && !VECTORS.has(node.type)) for (const c of node.children) queue.push(c);
}

// A frame named with a UI word ("Sidebar", "Search and account", "Card grid") is a
// suspect by its NAME only. It's a warning when the system really has that
// component and the frame holds no instance of it. A frame that wraps real
// instances of it is a group of them; and when the system has no such
// component there is nothing it could be imitating, so that's a note, not a
// warning, and doesn't count against componentCoverage.
const withArticle = w => (/^[aeiou]/.test(w) ? "an " : "a ") + w;
for (const s of suspectFrames) {
  const extra = { looksLike: s.label, matchedBy: "name" };
  if (!VOCAB_KNOWN) {
    stats.suspects++;
    add(s.node, "looks-hand-built", "warning", "Looks like a hand-built " + s.label + " by its name (not an instance). The system's components couldn't be read to check: if it has one, use it; if not, it's a gap to report.", extra);
    continue;
  }
  const hit = VOCAB_HITS[s.label] || { components: [] };
  const comps = hit.components || [];
  if (comps.length === 0) {
    stats.nameOnlyMatches++;
    add(s.node, "looks-hand-built", "info", "Named like " + withArticle(s.label) + ", but the design system has no " + s.label + " component" + (hit.closest ? " (closest: \\"" + hit.closest + "\\")" : "") + ". This is a match on the layer name only: nothing to fix if it's layout; if it's meant to be " + withArticle(s.label) + ", report the gap.", extra);
    continue;
  }
  const inside = Object.keys(holds[s.node.id] || {});
  const lower = comps.map(c => c.toLowerCase());
  if (inside.some(l => lower.indexOf(l) >= 0 || nameWords(l).indexOf(" " + s.label + " ") >= 0)) continue;
  stats.suspects++;
  add(s.node, "looks-hand-built", "warning", "Looks like a hand-built " + s.label + " by its name (not an instance), and the system has \\"" + comps[0] + "\\". Use an instance of it, or rename the frame if it's only layout.", Object.assign({ component: comps[0] }, extra));
}

// nodeIds holds at most five ids per component: say how many more there are.
const componentsUsed = Object.values(used).sort((a, b) => (b.count - a.count) || ((b.swappedIn || 0) - (a.swappedIn || 0)));
for (const u of componentsUsed) {
  const more = u.count + (u.swappedIn || 0) - u.nodeIds.length;
  if (more > 0) u.moreNodeIds = more;
}

return {
  root: { id: root.id, name: root.name, type: root.type },
  file: { name: figma.root.name, key: figma.fileKey || null },
  stats, componentsUsed, gaps: gapNames, gapDetails, findings,
};
`;
}
