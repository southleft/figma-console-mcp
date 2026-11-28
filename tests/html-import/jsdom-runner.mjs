/**
 * Child-process page runner for the in-page source tests (not a test file).
 *
 * jsdom 29 pulls in ESM-only dependencies that this repo's CommonJS jest setup can't load, so the
 * tests assemble sources in jest and run them here, in plain Node, against a jsdom stand-in page.
 * jsdom has no layout: boxes come from `data-r="x y w h"` (default 0 0 100 20), elements whose
 * computed display is none have no boxes, and a Range over a text node reports its parent's box.
 *
 * stdin: { tasks: [{ name, html, url?, innerWidth?, innerHeight?, steps: [{ kind, code }] }] }
 *   kind "run"      → window.eval(code) in the page's own realm (the main world)
 *   kind "isolated" → a fresh vm realm sharing the page's DOM (Chrome's isolated world stand-in)
 *   kind "eval"     → window.eval(code), for setup and inspection
 * stdout: { results: { [name]: [{ ok, value } | { ok: false, name, message }] } }
 * Promises returned by a step are awaited.
 */
import * as vm from "node:vm";
import { JSDOM, VirtualConsole } from "jsdom";

class FakeDomMatrix {
	constructor(init) {
		this.a = 1;
		this.b = 0;
		this.c = 0;
		this.d = 1;
		this.e = 0;
		this.f = 0;
		this.is2D = true;
		if (!init || init === "none") return;
		const s = String(init).trim();
		let m = /^matrix\(([^)]*)\)$/.exec(s);
		if (m) {
			[this.a, this.b, this.c, this.d, this.e, this.f] = m[1]
				.split(",")
				.map((x) => Number.parseFloat(x));
			return;
		}
		m = /^translate\(([^,)]*)(?:,([^)]*))?\)$/.exec(s);
		if (m) {
			this.e = Number.parseFloat(m[1]) || 0;
			this.f = Number.parseFloat(m[2] ?? "0") || 0;
			return;
		}
		m = /^rotate\(([^)]*)deg\)$/.exec(s);
		if (m) {
			const rad = ((Number.parseFloat(m[1]) || 0) * Math.PI) / 180;
			this.a = Math.cos(rad);
			this.b = Math.sin(rad);
			this.c = -Math.sin(rad);
			this.d = Math.cos(rad);
			return;
		}
		if (/3d|perspective/.test(s)) this.is2D = false;
	}
	multiply(o) {
		const out = new FakeDomMatrix();
		out.a = this.a * o.a + this.c * o.b;
		out.b = this.b * o.a + this.d * o.b;
		out.c = this.a * o.c + this.c * o.d;
		out.d = this.b * o.c + this.d * o.d;
		out.e = this.a * o.e + this.c * o.f + this.e;
		out.f = this.b * o.e + this.d * o.f + this.f;
		out.is2D = this.is2D && o.is2D;
		return out;
	}
	translate(x = 0, y = 0) {
		const t = new FakeDomMatrix();
		t.e = x;
		t.f = y;
		return this.multiply(t);
	}
	rotate(deg = 0) {
		return this.multiply(new FakeDomMatrix(`rotate(${deg}deg)`));
	}
	rotateAxisAngle() {
		const m = new FakeDomMatrix();
		m.is2D = false;
		return this.multiply(m);
	}
	scale(sx = 1, sy = sx) {
		const s = new FakeDomMatrix();
		s.a = sx;
		s.d = sy;
		return this.multiply(s);
	}
	toFloat64Array() {
		return new Float64Array([
			this.a,
			this.b,
			0,
			0,
			this.c,
			this.d,
			0,
			0,
			0,
			0,
			1,
			0,
			this.e,
			this.f,
			0,
			1,
		]);
	}
}

function domRect(r) {
	return {
		x: r.x,
		y: r.y,
		left: r.x,
		top: r.y,
		width: r.width,
		height: r.height,
		right: r.x + r.width,
		bottom: r.y + r.height,
	};
}

function createPage(task) {
	const virtualConsole = new VirtualConsole();
	virtualConsole.on("jsdomError", () => {});
	const dom = new JSDOM(task.html, {
		runScripts: "outside-only",
		pretendToBeVisual: true,
		url: task.url ?? "https://html-import.invalid/",
		virtualConsole,
	});
	const w = dom.window;
	Object.defineProperty(w, "innerWidth", {
		value: task.innerWidth ?? 1024,
		configurable: true,
	});
	Object.defineProperty(w, "innerHeight", {
		value: task.innerHeight ?? 768,
		configurable: true,
	});
	let scrollY = 0;
	Object.defineProperty(w, "scrollY", {
		get: () => scrollY,
		configurable: true,
	});
	Object.defineProperty(w, "scrollX", { get: () => 0, configurable: true });
	w.scrollTo = (a, b) => {
		scrollY = typeof a === "object" ? Number(a.top) || 0 : Number(b) || 0;
	};
	w.Element.prototype.scrollIntoView = () => {};
	const rectOf = (el) => {
		const attr = el.getAttribute?.("data-r");
		if (attr) {
			const [x, y, width, height] = String(attr).split(/\s+/).map(Number);
			return { x, y, width, height };
		}
		return { x: 0, y: 0, width: 100, height: 20 };
	};
	w.Element.prototype.getBoundingClientRect = function () {
		if (w.getComputedStyle(this).display === "none")
			return domRect({ x: 0, y: 0, width: 0, height: 0 });
		const r = rectOf(this);
		return domRect({ ...r, y: r.y - scrollY });
	};
	w.Element.prototype.getClientRects = function () {
		for (let e = this; e; e = e.parentElement)
			if (w.getComputedStyle(e).display === "none") return [];
		return [this.getBoundingClientRect()];
	};
	w.Range.prototype.getClientRects = function () {
		const node = this.startContainer;
		const host = node?.nodeType === 3 ? node.parentElement : node;
		if (!host) return [];
		const text =
			node?.nodeType === 3 ? String(node.data) : String(host.textContent);
		if (!/\S/.test(text)) return [];
		return host.getClientRects();
	};
	w.Range.prototype.getBoundingClientRect = function () {
		return (
			this.getClientRects()[0] ?? domRect({ x: 0, y: 0, width: 0, height: 0 })
		);
	};
	w.DOMMatrix = FakeDomMatrix;
	return w;
}

function isolatedContext(w) {
	return vm.createContext({
		window: w,
		document: w.document,
		getComputedStyle: (el, pseudo) => w.getComputedStyle(el, pseudo),
		XMLSerializer: w.XMLSerializer,
		DOMParser: w.DOMParser,
		DOMMatrix: w.DOMMatrix,
		DOMException: w.DOMException,
		URL: w.URL,
	});
}

async function runTask(task) {
	const out = [];
	let w;
	try {
		w = createPage(task);
	} catch (e) {
		return [
			{ ok: false, name: e?.name ?? "Error", message: String(e?.message ?? e) },
		];
	}
	let ctx = null;
	for (const step of task.steps) {
		try {
			let value;
			if (step.kind === "isolated") {
				ctx ??= isolatedContext(w);
				value = vm.runInContext(step.code, ctx);
			} else {
				value = w.eval(step.code);
			}
			if (value && typeof value.then === "function") value = await value;
			out.push({
				ok: true,
				value: value === undefined ? null : JSON.parse(JSON.stringify(value)),
			});
		} catch (e) {
			out.push({
				ok: false,
				name: String(e?.name ?? "Error"),
				message: String(e?.message ?? e),
			});
		}
	}
	w.close();
	return out;
}

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
const { tasks } = JSON.parse(input);
const results = {};
for (const task of tasks) results[task.name] = await runTask(task);
process.stdout.write(JSON.stringify({ results }));
