/**
 * Generated plugin scripts (spec §14.2–§14.5, §14.7, §15) for the Desktop Bridge's
 * EXECUTE_CODE handler, which wraps them as `(async function() {\n<code>\n})()`.
 *
 * Rules every script follows:
 * - All data enters through one literal: `const P = JSON.parse(<literal>)`,
 *   where the literal is JSON.stringify(JSON.stringify(payload)) with U+2028,
 *   U+2029, every "(" and the first letter of every "import" escaped (see
 *   sandboxSafeLiteral). User text never becomes code.
 * - No script text contains "import" followed by "(", "//" or "/*" (Figma's
 *   sandbox rejects the whole script; tests scan every body and generated
 *   script).
 * - ES2017 plus async/await only (tests/diagrams/script-syntax.ts checks it):
 *   no optional chaining, `??`, logical assignment, binding-less catch,
 *   object spread/rest, BigInt, numeric separators or class fields. The
 *   bodies below are String.raw templates with no interpolation, so a
 *   backslash in them reaches the plugin exactly as written.
 * - Results are plain JSON; maps keyed by element keys use Object.create(null)
 *   or arrays of pairs. Temporary nodes are removed in `finally`.
 * - `figma.editorType`, never the plugin's internal `__editorType`.
 */

import { FONT_FALLBACKS, FONT_KEYS, FONT_SET, type FontKey, type FontName } from "./fonts.js";
import type { MeasureText } from "./measure.js";
import type { DiagramPlan } from "./plan.js";

export const NAMESPACE = "figmaconsole";

/**
 * Makes a JS string literal (JSON.stringify output) safe to embed in a plugin
 * script. U+2028/U+2029 are escaped (line terminators in older engines).
 *
 * Figma's plugin sandbox refuses a whole script whose text looks like a
 * dynamic import, even inside a string ("Syntax error: possible import
 * expression rejected around line N", live in Design files). That message is
 * the realms-shim rejectImportExpressions check, whose pattern is
 * \bimport\s*(?:\(|\/[/*]): "import" followed by "(", or by "//" or "/*" with
 * no "(" anywhere. Mermaid labels, titles, notes, section names and stored
 * source can hold any of those. So the keyword itself is broken up: the first
 * letter of every "import", in any case, is written as the escape
 * backslash-u-0069 (or -0049 for "I"), which leaves no "import" in the script
 * text for any follower to complete. Every "(" is also written as
 * backslash-u-0028, as before. In a JSON.stringify literal neither "(" nor
 * "i"/"I" is ever part of an escape sequence (JSON escapes are \", \\, \b, \f,
 * \n, \r, \t and \u with lowercase hex digits), so the literal still decodes
 * to the same value. measure.ts counts batch bytes through this function.
 */
export function sandboxSafeLiteral(literal: string): string {
	return literal
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029")
		.replace(/\(/g, "\\u0028")
		.replace(/import/gi, (m) => (m[0] === "i" ? "\\u0069" : "\\u0049") + m.slice(1));
}

/** The payload as a JS string literal holding its JSON (double stringify, then sandboxSafeLiteral). */
export function scriptLiteral(payload: unknown): string {
	return sandboxSafeLiteral(JSON.stringify(JSON.stringify(payload)));
}

function header(payload: unknown): string {
	return "const P = JSON.parse(" + scriptLiteral(payload) + ");\nconst NS = '" + NAMESPACE + "';\n";
}

/**
 * Shared by every script, so tagging, edit detection and the edits hash agree
 * by construction: readTag, isGenuine, styleString, nodeText, normText,
 * computeEdits, canonEdits, hash32 (FNV-1a over UTF-16 units, the same
 * definition as ids.ts hash32), pageOf, plus small helpers.
 */
export const COMMON = String.raw`
function readData(node, key) { try { return String(node.getSharedPluginData(NS, key) || ''); } catch (e) { return ''; } }
// The same envelope board-data.ts accepts (k 1-300 chars, a node id, an integer revision 0-1e6, at most
// 1,024 UTF-8 bytes), so the plugin never treats as genuine a tag the server would drop, and nothing a
// tampered tag carries can overflow a result schema.
function readTag(node) {
  const raw = readData(node, 'dgmTag');
  if (!raw || raw.length > 1024 || utf8Len(raw) > 1024) return null;
  try {
    const t = JSON.parse(raw);
    if (!t || typeof t !== 'object') return null;
    if (typeof t.k !== 'string' || t.k.length < 1 || t.k.length > 300) return null;
    if (typeof t.i !== 'string' || !/^[0-9]+[:-][0-9]+$/.test(t.i)) return null;
    if (!validRevision(t.r)) return null;
    return t;
  } catch (e) { return null; }
}
function validRevision(r) { return typeof r === 'number' && r === Math.floor(r) && r >= 0 && r <= 1000000; }
function validKey(k) { return typeof k === 'string' && k.length >= 1 && k.length <= 300; }
function clipName(v) { return String(v).slice(0, 500); }
function isGenuine(node, tag) { return !!tag && tag.i === node.id; }
function hex2(v) { const n = Math.round(Math.max(0, Math.min(1, Number(v) || 0)) * 255); return (n < 16 ? '0' : '') + n.toString(16).toUpperCase(); }
function paintHex(paints) {
  if (!paints || typeof paints !== 'object' || typeof paints.length !== 'number') return '-';
  for (let i = 0; i < paints.length; i++) {
    const p = paints[i];
    if (p && p.type === 'SOLID' && p.visible !== false && p.color) return '#' + hex2(p.color.r) + hex2(p.color.g) + hex2(p.color.b);
  }
  return '-';
}
function numStr(v) { return typeof v === 'number' ? String(Math.round(v * 100) / 100) : 'm'; }
function styleString(node) {
  try {
    switch (node.type) {
      case 'SHAPE_WITH_TEXT': return 'f' + paintHex(node.fills) + '|s' + paintHex(node.strokes) + '|t' + paintHex(node.text.fills);
      // The line type (straight, elbowed, curved) is part of how a connector looks, so changing it is a restyle.
      case 'CONNECTOR': return 's' + paintHex(node.strokes) + '|c' + node.connectorStartStrokeCap + ',' + node.connectorEndStrokeCap + '|d' + (node.dashPattern && node.dashPattern.length ? 1 : 0) + '|w' + numStr(node.strokeWeight) + '|l' + node.connectorLineType;
      case 'STICKY': return 'f' + paintHex(node.fills);
      case 'SECTION': return 'f' + paintHex(node.fills);
      case 'TEXT': return 't' + paintHex(node.fills);
      case 'RECTANGLE': return 'f' + paintHex(node.fills) + '|s' + paintHex(node.strokes);
      case 'LINE': return 's' + paintHex(node.strokes);
      case 'TABLE': return 'f' + paintHex(node.cellAt(0, 0).fills);
    }
  } catch (e) {}
  return '';
}
function nodeText(node) {
  try {
    if (node.type === 'SHAPE_WITH_TEXT' || node.type === 'STICKY' || node.type === 'CONNECTOR') return String(node.text.characters);
    if (node.type === 'TEXT') return String(node.characters);
    if (node.type === 'TABLE') {
      const rows = [];
      for (let r = 0; r < node.numRows; r++) {
        const row = [];
        for (let c = 0; c < node.numColumns; c++) row.push(String(node.cellAt(r, c).text.characters));
        rows.push(row);
      }
      return JSON.stringify(rows);
    }
  } catch (e) {}
  return null;
}
function normText(s) { return String(s).replace(/\r\n|\r|\u2028|\u2029/g, '\n'); }
function utf8Len(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff) { n += 4; i++; }
    else n += 3;
  }
  return n;
}
function hash32(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
function pageOf(node) { let n = node; while (n && n.type !== 'PAGE') n = n.parent; return n || null; }
// Which of the diagram's nodes a connector end is attached to: its element key, '' for a floating end (FigJam
// reads one back with the page's id), '?' for a node outside the diagram. keyOf maps node ids to element keys.
function endKey(ep, keyOf) {
  if (!ep || typeof ep !== 'object' || typeof ep.endpointNodeId !== 'string' || ep.endpointNodeId === figma.currentPage.id) return '';
  const k = keyOf[ep.endpointNodeId];
  return typeof k === 'string' ? k : '?';
}
// What a connector joins: [start key, end key] as endKey reads them, or null when FigJam won't say.
function endKeys(c, keyOf) {
  let s = null; let e = null;
  try { s = c.connectorStart; e = c.connectorEnd; } catch (x) { return null; }
  return [endKey(s, keyOf), endKey(e, keyOf)];
}
// The ends a connector was built with (dgmEnds, written at the build's read-back), or null.
function readEnds(c) {
  const raw = readData(c, 'dgmEnds');
  if (!raw || raw.length > 1000) return null;
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'string' ? v : null;
  } catch (e) { return null; }
}
function idSet(lists) {
  const s = Object.create(null);
  for (let i = 0; i < lists.length; i++) for (let j = 0; j < lists[i].length; j++) s[lists[i][j].id] = true;
  return s;
}
// The outermost node in node's ancestor chain (node included) whose id is in set, or null. Removing the old diagram
// removes that node's whole subtree, so nothing that has to survive a replace may be put inside it.
function topmostIn(node, set) {
  let top = null; let n = node; let guard = 0;
  while (n && n.type !== 'PAGE' && n.type !== 'DOCUMENT' && guard++ < 1000) { if (set[n.id]) top = n; n = n.parent; }
  return top;
}
function absOf(node) {
  if (!node || node.type === 'PAGE' || node.type === 'DOCUMENT') return { x: 0, y: 0 };
  const t = node.absoluteTransform;
  return { x: t[0][2], y: t[1][2] };
}
function rectOf(bb) { return bb ? [Math.round(bb.x), Math.round(bb.y), Math.round(bb.width), Math.round(bb.height)] : null; }
function canon(v) {
  if (Array.isArray(v)) { const a = v.map(canon); a.sort(); return '[' + a.join(',') + ']'; }
  if (v && typeof v === 'object') {
    const ks = Object.keys(v).sort();
    const parts = [];
    for (let i = 0; i < ks.length; i++) parts.push(JSON.stringify(ks[i]) + ':' + canon(v[ks[i]]));
    return '{' + parts.join(',') + '}';
  }
  return JSON.stringify(v === undefined ? null : v);
}
function canonEdits(edits) { return canon(edits); }
async function breathe(i) { if (i % 100 === 99) { await new Promise(function (r) { setTimeout(r, 0); }); } }
function dgmNodes(cap) {
  let found = [];
  try { found = figma.currentPage.findAllWithCriteria({ sharedPluginData: { namespace: NS, keys: ['dgm'] } }); } catch (e) { found = []; }
  return typeof cap === 'number' && found.length > cap ? found.slice(0, cap) : found;
}
// exclude: ids to leave out (the nodes a build just created); list: a pre-scanned dgm list (read's list mode).
function diagramScope(diagramId, revision, rootNode, exclude, list) {
  const genuine = []; const stale = []; const copies = [];
  const found = list || dgmNodes();
  for (let i = 0; i < found.length; i++) {
    const n = found[i];
    if (exclude && exclude[n.id]) continue;
    if (readData(n, 'dgm') !== diagramId) continue;
    const t = readTag(n);
    if (!isGenuine(n, t)) { copies.push(n); continue; }
    if (t.r < revision) stale.push(n); else genuine.push(n);
  }
  return { diagramId: diagramId, revision: revision, root: rootNode || null, genuine: genuine, stale: stale, copies: copies };
}
// A copy's scope: the copy root and its descendants tagged with the original diagram id at the copied
// revision that aren't genuine nodes of it (someone may have dragged an original node into the copy; that one
// stays the original's). Inside a copy every node is a copy, so an older revision can't be told apart from a
// shape people duplicated before copying: those count as added and are kept, never deleted as stale.
function copyScope(diagramId, revision, rootNode, exclude) {
  const genuine = [];
  let all = [rootNode];
  try { if (typeof rootNode.findAll === 'function') all = all.concat(rootNode.findAll(function () { return true; })); } catch (e) {}
  const inCopy = Object.create(null);
  for (let i = 0; i < all.length; i++) {
    const n = all[i];
    inCopy[n.id] = true;
    if (exclude && exclude[n.id]) continue;
    if (readData(n, 'dgm') !== diagramId) continue;
    const t = readTag(n);
    if (!t || isGenuine(n, t)) continue;
    if (t.r >= revision || n === rootNode) genuine.push(n);
  }
  // Element keys of the same diagram's nodes outside the copy: a copied connector can still be attached to the
  // original's node of the same key, which is what it was built with, not something people re-attached.
  const outsideKeys = Object.create(null);
  const found = dgmNodes();
  for (let i = 0; i < found.length; i++) {
    const n = found[i];
    if (inCopy[n.id] || readData(n, 'dgm') !== diagramId) continue;
    const t = readTag(n);
    if (t) outsideKeys[n.id] = t.k;
  }
  return { diagramId: diagramId, revision: revision, root: rootNode, genuine: genuine, stale: [], copies: [], outsideKeys: outsideKeys };
}
// An out-of-range revision makes the meta invalid (as board-data.ts treats it), so the diagram resolves by its
// tags instead (metaLost) rather than reporting every node stale or overflowing a result schema.
function readMeta(node) {
  const raw = readData(node, 'dgmMeta');
  if (!raw || raw.length > 100000) return null;
  try {
    const m = JSON.parse(raw);
    return m && typeof m === 'object' && typeof m.diagramId === 'string' && validRevision(m.revision) ? m : null;
  } catch (e) { return null; }
}
function metaRevision(m) { return m && typeof m.revision === 'number' ? m.revision : 0; }
// A genuine root (or container-none anchor) carries meta that names its own id; a copy's names the original's.
function isMetaRoot(node, m) { return !!m && (m.rootId === node.id || m.anchorId === node.id); }
function metaNodes() {
  try { return figma.currentPage.findAllWithCriteria({ sharedPluginData: { namespace: NS, keys: ['dgmMeta'] } }); } catch (e) { return []; }
}
function genuineFound(diagramId, metaNode, meta) {
  const isRoot = !!meta && meta.rootId === metaNode.id;
  return { ok: true, diagramId: diagramId, scope: 'genuine', metaNode: metaNode, meta: meta, root: isRoot ? metaNode : null,
           revision: metaRevision(meta), metaLost: false, copyOf: null };
}
// Resolves a diagramId (dgm_…) or a node id to a diagram on the current page (spec §6.2). Read-only.
async function resolveDiagram(target, depth) {
  if (/^dgm_[a-z0-9]{10}$/.test(target)) {
    const metas = metaNodes();
    let best = null; const copies = [];
    for (let i = 0; i < metas.length; i++) {
      const m = readMeta(metas[i]);
      if (!m || m.diagramId !== target) continue;
      if (isMetaRoot(metas[i], m)) { if (!best || metaRevision(m) > metaRevision(best.meta)) best = { node: metas[i], meta: m }; }
      else copies.push(metas[i].id);
    }
    if (best) return genuineFound(target, best.node, best.meta);
    const found = dgmNodes(20000);
    let rev = -1; let count = 0;
    for (let i = 0; i < found.length; i++) {
      const n = found[i];
      if (readData(n, 'dgm') !== target) continue;
      const t = readTag(n);
      if (!isGenuine(n, t)) continue;
      count++;
      if (t.r > rev) rev = t.r;
    }
    if (count > 0) return { ok: true, diagramId: target, scope: 'genuine', metaNode: null, meta: null, root: null, revision: rev, metaLost: true, copyOf: null };
    return { ok: false, reason: copies.length ? 'only-copies' : 'not-found', copies: copies.slice(0, 20) };
  }
  let node = null;
  try { node = await figma.getNodeByIdAsync(target); } catch (e) { node = null; }
  if (!node || node.removed || node.type === 'PAGE' || node.type === 'DOCUMENT') return { ok: false, reason: 'not-found', copies: [] };
  const pg = pageOf(node);
  if (!pg || pg.id !== figma.currentPage.id) return { ok: false, reason: 'off-page', pageName: pg ? clipName(pg.name) : null, copies: [] };
  const ownDgm = readData(node, 'dgm');
  const ownTag = readTag(node);
  let a = node; let am = null;
  while (a && a.type !== 'PAGE' && a.type !== 'DOCUMENT') { const m = readMeta(a); if (m) { am = m; break; } a = a.parent; }
  // A node of one diagram nested inside another diagram's section belongs to its own diagram.
  if (ownDgm && (!am || am.diagramId !== ownDgm)) {
    if (isGenuine(node, ownTag) && !depth) return resolveDiagram(ownDgm, 1);
    return { ok: false, reason: 'copy-node', copyOf: ownDgm, copies: [] };
  }
  if (am) {
    if (isMetaRoot(a, am)) return genuineFound(am.diagramId, a, am);
    return { ok: true, diagramId: am.diagramId, scope: 'copy', metaNode: a, meta: am, root: a, revision: metaRevision(am), metaLost: false, copyOf: am.diagramId };
  }
  return { ok: false, reason: 'not-diagram', copies: [] };
}
function scopeOf(res, exclude) {
  return res.scope === 'copy' ? copyScope(res.diagramId, res.revision, res.root, exclude) : diagramScope(res.diagramId, res.revision, res.root, exclude);
}
// Genuine nodes whose parent isn't in the scope: the diagram's top level (container none).
function topLevelOf(sc) {
  const ids = Object.create(null);
  for (let i = 0; i < sc.genuine.length; i++) ids[sc.genuine[i].id] = true;
  const top = [];
  for (let i = 0; i < sc.genuine.length; i++) { const n = sc.genuine[i]; if (!n.parent || !ids[n.parent.id]) top.push(n); }
  return top;
}
function unionOf(nodes) {
  let u = null;
  for (let i = 0; i < nodes.length; i++) {
    let r = null;
    try { r = rectOf(nodes[i].absoluteBoundingBox); } catch (e) { r = null; }
    if (!r) continue;
    if (!u) { u = r; continue; }
    const x = Math.min(u[0], r[0]); const y = Math.min(u[1], r[1]);
    u = [x, y, Math.max(u[0] + u[2], r[0] + r[2]) - x, Math.max(u[1] + u[3], r[1] + r[3]) - y];
  }
  return u;
}
function capEdits(e, max) {
  const out = { foreignConnectors: e.foreignConnectors, staleNodes: e.staleNodes, deletedUnknown: e.deletedUnknown,
                counts: { textChanged: e.textChanged.length, moved: e.moved.length, resized: e.resized.length, restyled: e.restyled.length,
                          reconnected: e.reconnected.length, deleted: e.deleted ? e.deleted.length : 0, added: e.added.length } };
  const lists = ['textChanged', 'moved', 'resized', 'restyled', 'reconnected', 'deleted', 'added'];
  for (let i = 0; i < lists.length; i++) {
    const k = lists[i]; const v = e[k];
    if (v === null) { out[k] = null; continue; }
    out[k] = v.slice(0, max);
    if (v.length > max) out[k + 'Count'] = v.length;
  }
  return out;
}
// Everything a replace (measure survey) or a read needs about one diagram (spec §14.2 step 5).
async function surveyDiagram(target, maxList) {
  const res = await resolveDiagram(target, 0);
  if (!res.ok) return res;
  const sc = scopeOf(res, null);
  const edits = computeEdits(sc, res.meta);
  const out = { ok: true, diagramId: res.diagramId, scope: res.scope, copyOf: res.copyOf, rootId: res.root ? res.root.id : null,
                metaNodeId: res.metaNode ? res.metaNode.id : null, meta: res.metaNode ? readData(res.metaNode, 'dgmMeta').slice(0, 100000) : null,
                metaLost: res.metaLost, revision: res.revision, rootAbs: null, union: null, parentId: null, parentType: null, index: -1,
                editsHash: hash32(canonEdits(edits)), edits: capEdits(edits, maxList),
                counts: { genuine: sc.genuine.length, stale: sc.stale.length, copies: sc.copies.length, added: edits.added.length, foreignConnectors: edits.foreignConnectors } };
  const top = res.root ? [res.root] : topLevelOf(sc);
  const anchor = res.root || res.metaNode || top[0] || null;
  if (res.root) { const a = absOf(res.root); out.rootAbs = [a.x, a.y]; }
  out.union = unionOf(top);
  // Container none: where the content box starts. Connectors are left out, as the plan's content box leaves them
  // out: their boxes follow FigJam's routing (a side-magnet stub, a self-loop), so counting them moves the diagram.
  if (!res.root) out.contentOrigin = unionOf(top.filter(function (n) { return n.type !== 'CONNECTOR'; }));
  if (anchor && anchor.parent) {
    // The new diagram goes where the old one sits, but never inside a node of the old one (genuine or stale): people
    // can drag the anchor's section into another of the diagram's sections, and removing that one would remove the
    // new diagram with it. So it goes beside the outermost old node in the anchor's chain.
    const at = topmostIn(anchor, idSet([sc.genuine, sc.stale])) || anchor;
    const p = at.parent;
    if (p) {
      out.parentType = String(p.type);
      if (p.type !== 'PAGE') out.parentId = p.id;
      try { out.index = p.children.indexOf(at); } catch (e) { out.index = -1; }
    }
  }
  return out;
}
function computeEdits(scope, meta) {
  const ids = Object.create(null);
  // Element key of every node in the scope (and, for a copy, of the original's nodes), for connector ends;
  // keyIn: the keys the scope still has.
  const keyOf = Object.create(null);
  const keyIn = Object.create(null);
  if (scope.outsideKeys) for (const id in scope.outsideKeys) keyOf[id] = scope.outsideKeys[id];
  const tags = [];
  for (let i = 0; i < scope.genuine.length; i++) {
    const n = scope.genuine[i];
    const t = readTag(n);
    ids[n.id] = true;
    tags.push(t);
    if (t) { keyOf[n.id] = t.k; keyIn[t.k] = true; }
  }
  // Stale leftovers inside the root are the next replace's to remove, never something people added.
  const staleIds = Object.create(null);
  for (let i = 0; i < scope.stale.length; i++) staleIds[scope.stale[i].id] = true;
  const found = Object.create(null);
  const seenConn = Object.create(null);
  const textChanged = []; const moved = []; const resized = []; const restyled = []; const reconnected = []; const added = [];
  let foreignConnectors = 0;
  const rootId = scope.root ? scope.root.id : null;
  for (let i = 0; i < scope.genuine.length; i++) {
    const n = scope.genuine[i];
    const t = tags[i];
    if (!t) continue;
    found[t.k] = true;
    const isRoot = n.id === rootId || t.k === 'root';
    const stored = readData(n, 'dgmText');
    if (stored !== '') {
      const cur = nodeText(n);
      if (cur !== null && normText(cur) !== normText(stored)) {
        const logical = readData(n, 'dgmLabel');
        textChanged.push({ key: t.k, from: (logical || stored).slice(0, 200), to: cur.slice(0, 200) });
      }
    } else {
      // Text over the dgmText cap (a large ER table holds the JSON of all its cells): only its hash was stored.
      const storedHash = readData(n, 'dgmTextHash');
      if (storedHash !== '') {
        const cur = nodeText(n);
        if (cur !== null && hash32(normText(cur)) !== storedHash) textChanged.push({ key: t.k, from: '', to: cur.slice(0, 200) });
      }
    }
    // A section's name is its label on the board: a subgraph's title, or the root's diagram title.
    if (n.type === 'SECTION') {
      const storedName = readData(n, 'dgmName');
      if (storedName !== '') {
        let cur = null;
        try { cur = String(n.name); } catch (e) { cur = null; }
        if (cur !== null && cur !== storedName) textChanged.push({ key: t.k, from: storedName.slice(0, 200), to: cur.slice(0, 200) });
      }
    }
    if (n.type !== 'CONNECTOR' && !isRoot && t.p && t.p.length === 4) {
      const par = n.parent;
      const pt = par && ids[par.id] ? readTag(par) : null;
      const pk = pt ? pt.k : '';
      if (Math.abs(n.x - t.p[0]) > 2 || Math.abs(n.y - t.p[1]) > 2 || pk !== (t.pk || '')) moved.push(t.k);
      const dw = n.width - t.p[2];
      const dh = n.height - t.p[3];
      if (n.type === 'SECTION') { if (dw < -2 || dh < -2) resized.push(t.k); }
      else if (Math.abs(dw) > 2 || Math.abs(dh) > 2) resized.push(t.k);
    }
    let restyle = false;
    if (typeof t.s === 'string') {
      const cur = styleString(n);
      // A connector tagged before the line type joined its style string has none to compare.
      const l = cur.lastIndexOf('|l');
      restyle = cur !== t.s && !(n.type === 'CONNECTOR' && l >= 0 && t.s.indexOf('|l') < 0 && cur.slice(0, l) === t.s);
    }
    // The shape people see is part of its style: a rectangle turned into a diamond reads back as a decision.
    if (!restyle && n.type === 'SHAPE_WITH_TEXT' && typeof t.st === 'string') {
      let st = null;
      try { st = String(n.shapeType); } catch (e) { st = null; }
      if (st !== null && st !== t.st) restyle = true;
    }
    if (restyle) restyled.push(t.k);
    // A connector people re-attached to another node (or detached) joins different things now.
    if (n.type === 'CONNECTOR') {
      const was = readEnds(n);
      const now = was ? endKeys(n, keyOf) : null;
      if (was && now) {
        for (let j = 0; j < 2; j++) {
          if (now[j] === was[j]) continue;
          // An end left loose because people deleted the node it was on: that deletion is the edit (deleted).
          if ((now[j] === '' || now[j] === '?') && was[j] !== '' && was[j] !== '?' && !keyIn[was[j]]) continue;
          reconnected.push(t.k);
          break;
        }
      }
    }
    if (n.type !== 'CONNECTOR') {
      let ac = [];
      try { ac = n.attachedConnectors || []; } catch (e) { ac = []; }
      for (let j = 0; j < ac.length; j++) {
        if (!ids[ac[j].id] && !seenConn[ac[j].id]) { seenConn[ac[j].id] = true; foreignConnectors++; }
      }
    }
  }
  let deleted = null;
  let deletedUnknown = true;
  // The key list is board data: only well-formed keys count (board-data.ts drops a list with any other entry).
  let keysOk = !!meta && meta.keysStored !== false && Array.isArray(meta.keys) && meta.keys.length <= 6000;
  if (keysOk) for (let i = 0; i < meta.keys.length; i++) if (!validKey(meta.keys[i])) { keysOk = false; break; }
  if (keysOk) {
    deleted = [];
    deletedUnknown = false;
    for (let i = 0; i < meta.keys.length; i++) if (!found[meta.keys[i]]) deleted.push(meta.keys[i]);
  }
  if (scope.root && !scope.root.removed && typeof scope.root.findAll === 'function') {
    const all = scope.root.findAll(function () { return true; });
    for (let i = 0; i < all.length; i++) {
      const n = all[i];
      if (!ids[n.id] && !staleIds[n.id]) added.push({ id: n.id, type: n.type, text: (nodeText(n) || '').slice(0, 200) });
    }
  }
  return { textChanged: textChanged, moved: moved, resized: resized, restyled: restyled, reconnected: reconnected, deleted: deleted, deletedUnknown: deletedUnknown,
           added: added, foreignConnectors: foreignConnectors, staleNodes: scope.stale.length };
}
// People's edits that a replace overwrites (spec §15.2): the gate asks first when any of these is non-empty.
function editedCount(e) { return e.textChanged.length + e.moved.length + e.resized.length + e.restyled.length + e.reconnected.length; }
function applyView(view, nodes) {
  try { if (view && view.select) figma.currentPage.selection = nodes; } catch (e) {}
  try { if (view && view.zoom && nodes.length) figma.viewport.scrollAndZoomIntoView(nodes); } catch (e) {}
}
`;

const EDITOR_CHECK = String.raw`
if (figma.editorType !== 'figjam') return { ok: false, code: 'NOT_FIGJAM', editorType: String(figma.editorType).slice(0, 40), fileName: String(figma.root.name).slice(0, 500) };
`;

// ---------------------------------------------------------------------------
// Measure (§14.2)
// ---------------------------------------------------------------------------

export interface MeasurePayload {
	texts: MeasureText[];
	/** Run the capability probes (first batch only). */
	probes: boolean;
	/** Skip the probes when the open file's key equals this (the server has them cached). */
	probesFor: string | null;
	/** Board survey (first batch only). */
	survey: { near?: string; inside?: string; maxItems: number } | null;
	fontKeys: FontKey[];
	fontSet: Record<FontKey, FontName>;
	fallbacks: Record<FontKey, FontKey[]>;
	/** Replace survey (§14.2 step 5): resolve this diagram and classify its nodes. Read-only. */
	diagram?: { target: string; maxList: number } | null;
}

export function measurePayload(texts: MeasureText[], first: { probesFor: string | null; near?: string; inside?: string } | null): MeasurePayload {
	const fontSet = {} as Record<FontKey, FontName>;
	const fallbacks = {} as Record<FontKey, FontKey[]>;
	for (const k of FONT_KEYS) {
		fontSet[k] = { family: FONT_SET[k].family, style: FONT_SET[k].style };
		fallbacks[k] = [...FONT_FALLBACKS[k]];
	}
	const survey = first ? { maxItems: 3_000, ...(first.near ? { near: first.near } : {}), ...(first.inside ? { inside: first.inside } : {}) } : null;
	return { texts, probes: first !== null, probesFor: first ? first.probesFor : null, survey, fontKeys: [...FONT_KEYS], fontSet, fallbacks };
}

/**
 * The replace survey on its own: no texts, probes or board survey. It runs
 * before anything else because the stored source and options it returns decide
 * what gets parsed and measured.
 */
export function replaceSurveyPayload(target: string, maxList = 200): MeasurePayload {
	return { ...measurePayload([], null), diagram: { target, maxList } };
}

const MEASURE_BODY = String.raw`
const out = { ok: true, editorType: 'figjam', fileName: clipName(figma.root.name), pageName: clipName(figma.currentPage.name),
              pageId: String(figma.currentPage.id), fileKey: typeof figma.fileKey === 'string' ? figma.fileKey : null,
              fonts: null, fontsLoaded: null, fontFallbacks: [], defaultFont: null, metrics: [], measureFailures: 0, probes: null, survey: null };
const temp = [];
async function pause() { await new Promise(function (r) { setTimeout(r, 0); }); }
async function target(id, wantChildren) {
  let n = null;
  try { n = await figma.getNodeByIdAsync(id); } catch (e) { n = null; }
  if (!n || n.type === 'DOCUMENT' || n.type === 'PAGE') return { id: id, found: false };
  const pg = pageOf(n);
  const t = { id: id, found: true, type: String(n.type), onPage: !!pg && pg.id === figma.currentPage.id, pageName: pg ? clipName(pg.name) : null,
              rect: rectOf(n.absoluteBoundingBox) };
  if (wantChildren && n.type === 'SECTION' && n.children) {
    t.children = [];
    for (let i = 0; i < n.children.length && i < 3000; i++) { const r = rectOf(n.children[i].absoluteBoundingBox); if (r) t.children.push(r); }
  }
  return t;
}
async function survey(S) {
  const vb = figma.viewport.bounds;
  const res = { viewport: [vb.x, vb.y, vb.width, vb.height], items: [], truncated: false, near: null, inside: null };
  const kids = figma.currentPage.children;
  for (let i = 0; i < kids.length; i++) {
    if (res.items.length >= S.maxItems) { res.truncated = true; break; }
    const r = rectOf(kids[i].absoluteBoundingBox);
    if (r) res.items.push(r);
  }
  if (S.near) res.near = await target(S.near, false);
  if (S.inside) res.inside = await target(S.inside, true);
  return res;
}
async function probe(eff) {
  const pr = { connectToSection: { auto: false, side: false }, connectToTable: { auto: false, side: false },
               connectToText: { shape: false, text: false }, connectToGroupChild: false, curvedSideMagnets: false, selfLoop: false,
               createRectangle: false, createLine: false, floatingSpace: 'absolute', defaultConnectorWeight: null, defaultDash: null,
               tableMetrics: null, tableDefaultFont: null };
  const box = figma.createSection(); temp.push(box);
  box.x = -100000; box.y = -100000; box.resizeWithoutConstraints(2000, 2000);
  function shape(x, y) { const s = figma.createShapeWithText(); temp.push(s); box.appendChild(s); s.x = x; s.y = y; s.resize(80, 40); return s; }
  function conn() { const c = figma.createConnector(); temp.push(c); box.appendChild(c); return c; }
  function attachOk(c, which, nodeId, magnet) {
    try {
      const v = { endpointNodeId: nodeId, magnet: magnet };
      if (which === 'start') c.connectorStart = v; else c.connectorEnd = v;
      const got = which === 'start' ? c.connectorStart : c.connectorEnd;
      return !!got && got.endpointNodeId === nodeId && (magnet === 'AUTO' || got.magnet === magnet);
    } catch (e) { return false; }
  }
  let a = null; let b = null;
  try { a = shape(0, 0); b = shape(300, 0); } catch (e) { a = null; b = null; }
  try { const c = conn(); pr.defaultConnectorWeight = typeof c.strokeWeight === 'number' ? c.strokeWeight : null;
        pr.defaultDash = c.dashPattern && typeof c.dashPattern.length === 'number' ? Array.prototype.slice.call(c.dashPattern, 0, 8) : null; } catch (e) {}
  if (a) {
    try {
      const s = figma.createSection(); temp.push(s); box.appendChild(s); s.x = 0; s.y = 200; s.resizeWithoutConstraints(200, 120);
      const c1 = conn(); attachOk(c1, 'end', a.id, 'AUTO'); pr.connectToSection.auto = attachOk(c1, 'start', s.id, 'AUTO');
      const c2 = conn(); attachOk(c2, 'end', a.id, 'AUTO'); pr.connectToSection.side = attachOk(c2, 'start', s.id, 'TOP');
    } catch (e) {}
    try {
      const t = figma.createTable(2, 1); temp.push(t); box.appendChild(t); t.x = 0; t.y = 400;
      const c1 = conn(); attachOk(c1, 'end', a.id, 'AUTO'); pr.connectToTable.auto = attachOk(c1, 'start', t.id, 'AUTO');
      const c2 = conn(); attachOk(c2, 'end', a.id, 'AUTO'); pr.connectToTable.side = attachOk(c2, 'start', t.id, 'LEFT');
      try {
        const f0 = t.cellAt(0, 0).text.fontName;
        if (f0 && typeof f0 === 'object') pr.tableDefaultFont = { family: String(f0.family), style: String(f0.style) };
        for (let r = 0; r < 2; r++) { const cell = t.cellAt(r, 0); cell.text.fontName = eff.medium; cell.text.fontSize = 14; cell.text.characters = 'Xg'; }
        const rowHeight = t.height / 2;
        t.cellAt(0, 0).text.characters = 'Xg\nXg';
        const lineHeight = t.height - 2 * rowHeight;
        if (rowHeight > 0 && lineHeight > 0) pr.tableMetrics = { rowHeight: rowHeight, lineHeight: lineHeight };
      } catch (e) {}
    } catch (e) {}
    try {
      const tl = shape(0, 700); tl.fills = []; tl.strokes = [];
      const c1 = conn(); attachOk(c1, 'end', a.id, 'AUTO'); pr.connectToText.shape = attachOk(c1, 'start', tl.id, 'AUTO');
      const tx = figma.createText(); temp.push(tx); box.appendChild(tx); tx.x = 0; tx.y = 800;
      const c2 = conn(); attachOk(c2, 'end', a.id, 'AUTO'); pr.connectToText.text = attachOk(c2, 'start', tx.id, 'AUTO');
    } catch (e) {}
    try {
      const e1 = figma.createShapeWithText(); temp.push(e1); box.appendChild(e1); e1.shapeType = 'ELLIPSE'; e1.x = 600; e1.y = 0; e1.resize(30, 30);
      const e2 = figma.createShapeWithText(); temp.push(e2); box.appendChild(e2); e2.shapeType = 'ELLIPSE'; e2.x = 606; e2.y = 6; e2.resize(18, 18);
      const g = figma.group([e1, e2], box); temp.push(g);
      const c = conn(); attachOk(c, 'end', a.id, 'AUTO'); pr.connectToGroupChild = attachOk(c, 'start', e1.id, 'AUTO');
    } catch (e) {}
    if (b) {
      try {
        const c = conn(); c.connectorLineType = 'CURVED';
        pr.curvedSideMagnets = attachOk(c, 'start', a.id, 'RIGHT') && attachOk(c, 'end', b.id, 'LEFT');
      } catch (e) {}
    }
    try {
      const c = conn(); c.connectorLineType = 'ELBOWED';
      pr.selfLoop = attachOk(c, 'start', a.id, 'RIGHT') && attachOk(c, 'end', a.id, 'TOP');
    } catch (e) {}
  }
  try { const r = figma.createRectangle(); temp.push(r); box.appendChild(r); pr.createRectangle = true; } catch (e) {}
  try { const l = figma.createLine(); temp.push(l); box.appendChild(l); pr.createLine = true; } catch (e) {}
  try {
    const c = conn();
    c.connectorStart = { position: { x: 5, y: 5 } };
    c.connectorEnd = { position: { x: 55, y: 5 } };
    const bb = c.absoluteBoundingBox;
    if (bb && Math.abs(bb.x - box.x - 5) < 20 && Math.abs(bb.y - box.y - 5) < 20) pr.floatingSpace = 'parent';
  } catch (e) {}
  return pr;
}
// Font loads can stay pending forever (found live with a macOS system font): bound each one.
function fontWithin(p) {
  let t;
  const guard = new Promise(function (_, reject) { t = setTimeout(function () { reject(new Error('FONT_LOAD_TIMEOUT')); }, 8000); });
  return Promise.race([p, guard]).then(function (v) { clearTimeout(t); return v; }, function (e) { clearTimeout(t); throw e; });
}
try {
  const loaded = Object.create(null);
  for (let i = 0; i < P.fontKeys.length; i++) {
    const k = P.fontKeys[i];
    try { await fontWithin(figma.loadFontAsync(P.fontSet[k])); loaded[k] = true; } catch (e) { loaded[k] = false; }
  }
  out.fontsLoaded = loaded;
  if (P.diagram) out.diagram = await surveyDiagram(P.diagram.target, P.diagram.maxList);
  if (P.survey) out.survey = await survey(P.survey);
  let m = null;
  if (P.texts.length || P.probes) { m = figma.createText(); temp.push(m); }
  let fallbackFont = null;
  if (m) {
    const f0 = m.fontName;
    if (f0 && typeof f0 === 'object') {
      try { await fontWithin(figma.loadFontAsync(f0)); fallbackFont = { family: String(f0.family), style: String(f0.style) }; } catch (e) { fallbackFont = null; }
    }
  }
  out.defaultFont = fallbackFont;
  const eff = Object.create(null);
  for (let i = 0; i < P.fontKeys.length; i++) {
    const k = P.fontKeys[i];
    const chain = P.fallbacks[k];
    let hit = null;
    for (let j = 0; j < chain.length; j++) if (loaded[chain[j]]) { hit = chain[j]; break; }
    if (hit !== k) out.fontFallbacks.push(k);
    eff[k] = hit ? P.fontSet[hit] : (fallbackFont || P.fontSet.medium);
  }
  out.fonts = eff;
  // Shape labels: FigJam sets ShapeWithText text at its own line height and
  // letter spacing (150 % and -1.1 % when probed 2026-11-28); read them off a
  // probe shape so the measurement matches what the shape will draw.
  const AUTO_LH = { unit: 'AUTO' };
  const ZERO_LS = { unit: 'PERCENT', value: 0 };
  let shapeLH = { unit: 'PERCENT', value: 150 };
  let shapeLS = { unit: 'PERCENT', value: -1.1 };
  let wantShape = false;
  for (let i = 0; i < P.texts.length; i++) if (P.texts[i].b) { wantShape = true; break; }
  if (wantShape) {
    try {
      const ps = figma.createShapeWithText(); temp.push(ps);
      const lh = ps.text.lineHeight; const ls = ps.text.letterSpacing;
      if (lh && typeof lh === 'object') {
        if (lh.unit === 'AUTO') shapeLH = AUTO_LH;
        else if ((lh.unit === 'PERCENT' || lh.unit === 'PIXELS') && typeof lh.value === 'number' && lh.value > 0) shapeLH = { unit: lh.unit, value: lh.value };
      }
      if (ls && typeof ls === 'object' && (ls.unit === 'PERCENT' || ls.unit === 'PIXELS') && typeof ls.value === 'number') shapeLS = { unit: ls.unit, value: ls.value };
    } catch (e) {}
  }
  for (let i = 0; i < P.texts.length; i++) {
    if (i % 200 === 199) await pause();
    const t = P.texts[i];
    try {
      m.textAutoResize = 'WIDTH_AND_HEIGHT';
      m.fontName = eff[t.f];
      m.fontSize = t.s;
      m.characters = t.t;
      if (t.r) for (let j = 0; j < t.r.length; j++) { const r = t.r[j]; if (r[1] > r[0] && r[1] <= t.t.length) m.setRangeFontName(r[0], r[1], eff[r[2]]); }
      m.lineHeight = t.b ? shapeLH : AUTO_LH;
      m.letterSpacing = t.b ? shapeLS : ZERO_LS;
      let w = m.width; let h = m.height;
      if (t.w > 0 && w > t.w) { m.textAutoResize = 'HEIGHT'; m.resize(t.w, m.height); w = t.w; h = m.height; }
      out.metrics.push([Math.ceil(w), Math.ceil(h)]);
    } catch (e) { out.metrics.push(null); out.measureFailures++; }
  }
  if (P.probes && !(out.fileKey !== null && out.fileKey === P.probesFor)) out.probes = await probe(eff);
} finally {
  for (let i = temp.length - 1; i >= 0; i--) { try { if (!temp[i].removed) temp[i].remove(); } catch (e) {} }
}
return out;
`;

export function measureScript(payload: MeasurePayload): string {
	return header(payload) + COMMON + EDITOR_CHECK + MEASURE_BODY;
}

// ---------------------------------------------------------------------------
// Build (§14.3)
// ---------------------------------------------------------------------------

const BUILD_BODY = String.raw`
// The board and page the measure pass surveyed: if the active one changed since, nothing is touched.
if (P.expect) {
  if (typeof P.expect.fileKey === 'string' && typeof figma.fileKey === 'string' && figma.fileKey !== P.expect.fileKey) {
    return { ok: false, code: 'TARGET_CHANGED', stage: 'start', message: 'file', rolledBack: true, createdBeforeFailure: 0 };
  }
  if (typeof P.expect.pageId === 'string' && String(figma.currentPage.id) !== P.expect.pageId) {
    return { ok: false, code: 'TARGET_CHANGED', stage: 'start', message: 'page', rolledBack: true, createdBeforeFailure: 0 };
  }
}
const deadline = Date.now() + P.budgetMs;
// Route exports stop this long (plus a replace's reserve) before the deadline: one export can't be interrupted,
// and the rest of the build still needs time after them.
const ROUTE_MARGIN_MS = 2500;
const created = []; const elOf = []; const byKey = Object.create(null); const keyById = Object.create(null);
let stage = 'start'; let current = null; let root = null; let container = null; let containerAbs = { x: 0, y: 0 };
let parentRestore = null;
const warnings = Object.create(null);
const fontFallback = [];
const F = Object.create(null);
function warn(code, ex, n, details) {
  let w = warnings[code];
  if (!w) { w = { count: 0, examples: [], details: null }; warnings[code] = w; }
  w.count += typeof n === 'number' ? n : 1;
  if (ex !== undefined && ex !== null && w.examples.length < 10 && w.examples.indexOf(String(ex)) < 0) w.examples.push(String(ex));
  if (details) { if (!w.details) w.details = Object.create(null); for (const k in details) w.details[k] = (w.details[k] || 0) + details[k]; }
}
function tick() { if (Date.now() > deadline) throw new Error('DEADLINE'); }
// Figma can leave an await pending indefinitely (found live: a route-check export of freshly built
// connectors never settled, so the script never reached its deadline or rollback and the bridge
// timed out with the diagram left on the board). Every await that runs while nodes exist is raced
// against the time left, so the script always gets back to its own deadline handling.
const STALLED = 'STALLED';
function within(p, ms) {
  let timer;
  const guard = new Promise(function (_, reject) { timer = setTimeout(function () { reject(new Error(STALLED)); }, Math.max(0, ms)); });
  return Promise.race([p, guard]).then(function (v) { clearTimeout(timer); return v; }, function (e) { clearTimeout(timer); throw e; });
}
function left() { return Math.max(0, deadline - Date.now()); }
// A normal route export takes a few milliseconds.
const ROUTE_EXPORT_MS = 2000;
function fail(code, message) { const e = new Error(message); e.code = code; return e; }
function solid(hex, opacity) {
  return { type: 'SOLID', color: { r: parseInt(hex.slice(1, 3), 16) / 255, g: parseInt(hex.slice(3, 5), 16) / 255, b: parseInt(hex.slice(5, 7), 16) / 255 },
           opacity: typeof opacity === 'number' ? opacity : 1 };
}
function track(node, el) { created.push(node); elOf.push(el); byKey[el.key] = node; keyById[node.id] = el.key; return node; }
function pos(node, el) {
  if (el.parent || root) { node.x = el.x; node.y = el.y; }
  else { node.x = P.origin.x + el.x - containerAbs.x; node.y = P.origin.y + el.y - containerAbs.y; }
}
function toSpace(x, y, c) {
  const ax = P.origin.x + x; const ay = P.origin.y + y;
  if (P.floatingSpace === 'absolute') return { x: ax, y: ay };
  const pa = absOf(c.parent);
  return { x: ax - pa.x, y: ay - pa.y };
}
function setText(t, text, fontKey, size, runs, color, link) {
  t.fontName = F[fontKey];
  t.fontSize = size;
  t.characters = text;
  if (runs) for (let j = 0; j < runs.length; j++) { const r = runs[j]; if (r[1] > r[0] && r[1] <= text.length) t.setRangeFontName(r[0], r[1], F[r[2]]); }
  if (color) t.fills = [solid(color)];
  if (link) { try { t.hyperlink = { type: 'URL', value: link }; } catch (e) {} }
}
function attach(c, end, which, lineType) {
  const set = function (v) { if (which === 'start') c.connectorStart = v; else c.connectorEnd = v; };
  if (end.key === undefined) { set({ position: toSpace(end.x, end.y, c) }); return 'ok'; }
  const mags = lineType === 'STRAIGHT' ? ['CENTER'] : (end.magnet === 'AUTO' ? ['AUTO'] : [end.magnet, 'AUTO']);
  const targets = [byKey[end.key]];
  if (end.fallbackKey) targets.push(byKey[end.fallbackKey]);
  for (let t = 0; t < targets.length; t++) {
    if (!targets[t]) continue;
    for (let m = 0; m < mags.length; m++) {
      try { set({ endpointNodeId: targets[t].id, magnet: mags[m] }); return t > 0 ? 'node' : (m > 0 ? 'auto' : 'ok'); } catch (e) {}
    }
  }
  set({ position: toSpace(end.at[0], end.at[1], c) });
  return 'floating';
}
function tagNode(node, el) {
  const tag = { k: el.key, i: node.id, r: P.revision, pk: el.key === 'root' ? '' : (node.parent && keyById[node.parent.id] !== undefined ? keyById[node.parent.id] : '') };
  if (node.type !== 'CONNECTOR') tag.p = [Math.round(node.x), Math.round(node.y), Math.round(node.width), Math.round(node.height)];
  tag.s = styleString(node);
  if (el.sh) tag.sh = el.sh;
  if (el.edgeMeta) tag.e = el.edgeMeta;
  if (el.cols) tag.c = el.cols;
  if (el.ro) tag.ro = el.ro;
  // The shapeType FigJam holds now, so a later read can tell whether people changed the shape.
  if (node.type === 'SHAPE_WITH_TEXT') { try { tag.st = String(node.shapeType); } catch (e) {} }
  node.setSharedPluginData(NS, 'dgm', P.diagramId);
  node.setSharedPluginData(NS, 'dgmTag', JSON.stringify(tag));
  // What the connector joins as FigJam holds it now (floating ends included), so re-attaching an end is an edit.
  if (node.type === 'CONNECTOR') { const ek = endKeys(node, keyById); if (ek) node.setSharedPluginData(NS, 'dgmEnds', JSON.stringify(ek)); }
  const txt = nodeText(node);
  if (txt !== null && txt !== '') {
    if (txt.length <= 2000 && utf8Len(txt) <= 20000) {
      node.setSharedPluginData(NS, 'dgmText', txt);
      const logical = el.t === 'connector' ? el.logicalLabel : el.label;
      if (typeof logical === 'string' && logical !== txt) node.setSharedPluginData(NS, 'dgmLabel', logical.slice(0, 2000));
    } else {
      // Too long to store (a large ER table): its hash still shows whether people changed it.
      node.setSharedPluginData(NS, 'dgmTextHash', hash32(normText(txt)));
    }
  }
  if (node.type === 'SECTION') {
    let name = '';
    try { name = String(node.name); } catch (e) { name = ''; }
    if (name !== '' && name.length <= 2000 && utf8Len(name) <= 20000) node.setSharedPluginData(NS, 'dgmName', name);
  }
}
let topInserted = 0;
// Where a replace's new top-level nodes go in the container's z-order (the old anchor's place), or -1.
let insertIndex = typeof P.insertIndex === 'number' && P.insertIndex >= 0 ? P.insertIndex : -1;
// Container none on a replace: new top-level nodes take the old anchor's place in the z-order.
function attachTo(parent, node, el) {
  if (!root && !el.parent && parent === container && insertIndex >= 0) {
    container.insertChild(insertIndex + topInserted, node); topInserted++;
  } else parent.appendChild(node);
}
// Beside node 'at' in its parent, past any groups (they don't define a coordinate space for their children).
function besideOf(at) {
  let a = at; let p = at.parent;
  while (p && p.type === 'GROUP' && p.parent) { a = p; p = p.parent; }
  let index = -1;
  try { index = p ? p.children.indexOf(a) : -1; } catch (e) { index = -1; }
  return { parent: p, index: index };
}
// Moves nodes into spot.parent (at spot.index in its z-order) keeping their absolute positions.
function rehome(nodes, spot) {
  const pa = absOf(spot.parent);
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const a = absOf(n);
    if (spot.index >= 0) spot.parent.insertChild(spot.index + i, n); else spot.parent.appendChild(n);
    // A connector's geometry follows its endpoints.
    if (n.type !== 'CONNECTOR') { n.x = a.x - pa.x; n.y = a.y - pa.y; }
  }
}
// The old diagram as the survey saw it, minus everything this build created (it carries the same diagram id).
async function replaceScope() {
  const R = P.replace;
  let rootNode = null;
  if (R.rootId) { try { rootNode = await figma.getNodeByIdAsync(R.rootId); } catch (e) { rootNode = null; } if (!rootNode || rootNode.removed) return null; }
  if (R.scope === 'copy') return rootNode ? copyScope(R.diagramId, R.oldRevision, rootNode, keyById) : null;
  return diagramScope(R.diagramId, R.oldRevision, rootNode, keyById);
}
async function replaceMeta() {
  if (!P.replace.metaNodeId) return null;
  let n = null;
  try { n = await figma.getNodeByIdAsync(P.replace.metaNodeId); } catch (e) { n = null; }
  return n && !n.removed ? readMeta(n) : null;
}
// Concurrency guard (§15.3): the edits people made must be exactly the ones the user confirmed.
async function checkEdits() {
  const sc = await replaceScope();
  if (!sc) throw fail('EDITS_CHANGED', 'The diagram being replaced is gone.');
  if (hash32(canonEdits(computeEdits(sc, await replaceMeta()))) !== P.replace.editsHash) throw fail('EDITS_CHANGED', 'The diagram changed after it was surveyed.');
  return sc;
}
function depthOf(n) { let d = 0; let p = n.parent; while (p && d < 64) { d++; p = p.parent; } return d; }
// §15.4: runs to completion once started; breathe() only yields here, and an error marks the result incomplete.
async function replacePhase(sc) {
  const rep = { previousRootNodeId: sc.root ? sc.root.id : null, removedNodes: 0, staleRemoved: 0, keptUserNodes: [], keptUserNodeCount: 0,
                reattachedConnectors: 0, floatingConnectors: 0, rootGrown: false, rootSize: null, incomplete: false, remaining: 0 };
  const old = sc.genuine.concat(sc.stale);
  const oldIds = Object.create(null);
  for (let i = 0; i < old.length; i++) oldIds[old[i].id] = true;
  const staleIds = Object.create(null);
  for (let i = 0; i < sc.stale.length; i++) staleIds[sc.stale[i].id] = true;
  let step = 0;
  try {
    // Backstop: the new diagram must not sit inside a node about to be removed (the build yields, so people can move
    // things meanwhile). If it does, it moves out beside the outermost such node first, at the same absolute position.
    // If that fails, nothing is removed (the error below marks the replace incomplete): both diagrams stay.
    const esc = topmostIn(root || container, oldIds);
    if (esc) {
      const spot = besideOf(esc);
      if (!spot.parent) throw new Error('PLACEMENT');
      // The new diagram's outermost nodes: the root, or (container none) every created node whose parent wasn't created.
      const top = [];
      for (let i = 0; i < created.length; i++) {
        const n = created[i];
        if (!n.removed && n.parent && keyById[n.parent.id] === undefined) top.push(n);
      }
      rehome(top, spot);
      container = spot.parent;
      if (topmostIn(root || container, oldIds)) throw new Error('PLACEMENT');
    }
    // Foreign nodes inside old nodes move to the new root (or the placement container) at the same absolute position.
    const movers = [];
    for (let i = 0; i < old.length; i++) {
      let kids = null;
      try { kids = old[i].children; } catch (e) { kids = null; }
      if (!kids) continue;
      for (let j = 0; j < kids.length; j++) if (!oldIds[kids[j].id] && keyById[kids[j].id] === undefined) movers.push(kids[j]);
    }
    const dest = root || container;
    const dAbs = absOf(dest);
    let needW = 0; let needH = 0;
    for (let i = 0; i < movers.length; i++) {
      await breathe(step++);
      const m = movers[i];
      try {
        const a = absOf(m);
        dest.appendChild(m);
        // A connector's geometry follows its endpoints.
        if (m.type !== 'CONNECTOR') {
          m.x = a.x - dAbs.x; m.y = a.y - dAbs.y;
          needW = Math.max(needW, m.x + m.width + 32); needH = Math.max(needH, m.y + m.height + 32);
        }
        rep.keptUserNodeCount++;
        if (rep.keptUserNodes.length < 200) rep.keptUserNodes.push(m.id);
      } catch (e) {}
    }
    if (root && (needW > root.width || needH > root.height)) {
      try {
        root.resizeWithoutConstraints(Math.ceil(Math.max(root.width, needW)), Math.ceil(Math.max(root.height, needH)));
        rep.rootGrown = true; rep.rootSize = [Math.round(root.width), Math.round(root.height)];
        warn('ROOT_GROWN', rep.keptUserNodeCount + ' kept node' + (rep.keptUserNodeCount === 1 ? '' : 's'));
      } catch (e) {}
    }
    // Connectors people drew to old nodes: re-attach each end to the new node with the same key, keeping its magnet.
    for (let i = 0; i < old.length; i++) {
      const n = old[i];
      if (n.type === 'CONNECTOR') continue;
      let ac = [];
      try { ac = n.attachedConnectors || []; } catch (e) { ac = []; }
      if (!ac.length) continue;
      const t = readTag(n);
      const repl = t ? byKey[t.k] : null;
      for (let j = 0; j < ac.length; j++) {
        await breathe(step++);
        const c = ac[j];
        if (oldIds[c.id] || keyById[c.id] !== undefined) continue;
        const ends = ['start', 'end'];
        for (let k = 0; k < ends.length; k++) {
          const ep = ends[k] === 'start' ? c.connectorStart : c.connectorEnd;
          if (!ep || ep.endpointNodeId !== n.id) continue;
          let done = false;
          if (repl && !repl.removed) {
            const mags = ep.magnet && ep.magnet !== 'AUTO' ? [ep.magnet, 'AUTO'] : ['AUTO'];
            for (let q = 0; q < mags.length && !done; q++) {
              try {
                const v = { endpointNodeId: repl.id, magnet: mags[q] };
                if (ends[k] === 'start') c.connectorStart = v; else c.connectorEnd = v;
                done = true;
              } catch (e) {}
            }
          }
          if (done) rep.reattachedConnectors++; else rep.floatingConnectors++;
        }
      }
    }
    // Deepest first, so a section's children go before it; the old root goes last.
    const order = old.filter(function (n) { return !sc.root || n.id !== sc.root.id; });
    order.sort(function (a, b) { return depthOf(b) - depthOf(a); });
    for (let i = 0; i < order.length; i++) {
      await breathe(step++);
      const n = order[i];
      if (n.removed) continue;
      try { n.remove(); if (staleIds[n.id]) rep.staleRemoved++; else rep.removedNodes++; } catch (e) {}
    }
    if (sc.root && !sc.root.removed) { try { sc.root.remove(); if (staleIds[sc.root.id]) rep.staleRemoved++; else rep.removedNodes++; } catch (e) {} }
  } catch (e) { rep.incomplete = true; }
  for (let i = 0; i < old.length; i++) if (!old[i].removed) rep.remaining++;
  if (rep.remaining > 0) rep.incomplete = true;
  if (rep.staleRemoved > 0) warn('STALE_NODES_REMOVED', rep.staleRemoved + ' node' + (rep.staleRemoved === 1 ? '' : 's'), rep.staleRemoved);
  if (rep.incomplete) warn('REPLACE_INCOMPLETE', rep.remaining + ' node' + (rep.remaining === 1 ? '' : 's') + ' left');
  return rep;
}
let replaced = null;
let oldScope = null;
try {
  figma.commitUndo();
  if (P.replace) { stage = 'edits-check'; oldScope = await within(checkEdits(), left()); }
  stage = 'fonts';
  for (let i = 0; i < P.usedFonts.length; i++) {
    const k = P.usedFonts[i];
    try { await within(figma.loadFontAsync(P.fonts[k]), Math.min(left(), 8000)); F[k] = P.fonts[k]; }
    catch (e) {
      // It measured fine but won't load now: walk FONT_SET's fallback chain.
      let got = null;
      const chain = P.fallbacks[k];
      for (let j = 0; j < chain.length && !got; j++) { try { await within(figma.loadFontAsync(P.fontSet[chain[j]]), Math.min(left(), 8000)); got = P.fontSet[chain[j]]; } catch (e2) {} }
      F[k] = got || P.fonts[k];
      fontFallback.push(k);
      warn('FONT_FALLBACK', k);
    }
  }
  for (let i = 0; i < P.fontKeys.length; i++) { const k = P.fontKeys[i]; if (!F[k]) F[k] = P.fonts[k]; }
  stage = 'root';
  container = P.parentId ? await figma.getNodeByIdAsync(P.parentId) : figma.currentPage;
  if (!container || container.removed || typeof container.appendChild !== 'function') throw fail('INVALID_INPUT', 'The placement section no longer exists.');
  if (oldScope) {
    // The survey places a replace outside the old diagram. A container inside it (moved there since) would be
    // removed with the old diagram, taking the new one along: build beside the old diagram's outermost node instead.
    const esc = topmostIn(container, idSet([oldScope.genuine, oldScope.stale]));
    if (esc) {
      const spot = besideOf(esc);
      if (!spot.parent || typeof spot.parent.appendChild !== 'function') throw fail('INVALID_INPUT', 'The placement section is inside the diagram being replaced.');
      container = spot.parent;
      insertIndex = spot.index;
    }
  }
  containerAbs = absOf(container);
  if (P.root) {
    root = figma.createSection();
    track(root, { key: 'root', t: 'section', parent: null });
    if (insertIndex >= 0) container.insertChild(insertIndex, root); else container.appendChild(root);
    root.x = P.origin.x - containerAbs.x; root.y = P.origin.y - containerAbs.y;
    root.resizeWithoutConstraints(P.root.w, P.root.h);
    root.name = P.root.name;
    root.fills = [solid(P.root.fill)];
  }
  stage = 'elements';
  const fallbackLevels = Object.create(null);
  const deferred = [];
  function attachBoth(c, el) {
    const ls = attach(c, el.from, 'start', el.lineType);
    const le = attach(c, el.to, 'end', el.lineType);
    if (ls !== 'ok') fallbackLevels[ls] = (fallbackLevels[ls] || 0) + 1;
    if (le !== 'ok') fallbackLevels[le] = (fallbackLevels[le] || 0) + 1;
    if (ls !== 'ok' || le !== 'ok') warn('ENDPOINT_FALLBACK', el.key, 1);
  }
  for (let i = 0; i < P.elements.length; i++) {
    tick(); await breathe(i);
    const el = P.elements[i];
    current = el.key;
    const parent = el.parent ? byKey[el.parent] : (root || container);
    if (!parent) throw fail('BUILD_FAILED', 'Missing parent for an element.');
    switch (el.t) {
      case 'section': {
        const s = track(figma.createSection(), el);
        attachTo(parent, s, el); pos(s, el); s.resizeWithoutConstraints(el.w, el.h); s.name = el.name;
        if (el.fill) s.fills = [solid(el.fill)];
        break;
      }
      case 'shape': {
        const s = track(figma.createShapeWithText(), el);
        attachTo(parent, s, el);
        s.shapeType = el.shapeType;
        s.resize(el.w, el.h);
        if (el.fill === null) s.fills = []; else if (el.fill) s.fills = [solid(el.fill, el.fillOpacity)];
        if (el.stroke === null) s.strokes = []; else if (el.stroke) s.strokes = [solid(el.stroke)];
        if (typeof el.strokeWeight === 'number') s.strokeWeight = el.strokeWeight;
        if (el.dash) s.dashPattern = el.dash;
        if (typeof el.opacity === 'number') s.opacity = el.opacity;
        if (el.text) setText(s.text, el.text, el.font, el.fontSize, el.runs, el.textColor, el.link);
        pos(s, el);
        if (el.locked) s.locked = true;
        break;
      }
      case 'sticky': {
        const s = track(figma.createSticky(), el);
        attachTo(parent, s, el);
        try { await within(figma.loadFontAsync(s.text.fontName), left()); } catch (e) { s.text.fontName = F.medium; }
        tick();
        s.text.characters = el.text;
        if (el.color) s.fills = [solid(el.color)];
        s.isWideWidth = !!el.wide;
        pos(s, el);
        break;
      }
      case 'text': {
        const t = track(figma.createText(), el);
        attachTo(parent, t, el);
        setText(t, el.text, el.font, el.fontSize, el.runs, el.color, el.link);
        if (typeof el.w === 'number') { t.textAutoResize = 'HEIGHT'; t.resize(el.w, t.height); } else t.textAutoResize = 'WIDTH_AND_HEIGHT';
        if (el.align) t.textAlignHorizontal = el.align;
        pos(t, el);
        break;
      }
      case 'table': {
        const rows = el.cells.length; const cols = el.cells[0].length;
        const t = track(figma.createTable(rows, cols), el);
        attachTo(parent, t, el);
        for (let c = 0; c < cols; c++) t.resizeColumn(c, el.colWidths[c]);
        let cell = 0;
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            tick(); await breathe(cell++);
            const tc = t.cellAt(r, c);
            tc.text.fontName = r === 0 ? F.bold : F.medium;
            tc.text.fontSize = el.fontSize;
            tc.text.characters = el.cells[r][c];
            if (r === 0 && el.headerFill) tc.fills = [solid(el.headerFill)];
          }
        }
        pos(t, el);
        break;
      }
      case 'rect': {
        const s = track(figma.createRectangle(), el);
        attachTo(parent, s, el); s.resize(el.w, el.h);
        s.fills = el.fill ? [solid(el.fill, el.fillOpacity)] : [];
        s.strokes = el.stroke ? [solid(el.stroke)] : [];
        if (typeof el.strokeWeight === 'number') s.strokeWeight = el.strokeWeight;
        if (el.dash) s.dashPattern = el.dash;
        if (typeof el.radius === 'number') s.cornerRadius = el.radius;
        if (el.name) s.name = el.name;
        pos(s, el);
        if (el.locked) s.locked = true;
        break;
      }
      case 'line': {
        const s = track(figma.createLine(), el);
        attachTo(parent, s, el); s.resize(el.length, 0);
        s.strokes = [solid(el.stroke)];
        if (typeof el.strokeWeight === 'number') s.strokeWeight = el.strokeWeight;
        if (el.dash) s.dashPattern = el.dash;
        pos(s, el);
        if (el.locked) s.locked = true;
        break;
      }
      case 'connector': {
        const c = track(figma.createConnector(), el);
        // Appended first: floating positions are interpreted in the final parent.
        attachTo(parent, c, el);
        // The line type goes before the endpoints, because which magnets are valid depends on it (CENTER is straight-only).
        c.connectorLineType = el.lineType;
        // An underlay connector (sequence lifeline) is created below the shapes it joins, so its ends attach once they exist.
        if ((el.from.key !== undefined && !byKey[el.from.key]) || (el.to.key !== undefined && !byKey[el.to.key])) deferred.push([c, el]);
        else attachBoth(c, el);
        c.connectorStartStrokeCap = el.startCap;
        c.connectorEndStrokeCap = el.endCap;
        if (el.stroke) c.strokes = [solid(el.stroke)];
        if (el.weight === 'thick') c.strokeWeight = Math.max(P.defaultConnectorWeight * 2, 6);
        else if (typeof el.weight === 'number') c.strokeWeight = el.weight;
        if (el.dash) c.dashPattern = el.dash;
        // A new connector's own label font is not loadable; always assign a loaded one.
        if (el.label) setText(c.text, el.label, 'medium', el.labelFontSize || 14, el.labelRuns, el.labelColor, null);
        if (el.locked) c.locked = true;
        break;
      }
      case 'group': {
        try {
          const kids = [];
          for (let j = 0; j < el.children.length; j++) if (byKey[el.children[j]]) kids.push(byKey[el.children[j]]);
          const g = figma.group(kids, parent);
          track(g, el);
          g.name = el.name;
        } catch (e) { warn('GROUP_SKIPPED', el.key); }
        break;
      }
      default:
        throw fail('BUILD_FAILED', 'Unknown element type.');
    }
  }
  for (let i = 0; i < deferred.length; i++) { tick(); await breathe(i); current = deferred[i][1].key; attachBoth(deferred[i][0], deferred[i][1]); }
  if (warnings.ENDPOINT_FALLBACK) warnings.ENDPOINT_FALLBACK.details = fallbackLevels;
  current = null;
  stage = 'readback';
  const ids = [];
  const counts = { shapes: 0, connectors: 0, sections: 0, tables: 0, texts: 0, stickies: 0, other: 0, total: 0 };
  let anchor = null;
  for (let i = 0; i < created.length; i++) {
    tick(); await breathe(i);
    const node = created[i]; const el = elOf[i];
    tagNode(node, el);
    ids.push([el.key, node.id]);
    if (!root && !anchor && !el.parent && el.key !== 'root') anchor = node;
    const ty = node.type;
    if (ty === 'SHAPE_WITH_TEXT') counts.shapes++; else if (ty === 'CONNECTOR') counts.connectors++; else if (ty === 'SECTION') counts.sections++;
    else if (ty === 'TABLE') counts.tables++; else if (ty === 'TEXT') counts.texts++; else if (ty === 'STICKY') counts.stickies++; else counts.other++;
    counts.total++;
  }
  const meta = JSON.parse(P.meta);
  meta.rootId = root ? root.id : null;
  meta.anchorId = root ? null : (anchor ? anchor.id : null);
  const metaNode = root || anchor;
  if (metaNode) metaNode.setSharedPluginData(NS, 'dgmMeta', JSON.stringify(meta));
  // From here on the diagram is complete and tagged: the reads below never roll it back.
  const sizes = []; const drift = [];
  for (let i = 0; i < P.driftCheck.length; i++) {
    await breathe(i);
    const d = P.driftCheck[i]; const n = byKey[d[0]];
    if (!n || n.removed) continue;
    const w = Math.round(n.width); const h = Math.round(n.height);
    sizes.push([d[0], w, h]);
    if (Math.abs(w - d[1]) > 4 || Math.abs(h - d[2]) > 4) drift.push(d[0]);
  }
  const geometry = [];
  for (let i = 0; i < created.length && geometry.length < 3000; i++) {
    await breathe(i);
    const k = elOf[i].key;
    if (k === 'root' || k.indexOf('n:') === 0 || k.indexOf('g:') === 0) { const r = rectOf(created[i].absoluteBoundingBox); if (r) geometry.push([k, r[0], r[1], r[2], r[3]]); }
  }
  // Optional verification (§13.2 step 6): it gives way to the deadline and never fails the build.
  stage = 'route-check';
  const routes = [];
  const routeStop = (P.replace ? P.replace.reserveMs : 0) + ROUTE_MARGIN_MS;
  for (let i = 0; i < P.routeCheck.length; i++) {
    await breathe(i);
    const room = deadline - Date.now() - routeStop;
    if (room <= 0) { warn('ROUTE_CHECK_SKIPPED', P.routeCheck[i], P.routeCheck.length - i); break; }
    const key = P.routeCheck[i]; const c = byKey[key];
    if (!c) continue;
    try {
      const svg = await within(c.exportAsync({ format: 'SVG_STRING' }), Math.min(room, ROUTE_EXPORT_MS));
      let render = null;
      try { render = rectOf(c.absoluteRenderBounds); } catch (e2) { render = null; }
      routes.push({ key: key, svg: String(svg).slice(0, P.maxSvgChars), box: rectOf(c.absoluteBoundingBox), render: render,
                    weight: typeof c.strokeWeight === 'number' ? c.strokeWeight : null, color: paintHex(c.strokes) });
    } catch (e) {
      // A stalled export may still hold the renderer: skip the remaining checks instead of queueing behind it.
      if (e && e.message === STALLED) { warn('ROUTE_CHECK_SKIPPED', key, P.routeCheck.length - i); break; }
      warn('ROUTE_CHECK_SKIPPED', key);
    }
  }
  if (P.parentResize) {
    stage = 'parent-resize';
    const ps = await within(figma.getNodeByIdAsync(P.parentResize.id), left());
    if (ps && ps.type === 'SECTION') {
      parentRestore = { node: ps, w: ps.width, h: ps.height };
      ps.resizeWithoutConstraints(P.parentResize.w, P.parentResize.h);
    }
  }
  if (P.replace) {
    stage = 'edits-recheck';
    const sc = await within(checkEdits(), left());
    // Never start deleting without the time the deletions need.
    if (deadline - Date.now() < P.replace.reserveMs) throw new Error('DEADLINE');
    stage = 'replace';
    replaced = await replacePhase(sc);
  }
  const top = [];
  for (let i = 0; i < created.length; i++) if (!elOf[i].parent && (elOf[i].key === 'root' || !root)) top.push(created[i]);
  let bounds = null;
  try {
    if (root) bounds = rectOf(root.absoluteBoundingBox);
    else bounds = unionOf(top);
  } catch (e) { bounds = null; }
  const finalized = drift.length === 0 && routes.length === 0;
  if (finalized) { try { figma.commitUndo(); } catch (e) {} stage = 'view'; applyView(P.view, top); }
  const warnList = [];
  for (const code in warnings) warnList.push({ code: code, count: warnings[code].count, examples: warnings[code].examples, details: warnings[code].details });
  return { ok: true, finalized: finalized, rootId: root ? root.id : null, anchorId: root ? null : (anchor ? anchor.id : null),
           containerAbs: [containerAbs.x, containerAbs.y], ids: ids, sizes: sizes, drift: drift, routes: routes, geometry: geometry,
           bounds: bounds, counts: counts, warnings: warnList, fontFallback: fontFallback, topIds: top.map(function (n) { return n.id; }), replaced: replaced };
} catch (e) {
  // Once the replace phase has started, rolling back would leave neither diagram whole.
  if (replaced) {
    replaced.incomplete = true;
    return { ok: true, finalized: true, rootId: root ? root.id : null, anchorId: null, containerAbs: [containerAbs.x, containerAbs.y], ids: [], sizes: [], drift: [], routes: [],
             geometry: [], bounds: null, counts: { shapes: 0, connectors: 0, sections: 0, tables: 0, texts: 0, stickies: 0, other: 0, total: created.length },
             warnings: [{ code: 'REPLACE_INCOMPLETE', count: 1, examples: [], details: null }], fontFallback: [], topIds: [], replaced: replaced };
  }
  for (let j = created.length - 1; j >= 0; j--) { try { if (!created[j].removed) created[j].remove(); } catch (e2) {} }
  if (parentRestore) { try { parentRestore.node.resizeWithoutConstraints(parentRestore.w, parentRestore.h); } catch (e3) {} }
  const msg = String((e && e.message) || e);
  const code = msg === 'DEADLINE' || msg === STALLED ? 'TIMEOUT' : (e && typeof e.code === 'string' ? e.code : (/read-?only|permission|not allowed to edit/i.test(msg) ? 'READ_ONLY' : 'BUILD_FAILED'));
  return { ok: false, code: code, stage: stage, key: current, message: msg.slice(0, 500), rolledBack: true, createdBeforeFailure: created.length };
}
`;

/** Build payload: the plan plus the font keys the script iterates. */
export function buildScript(plan: DiagramPlan): string {
	return header({ ...plan, fontKeys: [...FONT_KEYS] }) + COMMON + EDITOR_CHECK + BUILD_BODY;
}

// ---------------------------------------------------------------------------
// Finalize (§14.4)
// ---------------------------------------------------------------------------

export interface FinalizePayload {
	/** The diagram being finalized: nodes not tagged as its genuine nodes are left alone. */
	diagramId: string;
	/** The board the build ran in (Local Mode); finalize refuses to run anywhere else. */
	expectFileKey: string | null;
	moves: Array<{ id: string; x: number; y: number }>;
	/** Outermost first. */
	resizes: Array<{ id: string; w: number; h: number }>;
	reattach: Array<{ id: string; start: { nodeId: string; magnet: string }; end: { nodeId: string; magnet: string } }>;
	view: { zoom: boolean; select: boolean };
	/** Nodes to zoom to / select: the root, or the top-level nodes with container none. */
	viewIds: string[];
}

const FINALIZE_BODY = String.raw`
// Finalize addresses nodes by id, so it runs only in the board that was built in.
if (typeof P.expectFileKey === 'string' && typeof figma.fileKey === 'string' && figma.fileKey !== P.expectFileKey) {
  return { ok: false, code: 'TARGET_CHANGED', stage: 'finalize', message: 'file' };
}
const touched = []; const seen = Object.create(null);
let moved = 0; let resized = 0; let reattached = 0; let failed = 0; let step = 0;
async function get(id) { try { const n = await figma.getNodeByIdAsync(id); return n && !n.removed ? n : null; } catch (e) { return null; } }
// Only this diagram's own genuine nodes are resized, moved or re-attached, whatever the ids point at.
async function mine(id) { const n = await get(id); return n && readData(n, 'dgm') === P.diagramId && isGenuine(n, readTag(n)) ? n : null; }
function touch(n) { if (!seen[n.id]) { seen[n.id] = true; touched.push(n); } }
for (let i = 0; i < P.resizes.length; i++) {
  await breathe(step++);
  const r = P.resizes[i]; const n = await mine(r.id);
  if (!n) { failed++; continue; }
  try { n.resizeWithoutConstraints(r.w, r.h); resized++; touch(n); } catch (e) { failed++; }
}
for (let i = 0; i < P.moves.length; i++) {
  await breathe(step++);
  const m = P.moves[i]; const n = await mine(m.id);
  if (!n) { failed++; continue; }
  try { n.x = m.x; n.y = m.y; moved++; touch(n); } catch (e) { failed++; }
}
for (let i = 0; i < P.reattach.length; i++) {
  await breathe(step++);
  const a = P.reattach[i]; const c = await mine(a.id);
  if (!c || c.type !== 'CONNECTOR' || !(await mine(a.start.nodeId)) || !(await mine(a.end.nodeId))) { failed++; continue; }
  const s0 = c.connectorStart; const e0 = c.connectorEnd;
  try {
    c.connectorStart = { endpointNodeId: a.start.nodeId, magnet: a.start.magnet };
    c.connectorEnd = { endpointNodeId: a.end.nodeId, magnet: a.end.magnet };
    reattached++; touch(c);
  } catch (e) {
    try { c.connectorStart = s0; c.connectorEnd = e0; } catch (e2) {}
    failed++;
  }
}
// Element keys of a connector's end nodes, for its re-tag (the same keys edit detection compares).
async function endKeysOf(c) {
  const keyOf = Object.create(null);
  let eps = [];
  try { eps = [c.connectorStart, c.connectorEnd]; } catch (e) { eps = []; }
  for (let j = 0; j < eps.length; j++) {
    const ep = eps[j];
    if (!ep || typeof ep.endpointNodeId !== 'string') continue;
    const n = await mine(ep.endpointNodeId);
    const t = n ? readTag(n) : null;
    if (t) keyOf[n.id] = t.k;
  }
  return keyOf;
}
for (let i = 0; i < touched.length; i++) {
  await breathe(step++);
  const n = touched[i]; const t = readTag(n);
  if (!isGenuine(n, t)) continue;
  let ends = null;
  if (n.type === 'CONNECTOR') { t.s = styleString(n); ends = endKeys(n, await endKeysOf(n)); }
  else t.p = [Math.round(n.x), Math.round(n.y), Math.round(n.width), Math.round(n.height)];
  try { n.setSharedPluginData(NS, 'dgmTag', JSON.stringify(t)); } catch (e) {}
  if (ends) { try { n.setSharedPluginData(NS, 'dgmEnds', JSON.stringify(ends)); } catch (e) {} }
}
figma.commitUndo();
const viewNodes = [];
for (let i = 0; i < P.viewIds.length; i++) { const n = await get(P.viewIds[i]); if (n) viewNodes.push(n); }
applyView(P.view, viewNodes);
return { ok: true, moved: moved, resized: resized, reattached: reattached, failed: failed };
`;

export function finalizeScript(payload: FinalizePayload): string {
	return header(payload) + COMMON + EDITOR_CHECK + FINALIZE_BODY;
}

// ---------------------------------------------------------------------------
// Read (§14.5): list, diagram and board modes. Never writes anything.
// ---------------------------------------------------------------------------

export interface ReadPayload {
	mode: "list" | "diagram" | "board";
	diagramId?: string;
	nodeId?: string;
	selection?: boolean;
	page?: boolean;
	maxNodes: number;
	/** Cap on the list-mode `dgm` scan (§18). */
	scanMax: number;
	/** Edit lists are cut to this many items (with *Count fields). */
	maxList: number;
}

const READ_BODY = String.raw`
const out = { ok: true, pageName: clipName(figma.currentPage.name), fileKey: typeof figma.fileKey === 'string' ? figma.fileKey : null, mode: P.mode };
const CLAMP = 10000000;
function num(v) { return typeof v === 'number' && isFinite(v) ? Math.max(-CLAMP, Math.min(CLAMP, Math.round(v * 100) / 100)) : undefined; }
function hexes(paints) {
  const outp = [];
  if (!paints || typeof paints !== 'object' || typeof paints.length !== 'number') return outp;
  for (let i = 0; i < paints.length && outp.length < 10; i++) {
    const p = paints[i];
    if (p && p.type === 'SOLID' && p.visible !== false && p.color) outp.push('#' + hex2(p.color.r) + hex2(p.color.g) + hex2(p.color.b));
  }
  return outp;
}
function endpoint(e) {
  const r = { nodeId: null };
  if (!e || typeof e !== 'object') return r;
  // A floating end reads back as { endpointNodeId: <the page's id>, position } (live probe 2026-11-27):
  // that is no attachment. A real node id with a position is a fixed point on that node, so it stays.
  if (typeof e.endpointNodeId === 'string' && e.endpointNodeId !== figma.currentPage.id) r.nodeId = e.endpointNodeId;
  if (typeof e.magnet === 'string') r.magnet = e.magnet.slice(0, 20);
  if (e.position && typeof e.position.x === 'number' && typeof e.position.y === 'number') r.position = { x: num(e.position.x), y: num(e.position.y) };
  return r;
}
function rec(n) {
  const r = { id: n.id, type: String(n.type), parentId: n.parent ? n.parent.id : null };
  try { r.x = num(n.x); r.y = num(n.y); r.w = num(n.width); r.h = num(n.height); } catch (e) {}
  try { const bb = n.absoluteBoundingBox; if (bb) r.abs = [num(bb.x), num(bb.y), num(bb.width), num(bb.height)]; } catch (e) {}
  if (n.type !== 'TABLE') { const t = nodeText(n); if (t !== null) r.text = t.slice(0, 2000); }
  try { if (typeof n.name === 'string' && n.name) r.name = n.name.slice(0, 200); } catch (e) {}
  if (n.type === 'SHAPE_WITH_TEXT') { try { r.shapeType = String(n.shapeType); } catch (e) {} }
  try { r.fills = hexes(n.fills); } catch (e) {}
  try { r.strokes = hexes(n.strokes); } catch (e) {}
  try {
    const tf = n.type === 'TEXT' ? n.fills : (n.text ? n.text.fills : null);
    const th = hexes(tf); if (th.length) r.textColor = th[0];
  } catch (e) {}
  try { if (n.dashPattern && typeof n.dashPattern.length === 'number') r.dash = Array.prototype.slice.call(n.dashPattern, 0, 10).filter(function (v) { return typeof v === 'number' && v >= 0 && v <= 1000; }); } catch (e) {}
  try { if (typeof n.strokeWeight === 'number' && n.strokeWeight >= 0 && n.strokeWeight <= 1000) r.strokeWeight = n.strokeWeight; } catch (e) {}
  if (n.type === 'CONNECTOR') {
    try {
      r.connector = { start: endpoint(n.connectorStart), end: endpoint(n.connectorEnd), lineType: String(n.connectorLineType),
                      startCap: String(n.connectorStartStrokeCap), endCap: String(n.connectorEndStrokeCap) };
    } catch (e) {}
  }
  if (n.type === 'TABLE') {
    try {
      const cells = [];
      for (let i = 0; i < n.numRows && i < 100; i++) {
        const row = [];
        for (let j = 0; j < n.numColumns && j < 20; j++) row.push(String(n.cellAt(i, j).text.characters).slice(0, 500));
        cells.push(row);
      }
      r.table = { rows: n.numRows, cols: n.numColumns, cells: cells };
    } catch (e) {}
  }
  const tags = {};
  const dgm = readData(n, 'dgm'); if (dgm) tags.dgm = dgm.slice(0, 64);
  const tg = readData(n, 'dgmTag'); if (tg && tg.length <= 1024) tags.dgmTag = tg;
  const tx = readData(n, 'dgmText'); if (tx) tags.dgmText = tx.slice(0, 2000);
  const lb = readData(n, 'dgmLabel'); if (lb) tags.dgmLabel = lb.slice(0, 2000);
  if (tags.dgm || tags.dgmTag) r.tags = tags;
  r.genuine = isGenuine(n, readTag(n));
  return r;
}
// A meta string without its source text and key list: list mode needs only the summary fields.
function slimMeta(n) {
  const m = readMeta(n);
  if (!m) return null;
  const c = JSON.parse(JSON.stringify(m));
  delete c.keys;
  if (c.source && typeof c.source === 'object') delete c.source.text;
  return JSON.stringify(c).slice(0, 20000);
}
function otherContent(scanMax) {
  const counts = { shapes: 0, stickies: 0, connectors: 0, sections: 0, tables: 0 };
  let all = [];
  try { all = figma.currentPage.findAllWithCriteria({ types: ['SHAPE_WITH_TEXT', 'STICKY', 'CONNECTOR', 'SECTION', 'TABLE'] }); } catch (e) { all = []; }
  for (let i = 0; i < all.length && i < scanMax; i++) {
    const n = all[i];
    if (readData(n, 'dgm')) continue;
    if (n.type === 'SHAPE_WITH_TEXT') counts.shapes++; else if (n.type === 'STICKY') counts.stickies++; else if (n.type === 'CONNECTOR') counts.connectors++;
    else if (n.type === 'SECTION') counts.sections++; else if (n.type === 'TABLE') counts.tables++;
  }
  return counts;
}
if (P.mode === 'list') {
  const scanned = dgmNodes(P.scanMax);
  const byDiagram = Object.create(null);
  for (let i = 0; i < scanned.length; i++) {
    const d = readData(scanned[i], 'dgm');
    if (!d) continue;
    if (!byDiagram[d]) byDiagram[d] = [];
    byDiagram[d].push(scanned[i]);
  }
  const metas = metaNodes();
  const best = Object.create(null);
  const copies = [];
  for (let i = 0; i < metas.length; i++) {
    const n = metas[i]; const m = readMeta(n);
    if (!m) continue;
    if (isMetaRoot(n, m)) { if (!best[m.diagramId] || metaRevision(m) > metaRevision(best[m.diagramId].meta)) best[m.diagramId] = { node: n, meta: m }; }
    else if (copies.length < 200) copies.push({ rootNodeId: n.id, meta: slimMeta(n), bounds: rectOf(n.absoluteBoundingBox) });
  }
  const diagrams = [];
  for (const id in best) {
    if (diagrams.length >= 200) break;
    const b = best[id];
    const rootNode = b.meta.rootId === b.node.id ? b.node : null;
    const sc = diagramScope(id, metaRevision(b.meta), rootNode, null, byDiagram[id] || []);
    const e = computeEdits(sc, b.meta);
    diagrams.push({ metaNodeId: b.node.id, rootNodeId: rootNode ? rootNode.id : null, meta: slimMeta(b.node),
                    bounds: rootNode ? rectOf(rootNode.absoluteBoundingBox) : unionOf(topLevelOf(sc)), nodeCount: sc.genuine.length,
                    edited: editedCount(e) > 0 });
  }
  const lost = [];
  for (const id in byDiagram) {
    if (best[id] || lost.length >= 200) continue;
    let rev = -1; const gen = [];
    for (let i = 0; i < byDiagram[id].length; i++) { const n = byDiagram[id][i]; const t = readTag(n); if (isGenuine(n, t)) { gen.push(n); if (t.r > rev) rev = t.r; } }
    if (!gen.length) continue;
    const sc = diagramScope(id, rev, null, null, byDiagram[id]);
    lost.push({ diagramId: id, revision: rev, nodeCount: sc.genuine.length, bounds: unionOf(topLevelOf(sc)) });
  }
  out.list = { diagrams: diagrams, copies: copies, metaLost: lost, otherContent: otherContent(P.scanMax), scanTruncated: scanned.length >= P.scanMax };
} else if (P.mode === 'diagram') {
  const res = await resolveDiagram(P.diagramId, 0);
  if (!res.ok) out.diagram = res;
  else {
    const sc = scopeOf(res, null);
    const edits = computeEdits(sc, res.meta);
    const records = []; const seen = Object.create(null);
    let truncated = false;
    const add = function (n) { if (seen[n.id]) return; if (records.length >= P.maxNodes) { truncated = true; return; } seen[n.id] = true; records.push(rec(n)); };
    for (let i = 0; i < sc.genuine.length; i++) add(sc.genuine[i]);
    // What people added inside the root, and connectors they drew to diagram nodes.
    if (sc.root) { const all = sc.root.findAll(function () { return true; }); for (let i = 0; i < all.length; i++) add(all[i]); }
    for (let i = 0; i < sc.genuine.length; i++) {
      const n = sc.genuine[i];
      if (n.type === 'CONNECTOR') continue;
      let ac = [];
      try { ac = n.attachedConnectors || []; } catch (e) { ac = []; }
      for (let j = 0; j < ac.length; j++) add(ac[j]);
    }
    out.diagram = { ok: true, diagramId: res.diagramId, scope: res.scope, copyOf: res.copyOf, rootId: res.root ? res.root.id : null,
                    metaNodeId: res.metaNode ? res.metaNode.id : null, meta: res.metaNode ? readData(res.metaNode, 'dgmMeta').slice(0, 100000) : null,
                    metaLost: res.metaLost, revision: res.revision, bounds: res.root ? rectOf(res.root.absoluteBoundingBox) : unionOf(topLevelOf(sc)),
                    edits: capEdits(edits, P.maxList), records: records, truncated: truncated };
  }
} else {
  let roots = []; let scopeRoot = null; let scope = 'page';
  if (P.nodeId) {
    scope = 'section';
    let n = null;
    try { n = await figma.getNodeByIdAsync(P.nodeId); } catch (e) { n = null; }
    const pg = n ? pageOf(n) : null;
    if (!n || n.removed || n.type === 'PAGE' || n.type === 'DOCUMENT') out.board = { ok: false, reason: 'not-found' };
    else if (!pg || pg.id !== figma.currentPage.id) out.board = { ok: false, reason: 'off-page', pageName: pg ? clipName(pg.name) : null };
    else { roots = [n]; scopeRoot = n; }
  } else if (P.selection) { scope = 'selection'; roots = figma.currentPage.selection.slice(0); }
  else roots = figma.currentPage.children.slice(0);
  if (!out.board) {
    const records = []; const seen = Object.create(null); let truncated = false; const visited = [];
    const visit = function (n, depth) {
      if (seen[n.id]) return;
      if (records.length >= P.maxNodes) { truncated = true; return; }
      seen[n.id] = true; records.push(rec(n)); visited.push(n);
      if ((n.type === 'SECTION' || n.type === 'GROUP' || n.type === 'FRAME') && depth < 8 && n.children) {
        for (let i = 0; i < n.children.length; i++) visit(n.children[i], depth + 1);
      }
    };
    for (let i = 0; i < roots.length; i++) visit(roots[i], 0);
    // Connectors outside the scope's subtree that join nodes inside it.
    for (let i = 0; i < visited.length && !truncated; i++) {
      const n = visited[i];
      if (n.type === 'CONNECTOR') continue;
      let ac = [];
      try { ac = n.attachedConnectors || []; } catch (e) { ac = []; }
      for (let j = 0; j < ac.length; j++) {
        if (seen[ac[j].id]) continue;
        if (records.length >= P.maxNodes) { truncated = true; break; }
        seen[ac[j].id] = true; records.push(rec(ac[j]));
      }
    }
    out.board = { ok: true, scope: scope, scopeRootId: scopeRoot ? scopeRoot.id : null, records: records, truncated: truncated };
  }
}
return out;
`;

export function readScript(payload: ReadPayload): string {
	return header(payload) + COMMON + EDITOR_CHECK + READ_BODY;
}

/** Read timeout (§20): 60 s for a whole page, 30 s otherwise. */
export function readTimeoutMs(payload: Pick<ReadPayload, "mode" | "page">): number {
	return payload.mode === "board" && payload.page ? 60_000 : 30_000;
}

/** Finalize timeout (§20): min(60 000, 10 000 + 10 × (moves + reattach)) ms. */
export function finalizeTimeoutMs(p: Pick<FinalizePayload, "moves" | "reattach" | "resizes">): number {
	return Math.min(60_000, 10_000 + 10 * (p.moves.length + p.reattach.length + p.resizes.length));
}

/** Bridge timeout for the build: the script's own deadline fires 3 s earlier and rolls back. */
export function buildTimeoutMs(plan: Pick<DiagramPlan, "budgetMs">): number {
	return plan.budgetMs + 3_000;
}
