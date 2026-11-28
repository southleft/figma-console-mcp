/**
 * Real-Chrome end-to-end run of figma_import_html (html.md §16 e2e-chrome, pipeline half). Skipped
 * unless HTML_IMPORT_E2E=1 and a Chromium browser is discoverable. The real Local backend captures
 * the repo's fixture pages; the generated plugin scripts then run in node:vm against MockFigma, so
 * everything except Figma itself is real: capture, normalize, layout, images (bytes read from
 * Chrome, transcoded in the utility page), plan, chunking, build, finalize.
 */
import {
	copyFileSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { discoverBrowserCached } from "../../src/core/html-import/local/browser-discovery";
import { liveChromeCountForTests } from "../../src/core/html-import/local/chrome-process";
import {
	closeAllLocalCaptures,
	createLocalCaptureBackend,
} from "../../src/core/html-import/local/local-backend";
import { resetPipelineStateForTests } from "../../src/core/html-import/pipeline";
import { registerHtmlImportTools } from "../../src/core/html-import-tools";
import { FakeBridge, MockFigma, type MockNode } from "./mock-figma";

// biome-ignore lint/suspicious/noExplicitAny: tool results are untyped JSON.
type Any = any;

const PAGES = path.join(__dirname, "..", "fixtures", "html-import", "pages");
const enabled = process.env.HTML_IMPORT_E2E === "1";
const suite = enabled ? describe : describe.skip;

const FONTS = [
	"Inter|Regular",
	"Inter|Medium",
	"Inter|Semi Bold",
	"Inter|Bold",
	"Inter|Italic",
	"Roboto|Regular",
	"Roboto|Bold",
	"Helvetica Neue|Regular",
	"Helvetica Neue|Bold",
	"Arial|Regular",
	"Arial|Bold",
	"Menlo|Regular",
].map((k) => {
	const [family, style] = k.split("|") as [string, string];
	return { family, style };
});

function tool(env: Record<string, string | undefined> = {}) {
	const figma = new MockFigma({
		fonts: FONTS,
		fileKey: "e2e-file",
		fileName: "E2E",
	});
	const bridge = new FakeBridge([figma]);
	const connector = bridge.connector();
	const tools = new Map<
		string,
		(args: unknown, ctx?: unknown) => Promise<Any>
	>();
	const server = {
		registerTool: (
			name: string,
			_c: unknown,
			h: (args: unknown, ctx?: unknown) => Promise<Any>,
		) => tools.set(name, h),
	};
	registerHtmlImportTools(server as never, async () => connector, {
		getCaptureBackend: () => createLocalCaptureBackend({ env }),
		protectedLocalPorts: () => [9223, 9224],
		logger: { info: () => undefined, warn: () => undefined },
	});
	const call = async (args: Record<string, unknown>) => {
		const r = await (
			tools.get("figma_import_html") as (a: unknown) => Promise<Any>
		)(args);
		return { data: JSON.parse(r.content[0].text), isError: r.isError === true };
	};
	return { call, figma, bridge };
}

function walk(n: MockNode, fn: (n: MockNode) => void): void {
	fn(n);
	for (const c of n._children) walk(c, fn);
}

suite("e2e: real Chrome → plan → plugin scripts (mock figma)", () => {
	let skip = false;
	beforeAll(() => {
		skip = "error" in discoverBrowserCached();
	});
	beforeEach(() => resetPipelineStateForTests());
	afterAll(async () => {
		await closeAllLocalCaptures();
	}, 30_000);

	it("kitchen-sink at 1440 + 390: two frames built, auto layout, text runs, vectors, images with bytes", async () => {
		if (skip) return;
		const { call, figma, bridge } = tool();
		const html = readFileSync(path.join(PAGES, "kitchen-sink.html"), "utf8");
		const r = await call({
			html,
			viewports: [
				{ width: 1440, name: "Desktop" },
				{ width: 390, name: "Mobile" },
			],
			settleMs: 200,
		});
		if (r.isError) throw new Error(JSON.stringify(r.data));
		const d = r.data;
		expect(d.frames).toHaveLength(2);
		expect(d.frames[0].zOrder).toBe("chrome");
		expect(d.frames[0].autoLayoutFrames).toBeGreaterThan(10);
		expect(d.browser).toMatch(/^Chrome\//);
		const labels = bridge.labels();
		expect(labels[0]).toBe("probe");
		expect(labels[labels.length - 1]).toBe("finalize");
		const section = figma.currentPage.children[0] as MockNode;
		expect(section.type).toBe("SECTION");
		expect(section.children).toHaveLength(2);
		const all: MockNode[] = [];
		walk(section, (n) => all.push(n));
		const desktop = section.children[0] as MockNode;
		expect(desktop.width).toBe(1440);
		// The header is a horizontal space-between stack.
		const header = all.find(
			(n) => n.name === "Header" && n.layoutMode === "HORIZONTAL",
		);
		expect(header?.primaryAxisAlignItems).toBe("SPACE_BETWEEN");
		// The hero paragraph: one text node with several styled runs and a hyperlink.
		const hero = all.find(
			(n) =>
				n.type === "TEXT" &&
				String(n.characters).startsWith("Capture any page"),
		);
		expect(
			hero?.ranges.filter((x) => x.method === "fontName").length,
		).toBeGreaterThanOrEqual(3);
		expect(hero?.ranges.some((x) => x.method === "hyperlink")).toBe(true);
		// Vectors (inline SVG, and the <img src=data:svg> converted to markup) and real image bytes.
		expect(
			all.filter(
				(n) =>
					n.type === "FRAME" && n._children.some((c) => c.type === "VECTOR"),
			).length,
		).toBeGreaterThanOrEqual(4);
		expect(figma.images.length).toBeGreaterThanOrEqual(1);
		expect(figma.images.every((i) => i.size > 8)).toBe(true);
		// Rasters come out at their requested scale (2×) on the DPR-2 mobile viewport too, not 4×.
		expect(
			figma.images.every((i) => (i.width ?? 0) > 0 && (i.width ?? 0) <= 200),
		).toBe(true);
		expect(
			all.some((n) => (n.fills ?? []).some((p: Any) => p.type === "IMAGE")),
		).toBe(true);
		// Nothing loose on the page, the registry is cleared, Chrome is gone.
		expect(figma.currentPage.children).toHaveLength(1);
		expect(liveChromeCountForTests()).toBe(0);
	}, 120_000);

	it("dryRun over file:// inside FIGMA_HTML_IMPORT_FILE_ROOTS; outside it is refused", async () => {
		if (skip) return;
		const root = mkdtempSync(path.join(os.tmpdir(), "fh-e2e-roots-"));
		try {
			const page = path.join(root, "page.html");
			symlinkSync(
				path.join(PAGES, "kitchen-sink.html"),
				path.join(root, "link-out.html"),
			);
			copyFileSync(path.join(PAGES, "kitchen-sink.html"), page);
			const { call, bridge } = tool({ FIGMA_HTML_IMPORT_FILE_ROOTS: root });
			const ok = await call({
				url: pathToFileURL(page).href,
				dryRun: true,
				settleMs: 0,
			});
			if (ok.isError) throw new Error(JSON.stringify(ok.data));
			expect(ok.data.source.kind).toBe("file");
			expect(ok.data.frames[0].layers).toBeGreaterThan(40);
			expect(ok.data.outline.length).toBeGreaterThan(3);
			expect(bridge.labels()).toEqual(["probe"]);
			const out = await call({
				url: pathToFileURL(path.join(root, "link-out.html")).href,
				dryRun: true,
			});
			expect(out.data.code).toBe("FILE_OUTSIDE_ROOTS");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}, 120_000);

	it("javascript: false finishes well before the load timeout (no hang)", async () => {
		if (skip) return;
		const { call } = tool();
		const html = readFileSync(path.join(PAGES, "kitchen-sink.html"), "utf8");
		const t = Date.now();
		const r = await call({
			html,
			javascript: false,
			dryRun: true,
			settleMs: 0,
		});
		expect(r.isError).toBe(false);
		// A hang would run into timeoutMs (45 s); measured a few seconds, generous for load.
		expect(Date.now() - t).toBeLessThan(25_000);
	}, 60_000);

	it("stacking and transform fixtures build without errors and keep Chrome's paint order", async () => {
		if (skip) return;
		const { call, figma } = tool();
		for (const page of [
			"stacking.html",
			"transform-fixed.html",
			"structural.html",
			"pseudo.html",
		]) {
			const html = readFileSync(path.join(PAGES, page), "utf8");
			const r = await call({ html, viewports: [{ width: 1024 }], settleMs: 0 });
			if (r.isError) throw new Error(`${page}: ${JSON.stringify(r.data)}`);
			expect(r.data.frames[0].zOrder).toBe("chrome");
			expect(r.data.warnings.map((w: Any) => w.code)).not.toContain(
				"LAYERS_FAILED",
			);
		}
		expect(figma.currentPage.children).toHaveLength(4);
	}, 120_000);

	it("leaves no Chrome process behind", async () => {
		if (skip) return;
		await closeAllLocalCaptures();
		expect(liveChromeCountForTests()).toBe(0);
	}, 30_000);
});
