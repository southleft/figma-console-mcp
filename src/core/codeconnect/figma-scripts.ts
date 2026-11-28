/**
 * Plugin scripts run through the Desktop Bridge's EXECUTE_CODE (spec §4.8).
 *
 * The plugin wraps each script in `(async function() { … })()`, so a script
 * may `await` and `return` at top level. Parameters enter only through one
 * JSON-encoded `const P = …` line: names, ids and keys from tool arguments or
 * repo files are never concatenated into code.
 *
 * Every walk is iterative with a visit counter, so a huge or cyclic-looking
 * document can't hang the plugin or overflow its stack. Scripts avoid `?.` and
 * `??` to stay friendly to older plugin sandboxes.
 */

import { LIMITS } from "./limits.js";

// JSON.stringify leaves U+2028/U+2029 raw; escape them so the P line is one
// physical line in every JS engine. Built from code points (see C1 notes).
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);

/**
 * JSON-encode script parameters as a JS expression.
 *
 * Figma's plugin sandbox refuses a whole script in Design files whose source
 * text contains "import" followed by "(" ("Syntax error: possible import
 * expression rejected"), even inside a string literal. Ids and keys in the
 * payload come from repo files and Figma, so every "(" is written as the JSON
 * escape for U+0028, which decodes back to "(". The message matches the
 * Realms-shim check, whose pattern also refuses "import" before "//" or "/*",
 * and whose HTML-comment check refuses "<!--" and "-->", so "/", "<" and ">"
 * are escaped the same way (U+002F, U+003C, U+003E; only "(" is live-verified).
 * In JSON these characters only appear inside strings, where the escapes decode
 * back to them, so the data is unchanged.
 */
export function jsonParam(value: unknown): string {
	return JSON.stringify(value)
		.split(LS)
		.join("\\u2028")
		.split(PS)
		.join("\\u2029")
		.replace(/</g, "\\u003c")
		.replace(/>/g, "\\u003e")
		.replace(/\//g, "\\u002f")
		.replace(/\(/g, "\\u0028");
}

/**
 * Fixed first lines. The Desktop Bridge's activity log labels each
 * EXECUTE_CODE with its first `//` line (else it guesses from API patterns,
 * and `d.characters = …` in the context script reads as "Set text"). Static
 * text only, at most 60 characters after the `// `, and never "import" + "("
 * (the sandbox rule at jsonParam).
 */
export const SCRIPT_LABELS = {
	context: "// Code Connect: read component properties (read-only)",
	map: "// Code Connect: read instance mappings (read-only)",
	inventory: "// Code Connect: list components (read-only)",
	keyLookup: "// Code Connect: look up component keys (read-only)",
} as const;

const COMMON = `
const base = (n) => String(n).replace(/#[0-9]+:[0-9]+$/, '');
const TYPES = { VARIANT: 1, BOOLEAN: 1, TEXT: 1, INSTANCE_SWAP: 1, SLOT: 1 };
const FIELDS = { visible: 1, characters: 1, mainComponent: 1, slotContentId: 1 };
function refsOf(n) {
  try {
    const r = n.componentPropertyReferences;
    const out = {};
    if (r) for (const k of Object.keys(r)) if (FIELDS[k] && typeof r[k] === 'string') out[k] = r[k];
    return out;
  } catch (e) { return {}; }
}
function kids(n) { try { return n.children ? n.children : []; } catch (e) { return []; } }
function readDefs(top) { try { const d = top.componentPropertyDefinitions; return d ? d : {}; } catch (e) { return null; } }
function variantValues(v) { try { return Object.assign({}, v.variantProperties || {}); } catch (e) { return {}; } }
function sampleOf(top) {
  if (top.type !== 'COMPONENT_SET') return top;
  let dv = null;
  try { dv = top.defaultVariant; } catch (e) { dv = null; }
  return dv || kids(top).find((c) => c.type === 'COMPONENT') || top;
}
function instanceProps(inst) {
  let cp = {};
  try { cp = inst.componentProperties || {}; } catch (e) { cp = {}; }
  return cp;
}
`;

export interface ContextScriptParams {
	/** null = the first selected node. */
	ids: Array<string | null>;
	maxDescendants?: number;
	maxLayerNames?: number;
	maxVisit?: number;
	wantPublishStatus?: boolean;
	/** getPublishStatusAsync race timer. */
	publishTimeoutMs?: number;
}

const CONTEXT_BODY = `
if (figma.editorType !== 'figma' && figma.editorType !== 'dev') {
  return { error: 'Code Connect works on Figma Design files. The active file is ' + figma.editorType + '.' };
}
const out = { fileKey: figma.fileKey || null, fileName: figma.root.name, results: [] };
async function resolveTop(node) {
  if (node.type === 'COMPONENT_SET') return { top: node, from: 'set' };
  if (node.type === 'COMPONENT') {
    if (node.parent && node.parent.type === 'COMPONENT_SET') return { top: node.parent, from: 'variant', main: node };
    // A remote main without a parent may still be a variant: flag it so the server resolves it via REST/KEY_LOOKUP.
    return { top: node, from: 'component', main: node, maybeVariant: node.remote === true && !node.parent };
  }
  if (node.type === 'INSTANCE') {
    let mc = null;
    try { mc = await node.getMainComponentAsync(); } catch (e) { mc = null; }
    if (!mc) return { error: 'This instance has no main component (it may have been deleted).', code: 'CC_NODE_NOT_FOUND' };
    const r = await resolveTop(mc);
    if (r.error) return r;
    r.from = 'instance'; r.main = mc; r.instance = node;
    return r;
  }
  return { error: 'Node ' + node.id + ' is a ' + node.type + '. Pass a component, component set, variant, or an instance of one.', code: 'CC_NODE_NOT_COMPONENT' };
}
function propsFromDefs(defs) {
  const props = [];
  for (const name of Object.keys(defs)) {
    const d = defs[name];
    if (!d || !TYPES[d.type]) continue;
    const p = { name: name, base: base(name), type: d.type, defaultValue: d.defaultValue };
    if (d.type === 'VARIANT' && Array.isArray(d.variantOptions)) p.options = d.variantOptions.slice(0, 500).map(String);
    if (Array.isArray(d.preferredValues) && d.preferredValues.length) p.preferredValues = d.preferredValues.slice(0, 50).map((v) => ({ type: v.type, key: v.key }));
    if (typeof d.description === 'string' && d.description) p.description = d.description.slice(0, 200);
    props.push(p);
  }
  return props;
}
function propsFromInstance(inst) {
  const cp = instanceProps(inst);
  const props = [];
  for (const name of Object.keys(cp)) {
    const v = cp[name];
    if (!v || !TYPES[v.type]) continue;
    props.push({ name: name, base: base(name), type: v.type, defaultValue: v.value });
  }
  return props;
}
function mainInfo(mc) {
  if (!mc) return null;
  const set = mc.parent && mc.parent.type === 'COMPONENT_SET' ? mc.parent : null;
  const info = { id: mc.id, name: mc.name, key: mc.key || '', remote: mc.remote === true };
  if (set) { info.setId = set.id; info.setName = set.name; info.setKey = set.key || ''; }
  return info;
}
function exposedPropsOf(inst, mc) {
  const props = propsFromInstance(inst);
  const owner = mc && mc.parent && mc.parent.type === 'COMPONENT_SET' ? mc.parent : mc;
  const defs = owner ? readDefs(owner) : null;
  if (defs) {
    for (const p of props) {
      const d = defs[p.name];
      if (d && d.type === 'VARIANT' && Array.isArray(d.variantOptions)) p.options = d.variantOptions.slice(0, 500).map(String);
    }
  }
  return props;
}
function descType(t) { return t === 'INSTANCE' || t === 'TEXT' || t === 'SLOT' || t === 'FRAME' || t === 'GROUP' ? t : 'OTHER'; }
async function describe(r) {
  const top = r.top;
  const defs = readDefs(top);
  let properties;
  let partial = null;
  if (defs) properties = propsFromDefs(defs);
  else if (r.instance) {
    properties = propsFromInstance(r.instance);
    partial = 'Property definitions are not readable here (a remote variant whose component set is not loaded); values come from the instance. Resolve through the library file for options and defaults.';
  } else {
    properties = [];
    partial = 'Property definitions are not readable for this node.';
  }
  const byName = {};
  const byBase = {};
  for (const p of properties) { byName[p.name] = p; if (!byBase[p.base]) byBase[p.base] = p; }
  const sample = sampleOf(top);
  const descendants = [];
  let truncated = false;
  let visited = 0;
  const queue = [];
  let head = 0;
  for (const c of kids(sample)) queue.push({ node: c, path: [], depth: 1 });
  while (head < queue.length) {
    const item = queue[head++];
    if (++visited > P.maxVisit) { truncated = true; break; }
    const n = item.node;
    const t = n.type;
    const refs = refsOf(n);
    if (t === 'SLOT' && !refs.slotContentId) {
      // Fallback for SLOT layers without the (undocumented) slotContentId reference.
      const sp = properties.find((p) => p.type === 'SLOT' && p.base === n.name);
      if (sp) refs.slotContentId = sp.name;
    }
    const fields = Object.keys(refs);
    const layerPath = item.path.concat([n.name]);
    // Drives are collected for every visited layer, even past the descendant cap.
    for (const f of fields) {
      const p = byName[refs[f]] || byBase[base(refs[f])];
      if (!p) continue;
      if (!p.drives) p.drives = [];
      if (p.drives.length < 20) p.drives.push({ field: f, layerPath: layerPath, layerType: t });
    }
    const record = t === 'INSTANCE' || t === 'TEXT' || t === 'SLOT' || ((t === 'FRAME' || t === 'GROUP') && fields.length > 0);
    if (record) {
      if (descendants.length >= P.maxDescendants) truncated = true;
      else {
        const d = { path: item.path, name: n.name, depth: item.depth, type: descType(t) };
        if (fields.length) { d.boundTo = {}; for (const f of fields) d.boundTo[f] = base(refs[f]); }
        if (t === 'TEXT') { try { d.characters = String(n.characters).slice(0, 80); } catch (e) { /* mixed fonts etc. */ } }
        if (t === 'INSTANCE') {
          let mc = null;
          try { mc = await n.getMainComponentAsync(); } catch (e) { mc = null; }
          const mi = mainInfo(mc);
          if (mi) d.mainComponent = mi;
          let exposed = false;
          try { exposed = n.isExposedInstance === true; } catch (e) { exposed = false; }
          if (exposed) { d.isExposedInstance = true; d.exposedProps = exposedPropsOf(n, mc); }
        }
        descendants.push(d);
      }
    }
    if (t !== 'INSTANCE' && t !== 'SLOT') for (const c of kids(n)) queue.push({ node: c, path: layerPath, depth: item.depth + 1 });
  }
  const names = new Set();
  let namesTruncated = false;
  let lv = 0;
  const stack = [];
  for (const v of (top.type === 'COMPONENT_SET' ? kids(top) : [top])) for (const c of kids(v)) stack.push(c);
  while (stack.length) {
    const n = stack.pop();
    if (++lv > P.maxVisit || names.size >= P.maxLayerNames) { namesTruncated = true; break; }
    names.add(n.name);
    for (const c of kids(n)) stack.push(c);
  }
  let publishStatus = 'unknown';
  if (P.wantPublishStatus && top.remote !== true && typeof top.getPublishStatusAsync === 'function') {
    try {
      publishStatus = await Promise.race([
        top.getPublishStatusAsync(),
        new Promise((res) => setTimeout(() => res('unknown'), P.publishTimeoutMs)),
      ]);
    } catch (e) { publishStatus = 'unknown'; }
  }
  const variants = top.type === 'COMPONENT_SET' ? kids(top).filter((c) => c.type === 'COMPONENT') : [top];
  const comp = {
    nodeId: top.id, type: top.type, name: top.name, key: top.key || '',
    description: String(top.description || '').slice(0, 500),
    remote: top.remote === true, publishStatus: publishStatus, properties: properties,
    variantCount: variants.length, descendants: descendants, descendantsTruncated: truncated,
    layerNames: Array.from(names), layerNamesTruncated: namesTruncated,
  };
  if (top.type === 'COMPONENT_SET' && sample !== top) comp.defaultVariant = { id: sample.id, name: sample.name, values: variantValues(sample) };
  if (partial) comp.partial = partial;
  return comp;
}
for (const requested of P.ids) {
  let node = null;
  if (requested === null) {
    const sel = figma.currentPage.selection;
    if (!sel || sel.length === 0) {
      out.results.push({ requested: null, ok: false, code: 'CC_NODE_NOT_FOUND', error: 'Nothing is selected. Select a component, component set or instance in Figma, or pass nodeId.' });
      continue;
    }
    node = sel[0];
  } else {
    try { node = await figma.getNodeByIdAsync(requested); } catch (e) { node = null; }
    if (!node) {
      out.results.push({ requested: requested, ok: false, code: 'CC_NODE_NOT_FOUND', error: 'Node ' + requested + " wasn't found in " + figma.root.name + '.' });
      continue;
    }
  }
  const r = await resolveTop(node);
  const nodeInfo = { id: node.id, type: node.type, name: node.name };
  if (r.error) { out.results.push({ requested: requested, ok: false, code: r.code, error: r.error, node: nodeInfo }); continue; }
  const component = await describe(r);
  const m = r.main || null;
  const res = {
    requested: requested, ok: true, resolvedFrom: r.from, node: nodeInfo, component: component,
    main: m ? { id: m.id, key: m.key || '', remote: m.remote === true, name: m.name } : null,
    setKey: r.top.type === 'COMPONENT_SET' ? (r.top.key || '') : null,
  };
  if (r.maybeVariant) res.maybeVariant = true;
  out.results.push(res);
}
return out;
`;

export function buildContextScript(params: ContextScriptParams): string {
	const P = {
		ids: params.ids,
		maxDescendants: params.maxDescendants ?? LIMITS.contextMaxDescendants,
		maxLayerNames: params.maxLayerNames ?? LIMITS.contextMaxLayerNames,
		maxVisit: params.maxVisit ?? LIMITS.contextMaxVisit,
		wantPublishStatus: params.wantPublishStatus ?? true,
		publishTimeoutMs: params.publishTimeoutMs ?? 3000,
	};
	return `${SCRIPT_LABELS.context}\nconst P = ${jsonParam(P)};\n${COMMON}${CONTEXT_BODY}`;
}

export interface MapScriptParams {
	/** null = the current selection. */
	ids: string[] | null;
	maxInstances?: number;
	nestedDepth?: number;
	maxNestedPerInstance?: number;
	maxTexts?: number;
	maxTextChars?: number;
	maxVisit?: number;
	includeNested?: boolean;
}

const MAP_BODY = `
const state = { truncated: false, visits: 0 };
function over() { state.visits++; return state.visits > P.maxVisit; }
function mainRef(mc) {
  if (!mc) return null;
  const set = mc.parent && mc.parent.type === 'COMPONENT_SET' ? mc.parent : null;
  return { id: mc.id, name: mc.name, key: mc.key || '', remote: mc.remote === true, set: set ? { id: set.id, name: set.name, key: set.key || '' } : null };
}
function slotPropFor(n, props) {
  const refs = refsOf(n);
  if (refs.slotContentId) return base(refs.slotContentId);
  for (const k of Object.keys(props)) if (props[k].type === 'SLOT' && k === n.name) return k;
  return n.name;
}
async function inner(root, depth, props, cap) {
  const nested = [];
  const texts = [];
  const slots = [];
  const queue = kids(root).map((c) => ({ node: c, path: [] }));
  let head = 0;
  while (head < queue.length) {
    const it = queue[head++];
    const n = it.node;
    if (over()) { state.truncated = true; cap.truncated = true; break; }
    if (n.type === 'INSTANCE') {
      if (depth < P.nestedDepth && nested.length < P.maxNestedPerInstance) nested.push(await capture(n, depth + 1, it.path));
      else cap.truncated = true;
      continue;
    }
    if (n.type === 'TEXT') {
      if (texts.length < P.maxTexts) {
        let chars = '';
        try { chars = String(n.characters || ''); } catch (e) { chars = ''; }
        texts.push({ name: n.name, path: it.path, characters: chars.slice(0, P.maxTextChars) });
      } else cap.truncated = true;
    }
    if (n.type === 'SLOT') {
      const children = [];
      const sq = kids(n).map((c) => ({ node: c, path: it.path.concat([n.name]) }));
      let sh = 0;
      while (sh < sq.length) {
        const s = sq[sh++];
        if (over()) { state.truncated = true; cap.truncated = true; break; }
        if (s.node.type === 'INSTANCE') {
          if (depth < P.nestedDepth && children.length < P.maxNestedPerInstance) children.push(await capture(s.node, depth + 1, s.path));
          else cap.truncated = true;
          continue;
        }
        for (const c of kids(s.node)) sq.push({ node: c, path: s.path.concat([s.node.name]) });
      }
      slots.push({ name: n.name, prop: slotPropFor(n, props), children: children });
      continue;
    }
    for (const c of kids(n)) queue.push({ node: c, path: it.path.concat([n.name]) });
  }
  return { nested: nested, texts: texts, slots: slots };
}
async function capture(inst, depth, path) {
  let mc = null;
  try { mc = await inst.getMainComponentAsync(); } catch (e) { mc = null; }
  const props = {};
  const cp = instanceProps(inst);
  for (const k of Object.keys(cp)) { const v = cp[k]; if (v && TYPES[v.type]) props[base(k)] = { type: v.type, value: v.value }; }
  const refs = {};
  const rr = refsOf(inst);
  for (const f of Object.keys(rr)) refs[f] = base(rr[f]);
  const c = { id: inst.id, name: inst.name, path: path, visible: inst.visible !== false, kind: 'instance', main: mainRef(mc), props: props, refs: refs };
  const inn = await inner(inst, depth, props, c);
  c.nested = inn.nested; c.texts = inn.texts; c.slots = inn.slots;
  return c;
}
async function virtualOf(node) {
  const top = node.type === 'COMPONENT' && node.parent && node.parent.type === 'COMPONENT_SET' ? node.parent : node;
  const sample = node.type === 'COMPONENT_SET' ? sampleOf(node) : node;
  const defs = readDefs(top) || {};
  const vv = variantValues(sample);
  const props = {};
  for (const k of Object.keys(defs)) {
    const d = defs[k];
    if (!d || !TYPES[d.type]) continue;
    props[base(k)] = { type: d.type, value: d.type === 'VARIANT' && vv[k] !== undefined ? vv[k] : d.defaultValue };
  }
  const c = { id: node.id, name: node.name, path: [], visible: true, kind: 'component', main: mainRef(sample), props: props, refs: {} };
  const inn = await inner(sample, 0, props, c);
  c.nested = inn.nested; c.texts = inn.texts; c.slots = inn.slots;
  return c;
}
let roots = [];
if (P.ids) {
  for (const id of P.ids) {
    let n = null;
    try { n = await figma.getNodeByIdAsync(id); } catch (e) { n = null; }
    if (!n) return { error: 'Node ' + id + " wasn't found in " + figma.root.name + '.' };
    roots.push(n);
  }
} else {
  roots = figma.currentPage.selection.slice();
  if (!roots.length) return { error: 'Nothing is selected. Select a frame or instances in Figma, or pass nodeId.' };
}
const instances = [];
const queue = roots.map((n) => ({ node: n, path: [], root: true }));
let head = 0;
while (head < queue.length) {
  const it = queue[head++];
  const n = it.node;
  if (over()) { state.truncated = true; break; }
  if (n.type === 'INSTANCE') {
    if (instances.length >= P.maxInstances) { state.truncated = true; break; }
    instances.push(await capture(n, 0, it.path));
    if (!P.includeNested) continue;
  } else if (it.root && (n.type === 'COMPONENT_SET' || n.type === 'COMPONENT')) {
    if (instances.length >= P.maxInstances) { state.truncated = true; break; }
    instances.push(await virtualOf(n));
    continue;
  }
  for (const c of kids(n)) queue.push({ node: c, path: it.path.concat([n.name]), root: false });
}
return { fileKey: figma.fileKey || null, fileName: figma.root.name, instances: instances, truncated: state.truncated };
`;

export function buildMapScript(params: MapScriptParams): string {
	const P = {
		ids: params.ids,
		maxInstances: params.maxInstances ?? LIMITS.mapDefaultInstances,
		nestedDepth: params.nestedDepth ?? LIMITS.mapNestedDepth,
		maxNestedPerInstance:
			params.maxNestedPerInstance ?? LIMITS.mapNestedPerInstance,
		maxTexts: params.maxTexts ?? LIMITS.mapMaxTexts,
		maxTextChars: params.maxTextChars ?? LIMITS.mapTextChars,
		maxVisit: params.maxVisit ?? LIMITS.contextMaxVisit,
		includeNested: params.includeNested ?? false,
	};
	return `${SCRIPT_LABELS.map}\nconst P = ${jsonParam(P)};\n${COMMON}${MAP_BODY}`;
}

export interface InventoryScriptParams {
	maxComponents?: number;
	wantPublishStatus?: boolean;
	publishBudgetMs?: number;
	/** Per-call getPublishStatusAsync timer (also capped by the budget). */
	publishTimeoutMs?: number;
}

const INVENTORY_BODY = `
await figma.loadAllPagesAsync();
const all = figma.root.findAllWithCriteria({ types: ['COMPONENT_SET', 'COMPONENT'] });
const items = [];
const nodes = [];
let truncated = false;
for (const n of all) {
  if (n.type === 'COMPONENT' && n.parent && n.parent.type === 'COMPONENT_SET') continue;
  if (items.length >= P.maxComponents) { truncated = true; break; }
  let page = n;
  while (page && page.type !== 'PAGE') page = page.parent;
  const defs = readDefs(n);
  items.push({
    id: n.id, type: n.type, name: n.name, key: n.key || '', page: page ? page.name : null,
    description: String(n.description || '').slice(0, 200), private: /^[._]/.test(n.name),
    propertyCount: defs ? Object.keys(defs).length : 0, publishStatus: 'unknown',
  });
  nodes.push(n);
}
let publishStatusComplete = !P.wantPublishStatus;
if (P.wantPublishStatus) {
  const deadline = Date.now() + P.publishBudgetMs;
  const TIMED_OUT = {};
  let timedOut = false;
  let i = 0;
  for (; i < items.length && Date.now() < deadline; i += 25) {
    const batch = [];
    for (let j = i; j < Math.min(i + 25, items.length); j++) {
      batch.push((async () => {
        // Each call races its own timer, capped by what's left of the budget,
        // so one stalled call can't hold the batch (and the audit) past it.
        const ms = Math.max(0, Math.min(P.publishTimeoutMs, deadline - Date.now()));
        let timer = null;
        try {
          const r = await Promise.race([
            nodes[j].getPublishStatusAsync(),
            new Promise((res) => { timer = setTimeout(() => res(TIMED_OUT), ms); }),
          ]);
          if (r === TIMED_OUT) { timedOut = true; items[j].publishStatus = 'unknown'; }
          else items[j].publishStatus = r;
        } catch (e) { items[j].publishStatus = 'unknown'; }
        if (timer !== null) clearTimeout(timer);
      })());
    }
    await Promise.all(batch);
  }
  publishStatusComplete = i >= items.length && !timedOut;
}
return { fileKey: figma.fileKey || null, fileName: figma.root.name, components: items, truncated: truncated, publishStatusComplete: publishStatusComplete };
`;

export function buildInventoryScript(params: InventoryScriptParams): string {
	const P = {
		maxComponents: params.maxComponents ?? 2000,
		wantPublishStatus: params.wantPublishStatus ?? true,
		publishBudgetMs: params.publishBudgetMs ?? 20_000,
		publishTimeoutMs: params.publishTimeoutMs ?? 3000,
	};
	return `${SCRIPT_LABELS.inventory}\nconst P = ${jsonParam(P)};\n${COMMON}${INVENTORY_BODY}`;
}

const KEY_LOOKUP_BODY = `
const want = new Set(P.keys);
await figma.loadAllPagesAsync();
const found = {};
for (const n of figma.root.findAllWithCriteria({ types: ['COMPONENT_SET', 'COMPONENT'] })) {
  if (!n.key || !want.has(n.key)) continue;
  found[n.key] = n.type === 'COMPONENT' && n.parent && n.parent.type === 'COMPONENT_SET'
    ? { nodeId: n.id, setNodeId: n.parent.id }
    : { nodeId: n.id };
}
return { fileKey: figma.fileKey || null, found: found };
`;

export function buildKeyLookupScript(params: { keys: string[] }): string {
	return `${SCRIPT_LABELS.keyLookup}\nconst P = ${jsonParam({ keys: params.keys })};\n${COMMON}${KEY_LOOKUP_BODY}`;
}

/** Bridge timeouts per script (spec §4.8). */
export const SCRIPT_TIMEOUTS = {
	context: (ids: number) => 30_000 + 5_000 * ids,
	map: 60_000,
	inventory: 120_000,
	keyLookup: 60_000,
} as const;
