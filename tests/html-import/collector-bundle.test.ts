/**
 * The Worker bundle keeps function names (wrangler's esbuild runs with keepNames), which inserts
 * `__name(fn, "fn")` calls inside function bodies while `__name` itself lives at module top level.
 * Shipped `.toString()` sources would then throw ReferenceError in the page without the shim
 * (html.md §5.1, review issue 1). This bundles collector.ts the same way, assembles every source
 * from the bundled functions, and runs each against a jsdom page.
 */
import * as path from "node:path";
import { build } from "esbuild";
import {
	evaluate,
	ok,
	type PageTask,
	run,
	runPages,
	type StepResult,
} from "./jsdom-page";

// biome-ignore lint/suspicious/noExplicitAny: the bundled module is loaded untyped.
type Any = any;

const COLLECTOR = path.resolve(
	__dirname,
	"../../src/core/html-import/collector.ts",
);

/** Stand-ins for browser APIs jsdom lacks, so a ReferenceError can only come from the bundle itself. */
const BROWSER_STUBS = `
	window.createImageBitmap = async () => ({ width: 8, height: 4 });
	window.OffscreenCanvas = class { constructor(w, h) { this.w = w; this.h = h; } getContext() { return { drawImage() {} }; } async convertToBlob() { return { arrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer }; } };
	window.fetch = async () => ({ blob: async () => ({ size: 3, type: "image/png", arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }) });
	window.WebSocket = class { constructor(u) { this.url = u; } };
	window.EventSource = class { constructor(u) { this.url = u; } };
	0`;

let bundleText = "";
let mod: Any;
let results: Record<string, StepResult[]> = {};
const names: string[] = [];

beforeAll(async () => {
	const out = await build({
		entryPoints: [COLLECTOR],
		bundle: true,
		keepNames: true,
		format: "cjs",
		platform: "neutral",
		target: "es2021",
		write: false,
		logLevel: "silent",
	});
	bundleText = out.outputFiles[0]?.text ?? "";
	const m = { exports: {} as Any };
	new Function("module", "exports", bundleText)(m, m.exports);
	mod = m.exports;

	const o = {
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
	};
	const sources: Record<string, string> = {
		GUARD: mod.GUARD_SOURCE([9223], "cloud"),
		PREPARE: mod.PREPARE_SOURCE({
			freeze: true,
			exclude: [".x"],
			hideOverlays: true,
			roots: null,
			measureHtml: true,
			maxTransformed: 10,
		}),
		PREPARE_EAGER: mod.PREPARE_SOURCE.eager(),
		PREPARE_SCROLL_CONTAINER: mod.PREPARE_SOURCE.scrollContainer(true),
		COLLECTOR: mod.COLLECTOR_SOURCE(o),
		COLLECTOR_SELECTORS: mod.COLLECTOR_SOURCE({
			...o,
			roots: [".card"],
			selectorAll: true,
		}),
		SCROLL: mod.SCROLL_SOURCE(10),
		WAIT_PROBE: mod.WAIT_PROBE_SOURCE(),
		BOT_CHECK: mod.BOT_CHECK_SOURCE(),
		SELECTOR_PROBE: mod.SELECTOR_PROBE_SOURCE(".card"),
		ELEMENT_RECT: mod.ELEMENT_RECT_SOURCE(".card"),
		FOCUS: mod.FOCUS_SOURCE("input"),
		READY_STATE: mod.READY_STATE_SOURCE(),
		PAGE_INFO: mod.PAGE_INFO_SOURCE(),
		VAR_RESOLVE: mod.VAR_RESOLVE_SOURCE([[0, "--brand"]]),
		SVG_TEXT: mod.SVG_TEXT_SOURCE(
			'<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>',
			4,
			4,
			10_000,
		),
		TRANSCODE: mod.TRANSCODE_SOURCE("iVBORw0KGgo=", "image/webp", 4096),
		BLOB: mod.BLOB_SOURCE("blob:https://html-import.invalid/x", 1000),
	};
	const html = `<body style="--brand: #4f46e5">
		<header style="position:sticky"><a href="/">Home</a></header>
		<div class="card" style="transform: rotate(5deg)"><h3>Title</h3><p>Body <strong>bold</strong> <a href="https://e.example/">link</a></p>
			<svg data-r="0 0 24 24"><symbol id="s" viewBox="0 0 24 24"><path d="M0 0h24"/></symbol><use href="#s"/></svg></div>
		<ul><li>One</li><li>Two</li></ul><input placeholder="Email"><div class="x">excluded</div>
	</body>`;
	const tasks: PageTask[] = Object.entries(sources).map(([name, code]) => {
		names.push(name);
		return { name, html, steps: [evaluate(BROWSER_STUBS), run(code)] };
	});
	results = runPages(tasks);
}, 120_000);

describe("collector.ts bundled with esbuild keepNames (§5.1)", () => {
	it("the bundle really carries __name calls (so this test would catch a missing shim)", () => {
		expect(bundleText).toContain("__name(");
		// keepNames wraps nested functions inside page function bodies, not just top-level ones.
		const collectorSource: string = mod.COLLECTOR_SOURCE({
			roots: null,
			selectorAll: false,
			maxRoots: 1,
			maxElements: 1,
			maxBytes: 1,
			maxMs: 1,
			rasterizeUnsupported: true,
			imageMode: "embed",
			javascript: true,
			svgMaxBytes: 1,
			svgTotalMaxBytes: 1,
			svgMaxCount: 1,
			rasterMaxCount: 1,
			imageMaxBytes: 1,
			pageMatcher: false,
			extraSheets: [],
		});
		const body = collectorSource.slice(
			collectorSource.indexOf(
				"\n",
				collectorSource.indexOf("__name = function"),
			),
		);
		expect(body).toContain("__name(");
	});

	it("every source assembled from the bundled functions runs without ReferenceError", () => {
		expect(names.length).toBeGreaterThan(15);
		for (const name of names) {
			const step = results[name]?.[1];
			expect({
				name,
				error: step && !step.ok ? `${step.name}: ${step.message}` : null,
			}).toEqual({ name, error: null });
		}
	});

	it("bundled sources still do their job", () => {
		const raw = JSON.parse(ok(results.COLLECTOR?.[1]));
		expect(raw.v).toBe(1);
		expect(raw.nodes.some((n: Any) => n.text?.chars === "Body bold link")).toBe(
			true,
		);
		expect(raw.svgs.length).toBe(1);
		const sel = JSON.parse(ok(results.COLLECTOR_SELECTORS?.[1]));
		expect(sel.roots.length).toBe(1);
		expect(ok(results.PREPARE?.[1]).counts.excluded).toBe(1);
		expect(ok(results.TRANSCODE?.[1])).toMatchObject({
			w: 8,
			h: 4,
			downscaled: false,
		});
		expect(ok(results.BLOB?.[1])).toMatchObject({
			type: "image/png",
			b64: "AQID",
		});
		expect(ok(results.VAR_RESOLVE?.[1])).toEqual([null]);
	});
});
