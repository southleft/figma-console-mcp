/**
 * In-page sources (html.md §5): how they are assembled, the static rules they must keep, and their
 * behavior in jsdom stand-in pages (layout comes from data-r attributes; see jsdom-runner.mjs).
 * All page scenarios run in one child process (beforeAll); each test reads its scenario's results.
 */
import * as vm from "node:vm";
import {
	BLOB_SOURCE,
	BOT_CHECK_SOURCE,
	COLLECTOR_SOURCE,
	collapseWhitespace,
	ELEMENT_RECT_SOURCE,
	FOCUS_SOURCE,
	GUARD_SOURCE,
	PAGE_FUNCTIONS_FOR_TESTS,
	PAGE_INFO_SOURCE,
	PREPARE_SOURCE,
	READY_STATE_SOURCE,
	SCROLL_SOURCE,
	SELECTOR_PROBE_SOURCE,
	SVG_TEXT_SOURCE,
	TRANSCODE_SOURCE,
	VAR_RESOLVE_SOURCE,
	WAIT_PROBE_SOURCE,
} from "../../src/core/html-import/collector";
import { STYLE_KEYS } from "../../src/core/html-import/style-keys";
import { collapseWhitespace as collapseFromText } from "../../src/core/html-import/text";
import type {
	CollectorOptions,
	PrepareOptions,
	RawCapture,
} from "../../src/core/html-import/types";
import {
	evaluate,
	isolated,
	ok,
	type PageTask,
	run,
	runPages,
	type StepResult,
} from "./jsdom-page";

// biome-ignore lint/suspicious/noExplicitAny: page results are untyped JSON.
type Any = any;

function collectorOpts(over: Partial<CollectorOptions> = {}): CollectorOptions {
	return {
		roots: null,
		selectorAll: false,
		maxRoots: 40,
		maxElements: 30_000,
		maxBytes: 32 * 1024 * 1024,
		maxMs: 20_000,
		rasterizeUnsupported: true,
		imageMode: "embed",
		javascript: true,
		svgMaxBytes: 300 * 1024,
		svgTotalMaxBytes: 8 * 1024 * 1024,
		svgMaxCount: 600,
		rasterMaxCount: 30,
		imageMaxBytes: 8 * 1024 * 1024,
		pageMatcher: false,
		extraSheets: [],
		...over,
	};
}

function prepareOpts(over: Partial<PrepareOptions> = {}): PrepareOptions {
	return {
		freeze: true,
		exclude: [],
		hideOverlays: true,
		roots: null,
		measureHtml: false,
		maxTransformed: 2000,
		...over,
	};
}

const collector = (over: Partial<CollectorOptions> = {}) =>
	run(COLLECTOR_SOURCE(collectorOpts(over)));
const prepare = (over: Partial<PrepareOptions> = {}) =>
	run(PREPARE_SOURCE(prepareOpts(over)));

/** Every assembled source, with whether it may be asynchronous. */
function allSources(): Array<{ name: string; source: string; async: boolean }> {
	return [
		{ name: "GUARD", source: GUARD_SOURCE([9223], "cloud"), async: false },
		{ name: "PREPARE", source: PREPARE_SOURCE(prepareOpts()), async: false },
		{ name: "PREPARE.eager", source: PREPARE_SOURCE.eager(), async: false },
		{
			name: "PREPARE.scrollContainer",
			source: PREPARE_SOURCE.scrollContainer(true),
			async: false,
		},
		{
			name: "COLLECTOR",
			source: COLLECTOR_SOURCE(collectorOpts()),
			async: false,
		},
		{ name: "SCROLL", source: SCROLL_SOURCE(100), async: false },
		{ name: "WAIT_PROBE", source: WAIT_PROBE_SOURCE(), async: false },
		{ name: "BOT_CHECK", source: BOT_CHECK_SOURCE(), async: false },
		{
			name: "SELECTOR_PROBE",
			source: SELECTOR_PROBE_SOURCE(".a"),
			async: false,
		},
		{ name: "ELEMENT_RECT", source: ELEMENT_RECT_SOURCE(".a"), async: false },
		{ name: "FOCUS", source: FOCUS_SOURCE(".a"), async: false },
		{ name: "READY_STATE", source: READY_STATE_SOURCE(), async: false },
		{ name: "PAGE_INFO", source: PAGE_INFO_SOURCE(), async: false },
		{
			name: "VAR_RESOLVE",
			source: VAR_RESOLVE_SOURCE([[1, "--a"]]),
			async: false,
		},
		{
			name: "SVG_TEXT",
			source: SVG_TEXT_SOURCE("<svg/>", 10, 10, 1000),
			async: false,
		},
		{
			name: "TRANSCODE",
			source: TRANSCODE_SOURCE("AAAA", "image/webp", 4096),
			async: true,
		},
		{ name: "BLOB", source: BLOB_SOURCE("blob:x", 100), async: true },
	];
}

/** The args literal of an assembled source, decoded. */
function argsOf(source: string): Any {
	const m = /JSON\.parse\(("(?:[^"\\]|\\.)*")\)\);\n\}\)\(\)$/.exec(source);
	if (!m) throw new Error("no args literal");
	return JSON.parse(JSON.parse(m[1] as string));
}

// ----------------------------------------------------------------------------------------------
// Page scenarios (run once, in a child process)
// ----------------------------------------------------------------------------------------------

/** jsdom doesn't compute SVG presentation values; elements declare them in data-cs JSON. */
const DECLARED_STYLE_STUB = `
	(() => {
		const real = window.getComputedStyle.bind(window);
		window.getComputedStyle = (el, pseudo) => {
			const cs = real(el, pseudo);
			const declared = JSON.parse((el.getAttribute && el.getAttribute("data-cs")) || "{}");
			const color = declared.color ?? cs.color ?? "rgb(10, 20, 30)";
			return new Proxy(cs, {
				get(target, prop) {
					if (prop === "getPropertyValue") return (p) => (p in declared ? declared[p] : p === "color" ? color : target.getPropertyValue(p));
					if (prop === "color") return color;
					const v = Reflect.get(target, prop);
					return typeof v === "function" ? v.bind(target) : v;
				},
			});
		};
	})()`;

const GUARD_FAKES = `
	(() => {
		class FakeSocket { constructor(url) { this.url = url; } }
		FakeSocket.CONNECTING = 0; FakeSocket.OPEN = 1;
		window.WebSocket = FakeSocket;
		window.EventSource = class FakeEventSource { constructor(url) { this.url = url; } };
		window.SharedWorker = class {};
		Object.defineProperty(window.navigator, "serviceWorker", { value: { register: () => Promise.resolve("registered") }, configurable: true });
	})()`;

const raw = (r: StepResult | undefined): RawCapture =>
	JSON.parse(ok(r)) as RawCapture;
const node = (cap: RawCapture, id: string): Any =>
	cap.nodes.find((n) => n.a?.id === id);

const TASKS: PageTask[] = [
	{
		name: "runs",
		html: `<body><p id="p" data-r="0 0 400 40">Hello <strong>bold</strong> and <a href="https://example.com/x?q=1">a link</a>.</p></body>`,
		steps: [collector()],
	},
	{
		name: "tagging",
		html: `<body><div id="a"><span id="stale" data-fh-i="99" style="display:none">x</span><p>t</p></div></body>`,
		steps: [
			collector(),
			evaluate(
				`[...document.querySelectorAll("[data-fh-i]")].map((e) => [e.localName, Number(e.getAttribute("data-fh-i"))])`,
			),
			evaluate(`document.getElementById("stale").hasAttribute("data-fh-i")`),
		],
	},
	{
		name: "hidden",
		html: `<body>
			<div id="none" style="display:none">gone</div>
			<div id="op" style="opacity:0" data-r="0 0 800 400">faded</div>
			<div style="position:absolute;overflow:hidden" data-r="0 0 0 0">sr only</div>
			<p id="inl">Visible <span style="opacity:0">ghost</span>text</p>
			<div data-r="-500 0 100 20">off-screen</div>
			<div id="vis" style="visibility:hidden"><span style="visibility:visible">shown</span></div>
			<div data-fh-hidden="exclude">excluded</div>
		</body>`,
		steps: [collector()],
	},
	{
		name: "anonymous",
		html: `<body><div id="c">Intro <b>bold</b><p>Para</p>Tail</div></body>`,
		steps: [collector()],
	},
	{
		name: "lists",
		html: `<body><ol start="3" reversed><li>One</li><li>Two</li></ol><ul><li>A <span style="background-color: rgb(255, 0, 0)">b</span></li></ul></body>`,
		steps: [collector()],
	},
	{
		name: "controls",
		html: `<body>
			<input id="email" type="email" placeholder="you@example.com">
			<input id="pw" type="password" value="hunter2">
			<select id="s"><option>One</option><option selected>Two</option></select>
			<input id="sub" type="submit">
		</body>`,
		steps: [collector()],
	},
	{
		name: "rasters",
		html: `<body>
			<div id="f" style="filter: grayscale(1)">a</div>
			<div id="b" style="filter: blur(2px)">b</div>
			<object id="o" data="x"></object>
			<div data-fh-3d="3d" id="t">3d</div>
		</body>`,
		steps: [
			collector({ rasterMaxCount: 2 }),
			collector({ rasterizeUnsupported: false }),
		],
	},
	{
		name: "shadow",
		html: `<body><my-el id="h"><span slot="t">Slotted</span></my-el><x-closed id="c" style="display:block"></x-closed></body>`,
		steps: [
			evaluate(
				`document.getElementById("h").attachShadow({ mode: "open" }).innerHTML = '<div class="wrap"><b><slot name="t"></slot></b></div>'`,
			),
			collector(),
		],
	},
	{
		name: "translate",
		html: `<body><div id="t" data-fh-tr="30 10" data-r="130 110 50 50"><p id="k" data-r="135 115 20 10">k</p></div></body>`,
		steps: [collector()],
	},
	{
		name: "budget",
		html: `<body><section id="s">${Array.from({ length: 30 }, (_, i) => `<div>item ${i}</div>`).join("")}</section></body>`,
		steps: [collector({ maxElements: 10 })],
	},
	{
		name: "selectors",
		html: `<body style="background-color: rgb(1, 2, 3)"><div class="card">A</div><div class="card">B</div><div class="hidden" style="display:none">x</div></body>`,
		steps: [
			collector({ roots: [".card"] }),
			collector({ roots: [".card"], selectorAll: true }),
			collector({ roots: [".card"], selectorAll: true, maxRoots: 1 }),
			collector({ roots: ["["] }),
			collector({ roots: [".nope"] }),
			collector({ roots: [".hidden"] }),
			// A selector whose only match sits inside an earlier root is already in that frame.
			collector({ roots: ["body", ".card"] }),
			// Hidden and nested matches are not "capped".
			collector({ roots: [".card, .hidden"], selectorAll: true }),
		],
	},
	{
		name: "canvas-bg",
		html: `<html><body style="background-color: rgb(9, 9, 9)"><p>x</p></body></html>`,
		steps: [collector()],
	},
	{
		name: "images",
		html: `<body>
			<img src="https://cdn.example.com/a.png"><img src="https://cdn.example.com/a.png">
			<img src="https://cdn.example.com/logo.svg">
			<div style="background-image: url(https://cdn.example.com/bg.jpg)">x</div>
		</body>`,
		steps: [collector()],
	},
	{
		name: "isolation-clean",
		html: `<body><div id="a" data-r="20 20 200 100">Box</div><ul><li>One</li><li>Two</li></ul></body>`,
		steps: [isolated(COLLECTOR_SOURCE(collectorOpts()))],
	},
	{
		name: "isolation-hostile",
		html: `<body><div id="a" data-r="20 20 200 100">Box</div><ul><li>One</li><li>Two</li></ul></body>`,
		steps: [
			evaluate(
				`Array.prototype.toJSON = function () { return "tampered"; }; JSON.stringify = function () { return "{}"; }; 0`,
			),
			isolated(COLLECTOR_SOURCE(collectorOpts())),
			collector(),
		],
	},
	{
		name: "svg-color",
		html: `<body><svg id="s" data-r="0 0 32 32"><path d="M0 0h10" data-cs='{"fill":"currentcolor","color":"rgb(255, 0, 0)"}'/></svg></body>`,
		steps: [evaluate(DECLARED_STYLE_STUB), collector()],
	},
	{
		name: "svg-use",
		html: `<body>
			<svg width="0" height="0" style="position:absolute" data-r="0 0 0 0"><symbol id="i" viewBox="0 0 24 24"><path d="M1 1h22" fill="currentColor"/></symbol></svg>
			<svg id="s" data-r="0 0 48 48"><use href="#i" data-cs='{"color":"rgb(0, 128, 0)"}'/></svg>
		</body>`,
		steps: [evaluate(DECLARED_STYLE_STUB), collector()],
	},
	{
		name: "svg-strip",
		html: `<body><svg data-r="0 0 32 32"><!--! Font Awesome Free 6.5.1 by @fontawesome - https://fontawesome.com --><script>alert(1)</script><foreignObject><div>x</div></foreignObject><a href="https://evil.example/"><!-- link --><rect onclick="steal()" width="5" height="5"/></a><image href="https://evil.example/i.png"/><image href="data:image/png;base64,AAAA"/></svg></body>`,
		steps: [collector()],
	},
	{
		name: "svg-caps",
		html: `<body><svg id="big" data-r="0 0 10 10"><path d="${"M0 0 ".repeat(200)}"/></svg><svg data-r="0 20 10 10"><rect width="1" height="1"/></svg><svg data-r="0 40 10 10"><circle r="1"/></svg></body>`,
		steps: [collector({ svgMaxBytes: 300 }), collector({ svgMaxCount: 1 })],
	},
	{
		name: "svg-text",
		html: "<body></body>",
		steps: [
			run(
				SVG_TEXT_SOURCE(
					`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" onload="x()"><!-- Generator: Illustrator --><style>@import url(https://e.example/a.css); .a{fill:red}</style><script>1</script><g><!-- layer 1 --><rect class="a" width="10" height="10"/></g></svg>`,
					20,
					20,
					10_000,
				),
			),
			run(SVG_TEXT_SOURCE("<nope", 1, 1, 100)),
		],
	},
	{
		name: "prepare-no-insert",
		html: `<body><div><p>a</p><p>b</p></div><span>c</span></body>`,
		steps: [
			evaluate(`document.body.querySelectorAll("*").length`),
			prepare(),
			evaluate(`document.body.querySelectorAll("*").length`),
			evaluate(`document.getElementById("__fh_freeze").parentNode.localName`),
		],
	},
	{
		name: "prepare-exclude",
		html: `<body><div class="chat">x</div></body>`,
		steps: [
			prepare({ exclude: [".chat"] }),
			evaluate(
				`(() => { const c = document.querySelector(".chat"); return [c.getAttribute("data-fh-hidden"), c.style.getPropertyPriority("display")]; })()`,
			),
			prepare({ exclude: ["[["] }),
		],
	},
	{
		name: "prepare-overlays",
		html: `<body>
			<div id="cookie-consent" style="position:fixed" data-r="0 700 1024 68">We use cookies</div>
			<header class="header--overlay" style="position:sticky" data-r="0 0 1024 77">Nav</header>
			<div role="dialog" style="position:fixed" data-r="100 100 800 500">Dialog</div>
			<div class="modal" style="position:fixed" data-r="0 0 1024 600">Modal</div>
			<div class="modal small" style="position:fixed" data-r="0 0 100 100">Small modal</div>
		</body>`,
		steps: [
			prepare(),
			evaluate(
				`[...document.querySelectorAll('[data-fh-hidden="overlay"]')].map((e) => e.id || e.className || e.getAttribute("role"))`,
			),
			collector(),
		],
	},
	{
		name: "prepare-overlay-root",
		html: `<body><div id="cookie-banner" style="position:fixed" data-r="0 0 1024 768"><div class="target">t</div></div></body>`,
		steps: [
			prepare({ roots: [".target"] }),
			evaluate(
				`document.getElementById("cookie-banner").hasAttribute("data-fh-hidden")`,
			),
		],
	},
	{
		name: "prepare-untransform",
		html: `<body><div id="t" style="transform: rotate(30deg); transform-origin: 10px 20px">t</div></body>`,
		steps: [
			prepare(),
			evaluate(
				`(() => { const t = document.getElementById("t"); return [t.style.getPropertyValue("transform"), t.style.getPropertyValue("will-change"), t.getAttribute("data-fh-t")]; })()`,
			),
		],
	},
	{
		name: "prepare-integrity",
		html: `<body>
			<div id="tr" style="transform: translate(30px, 10px)"><span id="c1">x</span></div>
			<div id="rot" style="transform: rotate(10deg)"><span id="c2">y</span></div>
			<div id="id" style="transform: translate(0px, 0px)">z</div>
		</body>`,
		steps: [
			// The child's layout offset depends on whether its parent still has its transform.
			evaluate(
				`for (const id of ["c1", "c2"]) { const el = document.getElementById(id); Object.defineProperty(el, "offsetLeft", { get: () => (el.parentElement.style.getPropertyValue("transform") === "none" ? 99 : 5) }); } 0`,
			),
			prepare(),
			evaluate(
				`(() => { const tr = document.getElementById("tr"), rot = document.getElementById("rot"); return { tr: tr.getAttribute("data-fh-tr"), trStyle: tr.style.getPropertyValue("transform"), trTf: tr.getAttribute("data-fh-t"), rot: rot.getAttribute("data-fh-3d"), rotStyle: rot.style.getPropertyValue("transform"), idTf: document.getElementById("id").getAttribute("data-fh-t") }; })()`,
			),
		],
	},
	{
		name: "prepare-html-chars",
		html: `<body><p>x</p></body>`,
		steps: [prepare(), prepare({ measureHtml: true })],
	},
	{
		name: "scroll-container",
		html: `<body style="overflow:hidden"><div id="shell"><main id="content" style="overflow-y:auto" data-r="200 0 824 768">rows</main></div></body>`,
		steps: [
			evaluate(`(() => {
				const main = document.getElementById("content");
				const expanded = () => main.style.getPropertyValue("height") === "auto";
				Object.defineProperty(main, "scrollHeight", { get: () => (expanded() ? 768 : 3000) });
				Object.defineProperty(main, "clientHeight", { get: () => 768 });
				Object.defineProperty(document.documentElement, "scrollHeight", { get: () => (expanded() ? 3000 : 768) });
				return 0;
			})()`),
			run(PREPARE_SOURCE.scrollContainer(false)),
			run(PREPARE_SOURCE.scrollContainer(true)),
			evaluate(
				`[document.getElementById("content").style.getPropertyValue("overflow"), document.getElementById("shell").style.getPropertyValue("max-height")]`,
			),
			prepare(),
			collector(),
		],
	},
	{
		name: "eager",
		html: `<body><img loading="lazy" src="a.png"><img src="b.png"></body>`,
		steps: [
			run(PREPARE_SOURCE.eager()),
			evaluate(`document.querySelector("img").getAttribute("loading")`),
		],
	},
	{
		name: "guard-local",
		html: "<body></body>",
		steps: [
			evaluate(GUARD_FAKES),
			run(GUARD_SOURCE([9223, 9224], "local")),
			evaluate(`(() => {
				const tryUrl = (u, C = WebSocket) => { try { const s = new C(u); return s.url; } catch (e) { return e.name; } };
				return {
					blocked: ["ws://127.0.0.1:9224", "ws://localhost:9223/", "ws://[::1]:9224", "ws://LOCALHOST.:9224", "ws://0.0.0.0:9224"].map((u) => tryUrl(u)),
					// Names that resolve to loopback (or every interface) pass no host check, so the
					// port alone decides.
					byName: ["ws://lvh.me:9224", "ws://localtest.me:9223/", "ws://[::]:9224", "ws://192.168.1.20:9223", "wss://example.com:9224"].map((u) => tryUrl(u)),
					es: tryUrl("http://127.0.0.1:9224/events", EventSource),
					esByName: tryUrl("http://foo.nip.io:9223/events", EventSource),
					allowed: [tryUrl("ws://127.0.0.1:3000"), tryUrl("wss://example.com/"), tryUrl("ws://lvh.me:3000")],
					instance: new WebSocket("ws://127.0.0.1:3000") instanceof WebSocket,
					name: WebSocket.name,
					open: WebSocket.OPEN,
					noNew: (() => { try { WebSocket("ws://127.0.0.1:3000"); return "constructed"; } catch (e) { return e.name; } })(),
				};
			})()`),
			evaluate(`navigator.serviceWorker.register("/sw.js")`),
			evaluate(`typeof SharedWorker`),
			evaluate(
				`(() => { const first = WebSocket; return first; })() === WebSocket`,
			),
			// No new windows: window.open answers null; links and forms aimed elsewhere don't go.
			evaluate(`(() => {
				const click = (html) => { const d = document.createElement("div"); d.innerHTML = html; document.body.append(d); const a = d.firstChild; const e = new MouseEvent("click", { bubbles: true, cancelable: true }); a.dispatchEvent(e); d.remove(); return e.defaultPrevented; };
				const form = document.createElement("form"); form.target = "_blank"; document.body.append(form);
				const se = new Event("submit", { bubbles: true, cancelable: true }); form.dispatchEvent(se);
				return {
					open: window.open("/x"),
					blank: click('<a href="/a" target="_blank">a</a>'),
					named: click('<a href="/a" target="foo">a</a>'),
					self: click('<a href="/a" target="_self">a</a>'),
					plain: click('<a href="/a">a</a>'),
					form: se.defaultPrevented,
				};
			})()`),
		],
	},
	{
		name: "guard-cloud",
		html: "<body></body>",
		steps: [
			evaluate(GUARD_FAKES),
			run(GUARD_SOURCE([9223], "cloud")),
			evaluate(
				`navigator.serviceWorker.register("/sw.js").then(() => "registered", (e) => e.name)`,
			),
			evaluate(`typeof SharedWorker`),
		],
	},
	{
		name: "guard-once",
		html: "<body></body>",
		steps: [
			evaluate(GUARD_FAKES),
			run(GUARD_SOURCE([9223], "local")),
			evaluate(`window.__first = WebSocket; 0`),
			run(GUARD_SOURCE([9223], "local")),
			evaluate(`window.__first === WebSocket`),
		],
	},
	{
		name: "probes",
		html: `<title>Docs</title><body><img src="https://x.example/a.png"><img loading="lazy" src="https://x.example/b.png"><p class="a">x</p>
			<input id="pw" type="password" autocomplete="current-password" data-r="10 20 100 40"><iframe id="f" data-r="0 0 10 10"></iframe>
			<p data-fh-i="3" style="--brand: #4f46e5">v</p></body>`,
		steps: [
			run(WAIT_PROBE_SOURCE()),
			run(SELECTOR_PROBE_SOURCE(".a")),
			run(SELECTOR_PROBE_SOURCE(".b")),
			run(SELECTOR_PROBE_SOURCE("[[")),
			run(PAGE_INFO_SOURCE()),
			run(READY_STATE_SOURCE()),
			run(BOT_CHECK_SOURCE()),
			run(ELEMENT_RECT_SOURCE("#pw")),
			run(ELEMENT_RECT_SOURCE("#f")),
			run(ELEMENT_RECT_SOURCE("#none")),
			run(ELEMENT_RECT_SOURCE("[[")),
			run(FOCUS_SOURCE("#pw")),
			run(
				VAR_RESOLVE_SOURCE([
					[3, "--brand"],
					[9, "--x"],
				]),
			),
			run(SCROLL_SOURCE(500)),
		],
	},
	{
		name: "bot-title",
		html: "<title>Just a moment...</title><body></body>",
		steps: [run(BOT_CHECK_SOURCE())],
	},
	{
		name: "bot-turnstile",
		html: '<body><input name="cf-turnstile-response"></body>',
		steps: [run(BOT_CHECK_SOURCE())],
	},
];

let R: Record<string, StepResult[]> = {};
beforeAll(() => {
	R = runPages(TASKS);
}, 120_000);

// ----------------------------------------------------------------------------------------------

describe("source assembly (§5.1)", () => {
	it.each(allSources().map((s) => [s.name, s.source] as const))(
		"%s starts with the __name shim and parses",
		(_n, source) => {
			expect(
				source.startsWith(
					"(function () {\nvar __name = function (f) { return f; };\n",
				),
			).toBe(true);
			expect(() => new Function(source)).not.toThrow();
			for (const banned of ["require(", "exports.", "_1.", "cov_", "__awaiter"])
				expect(source).not.toContain(banned);
		},
	);

	it("capture-page sources never wait inside the page (transcode and blob exempt)", () => {
		const offenders = allSources()
			.filter(
				(s) =>
					!s.async &&
					/\bsetTimeout\b|\brequestAnimationFrame\b|\bawait\b/.test(s.source),
			)
			.map((s) => s.name);
		expect(offenders).toEqual([]);
	});

	it("page functions and helpers are self-named function declarations", () => {
		for (const f of PAGE_FUNCTIONS_FOR_TESTS) {
			expect(
				f.fn
					.toString()
					.startsWith(`${f.async ? "async " : ""}function ${f.name}(`),
			).toBe(true);
		}
	});

	it("embeds STYLE_KEYS as data, equal to style-keys.ts", () => {
		expect(argsOf(COLLECTOR_SOURCE(collectorOpts())).styleKeys).toEqual(
			JSON.parse(JSON.stringify(STYLE_KEYS)),
		);
	});

	it("passes hostile strings only as JSON data", () => {
		// biome-ignore lint/suspicious/noTemplateCurlyInString: a hostile literal on purpose.
		const evil = 'x"); throw 1; // </script>${1}`';
		const src = SELECTOR_PROBE_SOURCE(evil);
		expect(argsOf(src)).toEqual({ selector: evil });
		expect(() => new Function(src)).not.toThrow();
	});
});

describe("collapseWhitespace (§5.3.3)", () => {
	it.each([
		["normal", "  a \n\t b  ", false, " a b "],
		["normal", "  a", true, "a"],
		["nowrap", "a\n\nb", false, "a b"],
		["pre", "  a \n b", true, "  a \n b"],
		["pre-wrap", " a  b ", true, " a  b "],
		["break-spaces", "a  b", false, "a  b"],
		["pre-line", "a   b \n  c", false, "a b\nc"],
		["pre-line", " a", true, "a"],
	] as const)("%s %j (prev space %s) → %j", (mode, text, prev, out) => {
		expect(collapseWhitespace(text, mode, prev)).toBe(out);
	});

	it("is the function the normalizer imports from text.ts, and keeps non-breaking spaces", () => {
		expect(collapseFromText).toBe(collapseWhitespace);
		expect(collapseWhitespace("a  b", "normal", false)).toBe("a  b");
	});
});

describe("COLLECTOR_SOURCE in a page (§5.3)", () => {
	it("builds one text node per paragraph with styled runs, inline nodes and a hyperlink", () => {
		const cap = raw(R.runs?.[0]);
		const p = node(cap, "p");
		expect(p.text.chars).toBe("Hello bold and a link.");
		expect(p.text.runs.length).toBe(5);
		const linkRun = p.text.runs.find((r: Any) => r[4]);
		expect(p.text.chars.slice(linkRun[0], linkRun[1])).toBe("a link");
		expect(linkRun[4]).toBe("https://example.com/x?q=1");
		const inl = cap.nodes.filter((n) => n.inl);
		expect(inl.map((n) => n.tag)).toEqual(["strong", "a"]);
		expect(inl.every((n) => n.p === p.i)).toBe(true);
		// Each run points at the node whose style it carries.
		expect(p.text.runs.map((r: Any) => cap.nodes[r[3]]?.tag)).toEqual([
			"p",
			"strong",
			"p",
			"a",
			"p",
		]);
		expect(cap.v).toBe(1);
		expect(cap.styles[0]).toEqual({});
	});

	it("tags every emitted element with data-fh-i and clears stale tags first", () => {
		const r = R.tagging as StepResult[];
		const cap = raw(r[0]);
		const tagged = ok(r[1]) as Array<[string, number]>;
		expect(tagged.length).toBe(cap.nodes.filter((n) => n.k !== "text").length);
		for (const [tag, i] of tagged) expect(cap.nodes[i]?.tag).toBe(tag);
		expect(ok(r[2])).toBe(false);
	});

	it("skips hidden content and records large opacity-hidden sections", () => {
		const cap = raw(R.hidden?.[0]);
		expect(cap.nodes.filter((n) => n.text).map((n) => n.text?.chars)).toEqual([
			"Visible text",
			"shown",
		]);
		expect(cap.opacityHidden).toEqual([
			{ name: "#op", rect: [0, 0, 800, 400] },
		]);
		expect(node(cap, "vis").vh).toBe(1);
	});

	it("turns text beside block children into anonymous text nodes", () => {
		const cap = raw(R.anonymous?.[0]);
		const c = node(cap, "c");
		expect(
			cap.nodes
				.filter((n) => n.p === c.i)
				.map((n) => [n.k, n.tag, n.text?.chars]),
		).toEqual([
			["text", "#text", "Intro bold"],
			["el", "p", "Para"],
			["text", "#text", "Tail"],
		]);
	});

	it("records simple lists for native list text, not decorated ones", () => {
		const cap = raw(R.lists?.[0]);
		const ol = cap.nodes.find((n) => n.tag === "ol") as Any;
		expect(ol.list).toMatchObject({ ordered: true, start: 3, reversed: true });
		expect(ol.list.items.map((i: number) => cap.nodes[i]?.text?.chars)).toEqual(
			["One", "Two"],
		);
		expect((cap.nodes.find((n) => n.tag === "ul") as Any).list).toBeUndefined();
	});

	it("captures controls without ever reading a password value", () => {
		const cap = raw(R.controls?.[0]);
		expect(node(cap, "email").control).toMatchObject({
			kind: "input",
			text: "you@example.com",
			placeholder: true,
		});
		expect(node(cap, "pw").control.text).toBe("•••••••");
		expect(JSON.stringify(cap)).not.toContain("hunter2");
		expect(node(cap, "s").control).toMatchObject({
			kind: "select",
			text: "Two",
		});
		expect(node(cap, "sub").control).toMatchObject({
			kind: "button",
			text: "Submit",
		});
		expect(node(cap, "pw").text.runs[0][3]).toBe(node(cap, "pw").i);
	});

	it("rasterizes what Figma can't represent and caps rasters with placeholders", () => {
		const capped = raw(R.rasters?.[0]);
		expect(node(capped, "f").raster).toBe("filter");
		expect(node(capped, "b").k).toBe("el");
		expect(node(capped, "o").raster).toBe("object");
		expect(node(capped, "t").raster).toBe("transform-3d");
		expect(capped.nodes.some((n) => n.ph)).toBe(true);
		expect(capped.warnings).toEqual(
			expect.arrayContaining(["RASTER_CAP", "TRANSFORM_RASTERIZED:#t"]),
		);
		const off = raw(R.rasters?.[1]);
		expect(node(off, "f").k).toBe("el");
		expect(node(off, "t").k).toBe("raster");
	});

	it("walks open shadow roots and slots; rasterizes unreadable custom elements", () => {
		const cap = raw(R.shadow?.[1]);
		expect(cap.nodes.some((n) => n.text?.chars === "Slotted")).toBe(true);
		expect(cap.counts.shadowRoots).toBeGreaterThan(0);
		expect(node(cap, "c").raster).toBe("closed-shadow-root");
		expect(cap.warnings).toContain("CLOSED_SHADOW_ROOT:x-closed");
	});

	it("subtracts recorded pure translations from the subtree's rects", () => {
		const cap = raw(R.translate?.[0]);
		expect(node(cap, "t").r).toEqual([100, 100, 50, 50]);
		expect(node(cap, "k").r).toEqual([105, 105, 20, 10]);
	});

	it("stops descending at the element budget and records where (TRUNCATED_LAYERS)", () => {
		const cap = raw(R.budget?.[0]);
		expect(cap.nodes.length).toBeLessThanOrEqual(10);
		expect(cap.warnings).toContain("TRUNCATED_LAYERS");
		expect(cap.truncatedAt.length).toBeGreaterThan(0);
	});

	it("captures selector roots with the first opaque ancestor background, and reports bad selectors", () => {
		const r = R.selectors as StepResult[];
		const one = raw(r[0]);
		expect(one.roots.length).toBe(1);
		expect(one.rootSelectors).toEqual([".card"]);
		expect(one.rootBackgrounds).toEqual(["rgb(1, 2, 3)"]);
		const all = raw(r[1]);
		expect(all.roots.map((i) => all.nodes[i]?.text?.chars)).toEqual(["A", "B"]);
		const capped = raw(r[2]);
		expect(capped.roots.length).toBe(1);
		expect(capped.counts.rootMatches).toBe(2);
		expect(capped.counts.rootsCapped).toBe(1);
		const nested = raw(r[6]);
		expect(nested.roots.length).toBe(1);
		expect(nested.counts.rootsCapped).toBe(0);
		const withHidden = raw(r[7]);
		expect(withHidden.roots.length).toBe(2);
		expect(withHidden.counts.rootMatches).toBe(3);
		expect(withHidden.counts.rootsCapped).toBe(0);
		expect(JSON.parse(ok(r[3]))).toEqual({
			v: 1,
			error: { code: "SELECTOR_INVALID", selector: "[" },
		});
		expect(JSON.parse(ok(r[4])).error.code).toBe("SELECTOR_NOT_FOUND");
		expect(JSON.parse(ok(r[5])).error.code).toBe("SELECTOR_HIDDEN");
	});

	it("propagates the canvas background from body when html has none", () => {
		expect(raw(R["canvas-bg"]?.[0]).canvas).toMatchObject({
			bg: "rgb(9, 9, 9)",
			from: "body",
		});
	});

	it("registers each image URL once, including CSS background images", () => {
		expect(raw(R.images?.[0]).images.map((i) => [i.kind, i.url])).toEqual([
			["img", "https://cdn.example.com/a.png"],
			["svg-img", "https://cdn.example.com/logo.svg"],
			["bg", "https://cdn.example.com/bg.jpg"],
		]);
	});

	it("gives the same output when the page tampers with globals (isolated-world stand-in)", () => {
		const clean = raw(R["isolation-clean"]?.[0]);
		const hostile = R["isolation-hostile"] as StepResult[];
		const isolatedRun = raw(hostile[1]);
		expect(isolatedRun.nodes).toEqual(clean.nodes);
		expect(isolatedRun.nodes.length).toBeGreaterThan(3);
		// In the page's own realm the tampering breaks the output, which is why isolation matters.
		expect(ok(hostile[2])).toBe("{}");
	});
});

describe("SVG serialization (§5.3.2)", () => {
	it("inlines computed values and resolves currentColor", () => {
		const markup = raw(R["svg-color"]?.[1]).svgs[0] as string;
		expect(markup).toContain('fill="rgb(255, 0, 0)"');
		expect(markup).toContain('width="32"');
		expect(markup).not.toContain("data-cs");
	});

	it("inlines <use href> targets as a scaled group with the use element's color", () => {
		const cap = raw(R["svg-use"]?.[1]);
		const markup = cap.svgs.find((s) => s.includes("M1 1h22")) as string;
		expect(markup).toBeDefined();
		expect(markup).not.toContain("<use");
		expect(markup).toContain("scale(2 2)");
		expect(markup).toContain('fill="rgb(0, 128, 0)"');
	});

	it("strips scripts, event handlers, foreignObject and external references", () => {
		const markup = raw(R["svg-strip"]?.[0]).svgs[0] as string;
		expect(markup).not.toMatch(/script|foreignObject|onclick|evil\.example/);
		expect(markup).toContain("data:image/png;base64,AAAA");
		// Comments too: `<!--` / `-->` in a plugin script is what Figma's sandbox refuses.
		expect(markup).not.toMatch(/<!--|-->|Font Awesome| link /);
		expect(markup).toContain("<rect");
	});

	it("rasterizes SVGs over the size cap and past the count cap", () => {
		const r = R["svg-caps"] as StepResult[];
		expect(node(raw(r[0]), "big").raster).toBe("svg-size");
		const capped = raw(r[1]);
		expect(capped.svgs.length).toBe(1);
		expect(capped.warnings).toContain("SVG_CAP");
	});

	it("SVG_TEXT_SOURCE sanitizes external SVG text and keeps its <style>", () => {
		const r = R["svg-text"] as StepResult[];
		const out = ok(r[0]) as string;
		expect(out).toContain('width="20"');
		expect(out).toContain(".a{fill:red}");
		expect(out).not.toMatch(/onload|<script|@import|<!--|-->|Illustrator|layer 1/);
		expect(out).toContain("<rect");
		expect(ok(r[1])).toBeNull();
	});
});

describe("PREPARE_SOURCE (§5.2)", () => {
	it("never inserts elements into the body", () => {
		const r = R["prepare-no-insert"] as StepResult[];
		expect(ok(r[2])).toBe(ok(r[0]));
		expect(ok(r[3])).toBe("head");
	});

	it("hides excluded elements and reports an invalid exclude selector", () => {
		const r = R["prepare-exclude"] as StepResult[];
		expect(ok(r[1])).toEqual(["exclude", "important"]);
		expect(ok(r[2]).invalidSelector).toBe("[[");
	});

	it("hides vendor overlays and big dialogs, keeps a small overlay header", () => {
		const r = R["prepare-overlays"] as StepResult[];
		expect(ok(r[0]).overlaysHidden).toEqual([
			"#cookie-consent",
			"div",
			"div.modal",
		]);
		expect(ok(r[1])).toEqual(["cookie-consent", "dialog", "modal"]);
		// The collector reports the same names from the DOM markers.
		expect(raw(r[2]).overlaysHidden).toEqual([
			"#cookie-consent",
			"div",
			"div.modal",
		]);
		expect(raw(r[2]).nodes.some((n) => n.text?.chars === "Nav")).toBe(true);
	});

	it("never hides overlays that contain or sit inside a capture root", () => {
		expect(ok(R["prepare-overlay-root"]?.[1])).toBe(false);
	});

	it("untransforms with will-change and records the matrix and origin", () => {
		const r = R["prepare-untransform"] as StepResult[];
		expect(ok(r[0]).counts.untransformed).toBe(1);
		const [transform, willChange, recorded] = ok(r[1]);
		expect(transform).toBe("none");
		expect(willChange).toBe("transform");
		expect(recorded).toMatch(
			/^matrix\(0\.866025, 0\.5, -0\.5, 0\.866025, 0, 0\)\|10 20$/,
		);
	});

	it("records pure translations without touching the page, skips identities, reverts a rotation that moves the subtree", () => {
		const r = R["prepare-integrity"] as StepResult[];
		expect(ok(r[1]).counts).toMatchObject({
			transformed: 3,
			translated: 1,
			reverted: 1,
			raster3d: 1,
			untransformed: 0,
		});
		expect(ok(r[2])).toEqual({
			tr: "30 10",
			trStyle: "translate(30px, 10px)",
			trTf: "matrix(1, 0, 0, 1, 30, 10)|0 0",
			rot: "integrity",
			rotStyle: "rotate(10deg)",
			idTf: null,
		});
	});

	it("measures outerHTML only when asked (Cloud snapshot gating)", () => {
		const r = R["prepare-html-chars"] as StepResult[];
		expect(ok(r[0]).htmlChars).toBe(-1);
		expect(ok(r[1]).htmlChars).toBeGreaterThan(10);
	});

	it("finds an inner scroll container and expands it on request; PREPARE and COLLECTOR report it", () => {
		const r = R["scroll-container"] as StepResult[];
		expect(ok(r[1])).toMatchObject({
			found: true,
			name: "#content",
			expanded: false,
		});
		expect(ok(r[2])).toMatchObject({
			found: true,
			expanded: true,
			docHeight: 3000,
		});
		expect(ok(r[3])).toEqual(["visible", "none"]);
		expect(ok(r[4]).scrollContainer).toEqual({
			name: "#content",
			expanded: true,
		});
		expect(raw(r[5]).scrollContainer).toEqual({
			name: "#content",
			expanded: true,
		});
	});

	it("eager() switches lazy images to eager loading", () => {
		const r = R.eager as StepResult[];
		expect(ok(r[0])).toEqual({ images: 1 });
		expect(ok(r[1])).toBe("eager");
	});
});

describe("GUARD_SOURCE (§5.6, §13.7)", () => {
	it("refuses WebSocket and EventSource on protected ports, whatever the host name", () => {
		const r = ok(R["guard-local"]?.[2]);
		expect(r.blocked).toEqual([
			"SecurityError",
			"SecurityError",
			"SecurityError",
			"SecurityError",
			"SecurityError",
		]);
		expect(r.byName).toEqual(Array(5).fill("SecurityError"));
		expect(r.es).toBe("SecurityError");
		expect(r.esByName).toBe("SecurityError");
		expect(r.allowed).toEqual([
			"ws://127.0.0.1:3000",
			"wss://example.com/",
			"ws://lvh.me:3000",
		]);
		expect(r.instance).toBe(true);
		expect(r.name).toBe("WebSocket");
		expect(r.open).toBe(1);
		expect(r.noNew).toBe("TypeError");
	});

	it("Local leaves service workers alone; Cloud disables them and SharedWorker", () => {
		expect(ok(R["guard-local"]?.[6])).toEqual({
			open: null,
			blank: true,
			named: true,
			self: false,
			plain: false,
			form: true,
		});
		expect(ok(R["guard-local"]?.[3])).toBe("registered");
		expect(ok(R["guard-local"]?.[4])).toBe("function");
		expect(ok(R["guard-cloud"]?.[2])).toBe("SecurityError");
		expect(ok(R["guard-cloud"]?.[3])).toBe("undefined");
	});

	it("runs once per document", () => {
		expect(ok(R["guard-once"]?.[4])).toBe(true);
	});
});

describe("GUARD_SOURCE in a worker scope (no window)", () => {
	it("guards the worker's own WebSocket", () => {
		// biome-ignore lint/suspicious/noExplicitAny: a bare vm global scope.
		const scope: any = {
			URL,
			DOMException,
			location: { href: "http://127.0.0.1:5000/worker.js" },
			WebSocket: class {
				constructor(public url: string) {}
			},
		};
		vm.runInNewContext(GUARD_SOURCE([9224], "local"), scope);
		expect(
			vm.runInNewContext(
				`(() => { try { new WebSocket("ws://127.0.0.1:9224"); return "created"; } catch (e) { return e.name; } })()`,
				scope,
			),
		).toBe("SecurityError");
		expect(
			vm.runInNewContext(`new WebSocket("ws://127.0.0.1:5000").url`, scope),
		).toBe("ws://127.0.0.1:5000");
	});
});

describe("small probes (§5.6)", () => {
	it("wait, selector, page-info, ready-state and scroll probes", () => {
		const r = R.probes as StepResult[];
		expect(ok(r[0]).fonts).toBe("loaded");
		expect(ok(r[0]).pendingImages).toBeLessThanOrEqual(1);
		expect([ok(r[1]), ok(r[2]), ok(r[3])]).toEqual([
			"found",
			"missing",
			"invalid",
		]);
		expect(ok(r[4])).toMatchObject({
			href: "https://html-import.invalid/",
			title: "Docs",
		});
		expect(["loading", "interactive", "complete"]).toContain(ok(r[5]));
		expect(ok(r[13]).y).toBe(500);
	});

	it("bot check spots challenge pages only", () => {
		expect(ok(R.probes?.[6])).toEqual({ challenge: false });
		expect(ok(R["bot-title"]?.[0])).toMatchObject({
			challenge: true,
			reason: "title",
		});
		expect(ok(R["bot-turnstile"]?.[0])).toMatchObject({ challenge: true });
	});

	it("element rect reports the center, field type and autocomplete; focus reports the active element", () => {
		const r = R.probes as StepResult[];
		expect(ok(r[7])).toMatchObject({
			x: 60,
			y: 40,
			type: "password",
			autocomplete: "current-password",
			frame: false,
		});
		expect(ok(r[8])).toMatchObject({ frame: true });
		expect(ok(r[9])).toBeNull();
		expect(ok(r[10])).toEqual({ invalid: true });
		// focus reports the deep active element that typed text would reach.
		expect(ok(r[11])).toEqual({
			ok: true,
			activeTag: "input",
			receiver: {
				tag: "input",
				type: "password",
				autocomplete: "current-password",
				within: true,
				editable: false,
				custom: false,
				body: false,
			},
		});
	});

	it("var resolve reads custom properties per tagged node", () => {
		expect(ok(R.probes?.[12])).toEqual(["#4f46e5", null]);
	});
});
