/**
 * Figma-side scripts for figma_import_html (spec §11) and the one helper every plugin call goes
 * through (runPluginScript, §11.0).
 *
 * Every script is `// HTML import: <label>` + `const P = JSON.parse("<payload>");` + a constant
 * body. Page-derived strings (layer names, characters, SVG markup) only ever travel inside that
 * JSON string literal, never as code. Bodies are written for an ES2017 sandbox (no optional
 * chaining, `??`, object spread or binding-less catch), because the plugin sandbox may lack newer
 * syntax; tests/html-import/plugin-scripts.test.ts parses every generated script at ES2017.
 *
 * Worker-safe: no runtime imports beyond our own pure modules.
 */

import { raceSignal } from "./async-util.js";
import {
	HtmlImportError,
	type HtmlImportErrorCode,
	isHtmlImportError,
	type PluginStage,
} from "./errors.js";
import { SANDBOX_REJECTED_SOURCE, sandboxSafeJson } from "./sandbox-source.js";
import type { BuildOp, ProbeResult } from "./types.js";

// ---------------------------------------------------------------------------------------------
// runPluginScript (spec §11.0)
// ---------------------------------------------------------------------------------------------

/** The part of IFigmaConnector the import uses. */
export interface PluginConnector {
	executeCodeViaUI(
		code: string,
		timeoutMs?: number,
		fileKey?: string,
	): Promise<unknown>;
}

export interface RunScriptOptions {
	timeoutMs: number;
	stage: PluginStage;
	/** Local only: routes the call to this connected file and is compared with fileContext. */
	fileKey?: string;
	chunk?: { i: number; n: number };
	/** For FILE_CHANGED messages ("<probed> → <current>"). */
	probedFileName?: string;
	/** For PARENT_INVALID messages. */
	parentId?: string;
	/** Stops waiting for the reply (the plugin itself can't be interrupted). */
	signal?: AbortSignal;
}

const STAGE_LABEL: Record<PluginStage, string> = {
	PROBE: "Probe",
	IMAGES: "Image upload",
	BUILD: "Build",
	FINALIZE: "Finalize",
	CLEANUP: "Cleanup",
	EXPORT: "Export",
};

const TIMEOUT_HINT =
	"Lower maxLayers or capture fewer viewports. Check the canvas before retrying.";

function clip(text: string, max: number): string {
	const t = text.replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function stripPeriod(text: string): string {
	return text.replace(/[.\s]+$/, "");
}

function stageTimeout(o: RunScriptOptions): HtmlImportError {
	const code = `${o.stage}_TIMEOUT` as HtmlImportErrorCode;
	const message =
		o.stage === "BUILD" && o.chunk
			? `Building layers timed out at chunk ${o.chunk.i}/${o.chunk.n}.`
			: `${STAGE_LABEL[o.stage]} step timed out in the Figma plugin.`;
	return new HtmlImportError(code, message, TIMEOUT_HINT);
}

function stageFailed(o: RunScriptOptions, msg: string): HtmlImportError {
	const code = `${o.stage}_FAILED` as HtmlImportErrorCode;
	const why = stripPeriod(clip(msg, 200)) || "unknown error";
	const message =
		o.stage === "BUILD" && o.chunk
			? `Building layers failed at chunk ${o.chunk.i}/${o.chunk.n}: ${why}.`
			: `${STAGE_LABEL[o.stage]} step failed in the Figma plugin: ${why}.`;
	return new HtmlImportError(code, message);
}

const EDITOR_LABEL: Record<string, string> = {
	figjam: "FigJam board",
	slides: "Slides deck",
	dev: "Dev Mode view",
	buzz: "Buzz file",
	sites: "Sites file",
};

/** FILE_CHANGED (spec §2.5); the pipeline appends the cleanup note. */
export function fileChangedError(
	probed: string | undefined,
	now: string | undefined,
	reason?: string,
): HtmlImportError {
	const message =
		reason === "page-deleted"
			? "The Figma file changed during the import (the target page was deleted)."
			: reason === "node-deleted"
				? "The Figma file changed during the import (an imported frame was deleted)."
				: `The Figma file changed during the import (${clip(probed ?? "the probed file", 80)} → ${clip(now ?? "another file", 80)}).`;
	return new HtmlImportError(
		"FILE_CHANGED",
		message,
		"Keep the file open until the import finishes, or pass fileKey.",
	);
}

function scriptReportedError(
	e: Record<string, unknown>,
	o: RunScriptOptions,
): HtmlImportError {
	const code = String(e.code);
	if (code === "NOT_DESIGN_FILE") {
		const editor = String(e.editorType ?? "");
		const label =
			EDITOR_LABEL[editor] ?? `${clip(editor || "non-Design", 20)} file`;
		return new HtmlImportError(
			"NOT_DESIGN_FILE",
			`HTML import builds Figma Design layers, but the active file is a ${label}. Open a Design file and try again.`,
		);
	}
	if (code === "PARENT_INVALID") {
		const id = clip(o.parentId ?? "", 100);
		return new HtmlImportError(
			"PARENT_INVALID",
			e.reason === "instance"
				? `Node ${id} is inside a component instance, which can't take new layers.`
				: `Node ${id} isn't a page, section or frame in this file.`,
		);
	}
	if (code === "FILE_CHANGED") {
		return fileChangedError(
			o.probedFileName,
			typeof e.now === "string" ? e.now : undefined,
			typeof e.reason === "string" ? e.reason : undefined,
		);
	}
	const msg = typeof e.message === "string" ? e.message : code;
	return stageFailed(o, msg);
}

/**
 * Runs one generated script through the connector and unwraps the EXECUTE_CODE envelope (spec
 * §11.0 table). Returns `result` (never the envelope) or throws HtmlImportError. Never retries:
 * a timed-out build script keeps running in the plugin, so a resend could duplicate layers.
 */
export async function runPluginScript<T>(
	connector: PluginConnector,
	code: string,
	o: RunScriptOptions,
): Promise<T> {
	let env: unknown;
	try {
		const call = connector.executeCodeViaUI(code, o.timeoutMs, o.fileKey);
		env = o.signal ? await raceSignal(call, o.signal) : await call;
	} catch (err) {
		if (isHtmlImportError(err)) throw err;
		const msg = err instanceof Error ? err.message : String(err);
		if (/timed out/i.test(msg)) throw stageTimeout(o);
		throw new HtmlImportError(
			"BRIDGE_UNAVAILABLE",
			clip(msg || "The Figma plugin didn't answer.", 400),
			"Run figma_diagnose.",
		);
	}
	if (!env || typeof env !== "object")
		throw stageFailed(o, "the plugin returned no result");
	const r = env as {
		success?: unknown;
		error?: unknown;
		result?: unknown;
		fileContext?: { fileKey?: unknown; fileName?: unknown };
	};
	if (r.success === false) {
		const e = typeof r.error === "string" ? r.error : "unknown error";
		if (/Execution timed out/i.test(e)) throw stageTimeout(o);
		throw stageFailed(o, e);
	}
	const ctxKey = r.fileContext?.fileKey;
	// CLEANUP's own in-script check is the authority: it must still remove what it found even when
	// the envelope reports another active file.
	if (
		o.fileKey &&
		o.stage !== "CLEANUP" &&
		typeof ctxKey === "string" &&
		ctxKey &&
		ctxKey !== o.fileKey
	) {
		const name = r.fileContext?.fileName;
		throw fileChangedError(
			o.probedFileName,
			typeof name === "string" ? name : undefined,
		);
	}
	const result = r.result as { error?: unknown } | null | undefined;
	if (result && typeof result === "object" && result.error) {
		const e = result.error as Record<string, unknown>;
		if (e && typeof e === "object" && typeof e.code === "string")
			throw scriptReportedError(e, o);
	}
	return r.result as T;
}

// ---------------------------------------------------------------------------------------------
// Payload encoding (spec §11.0)
// ---------------------------------------------------------------------------------------------

/**
 * `// HTML import: <label>` + `const P = JSON.parse("<JSON>");`. The label is what the Desktop
 * Bridge activity log shows (its summariser reads the first `//` line). A JSON string literal is
 * valid JavaScript except for raw U+2028/U+2029, which older engines treat as line terminators.
 *
 * Figma's sandbox refuses a whole script whose text contains `import(`, `eval(`, `<!--` or `-->`
 * (and a few more forms), even inside a string (sandbox-source.ts). Page text, layer names, SVG
 * markup and the file name all travel here, so the JSON is rewritten first (same parsed value),
 * and a label that would trip the check loses the characters that make it.
 */
export function encodePayload(label: string, payload: unknown): string {
	let safeLabel = label
		// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what a comment line must not contain.
		.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, " ")
		.slice(0, 120);
	if (SANDBOX_REJECTED_SOURCE.test(`HTML import: ${safeLabel}`))
		safeLabel = safeLabel.replace(/[()<>/*]/g, " ");
	const literal = JSON.stringify(sandboxSafeJson(JSON.stringify(payload)))
		.replace(/\u2028/g, "\\u2028")
		.replace(/\u2029/g, "\\u2029");
	return `// HTML import: ${safeLabel}\nconst P = JSON.parse(${literal});\n`;
}

// ---------------------------------------------------------------------------------------------
// Shared body pieces
// ---------------------------------------------------------------------------------------------

/**
 * File pinning (spec §11.0): every script after the probe checks it still runs in the probed file
 * and that the target page exists. Without a fileKey (private API unavailable) the file name is
 * compared instead, which is weaker (two files can share a name).
 */
const FILE_CHECK = String.raw`
async function fhCheck() {
  if (P.fileKey) {
    if (figma.fileKey !== P.fileKey) return { error: { code: "FILE_CHANGED", now: String(figma.root.name).slice(0, 120) } };
  } else if (P.fileName && figma.root.name !== P.fileName) {
    return { error: { code: "FILE_CHANGED", now: String(figma.root.name).slice(0, 120) } };
  }
  var page = await figma.getNodeByIdAsync(P.pageId);
  if (!page || page.type !== "PAGE") return { error: { code: "FILE_CHANGED", reason: "page-deleted" } };
  return { page: page };
}
function fhMsg(e) { return String((e && e.message) || e).slice(0, 200); }
`;

// ---------------------------------------------------------------------------------------------
// PROBE (spec §11.1)
// ---------------------------------------------------------------------------------------------

export interface ProbeOptions {
	/** List fonts (false when the 10-minute cache is fresh). */
	fonts: boolean;
	parentId?: string;
	ds?: {
		textStyles: boolean;
		effectStyles: boolean;
		importLibrary: boolean;
		maxLibraryVariables: number;
		/** Deadline for each team-library listing call (default 8 s; imports get 10 s). Tests shorten it. */
		libraryTimeoutMs?: number;
		/**
		 * All of one probe's team-library work (listing, reads, imports) stops after this, so many
		 * libraries that each time out can't outlast the bridge timeout (default 30 s). The pipeline
		 * passes probeLibraryExtraMs, the time the probe's bridge timeout adds for it.
		 */
		libraryBudgetMs?: number;
	};
	/**
	 * A repeat probe (attach mode's library import, after the confirmation) must run in the file
	 * the first probe found, checked before anything is read or imported: by fileKey, or by name
	 * when the private API gives no key.
	 */
	expect?: { fileKey: string | null; fileName: string };
}

const PROBE_BODY = String.raw`
if (P.expect && (P.expect.fileKey ? figma.fileKey !== P.expect.fileKey : String(figma.root.name) !== P.expect.fileName)) return { error: { code: "FILE_CHANGED", now: String(figma.root.name).slice(0, 120) } };
if (figma.editorType !== "figma") return { error: { code: "NOT_DESIGN_FILE", editorType: String(figma.editorType) } };
var out = { editorType: "figma", fileKey: figma.fileKey || null, fileName: String(figma.root.name), currentPageId: figma.currentPage.id, colorProfile: "LEGACY" };
try { out.colorProfile = String(figma.root.documentColorProfile || "LEGACY"); } catch (e) {}
if (P.fonts) {
  var list = await figma.listAvailableFontsAsync();
  var byFam = {}; var order = [];
  for (var i = 0; i < list.length; i++) {
    var fn = list[i].fontName;
    if (!Object.prototype.hasOwnProperty.call(byFam, fn.family)) { byFam[fn.family] = []; order.push(fn.family); }
    if (byFam[fn.family].indexOf(fn.style) < 0) byFam[fn.family].push(fn.style);
  }
  out.fonts = order.map(function (f) { return [f, byFam[f]]; });
}
function bounds(children) {
  var maxR = null, minT = null;
  for (var k = 0; k < children.length; k++) {
    var c = children[k];
    var r = c.x + c.width;
    if (maxR === null || r > maxR) maxR = r;
    if (minT === null || c.y < minT) minT = c.y;
  }
  return { maxR: maxR, minT: minT };
}
var targetPage = figma.currentPage;
var parentNode = null;
if (P.parentId) {
  parentNode = await figma.getNodeByIdAsync(P.parentId);
  if (!parentNode) return { error: { code: "PARENT_INVALID", reason: "not-found" } };
  var t = parentNode.type;
  if (t !== "PAGE" && t !== "SECTION" && t !== "FRAME") return { error: { code: "PARENT_INVALID", reason: "type", type: String(t) } };
  var pg = t === "PAGE" ? parentNode : null;
  var anc = parentNode.parent;
  while (anc) {
    if (anc.type === "INSTANCE") return { error: { code: "PARENT_INVALID", reason: "instance" } };
    if (anc.type === "PAGE") pg = anc;
    anc = anc.parent;
  }
  if (!pg) return { error: { code: "PARENT_INVALID", reason: "detached" } };
  targetPage = pg;
}
if (typeof targetPage.loadAsync === "function") await targetPage.loadAsync();
var pb = bounds(targetPage.children);
out.freeSpace = pb.maxR === null ? { x: 0, y: 0 } : { x: Math.round(pb.maxR + 200), y: Math.round(pb.minT) };
out.page = { id: targetPage.id, name: String(targetPage.name) };
if (parentNode) {
  var isPage = parentNode.type === "PAGE";
  var inner = isPage ? out.freeSpace : (function () { var b = bounds(parentNode.children); return b.maxR === null ? { x: 0, y: 0 } : { x: Math.round(b.maxR + 120), y: Math.round(b.minT) }; })();
  out.parent = { id: parentNode.id, type: parentNode.type, name: String(parentNode.name).slice(0, 120), pageId: targetPage.id,
    x: isPage ? 0 : parentNode.x, y: isPage ? 0 : parentNode.y, w: isPage ? 0 : parentNode.width, h: isPage ? 0 : parentNode.height,
    layoutMode: parentNode.layoutMode || "NONE", clips: parentNode.type === "FRAME" ? parentNode.clipsContent !== false : false, freeSpace: inner };
}
if (P.ds) {
  var ds = { variables: [], collections: [], libraries: [], textStyles: [], effectStyles: [], libraryImported: 0, libraryFailed: 0, notes: [] };
  // Figma's library service can leave these promises pending forever (seen live 2026-11-28 in a
  // file with no libraries), so every team-library call gets a deadline.
  function within(p, ms) { return Promise.race([p, new Promise(function (_, rej) { setTimeout(function () { rej(new Error("timeout")); }, ms); })]); }
  // All of it shares one budget, so 50 libraries that each time out can't outlast the bridge.
  var libEnd = Date.now() + (P.ds.libraryBudgetMs || 30000);
  function libLeft(ms) { return Math.min(ms, libEnd - Date.now()); }
  try {
    var libs = await within(figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync(), Math.max(0, libLeft(P.ds.libraryTimeoutMs || 8000)));
    for (var li = 0; li < libs.length && li < 50; li++) ds.libraries.push({ libraryName: String(libs[li].libraryName).slice(0, 120), collectionName: String(libs[li].name).slice(0, 120), key: String(libs[li].key) });
  } catch (e) { ds.notes.push("library-listing-failed"); }
  var seenVar = {}; var seenCol = {}; var pending = [];
  function valueOf(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === "object") {
      if (v.type === "VARIABLE_ALIAS" && typeof v.id === "string") { pending.push(v.id); return { alias: v.id }; }
      if ("color" in v && "opacity" in v && !("r" in v)) return { composed: { color: valueOf(v.color), opacity: valueOf(v.opacity) } };
      if ("r" in v) return { r: v.r, g: v.g, b: v.b, a: v.a === undefined ? 1 : v.a };
      return null;
    }
    return v;
  }
  function addCol(c) {
    if (!c || seenCol[c.id]) return;
    seenCol[c.id] = true;
    ds.collections.push({ id: c.id, name: String(c.name).slice(0, 200), modes: c.modes.map(function (m) { return { modeId: m.modeId, name: String(m.name).slice(0, 200) }; }), defaultModeId: c.defaultModeId, remote: !!c.remote });
  }
  function addVar(v) {
    if (!v || seenVar[v.id]) return;
    seenVar[v.id] = true;
    var values = {};
    var vbm = v.valuesByMode || {};
    for (var m in vbm) if (Object.prototype.hasOwnProperty.call(vbm, m)) values[m] = valueOf(vbm[m]);
    ds.variables.push({ id: v.id, key: String(v.key || ""), name: String(v.name).slice(0, 200), collectionId: v.variableCollectionId, type: v.resolvedType,
      scopes: (v.scopes || []).slice(0, 20), web: (v.codeSyntax && v.codeSyntax.WEB) ? String(v.codeSyntax.WEB).slice(0, 200) : null,
      remote: !!v.remote, hidden: !!v.hiddenFromPublishing, values: values });
  }
  var localVars = await figma.variables.getLocalVariablesAsync();
  var localCols = await figma.variables.getLocalVariableCollectionsAsync();
  for (var lc = 0; lc < localCols.length; lc++) addCol(localCols[lc]);
  for (var lv = 0; lv < localVars.length; lv++) addVar(localVars[lv]);
  if (P.ds.importLibrary) {
    var keys = [];
    for (var lk = 0; lk < ds.libraries.length && keys.length < P.ds.maxLibraryVariables; lk++) {
      var readMs = libLeft(P.ds.libraryTimeoutMs || 8000);
      if (readMs <= 0) { ds.notes.push("library-read-failed"); break; }
      try {
        var lvs = await within(figma.teamLibrary.getVariablesInLibraryCollectionAsync(ds.libraries[lk].key), readMs);
        for (var q = 0; q < lvs.length && keys.length < P.ds.maxLibraryVariables; q++) {
          var rt = lvs[q].resolvedType;
          if (rt === "COLOR" || rt === "FLOAT" || rt === "STRING") keys.push(lvs[q].key);
        }
      } catch (e) { ds.notes.push("library-read-failed"); }
    }
    for (var b = 0; b < keys.length; b += 25) {
      var importMs = libLeft((P.ds.libraryTimeoutMs || 8000) + 2000);
      if (importMs <= 0) { ds.libraryFailed += keys.length - b; ds.notes.push("library-read-failed"); break; }
      var batch = keys.slice(b, b + 25).map(function (k) {
        return within(figma.variables.importVariableByKeyAsync(k), importMs).then(function (v) { return { ok: true, v: v }; }, function () { return { ok: false }; });
      });
      var settled = await Promise.all(batch);
      for (var s = 0; s < settled.length; s++) {
        if (settled[s].ok && settled[s].v) { ds.libraryImported++; addVar(settled[s].v); }
        else ds.libraryFailed++;
      }
    }
  }
  var lookups = 0;
  while (pending.length && lookups < 5000) {
    var id = pending.shift();
    if (seenVar[id]) continue;
    lookups++;
    try { var av = await figma.variables.getVariableByIdAsync(id); if (av) addVar(av); else seenVar[id] = true; } catch (e) { seenVar[id] = true; }
  }
  for (var vi = 0; vi < ds.variables.length; vi++) {
    var cid = ds.variables[vi].collectionId;
    if (!seenCol[cid]) { try { addCol(await figma.variables.getVariableCollectionByIdAsync(cid)); } catch (e) { seenCol[cid] = true; } }
  }
  // What applying a style also replaces on the range (TextStyle typings), so the matcher can
  // refuse a style whose paragraph settings differ from the page's.
  function paragraphOf(st) {
    var o = {};
    function num(k) { try { var v = st[k]; if (typeof v === "number") o[k] = v; } catch (e) {} }
    function str(k) { try { var v = st[k]; if (typeof v === "string") o[k] = v; } catch (e) {} }
    function bool(k) { try { var v = st[k]; if (typeof v === "boolean") o[k] = v; } catch (e) {} }
    num("paragraphIndent"); num("paragraphSpacing"); num("listSpacing");
    str("leadingTrim"); str("textWrapStyle"); bool("hangingList"); bool("hangingPunctuation");
    return o;
  }
  if (P.ds.textStyles) {
    try {
      var ts = await figma.getLocalTextStylesAsync();
      for (var tsi = 0; tsi < ts.length && tsi < 2000; tsi++) {
        var st = ts[tsi];
        ds.textStyles.push({ id: st.id, name: String(st.name).slice(0, 200), fontName: { family: st.fontName.family, style: st.fontName.style }, fontSize: st.fontSize,
          lineHeight: st.lineHeight, letterSpacing: st.letterSpacing, textCase: String(st.textCase), textDecoration: String(st.textDecoration), remote: !!st.remote,
          paragraph: paragraphOf(st) });
      }
    } catch (e) { ds.notes.push("text-styles-failed"); }
  }
  if (P.ds.effectStyles) {
    try {
      var es = await figma.getLocalEffectStylesAsync();
      for (var esi = 0; esi < es.length && esi < 1000; esi++) {
        var ef = es[esi];
        ds.effectStyles.push({ id: ef.id, name: String(ef.name).slice(0, 200), remote: !!ef.remote, effects: ef.effects.map(function (x) {
          var o = { type: x.type, radius: x.radius, visible: x.visible !== false };
          if (x.color) o.color = { r: x.color.r, g: x.color.g, b: x.color.b, a: x.color.a };
          if (x.offset) o.offset = { x: x.offset.x, y: x.offset.y };
          if (typeof x.spread === "number") o.spread = x.spread;
          return o;
        }) });
      }
    } catch (e) { ds.notes.push("effect-styles-failed"); }
  }
  out.ds = ds;
}
return out;
`;

export function PROBE_SCRIPT(o: ProbeOptions): string {
	return encodePayload("probe", o) + PROBE_BODY;
}

// ---------------------------------------------------------------------------------------------
// IMAGES (spec §11.3)
// ---------------------------------------------------------------------------------------------

export interface FilePin {
	fileKey: string | null;
	fileName: string;
	pageId: string;
}

/**
 * One image, or one part of an image whose base64 is larger than a batch (Cloud: 600 KB raw, so a
 * 2 MB photo travels as several messages, each under the relay budget). Parts wait in a plugin
 * registry until the last arrives; entries older than 10 minutes are dropped on every call.
 */
export interface ImageUploadItem {
	id: string;
	b64: string;
	part?: { i: number; n: number };
}

export interface ImagesPayload extends FilePin {
	items: ImageUploadItem[];
}

const IMAGES_BODY = `${FILE_CHECK}
var FH = await fhCheck();
if (FH.error) return FH;
var parts = (globalThis.__fhImageParts = globalThis.__fhImageParts || {});
var now = Date.now();
for (var pk in parts) if (Object.prototype.hasOwnProperty.call(parts, pk) && now - parts[pk].at > 600000) delete parts[pk];
var hashes = {}; var failed = []; var pending = [];
for (var i = 0; i < P.items.length; i++) {
  var it = P.items[i];
  var b64 = it.b64;
  if (it.part) {
    var entry = parts[it.id] || (parts[it.id] = { at: now, n: it.part.n, got: 0, chunks: [] });
    if (typeof entry.chunks[it.part.i] !== "string") entry.got++;
    entry.chunks[it.part.i] = it.b64; entry.at = now;
    if (entry.got < entry.n) { pending.push(it.id); continue; }
    b64 = entry.chunks.join("");
    delete parts[it.id];
  }
  try { hashes[it.id] = figma.createImage(figma.base64Decode(b64)).hash; }
  catch (e) { failed.push({ id: it.id, error: fhMsg(e) }); }
}
return { hashes: hashes, failed: failed, pending: pending };
`;

export function IMAGES_SCRIPT(p: ImagesPayload, label = "images"): string {
	return encodePayload(label, p) + IMAGES_BODY;
}

export interface ImagesResult {
	hashes: Record<string, string>;
	failed: Array<{ id: string; error: string }>;
	/** Image ids whose parts arrived but not all of them yet. */
	pending?: string[];
}

// ---------------------------------------------------------------------------------------------
// BUILD (spec §11.4)
// ---------------------------------------------------------------------------------------------

export interface BuildChunkPayload extends FilePin {
	importId: string;
	parentId?: string;
	isFirst: boolean;
	chunk: { i: number; n: number };
	/** spec id → Figma id of parents created by earlier chunks ("@c" = the Section). */
	parents: Record<string, string>;
	ops: BuildOp[];
	svgs: Record<string, string>;
	fonts: Array<{ family: string; style: string }>;
	fallbackFont: { family: string; style: string };
	/** Per font (`family|style`), the fallback font of the same weight and italic, used when that font fails to load. */
	fallbackFonts?: Record<string, { family: string; style: string }>;
	/** Per-font load limit in ms (default 8000; tests shorten it). */
	fontLoadTimeoutMs?: number;
	vars: string[];
	collections: string[];
	/** "#rrggbbaa" → variable id, applied to SOLID paints of created vectors (§10.5). */
	svgColorBindings: Record<string, string>;
}

export interface BuildChunkResult {
	cancelled?: boolean;
	/**
	 * The chunk stopped before creating anything: "container" when the Section couldn't be created,
	 * "parent" when placement.parentId no longer exists (deleted during the capture).
	 */
	fatal?: "container" | "parent";
	/** "Family Style" → runs drawn in the fallback font because that font didn't load. */
	fontsFailed?: Record<string, number>;
	ids: Record<string, string>;
	failed: string[];
	created: number;
	errors: Array<{ id: string; code: string; message: string }>;
	warnings: Array<{ code: string; count: number; example?: string }>;
	textStyles?: number;
	effectStyles?: number;
}

const PAINT_HELPERS = String.raw`
function clamp01(v) { v = Number(v); return v < 0 ? 0 : v > 1 ? 1 : (v === v ? v : 0); }
function solidPaint(p) {
  var paint = null;
  var util = figma.util;
  if (p.p3 && util && typeof util.solidPaint === "function") {
    try { paint = util.solidPaint({ space: "DISPLAY_P3", r: p.p3.r, g: p.p3.g, b: p.p3.b }, { opacity: p.opacity }); } catch (e) { paint = null; }
  }
  if (!paint && p.css && util && typeof util.solidPaint === "function") {
    try { paint = util.solidPaint(p.css, { opacity: p.opacity }); } catch (e) { paint = null; }
  }
  if (!paint) paint = { type: "SOLID", color: { r: clamp01(p.color.r), g: clamp01(p.color.g), b: clamp01(p.color.b) }, opacity: clamp01(p.opacity) };
  if (p.blendMode) paint = Object.assign({}, paint, { blendMode: p.blendMode });
  return paint;
}
function rawPaint(p) {
  if (p.type === "SOLID") return solidPaint(p);
  var o;
  if (p.type === "IMAGE") {
    o = { type: "IMAGE", imageHash: p.imageHash, scaleMode: p.scaleMode, opacity: clamp01(p.opacity) };
    if (p.imageTransform) o.imageTransform = p.imageTransform;
    if (typeof p.scalingFactor === "number") o.scalingFactor = p.scalingFactor;
  } else {
    o = { type: p.type, gradientTransform: p.gradientTransform, gradientStops: p.gradientStops, opacity: clamp01(p.opacity) };
  }
  if (p.blendMode) o.blendMode = p.blendMode;
  return o;
}
`;

const BUILD_BODY = String.raw`
var FH = await fhCheck();
if (FH.error) return FH;
var reg = (globalThis.__fhImport = globalThis.__fhImport || {});
var nodes = {}; var ids = {}; var failed = {}; var errors = []; var warnings = [];
var skipped = 0; var textStyles = 0; var effectStyles = 0;
var currentOp = null;
function done(extra) {
  var agg = {}; var list = [];
  for (var i = 0; i < warnings.length; i++) {
    var w = warnings[i];
    if (!agg[w.code]) { agg[w.code] = { code: w.code, count: 0 }; list.push(agg[w.code]); }
    agg[w.code].count++;
    if (!agg[w.code].example && w.example) agg[w.code].example = String(w.example).slice(0, 80);
  }
  var res = { ids: ids, failed: Object.keys(failed), created: Object.keys(nodes).length, skipped: skipped, errors: errors.slice(0, 50),
    warnings: list.slice(0, 50), textStyles: textStyles, effectStyles: effectStyles, fontsFailed: fontsFailed };
  if (extra) for (var k in extra) res[k] = extra[k];
  return res;
}
if (reg[P.importId] === "cancelled") return done({ cancelled: true });
if (P.isFirst) { try { figma.commitUndo(); } catch (e) {} }
function warn(code, example) { warnings.push({ code: code, example: example }); }
function safe(prop, fn) { try { fn(); } catch (e) { warnings.push({ code: "PROP_FAILED:" + prop, example: fhMsg(e) }); } }
var fontOk = {};
var fontsFailed = {};
// Figma can leave a font load pending forever (found live: SF Pro, listed as a local font on macOS,
// never loaded and the chunk hung until its timeout). Loads run in parallel, each bounded, and a
// font that timed out is remembered for the rest of this import so later chunks don't wait again.
var FONT_LOAD_MS = typeof P.fontLoadTimeoutMs === "number" ? P.fontLoadTimeoutMs : 8000;
function fontWithin(p) {
  var t;
  var guard = new Promise(function (_, rej) { t = setTimeout(function () { rej(new Error("FONT_LOAD_TIMEOUT")); }, FONT_LOAD_MS); });
  return Promise.race([p, guard]).then(function (v) { clearTimeout(t); return v; }, function (e) { clearTimeout(t); throw e; });
}
var deadKey = "deadFonts:" + P.importId;
var deadFonts = (reg[deadKey] && typeof reg[deadKey] === "object") ? reg[deadKey] : (reg[deadKey] = {});
await Promise.all(P.fonts.map(function (f) {
  var fk = f.family + "|" + f.style;
  if (deadFonts[fk]) { warn("FONT_LOAD_FAILED", f.family + " " + f.style); fontsFailed[f.family + " " + f.style] = 0; return null; }
  return fontWithin(figma.loadFontAsync(f)).then(function () { fontOk[fk] = true; }, function (e) {
    var timedOut = fhMsg(e) === "FONT_LOAD_TIMEOUT";
    if (timedOut) deadFonts[fk] = true;
    warn("FONT_LOAD_FAILED", f.family + " " + f.style);
    fontsFailed[f.family + " " + f.style] = 0;
  });
}));
var fb = null;
var fbList = [P.fallbackFont, { family: "Inter", style: "Regular" }];
for (var fbi = 0; fbi < fbList.length && !fb; fbi++) {
  var c0 = fbList[fbi];
  if (!c0) continue;
  if (fontOk[c0.family + "|" + c0.style]) { fb = c0; break; }
  if (deadFonts[c0.family + "|" + c0.style]) continue;
  try { await fontWithin(figma.loadFontAsync(c0)); fontOk[c0.family + "|" + c0.style] = true; fb = c0; } catch (e) {}
}
// A font that failed falls back to the fallback family in the same weight and italic (planned
// host-side), so "SF Pro Bold" becomes "Inter Bold", not "Inter Regular". Those loads are bounded too.
var FBF = P.fallbackFonts || {};
var altNeeded = {};
for (var afi = 0; afi < P.fonts.length; afi++) {
  var af = P.fonts[afi], afk = af.family + "|" + af.style, alt = FBF[afk];
  if (fontOk[afk] || !alt) continue;
  var altk = alt.family + "|" + alt.style;
  if (!fontOk[altk] && !deadFonts[altk]) altNeeded[altk] = alt;
}
await Promise.all(Object.keys(altNeeded).map(function (k) {
  return fontWithin(figma.loadFontAsync(altNeeded[k])).then(function () { fontOk[k] = true; }, function (e) {
    if (fhMsg(e) === "FONT_LOAD_TIMEOUT") deadFonts[k] = true;
  });
}));
function runFont(r) {
  if (r && r.font && fontOk[r.font.family + "|" + r.font.style]) return r.font;
  var alt = r && r.font && FBF[r.font.family + "|" + r.font.style];
  if (alt && fontOk[alt.family + "|" + alt.style]) return alt;
  return fb;
}
var V = {};
for (var vi = 0; vi < P.vars.length; vi++) { try { var vv = await figma.variables.getVariableByIdAsync(P.vars[vi]); if (vv) V[P.vars[vi]] = vv; } catch (e) {} }
var C = {};
for (var ci = 0; ci < P.collections.length; ci++) { try { var cc = await figma.variables.getVariableCollectionByIdAsync(P.collections[ci]); if (cc) C[P.collections[ci]] = cc; } catch (e) {} }
var PARENT = null;
if (P.parentId) { try { PARENT = await figma.getNodeByIdAsync(P.parentId); } catch (e) { PARENT = null; } }
if (typeof FH.page.loadAsync === "function") { try { await FH.page.loadAsync(); } catch (e) {} }
var CONTAINER = null;
if (P.parents["@c"]) { try { CONTAINER = await figma.getNodeByIdAsync(P.parents["@c"]); } catch (e) { CONTAINER = null; } }
// The font, variable and node prefetch above awaited: CLEANUP may have run meanwhile.
if (reg[P.importId] === "cancelled") return done({ cancelled: true });
// The placement node was deleted after the probe (for example during the capture): nothing can be built.
if (P.parentId && (!PARENT || PARENT.removed)) return done({ fatal: "parent" });

function isAuto(n) { return !!(n && n.layoutMode && n.layoutMode !== "NONE"); }
function bindPaint(paint, varId) {
  if (!varId) return paint;
  if (!V[varId]) { warn("PROP_FAILED:bind:fill", "variable missing"); return paint; }
  try { return figma.variables.setBoundVariableForPaint(paint, "color", V[varId]); }
  catch (e) { warn("PROP_FAILED:bind:fill", fhMsg(e)); return paint; }
}
function bindEffect(e, b) {
  if (!b) return e;
  var fields = ["color", "radius", "spread", "offsetX", "offsetY"];
  for (var i = 0; i < fields.length; i++) {
    var id = b[fields[i]];
    if (!id || !V[id]) continue;
    try { e = figma.variables.setBoundVariableForEffect(e, fields[i], V[id]); } catch (x) { warn("PROP_FAILED:bind:effect", fhMsg(x)); }
  }
  return e;
}
function applyStrokes(n, s, varId) {
  n.strokes = [bindPaint(solidPaint(s.paint), varId)];
  var w = s.weights;
  if (w.top === w.right && w.top === w.bottom && w.top === w.left) n.strokeWeight = w.top;
  else if ("strokeTopWeight" in n) { n.strokeTopWeight = w.top; n.strokeRightWeight = w.right; n.strokeBottomWeight = w.bottom; n.strokeLeftWeight = w.left; }
  else n.strokeWeight = Math.max(w.top, w.right, w.bottom, w.left);
  n.strokeAlign = s.align;
  if (s.dash) safe("dash", function () { n.dashPattern = s.dash; });
  if (s.cap) safe("strokeCap", function () { n.strokeCap = s.cap; });
}
function applyRadius(n, r) {
  if (r.topLeft === r.topRight && r.topLeft === r.bottomRight && r.topLeft === r.bottomLeft) n.cornerRadius = r.topLeft;
  else { n.topLeftRadius = r.topLeft; n.topRightRadius = r.topRight; n.bottomRightRadius = r.bottomRight; n.bottomLeftRadius = r.bottomLeft; }
}
function track(t) { var o = { type: t.type }; if (typeof t.value === "number") o.value = t.value; return o; }
function applyLayout(n, L, op) {
  if (L.mode === "GRID") {
    n.layoutMode = "GRID";
    safe("layout:grid", function () {
      n.gridRowCount = Math.max(1, L.rows.length); n.gridColumnCount = Math.max(1, L.columns.length);
      n.gridRowGap = L.rowGap; n.gridColumnGap = L.columnGap;
      n.gridColumnSizes = L.columns.map(track); n.gridRowSizes = L.rows.map(track);
    });
  } else {
    n.layoutMode = L.mode;
    if (L.wrap) safe("layout:wrap", function () { n.layoutWrap = "WRAP"; if (typeof L.counterAxisSpacing === "number") n.counterAxisSpacing = L.counterAxisSpacing; if (L.alignContent) n.counterAxisAlignContent = L.alignContent; });
    safe("layout:spacing", function () { n.itemSpacing = L.itemSpacing; });
    safe("layout:align", function () { n.primaryAxisAlignItems = L.primaryAlign; n.counterAxisAlignItems = L.counterAlign; });
  }
  safe("layout:padding", function () { n.paddingTop = L.padding.top; n.paddingRight = L.padding.right; n.paddingBottom = L.padding.bottom; n.paddingLeft = L.padding.left; });
  safe("layout:strokes", function () { n.strokesIncludedInLayout = !!L.strokesIncludedInLayout; });
  // HUG is applied in FINALIZE, once the children exist; until then the frame keeps its measured
  // size (turning auto layout on can collapse an empty frame, so it is resized again).
  safe("layout:sizing", function () { n.primaryAxisSizingMode = "FIXED"; n.counterAxisSizingMode = "FIXED"; });
  safe("layout:size", function () { n.resize(Math.max(0.01, op.rel.w), Math.max(0.01, op.rel.h)); });
}
function setEffects(n, list) {
  try { n.effects = list; return; }
  catch (e) {
    // Newer API versions may want blurType on blur effects; retry once with it.
    var hasBlur = false;
    var alt = list.map(function (x) {
      if (x.type !== "LAYER_BLUR" && x.type !== "BACKGROUND_BLUR") return x;
      hasBlur = true;
      return Object.assign({}, x, { blurType: "NORMAL" });
    });
    if (!hasBlur) throw e;
    n.effects = alt;
  }
}
function place(n, op, pr) {
  var x = op.rel.x + pr.dx, y = op.rel.y + pr.dy;
  if (op.rot && op.rot.angle) {
    var t = op.rot.angle * Math.PI / 180, c = Math.cos(t), s = Math.sin(t), ox = op.rot.ox, oy = op.rot.oy;
    n.relativeTransform = [[c, -s, x + ox - (c * ox - s * oy)], [s, c, y + oy - (s * ox + c * oy)]];
  } else { n.x = x; n.y = y; }
}
function inGrid(pr, op) { return pr.node.layoutMode === "GRID" && op.child && op.child.grid && op.child.positioning !== "ABSOLUTE" && !pr.absolute; }
function appendTo(pr, n, op) {
  if (inGrid(pr, op)) pr.node.appendChildAt(n, op.child.grid.row, op.child.grid.column);
  else pr.node.appendChild(n);
}
function applyChildProps(n, op, pr) {
  var c = op.child;
  if (isAuto(pr.node)) {
    if (pr.absolute || (c && c.positioning === "ABSOLUTE")) {
      n.layoutPositioning = "ABSOLUTE";
      place(n, op, pr);
      var k = (c && c.constraints) || { horizontal: "MIN", vertical: "MIN" };
      safe("constraints", function () { n.constraints = { horizontal: k.horizontal, vertical: k.vertical }; });
      return;
    }
    if (!c) return;
    if (inGrid(pr, op)) {
      var g = c.grid;
      if (g.rowSpan > 1) safe("grid:span", function () { n.gridRowSpan = g.rowSpan; });
      if (g.columnSpan > 1) safe("grid:span", function () { n.gridColumnSpan = g.columnSpan; });
      safe("grid:align", function () { n.gridChildHorizontalAlign = g.horizontalAlign; n.gridChildVerticalAlign = g.verticalAlign; });
    }
    if (c.sizingH === "FILL") n.layoutSizingHorizontal = "FILL";
    if (c.sizingV === "FILL") safe("child:fillV", function () { n.layoutSizingVertical = "FILL"; });
  } else if (c && c.constraints) {
    n.constraints = { horizontal: c.constraints.horizontal, vertical: c.constraints.vertical };
  }
}
var fontWarned = {};
function rangeFont(r) {
  var f = runFont(r);
  if (f && r.font && f !== r.font) {
    var nm = r.font.family + " " + r.font.style;
    fontsFailed[nm] = (fontsFailed[nm] || 0) + 1;
    if (!fontWarned[nm]) { fontWarned[nm] = true; warn("FONT_FALLBACK", nm); }
  }
  return f;
}
// A run keeps its text style only when the style's font loaded: applying a style needs its font
// (setRangeTextStyleIdAsync "Requires the font to be loaded"), so otherwise the run gets its own
// captured typography in the fallback font, like an unstyled run.
function styled(r) { return !!(r.textStyleId && r.font && fontOk[r.font.family + "|" + r.font.style]); }
function rawTypography(n, r) {
  var s = r.s, e = r.e;
  safe("text:font", function () { var f = rangeFont(r); if (f) n.setRangeFontName(s, e, f); });
  safe("text:size", function () { n.setRangeFontSize(s, e, r.size); });
  safe("text:lineHeight", function () { n.setRangeLineHeight(s, e, r.lh); });
  safe("text:letterSpacing", function () { n.setRangeLetterSpacing(s, e, { unit: "PIXELS", value: r.ls }); });
  safe("text:decoration", function () { n.setRangeTextDecoration(s, e, r.deco); });
  decoDetails(n, r);
  if (r.textCase && r.textCase !== "ORIGINAL") safe("text:case", function () { n.setRangeTextCase(s, e, r.textCase); });
}
function decoCustom(r) {
  if (r.deco === "NONE") return false;
  return !!((r.decoStyle && r.decoStyle !== "SOLID") || r.decoColor || typeof r.decoThickness === "number" || (r.decoOffset && r.decoOffset.unit !== "AUTO") || r.skipInk === false);
}
// Decoration style, color, thickness, offset and skip-ink: a text style carries none of them.
function decoDetails(n, r) {
  var s = r.s, e = r.e;
  if (r.deco === "NONE") return;
  if (r.decoStyle) safe("text:decorationStyle", function () { n.setRangeTextDecorationStyle(s, e, r.decoStyle); });
  if (r.decoColor) safe("text:decorationColor", function () { n.setRangeTextDecorationColor(s, e, { value: solidPaint(r.decoColor) }); });
  if (typeof r.decoThickness === "number") safe("text:decorationThickness", function () { n.setRangeTextDecorationThickness(s, e, { unit: "PIXELS", value: r.decoThickness }); });
  if (r.decoOffset) safe("text:decorationOffset", function () { n.setRangeTextDecorationOffset(s, e, r.decoOffset); });
  if (typeof r.skipInk === "boolean") safe("text:decorationSkipInk", function () { n.setRangeTextDecorationSkipInk(s, e, r.skipInk); });
}
function applyText(n, op) {
  var whole = !!(op.fills && op.fills.length);
  for (var i = 0; i < op.runs.length; i++) {
    (function (r) {
      var s = r.s, e = r.e;
      if (!(e > s)) return;
      if (!styled(r)) rawTypography(n, r);
      if (!whole && r.fill) safe("text:fill", function () { n.setRangeFills(s, e, [bindPaint(solidPaint(r.fill), r.bind && r.bind.fill)]); });
      if (r.href) safe("text:hyperlink", function () { n.setRangeHyperlink(s, e, { type: "URL", value: r.href }); });
      if (!styled(r) && r.bind) {
        for (var field in r.bind) {
          if (field === "fill" || !Object.prototype.hasOwnProperty.call(r.bind, field)) continue;
          (function (fld, id) { safe("bind:" + fld, function () { if (!V[id]) throw new Error("variable missing"); n.setRangeBoundVariable(s, e, fld, V[id]); }); })(field, r.bind[field]);
        }
      }
    })(op.runs[i]);
  }
  if (op.list) {
    for (var li = 0; li < op.list.ranges.length; li++) {
      (function (rg) {
        safe("text:list", function () { n.setRangeListOptions(rg[0], rg[1], { type: op.list.type }); });
        if (op.list.spacing) safe("text:listSpacing", function () { n.setRangeListSpacing(rg[0], rg[1], op.list.spacing); });
      })(op.list.ranges[li]);
    }
  }
  if (op.paragraphIndent) safe("text:indent", function () { n.paragraphIndent = op.paragraphIndent; });
  safe("text:align", function () { n.textAlignHorizontal = op.align; });
  if (whole) safe("fills", function () { n.fills = op.fills.map(function (p, i) { return bindPaint(rawPaint(p), op.bind && op.bind.fills ? op.bind.fills[i] : null); }); });
  if (op.stroke) safe("text:stroke", function () { n.strokes = [solidPaint(op.stroke.paint)]; n.strokeWeight = op.stroke.width; n.strokeAlign = "OUTSIDE"; });
  safe("text:resize", function () {
    var w = Math.max(0.01, op.rel.w), h = Math.max(0.01, op.rel.h);
    if (op.autoResize === "WIDTH_AND_HEIGHT") n.textAutoResize = "WIDTH_AND_HEIGHT";
    else if (op.autoResize === "HEIGHT") { n.resize(w, h); n.textAutoResize = "HEIGHT"; }
    else { n.textAutoResize = "NONE"; n.resize(w, h); }
  });
  if (op.truncation) safe("text:truncation", function () { n.textTruncation = "ENDING"; if (op.truncation.maxLines) n.maxLines = op.truncation.maxLines; });
}
// One line in the browser must stay one line: Figma's metrics (or a substituted weight) can make
// the text a few pixels wider than the box Chrome gave it, and a fixed-width box then wraps it
// ("Get / started"). Such a text hugs its width instead, keeping its centre or right edge.
function keepOneLine(n, op) {
  if (op.autoResize !== "HEIGHT" || /\n/.test(op.characters || "")) return;
  var size = 0;
  for (var i = 0; i < op.runs.length; i++) if (op.runs[i].size > size) size = op.runs[i].size;
  if (!size) size = typeof n.fontSize === "number" ? n.fontSize : 16;
  if (!(op.rel.h <= size * 2.2) || !(n.height > op.rel.h * 1.3)) return;
  safe("text:oneLine", function () {
    var w0 = n.width, x0 = n.x;
    var pa = n.parent;
    var inFlow = isAuto(pa) && n.layoutPositioning !== "ABSOLUTE";
    // A fill-width child can't hug; it hugs now, and a parent that holds only this text centres
    // (or right-aligns) it the way text-align did.
    if (inFlow) n.layoutSizingHorizontal = "HUG";
    n.textAutoResize = "WIDTH_AND_HEIGHT";
    var dw = n.width - w0;
    if (inFlow) {
      // Siblings may not be built yet, so the plan says whether this text is the only child.
      if (op.soleChild && (op.align === "CENTER" || op.align === "RIGHT")) {
        var v = op.align === "CENTER" ? "CENTER" : "MAX";
        if (pa.layoutMode === "VERTICAL") pa.counterAxisAlignItems = v; else if (pa.layoutMode === "HORIZONTAL") pa.primaryAxisAlignItems = v;
      }
    } else if (dw > 0) {
      if (op.align === "CENTER") n.x = x0 - dw / 2;
      else if (op.align === "RIGHT") n.x = x0 - dw;
    }
  });
}
async function applyTextStyles(n, op) {
  for (var i = 0; i < op.runs.length; i++) {
    var r = op.runs[i];
    if (!r.textStyleId || !(r.e > r.s)) continue;
    // Font didn't load: applyText already gave the run its own typography.
    if (!styled(r)) { warn("TEXT_STYLE_DETACHED", op.name); continue; }
    try { await n.setRangeTextStyleIdAsync(r.s, r.e, r.textStyleId); }
    catch (e) {
      // A style removed mid-import, or any other refusal: the run keeps its captured typography.
      warn("PROP_FAILED:textStyle", fhMsg(e));
      warn("TEXT_STYLE_DETACHED", op.name);
      rawTypography(n, r);
      continue;
    }
    // A text style has no decoration style/color/thickness/offset/skip-ink. The matcher only picks
    // a style for runs that use the defaults; a run that still carries details gets them after the
    // style (so applying it can't reset them), checked by the detach test below.
    if (decoCustom(r)) decoDetails(n, r);
    var got = null;
    try { got = n.getRangeTextStyleId(r.s, r.e); } catch (e) { got = null; }
    if (got !== r.textStyleId) warn("TEXT_STYLE_DETACHED", op.name);
    else textStyles++;
  }
}
function hex2(v) { var h = Math.round(clamp01(v) * 255).toString(16); return h.length < 2 ? "0" + h : h; }
function bindSvgColors(n) {
  var map = P.svgColorBindings;
  if (!map || !Object.keys(map).length || typeof n.findAll !== "function") return;
  var vectors = n.findAll(function (x) { return "fills" in x; });
  for (var i = 0; i < vectors.length; i++) {
    var v = vectors[i];
    ["fills", "strokes"].forEach(function (prop) {
      var paints = v[prop];
      if (!Array.isArray(paints)) return;
      var changed = false;
      var next = paints.map(function (p) {
        if (!p || p.type !== "SOLID") return p;
        var key = "#" + hex2(p.color.r) + hex2(p.color.g) + hex2(p.color.b) + hex2(p.opacity === undefined ? 1 : p.opacity);
        var id = map[key];
        if (!id || !V[id]) return p;
        try { changed = true; return figma.variables.setBoundVariableForPaint(p, "color", V[id]); } catch (e) { return p; }
      });
      if (changed) safe("bind:svg", function () { v[prop] = next; });
    });
  }
}
function rescale(n, rel) {
  var w = Math.max(0.01, rel.w), h = Math.max(0.01, rel.h);
  if (Math.abs(n.width - w) <= 0.5 && Math.abs(n.height - h) <= 0.5) return;
  var sx = w / Math.max(0.01, n.width), sy = h / Math.max(0.01, n.height);
  if (Math.abs(sx - sy) < 0.01 && typeof n.rescale === "function") n.rescale(sx);
  else n.resize(w, h);
}
function placeholderRect(op, pr) {
  var r = null;
  try {
    r = figma.createRectangle();
    r.name = ("⚠ " + op.name).slice(0, 120);
    if (op.tag) r.setPluginData("fhImport", P.importId);
    r.resize(Math.max(0.01, op.rel.w), Math.max(0.01, op.rel.h));
    pr.node.appendChild(r);
    place(r, op, pr);
    if (isAuto(pr.node) && (pr.absolute || (op.child && op.child.positioning === "ABSOLUTE"))) { r.layoutPositioning = "ABSOLUTE"; place(r, op, pr); }
    r.fills = [{ type: "SOLID", color: { r: 0.898, g: 0.906, b: 0.922 } }];
  } catch (e) {
    if (r && !r.removed) { try { r.remove(); } catch (x) {} }
  }
}
async function parentOf(op) {
  var p = op.parent, dx = 0, dy = 0, moved = false, hops = 0;
  while (failed[p] && hops++ < 10000) { dx += failed[p].dx; dy += failed[p].dy; p = failed[p].parent; moved = true; }
  // Never past the import container: a child of a failed root would land loose in the person's file.
  if (moved && (p === "@page" || p === "@parent")) return { skip: true };
  var node = null;
  if (p === "@page") node = FH.page;
  else if (p === "@parent") node = PARENT;
  else if (nodes[p]) node = nodes[p];
  else if (P.parents[p]) { try { node = await figma.getNodeByIdAsync(P.parents[p]); } catch (e) { node = null; } }
  if (!node || node.removed) { if (p !== "@parent") reg[P.importId] = "cancelled"; return null; }
  var container = nodes["@c"] || CONTAINER;
  if (container && container.removed) { reg[P.importId] = "cancelled"; return null; }
  return { node: node, dx: dx, dy: dy, absolute: moved };
}
for (var oi = 0; oi < P.ops.length; oi++) {
  var op = P.ops[oi];
  if (reg[P.importId] === "cancelled") return done({ cancelled: true });
  currentOp = op.id;
  var pr = await parentOf(op);
  // CLEANUP may have run while we waited: re-check before creating anything.
  if (reg[P.importId] === "cancelled") return done({ cancelled: true });
  if (!pr) {
    if (op.parent === "@parent") return done({ fatal: "parent" });
    return done({ cancelled: true });
  }
  if (pr.skip) { skipped++; failed[op.id] = { parent: op.parent, dx: op.rel.x, dy: op.rel.y }; continue; }
  var n = null;
  try {
    // ---- STRUCTURAL: synchronous from create to append; a throw here fails the op ----
    switch (op.op) {
      case "container": n = figma.createSection(); break;
      case "frame": n = figma.createFrame(); n.fills = []; break;
      case "rect": case "image": n = figma.createRectangle(); break;
      case "text": {
        n = figma.createText();
        var f0 = runFont(op.runs[0]);
        if (!f0) throw new Error("no font could be loaded");
        n.fontName = f0;
        n.characters = op.characters;
        break;
      }
      case "svg": {
        var markup = P.svgs[op.svg];
        if (typeof markup !== "string") throw new Error("svg markup missing");
        n = figma.createNodeFromSvg(markup);
        // createNodeFromSvg gives its wrapping frame a white fill (live-results.md): an icon would
        // sit on a white box. The SVG's own shapes are its children.
        try { n.fills = []; } catch (e) {}
        break;
      }
      default: throw new Error("unknown op " + op.op);
    }
    n.name = op.name;
    if (op.tag) n.setPluginData("fhImport", P.importId);
    if (op.op === "container") n.resizeWithoutConstraints(Math.max(1, op.rel.w), Math.max(1, op.rel.h));
    else if (op.op !== "text" && op.op !== "svg") n.resize(Math.max(0.01, op.rel.w), Math.max(0.01, op.rel.h));
    appendTo(pr, n, op);
    place(n, op, pr);
    // ---- OPTIONAL: each setter isolated; a failure is a warning and the node survives ----
    (function (n, op, pr) {
      var bind = op.bind || {};
      if (op.fills && op.op !== "text") safe("fills", function () { n.fills = op.fills.map(function (p, i) { return bindPaint(rawPaint(p), bind.fills ? bind.fills[i] : null); }); });
      if (op.strokes) safe("strokes", function () { applyStrokes(n, op.strokes, bind.strokeColor); });
      if (op.radius) safe("radius", function () { applyRadius(n, op.radius); });
      if (op.effects && op.effects.length) safe("effects", function () { setEffects(n, op.effects.map(function (e, i) { return bindEffect(e, bind.effects ? bind.effects[i] : null); })); });
      if (typeof op.opacity === "number") safe("opacity", function () { n.opacity = op.opacity; });
      if (op.blendMode) safe("blendMode", function () { n.blendMode = op.blendMode; });
      if (op.op === "frame") safe("clips", function () { n.clipsContent = !!op.clips; });
      if (op.layout) safe("layout", function () { applyLayout(n, op.layout, op); });
      if (op.op === "text") applyText(n, op);
      if (op.op === "svg") safe("svg", function () { rescale(n, op.rel); bindSvgColors(n); });
      if (op.op !== "container") safe("child", function () { applyChildProps(n, op, pr); });
      var modes = op.explicitModes || [];
      for (var m = 0; m < modes.length; m++) {
        (function (mm) { safe("explicitMode", function () { if (!C[mm.collectionId]) throw new Error("collection missing"); n.setExplicitVariableModeForCollection(C[mm.collectionId], mm.modeId); }); })(modes[m]);
      }
      var fields = bind.fields || {};
      for (var field in fields) {
        if (!Object.prototype.hasOwnProperty.call(fields, field)) continue;
        (function (fld, id) { safe("bind:" + fld, function () { if (!V[id]) throw new Error("variable missing"); n.setBoundVariable(fld, V[id]); }); })(field, fields[field]);
      }
    })(n, op, pr);
    // ---- ASYNC setters: only after append, so an interleaved CLEANUP can never orphan this node ----
    if (op.effectStyleId) {
      try { await n.setEffectStyleIdAsync(op.effectStyleId); effectStyles++; } catch (e) { warn("PROP_FAILED:effectStyle", fhMsg(e)); }
    }
    if (op.op === "text") { await applyTextStyles(n, op); keepOneLine(n, op); }
    nodes[op.id] = n;
    if (op.keepId) ids[op.id] = n.id;
  } catch (e) {
    if (n && !n.removed) { try { n.remove(); } catch (x) {} }
    errors.push({ id: op.id, code: "OP_FAILED", message: fhMsg(e) });
    failed[op.id] = { parent: op.parent, dx: op.rel.x, dy: op.rel.y };
    if (op.op === "svg") { warn("SVG_IMPORT_FAILED", op.name); placeholderRect(op, pr); }
    if (op.op === "container") return done({ fatal: "container" });
  }
}
return done(null);
`;

export function BUILD_CHUNK_SCRIPT(p: BuildChunkPayload): string {
	return (
		encodePayload(`build chunk ${p.chunk.i}/${p.chunk.n}`, p) +
		FILE_CHECK +
		PAINT_HELPERS +
		BUILD_BODY
	);
}

// ---------------------------------------------------------------------------------------------
// FINALIZE (spec §11.5)
// ---------------------------------------------------------------------------------------------

export interface FinalizePayload extends FilePin {
	importId: string;
	/** Post-order; ids are Figma ids. */
	entries: Array<{
		fid: string;
		ownH?: true;
		ownV?: true;
		childH?: "HUG";
		childV?: "HUG";
		itemReverseZIndex?: true;
	}>;
	fixed: Array<{ root: string; ids: string[] }>;
	reference: Array<{
		root: string;
		tiles: Array<{
			imageHash: string;
			rel: { x: number; y: number; w: number; h: number };
		}>;
	}>;
	/** Figma id of the Section to fit around its frames, or null. */
	section: string | null;
	sectionPadding: number;
	/** Root frame Figma ids (sizes are returned; zoom target when there is no Section). */
	roots: string[];
}

export interface FinalizeResult {
	frames: Record<string, { w: number; h: number }>;
	warnings: Array<{ code: string; count: number; example?: string }>;
	zoomed: boolean;
}

const FINALIZE_BODY = String.raw`
var FH = await fhCheck();
if (FH.error) return FH;
var warnings = [];
function safe(prop, fn) { try { fn(); } catch (e) { warnings.push({ code: "PROP_FAILED:" + prop, count: 1, example: fhMsg(e) }); } }
async function get(id) { try { var n = await figma.getNodeByIdAsync(id); return n && !n.removed ? n : null; } catch (e) { return null; } }
for (var i = 0; i < P.entries.length; i++) {
  var e = P.entries[i];
  var n = await get(e.fid);
  if (!n) continue;
  (function (n, e) {
    function hug(axis) {
      var prop = axis === "H" ? "layoutSizingHorizontal" : "layoutSizingVertical";
      try { n[prop] = "HUG"; }
      catch (x) {
        var horizontal = n.layoutMode === "HORIZONTAL";
        var primary = axis === "H" ? horizontal : !horizontal;
        safe("hug", function () { if (primary) n.primaryAxisSizingMode = "AUTO"; else n.counterAxisSizingMode = "AUTO"; });
      }
    }
    if (e.ownH || e.childH === "HUG") hug("H");
    if (e.ownV || e.childV === "HUG") hug("V");
    if (e.itemReverseZIndex) safe("itemReverseZIndex", function () { n.itemReverseZIndex = true; });
  })(n, e);
}
for (var fi = 0; fi < P.fixed.length; fi++) {
  var fx = P.fixed[fi];
  var root = await get(fx.root);
  if (!root) continue;
  var count = 0;
  for (var k = 0; k < fx.ids.length; k++) { var c = await get(fx.ids[k]); if (c && c.parent && c.parent.id === root.id) { safe("fixed", function () { root.appendChild(c); }); count++; } }
  if (count) safe("numberOfFixedChildren", function () { root.numberOfFixedChildren = count; });
}
for (var ri = 0; ri < P.reference.length; ri++) {
  var ref = P.reference[ri];
  var rroot = await get(ref.root);
  if (!rroot) continue;
  var holder = null;
  try {
    holder = figma.createFrame();
    holder.name = "Reference (browser screenshot)";
    holder.fills = [];
    rroot.insertChild(0, holder);
    if (rroot.layoutMode && rroot.layoutMode !== "NONE") holder.layoutPositioning = "ABSOLUTE";
    holder.resize(Math.max(1, rroot.width), Math.max(1, rroot.height));
    holder.x = 0; holder.y = 0;
    holder.clipsContent = false;
    for (var t = 0; t < ref.tiles.length; t++) {
      var tile = ref.tiles[t];
      var rect = figma.createRectangle();
      holder.appendChild(rect);
      rect.name = "Tile " + (t + 1);
      rect.resize(Math.max(1, tile.rel.w), Math.max(1, tile.rel.h));
      rect.x = tile.rel.x; rect.y = tile.rel.y;
      rect.fills = [{ type: "IMAGE", imageHash: tile.imageHash, scaleMode: "FILL" }];
    }
    holder.visible = false;
    holder.locked = true;
  } catch (x) {
    warnings.push({ code: "REFERENCE_FAILED", count: 1, example: fhMsg(x) });
    if (holder && !holder.removed) { try { holder.remove(); } catch (y) {} }
  }
}
var frames = {};
for (var r2 = 0; r2 < P.roots.length; r2++) { var rn = await get(P.roots[r2]); if (rn) frames[P.roots[r2]] = { w: rn.width, h: rn.height }; }
var section = P.section ? await get(P.section) : null;
if (section) {
  safe("sectionFit", function () {
    var maxR = 0, maxB = 0;
    for (var s = 0; s < section.children.length; s++) { var ch = section.children[s]; maxR = Math.max(maxR, ch.x + ch.width); maxB = Math.max(maxB, ch.y + ch.height); }
    section.resizeWithoutConstraints(Math.max(1, maxR + P.sectionPadding), Math.max(1, maxB + P.sectionPadding));
  });
}
var zoomed = false;
var targets = section ? [section] : [];
if (!section) for (var z = 0; z < P.roots.length; z++) { var zn = await get(P.roots[z]); if (zn) targets.push(zn); }
if (targets.length && FH.page.id === figma.currentPage.id) safe("zoom", function () { figma.viewport.scrollAndZoomIntoView(targets); zoomed = true; });
var reg = (globalThis.__fhImport = globalThis.__fhImport || {});
delete reg[P.importId];
delete reg["deadFonts:" + P.importId];
try { figma.commitUndo(); } catch (e) {}
return { frames: frames, warnings: warnings.slice(0, 50), zoomed: zoomed };
`;

export function FINALIZE_SCRIPT(p: FinalizePayload): string {
	return encodePayload("finalize", p) + FILE_CHECK + FINALIZE_BODY;
}

// ---------------------------------------------------------------------------------------------
// CLEANUP and EXPORT (spec §11.6)
// ---------------------------------------------------------------------------------------------

export interface CleanupPayload extends FilePin {
	importId: string;
	/**
	 * Label only ("cleanup" vs "cleanup (first pass)"). No pass deletes the cancel flag: a chunk
	 * still awaiting font loads when both passes ran must find it when it reaches its op loop.
	 * importIds are random per import, so the leftover entry is one short string; only FINALIZE
	 * deletes its own entry.
	 */
	last: boolean;
}

const CLEANUP_BODY = String.raw`
var reg = (globalThis.__fhImport = globalThis.__fhImport || {});
// The flag first: a timed-out chunk still running in this plugin stops at its next op.
reg[P.importId] = "cancelled";
var FH = await fhCheck();
if (FH.error) return FH;
var page = FH.page;
if (typeof page.loadAsync === "function") { try { await page.loadAsync(); } catch (e) {} }
function tagged(n) { try { return n.getPluginData("fhImport") === P.importId; } catch (e) { return false; } }
var list = [];
try { list = page.findAllWithCriteria({ pluginData: { keys: ["fhImport"] } }); }
catch (e) { list = page.findAll(function (n) { return tagged(n); }); }
list = list.filter(tagged);
if (figma.currentPage.id !== page.id) {
  var top = figma.currentPage.children;
  for (var i = 0; i < top.length; i++) if (tagged(top[i])) list.push(top[i]);
}
var set = {};
for (var j = 0; j < list.length; j++) set[list[j].id] = true;
var removed = 0;
for (var k = 0; k < list.length; k++) {
  var n = list[k];
  var p = n.parent, nested = false;
  while (p) { if (set[p.id]) { nested = true; break; } p = p.parent; }
  if (nested) continue;
  try { if (!n.removed) { n.remove(); removed++; } } catch (e) {}
}
return { removed: removed };
`;

export function CLEANUP_SCRIPT(p: CleanupPayload): string {
	return (
		encodePayload(p.last ? "cleanup" : "cleanup (first pass)", p) +
		FILE_CHECK +
		CLEANUP_BODY
	);
}

export interface ExportPayload extends FilePin {
	nodeId: string;
	width: number;
	/**
	 * When the export at `width` would be taller than this, it is narrowed (down to `minWidth`)
	 * so the PNG that travels back through the relay stays bounded. The comparison grid is relative
	 * to each image's width, so a narrower export still lines up with the screenshot.
	 */
	maxHeight?: number;
	minWidth?: number;
}

export interface ExportResult {
	b64: string;
	width: number;
	height: number;
	/** Taller than 8192 px at this width: the comparison only uses the top 8192 px (§11.6). */
	tall: boolean;
}

const EXPORT_BODY = String.raw`
var FH = await fhCheck();
if (FH.error) return FH;
var n = await figma.getNodeByIdAsync(P.nodeId);
if (!n || n.removed) return { error: { code: "FILE_CHANGED", reason: "node-deleted" } };
var w = P.width;
if (P.maxHeight && n.height * (w / Math.max(1, n.width)) > P.maxHeight) {
  w = Math.max(P.minWidth || 1, Math.floor(P.width * P.maxHeight / (n.height * (P.width / Math.max(1, n.width)))));
  if (w > P.width) w = P.width;
}
var scale = w / Math.max(1, n.width);
var bytes = await n.exportAsync({ format: "PNG", constraint: { type: "WIDTH", value: w } });
return { b64: figma.base64Encode(bytes), width: w, height: Math.round(n.height * scale), tall: n.height * scale > 8192 };
`;

export function EXPORT_SCRIPT(p: ExportPayload): string {
	return encodePayload("export", p) + FILE_CHECK + EXPORT_BODY;
}

/** Narrowed probe result (the script's `out`), for callers. */
export type ProbeScriptResult = ProbeResult;
