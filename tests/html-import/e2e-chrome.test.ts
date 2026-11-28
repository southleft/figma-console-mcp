/**
 * Real-Chrome end-to-end check of capture + LayerSpec (html.md §16 e2e-chrome.test.ts). Skipped
 * unless HTML_IMPORT_E2E=1 and a Chromium browser is discoverable. No Figma involved: it drives
 * the Local backend on the repo's own fixture pages (html mode, offline) and asserts on the
 * finished FrameSpecRoots, with Chrome's real paint orders and pseudo-element boxes.
 *
 * Not covered here: image bytes and file mode (e2e-pipeline.test.ts), cascade var hints and the
 * in-page matcher (e2e-ds.test.ts).
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { captureViewport } from "../../src/core/html-import/capture-viewport";
import { buildFrameSpecs } from "../../src/core/html-import/frame-spec";
import {
	DEFAULT_DOCUMENT_URL,
	LIMITS,
} from "../../src/core/html-import/limits";
import { discoverBrowserCached } from "../../src/core/html-import/local/browser-discovery";
import { liveChromeCountForTests } from "../../src/core/html-import/local/chrome-process";
import {
	closeAllLocalCaptures,
	createLocalCaptureBackend,
} from "../../src/core/html-import/local/local-backend";
import type {
	AutoLayoutSpec,
	CaptureSession,
	FrameSpec,
	FrameSpecRoot,
	GridLayoutSpec,
	SpecNode,
	TextSpec,
} from "../../src/core/html-import/types";
import { createUrlPolicy } from "../../src/core/html-import/url-policy";
import { WarningCollector } from "../../src/core/html-import/warnings";
import { all } from "./raw-builder";

const PAGES = path.join(__dirname, "..", "fixtures", "html-import", "pages");
const enabled = process.env.HTML_IMPORT_E2E === "1";

function browserAvailable(): boolean {
	return !("error" in discoverBrowserCached());
}

const suite = enabled ? describe : describe.skip;

suite("e2e: real Chrome → LayerSpec", () => {
	let session: CaptureSession | null = null;
	let skip = false;

	beforeAll(async () => {
		if (!browserAvailable()) {
			skip = true;
			return;
		}
		const backend = createLocalCaptureBackend({ env: {} });
		session = await backend.open({
			signal: new AbortController().signal,
			mode: "local",
			policy: createUrlPolicy({ mode: "local" }),
			limits: LIMITS.local,
			protectedLocalPorts: [],
			warnings: new WarningCollector(),
		});
	}, 60_000);

	afterAll(async () => {
		await session?.close();
		await closeAllLocalCaptures();
	}, 30_000);

	async function capture(
		page: string,
		width: number,
		colorScheme: "light" | "dark" = "light",
	): Promise<FrameSpecRoot> {
		if (!session) throw new Error("no session");
		const html = readFileSync(path.join(PAGES, page), "utf8");
		const warnings = new WarningCollector();
		const viewport = {
			width,
			height: 900,
			name: String(width),
			deviceScaleFactor: 1,
			mobile: width < 768,
		};
		const cap = await captureViewport({
			session,
			request: {
				mode: "local",
				limits: LIMITS.local,
				fullPage: true,
				expandScrollContainers: false,
				maxHeight: 16000,
				colorScheme,
				selectors: [],
				selectorAll: false,
				exclude: [],
				hideOverlays: true,
				settleMs: 200,
				actions: [],
				javascript: true,
				freezeAnimations: true,
				rasterizeUnsupported: true,
				images: "embed",
				timeoutMs: 20_000,
			},
			viewport,
			target: { kind: "html", html, documentUrl: DEFAULT_DOCUMENT_URL },
			backendKind: "local-chrome",
			signal: new AbortController().signal,
			warnings,
		});
		const res = buildFrameSpecs(
			cap.raw,
			{
				options: {
					maxHeight: 16000,
					fullPage: true,
					images: "embed",
					rasterizeUnsupported: true,
					rasterMaxCount: 30,
				},
				warnings,
				viewport,
				frameIndex: 0,
				snapshot: cap.snapshot,
				hints: null,
			},
			{
				autoLayout: "exact",
				simplify: "safe",
				maxLayers: 4000,
				rasterMaxCount: 30,
			},
		);
		return res.frames[0] as FrameSpecRoot;
	}

	const byName = (root: SpecNode, re: RegExp) =>
		all(root).filter((n) => re.test(n.name));

	it("kitchen-sink: header stack, feature grid, rich paragraph, SVGs, Chrome paint order", async () => {
		if (skip) return;
		const frame = await capture("kitchen-sink.html", 1440);
		expect(frame.zOrder).toBe("chrome");
		const header = byName(frame.root, /^Header$/)[0] as FrameSpec;
		expect(header.layout).toMatchObject({
			mode: "HORIZONTAL",
			primaryAlign: "SPACE_BETWEEN",
		});
		const grids = all(frame.root).filter(
			(n): n is FrameSpec => n.type === "FRAME" && n.layout?.mode === "GRID",
		);
		expect(
			grids.some(
				(g) =>
					(g.layout as GridLayoutSpec).columns.length === 3 &&
					(g.layout as GridLayoutSpec).columns.every((c) => c.type === "FLEX"),
			),
		).toBe(true);
		const hero = all(frame.root).find(
			(n): n is TextSpec =>
				n.type === "TEXT" && n.characters.startsWith("Capture any page"),
		);
		expect(hero?.runs.length).toBeGreaterThanOrEqual(3);
		expect(hero?.runs.some((r) => r.href)).toBe(true);
		expect(
			all(frame.root).filter((n) => n.type === "SVG").length,
		).toBeGreaterThanOrEqual(4);
		expect(frame.stats.autoLayoutFrames).toBeGreaterThan(10);
	}, 60_000);

	it("kitchen-sink dark: the root fill follows prefers-color-scheme", async () => {
		if (skip) return;
		const light = await capture("kitchen-sink.html", 1440, "light");
		const dark = await capture("kitchen-sink.html", 1440, "dark");
		const lum = (f: FrameSpecRoot) => {
			const p = f.root.fills[0];
			return p?.type === "SOLID" ? p.color.r + p.color.g + p.color.b : -1;
		};
		expect(lum(dark)).toBeLessThan(lum(light));
	}, 60_000);

	it("stacking: Figma child order follows Chrome's paint order (hoisted dropdown, reversed flex item)", async () => {
		if (skip) return;
		const frame = await capture("stacking.html", 1024);

		const named = (cls: string) =>
			all(frame.root).find((n) => n.name.toLowerCase() === cls) as SpecNode;
		const row = named("row") as FrameSpec;
		expect((row.layout as AutoLayoutSpec).itemReverseZIndex).toBe(true);
		// Figma paints a tree depth-first in list order (reversed for first-on-top stacks).
		const order = new Map<string, number>();
		const paint = (n: SpecNode) => {
			order.set(n.id, order.size);
			if (n.type !== "FRAME") return;
			const kids =
				n.layout && n.layout.mode !== "GRID" && n.layout.itemReverseZIndex
					? [...n.children].reverse()
					: n.children;
			for (const c of kids) paint(c);
		};
		paint(frame.root);
		const at = (cls: string) => order.get(named(cls).id) as number;
		expect(at("dropdown")).toBeGreaterThan(at("later"));
		expect(at("a")).toBeGreaterThan(at("b"));
		expect(at("neg")).toBeGreaterThan(at("ctx"));
	}, 60_000);

	it("pseudo: ::before counter text comes through with snapshot geometry", async () => {
		if (skip) return;
		const frame = await capture("pseudo.html", 1024);
		const texts = all(frame.root).filter(
			(n): n is TextSpec => n.type === "TEXT",
		);
		expect(
			texts.some(
				(t) => /^Step 1: ?$/.test(t.characters) && t.name === "::before",
			),
		).toBe(true);
	}, 60_000);

	it("inline spacing: a one-line row of margin-spaced links stays separate; a wrapped paragraph still composes", async () => {
		if (skip) return;
		const frame = await capture("inline-spacing.html", 800);
		const texts = all(frame.root).filter((n): n is TextSpec => n.type === "TEXT");
		for (const word of ["Docs", "Pricing", "Sign in"]) expect(texts.some((t) => t.characters === word)).toBe(true);
		expect(texts.some((t) => t.characters.includes("DocsPricing"))).toBe(false);
		const para = texts.find((t) => t.characters.startsWith("A long paragraph"));
		expect(para?.characters).toContain("a spaced link inside it");
	}, 60_000);

	it("leaves no Chrome process behind", async () => {
		if (skip) return;
		await session?.close();
		session = null;
		await closeAllLocalCaptures();
		expect(liveChromeCountForTests()).toBe(0);
	}, 30_000);
});
