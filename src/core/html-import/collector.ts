/* istanbul ignore file */
/**
 * In-page scripts for figma_import_html (spec §5).
 *
 * Every page script is a real TypeScript function in this file whose compiled `.toString()` is
 * shipped to the browser by assembleSource(). That gives type-checking without a DOM lib, and one
 * source of truth for the page and the server. The rules that make it work:
 *
 * - Page functions and their helpers reference only each other, browser globals and their
 *   parameters. Nothing they touch may be imported: ts-jest/tsc would rewrite an imported binding
 *   to `module_1.name`, which doesn't exist in the page. The only runtime import here is the
 *   STYLE_KEYS data table, which the builders pass in as an argument.
 * - Helpers are top-level function declarations, so their `.toString()` carries their own name and
 *   the assembled prelude defines them. Exported builders are never called from page code.
 * - Every assembled source starts with a `__name` shim: the Worker is bundled by esbuild with
 *   keepNames, which inserts `__name(fn, "fn")` calls inside function bodies while `__name` itself
 *   lives at module top level (spec §5.1, review issue 1). tests/html-import/collector-bundle.test.ts
 *   bundles this file that way and runs every source.
 * - Capture-page sources are synchronous: with page JavaScript disabled, timers and animation
 *   frames never fire, so any in-page wait would hang (§4.4.0, verified exp 1). Waiting happens in
 *   the driver. Only the transcode (utility page) and blob (main world) sources return promises.
 * - `/* istanbul ignore file *\/` above keeps coverage counters out of the shipped bodies.
 *
 * DOM globals are declared module-locally as `any`: adding the DOM lib to the project would change
 * global typings for every other file.
 */

import { STYLE_KEYS } from "./style-keys.js";
import type { CollectorOptions, ImportMode, PrepareOptions } from "./types.js";

declare const document: any;
declare const window: any;
declare const getComputedStyle: any;
declare const XMLSerializer: any;
declare const DOMParser: any;
declare const DOMMatrix: any;
declare const DOMException: any;
declare const createImageBitmap: any;
declare const OffscreenCanvas: any;
declare const Image: any;

// biome-ignore lint/suspicious/noExplicitAny: page functions take JSON arguments of any shape.
type PageFn = (arg: any) => unknown;

/**
 * `(function(){ shim; helpers; return (main)(JSON.parse("<args>")); })()`. The arguments are
 * JSON-encoded twice so they arrive as one string literal and are parsed in the page: no page
 * value is ever spliced into code.
 */
function assembleSource(
	main: PageFn,
	helpers: readonly PageFn[],
	args: unknown,
): string {
	const parts = ["(function () {", "var __name = function (f) { return f; };"];
	for (const helper of helpers) parts.push(helper.toString());
	parts.push(
		`return (${main.toString()})(JSON.parse(${JSON.stringify(JSON.stringify(args ?? null))}));`,
	);
	parts.push("})()");
	return parts.join("\n");
}

// =============================================================================================
// Shared helpers (shipped; keep self-contained)
// =============================================================================================

/**
 * CSS white-space collapsing for one text segment (spec §5.3.3). `normal`/`nowrap` collapse
 * spaces, tabs and newlines to one space; `pre-line` collapses spaces but keeps newlines;
 * `pre`/`pre-wrap`/`break-spaces` keep everything. A leading space is dropped when the text so far
 * already ends in a collapsible space (or is empty). Shared with the normalizer through text.ts.
 */
export function collapseWhitespace(
	text: string,
	mode: string,
	prevEndsWithSpace: boolean,
): string {
	if (mode === "pre" || mode === "pre-wrap" || mode === "break-spaces")
		return text;
	let out: string;
	if (mode === "pre-line") {
		out = text.replace(/[ \t\f\r]+/g, " ").replace(/ ?\n ?/g, "\n");
	} else {
		out = text.replace(/[ \t\n\f\r]+/g, " ");
	}
	if (prevEndsWithSpace && out.charCodeAt(0) === 32) out = out.slice(1);
	return out;
}

/** Short page-derived label for warnings: #id, .first-class or the tag, ≤ 60 chars. */
function fhLabel(el: any): string {
	let label = "";
	try {
		if (el.id) label = `#${el.id}`;
		else {
			const cls = String(el.getAttribute("class") || "")
				.trim()
				.split(/\s+/)[0];
			label = cls ? `${el.localName}.${cls}` : el.localName;
		}
	} catch (_e) {
		label = "element";
	}
	return label.slice(0, 60);
}

/**
 * Strips what must never reach Figma from an SVG tree: scripts, foreignObject, event handlers and
 * references to anything but the same document (`#id`) or inline images (`data:image/…`).
 * `keepStyle` keeps <style> blocks (external SVG files rely on them; inline SVGs have their
 * computed values inlined instead).
 */
function fhSanitizeSvgTree(root: any, keepStyle: boolean): void {
	// Comments draw nothing, and `<!--` / `-->` in a plugin script is source text Figma's sandbox
	// refuses (encodePayload escapes them too; this keeps them out of the markup altogether).
	const walk: any[] = [root];
	while (walk.length) {
		const n = walk.pop();
		const kids = n.childNodes;
		for (let k = kids.length - 1; k >= 0; k--) {
			const c = kids[k];
			if (c.nodeType === 8) n.removeChild(c);
			else if (c.nodeType === 1) walk.push(c);
		}
	}
	const drop = root.querySelectorAll(
		keepStyle
			? "script,foreignObject,title,desc,metadata"
			: "script,foreignObject,title,desc,metadata,style",
	);
	for (let k = 0; k < drop.length; k++) {
		const d = drop[k];
		if (d.parentNode) d.parentNode.removeChild(d);
	}
	const all = [root].concat(Array.from(root.querySelectorAll("*")));
	for (let k = 0; k < all.length; k++) {
		const el = all[k];
		const names: string[] = [];
		for (let q = 0; q < el.attributes.length; q++)
			names.push(el.attributes[q].name);
		for (let q = 0; q < names.length; q++) {
			const name = names[q];
			const lower = name.toLowerCase();
			if (lower.indexOf("on") === 0) {
				el.removeAttribute(name);
				continue;
			}
			if (lower === "href" || lower === "xlink:href" || lower === "src") {
				const v = String(el.getAttribute(name) || "").trim();
				if (!(v.charAt(0) === "#" || /^data:image\//i.test(v)))
					el.removeAttribute(name);
			}
		}
		if (keepStyle && el.localName === "style") {
			el.textContent = String(el.textContent || "").replace(
				/@import[^;]*;?/gi,
				"",
			);
		}
	}
}

/**
 * Serializes an inline <svg> as rendered (spec §5.3.2): computed presentation values inlined
 * where they differ from the attribute (or from what the element inherits), currentColor resolved,
 * same-document <use> references inlined, unsafe content stripped, and the rendered size set.
 * Returns null for SVGs too complex or too large to send (they are rasterized instead).
 */
function fhSerializeSvg(
	svg: any,
	width: number,
	height: number,
	maxChars: number,
): string | null {
	const view = svg.ownerDocument.defaultView;
	const doc = svg.ownerDocument;
	const NS = "http://www.w3.org/2000/svg";
	const INHERITED = [
		"fill",
		"stroke",
		"stroke-width",
		"fill-opacity",
		"stroke-opacity",
		"stroke-linecap",
		"stroke-linejoin",
		"stroke-dasharray",
		"stroke-dashoffset",
		"stroke-miterlimit",
		"fill-rule",
		"clip-rule",
		"font-family",
		"font-size",
		"font-weight",
		"font-style",
		"text-anchor",
		"visibility",
	];
	const OWN: Array<[string, string]> = [
		["opacity", "1"],
		["display", "inline"],
		["stop-color", "rgb(0, 0, 0)"],
		["stop-opacity", "1"],
	];
	const INITIAL: Record<string, string> = {
		fill: "rgb(0, 0, 0)",
		stroke: "none",
		"stroke-width": "1px",
		"fill-opacity": "1",
		"stroke-opacity": "1",
		"stroke-linecap": "butt",
		"stroke-linejoin": "miter",
		"stroke-dasharray": "none",
		"stroke-dashoffset": "0px",
		"stroke-miterlimit": "4",
		"fill-rule": "nonzero",
		"clip-rule": "nonzero",
		"text-anchor": "start",
		visibility: "visible",
	};

	function norm(v: string, color: string): string {
		if (!v) return v;
		if (/currentcolor/i.test(v)) return v.replace(/currentcolor/gi, color);
		const m = /^url\("?(?:[^"#)]*)?(#[^")]+)"?\)(.*)$/.exec(v);
		if (m) return `url(${m[1]})${m[2]}`;
		return v;
	}

	const origAll = [svg].concat(Array.from(svg.querySelectorAll("*")));
	if (origAll.length > 5000) return null;
	const clone = svg.cloneNode(true);
	const cloneAll = [clone].concat(Array.from(clone.querySelectorAll("*")));
	const computed = new Map<any, Record<string, string>>();
	// Computed `color` per cloned element: what currentColor means inside an inlined <use>.
	const colorOf = new Map<any, string>();
	const n = Math.min(origAll.length, cloneAll.length);
	for (let k = 0; k < n; k++) {
		const o = origAll[k];
		const c = cloneAll[k];
		let cs: any;
		try {
			cs = view.getComputedStyle(o);
		} catch (_e) {
			continue;
		}
		const color = cs.color;
		colorOf.set(c, color);
		const parentVals = k === 0 ? null : computed.get(o.parentNode);
		const mine: Record<string, string> = {};
		for (let q = 0; q < INHERITED.length; q++) {
			const p = INHERITED[q] as string;
			let v = cs.getPropertyValue(p);
			if (!v) continue;
			v = norm(v, color);
			mine[p] = v;
			if (p.indexOf("font") === 0 && k === 0) continue;
			const attr = o.getAttribute(p);
			const inheritedValue = parentVals ? parentVals[p] : INITIAL[p];
			if (attr !== null) {
				if (attr !== v) c.setAttribute(p, v);
			} else if (v !== inheritedValue) {
				c.setAttribute(p, v);
			}
		}
		for (let q = 0; q < OWN.length; q++) {
			const p = (OWN[q] as [string, string])[0];
			const def = (OWN[q] as [string, string])[1];
			let v = cs.getPropertyValue(p);
			if (!v) continue;
			v = norm(v, color);
			const attr = o.getAttribute(p);
			if (v !== def && v !== attr) c.setAttribute(p, v);
		}
		if (k > 0) {
			const tf = cs.getPropertyValue("transform");
			if (tf && tf !== "none" && o.getAttribute("transform") === null)
				c.setAttribute("transform", tf);
		}
		computed.set(o, mine);
		c.removeAttribute("style");
		c.removeAttribute("class");
		const dataNames: string[] = [];
		for (let q = 0; q < c.attributes.length; q++) {
			const name = c.attributes[q].name;
			if (name.indexOf("data-") === 0) dataNames.push(name);
		}
		for (let q = 0; q < dataNames.length; q++) c.removeAttribute(dataNames[q]);
	}

	// Same-document <use> references become an inlined clone, wrapped in a <g> that carries the
	// use element's position and inherited values (those were computed on the use itself above).
	function inlineUses(scope: any, depth: number): void {
		const uses = Array.from(scope.querySelectorAll("use"));
		for (let k = 0; k < uses.length; k++) {
			const u: any = uses[k];
			const ref = String(
				u.getAttribute("href") || u.getAttribute("xlink:href") || "",
			);
			if (ref.charAt(0) !== "#" || !u.parentNode) continue;
			let target: any = null;
			try {
				target = doc.getElementById(ref.slice(1));
			} catch (_e) {
				target = null;
			}
			if (!target || depth > 3 || target.contains(svg)) {
				u.parentNode.removeChild(u);
				continue;
			}
			const g = doc.createElementNS(NS, "g");
			for (let q = 0; q < u.attributes.length; q++) {
				const a = u.attributes[q];
				if (
					a.name === "x" ||
					a.name === "y" ||
					a.name === "width" ||
					a.name === "height" ||
					a.name === "href" ||
					a.name === "xlink:href" ||
					a.name === "transform"
				)
					continue;
				g.setAttribute(a.name, a.value);
			}
			const x = Number.parseFloat(u.getAttribute("x") || "0") || 0;
			const y = Number.parseFloat(u.getAttribute("y") || "0") || 0;
			const tf = [
				u.getAttribute("transform") || "",
				x || y ? `translate(${x} ${y})` : "",
			]
				.join(" ")
				.trim();
			if (tf) g.setAttribute("transform", tf);
			const useColor = colorOf.get(u) || String(u.getAttribute("color") || "");
			let body: any;
			if (target.localName === "symbol" || target.localName === "svg") {
				// A symbol's viewBox maps onto the <use> size: flattened to a scaled <g>, because a
				// nested <svg> viewport is the part SVG importers most often get wrong.
				body = doc.createElementNS(NS, "g");
				const vb = String(target.getAttribute("viewBox") || "")
					.trim()
					.split(/[\s,]+/)
					.map((x: string) => Number.parseFloat(x));
				if (
					vb.length === 4 &&
					vb.every((x: number) => Number.isFinite(x)) &&
					vb[2] > 0 &&
					vb[3] > 0
				) {
					const outerVb = String(svg.getAttribute("viewBox") || "")
						.trim()
						.split(/[\s,]+/)
						.map((x: string) => Number.parseFloat(x));
					const outerW =
						outerVb.length === 4 && outerVb[2] > 0 ? outerVb[2] : width;
					const outerH =
						outerVb.length === 4 && outerVb[3] > 0 ? outerVb[3] : height;
					const len = (v: string | null, whole: number): number => {
						if (!v) return whole;
						const num = Number.parseFloat(v);
						if (!Number.isFinite(num)) return whole;
						return /%$/.test(v) ? (num / 100) * whole : num;
					};
					const W = len(
						u.getAttribute("width") || target.getAttribute("width"),
						outerW,
					);
					const H = len(
						u.getAttribute("height") || target.getAttribute("height"),
						outerH,
					);
					const par = String(
						target.getAttribute("preserveAspectRatio") || "xMidYMid meet",
					);
					let sx = W / vb[2];
					let sy = H / vb[3];
					let tx = 0;
					let ty = 0;
					if (!/^none/.test(par)) {
						const sc = /slice/.test(par) ? Math.max(sx, sy) : Math.min(sx, sy);
						sx = sc;
						sy = sc;
						const fx = /xMin/.test(par) ? 0 : /xMax/.test(par) ? 1 : 0.5;
						const fy = /YMin/.test(par) ? 0 : /YMax/.test(par) ? 1 : 0.5;
						tx = (W - vb[2] * sc) * fx;
						ty = (H - vb[3] * sc) * fy;
					}
					tx -= vb[0] * sx;
					ty -= vb[1] * sy;
					const r4 = (v: number) => Math.round(v * 10000) / 10000;
					body.setAttribute(
						"transform",
						`translate(${r4(tx)} ${r4(ty)}) scale(${r4(sx)} ${r4(sy)})`,
					);
				}
				const kidsList = target.childNodes;
				for (let q = 0; q < kidsList.length; q++)
					body.appendChild(kidsList[q].cloneNode(true));
			} else {
				body = target.cloneNode(true);
			}
			// Values set on the target's own elements (by attribute or a CSS rule) are inlined; values
			// they would only inherit inside <defs> are not, so they inherit from the <use> instead.
			const tOrig = [target].concat(Array.from(target.querySelectorAll("*")));
			const tClone = [body].concat(Array.from(body.querySelectorAll("*")));
			const ownColor = useColor;
			for (let q = 1; q < Math.min(tOrig.length, tClone.length); q++) {
				const o: any = tOrig[q];
				const c: any = tClone[q];
				let ocs: any;
				let pcs: any;
				try {
					ocs = view.getComputedStyle(o);
					pcs = view.getComputedStyle(o.parentNode);
				} catch (_e) {
					continue;
				}
				const elColor = ocs.color;
				for (let p = 0; p < INHERITED.length; p++) {
					const prop = INHERITED[p] as string;
					const attr = c.getAttribute(prop);
					if (attr !== null) {
						if (/currentcolor/i.test(attr) && ownColor)
							c.setAttribute(prop, attr.replace(/currentcolor/gi, ownColor));
						continue;
					}
					const v = ocs.getPropertyValue(prop);
					if (v && v !== pcs.getPropertyValue(prop)) {
						c.setAttribute(
							prop,
							v === elColor &&
								ownColor &&
								(prop === "fill" || prop === "stroke")
								? ownColor
								: norm(v, ownColor || elColor),
						);
					}
				}
				c.removeAttribute("style");
				c.removeAttribute("class");
				c.removeAttribute("id");
			}
			g.appendChild(body);
			u.parentNode.replaceChild(g, u);
			inlineUses(g, depth + 1);
		}
	}
	try {
		inlineUses(clone, 0);
	} catch (_e) {
		return null;
	}
	fhSanitizeSvgTree(clone, false);
	clone.setAttribute("width", String(Math.round(width * 100) / 100));
	clone.setAttribute("height", String(Math.round(height * 100) / 100));
	let markup: string;
	try {
		markup = new XMLSerializer().serializeToString(clone);
	} catch (_e) {
		return null;
	}
	if (markup.length > maxChars) return null;
	return markup;
}

// =============================================================================================
// GUARD_SOURCE (spec §5.6): main world, every frame, before page scripts; never in attach mode
// =============================================================================================

function guardMain(cfg: { ports: number[]; mode: string }): void {
	// Also injected into paused dedicated workers, which have no `window`.
	const W: any = typeof window !== "undefined" ? window : globalThis;
	if (W.__fhImportGuard) return;
	const ports = cfg.ports || [];

	// Any host on a protected port: a public name can resolve to 127.0.0.1 (lvh.me, localtest.me,
	// /etc/hosts aliases), and [::] or a LAN address reaches a bridge bound to every interface. The
	// cost is refusing a public socket that happens to use one of these ports.
	function blocked(url: unknown): boolean {
		try {
			const u = new URL(String(url), W.location.href);
			if (
				u.protocol !== "ws:" &&
				u.protocol !== "wss:" &&
				u.protocol !== "http:" &&
				u.protocol !== "https:"
			)
				return false;
			const port = u.port
				? Number(u.port)
				: u.protocol === "wss:" || u.protocol === "https:"
					? 443
					: 80;
			return ports.indexOf(port) !== -1;
		} catch (_e) {
			return false;
		}
	}

	function wrap(name: string): void {
		const Orig = W[name];
		if (typeof Orig !== "function") return;
		const Wrapped = function (this: unknown, ...args: unknown[]) {
			if (!new.target) {
				throw new TypeError(
					`Failed to construct '${name}': Please use the 'new' operator.`,
				);
			}
			if (blocked(args[0])) {
				throw new DOMException(
					"Connections to this local port are blocked during HTML import.",
					"SecurityError",
				);
			}
			return Reflect.construct(
				Orig,
				args,
				new.target === Wrapped ? Orig : new.target,
			);
		};
		try {
			Wrapped.prototype = Orig.prototype;
		} catch (_e) {
			// Keep the default prototype; construction still goes through Orig.
		}
		try {
			const names = Object.getOwnPropertyNames(Orig);
			for (let k = 0; k < names.length; k++) {
				const key = names[k] as string;
				if (
					key === "prototype" ||
					key === "length" ||
					key === "name" ||
					key === "arguments" ||
					key === "caller"
				)
					continue;
				const d = Object.getOwnPropertyDescriptor(Orig, key);
				if (d) Object.defineProperty(Wrapped, key, d);
			}
			Object.defineProperty(Wrapped, "name", { value: name });
			Object.defineProperty(Wrapped, "length", { value: Orig.length });
			Object.defineProperty(Orig.prototype, "constructor", {
				value: Wrapped,
				writable: true,
				configurable: true,
				enumerable: false,
			});
		} catch (_e) {
			// Cosmetic: statics and names only.
		}
		const d = Object.getOwnPropertyDescriptor(W, name);
		try {
			Object.defineProperty(W, name, {
				value: Wrapped,
				writable: !d || d.writable !== false,
				configurable: true,
				enumerable: !!(d && d.enumerable),
			});
		} catch (_e) {
			// A non-configurable global can't be wrapped; the driver's webSocketCreated watcher remains.
		}
	}

	wrap("WebSocket");
	wrap("EventSource");
	// No new windows (spec §13.7 hardening): a popup would load outside the capture page's Fetch
	// interception, URL policy and this guard. window.open answers null, as a blocked popup does,
	// and links and forms aimed at another window don't navigate. The Local backend also closes
	// any page that still opens with an opener, before it runs; one that can script its opener
	// (window.open, rel=opener, named targets) would otherwise block the opener while it waits.
	if (W.document) {
		try {
			Object.defineProperty(W, "open", {
				value: function open() {
					return null;
				},
				writable: true,
				configurable: true,
			});
		} catch (_e) {
			// A non-configurable open stays; the backend's popup guard remains.
		}
		const otherWindow = (t: unknown): boolean => {
			const v = String(t || "")
				.trim()
				.toLowerCase();
			return v !== "" && v !== "_self" && v !== "_top" && v !== "_parent";
		};
		const baseTarget = (): string => {
			try {
				const b = W.document.querySelector("base[target]");
				return b ? String(b.getAttribute("target") || "") : "";
			} catch (_e) {
				return "";
			}
		};
		try {
			W.addEventListener(
				"click",
				(e: any) => {
					try {
						const path = e.composedPath ? e.composedPath() : [];
						for (let i = 0; i < path.length; i++) {
							const el = path[i];
							if (!el || (el.localName !== "a" && el.localName !== "area")) continue;
							if (!el.hasAttribute("href")) break;
							const t = el.hasAttribute("target") ? el.getAttribute("target") : baseTarget();
							if (otherWindow(t)) e.preventDefault();
							break;
						}
					} catch (_e) {
						// Never break the page's own click handling.
					}
				},
				true,
			);
			W.addEventListener(
				"submit",
				(e: any) => {
					try {
						const sub = e.submitter;
						const f = e.target;
						const t =
							(sub && sub.hasAttribute && sub.hasAttribute("formtarget")
								? sub.getAttribute("formtarget")
								: null) ??
							(f && f.hasAttribute && f.hasAttribute("target")
								? f.getAttribute("target")
								: baseTarget());
						if (otherWindow(t)) e.preventDefault();
					} catch (_e) {
						// Same.
					}
				},
				true,
			);
		} catch (_e) {
			// No event target (a worker); nothing to guard.
		}
	}
	if (cfg.mode === "cloud") {
		try {
			const sw = W.navigator && W.navigator.serviceWorker;
			if (sw) {
				Object.defineProperty(sw, "register", {
					value: () =>
						Promise.reject(
							new DOMException(
								"Service workers are disabled during HTML import.",
								"SecurityError",
							),
						),
					configurable: true,
					writable: true,
				});
			}
		} catch (_e) {
			// Defense in depth only; Cloud also closes service-worker targets.
		}
		try {
			delete W.SharedWorker;
		} catch (_e) {
			// Same.
		}
	}
	try {
		Object.defineProperty(W, "__fhImportGuard", { value: true });
	} catch (_e) {
		// Marker only.
	}
}

// =============================================================================================
// PREPARE_SOURCE (spec §5.2): isolated world, once per viewport after actions
// =============================================================================================

function prepareMain(o: PrepareOptions): unknown {
	const D = document;
	const W = window;
	const root = D.documentElement;
	const counts: Record<string, number> = {
		animations: 0,
		media: 0,
		excluded: 0,
		overlays: 0,
		transformed: 0,
		untransformed: 0,
		translated: 0,
		raster3d: 0,
		reverted: 0,
	};
	const res: Record<string, unknown> = {
		docWidth: 0,
		docHeight: 0,
		scrollX: W.scrollX,
		scrollY: W.scrollY,
		htmlChars: -1,
		counts,
		overlaysHidden: [] as string[],
		freezeSheet: false,
	};
	const hiddenNames = res.overlaysHidden as string[];

	// 1. Freeze animations and transitions.
	if (o.freeze) {
		try {
			let st = D.getElementById("__fh_freeze");
			if (!st) {
				st = D.createElement("style");
				st.id = "__fh_freeze";
				st.textContent =
					"*,*::before,*::after{animation-delay:0s!important;animation-duration:.001s!important;animation-iteration-count:1!important;transition-duration:0s!important;transition-delay:0s!important;caret-color:transparent!important;scroll-behavior:auto!important}";
				(D.head || root).appendChild(st);
			}
			res.freezeSheet = !!(
				st.sheet &&
				st.sheet.cssRules &&
				st.sheet.cssRules.length > 0
			);
		} catch (_e) {
			res.freezeSheet = false;
		}
		// The Web Animations API works whatever the page CSP says.
		try {
			const anims =
				typeof D.getAnimations === "function" ? D.getAnimations() : [];
			for (let k = 0; k < anims.length; k++) {
				const a = anims[k];
				counts.animations = (counts.animations || 0) + 1;
				try {
					a.finish();
				} catch (_e) {
					try {
						a.pause();
						const timing =
							a.effect && a.effect.getTiming ? a.effect.getTiming() : null;
						a.currentTime =
							timing && typeof timing.delay === "number" ? timing.delay : 0;
					} catch (_e2) {
						// An animation that can be neither finished nor paused is left alone.
					}
				}
			}
		} catch (_e) {
			// getAnimations unavailable.
		}
		try {
			const media = D.querySelectorAll("video,audio");
			for (let k = 0; k < media.length; k++) {
				try {
					media[k].pause();
					counts.media = (counts.media || 0) + 1;
				} catch (_e) {
					// Ignore.
				}
			}
		} catch (_e) {
			// Ignore.
		}
		try {
			const active = D.activeElement;
			if (active && active !== D.body && typeof active.blur === "function")
				active.blur();
		} catch (_e) {
			// Ignore.
		}
	}

	// 2. Exclude.
	for (let k = 0; k < o.exclude.length; k++) {
		const sel = o.exclude[k];
		let list: any;
		try {
			list = D.querySelectorAll(sel);
		} catch (_e) {
			res.invalidSelector = sel;
			return res;
		}
		for (let q = 0; q < list.length; q++) {
			list[q].setAttribute("data-fh-hidden", "exclude");
			list[q].style.setProperty("display", "none", "important");
			counts.excluded = (counts.excluded || 0) + 1;
		}
	}

	// 3. Overlays: vendor names always; generic words only with ≥ 40% coverage and dialog semantics.
	if (o.hideOverlays && D.body) {
		const vendor =
			/cookie|consent|gdpr|onetrust|cmp-|truste|osano|didomi|usercentrics|cookiebot|termly|iubenda|intercom|drift-|crisp|hubspot-messages|chat-widget|newsletter-(popup|modal)|modal-backdrop/;
		const generic = /\b(overlay|modal|popup|backdrop|lightbox)\b/;
		const rootEls: any[] = [];
		if (o.roots) {
			for (let k = 0; k < o.roots.length; k++) {
				try {
					const found = D.querySelectorAll(o.roots[k]);
					for (let q = 0; q < found.length; q++) rootEls.push(found[q]);
				} catch (_e) {
					// The collector reports invalid capture selectors.
				}
			}
		}
		const vw = W.innerWidth;
		const vh = W.innerHeight;
		const vpArea = Math.max(1, vw * vh);
		const all = D.body.getElementsByTagName("*");
		let hiddenAny = false;
		for (let k = 0; k < all.length; k++) {
			const el = all[k];
			if (el.closest && el.closest("[data-fh-hidden]")) continue;
			const tag = el.localName;
			const isDialog = tag === "dialog" && el.open;
			const modal = el.getAttribute("aria-modal") === "true";
			let cs: any;
			try {
				cs = getComputedStyle(el);
			} catch (_e) {
				continue;
			}
			const pos = cs.position;
			if (!(pos === "fixed" || pos === "sticky" || isDialog || modal)) continue;
			if (cs.display === "none") continue;
			let protectedRoot = false;
			for (let q = 0; q < rootEls.length; q++) {
				const r = rootEls[q];
				if (r === el || r.contains(el) || el.contains(r)) {
					protectedRoot = true;
					break;
				}
			}
			if (protectedRoot) continue;
			const text =
				`${el.id || ""} ${el.getAttribute("class") || ""} ${el.getAttribute("aria-label") || ""}`.toLowerCase();
			const b = el.getBoundingClientRect();
			const visW = Math.max(0, Math.min(b.right, vw) - Math.max(b.left, 0));
			const visH = Math.max(0, Math.min(b.bottom, vh) - Math.max(b.top, 0));
			const cover = (visW * visH) / vpArea;
			const role = el.getAttribute("role");
			const dialogLike =
				tag === "dialog" ||
				role === "dialog" ||
				role === "alertdialog" ||
				modal ||
				generic.test(text);
			if (vendor.test(text) || (cover >= 0.4 && dialogLike)) {
				el.setAttribute("data-fh-hidden", "overlay");
				el.style.setProperty("display", "none", "important");
				if (hiddenNames.length < 20) hiddenNames.push(fhLabel(el));
				counts.overlays = (counts.overlays || 0) + 1;
				hiddenAny = true;
			}
		}
		// A hidden overlay often left a scroll lock behind.
		if (hiddenAny) {
			const lockables = [root, D.body];
			for (let k = 0; k < lockables.length; k++) {
				const e = lockables[k];
				try {
					const cs = getComputedStyle(e);
					if (cs.overflowY === "hidden" || cs.overflowX === "hidden")
						e.style.setProperty("overflow", "visible", "important");
				} catch (_err) {
					// Ignore.
				}
			}
		}
	}

	// 4. Untransform, so the collector measures layout boxes (transforms are re-applied in Figma).
	// Batched: one layout to snapshot offsets, one to verify, so cost doesn't scale with the
	// number of transformed elements.
	try {
		const all = root.getElementsByTagName("*");
		const cands: any[] = [];
		for (let k = 0; k < all.length; k++) {
			const el = all[k];
			if (el.ownerSVGElement) continue;
			let cs: any;
			try {
				cs = getComputedStyle(el);
			} catch (_e) {
				continue;
			}
			const t = cs.transform;
			const tr = cs.translate;
			const ro = cs.rotate;
			const sc = cs.scale;
			const has =
				(t && t !== "none") ||
				(tr && tr !== "none") ||
				(ro && ro !== "none") ||
				(sc && sc !== "none");
			if (!has) continue;
			cands.push({ el, cs });
		}
		counts.transformed = cands.length;
		const PROPS = ["transform", "translate", "rotate", "scale", "will-change"];

		function angleDeg(v: string): number {
			const num = Number.parseFloat(v) || 0;
			if (/turn$/.test(v)) return num * 360;
			if (/grad$/.test(v)) return num * 0.9;
			if (/rad$/.test(v)) return (num * 180) / Math.PI;
			return num;
		}

		function composed(cs: any): any {
			let m = new DOMMatrix();
			const tr = cs.translate;
			if (tr && tr !== "none") {
				const p = tr.split(/\s+/).map((x: string) => Number.parseFloat(x) || 0);
				m = m.translate(p[0] || 0, p[1] || 0, p[2] || 0);
			}
			const ro = cs.rotate;
			if (ro && ro !== "none") {
				const parts = ro.split(/\s+/);
				const deg = angleDeg(parts[parts.length - 1]);
				if (parts.length === 1) m = m.rotate(deg);
				else if (parts[0] === "x") m = m.rotateAxisAngle(1, 0, 0, deg);
				else if (parts[0] === "y") m = m.rotateAxisAngle(0, 1, 0, deg);
				else if (parts[0] === "z") m = m.rotateAxisAngle(0, 0, 1, deg);
				else
					m = m.rotateAxisAngle(
						Number.parseFloat(parts[0]) || 0,
						Number.parseFloat(parts[1]) || 0,
						Number.parseFloat(parts[2]) || 0,
						deg,
					);
			}
			const sc = cs.scale;
			if (sc && sc !== "none") {
				const q = sc
					.split(/\s+/)
					.map((x: string) =>
						/%$/.test(x)
							? (Number.parseFloat(x) || 0) / 100
							: Number.parseFloat(x),
					);
				const sx = Number.isFinite(q[0]) ? q[0] : 1;
				m = m.scale(
					sx,
					q.length > 1 && Number.isFinite(q[1]) ? q[1] : sx,
					q.length > 2 && Number.isFinite(q[2]) ? q[2] : 1,
				);
			}
			const t = cs.transform;
			if (t && t !== "none") m = m.multiply(new DOMMatrix(t));
			return m;
		}

		function offsets(el: any): number[][] {
			const out: number[][] = [];
			const list = [el].concat(
				Array.from(el.getElementsByTagName("*")).slice(0, 200),
			);
			for (let k = 0; k < list.length; k++) {
				const e = list[k];
				if (typeof e.offsetLeft !== "number") continue;
				out.push([e.offsetLeft, e.offsetTop, e.offsetWidth, e.offsetHeight]);
			}
			return out;
		}

		const work: any[] = [];
		const near = (v: number, t: number) => Math.abs(v - t) < 1e-6;
		for (let k = 0; k < cands.length; k++) {
			const c = cands[k];
			let m: any;
			try {
				m = composed(c.cs);
			} catch (_e) {
				c.el.setAttribute("data-fh-3d", "parse");
				counts.raster3d = (counts.raster3d || 0) + 1;
				continue;
			}
			const linearIdentity =
				m.is2D && near(m.a, 1) && near(m.b, 0) && near(m.c, 0) && near(m.d, 1);
			// translateZ(0)-style layer hints compute to the identity: nothing to undo or rebuild.
			if (linearIdentity && near(m.e, 0) && near(m.f, 0)) continue;
			const origin = String(c.cs.transformOrigin || "0px 0px").split(/\s+/);
			const ox = Number.parseFloat(origin[0] || "0") || 0;
			const oy = Number.parseFloat(origin[1] || "0") || 0;
			const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
			const mstr = m.is2D
				? `matrix(${[m.a, m.b, m.c, m.d, m.e, m.f].map(r6).join(", ")})`
				: `matrix3d(${Array.from(m.toFloat64Array())
						.map((v: any) => r6(v as number))
						.join(", ")})`;
			c.el.setAttribute("data-fh-t", `${mstr}|${r6(ox)} ${r6(oy)}`);
			if (!m.is2D) {
				c.el.setAttribute("data-fh-3d", "3d");
				counts.raster3d = (counts.raster3d || 0) + 1;
				continue;
			}
			// A pure translation moves the subtree rigidly, so subtracting it is exact: the page is
			// left untouched (no style writes, no layout risk) and the collector subtracts (e, f).
			if (linearIdentity) {
				c.el.setAttribute("data-fh-tr", `${r6(m.e)} ${r6(m.f)}`);
				counts.translated = (counts.translated || 0) + 1;
				continue;
			}
			if (work.length >= o.maxTransformed) {
				c.el.setAttribute("data-fh-3d", "cap");
				counts.raster3d = (counts.raster3d || 0) + 1;
				continue;
			}
			work.push({ el: c.el, m, before: offsets(c.el), saved: null as any });
		}
		for (let k = 0; k < work.length; k++) {
			const w = work[k];
			const st = w.el.style;
			w.saved = PROPS.map((p) => [
				p,
				st.getPropertyValue(p),
				st.getPropertyPriority(p),
			]);
			st.setProperty("transform", "none", "important");
			st.setProperty("translate", "none", "important");
			st.setProperty("rotate", "none", "important");
			st.setProperty("scale", "none", "important");
			// Keeps the element the containing block of fixed/absolute descendants, as the transform
			// did (verified exp 4), and keeps its stacking context for the DOM snapshot.
			st.setProperty("will-change", "transform", "important");
		}
		for (let k = 0; k < work.length; k++) {
			const w = work[k];
			const after = offsets(w.el);
			let ok = after.length === w.before.length;
			for (let q = 0; ok && q < after.length; q++) {
				for (let z = 0; z < 4; z++) {
					if (Math.abs(after[q][z] - w.before[q][z]) > 0.5) {
						ok = false;
						break;
					}
				}
			}
			if (ok) {
				counts.untransformed = (counts.untransformed || 0) + 1;
				continue;
			}
			counts.reverted = (counts.reverted || 0) + 1;
			const st = w.el.style;
			for (let q = 0; q < w.saved.length; q++) {
				const sv = w.saved[q];
				if (sv[1]) st.setProperty(sv[0], sv[1], sv[2]);
				else st.removeProperty(sv[0]);
			}
			// Pure translations never get here (they are subtracted, above), so the transform stays and
			// the element is rasterized as rendered.
			w.el.setAttribute("data-fh-3d", "integrity");
			counts.raster3d = (counts.raster3d || 0) + 1;
		}
	} catch (_e) {
		counts.untransformError = 1;
	}

	// 5. Inner scroll container: run earlier by the driver; PREPARE only reports its result.
	try {
		const sc = root.getAttribute("data-fh-sc");
		if (sc) res.scrollContainer = JSON.parse(sc);
	} catch (_e) {
		// Ignore a malformed marker.
	}

	// 6. Measure.
	const body = D.body;
	res.docWidth = Math.max(
		root.scrollWidth,
		body ? body.scrollWidth : 0,
		W.innerWidth,
	);
	res.docHeight = Math.max(
		root.scrollHeight,
		body ? body.scrollHeight : 0,
		W.innerHeight,
	);
	res.scrollX = W.scrollX;
	res.scrollY = W.scrollY;
	if (o.measureHtml) {
		try {
			res.htmlChars = root.outerHTML.length;
		} catch (_e) {
			res.htmlChars = -1;
		}
	}
	return res;
}

/** PREPARE_SOURCE.eager() (§4.4.6): before the scroll pass, so lazy images start loading. */
function eagerMain(): unknown {
	let n = 0;
	const imgs = document.querySelectorAll("img");
	for (let k = 0; k < imgs.length; k++) {
		const img = imgs[k];
		try {
			if (img.getAttribute("loading") === "lazy") {
				img.setAttribute("loading", "eager");
				n++;
			}
			img.setAttribute("decoding", "sync");
		} catch (_e) {
			// Ignore.
		}
	}
	return { images: n };
}

/** PREPARE_SOURCE.scrollContainer(expand) (§5.2 step 5), run by the driver before the scroll pass. */
function scrollContainerMain(o: { expand: boolean }): unknown {
	const D = document;
	const W = window;
	const root = D.documentElement;
	const body = D.body;
	const vw = W.innerWidth;
	const vh = W.innerHeight;
	const docHeight = () =>
		Math.max(root.scrollHeight, body ? body.scrollHeight : 0);
	const res: Record<string, unknown> = {
		found: false,
		expanded: false,
		docHeight: docHeight(),
	};
	if ((res.docHeight as number) > vh + 1 || !body) return res;
	let best: any = null;
	let bestArea = 0;
	const all = body.getElementsByTagName("*");
	for (let k = 0; k < all.length; k++) {
		const el = all[k];
		if (!(el.scrollHeight > el.clientHeight + 1)) continue;
		const cs = getComputedStyle(el);
		const oy = cs.overflowY;
		if (oy !== "auto" && oy !== "scroll") continue;
		const b = el.getBoundingClientRect();
		const visW = Math.max(0, Math.min(b.right, vw) - Math.max(b.left, 0));
		const visH = Math.max(0, Math.min(b.bottom, vh) - Math.max(b.top, 0));
		const area = visW * visH;
		if (area < 0.5 * vw * vh) continue;
		if (area > bestArea) {
			bestArea = area;
			best = el;
		}
	}
	if (!best) return res;
	res.found = true;
	res.name = fhLabel(best);
	if (o.expand) {
		for (let e = best; e; e = e.parentElement) {
			e.style.setProperty("height", "auto", "important");
			e.style.setProperty("max-height", "none", "important");
			e.style.setProperty("overflow", "visible", "important");
			if (e === root) break;
		}
		res.expanded = true;
		res.docHeight = docHeight();
	}
	root.setAttribute(
		"data-fh-sc",
		JSON.stringify({ name: res.name, expanded: res.expanded }),
	);
	return res;
}

// =============================================================================================
// Small probes (spec §5.6)
// =============================================================================================

function scrollMain(o: { y: number }): unknown {
	const W = window;
	try {
		W.scrollTo({ top: o.y, left: 0, behavior: "instant" });
	} catch (_e) {
		W.scrollTo(0, o.y);
	}
	const D = document;
	return {
		scrollHeight: Math.max(
			D.documentElement.scrollHeight,
			D.body ? D.body.scrollHeight : 0,
		),
		y: W.scrollY,
	};
}

function waitProbeMain(): unknown {
	const D = document;
	let pending = 0;
	const imgs = D.images || [];
	const n = Math.min(imgs.length, 500);
	for (let k = 0; k < n; k++) {
		const img = imgs[k];
		// Lazy images below the fold stay incomplete until the scroll pass reaches them.
		if (img.getAttribute("loading") === "lazy") continue;
		if (!img.complete) pending++;
	}
	return { fonts: D.fonts ? D.fonts.status : "loaded", pendingImages: pending };
}

function botCheckMain(): unknown {
	const D = document;
	const title = String(D.title || "").toLowerCase();
	if (
		/just a moment|attention required|access denied|verify you are human/.test(
			title,
		)
	)
		return { challenge: true, reason: "title" };
	const sels = [
		"#challenge-form",
		'[name="cf-turnstile-response"]',
		'iframe[src*="recaptcha"]',
		'iframe[src*="hcaptcha"]',
		'script[src*="/cdn-cgi/challenge-platform/"]',
	];
	for (let k = 0; k < sels.length; k++) {
		try {
			if (D.querySelector(sels[k])) return { challenge: true, reason: sels[k] };
		} catch (_e) {
			// Ignore.
		}
	}
	return { challenge: false };
}

function selectorProbeMain(o: { selector: string }): unknown {
	try {
		return document.querySelector(o.selector) ? "found" : "missing";
	} catch (_e) {
		return "invalid";
	}
}

function elementRectMain(o: { selector: string }): unknown {
	let el: any;
	try {
		el = document.querySelector(o.selector);
	} catch (_e) {
		return { invalid: true };
	}
	if (!el) return null;
	try {
		el.scrollIntoView({
			block: "center",
			inline: "center",
			behavior: "instant",
		});
	} catch (_e) {
		try {
			el.scrollIntoView();
		} catch (_e2) {
			// Ignore.
		}
	}
	const b = el.getBoundingClientRect();
	const tag = el.localName;
	return {
		x: b.left + b.width / 2,
		y: b.top + b.height / 2,
		w: b.width,
		h: b.height,
		tag,
		type: String(el.type || el.getAttribute("type") || "").toLowerCase(),
		autocomplete: String(el.getAttribute("autocomplete") || "").toLowerCase(),
		frame:
			tag === "iframe" ||
			tag === "frame" ||
			tag === "object" ||
			tag === "embed",
	};
}

function focusMain(o: { selector: string }): unknown {
	let el: any;
	try {
		el = document.querySelector(o.selector);
	} catch (_e) {
		return { ok: false };
	}
	if (!el) return { ok: false };
	try {
		el.focus();
	} catch (_e) {
		return { ok: false };
	}
	const active = document.activeElement;
	// The element that receives typed text: focus can land elsewhere (a label forwards it, a
	// focus handler moves it, a non-focusable target leaves it where it was) or inside an open
	// shadow root. A closed shadow root stops the walk at its host.
	let a: any = active;
	for (let g = 0; a && a.shadowRoot && a.shadowRoot.activeElement && g < 50; g++)
		a = a.shadowRoot.activeElement;
	if (!a) return { ok: true, activeTag: "" };
	let within = false;
	for (let n: any = a, g = 0; n && g < 10000; g++) {
		if (n === el) {
			within = true;
			break;
		}
		n = n.parentNode || n.host || null;
	}
	const tag = String(a.localName || "");
	const prop = String(a.type || "").toLowerCase();
	const attr = String((a.getAttribute && a.getAttribute("type")) || "").toLowerCase();
	const textType = /^(?:|text|search|email|url|tel|number)$/;
	return {
		ok: true,
		activeTag: active ? active.localName : "",
		receiver: {
			tag,
			type: attr === "password" ? attr : prop || attr,
			autocomplete: String(
				(a.getAttribute && a.getAttribute("autocomplete")) || "",
			).toLowerCase(),
			within,
			editable:
				(tag === "input" && textType.test(prop) && textType.test(attr)) ||
				tag === "textarea" ||
				a.isContentEditable === true,
			custom: tag.indexOf("-") >= 0,
			body: a === document.body || a === document.documentElement,
		},
	};
}

function readyStateMain(): unknown {
	return document.readyState;
}

function pageInfoMain(): unknown {
	return {
		href: String(window.location.href),
		title: String(document.title || "").slice(0, 300),
		isSecureContext: !!window.isSecureContext,
	};
}

function varResolveMain(o: { pairs: Array<[number, string]> }): unknown {
	const map = new Map<string, any>();
	const tagged = document.querySelectorAll("[data-fh-i]");
	for (let k = 0; k < tagged.length; k++)
		map.set(tagged[k].getAttribute("data-fh-i"), tagged[k]);
	return o.pairs.map((p) => {
		const el = map.get(String(p[0]));
		if (!el) return null;
		try {
			return String(getComputedStyle(el).getPropertyValue(p[1]))
				.trim()
				.slice(0, 200);
		} catch (_e) {
			return null;
		}
	});
}

function svgTextMain(o: {
	text: string;
	w: number;
	h: number;
	maxChars: number;
}): unknown {
	let doc: any;
	try {
		doc = new DOMParser().parseFromString(o.text, "image/svg+xml");
	} catch (_e) {
		return null;
	}
	const root = doc && doc.documentElement;
	if (
		!root ||
		root.localName !== "svg" ||
		doc.getElementsByTagName("parsererror").length
	)
		return null;
	fhSanitizeSvgTree(root, true);
	root.setAttribute("width", String(Math.round(o.w * 100) / 100));
	root.setAttribute("height", String(Math.round(o.h * 100) / 100));
	let markup: string;
	try {
		markup = new XMLSerializer().serializeToString(root);
	} catch (_e) {
		return null;
	}
	return markup.length > o.maxChars ? null : markup;
}

// =============================================================================================
// Async sources: utility page (transcode) and main world (blob). Exempt from the sync rule.
// =============================================================================================

async function transcodeMain(o: {
	b64: string;
	mime: string;
	maxDim: number;
	w?: number;
	h?: number;
}): Promise<unknown> {
	const bin = atob(o.b64);
	const bytes = new Uint8Array(bin.length);
	for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
	const blob0 = new Blob([bytes], {
		type: o.mime || "application/octet-stream",
	});
	let src: any = null;
	let w = 0;
	let h = 0;
	let url = "";
	try {
		src = await createImageBitmap(blob0);
		w = src.width;
		h = src.height;
	} catch (_e) {
		// createImageBitmap can't decode SVG from a Blob; an <img> can (sized from the hint when
		// the SVG has no intrinsic size).
		url = URL.createObjectURL(blob0);
		const img = new Image();
		if (o.w && o.h) {
			img.width = o.w;
			img.height = o.h;
		}
		img.src = url;
		await img.decode();
		w = img.naturalWidth || o.w || 0;
		h = img.naturalHeight || o.h || 0;
		src = img;
	}
	if (!w || !h) throw new Error("the image has no size");
	const scale = Math.min(1, o.maxDim / Math.max(w, h, 1));
	const tw = Math.max(1, Math.round(w * scale));
	const th = Math.max(1, Math.round(h * scale));
	const canvas = new OffscreenCanvas(tw, th);
	canvas.getContext("2d").drawImage(src, 0, 0, tw, th);
	if (url) URL.revokeObjectURL(url);
	const blob = await canvas.convertToBlob({ type: "image/png" });
	const out = new Uint8Array(await blob.arrayBuffer());
	let s = "";
	for (let k = 0; k < out.length; k += 0x8000) {
		s += String.fromCharCode.apply(
			null,
			Array.from(out.subarray(k, k + 0x8000)),
		);
	}
	return { b64: btoa(s), w: tw, h: th, downscaled: scale < 1 };
}

async function blobMain(o: {
	url: string;
	maxBytes: number;
}): Promise<unknown> {
	const res = await fetch(o.url);
	const blob = await res.blob();
	if (blob.size > o.maxBytes) return { tooLarge: true, size: blob.size };
	const out = new Uint8Array(await blob.arrayBuffer());
	let s = "";
	for (let k = 0; k < out.length; k += 0x8000) {
		s += String.fromCharCode.apply(
			null,
			Array.from(out.subarray(k, k + 0x8000)),
		);
	}
	return { b64: btoa(s), type: blob.type };
}

// =============================================================================================
// Design-system hints in the page (spec §5.3.4): rule walking, specificity, the var() matcher
// =============================================================================================

/** Splits at top-level `sep` (outside parentheses, brackets and quotes). */
export function fhSplitTop(value: string, sep: string): string[] {
	const out: string[] = [];
	let cur = "";
	let depth = 0;
	let quote = "";
	for (let k = 0; k < value.length; k++) {
		const ch = value[k] as string;
		if (quote) {
			cur += ch;
			if (ch === "\\" && k + 1 < value.length) cur += value[++k];
			else if (ch === quote) quote = "";
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			cur += ch;
		} else if (ch === "(" || ch === "[") {
			depth++;
			cur += ch;
		} else if (ch === ")" || ch === "]") {
			depth = Math.max(0, depth - 1);
			cur += ch;
		} else if (depth === 0 && (sep === " " ? /\s/.test(ch) : ch === sep)) {
			if (cur.trim()) out.push(cur.trim());
			cur = "";
		} else cur += ch;
	}
	if (cur.trim()) out.push(cur.trim());
	return out;
}

/** `var(--name)` / `var(--name, fallback)` as the whole token → "--name", else null. */
export function fhVarOf(token: string): string | null {
	const t = String(token || "").trim();
	const m = /^var\(\s*(--[^\s,()]+)\s*(,|\))/.exec(t);
	if (!m) return null;
	let depth = 0;
	for (let k = 3; k < t.length; k++) {
		const ch = t[k];
		if (ch === "(") depth++;
		else if (ch === ")") {
			depth--;
			if (depth === 0) return k === t.length - 1 ? (m[1] as string) : null;
		}
	}
	return null;
}

/**
 * Selector specificity as a·10000 + b·100 + c (spec §5.3.4 step 4): ids; classes, attributes and
 * pseudo-classes; types and pseudo-elements. `:is()/:not()/:has()` count their most specific
 * argument, `:where()` counts 0, `:nth-child(… of S)` adds S's.
 */
export function fhSpecificity(sel: string): number {
	let a = 0;
	let b = 0;
	let c = 0;
	const s = String(sel || "");
	const identChar = (ch: string | undefined) =>
		ch !== undefined && /[\w\- -￿\\]/.test(ch);
	const skipIdent = (k: number): number => {
		let j = k;
		while (j < s.length) {
			if (s[j] === "\\") j += 2;
			else if (identChar(s[j])) j++;
			else break;
		}
		return j;
	};
	const closing = (k: number, open: string, close: string): number => {
		let depth = 0;
		let quote = "";
		for (let j = k; j < s.length; j++) {
			const ch = s[j];
			if (quote) {
				if (ch === "\\") j++;
				else if (ch === quote) quote = "";
				continue;
			}
			if (ch === '"' || ch === "'") quote = ch;
			else if (ch === open) depth++;
			else if (ch === close) {
				depth--;
				if (depth === 0) return j;
			}
		}
		return s.length - 1;
	};
	const maxOf = (list: string): number => {
		let best = 0;
		const parts = fhSplitTop(list, ",");
		for (let q = 0; q < parts.length; q++)
			best = Math.max(best, fhSpecificity(parts[q] as string));
		return best;
	};
	let extra = 0;
	let k = 0;
	while (k < s.length) {
		const ch = s[k] as string;
		if (ch === "#") {
			a++;
			k = skipIdent(k + 1);
		} else if (ch === ".") {
			b++;
			k = skipIdent(k + 1);
		} else if (ch === "[") {
			b++;
			k = closing(k, "[", "]") + 1;
		} else if (ch === ":") {
			if (s[k + 1] === ":") {
				c++;
				k = skipIdent(k + 2);
				if (s[k] === "(") k = closing(k, "(", ")") + 1;
				continue;
			}
			const end = skipIdent(k + 1);
			const name = s.slice(k + 1, end).toLowerCase();
			k = end;
			if (
				name === "before" ||
				name === "after" ||
				name === "first-line" ||
				name === "first-letter"
			) {
				c++;
				continue;
			}
			if (s[k] === "(") {
				const close = closing(k, "(", ")");
				const inner = s.slice(k + 1, close);
				k = close + 1;
				if (name === "where") continue;
				if (
					name === "is" ||
					name === "not" ||
					name === "has" ||
					name === "matches" ||
					name === "-webkit-any"
				) {
					extra += maxOf(inner);
					continue;
				}
				b++;
				if (name === "nth-child" || name === "nth-last-child") {
					const m = /\bof\b([\s\S]*)$/i.exec(inner);
					if (m) extra += maxOf(m[1] as string);
				}
				continue;
			}
			b++;
		} else if (
			(identChar(ch) && ch !== "-") ||
			(ch === "-" && identChar(s[k + 1]))
		) {
			// A type selector.
			c++;
			k = skipIdent(k);
		} else k++;
	}
	return (
		Math.min(99, a) * 10000 + Math.min(99, b) * 100 + Math.min(99, c) + extra
	);
}

/**
 * The index keys of a selector's rightmost compound (spec §5.3.4 step 3): its id, first class
 * and tag, unescaped. null when that compound targets a pseudo-element (never an element).
 */
export function fhRightmostKeys(
	sel: string,
): { id?: string; cls?: string; tag?: string } | null {
	const s = String(sel || "").trim();
	let depth = 0;
	let start = 0;
	let quote = "";
	for (let k = 0; k < s.length; k++) {
		const ch = s[k] as string;
		if (quote) {
			if (ch === "\\") k++;
			else if (ch === quote) quote = "";
			continue;
		}
		if (ch === "\\") {
			k++;
			continue;
		}
		if (ch === '"' || ch === "'") quote = ch;
		else if (ch === "(" || ch === "[") depth++;
		else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
		else if (
			depth === 0 &&
			(/\s/.test(ch) || ch === ">" || ch === "+" || ch === "~")
		)
			start = k + 1;
	}
	const compound = s.slice(start);
	// Drop bracketed and parenthesized parts so `:not(.x)` or `[class~=y]` don't produce keys.
	let flat = "";
	depth = 0;
	for (let k = 0; k < compound.length; k++) {
		const ch = compound[k] as string;
		if (ch === "\\" && depth === 0) {
			flat += ch + (compound[k + 1] ?? "");
			k++;
			continue;
		}
		if (ch === "(" || ch === "[") depth++;
		else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
		else if (depth === 0) flat += ch;
	}
	if (/::|:(before|after|first-line|first-letter)\b/i.test(flat)) return null;
	const unesc = (v: string) =>
		v.replace(/\\([0-9a-fA-F]{1,6})\s?|\\([\s\S])/g, (_m, hex, chr) =>
			hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : chr,
		);
	const ident = "((?:\\\\[\\s\\S]|[\\w\\-\\u00a0-\\uffff])+)";
	const out: { id?: string; cls?: string; tag?: string } = {};
	const id = new RegExp(`#${ident}`).exec(flat);
	if (id) out.id = unesc(id[1] as string);
	const cls = new RegExp(`\\.${ident}`).exec(flat);
	if (cls) out.cls = unesc(cls[1] as string);
	const tag = new RegExp(`^${ident}`).exec(flat);
	if (tag) out.tag = unesc(tag[1] as string).toLowerCase();
	return out;
}

/**
 * Walks CSSOM rule lists the way the cascade sees them (spec §5.3.4 step 1): `@media` only when
 * it matches, `@supports` only when supported, `@layer` blocks and statements (layer paths
 * reported in order of first appearance), `@scope` as a plain grouping, nested style rules with
 * `&` resolved, `@import`ed sheets; `@container`, keyframes and the rest skipped. Stops after
 * `max` rules (returns true when it stopped early).
 */
export function fhWalkRules(
	lists: any[],
	cb: {
		rule: (style: any, selector: string, layer: string | null) => void;
		layer: (path: string) => void;
	},
	max: number,
): boolean {
	const W = window;
	let count = 0;
	let anon = 0;
	let stopped = false;
	const media = (text: string): boolean => {
		if (!text || text === "all") return true;
		try {
			return typeof W.matchMedia === "function" && !!W.matchMedia(text).matches;
		} catch (_e) {
			return false;
		}
	};
	const join = (layer: string | null, name: string) =>
		layer ? `${layer}.${name}` : name;
	const nest = (parent: string | null, sel: string): string => {
		if (!parent) return sel;
		return fhSplitTop(sel, ",")
			.map((part) =>
				part.indexOf("&") >= 0
					? part.split("&").join(`:is(${parent})`)
					: `:is(${parent}) ${part}`,
			)
			.join(", ");
	};
	const walk = (
		list: any,
		layer: string | null,
		parent: string | null,
		depth: number,
	): void => {
		if (!list || depth > 20) return;
		for (let k = 0; k < list.length; k++) {
			if (stopped) return;
			if (++count > max) {
				stopped = true;
				return;
			}
			const r = list[k];
			if (!r) continue;
			const ctor = String((r.constructor && r.constructor.name) || "");
			const type = r.type;
			if (
				type === 7 ||
				ctor === "CSSKeyframesRule" ||
				ctor === "CSSContainerRule"
			)
				continue;
			if (ctor === "CSSStartingStyleRule") continue;
			if (typeof r.selectorText === "string" && r.style) {
				const sel = nest(parent, r.selectorText);
				cb.rule(r.style, sel, layer);
				if (r.cssRules && r.cssRules.length)
					walk(r.cssRules, layer, sel, depth + 1);
				continue;
			}
			if (type === 4 || ctor === "CSSMediaRule") {
				if (media(r.media ? r.media.mediaText : ""))
					walk(r.cssRules, layer, parent, depth + 1);
				continue;
			}
			if (type === 12 || ctor === "CSSSupportsRule") {
				let ok = false;
				try {
					ok =
						typeof W.CSS !== "undefined" &&
						typeof W.CSS.supports === "function" &&
						W.CSS.supports(r.conditionText);
				} catch (_e) {
					ok = false;
				}
				if (ok) walk(r.cssRules, layer, parent, depth + 1);
				continue;
			}
			if (ctor === "CSSLayerStatementRule" || (r.nameList && !r.cssRules)) {
				const names = r.nameList || [];
				for (let q = 0; q < names.length; q++)
					cb.layer(join(layer, String(names[q])));
				continue;
			}
			if (
				ctor === "CSSLayerBlockRule" ||
				(typeof r.name === "string" && r.cssRules && !r.media)
			) {
				const path = join(
					layer,
					r.name ? String(r.name) : `(anonymous ${++anon})`,
				);
				cb.layer(path);
				walk(r.cssRules, path, parent, depth + 1);
				continue;
			}
			if (type === 3 || ctor === "CSSImportRule") {
				if (r.media && !media(r.media.mediaText)) continue;
				let path = layer;
				if (r.layerName !== null && r.layerName !== undefined) {
					path = join(
						layer,
						r.layerName ? String(r.layerName) : `(anonymous ${++anon})`,
					);
					cb.layer(path);
				}
				try {
					if (r.styleSheet)
						walk(r.styleSheet.cssRules, path, parent, depth + 1);
				} catch (_e) {
					// Cross-origin import: unreadable here (the driver's sheet texts cover it).
				}
				continue;
			}
			if (ctor === "CSSScopeRule" && r.cssRules)
				walk(r.cssRules, layer, parent, depth + 1);
		}
	};
	for (let k = 0; k < lists.length && !stopped; k++)
		walk(lists[k], null, null, 0);
	return stopped;
}

/**
 * The in-page var() matcher (spec §5.3.4 steps 1–6), the fallback for when Chrome's CSS domain is
 * unavailable. `refsFor(el, props)` returns CSS property → [name, resolved value] for each prop
 * whose winning declaration (own, or for inherited properties the nearest ancestor's) is exactly a
 * var() reference. Budget: `maxMatches` el.matches() calls and `maxMs`; past either, `partial`.
 */
export function fhVarMatcher(o: {
	extraSheets: Array<{ href: string; text: string }>;
	props: string[];
	maxMatches: number;
	maxMs: number;
	maxRules: number;
}): any {
	const D = document;
	const W = window;
	const t0 = Date.now();
	const st = { matches: 0, partial: false };
	const INHERITED: Record<string, number> = {
		color: 1,
		"-webkit-text-fill-color": 1,
		"font-family": 1,
		"font-size": 1,
		"font-weight": 1,
		"line-height": 1,
		"letter-spacing": 1,
	};
	const SH: Record<string, string[]> = {};
	const sides = ["top", "right", "bottom", "left"];
	for (let k = 0; k < 4; k++) {
		const side = sides[k];
		SH[`padding-${side}`] = ["padding"];
		SH[`border-${side}-color`] = [`border-${side}`, "border-color", "border"];
		SH[`border-${side}-width`] = [`border-${side}`, "border-width", "border"];
	}
	const corners = ["top-left", "top-right", "bottom-right", "bottom-left"];
	for (let k = 0; k < 4; k++)
		SH[`border-${corners[k]}-radius`] = ["border-radius"];
	SH["row-gap"] = ["gap"];
	SH["column-gap"] = ["gap"];
	SH["background-color"] = ["background"];
	SH["outline-color"] = ["outline"];
	for (const f of ["font-family", "font-size", "font-weight", "line-height"])
		SH[f] = ["font"];
	const BORDER_STYLES =
		/^(none|hidden|dotted|dashed|solid|double|groove|ridge|inset|outset)$/i;
	const WIDTH = /^(thin|medium|thick|[+-]?(\d+\.?\d*|\.\d+)(px|rem|em|%)?)$/i;
	function box4(parts: string[], k: number): string | null {
		if (parts.length < 1 || parts.length > 4) return null;
		const a = parts[0] as string;
		const b = parts[1] ?? a;
		const c = parts[2] ?? a;
		const d = parts[3] ?? b;
		return [a, b, c, d][k] as string;
	}
	function borderPart(value: string, want: string): string | null {
		const parts = fhSplitTop(value, " ");
		const vars = parts.filter((p) => fhVarOf(p));
		const lits = parts.filter((p) => !fhVarOf(p));
		const hasWidth = lits.some((p) => WIDTH.test(p));
		const hasColor = lits.some((p) => !WIDTH.test(p) && !BORDER_STYLES.test(p));
		let color: string | null = null;
		let width: string | null = null;
		if (vars.length === 1) {
			if (hasWidth || !hasColor) color = vars[0] as string;
			else width = vars[0] as string;
		} else if (vars.length === 2) {
			width = vars[0] as string;
			color = vars[1] as string;
		}
		return want === "color" ? color : width;
	}
	/** One declaration block's value for `prop`: [var name | null, important] or undefined. */
	function declOf(
		style: any,
		prop: string,
	): [string | null, boolean] | undefined {
		const direct = style.getPropertyValue(prop);
		if (direct)
			return [fhVarOf(direct), style.getPropertyPriority(prop) === "important"];
		const shs = SH[prop] || [];
		for (let q = 0; q < shs.length; q++) {
			const sh = shs[q] as string;
			const v = style.getPropertyValue(sh);
			if (!v) continue;
			const imp = style.getPropertyPriority(sh) === "important";
			let part: string | null = null;
			if (sh === "font") part = null;
			else if (
				sh === "padding" ||
				sh === "border-color" ||
				sh === "border-width"
			) {
				const side = prop
					.replace(/^(padding|border)-/, "")
					.replace(/-(color|width)$/, "");
				part = box4(fhSplitTop(v, " "), sides.indexOf(side));
			} else if (sh === "border-radius") {
				const corner = prop.replace(/^border-/, "").replace(/-radius$/, "");
				part = box4(
					fhSplitTop(v.split("/")[0] || "", " "),
					corners.indexOf(corner),
				);
			} else if (sh === "gap") {
				const parts = fhSplitTop(v, " ");
				part =
					prop === "row-gap"
						? (parts[0] ?? null)
						: (parts[1] ?? parts[0] ?? null);
			} else if (sh === "background") {
				const parts = fhSplitTop(v, " ");
				part = parts.length === 1 ? (parts[0] as string) : null;
			} else part = borderPart(v, /-color$/.test(prop) ? "color" : "width");
			return [part ? fhVarOf(part) : null, imp];
		}
		return undefined;
	}

	const layerRank = new Map<string, number>();
	const rank = (path: string): number => {
		let r = layerRank.get(path);
		if (r === undefined) {
			r = layerRank.size;
			layerRank.set(path, r);
		}
		return r;
	};
	let order = 0;
	function newIndex(): any {
		return { id: new Map(), cls: new Map(), tag: new Map(), any: [] };
	}
	function add(
		idx: any,
		style: any,
		selector: string,
		layer: string | null,
	): void {
		const decl: Record<string, [string | null, boolean]> = {};
		let any = false;
		for (let k = 0; k < o.props.length; k++) {
			const p = o.props[k] as string;
			const d = declOf(style, p);
			if (d) {
				decl[p] = d;
				any = true;
			}
		}
		if (!any) return;
		const rule = {
			decl,
			layer: layer === null ? Number.POSITIVE_INFINITY : rank(layer),
			order: order++,
		};
		const parts = fhSplitTop(selector, ",");
		for (let k = 0; k < parts.length; k++) {
			const part = parts[k] as string;
			const keys = fhRightmostKeys(part);
			if (!keys) continue;
			const entry = { rule, part, spec: fhSpecificity(part) };
			if (keys.id) pushTo(idx.id, keys.id, entry);
			else if (keys.cls) pushTo(idx.cls, keys.cls, entry);
			else if (keys.tag && keys.tag !== "*") pushTo(idx.tag, keys.tag, entry);
			else idx.any.push(entry);
		}
	}
	function pushTo(m: Map<string, any[]>, k: string, v: any): void {
		const list = m.get(k);
		if (list) list.push(v);
		else m.set(k, [v]);
	}
	function sheetLists(root: any): any[] {
		const lists: any[] = [];
		const sheets = root.styleSheets || [];
		for (let k = 0; k < sheets.length; k++) {
			try {
				const rules = sheets[k].cssRules;
				if (rules) lists.push(rules);
			} catch (_e) {
				// Cross-origin sheet: its text comes in extraSheets.
			}
		}
		const adopted = root.adoptedStyleSheets || [];
		for (let k = 0; k < adopted.length; k++) {
			try {
				lists.push(adopted[k].cssRules);
			} catch (_e) {
				// Ignore.
			}
		}
		return lists;
	}
	function build(root: any, extra: boolean): any {
		const idx = newIndex();
		const lists = sheetLists(root);
		if (extra) {
			for (let k = 0; k < o.extraSheets.length; k++) {
				try {
					// Parsed, never adopted, so it can't change the page.
					const sheet = new W.CSSStyleSheet();
					sheet.replaceSync(String(o.extraSheets[k]?.text || ""));
					lists.push(sheet.cssRules);
				} catch (_e) {
					// Unparsable text: skipped.
				}
			}
		}
		const stopped = fhWalkRules(
			lists,
			{
				rule: (style, sel, layer) => add(idx, style, sel, layer),
				layer: (path) => {
					rank(path);
				},
			},
			o.maxRules,
		);
		if (stopped) st.partial = true;
		return idx;
	}
	const docIndex = build(D, true);
	const shadowIndex = new Map<any, any>();
	function indexFor(el: any): any {
		const root = typeof el.getRootNode === "function" ? el.getRootNode() : D;
		if (root === D || !root || !root.host) return docIndex;
		let idx = shadowIndex.get(root);
		if (!idx) {
			idx = build(root, false);
			shadowIndex.set(root, idx);
		}
		return idx;
	}
	function overBudget(): boolean {
		if (st.matches > o.maxMatches || Date.now() - t0 > o.maxMs) {
			st.partial = true;
			return true;
		}
		return false;
	}
	const matchedCache = new Map<any, any[] | null>();
	/** The rules matching `el`, each with its best matching part's specificity. */
	function matched(el: any): any[] | null {
		if (matchedCache.has(el)) return matchedCache.get(el) ?? null;
		const idx = indexFor(el);
		const cands: any[] = [];
		const take = (list: any[] | undefined) => {
			if (!list) return;
			for (let k = 0; k < list.length; k++) cands.push(list[k]);
		};
		if (el.id) take(idx.id.get(el.id));
		const cl = el.classList || [];
		for (let k = 0; k < cl.length; k++) take(idx.cls.get(cl[k]));
		take(idx.tag.get(String(el.localName || "").toLowerCase()));
		take(idx.any);
		const best = new Map<any, number>();
		for (let k = 0; k < cands.length; k++) {
			const c = cands[k];
			if (overBudget()) {
				matchedCache.set(el, null);
				return null;
			}
			if ((best.get(c.rule) ?? -1) >= c.spec) continue;
			st.matches++;
			let ok = false;
			try {
				ok = el.matches(c.part);
			} catch (_e) {
				ok = false;
			}
			if (ok) best.set(c.rule, c.spec);
		}
		const out: any[] = [];
		best.forEach((spec, rule) => {
			out.push({ rule, spec });
		});
		matchedCache.set(el, out);
		return out;
	}
	/**
	 * Cascade order, highest first: inline !important → !important rules by lower layer rank
	 * (unlayered last), then specificity, then later order → inline normal → normal rules by
	 * higher layer rank (unlayered first), then specificity, then later order.
	 */
	function winnerOf(el: any, prop: string): { v: string | null } | undefined {
		const rules = matched(el);
		if (rules === null) return undefined;
		let inline: [string | null, boolean] | undefined;
		try {
			if (el.style) inline = declOf(el.style, prop);
		} catch (_e) {
			inline = undefined;
		}
		if (inline && inline[1]) return { v: inline[0] };
		let bestImp: any = null;
		let bestNorm: any = null;
		for (let k = 0; k < rules.length; k++) {
			const m = rules[k];
			const d = m.rule.decl[prop];
			if (!d) continue;
			if (d[1]) {
				if (
					!bestImp ||
					m.rule.layer < bestImp.rule.layer ||
					(m.rule.layer === bestImp.rule.layer &&
						(m.spec > bestImp.spec ||
							(m.spec === bestImp.spec && m.rule.order > bestImp.rule.order)))
				)
					bestImp = m;
			} else if (
				!bestNorm ||
				m.rule.layer > bestNorm.rule.layer ||
				(m.rule.layer === bestNorm.rule.layer &&
					(m.spec > bestNorm.spec ||
						(m.spec === bestNorm.spec && m.rule.order > bestNorm.rule.order)))
			)
				bestNorm = m;
		}
		if (bestImp) return { v: bestImp.rule.decl[prop][0] };
		if (inline) return { v: inline[0] };
		if (bestNorm) return { v: bestNorm.rule.decl[prop][0] };
		return undefined;
	}
	function parentOf(el: any): any {
		if (el.parentElement) return el.parentElement;
		const root = el.parentNode;
		return root && root.host ? root.host : null;
	}
	function refsFor(el: any, props: Array<[string, string]>): any {
		if (!el || el.ownerDocument !== D) return null;
		let out: any = null;
		let cs: any = null;
		for (let k = 0; k < props.length; k++) {
			const [key, prop] = props[k] as [string, string];
			let w = winnerOf(el, prop);
			if (!w && INHERITED[prop]) {
				let e = parentOf(el);
				for (let up = 0; e && up < 30 && !w; up++, e = parentOf(e))
					w = winnerOf(e, prop);
			}
			if (!w || !w.v) continue;
			if (!cs) cs = W.getComputedStyle(el);
			let resolved = "";
			try {
				resolved = String(cs.getPropertyValue(w.v)).trim().slice(0, 200);
			} catch (_e) {
				resolved = "";
			}
			if (!out) out = {};
			out[key] = [w.v, resolved];
		}
		return out;
	}
	return { refsFor, stats: st };
}

// =============================================================================================
// COLLECTOR_SOURCE (spec §5.3): isolated world, synchronous, returns the RawCapture JSON string
// =============================================================================================

function collectMain(o: any): string {
	const t0 = Date.now();
	const deadline = t0 + Math.max(500, o.maxMs || 30000);
	const SK = o.styleKeys;
	const ELK: Array<[string, string, string | null]> = SK.element;
	const RUNK: Array<[string, string]> = SK.run;
	const W = window;
	const D = document;
	const ROOT = D.documentElement;
	const BODY = D.body;
	const vw = W.innerWidth;
	const vh = W.innerHeight;
	const docW = Math.max(ROOT.scrollWidth, BODY ? BODY.scrollWidth : 0, vw);
	const docH = Math.max(ROOT.scrollHeight, BODY ? BODY.scrollHeight : 0, vh);
	const vpArea = Math.max(1, vw * vh);
	const SKIP: Record<string, number> = {
		head: 1,
		script: 1,
		style: 1,
		template: 1,
		link: 1,
		meta: 1,
		title: 1,
		base: 1,
	};
	if (o.javascript) SKIP.noscript = 1;
	const REPLACED: Record<string, number> = {
		img: 1,
		svg: 1,
		video: 1,
		canvas: 1,
		iframe: 1,
		frame: 1,
		input: 1,
		select: 1,
		textarea: 1,
		button: 1,
		object: 1,
		embed: 1,
		math: 1,
		audio: 1,
		progress: 1,
		meter: 1,
	};
	const byteBudget = o.maxBytes * 0.9;

	const nodes: any[] = [];
	const styles: any[] = [{}];
	const styleIdx = new Map<string, number>([["{}", 0]]);
	const runStyles: any[] = [];
	const runIdx = new Map<string, number>();
	const svgs: string[] = [];
	const svgIdx = new Map<string, number>();
	let svgChars = 0;
	const images: any[] = [];
	const imageIdx = new Map<string, number>();
	const truncatedAt: number[] = [];
	const warnings: string[] = [];
	const pseudoStyles: any[] = [];
	const opacityHidden: any[] = [];
	const tagged: any[] = [];
	const emitted = new Set<any>();
	const sigIds = new Map<string, number>();
	const csCache = new Map<any, any>();
	const ranges = new Map<any, any>();
	const counts: Record<string, number> = {
		visited: 0,
		hidden: 0,
		text: 0,
		inline: 0,
		svg: 0,
		img: 0,
		raster: 0,
		control: 0,
		iframes: 0,
		shadowRoots: 0,
		rootMatches: 0,
		// Matches left out because maxRoots was reached (FRAME_CAP); hidden or nested matches
		// aren't capped, so they don't count.
		rootsCapped: 0,
	};
	let bytes = 2000;
	let stopped = false;
	let rasterCount = 0;

	function r2(n: number): number {
		return Math.round(n * 100) / 100;
	}
	function pf(v: string): number {
		const n = Number.parseFloat(v);
		return Number.isFinite(n) ? n : 0;
	}
	function warn(code: string, example?: string): void {
		if (warnings.length < 500)
			warnings.push(example ? `${code}:${String(example).slice(0, 80)}` : code);
	}
	function gcs(el: any): any {
		let cs = csCache.get(el);
		if (!cs) {
			const view = (el.ownerDocument && el.ownerDocument.defaultView) || W;
			cs = view.getComputedStyle(el);
			csCache.set(el, cs);
		}
		return cs;
	}
	function rangeFor(node: any): any {
		const doc = node.ownerDocument || D;
		let r = ranges.get(doc);
		if (!r) {
			r = doc.createRange();
			ranges.set(doc, r);
		}
		return r;
	}
	function kids(n: any): any {
		if (n.nodeType === 1) {
			const sr = n.shadowRoot;
			if (sr) {
				counts.shadowRoots = (counts.shadowRoots || 0) + 1;
				return sr.childNodes;
			}
			if (n.localName === "slot" && typeof n.assignedNodes === "function") {
				const assigned = n.assignedNodes({ flatten: true });
				if (assigned.length) return assigned;
			}
		}
		return n.childNodes;
	}
	function docRect(b: any, ctx: any): number[] {
		return [
			r2(b.left + ctx.ox - ctx.tx),
			r2(b.top + ctx.oy - ctx.ty),
			r2(b.width),
			r2(b.height),
		];
	}
	function styleOf(cs: any): number {
		const s: Record<string, string> = {};
		for (let k = 0; k < ELK.length; k++) {
			const e = ELK[k] as [string, string, string | null];
			const v = cs.getPropertyValue(e[1]);
			if (v === "" || v === e[2]) continue;
			s[e[0]] = v;
		}
		const sides = ["t", "r", "b", "l"];
		for (let k = 0; k < 4; k++) {
			const side = sides[k];
			const w = s[`b${side}w`];
			const st = s[`b${side}s`];
			if (!w || !st || st === "hidden") {
				delete s[`b${side}w`];
				delete s[`b${side}s`];
				delete s[`b${side}c`];
			}
		}
		if (!s.ols) {
			delete s.olw;
			delete s.olc;
			delete s.olo;
		}
		const key = JSON.stringify(s);
		let idx = styleIdx.get(key);
		if (idx === undefined) {
			idx = styles.length;
			styles.push(s);
			styleIdx.set(key, idx);
			bytes += key.length + 4;
		}
		return idx;
	}
	function ownDeco(cs: any): any {
		const line = cs.textDecorationLine;
		if (!line || line === "none") return null;
		return {
			tdl: line,
			tds: cs.textDecorationStyle,
			tdc: cs.textDecorationColor,
			tdt: cs.textDecorationThickness,
			tuo: cs.textUnderlineOffset,
		};
	}
	/** Decorations propagate to in-flow descendants' text; look a few ancestors up. */
	function inheritedDeco(el: any): any {
		let e = el.parentElement;
		for (let k = 0; e && k < 6; k++, e = e.parentElement) {
			const cs = gcs(e);
			const d = ownDeco(cs);
			if (d) return d;
			const disp = cs.display;
			if (
				disp.indexOf("inline-") === 0 ||
				cs.position === "absolute" ||
				cs.position === "fixed" ||
				cs.cssFloat !== "none"
			)
				return null;
		}
		return null;
	}
	function runStyleOf(cs: any, deco: any): number {
		const s: Record<string, string> = {};
		for (let k = 0; k < RUNK.length; k++) {
			const e = RUNK[k] as [string, string];
			s[e[0]] = cs.getPropertyValue(e[1]);
		}
		if (deco && (!s.tdl || s.tdl === "none")) {
			s.tdl = deco.tdl;
			s.tds = deco.tds;
			s.tdc = deco.tdc;
			s.tdt = deco.tdt;
			s.tuo = deco.tuo;
		}
		const key = JSON.stringify(s);
		let idx = runIdx.get(key);
		if (idx === undefined) {
			idx = runStyles.length;
			runStyles.push(s);
			runIdx.set(key, idx);
			bytes += key.length + 4;
		}
		return idx;
	}
	function sigFor(el: any, parentSig: string): string {
		const key = `${el.localName}|${el.getAttribute("class") || ""}|${el.getAttribute("style") || ""}|${parentSig}`;
		let id = sigIds.get(key);
		if (id === undefined) {
			id = sigIds.size + 1;
			sigIds.set(key, id);
		}
		return String(id);
	}
	function attrsOf(el: any, tag: string): any {
		let a: any = null;
		function set(k: string, v: unknown, max: number): void {
			if (v === null || v === undefined || v === "") return;
			if (!a) a = {};
			a[k] = String(v).slice(0, max);
		}
		set("id", el.id, 120);
		set("cls", el.getAttribute("class"), 300);
		set("role", el.getAttribute("role"), 40);
		set("aria", el.getAttribute("aria-label"), 120);
		if (tag === "img" || tag === "input" || tag === "area")
			set("alt", el.getAttribute("alt"), 120);
		if (tag === "a" && typeof el.href === "string") set("href", el.href, 2048);
		set(
			"testid",
			el.getAttribute("data-testid") || el.getAttribute("data-component"),
			120,
		);
		set("figma", el.getAttribute("data-figma-name"), 120);
		set("title", el.getAttribute("title"), 120);
		set("ph", el.getAttribute("placeholder"), 120);
		if (tag === "input" || tag === "button")
			set("type", el.getAttribute("type"), 30);
		set("name", el.getAttribute("name"), 60);
		if (a) bytes += JSON.stringify(a).length;
		return a;
	}
	function addImage(
		url: string,
		kind: string,
		natural?: number[],
		dataUrl?: string,
	): number {
		const existing = imageIdx.get(url);
		if (existing !== undefined) return existing;
		const idx = images.length;
		const im: any = { url, kind };
		if (natural && natural[0] && natural[1]) im.natural = natural;
		if (dataUrl) im.dataUrl = dataUrl;
		images.push(im);
		imageIdx.set(url, idx);
		bytes += url.length + (dataUrl ? dataUrl.length : 0) + 40;
		return idx;
	}
	function registerUrls(v: string, kind: string): void {
		if (!v || v === "none" || v.indexOf("url(") < 0) return;
		const re = /url\("((?:[^"\\]|\\.)*)"\)/g;
		let m = re.exec(v);
		while (m) {
			addImage((m[1] as string).replace(/\\(.)/g, "$1"), kind);
			m = re.exec(v);
		}
	}
	function hasBoxDecor(cs: any): boolean {
		if (
			cs.backgroundColor !== "rgba(0, 0, 0, 0)" &&
			cs.backgroundColor !== "transparent"
		)
			return true;
		if (cs.backgroundImage && cs.backgroundImage !== "none") return true;
		if (cs.boxShadow && cs.boxShadow !== "none") return true;
		const sides = ["Top", "Right", "Bottom", "Left"];
		for (let k = 0; k < 4; k++) {
			if (
				pf(cs[`border${sides[k]}Width`]) > 0 &&
				cs[`border${sides[k]}Style`] !== "none"
			)
				return true;
		}
		return false;
	}
	function wsMode(cs: any): string {
		const v = cs.whiteSpace;
		if (
			v === "normal" ||
			v === "nowrap" ||
			v === "pre" ||
			v === "pre-wrap" ||
			v === "pre-line" ||
			v === "break-spaces"
		)
			return v;
		const collapse = cs.getPropertyValue("white-space-collapse");
		const wrapMode = cs.getPropertyValue("text-wrap-mode");
		if (collapse === "preserve")
			return wrapMode === "nowrap" ? "pre" : "pre-wrap";
		if (collapse === "preserve-breaks") return "pre-line";
		if (collapse === "break-spaces") return "break-spaces";
		return wrapMode === "nowrap" ? "nowrap" : "normal";
	}
	function stop(p: number): void {
		if (!stopped) {
			stopped = true;
			warn("TRUNCATED_LAYERS");
		}
		if (p >= 0 && truncatedAt.indexOf(p) < 0 && truncatedAt.length < 2000)
			truncatedAt.push(p);
	}
	function overBudget(): boolean {
		return (
			nodes.length >= o.maxElements ||
			bytes > byteBudget ||
			Date.now() > deadline
		);
	}
	function parentSig(p: number): string {
		return p >= 0 && nodes[p] ? nodes[p].sig : "0";
	}

	function emitNode(
		el: any,
		p: number,
		k: string,
		tag: string,
		r: number[],
		cs: any,
		vis: boolean,
	): any {
		const i = nodes.length;
		const n: any = {
			i,
			p,
			k,
			tag,
			r,
			s: styleOf(cs),
			sig: sigFor(el, parentSig(p)),
		};
		const a = attrsOf(el, tag);
		if (a) n.a = a;
		const bl = pf(cs.borderLeftWidth);
		const bt = pf(cs.borderTopWidth);
		const br = pf(cs.borderRightWidth);
		const bb = pf(cs.borderBottomWidth);
		const pl = pf(cs.paddingLeft);
		const pt = pf(cs.paddingTop);
		const pr = pf(cs.paddingRight);
		const pb = pf(cs.paddingBottom);
		if (bl || bt || br || bb || pl || pt || pr || pb) {
			n.cr = [
				r2(r[0] + bl + pl),
				r2(r[1] + bt + pt),
				r2(Math.max(0, r[2] - bl - br - pl - pr)),
				r2(Math.max(0, r[3] - bt - bb - pt - pb)),
			];
		}
		const tf = el.getAttribute("data-fh-t");
		if (tf) n.tf = tf;
		if (!vis) n.vh = 1;
		const pos = cs.position;
		if (pos === "fixed") n.fixed = 1;
		else if (pos === "sticky") n.sticky = 1;
		nodes.push(n);
		tagged.push(el, i);
		emitted.add(el);
		bytes += 150;
		registerUrls(cs.backgroundImage, "bg");
		return n;
	}

	function pseudoCheck(el: any, hostIdx: number): void {
		const view = (el.ownerDocument && el.ownerDocument.defaultView) || W;
		const kinds = ["before", "after"];
		for (let k = 0; k < 2; k++) {
			let ps: any;
			try {
				ps = view.getComputedStyle(el, `::${kinds[k]}`);
			} catch (_e) {
				continue;
			}
			const content = ps.content;
			if (!content || content === "none" || content === "normal") continue;
			if (ps.display === "none") continue;
			pseudoStyles.push({
				host: hostIdx,
				kind: kinds[k],
				s: styleOf(ps),
				rs: runStyleOf(ps, null),
				content: String(content).slice(0, 500),
			});
			bytes += 60 + Math.min(500, String(content).length);
			registerUrls(content, "pseudo");
			registerUrls(ps.backgroundImage, "pseudo");
		}
	}

	function emitRaster(
		el: any,
		p: number,
		r: number[],
		reason: string,
		cs: any,
		vis: boolean,
	): any {
		const n = emitNode(el, p, "raster", el.localName, r, cs, vis);
		n.raster = reason;
		rasterCount++;
		counts.raster = (counts.raster || 0) + 1;
		if (rasterCount > o.rasterMaxCount) {
			n.ph = 1;
			warn("RASTER_CAP");
		}
		return n;
	}

	/** Composed children are only text and in-flow inline non-replaced elements (recursively). */
	function inlineScan(n: any, depth: number, res: any): boolean {
		const ch = kids(n);
		for (let k = 0; k < ch.length; k++) {
			const c = ch[k];
			if (c.nodeType === 3) {
				if (!res.hasText && /\S/.test(c.data)) res.hasText = true;
				continue;
			}
			if (c.nodeType !== 1) continue;
			const t = c.localName;
			if (SKIP[t] || c.hasAttribute("data-fh-hidden")) continue;
			if (t === "br") continue;
			if (REPLACED[t]) return false;
			const cs = gcs(c);
			const d = cs.display;
			if (d === "none") continue;
			if (d !== "inline" && d !== "contents") return false;
			if (depth > 30) return false;
			// Horizontal margins between inline boxes (nav links, toolbars) can't survive in one
			// text node; the caller keeps such a one-line block as separate boxes.
			if (d === "inline" && Math.abs(parseFloat(cs.marginLeft) || 0) + Math.abs(parseFloat(cs.marginRight) || 0) >= 4) res.spaced = true;
			if (!inlineScan(c, depth + 1, res)) return false;
		}
		return true;
	}

	function emitInline(el: any, cs: any, owner: number, ctx: any): any {
		const i = nodes.length;
		const n: any = {
			i,
			p: owner,
			k: "el",
			tag: el.localName,
			r: docRect(el.getBoundingClientRect(), ctx),
			s: styleOf(cs),
			sig: sigFor(el, parentSig(owner)),
			inl: 1,
		};
		const a = attrsOf(el, el.localName);
		if (a) n.a = a;
		nodes.push(n);
		tagged.push(el, i);
		emitted.add(el);
		counts.inline = (counts.inline || 0) + 1;
		bytes += 120;
		registerUrls(cs.backgroundImage, "bg");
		return n;
	}

	/**
	 * Builds one text node's characters and runs from inline content (spec §5.3.2–5.3.3). Inline
	 * elements become `inl` nodes owned by the text, so each run has a node identity.
	 */
	function buildText(
		items: any,
		ownerIdx: number,
		directIdx: number,
		blockCs: any,
		ctx: any,
		leafEl: any,
	): any {
		let s = "";
		const own: number[] = [];
		const col: number[] = [];
		const runs: any[] = [];
		const runKey = new Map<string, number>();
		const rects: any[] = [];
		const decor: any[] = [];

		function runFor(cs: any, elIdx: number, href: string, deco: any): number {
			const rs = runStyleOf(cs, deco);
			const key = `${rs}|${elIdx}|${href}`;
			let id = runKey.get(key);
			if (id === undefined) {
				id = runs.length;
				runs.push([rs, elIdx, href]);
				runKey.set(key, id);
			}
			return id;
		}
		function push(str: string, runId: number, collapsible: boolean): void {
			for (let q = 0; q < str.length; q++) {
				own.push(runId);
				col.push(collapsible && str.charCodeAt(q) === 32 ? 1 : 0);
			}
			s += str;
		}
		function endsSpace(): boolean {
			const n = s.length;
			if (n === 0) return true;
			const c = s.charCodeAt(n - 1);
			return c === 10 || (c === 32 && col[n - 1] === 1);
		}
		function addRects(list: any): void {
			for (let q = 0; q < list.length; q++) {
				const b = list[q];
				if (b.width > 0 && b.height > 0) rects.push(b);
			}
		}
		function walk(
			list: any,
			cs: any,
			elIdx: number,
			href: string,
			deco: any,
		): void {
			for (let k = 0; k < list.length; k++) {
				const c = list[k];
				if (c.nodeType === 3) {
					const data = c.data;
					if (!data) continue;
					const pcs = c.parentElement ? gcs(c.parentElement) : cs;
					const mode = wsMode(pcs);
					const collapsing = !(
						mode === "pre" ||
						mode === "pre-wrap" ||
						mode === "break-spaces"
					);
					const str = collapseWhitespace(data, mode, collapsing && endsSpace());
					if (!str) continue;
					push(str, runFor(pcs, elIdx, href, deco), collapsing);
					const rr = rangeFor(c);
					rr.selectNodeContents(c);
					addRects(rr.getClientRects());
					continue;
				}
				if (c.nodeType !== 1) continue;
				const tag = c.localName;
				if (SKIP[tag] || c.hasAttribute("data-fh-hidden")) continue;
				if (tag === "br") {
					push("\n", runFor(cs, elIdx, href, deco), false);
					continue;
				}
				const ccs = gcs(c);
				if (ccs.display === "none") continue;
				const v = ccs.visibility;
				if (v === "hidden" || v === "collapse" || ccs.opacity === "0") continue;
				const cDeco = ownDeco(ccs) || deco;
				let cHref = href;
				if (tag === "a" && typeof c.href === "string" && c.href)
					cHref = c.href.slice(0, 2048);
				let idx = elIdx;
				if (ccs.display !== "contents") {
					const inl = emitInline(c, ccs, ownerIdx, ctx);
					idx = inl.i;
					pseudoCheck(c, idx);
					if (hasBoxDecor(ccs)) {
						const fr = c.getClientRects();
						const list2: number[][] = [];
						for (let q = 0; q < fr.length; q++) list2.push(docRect(fr[q], ctx));
						if (list2.length) decor.push({ rects: list2, s: inl.s });
					}
				}
				walk(kids(c), ccs, idx, cHref, cDeco);
			}
		}

		let href = "";
		const anchorFrom = leafEl || null;
		if (anchorFrom && anchorFrom.closest) {
			const a = anchorFrom.closest("a[href]");
			if (a && typeof a.href === "string") href = a.href.slice(0, 2048);
		}
		const baseDeco = leafEl ? ownDeco(blockCs) || inheritedDeco(leafEl) : null;
		walk(items, blockCs, directIdx, href, baseDeco);

		// Collapsible spaces at the end and before a line break go (spec §5.3.3).
		const keep: number[] = new Array(s.length);
		let nextBreak = true;
		for (let q = s.length - 1; q >= 0; q--) {
			const ch = s.charCodeAt(q);
			if (ch === 10) {
				keep[q] = 1;
				nextBreak = true;
				continue;
			}
			if (ch === 32 && col[q] === 1 && nextBreak) {
				keep[q] = 0;
				continue;
			}
			keep[q] = 1;
			nextBreak = false;
		}
		const outChars: string[] = [];
		const outRuns: any[] = [];
		let cur = -1;
		let start = 0;
		for (let q = 0; q < s.length; q++) {
			if (!keep[q]) continue;
			const id = own[q] as number;
			if (id !== cur) {
				if (cur >= 0) {
					const r = runs[cur];
					const entry: any[] = [start, outChars.length, r[0], r[1]];
					if (r[2]) entry.push(r[2]);
					outRuns.push(entry);
				}
				cur = id;
				start = outChars.length;
			}
			outChars.push(s.charAt(q));
		}
		if (cur >= 0) {
			const r = runs[cur];
			const entry: any[] = [start, outChars.length, r[0], r[1]];
			if (r[2]) entry.push(r[2]);
			outRuns.push(entry);
		}
		const chars = outChars.join("");
		if (!chars) return null;

		let lines = 0;
		let l = Number.POSITIVE_INFINITY;
		let t = Number.POSITIVE_INFINITY;
		let rgt = Number.NEGATIVE_INFINITY;
		let btm = Number.NEGATIVE_INFINITY;
		const sorted = rects.slice().sort((a, b) => a.top - b.top);
		let lineBottom = Number.NEGATIVE_INFINITY;
		for (let q = 0; q < sorted.length; q++) {
			const b = sorted[q];
			if (b.left < l) l = b.left;
			if (b.top < t) t = b.top;
			if (b.right > rgt) rgt = b.right;
			if (b.bottom > btm) btm = b.bottom;
			const mid = (b.top + b.bottom) / 2;
			if (mid > lineBottom) {
				lines++;
				lineBottom = b.bottom;
			}
		}
		const rect =
			sorted.length > 0
				? docRect({ left: l, top: t, width: rgt - l, height: btm - t }, ctx)
				: [0, 0, 0, 0];
		const ws = wsMode(blockCs);
		const txt: any = {
			chars,
			runs: outRuns,
			lines: Math.max(1, lines),
			rect,
			ta: blockCs.textAlign,
			ti: blockCs.textIndent,
			ws,
		};
		if (decor.length) txt.decor = decor;
		if (
			blockCs.textOverflow === "ellipsis" &&
			blockCs.overflowX !== "visible" &&
			(ws === "nowrap" || ws === "pre")
		)
			txt.trunc = 1;
		// Chrome 158 computes the legacy `display:-webkit-box` clamp as flow-root, so the display
		// alone can't tell whether the clamp applies; text taller than its box can.
		const lc = blockCs.getPropertyValue("-webkit-line-clamp");
		const clampN = lc && lc !== "none" ? Number.parseInt(lc, 10) : 0;
		if (clampN > 0 && leafEl) {
			const box = leafEl.getBoundingClientRect();
			const inner =
				box.height -
				pf(blockCs.paddingTop) -
				pf(blockCs.paddingBottom) -
				pf(blockCs.borderTopWidth) -
				pf(blockCs.borderBottomWidth);
			if (/box/.test(blockCs.display) || rect[3] > inner + 1)
				txt.clamp = clampN;
		}
		bytes += chars.length + outRuns.length * 24 + 80;
		counts.text = (counts.text || 0) + 1;
		return txt;
	}

	function rasterReason(el: any, cs: any): string | null {
		if (el.hasAttribute("data-fh-3d")) return "transform-3d";
		const fi = cs.filter;
		if (fi && fi !== "none") {
			const rest = fi
				.replace(/blur\([^)]*\)/g, "")
				.replace(/drop-shadow\((?:[^()]|\([^)]*\))*\)/g, "")
				.trim();
			if (rest) return "filter";
		}
		const mk =
			cs.getPropertyValue("mask-image") ||
			cs.getPropertyValue("-webkit-mask-image");
		if (mk && mk !== "none") return "mask";
		const cp = cs.clipPath;
		if (cp && cp !== "none" && !/^(circle|inset)\(/.test(cp))
			return "clip-path";
		return null;
	}

	function hasRenderedChild(el: any): boolean {
		const ch = el.childNodes;
		for (let k = 0; k < ch.length; k++) {
			const c = ch[k];
			if (c.nodeType === 3 && /\S/.test(c.data)) return true;
			if (c.nodeType === 1 && c.getClientRects().length > 0) return true;
		}
		return false;
	}

	function emitSvg(
		el: any,
		p: number,
		r: number[],
		cs: any,
		vis: boolean,
	): void {
		const markup = fhSerializeSvg(el, r[2], r[3], o.svgMaxBytes);
		if (markup === null) {
			emitRaster(el, p, r, "svg-size", cs, vis);
			return;
		}
		let idx = svgIdx.get(markup);
		if (idx === undefined) {
			if (
				svgs.length >= o.svgMaxCount ||
				svgChars + markup.length > o.svgTotalMaxBytes
			) {
				warn("SVG_CAP");
				emitRaster(el, p, r, "svg-cap", cs, vis);
				return;
			}
			idx = svgs.length;
			svgs.push(markup);
			svgIdx.set(markup, idx);
			svgChars += markup.length;
			bytes += markup.length;
		}
		const n = emitNode(el, p, "svg", "svg", r, cs, vis);
		n.svg = idx;
		counts.svg = (counts.svg || 0) + 1;
	}

	function emitControl(
		el: any,
		tag: string,
		p: number,
		r: number[],
		cs: any,
		vis: boolean,
	): void {
		const view = (el.ownerDocument && el.ownerDocument.defaultView) || W;
		const appearance =
			cs.getPropertyValue("appearance") ||
			cs.getPropertyValue("-webkit-appearance");
		let kind: string = tag;
		let shown = "";
		let isPh = false;
		if (tag === "input") {
			const type = String(el.type || "text").toLowerCase();
			if (type === "hidden") return;
			const nativeTypes: Record<string, number> = {
				checkbox: 1,
				radio: 1,
				range: 1,
				color: 1,
				file: 1,
				date: 1,
				time: 1,
				"datetime-local": 1,
				month: 1,
				week: 1,
			};
			if (nativeTypes[type]) {
				if (appearance !== "none") {
					emitRaster(el, p, r, "native-control", cs, vis);
				} else {
					emitNode(el, p, "el", tag, r, cs, vis);
				}
				return;
			}
			if (type === "image") {
				const n = emitNode(el, p, "img", tag, r, cs, vis);
				if (el.src) n.img = addImage(el.src, "img");
				counts.img = (counts.img || 0) + 1;
				return;
			}
			if (type === "submit" || type === "reset" || type === "button") {
				kind = "button";
				const defaults: Record<string, string> = {
					submit: "Submit",
					reset: "Reset",
					button: "",
				};
				shown = String(el.value || defaults[type] || "");
			} else {
				kind = "input";
				const value = String(el.value || "");
				// Never the real value of a password field: only as many bullets as it shows.
				const v =
					type === "password" ? "•".repeat(Math.min(value.length, 64)) : value;
				shown = v || String(el.placeholder || "");
				isPh = !v && !!el.placeholder;
			}
		} else if (tag === "textarea") {
			const value = String(el.value || "");
			shown = value || String(el.placeholder || "");
			isPh = !value && !!el.placeholder;
		} else if (tag === "select") {
			if (el.multiple || (el.size && el.size > 1)) {
				emitRaster(el, p, r, "native-control", cs, vis);
				return;
			}
			const opt =
				el.options && el.selectedIndex >= 0
					? el.options[el.selectedIndex]
					: null;
			shown = opt ? String(opt.text || "") : "";
		}
		shown = shown.slice(0, 2000);
		const n = emitNode(el, p, "control", tag, r, cs, vis);
		counts.control = (counts.control || 0) + 1;
		const control: any = { kind, text: shown, placeholder: isPh };
		let textCs = cs;
		if (isPh) {
			try {
				textCs = view.getComputedStyle(el, "::placeholder");
				control.phColor = textCs.color;
			} catch (_e) {
				textCs = cs;
			}
		}
		if (tag === "select") control.nativeArrow = appearance !== "none";
		n.control = control;
		if (shown) {
			n.text = {
				chars: shown,
				runs: [[0, shown.length, runStyleOf(textCs, null), n.i]],
				lines: tag === "textarea" ? Math.max(1, shown.split("\n").length) : 1,
				rect: n.cr || r,
				ta: cs.textAlign,
				ti: cs.textIndent,
				ws: tag === "textarea" ? "pre-wrap" : "pre",
			};
			bytes += shown.length + 60;
		}
	}

	function visitElement(el: any, p: number, ctxIn: any): void {
		if (stopped) return;
		counts.visited = (counts.visited || 0) + 1;
		if (overBudget()) {
			stop(p);
			return;
		}
		const tag = el.localName;
		if (SKIP[tag] || el.hasAttribute("data-fh-hidden")) return;
		const cs = gcs(el);
		const display = cs.display;
		if (display === "none") return;
		let ctx = ctxIn;
		const trAttr = el.getAttribute("data-fh-tr");
		if (trAttr) {
			const parts = trAttr.split(" ");
			ctx = {
				ox: ctxIn.ox,
				oy: ctxIn.oy,
				tx: ctxIn.tx + (Number.parseFloat(parts[0]) || 0),
				ty: ctxIn.ty + (Number.parseFloat(parts[1]) || 0),
				depth: ctxIn.depth,
			};
		}
		if (display === "contents") {
			visitChildren(el, p, ctx, null);
			return;
		}
		if (el.getClientRects().length === 0) {
			counts.hidden = (counts.hidden || 0) + 1;
			return;
		}
		const b = el.getBoundingClientRect();
		if (cs.opacity === "0") {
			counts.hidden = (counts.hidden || 0) + 1;
			if (b.width * b.height > 0.1 * vpArea && opacityHidden.length < 10)
				opacityHidden.push({ name: fhLabel(el), rect: docRect(b, ctx) });
			return;
		}
		if (
			(b.width === 0 || b.height === 0) &&
			(cs.overflowX !== "visible" || cs.overflowY !== "visible")
		) {
			counts.hidden = (counts.hidden || 0) + 1;
			return;
		}
		const clip = cs.clip;
		if (
			(clip && /^rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)$/.test(clip)) ||
			cs.clipPath === "inset(50%)"
		) {
			counts.hidden = (counts.hidden || 0) + 1;
			return;
		}
		const r = docRect(b, ctx);
		if (r[0] + r[2] < 0 || r[1] + r[3] < 0 || r[0] > docW || r[1] > docH) {
			counts.hidden = (counts.hidden || 0) + 1;
			return;
		}
		const visibility = cs.visibility;
		const vis = !(visibility === "hidden" || visibility === "collapse");

		if (tag === "svg") {
			emitSvg(el, p, r, cs, vis);
			return;
		}
		if (tag === "img") {
			const n = emitNode(el, p, "img", tag, r, cs, vis);
			const src = String(el.currentSrc || el.src || "");
			if (src) {
				const svgLike =
					/\.svg(\?|#|$)/i.test(src) || /^data:image\/svg\+xml/i.test(src);
				n.img = addImage(src, svgLike ? "svg-img" : "img", [
					el.naturalWidth,
					el.naturalHeight,
				]);
			}
			counts.img = (counts.img || 0) + 1;
			return;
		}
		if (tag === "canvas") {
			let dataUrl: string | null = null;
			try {
				if (el.width * el.height > 0 && el.width * el.height <= 4096 * 4096)
					dataUrl = el.toDataURL("image/png");
			} catch (_e) {
				dataUrl = null;
			}
			if (dataUrl && dataUrl.length <= o.imageMaxBytes * 1.4) {
				const n = emitNode(el, p, "img", tag, r, cs, vis);
				n.img = addImage(
					`canvas:${n.i}`,
					"canvas",
					[el.width, el.height],
					dataUrl,
				);
				counts.img = (counts.img || 0) + 1;
			} else {
				emitRaster(el, p, r, "canvas", cs, vis);
			}
			return;
		}
		if (tag === "video") {
			if (el.poster) {
				const n = emitNode(el, p, "img", tag, r, cs, vis);
				n.img = addImage(String(el.poster), "poster");
				counts.img = (counts.img || 0) + 1;
			} else {
				emitRaster(el, p, r, "video", cs, vis);
			}
			return;
		}
		if (tag === "iframe" || tag === "frame") {
			let cd: any = null;
			try {
				cd = el.contentDocument;
			} catch (_e) {
				cd = null;
			}
			if (cd && cd.documentElement && ctx.depth < 2) {
				const n = emitNode(el, p, "el", tag, r, cs, vis);
				counts.iframes = (counts.iframes || 0) + 1;
				const box = n.cr || r;
				visitElement(cd.documentElement, n.i, {
					ox: box[0],
					oy: box[1],
					tx: 0,
					ty: 0,
					depth: ctx.depth + 1,
				});
			} else {
				warn("CROSS_ORIGIN_IFRAME", fhLabel(el));
				emitRaster(el, p, r, "cross-origin-iframe", cs, vis);
			}
			return;
		}
		if (tag === "input" || tag === "textarea" || tag === "select") {
			emitControl(el, tag, p, r, cs, vis);
			return;
		}
		if (
			tag === "object" ||
			tag === "embed" ||
			tag === "math" ||
			tag === "audio" ||
			tag === "progress" ||
			tag === "meter"
		) {
			emitRaster(el, p, r, tag, cs, vis);
			return;
		}
		const rr = rasterReason(el, cs);
		if (rr && (o.rasterizeUnsupported || rr === "transform-3d")) {
			if (rr === "transform-3d") warn("TRANSFORM_RASTERIZED", fhLabel(el));
			emitRaster(el, p, r, rr, cs, vis);
			return;
		}
		if (
			tag.indexOf("-") > 0 &&
			!el.shadowRoot &&
			r[2] > 0 &&
			r[3] > 0 &&
			!hasRenderedChild(el)
		) {
			warn("CLOSED_SHADOW_ROOT", tag);
			emitRaster(el, p, r, "closed-shadow-root", cs, vis);
			return;
		}

		const n = emitNode(el, p, "el", tag, r, cs, vis);
		pseudoCheck(el, n.i);
		if (cs.contentVisibility === "hidden") return;
		const scan = { hasText: false, spaced: false };
		const composable = inlineScan(el, 0, scan) && scan.hasText;
		// One line of inline boxes spaced by margins (a nav of links) stays as separate boxes so the
		// gaps survive; wrapped paragraph text still composes (its flow matters more than margins).
		let oneLine = false;
		if (composable && scan.spaced) {
			const lh = parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 16) * 1.25;
			const inner = r[3] - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0) - (parseFloat(cs.borderTopWidth) || 0) - (parseFloat(cs.borderBottomWidth) || 0);
			oneLine = inner <= lh * 1.6;
		}
		if (composable && !(scan.spaced && oneLine)) {
			const txt = buildText(kids(el), n.i, n.i, cs, ctx, el);
			if (txt) n.text = txt;
			return;
		}
		visitChildren(el, n.i, ctx, n, scan.spaced && oneLine);
		if ((tag === "ul" || tag === "ol") && !stopped) detectList(el, n);
	}

	function detectList(el: any, n: any): void {
		const items: number[] = [];
		let styleType = "";
		for (let k = n.i + 1; k < nodes.length; k++) {
			const c = nodes[k];
			if (c.p !== n.i) continue;
			if (c.k !== "el" || c.tag !== "li" || !c.text || c.text.decor) return;
			for (let q = 0; q < c.text.runs.length; q++) {
				const owner = nodes[c.text.runs[q][3]];
				if (
					owner &&
					owner.inl &&
					styles[owner.s] &&
					(styles[owner.s].bg || styles[owner.s].bgi)
				)
					return;
			}
			items.push(c.i);
		}
		if (!items.length) return;
		try {
			const firstLi = el.querySelector(":scope > li");
			styleType = firstLi ? gcs(firstLi).listStyleType : gcs(el).listStyleType;
		} catch (_e) {
			styleType = gcs(el).listStyleType;
		}
		n.list = {
			ordered: el.localName === "ol",
			start: el.localName === "ol" ? Number(el.start) || 1 : 1,
			reversed: !!el.reversed,
			styleType: styleType || "disc",
			items,
		};
	}

	function visitChildren(container: any, p: number, ctx: any, pn: any, spaced = false): void {
		const ch = kids(container);
		let group: any[] = [];
		let groupText = false;
		let block = false;
		let atomic = false;

		function flush(): void {
			if (!group.length) return;
			const g = group;
			const hasText = groupText;
			group = [];
			groupText = false;
			if (!hasText || stopped) return;
			if (overBudget()) {
				stop(p);
				return;
			}
			const i = nodes.length;
			const tn: any = {
				i,
				p,
				k: "text",
				tag: "#text",
				r: [0, 0, 0, 0],
				s: 0,
				sig: parentSig(p),
			};
			nodes.push(tn);
			bytes += 80;
			const blockCs = gcs(container);
			const txt = buildText(g, i, p >= 0 ? p : i, blockCs, ctx, null);
			if (txt) {
				tn.text = txt;
				tn.r = txt.rect;
			} else {
				tn.vh = 1;
			}
		}

		for (let k = 0; k < ch.length; k++) {
			if (stopped) {
				stop(p);
				break;
			}
			const c = ch[k];
			if (c.nodeType === 3) {
				group.push(c);
				if (!groupText && /\S/.test(c.data)) groupText = true;
				continue;
			}
			if (c.nodeType !== 1) continue;
			const tag = c.localName;
			if (SKIP[tag] || c.hasAttribute("data-fh-hidden")) continue;
			if (tag === "br") {
				group.push(c);
				continue;
			}
			const ccs = gcs(c);
			const d = ccs.display;
			if (d === "none") continue;
			if (d === "contents") {
				flush();
				visitChildren(c, p, ctx, null);
				continue;
			}
			if (d === "inline" && !REPLACED[tag]) {
				const sc = { hasText: false };
				// In a one-line row of margin-spaced inline boxes (see visitElement), each box is
				// its own element so the gaps between them survive.
				const ownBox = spaced && Math.abs(parseFloat(ccs.marginLeft) || 0) + Math.abs(parseFloat(ccs.marginRight) || 0) >= 4;
				if (!ownBox && inlineScan(c, 0, sc) && sc.hasText) {
					group.push(c);
					groupText = true;
					continue;
				}
				atomic = true;
			} else if (
				d.indexOf("inline") === 0 ||
				(d === "inline" && REPLACED[tag])
			) {
				atomic = true;
			} else {
				block = true;
			}
			flush();
			visitElement(c, p, ctx);
		}
		flush();
		if (pn && !block && atomic) pn.inlineFlow = 1;
	}

	function firstOpaqueAncestorBg(el: any): string {
		for (let e = el.parentElement; e; e = e.parentElement) {
			const bg = gcs(e).backgroundColor;
			if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") return bg;
		}
		return "";
	}

	function ancestorCtx(el: any): any {
		let tx = 0;
		let ty = 0;
		for (let e = el.parentElement; e; e = e.parentElement) {
			const t = e.getAttribute("data-fh-tr");
			if (t) {
				const parts = t.split(" ");
				tx += Number.parseFloat(parts[0]) || 0;
				ty += Number.parseFloat(parts[1]) || 0;
			}
		}
		return { ox: W.scrollX, oy: W.scrollY, tx, ty, depth: 0 };
	}

	// Stale tags from an earlier run on this document would map snapshot nodes to the wrong index.
	try {
		const stale = D.querySelectorAll("[data-fh-i]");
		for (let k = 0; k < stale.length; k++)
			stale[k].removeAttribute("data-fh-i");
	} catch (_e) {
		// Ignore.
	}

	const roots: number[] = [];
	const rootSelectors: string[] = [];
	const rootBackgrounds: string[] = [];
	if (o.roots && o.roots.length) {
		for (let s = 0; s < o.roots.length; s++) {
			const sel = o.roots[s];
			let list: any[];
			try {
				list = o.selectorAll
					? Array.from(D.querySelectorAll(sel))
					: [D.querySelector(sel)].filter(Boolean);
			} catch (_e) {
				return JSON.stringify({
					v: 1,
					error: { code: "SELECTOR_INVALID", selector: sel },
				});
			}
			if (!list.length)
				return JSON.stringify({
					v: 1,
					error: { code: "SELECTOR_NOT_FOUND", selector: sel },
				});
			counts.rootMatches = (counts.rootMatches || 0) + list.length;
			let visible = 0;
			let nested = 0;
			for (let q = 0; q < list.length; q++) {
				const el = list[q];
				if (roots.length >= o.maxRoots) {
					for (let r = q; r < list.length; r++)
						if (!emitted.has(list[r])) counts.rootsCapped++;
					break;
				}
				// Inside an earlier root (or the same element twice): already in that frame.
				if (emitted.has(el)) {
					nested++;
					continue;
				}
				const before = nodes.length;
				visitElement(el, -1, ancestorCtx(el));
				if (nodes.length > before && nodes[before].p === -1) {
					visible++;
					roots.push(before);
					rootSelectors.push(sel);
					rootBackgrounds.push(firstOpaqueAncestorBg(el));
				}
			}
			if (!visible && !nested && roots.length < o.maxRoots)
				return JSON.stringify({
					v: 1,
					error: { code: "SELECTOR_HIDDEN", selector: sel },
				});
		}
	} else {
		visitElement(ROOT, -1, {
			ox: W.scrollX,
			oy: W.scrollY,
			tx: 0,
			ty: 0,
			depth: 0,
		});
		if (nodes.length) roots.push(0);
	}

	for (let k = 0; k < tagged.length; k += 2) {
		try {
			tagged[k].setAttribute("data-fh-i", String(tagged[k + 1]));
		} catch (_e) {
			// Ignore.
		}
	}

	const htmlCs = gcs(ROOT);
	const canvas: any = { bg: htmlCs.backgroundColor, from: "html" };
	if (htmlCs.backgroundImage && htmlCs.backgroundImage !== "none")
		canvas.bgi = htmlCs.backgroundImage;
	const transparent = (v: string) =>
		!v || v === "rgba(0, 0, 0, 0)" || v === "transparent";
	if (transparent(canvas.bg) && !canvas.bgi) {
		if (BODY) {
			const bcs = gcs(BODY);
			canvas.bg = bcs.backgroundColor;
			if (bcs.backgroundImage && bcs.backgroundImage !== "none")
				canvas.bgi = bcs.backgroundImage;
			canvas.from = transparent(canvas.bg) && !canvas.bgi ? "none" : "body";
		} else canvas.from = "none";
	}

	const palette: any = { root: [], scopes: [] };
	try {
		for (let k = 0; k < htmlCs.length && palette.root.length < 3000; k++) {
			const name = htmlCs[k];
			if (name.indexOf("--") !== 0) continue;
			const value = String(htmlCs.getPropertyValue(name)).trim().slice(0, 200);
			palette.root.push([name, value]);
			bytes += name.length + value.length + 8;
		}
	} catch (_e) {
		// Ignore.
	}
	const rootFontPx = pf(htmlCs.fontSize) || 16;

	// Element → raw index, for scopes and the matcher (inline nodes included).
	const indexOfEl = new Map<any, number>();
	for (let k = 0; k < tagged.length; k += 2)
		indexOfEl.set(tagged[k], tagged[k + 1]);

	/**
	 * Scoped palettes (spec §5.3.4): elements a same-origin (or extraSheets) rule or an inline style
	 * gives custom properties, ≤ 200. Each records the entries whose value differs from its
	 * parent's; `up` links the enclosing scope. Every node then gets `ps`, its nearest scope.
	 */
	try {
		const scopeNames = new Map<any, Set<string>>();
		const addScope = (el: any, names: string[]) => {
			if (!el || el === ROOT || el.nodeType !== 1) return;
			let set = scopeNames.get(el);
			if (!set) {
				if (scopeNames.size >= 200) return;
				set = new Set();
				scopeNames.set(el, set);
			}
			for (let q = 0; q < names.length && set.size < 200; q++)
				set.add(names[q] as string);
		};
		const lists: any[] = [];
		for (let k = 0; k < D.styleSheets.length; k++) {
			try {
				if (D.styleSheets[k].cssRules) lists.push(D.styleSheets[k].cssRules);
			} catch (_e) {
				// Cross-origin.
			}
		}
		for (let k = 0; k < (o.extraSheets || []).length; k++) {
			try {
				const sheet = new W.CSSStyleSheet();
				sheet.replaceSync(String(o.extraSheets[k].text || ""));
				lists.push(sheet.cssRules);
			} catch (_e) {
				// Ignore.
			}
		}
		const declaring: Array<[string, string[]]> = [];
		fhWalkRules(
			lists,
			{
				rule: (style: any, sel: string) => {
					const names: string[] = [];
					for (let q = 0; q < style.length && names.length < 50; q++) {
						const nm = String(style[q]);
						if (nm.indexOf("--") === 0) names.push(nm);
					}
					if (names.length && declaring.length < 2000)
						declaring.push([sel, names]);
				},
				layer: () => undefined,
			},
			25000,
		);
		for (let k = 0; k < declaring.length && scopeNames.size < 200; k++) {
			const [sel, names] = declaring[k] as [string, string[]];
			let els: any;
			try {
				els = D.querySelectorAll(sel);
			} catch (_e) {
				continue;
			}
			for (let q = 0; q < els.length && scopeNames.size < 200; q++)
				addScope(els[q], names);
		}
		const inlined = D.querySelectorAll('[style*="--"]');
		for (let k = 0; k < inlined.length && scopeNames.size < 200; k++) {
			const st = inlined[k].style;
			const names: string[] = [];
			for (let q = 0; st && q < st.length && names.length < 50; q++) {
				const nm = String(st[q]);
				if (nm.indexOf("--") === 0) names.push(nm);
			}
			if (names.length) addScope(inlined[k], names);
		}
		const kept: any[] = [];
		const scopeOf = new Map<any, number>();
		const ordered = Array.from(scopeNames.keys()).sort((a: any, b: any) =>
			a === b ? 0 : a.compareDocumentPosition(b) & 4 ? -1 : 1,
		);
		for (let k = 0; k < ordered.length; k++) {
			const el = ordered[k];
			const parent = el.parentElement;
			const cs = gcs(el);
			const pcs = parent ? gcs(parent) : htmlCs;
			const vars: Array<[string, string]> = [];
			scopeNames.get(el)?.forEach((name: string) => {
				const v = String(cs.getPropertyValue(name)).trim().slice(0, 200);
				const pv = String(pcs.getPropertyValue(name)).trim();
				if (v !== pv) vars.push([name, v]);
			});
			if (!vars.length) continue;
			scopeOf.set(el, kept.length);
			const entry: any = {
				node: indexOfEl.has(el) ? indexOfEl.get(el) : -1,
				vars,
			};
			kept.push(entry);
			bytes += JSON.stringify(vars).length + 20;
		}
		// Nearest scope ancestor-or-self, memoized along the walk up.
		const nearest = new Map<any, number>();
		const near = (start: any): number => {
			const chain: any[] = [];
			let e = start;
			let found = -1;
			for (let guard = 0; e && guard < 200; guard++) {
				if (nearest.has(e)) {
					found = nearest.get(e) as number;
					break;
				}
				if (scopeOf.has(e)) {
					found = scopeOf.get(e) as number;
					chain.push(e);
					break;
				}
				chain.push(e);
				e = e.parentElement || (e.parentNode && e.parentNode.host) || null;
			}
			for (let q = 0; q < chain.length; q++) nearest.set(chain[q], found);
			return found;
		};
		scopeOf.forEach((idx: number, el: any) => {
			const parent =
				el.parentElement || (el.parentNode && el.parentNode.host) || null;
			const up = parent ? near(parent) : -1;
			if (up >= 0) kept[idx].up = up;
		});
		if (kept.length) {
			palette.scopes = kept;
			indexOfEl.forEach((i: number, el: any) => {
				const s = near(el);
				if (s >= 0 && nodes[i]) nodes[i].ps = s;
			});
			for (let k = 0; k < nodes.length; k++) {
				const n = nodes[k];
				if (
					n.k === "text" &&
					n.ps === undefined &&
					n.p >= 0 &&
					nodes[n.p] &&
					nodes[n.p].ps !== undefined
				)
					n.ps = nodes[n.p].ps;
			}
		}
	} catch (_e) {
		// Scopes are a weak hint; the capture never fails for them.
	}

	// The var() matcher fallback (spec §5.3.4), only when the driver asks (no CSS domain).
	if (o.pageMatcher) {
		try {
			const ELEMENT_PROPS: Record<string, string> = {};
			for (let k = 0; k < ELK.length; k++) {
				const e = ELK[k] as [string, string, string | null];
				ELEMENT_PROPS[e[0]] = e[1];
			}
			const RUN_PROPS: Record<string, string> = {};
			for (let k = 0; k < RUNK.length; k++) {
				const e = RUNK[k] as [string, string];
				RUN_PROPS[e[0]] = e[1];
			}
			const owners = new Set<number>();
			for (let k = 0; k < nodes.length; k++) {
				const runs = nodes[k].text ? nodes[k].text.runs : null;
				for (let q = 0; runs && q < runs.length; q++) owners.add(runs[q][3]);
			}
			const nz = (v: string | undefined) =>
				!!v && v !== "0px" && v !== "normal" && v !== "0";
			const wanted = (n: any): Array<[string, string]> => {
				const sty = styles[n.s] || {};
				const out: Array<[string, string]> = [];
				const push = (key: string) => {
					const prop = ELEMENT_PROPS[key] || RUN_PROPS[key];
					if (prop) out.push([key, prop]);
				};
				if (sty.bg && sty.bg !== "rgba(0, 0, 0, 0)" && sty.bg !== "transparent")
					push("bg");
				const sk = ["t", "r", "b", "l"];
				for (let q = 0; q < 4; q++) {
					const side = sk[q];
					if (nz(sty[`b${side}w`])) {
						push(`b${side}c`);
						push(`b${side}w`);
					}
					if (nz(sty[`p${side}`])) push(`p${side}`);
				}
				if (nz(sty.rg)) push("rg");
				if (nz(sty.cg)) push("cg");
				const ck = ["rtl", "rtr", "rbr", "rbl"];
				for (let q = 0; q < 4; q++)
					if (nz(sty[ck[q] as string])) push(ck[q] as string);
				if (sty.sh) push("sh");
				if (sty.ols && sty.ols !== "none") push("olc");
				if (owners.has(n.i)) {
					const tk = ["c", "tfc", "fz", "lh", "ls", "ff", "fwt"];
					for (let q = 0; q < tk.length; q++) push(tk[q] as string);
				}
				return out;
			};
			const allProps: string[] = [];
			const seenProp = new Set<string>();
			for (const key of [
				"bg",
				"btc",
				"brc",
				"bbc",
				"blc",
				"btw",
				"brw",
				"bbw",
				"blw",
				"pt",
				"pr",
				"pb",
				"pl",
				"rg",
				"cg",
				"rtl",
				"rtr",
				"rbr",
				"rbl",
				"sh",
				"olc",
				"c",
				"tfc",
				"fz",
				"lh",
				"ls",
				"ff",
				"fwt",
			]) {
				const prop = ELEMENT_PROPS[key] || RUN_PROPS[key];
				if (prop && !seenProp.has(prop)) {
					seenProp.add(prop);
					allProps.push(prop);
				}
			}
			const matcher = fhVarMatcher({
				extraSheets: o.extraSheets || [],
				props: allProps,
				maxMatches: 2000000,
				maxMs: 1500,
				maxRules: 25000,
			});
			indexOfEl.forEach((i: number, el: any) => {
				const n = nodes[i];
				if (!n || n.k === "text") return;
				const want = wanted(n);
				if (!want.length) return;
				const refs = matcher.refsFor(el, want);
				if (refs) {
					n.vr = refs;
					bytes += JSON.stringify(refs).length;
				}
			});
			if (matcher.stats.partial) warn("VAR_ATTRIBUTION_PARTIAL");
		} catch (_e) {
			warn("VAR_ATTRIBUTION_PARTIAL");
		}
	}

	const overlaysHidden: string[] = [];
	try {
		const hidden = D.querySelectorAll('[data-fh-hidden="overlay"]');
		for (let k = 0; k < hidden.length && k < 20; k++)
			overlaysHidden.push(fhLabel(hidden[k]));
	} catch (_e) {
		// Ignore.
	}
	let scrollContainer: any;
	try {
		const sc = ROOT.getAttribute("data-fh-sc");
		if (sc) scrollContainer = JSON.parse(sc);
	} catch (_e) {
		scrollContainer = undefined;
	}

	counts.nodes = nodes.length;
	counts.msElapsed = Date.now() - t0;
	const out: any = {
		v: 1,
		url: String(W.location.href),
		title: String(D.title || "").slice(0, 300),
		lang: String(ROOT.lang || ""),
		viewport: { w: vw, h: vh, dpr: W.devicePixelRatio || 1 },
		doc: { w: docW, h: docH },
		canvas,
		roots,
		nodes,
		styles,
		runStyles,
		svgs,
		images,
		palette,
		rootFontPx,
		truncatedAt,
		overlaysHidden,
		counts,
		warnings,
		pseudoStyles,
		opacityHidden,
	};
	if (o.roots && o.roots.length) {
		out.rootSelectors = rootSelectors;
		out.rootBackgrounds = rootBackgrounds;
	}
	if (scrollContainer) out.scrollContainer = scrollContainer;
	return JSON.stringify(out);
}

// =============================================================================================
// Builders (server side). Never referenced from page code.
// =============================================================================================

const SVG_HELPERS: readonly PageFn[] = [
	fhLabel as PageFn,
	fhSanitizeSvgTree as PageFn,
	fhSerializeSvg as PageFn,
];

export function GUARD_SOURCE(ports: number[], mode: ImportMode): string {
	return assembleSource(guardMain as PageFn, [], { ports, mode });
}

export interface PrepareSourceBuilder {
	(o: PrepareOptions): string;
	/** Lazy images to eager before the scroll pass (§4.4.6). */
	eager(): string;
	/** Inner scroll container detection / expansion, before the scroll pass (§5.2 step 5). */
	scrollContainer(expand: boolean): string;
}

export const PREPARE_SOURCE: PrepareSourceBuilder = Object.assign(
	(o: PrepareOptions) =>
		assembleSource(prepareMain as PageFn, [fhLabel as PageFn], o),
	{
		eager: () => assembleSource(eagerMain as PageFn, [], null),
		scrollContainer: (expand: boolean) =>
			assembleSource(scrollContainerMain as PageFn, [fhLabel as PageFn], {
				expand,
			}),
	},
);

const HINT_HELPERS: readonly PageFn[] = [
	fhSplitTop as PageFn,
	fhVarOf as PageFn,
	fhSpecificity as PageFn,
	fhRightmostKeys as PageFn,
	fhWalkRules as PageFn,
	fhVarMatcher as PageFn,
];

export function COLLECTOR_SOURCE(o: CollectorOptions): string {
	return assembleSource(
		collectMain as PageFn,
		[collapseWhitespace as PageFn, ...SVG_HELPERS, ...HINT_HELPERS],
		{ ...o, styleKeys: STYLE_KEYS },
	);
}

export function SCROLL_SOURCE(y: number): string {
	return assembleSource(scrollMain as PageFn, [], { y });
}

export function WAIT_PROBE_SOURCE(): string {
	return assembleSource(waitProbeMain as PageFn, [], null);
}

export function BOT_CHECK_SOURCE(): string {
	return assembleSource(botCheckMain as PageFn, [], null);
}

export function SELECTOR_PROBE_SOURCE(selector: string): string {
	return assembleSource(selectorProbeMain as PageFn, [], { selector });
}

export function ELEMENT_RECT_SOURCE(selector: string): string {
	return assembleSource(elementRectMain as PageFn, [], { selector });
}

export function FOCUS_SOURCE(selector: string): string {
	return assembleSource(focusMain as PageFn, [], { selector });
}

export function READY_STATE_SOURCE(): string {
	return assembleSource(readyStateMain as PageFn, [], null);
}

export function PAGE_INFO_SOURCE(): string {
	return assembleSource(pageInfoMain as PageFn, [], null);
}

export function VAR_RESOLVE_SOURCE(pairs: Array<[number, string]>): string {
	return assembleSource(varResolveMain as PageFn, [], { pairs });
}

export function SVG_TEXT_SOURCE(
	text: string,
	w: number,
	h: number,
	maxChars: number,
): string {
	return assembleSource(svgTextMain as PageFn, [fhSanitizeSvgTree as PageFn], {
		text,
		w,
		h,
		maxChars,
	});
}

export function TRANSCODE_SOURCE(
	b64: string,
	mime: string,
	maxDim: number,
	/** Rendered size, for SVGs without an intrinsic size. */
	hint?: { w: number; h: number },
): string {
	return assembleSource(transcodeMain as PageFn, [], {
		b64,
		mime,
		maxDim,
		...(hint ? { w: hint.w, h: hint.h } : {}),
	});
}

export function BLOB_SOURCE(url: string, maxBytes: number): string {
	return assembleSource(blobMain as PageFn, [], { url, maxBytes });
}

/** Test-only: every page function and helper, to check they are self-contained declarations. */
export const PAGE_FUNCTIONS_FOR_TESTS: ReadonlyArray<{
	name: string;
	fn: PageFn;
	async: boolean;
	helper: boolean;
}> = [
	{
		name: "collapseWhitespace",
		fn: collapseWhitespace as PageFn,
		async: false,
		helper: true,
	},
	{ name: "fhLabel", fn: fhLabel as PageFn, async: false, helper: true },
	{
		name: "fhSanitizeSvgTree",
		fn: fhSanitizeSvgTree as PageFn,
		async: false,
		helper: true,
	},
	{
		name: "fhSerializeSvg",
		fn: fhSerializeSvg as PageFn,
		async: false,
		helper: true,
	},
	{ name: "fhSplitTop", fn: fhSplitTop as PageFn, async: false, helper: true },
	{ name: "fhVarOf", fn: fhVarOf as PageFn, async: false, helper: true },
	{
		name: "fhSpecificity",
		fn: fhSpecificity as PageFn,
		async: false,
		helper: true,
	},
	{
		name: "fhRightmostKeys",
		fn: fhRightmostKeys as PageFn,
		async: false,
		helper: true,
	},
	{
		name: "fhWalkRules",
		fn: fhWalkRules as PageFn,
		async: false,
		helper: true,
	},
	{
		name: "fhVarMatcher",
		fn: fhVarMatcher as PageFn,
		async: false,
		helper: true,
	},
	{ name: "guardMain", fn: guardMain as PageFn, async: false, helper: false },
	{
		name: "prepareMain",
		fn: prepareMain as PageFn,
		async: false,
		helper: false,
	},
	{ name: "eagerMain", fn: eagerMain as PageFn, async: false, helper: false },
	{
		name: "scrollContainerMain",
		fn: scrollContainerMain as PageFn,
		async: false,
		helper: false,
	},
	{ name: "scrollMain", fn: scrollMain as PageFn, async: false, helper: false },
	{
		name: "waitProbeMain",
		fn: waitProbeMain as PageFn,
		async: false,
		helper: false,
	},
	{
		name: "botCheckMain",
		fn: botCheckMain as PageFn,
		async: false,
		helper: false,
	},
	{
		name: "selectorProbeMain",
		fn: selectorProbeMain as PageFn,
		async: false,
		helper: false,
	},
	{
		name: "elementRectMain",
		fn: elementRectMain as PageFn,
		async: false,
		helper: false,
	},
	{ name: "focusMain", fn: focusMain as PageFn, async: false, helper: false },
	{
		name: "readyStateMain",
		fn: readyStateMain as PageFn,
		async: false,
		helper: false,
	},
	{
		name: "pageInfoMain",
		fn: pageInfoMain as PageFn,
		async: false,
		helper: false,
	},
	{
		name: "varResolveMain",
		fn: varResolveMain as PageFn,
		async: false,
		helper: false,
	},
	{
		name: "svgTextMain",
		fn: svgTextMain as PageFn,
		async: false,
		helper: false,
	},
	{
		name: "collectMain",
		fn: collectMain as PageFn,
		async: false,
		helper: false,
	},
	{
		name: "transcodeMain",
		fn: transcodeMain as PageFn,
		async: true,
		helper: false,
	},
	{ name: "blobMain", fn: blobMain as PageFn, async: true, helper: false },
];
