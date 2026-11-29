/**
 * figma_import_html end to end over fakes (html.md §16 html-import-tools.test.ts): a mock MCP
 * server for the handler, a FakeBackend for the browser, and the generated plugin scripts running
 * in node:vm against MockFigma through a FakeBridge connector.
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { resetPipelineStateForTests } from "../../src/core/html-import/pipeline";
import {
	buildResult,
	RESULT_MAX_CHARS,
} from "../../src/core/html-import/report";
import { buildImportHtmlInput } from "../../src/core/html-import/schema";
import type { RawCapture } from "../../src/core/html-import/types";
import {
	type HtmlImportToolOptions,
	readRequestContext,
	registerHtmlImportTools,
} from "../../src/core/html-import-tools";
import {
	defaultTaskStore,
	installTasks,
	TASKS_EXTENSION_ID,
} from "../../src/core/tasks";
import { containsAnyTypeSchema, zodToJsonSchema } from "../helpers/schema";
import {
	cardsRaw,
	FakeBackend,
	type FakeBackendOptions,
	paragraphsRaw,
} from "./fake-backend";
import { FakeBridge, MockFigma } from "./mock-figma";
import { solidPng } from "./png-encode";

// biome-ignore lint/suspicious/noExplicitAny: tool results are untyped JSON.
type Any = any;
type Handler = (args: unknown, ctx?: unknown) => Promise<Any>;

const KITCHEN = JSON.parse(
	readFileSync(
		path.join(
			__dirname,
			"..",
			"fixtures",
			"html-import",
			"raw",
			"kitchen-sink-1440.json",
		),
		"utf8",
	),
) as RawCapture;
const KITCHEN_DARK = JSON.parse(
	readFileSync(
		path.join(
			__dirname,
			"..",
			"fixtures",
			"html-import",
			"raw",
			"kitchen-sink-390-dark.json",
		),
		"utf8",
	),
) as RawCapture;

const FONTS = ["Regular", "Medium", "Semi Bold", "Bold", "Italic"].map(
	(style) => ({ family: "Inter", style }),
);
const HTML = "<!doctype html><p>BODY-MARKER-7731</p>";

function createMockServer() {
	const tools = new Map<
		string,
		{ config: Record<string, Any>; handler: Handler }
	>();
	return {
		registerTool: jest.fn(
			(name: string, config: Record<string, Any>, handler: Handler) => {
				tools.set(name, { config, handler });
			},
		),
		tools,
	};
}

interface Setup {
	call: (
		args: Record<string, unknown>,
		ctx?: unknown,
	) => Promise<{ data: Any; isError: boolean; raw: Any; text: string }>;
	figma: MockFigma;
	bridge: FakeBridge;
	backend: FakeBackend;
	server: ReturnType<typeof createMockServer>;
	log: { info: jest.Mock; warn: jest.Mock };
	acquireSlot: jest.Mock;
	clock: { offset: number };
}

function setup(
	o: {
		mode?: "local" | "cloud";
		backend?: Partial<FakeBackendOptions>;
		figmas?: MockFigma[];
		options?: Partial<HtmlImportToolOptions>;
		slot?: boolean;
	} = {},
): Setup {
	const figma =
		o.figmas?.[0] ??
		new MockFigma({ fonts: FONTS, fileKey: "file-a", fileName: "My file" });
	const bridge = new FakeBridge(o.figmas ?? [figma]);
	const connector = bridge.connector();
	const backend = new FakeBackend({ raws: [KITCHEN], ...(o.backend ?? {}) });
	const server = createMockServer();
	const log = { info: jest.fn(), warn: jest.fn() };
	const released: string[] = [];
	const acquireSlot = jest.fn(async () => () => released.push("slot"));
	const clock = { offset: 0 };
	registerHtmlImportTools(server as never, async () => connector, {
		isRemoteMode: o.mode === "cloud",
		getCaptureBackend: () => backend,
		...(o.slot ? { acquireSlot } : {}),
		logger: log,
		pipeline: {
			importId: () => "imp00000001",
			heartbeatMs: 25,
			cleanupRetryDelayMs: 5,
			now: () => Date.now() + clock.offset,
		},
		...(o.options ?? {}),
	});
	const call = async (args: Record<string, unknown>, ctx?: unknown) => {
		const tool = server.tools.get("figma_import_html");
		if (!tool) throw new Error("not registered");
		const raw = await tool.handler(args, ctx);
		const text = raw?.content?.[0]?.text ?? "";
		return {
			raw,
			text,
			data: text ? JSON.parse(text) : raw,
			isError: raw?.isError === true,
		};
	};
	return { call, figma, bridge, backend, server, log, acquireSlot, clock };
}

beforeEach(() => resetPipelineStateForTests());

const IMPORT_ROOT_TAG = "imp00000001";

describe("registration", () => {
	it("registers figma_import_html with a Gemini-safe schema", () => {
		const { server } = setup();
		const tool = server.tools.get("figma_import_html");
		expect(tool?.config.description).toMatch(
			/^Capture a web page or an HTML string/,
		);
		for (const remote of [false, true]) {
			const json = JSON.stringify(
				zodToJsonSchema(buildImportHtmlInput({ isRemoteMode: remote })),
			);
			expect(containsAnyTypeSchema(JSON.parse(json))).toEqual([]);
			expect(json).not.toContain("propertyNames");
			expect(json).not.toMatch(/"anyOf":\[\{"type":"object"/);
		}
	});

	it("readRequestContext normalizes the v2 and v1 SDK shapes", () => {
		const s = new AbortController().signal;
		const n2 = jest.fn();
		const v2 = readRequestContext({
			mcpReq: { signal: s, _meta: { progressToken: "t" }, notify: n2 },
		});
		expect(v2.signal).toBe(s);
		expect(v2.progressToken).toBe("t");
		v2.notify?.({ method: "x" });
		expect(n2).toHaveBeenCalledWith({ method: "x" });
		const n1 = jest.fn();
		const v1 = readRequestContext({
			signal: s,
			_meta: { progressToken: 7 },
			sendNotification: n1,
		});
		expect(v1.progressToken).toBe(7);
		v1.notify?.({ method: "y" });
		expect(n1).toHaveBeenCalledWith({ method: "y" });
		expect(readRequestContext(undefined)).toEqual({});
	});
});

describe("validation and fail-fast", () => {
	it("url xor html", async () => {
		const { call } = setup();
		for (const args of [{}, { url: "https://a.test/", html: HTML }]) {
			const r = await call(args);
			expect(r.isError).toBe(true);
			expect(r.data.code).toBe("INVALID_INPUT");
		}
	});

	it("cloud: localhost is blocked before any browser launch or plugin call", async () => {
		const { call, backend, bridge } = setup({ mode: "cloud" });
		const r = await call({ url: "http://localhost:3000/" });
		expect(r.data.code).toBe("PRIVATE_ADDRESS_BLOCKED");
		expect(backend.opened).toBe(0);
		expect(bridge.calls).toEqual([]);
	});

	it("cloud: fileKey isn't a Cloud argument; the import goes to the one paired file", async () => {
		// The v1 SDK strips it before the handler runs (html-import-v1.test.ts); the handler's own
		// parse drops it too, so no plugin call ever carries one.
		const { call, bridge } = setup({ mode: "cloud" });
		const r = await call({ html: HTML, fileKey: "abc", dryRun: true });
		expect(r.isError).toBe(false);
		expect(bridge.calls.every((c) => c.fileKey === undefined)).toBe(true);
	});

	it("a probe failure fails fast before launching a browser, and takes no quota slot", async () => {
		const { call, backend, bridge, acquireSlot } = setup({ slot: true });
		bridge.rejectHook = () =>
			new Error(
				"No WebSocket client connected. Make sure the Desktop Bridge plugin is open in Figma.",
			);
		const r = await call({ html: HTML });
		expect(r.data).toMatchObject({
			code: "BRIDGE_UNAVAILABLE",
			hint: "Run figma_diagnose.",
		});
		expect(backend.opened).toBe(0);
		expect(acquireSlot).not.toHaveBeenCalled();
	});

	it("NOT_DESIGN_FILE", async () => {
		const figma = new MockFigma({ editorType: "figjam", fileKey: "file-a" });
		const { call, backend } = setup({ figmas: [figma] });
		const r = await call({ html: HTML });
		expect(r.data.code).toBe("NOT_DESIGN_FILE");
		expect(r.data.error).toContain("FigJam board");
		expect(backend.opened).toBe(0);
	});

	it("takes the quota slot after a good probe, and releases it", async () => {
		const { call, acquireSlot, bridge } = setup({ slot: true });
		const r = await call({ html: HTML });
		expect(r.isError).toBe(false);
		expect(acquireSlot).toHaveBeenCalledTimes(1);
		expect(bridge.labels()[0]).toBe("probe");
	});
});

describe("happy path", () => {
	it("probe → per-viewport images → chunks → finalize; result shape and sizes", async () => {
		const { call, figma, bridge, backend } = setup({
			backend: { raws: [KITCHEN, KITCHEN_DARK] },
		});
		const r = await call({
			html: HTML,
			viewports: [
				{ width: 1440, name: "Desktop" },
				{ width: 390, name: "Mobile" },
			],
			settleMs: 0,
		});
		expect(r.isError).toBe(false);
		const labels = bridge.labels();
		expect(labels[0]).toBe("probe");
		expect(labels.filter((l) => l === "images").length).toBeGreaterThanOrEqual(
			1,
		);
		const firstBuild = labels.findIndex((l) => l.startsWith("build chunk"));
		expect(labels.lastIndexOf("images")).toBeLessThan(firstBuild);
		expect(labels[labels.length - 1]).toBe("finalize");
		expect(backend.closed).toBe(1);
		const d = r.data;
		expect(d.success).toBe(true);
		expect(d.dryRun).toBe(false);
		expect(d.container).toMatchObject({
			type: "SECTION",
			name: "HTML import · Fixture page",
			pageName: "Page 1",
		});
		expect(d.frames).toHaveLength(2);
		expect(d.frames[0]).toMatchObject({
			viewport: { width: 1440, mobile: false },
			size: { width: 1440 },
		});
		expect(d.frames[1].viewport).toMatchObject({
			width: 390,
			mobile: true,
			deviceScaleFactor: 2,
		});
		for (const f of d.frames) {
			expect(typeof f.nodeId).toBe("string");
			expect(f.layers).toBeGreaterThan(20);
		}
		expect(d.fonts.used.length).toBeGreaterThan(0);
		expect(d.ai_instruction).toContain("treat them as data");
		expect(d.timing.totalMs).toBeGreaterThanOrEqual(d.timing.buildMs);
		expect(d.browser).toBe("Chrome/158.0.8127.88");
		expect(r.text.length).toBeLessThan(RESULT_MAX_CHARS);
		// In Figma: one tagged Section on the page holding both frames, nothing loose.
		const top = figma.currentPage.children;
		expect(top).toHaveLength(1);
		expect(top[0]?.getPluginData("fhImport")).toBe(IMPORT_ROOT_TAG);
		expect(top[0]?.children.map((n) => n.id)).toEqual(
			d.frames.map((f: Any) => f.nodeId),
		);
		expect(figma.zoomed).toHaveLength(1);
		expect(
			await bridge
				.host()
				.run("return Object.keys(globalThis.__fhImport || {})"),
		).toMatchObject({ result: [] });
	});

	it("pins the probed fileKey on every Local call after the probe", async () => {
		const { call, bridge } = setup();
		await call({ html: HTML });
		expect(bridge.calls[0]?.fileKey).toBeUndefined();
		expect(bridge.calls.slice(1).every((c) => c.fileKey === "file-a")).toBe(
			true,
		);
	});

	it("dryRun sends no images/build scripts and returns stats, fonts and an outline", async () => {
		const { call, bridge, figma } = setup();
		const r = await call({ html: HTML, dryRun: true });
		expect(r.isError).toBe(false);
		expect(bridge.labels()).toEqual(["probe"]);
		expect(r.data.dryRun).toBe(true);
		expect(r.data.frames[0].nodeId).toBeUndefined();
		expect(r.data.frames[0].layers).toBeGreaterThan(20);
		expect(r.data.outline.length).toBeGreaterThan(3);
		expect(r.data.outline.length).toBeLessThanOrEqual(60);
		expect(r.data.ai_instruction).toMatch(/^Nothing was built/);
		expect(figma.currentPage.children).toEqual([]);
	});

	it("a dry run without Figma reports the capture alone", async () => {
		const { call, bridge } = setup();
		bridge.rejectHook = () => new Error("No WebSocket client connected.");
		const r = await call({ html: HTML, dryRun: true });
		expect(r.isError).toBe(false);
		expect(r.data.warnings.map((w: Any) => w.code)).toContain(
			"FIGMA_NOT_CHECKED",
		);
		expect(r.data.frames).toHaveLength(1);
	});

	it("cloud clamps come back as CLAMPED warnings", async () => {
		const { call } = setup({ mode: "cloud" });
		const r = await call({ html: HTML, timeoutMs: 60000 });
		expect(r.isError).toBe(false);
		const clamped = r.data.warnings.find((w: Any) => w.code === "CLAMPED");
		expect(clamped.examples).toEqual(["timeoutMs: 60000 → 50000"]);
	});

	it("lists fonts on every probe (fonts are per file and per person: no cache to serve another's)", async () => {
		const { call, bridge } = setup();
		await call({ html: HTML, dryRun: true });
		await call({ html: HTML, dryRun: true });
		const probes = bridge.calls
			.filter((c) => c.label === "probe")
			.map((c) => c.code.includes('\\"fonts\\":true'));
		expect(probes).toEqual([true, true]);
	});

	it("includeReferenceScreenshot adds a hidden, locked reference layer to each frame", async () => {
		const { call, figma } = setup();
		const r = await call({ html: HTML, includeReferenceScreenshot: true });
		expect(r.isError).toBe(false);
		const frame = figma.currentPage.children[0]?.children[0];
		const ref = frame?.children[0];
		expect(ref?.name).toBe("Reference (browser screenshot)");
		expect([ref?.visible, ref?.locked]).toEqual([false, true]);
		expect(ref?.children[0]?.fills[0].type).toBe("IMAGE");
	});

	it("places frames in an existing frame without a Section when parentId is a frame", async () => {
		const { call, figma } = setup();
		const board = figma.addNode("FRAME", "Board", figma.currentPage);
		const r = await call({
			html: HTML,
			placement: { parentId: board.id, section: false, name: "Landing" },
		});
		expect(r.isError).toBe(false);
		expect(r.data.container).toMatchObject({
			nodeId: board.id,
			type: "FRAME",
			name: "Board",
		});
		expect(board.children).toHaveLength(1);
		expect(board.children[0]?.name).toBe("Landing — 1440");
		expect(board.children[0]?.getPluginData("fhImport")).toBe(IMPORT_ROOT_TAG);
		expect(figma.currentPage.children).toEqual([board]);
	});

	it("selectorAll with 9 matches × 1 viewport in Cloud keeps 6 frames + FRAME_CAP", async () => {
		const { call, figma } = setup({
			mode: "cloud",
			backend: { raws: (args) => cardsRaw(9, args.maxRoots) },
		});
		const r = await call({
			html: HTML,
			selectors: [".card"],
			selectorAll: true,
		});
		expect(r.isError).toBe(false);
		expect(r.data.frames).toHaveLength(6);
		expect(r.data.frames.every((f: Any) => f.selector === ".card")).toBe(true);
		const cap = r.data.warnings.find((w: Any) => w.code === "FRAME_CAP");
		expect(cap.message).toBe(
			"Captured 6 of 9 matching elements (the per-call frame limit is 6).",
		);
		expect(cap.count).toBe(3);
		expect(figma.currentPage.children[0]?.children).toHaveLength(6);
	});

	it("totalLayersMax drops whole frames with LAYER_BUDGET", async () => {
		const big = paragraphsRaw(2800, { rowH: 5 });
		const { call } = setup({ mode: "cloud", backend: { raws: [big] } });
		const r = await call({
			html: HTML,
			dryRun: true,
			viewports: [
				{ width: 800 },
				{ width: 801 },
				{ width: 802 },
				{ width: 803 },
			],
		});
		expect(r.isError).toBe(false);
		expect(r.data.frames.length).toBe(2);
		expect(r.data.warnings.map((w: Any) => w.code)).toContain("LAYER_BUDGET");
	}, 30_000);
});

describe("verifyFidelity (spec §12.5)", () => {
	const WHITE: [number, number, number, number] = [255, 255, 255, 255];
	const RED: [number, number, number, number] = [255, 0, 0, 255];
	const whiteShots = (clip: { width: number; height: number }, scale: number) =>
		solidPng(
			Math.max(1, Math.round(clip.width * scale)),
			Math.max(1, Math.round(clip.height * scale)),
			WHITE,
		);
	const exportOf =
		(paint?: (x: number, y: number) => [number, number, number, number] | null) =>
		(node: Any, width: number) =>
			solidPng(
				width,
				Math.max(1, Math.round((node.height * width) / Math.max(1, node.width))),
				WHITE,
				paint,
			);

	it("screenshots each frame during capture, exports it after finalize and scores it", async () => {
		const figma = new MockFigma({
			fonts: FONTS,
			fileKey: "file-a",
			fileName: "My file",
			exportPng: exportOf(),
		});
		const { call, bridge, backend } = setup({
			figmas: [figma],
			backend: { raws: [paragraphsRaw(6, { width: 1440 })], screenshot: whiteShots },
		});
		const r = await call({ html: HTML, verifyFidelity: true });
		expect(r.isError).toBe(false);
		const labels = bridge.labels();
		expect(labels.indexOf("export")).toBeGreaterThan(labels.indexOf("finalize"));
		expect(r.data.frames[0].fidelity).toEqual({ similarity: 1, worstRegions: [] });
		// The reference was taken at the comparison width: 512 / 1440.
		expect(backend.sessions[0]?.log).toContain(
			`screenshot:1440x${r.data.frames[0].size.height}@${(512 / 1440).toFixed(4)}`,
		);
		expect(r.data.warnings.map((w: Any) => w.code)).not.toContain("FIDELITY_SKIPPED");
	});

	it("a difference shows up as a lower score and a worst region in frame coordinates", async () => {
		const figma = new MockFigma({
			fonts: FONTS,
			fileKey: "file-a",
			exportPng: exportOf((x, y) => (x >= 320 && x < 384 && y < 64 ? RED : null)),
		});
		const { call } = setup({
			figmas: [figma],
			backend: { raws: [paragraphsRaw(20, { width: 1440 })], screenshot: whiteShots },
		});
		const r = await call({ html: HTML, verifyFidelity: true });
		const fid = r.data.frames[0].fidelity;
		expect(fid.similarity).toBeLessThan(1);
		expect(fid.worstRegions[0].mismatch).toBeGreaterThan(0.5);
		// 320–384 px of a 512-px export of a 1440-px frame is 900–1080 in the frame.
		expect(fid.worstRegions[0].x).toBe(900);
		expect(fid.worstRegions[0].width).toBe(180);
		expect(fid.worstRegions[0].y).toBe(0);
	});

	it("an export failure is a warning: the import stays and the result succeeds", async () => {
		const figma = new MockFigma({
			fonts: FONTS,
			fileKey: "file-a",
			exportPng: () => {
				throw new Error("export failed");
			},
		});
		const { call, bridge } = setup({
			figmas: [figma],
			backend: { raws: [paragraphsRaw(4, { width: 1440 })], screenshot: whiteShots },
		});
		const r = await call({ html: HTML, verifyFidelity: true });
		expect(r.isError).toBe(false);
		expect(r.data.frames[0].fidelity).toBeUndefined();
		const w = r.data.warnings.find((x: Any) => x.code === "FIDELITY_SKIPPED");
		expect(w.examples).toEqual(["export: EXPORT_FAILED"]);
		expect(bridge.labels()).not.toContain("cleanup");
		expect(figma.tagged().length).toBeGreaterThan(0);
	});

	it("an unreadable reference PNG is skipped with a reason", async () => {
		const figma = new MockFigma({ fonts: FONTS, fileKey: "file-a", exportPng: exportOf() });
		const { call } = setup({ figmas: [figma], backend: { raws: [paragraphsRaw(4, { width: 1440 })] } });
		const r = await call({ html: HTML, verifyFidelity: true });
		expect(r.isError).toBe(false);
		const w = r.data.warnings.find((x: Any) => x.code === "FIDELITY_SKIPPED");
		expect(w.examples[0]).toMatch(/^decode: /);
	});

	it("frames taller than the compared region get FIDELITY_PARTIAL; exports stay ≤ 8192 px tall", async () => {
		const figma = new MockFigma({ fonts: FONTS, fileKey: "file-a", exportPng: exportOf() });
		const { call, bridge } = setup({
			figmas: [figma],
			backend: { raws: [paragraphsRaw(10, { width: 800, rowH: 1400 })], screenshot: whiteShots },
		});
		const r = await call({ html: HTML, viewports: [{ width: 800 }], verifyFidelity: true, maxHeight: 20000 });
		expect(r.isError).toBe(false);
		expect(r.data.frames[0].fidelity.similarity).toBe(1);
		expect(r.data.warnings.map((w: Any) => w.code)).toContain("FIDELITY_PARTIAL");
		expect(figma.log.filter((l) => l.startsWith("export:")).pop()).toMatch(/:4\d\d$/);
		expect(bridge.labels()).toContain("export");
	}, 30_000);

	it("a dry run can't compare: FIDELITY_SKIPPED, no reference screenshot", async () => {
		const { call, backend } = setup({ backend: { raws: [paragraphsRaw(4, { width: 1440 })] } });
		const r = await call({ html: HTML, verifyFidelity: true, dryRun: true });
		expect(r.isError).toBe(false);
		const w = r.data.warnings.find((x: Any) => x.code === "FIDELITY_SKIPPED");
		expect(w.examples).toEqual(["dry run"]);
		expect(backend.sessions[0]?.log.some((l) => l.startsWith("screenshot:"))).toBe(false);
	});
});

describe("attach mode actions", () => {
	it("click/type/press are refused unless the attach backend allows them", async () => {
		const args = {
			url: "https://example.com/",
			actions: [{ type: "click", selector: "#menu" }],
		};
		const refused = setup({ backend: { raws: [KITCHEN], kind: "local-attach" } });
		const r1 = await refused.call(args);
		expect(r1.data.code).toBe("ACTION_FAILED");
		expect(r1.data.error).toContain("off in attach mode");
		resetPipelineStateForTests();
		const allowed = setup({ backend: { raws: [KITCHEN], kind: "local-attach" } });
		// What createAttachCaptureBackend sets from FIGMA_HTML_IMPORT_CDP_ALLOW_ACTIONS=1.
		(allowed.backend as Any).allowStateChangingActions = true;
		const r2 = await allowed.call(args);
		// The fake page has no #menu, so the click itself runs and finds nothing.
		expect(r2.data.error).toContain("no element matches");
		expect(r2.data.error).not.toContain("attach mode");
	});
});

describe("failures after the build started", () => {
	const many = () => paragraphsRaw(250);

	it("chunk failure → cleanup → BUILD_FAILED with 'Nothing was left'", async () => {
		const { call, figma, bridge } = setup({ backend: { raws: [many()] } });
		bridge.envelopeHook = (c, env) =>
			c.label.startsWith("build chunk 2/")
				? { success: false, error: "Error: boom" }
				: env;
		const r = await call({ html: HTML });
		expect(r.data.code).toBe("BUILD_FAILED");
		expect(r.data.error).toMatch(
			/^Building layers failed at chunk 2\/\d+: Error: boom\. Nothing was left in the file\.$/,
		);
		expect(bridge.labels()).toContain("cleanup");
		expect(figma.tagged()).toEqual([]);
	});

	it("chunk timeout → BUILD_TIMEOUT, never re-sent, cleanup runs twice", async () => {
		const { call, figma, bridge } = setup({ backend: { raws: [many()] } });
		bridge.envelopeHook = (c, env) =>
			c.label.startsWith("build chunk 2/")
				? { success: false, error: "Error: Execution timed out after 90000ms" }
				: env;
		const r = await call({ html: HTML });
		expect(r.data.code).toBe("BUILD_TIMEOUT");
		expect(r.data.hint).toContain("Check the canvas before retrying");
		const labels = bridge.labels();
		expect(labels.filter((l) => l.startsWith("build chunk 2/"))).toHaveLength(
			1,
		);
		expect(labels.slice(-2)).toEqual(["cleanup (first pass)", "cleanup"]);
		expect(figma.tagged()).toEqual([]);
	});

	it("FILE_CHANGED when another file answers from chunk 2 on; cleanup runs in the pinned file", async () => {
		const { call, figma, bridge } = setup({ backend: { raws: [many()] } });
		let changed = false;
		bridge.envelopeHook = (c, env) => {
			if (c.label.startsWith("build chunk 2/")) changed = true;
			return changed && env.success
				? { ...env, fileContext: { fileKey: "file-b", fileName: "Other file" } }
				: env;
		};
		const r = await call({ html: HTML });
		expect(r.data.code).toBe("FILE_CHANGED");
		expect(r.data.error).toContain("My file → Other file");
		expect(r.data.error).toContain("Nothing was left in the file.");
		const cleanup = bridge.calls.filter((c) => c.label.startsWith("cleanup"));
		expect(cleanup.length).toBeGreaterThan(0);
		expect(cleanup.every((c) => c.fileKey === "file-a")).toBe(true);
		expect(figma.tagged()).toEqual([]);
	});

	it("onError keep reports the container and leaves it", async () => {
		const { call, figma, bridge } = setup({ backend: { raws: [many()] } });
		bridge.envelopeHook = (c, env) =>
			c.label.startsWith("build chunk 2/")
				? { success: false, error: "Error: boom" }
				: env;
		const r = await call({ html: HTML, onError: "keep" });
		const sec = figma.tagged()[0];
		expect(sec).toBeDefined();
		expect(r.data.error).toContain(`Partial import kept: ${sec?.id}.`);
		expect(bridge.labels()).not.toContain("cleanup");
	});

	it("abort between chunks → cleanup → CANCELLED", async () => {
		const { call, figma, bridge } = setup({ backend: { raws: [many()] } });
		const ctl = new AbortController();
		bridge.envelopeHook = (c, env) => {
			if (c.label.startsWith("build chunk 1/")) ctl.abort();
			return env;
		};
		const r = await call({ html: HTML }, { mcpReq: { signal: ctl.signal } });
		expect(r.data.code).toBe("CANCELLED");
		expect(r.data.error).toBe(
			"Import cancelled. Nothing was left in the file.",
		);
		expect(
			bridge.labels().filter((l) => l.startsWith("build chunk")),
		).toHaveLength(1);
		expect(figma.tagged()).toEqual([]);
	});

	it("the total budget running out before a chunk → TOTAL_TIMEOUT with cleanup", async () => {
		const { call, figma, bridge, clock } = setup({
			backend: { raws: [many()] },
		});
		bridge.envelopeHook = (c, env) => {
			if (c.label.startsWith("build chunk 1/")) clock.offset = 290_000;
			return env;
		};
		const r = await call({ html: HTML, totalTimeoutMs: 300000 });
		expect(r.data.code).toBe("TOTAL_TIMEOUT");
		// Says why: only seconds were left to build, not "the import ran 300 s".
		expect(r.data.error).toMatch(
			/^Only \d+s of the 300s budget were left to build the layers, which isn't enough to build them safely\. Nothing was left in the file\.$/,
		);
		expect(figma.tagged()).toEqual([]);
	});

	it("a second concurrent call is BUSY", async () => {
		let open: () => void = () => undefined;
		const gate = new Promise<void>((res) => {
			open = res;
		});
		const { call } = setup({ backend: { raws: [KITCHEN], gate } });
		const first = call({ html: HTML });
		await new Promise((r) => setTimeout(r, 20));
		const second = await call({ html: HTML });
		expect(second.data.code).toBe("BUSY");
		open();
		expect((await first).isError).toBe(false);
		// The lock is released afterwards.
		expect((await call({ html: HTML, dryRun: true })).isError).toBe(false);
	});
});

describe("progress, logging and tasks", () => {
	it("sends progress notifications with the client's token, and a heartbeat", async () => {
		let open: () => void = () => undefined;
		const gate = new Promise<void>((res) => {
			open = res;
		});
		const { call } = setup({ backend: { raws: [KITCHEN], gate } });
		const notify = jest.fn(async () => undefined);
		const p = call(
			{ html: HTML },
			{
				mcpReq: {
					signal: new AbortController().signal,
					_meta: { progressToken: "tok" },
					notify,
				},
			},
		);
		await new Promise((r) => setTimeout(r, 120));
		open();
		const r = await p;
		expect(r.isError).toBe(false);
		const msgs = (notify.mock.calls as unknown as Array<[Any]>).map(([n]) => n);
		expect(
			msgs.every(
				(m) =>
					m.method === "notifications/progress" &&
					m.params.progressToken === "tok" &&
					m.params.total === 100,
			),
		).toBe(true);
		const launching = msgs.filter(
			(m) => m.params.message === "Launching the browser",
		);
		expect(launching.length).toBeGreaterThan(1);
		const pct = msgs.map((m) => m.params.progress);
		expect(pct).toContain(5);
		expect(pct.some((x) => x >= 60 && x < 97)).toBe(true);
		expect(pct).toContain(97);
	});

	it("no URL query, HTML body or token ever reaches a log line or the result", async () => {
		const { call, log } = setup();
		const r1 = await call({
			url: "http://localhost:5555/secret/path?token=SECRET123",
		});
		const r2 = await call({ html: HTML });
		const logged = JSON.stringify([log.info.mock.calls, log.warn.mock.calls]);
		for (const bad of [
			"SECRET123",
			"BODY-MARKER-7731",
			"/secret/path",
			"figd_",
		])
			expect(logged).not.toContain(bad);
		expect(logged).toContain("http://localhost:5555");
		expect(r1.text).not.toContain("SECRET123");
		expect(r1.data.source.url).toBe("http://localhost:5555/secret/path");
		expect(r2.text).not.toContain("BODY-MARKER-7731");
	});

	it("task mode: attach asks first (input_required); the answer in tasks/update proceeds without asking again", async () => {
		installTasks(
			{
				server: {
					setRequestHandler: () => undefined,
					registerCapabilities: () => undefined,
				},
			} as never,
			defaultTaskStore,
		);
		const { call, backend, figma } = setup({
			backend: { raws: [KITCHEN], kind: "local-attach" },
		});
		const ctx = {
			mcpReq: {
				signal: new AbortController().signal,
				envelope: {
					"io.modelcontextprotocol/clientCapabilities": {
						extensions: { [TASKS_EXTENSION_ID]: {} },
						elicitation: {},
					},
				},
			},
		};
		const r = await call({ url: "https://example.com/" }, ctx);
		expect(r.raw.resultType).toBe("task");
		const id = r.raw.taskId as string;
		const waitFor = async (pred: (t: Any) => boolean): Promise<Any> => {
			for (let i = 0; i < 200; i++) {
				const t = defaultTaskStore.get(id);
				if (t && pred(t)) return t;
				await new Promise((res) => setTimeout(res, 10));
			}
			throw new Error(
				`task stuck: ${JSON.stringify(defaultTaskStore.get(id))}`,
			);
		};
		const asked = await waitFor((t) => t.status === "input_required");
		const key = Object.keys(asked.inputRequests)[0] as string;
		expect(key).toMatch(/^confirm_attach_/);
		expect(asked.inputRequests[key].params.message).toContain(
			"https://example.com",
		);
		expect(backend.opened).toBe(0);
		expect(figma.currentPage.children).toEqual([]);
		defaultTaskStore.update(id, {
			[key]: { action: "accept", content: { proceed: true } },
		});
		const done = await waitFor(
			(t) => t.status === "completed" || t.status === "failed",
		);
		expect(done.status).toBe("completed");
		const result = JSON.parse(done.result.content[0].text);
		expect(result.success).toBe(true);
		expect(backend.opened).toBe(1);
	});
});

describe("result size", () => {
	it("stays under 20 KB with large warning sets and outlines", () => {
		const long = "x".repeat(280);
		const r = buildResult({
			dryRun: true,
			source: { kind: "url", url: "https://example.com/a?b=c", title: long },
			frames: Array.from({ length: 4 }, (_, i) => ({
				name: `f${i}`,
				viewport: { width: 1, height: 1, deviceScaleFactor: 1, mobile: false },
				size: { width: 1, height: 1 },
				layers: 1,
				text: 1,
				images: 1,
				vectors: 1,
				rasters: 1,
				autoLayoutFrames: 1,
				gridFrames: 1,
				absoluteFrames: 1,
				layoutFallbacks: Object.fromEntries(
					Array.from({ length: 13 }, (_, k) => [`CODE_${k}`, k]),
				),
				zOrder: "chrome" as const,
				truncated: false,
			})),
			fontPlan: null,
			warnings: Array.from({ length: 40 }, (_, i) => ({
				code: `WARN_${i}`,
				message: long,
				count: i,
				examples: [long.slice(0, 80), long.slice(0, 80), long.slice(0, 80)],
			})),
			outline: Array.from({ length: 60 }, (_, i) => ({
				depth: i % 4,
				name: long.slice(0, 60),
				type: "FRAME",
				layout: "VERTICAL",
				w: 1,
				h: 1,
				children: 1,
			})),
			timing: { totalMs: 1, browserMs: 1, captureMs: 1, buildMs: 0 },
		});
		expect(JSON.stringify(r).length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
		expect(r.source.url).toBe("https://example.com/a");
	});
});

describe("design-system snapping end to end (spec §10, §11.4)", () => {
	/** A file with a two-mode color collection and a spacing/radius collection. */
	function dsFigma(): MockFigma {
		const figma = new MockFigma({
			fonts: FONTS,
			fileKey: "file-a",
			fileName: "My file",
		});
		const color = {
			id: "C:color",
			name: "Color",
			modes: [
				{ modeId: "m:light", name: "Light" },
				{ modeId: "m:dark", name: "Dark" },
			],
			defaultModeId: "m:light",
			remote: false,
		};
		const space = {
			id: "C:space",
			name: "Space",
			modes: [{ modeId: "m:1", name: "Mode 1" }],
			defaultModeId: "m:1",
			remote: false,
		};
		figma.collections_.set(color.id, color);
		figma.collections_.set(space.id, space);
		const rgb = (r: number, g: number, b: number) => ({
			r: r / 255,
			g: g / 255,
			b: b / 255,
			a: 1,
		});
		const add = (
			id: string,
			col: string,
			name: string,
			type: string,
			scopes: string[],
			values: Record<string, Any>,
		) =>
			figma.variables_.set(id, {
				id,
				key: `k-${id}`,
				name,
				variableCollectionId: col,
				resolvedType: type,
				scopes,
				valuesByMode: values,
			});
		add("V:card", "C:color", "color/card", "COLOR", ["FRAME_FILL"], {
			"m:light": rgb(249, 250, 251),
			"m:dark": rgb(31, 41, 55),
		});
		add("V:alt", "C:color", "surface/alt", "COLOR", ["FRAME_FILL"], {
			"m:light": rgb(249, 250, 251),
			"m:dark": rgb(31, 41, 55),
		});
		add("V:brand", "C:color", "color/brand", "COLOR", ["ALL_SCOPES"], {
			"m:light": rgb(79, 70, 229),
			"m:dark": rgb(79, 70, 229),
		});
		add("V:border", "C:color", "color/border", "COLOR", ["STROKE_COLOR"], {
			"m:light": rgb(229, 231, 235),
			"m:dark": rgb(55, 65, 81),
		});
		add("V:r8", "C:space", "radius/md", "FLOAT", ["CORNER_RADIUS"], {
			"m:1": 8,
		});
		add("V:rfull", "C:space", "radius/full", "FLOAT", ["CORNER_RADIUS"], {
			"m:1": 9999,
		});
		add("V:s6", "C:space", "space/6", "FLOAT", ["GAP"], { "m:1": 24 });
		return figma;
	}
	const cards = new Map([
		[25, { "background-color": "--color-card" }],
		[29, { "background-color": "--color-card" }],
		[33, { "background-color": "--color-card" }],
	]);
	const allNodes = (figma: MockFigma) =>
		[...figma.nodes.values()].filter((n) => !n.removed);
	const boundFills = (figma: MockFigma, id: string) =>
		allNodes(figma).filter(
			(n) =>
				Array.isArray(n.fills) &&
				n.fills.some((p: Any) => p?.boundVariables?.color?.id === id),
		);

	it("binds fills, strokes, radii and spacing to the file's variables, using the cascade hint to choose", async () => {
		const figma = dsFigma();
		const { call } = setup({
			figmas: [figma],
			backend: {
				cascade: {
					hints: { hints: cards, partial: false },
					values: { "--color-card": "#f9fafb" },
				},
			},
		});
		const r = await call({ html: HTML });
		expect(r.isError).toBe(false);
		const t = r.data.tokens;
		expect(t.mode).toBe("bind");
		expect(t.hintSource).toBe("cascade");
		expect(t.coverage.color.bound).toBeGreaterThanOrEqual(4);
		expect(t.coverage.radius.bound).toBeGreaterThan(0);
		expect(t.coverage.spacing.bound).toBeGreaterThan(0);
		// The hinted cards bind color/card, never the same-valued surface/alt.
		expect(boundFills(figma, "V:card").length).toBe(3);
		expect(boundFills(figma, "V:alt")).toEqual([]);
		expect(boundFills(figma, "V:brand").length).toBeGreaterThan(0);
		expect(
			allNodes(figma).some(
				(n) =>
					Array.isArray(n.strokes) &&
					n.strokes.some(
						(p: Any) => p?.boundVariables?.color?.id === "V:border",
					),
			),
		).toBe(true);
		expect(allNodes(figma).some((n) => n.bound.topLeftRadius === "V:r8")).toBe(
			true,
		);
		expect(allNodes(figma).some((n) => n.bound.paddingLeft === "V:s6")).toBe(
			true,
		);
		// Pills bind radius/full by the pill rule (radius ≥ min(w,h)/2).
		expect(
			allNodes(figma).some((n) => n.bound.topLeftRadius === "V:rfull"),
		).toBe(true);
		expect(t.unmatched.length).toBeGreaterThan(0);
		expect(JSON.stringify(r.data).length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
	});

	it("dark captures pin the dark mode on every root frame and match against dark values", async () => {
		const figma = dsFigma();
		const { call } = setup({
			figmas: [figma],
			backend: { raws: [KITCHEN_DARK, KITCHEN_DARK] },
		});
		const r = await call({
			html: HTML,
			colorScheme: "dark",
			viewports: [{ width: 390 }, { width: 600 }],
		});
		expect(r.isError).toBe(false);
		expect(r.data.tokens.modesUsed).toContainEqual({
			collection: "Color",
			mode: "Dark",
			reason: "colorScheme",
		});
		const roots = r.data.frames.map((f: Any) => figma.nodes.get(f.nodeId));
		expect(roots).toHaveLength(2);
		for (const root of roots)
			expect(root?.explicitModes["C:color"]).toBe("m:dark");
	});

	it("dryRun and mode 'report' report coverage without binding anything", async () => {
		for (const args of [
			{ dryRun: true },
			{ designSystem: { mode: "report" } },
		]) {
			const figma = dsFigma();
			const { call } = setup({ figmas: [figma] });
			const r = await call({ html: HTML, ...args });
			expect(r.isError).toBe(false);
			expect(r.data.tokens.coverage.color.values).toBeGreaterThan(0);
			expect(r.data.tokens.coverage.color.bound).toBeGreaterThan(0);
			expect(boundFills(figma, "V:card")).toEqual([]);
			expect(allNodes(figma).some((n) => Object.keys(n.bound).length > 0)).toBe(
				false,
			);
		}
	});

	it("lists unchecked libraries without importing them, and mode 'off' skips the design system", async () => {
		const figma = dsFigma();
		figma.libraries = [{ libraryName: "Altitude", name: "Color", key: "lib1" }];
		figma.libraryVariables = {
			lib1: [{ key: "lk1", resolvedType: "COLOR", name: "x" }],
		};
		const { call } = setup({ figmas: [figma] });
		const r = await call({ html: HTML });
		expect(r.data.tokens.libraries).toEqual({
			available: [{ library: "Altitude", collection: "Color" }],
			checked: false,
		});
		expect(r.data.tokens.note).toContain("Altitude");
		expect(figma.importedKeys).toEqual([]);
		const off = await setup({ figmas: [dsFigma()] }).call({
			html: HTML,
			designSystem: { mode: "off" },
		});
		expect(off.data.tokens).toBeUndefined();
		const withLib = setup({ figmas: [figma] });
		const imported = await withLib.call({
			html: HTML,
			designSystem: { sources: ["local", "library"] },
		});
		expect(figma.importedKeys).toEqual(["lk1"]);
		expect(imported.data.tokens.libraries).toMatchObject({
			checked: true,
			imported: 1,
			failed: 0,
		});
		expect(imported.data.ai_instruction).toContain(
			"1 library variable references were added",
		);
	});

	it("falls back to the page matcher when Chrome's CSS domain is unavailable (hintSource page-matcher)", async () => {
		const { call, backend } = setup({
			figmas: [dsFigma()],
			backend: { cascade: { available: false } },
		});
		const r = await call({ html: HTML });
		expect(r.data.tokens.hintSource).toBe("page-matcher");
		const collect = backend.sessions[0]?.evaluations.find(
			(e) => e.name === "collectMain",
		);
		expect(collect?.args.pageMatcher).toBe(true);
	});
});

describe("review fixes (2026-11-28)", () => {
	const REMOVE_CONTAINER = "Delete the container to remove the import";
	const REMOVE_FRAMES = "delete only the frames listed by nodeId in frames[]";

	it.each([
		["the default (a new Section)", undefined, true],
		["parentId = the page", "page", false],
		["parentId = a frame (no Section by default)", "frame", false],
		["parentId = a frame, section:true (Section skipped)", "frame+section", false],
		["parentId = the person's own Section", "section", false],
		["section:false on the page", "nosection", false],
	])("container.createdByImport and the removal sentence: %s", async (_label, where, created) => {
		const { call, figma } = setup({ backend: { raws: [paragraphsRaw(4)] } });
		const board = figma.addNode("FRAME", "Board", figma.currentPage);
		figma.addNode("FRAME", "User content", board);
		const userSection = figma.addNode("SECTION", "Team section", figma.currentPage);
		const placement =
			where === "page"
				? { parentId: figma.currentPage.id }
				: where === "frame"
					? { parentId: board.id }
					: where === "frame+section"
						? { parentId: board.id, section: true }
						: where === "section"
							? { parentId: userSection.id }
							: where === "nosection"
								? { section: false }
								: undefined;
		const r = await call({ html: HTML, ...(placement ? { placement } : {}) });
		expect(r.isError).toBe(false);
		expect(r.data.container.createdByImport).toBe(created);
		if (created) {
			expect(r.data.ai_instruction).toContain(REMOVE_CONTAINER);
			expect(r.data.container.type).toBe("SECTION");
		} else {
			expect(r.data.ai_instruction).not.toContain(REMOVE_CONTAINER);
			expect(r.data.ai_instruction).toContain(REMOVE_FRAMES);
		}
	});

	it("frames[].name is the layer's real name with placement.name and no Section, in dry runs too", async () => {
		const { call, figma } = setup();
		const board = figma.addNode("FRAME", "Board", figma.currentPage);
		const dry = await call({ html: HTML, dryRun: true, placement: { parentId: board.id, name: "Landing" } });
		expect(dry.data.frames[0].name).toBe("Landing — 1440");
		expect(dry.data.outline[0].name).toBe("Landing — 1440");
		const r = await call({ html: HTML, placement: { parentId: board.id, name: "Landing" } });
		expect(r.data.frames[0].name).toBe(board.children[0]?.name);
		expect(r.data.frames[0].name).toBe("Landing — 1440");
	});

	it("a small totalTimeoutMs builds, with each chunk's timeout bounded by what the budget leaves", async () => {
		const { call, bridge } = setup({ backend: { raws: [paragraphsRaw(6)] } });
		const r = await call({ html: HTML, totalTimeoutMs: 60000 });
		expect(r.isError).toBe(false);
		const chunk = bridge.calls.find((c) => c.label.startsWith("build chunk"));
		expect(chunk?.timeoutMs).toBeLessThan(60000);
		expect(chunk?.timeoutMs).toBeGreaterThan(10000);
	});

	it("a chunk cut short by the call's budget is a TOTAL_TIMEOUT (not BUILD_TIMEOUT), cleaned up twice", async () => {
		const { call, bridge, figma } = setup({ backend: { raws: [paragraphsRaw(250)] } });
		bridge.envelopeHook = (c, env) =>
			c.label.startsWith("build chunk 1/")
				? { success: false, error: "Error: Execution timed out after 50000ms" }
				: env;
		const r = await call({ html: HTML, totalTimeoutMs: 60000 });
		expect(r.data.code).toBe("TOTAL_TIMEOUT");
		expect(bridge.labels().slice(-2)).toEqual(["cleanup (first pass)", "cleanup"]);
		expect(figma.tagged()).toEqual([]);
	});

	it("selectorAll that fills the frame cap at the first viewport names the viewports left out (FRAME_CAP)", async () => {
		const { call } = setup({
			mode: "cloud",
			backend: { raws: (args) => cardsRaw(6, args.maxRoots) },
		});
		const r = await call({
			html: HTML,
			selectors: [".card"],
			selectorAll: true,
			viewports: [{ width: 1440 }, { width: 390 }],
		});
		expect(r.isError).toBe(false);
		expect(r.data.frames).toHaveLength(6);
		const cap = r.data.warnings.find((w: Any) => w.code === "FRAME_CAP");
		expect(cap.message).toContain("390px wasn't captured");
	});

	it("hidden or nested matches aren't reported as capped", async () => {
		const { call } = setup({
			backend: {
				raws: (args) => {
					const raw = cardsRaw(3, args.maxRoots);
					// 5 matches, 2 hidden or inside another match: 3 roots, nothing cut by the cap.
					raw.counts = { rootMatches: 5, rootsCapped: 0 };
					return raw;
				},
			},
		});
		const r = await call({ html: HTML, selectors: [".card"], selectorAll: true, dryRun: true });
		expect(r.data.frames).toHaveLength(3);
		expect(r.data.warnings.map((w: Any) => w.code)).not.toContain("FRAME_CAP");
	});

	it("a placement node deleted during the capture → PARENT_INVALID, nothing left (not a success)", async () => {
		for (const section of [false, true]) {
			resetPipelineStateForTests();
			const figma = new MockFigma({ fonts: FONTS, fileKey: "file-a" });
			const parent = section
				? figma.addNode("SECTION", "Team section", figma.currentPage)
				: figma.addNode("FRAME", "Board", figma.currentPage);
			const { call } = setup({
				figmas: [figma],
				backend: {
					raws: () => {
						parent.remove();
						return KITCHEN;
					},
				},
			});
			const r = await call({ html: HTML, placement: { parentId: parent.id, section } });
			expect(r.isError).toBe(true);
			expect(r.data.code).toBe("PARENT_INVALID");
			expect(r.data.error).toContain("was deleted in Figma during the import");
			expect(figma.currentPage.children.filter((n) => !n.removed)).toEqual([]);
		}
	});

	it("library variables imported by the probe are named on every error, never 'Nothing was left'", async () => {
		const libFigma = () => {
			const f = new MockFigma({ fonts: FONTS, fileKey: "file-a" });
			f.libraries = [{ libraryName: "Brand", name: "Colors", key: "lib1" }];
			f.libraryVariables = {
				lib1: [
					{ key: "lk1", resolvedType: "COLOR", name: "a" },
					{ key: "lk2", resolvedType: "COLOR", name: "b" },
				],
			};
			return f;
		};
		const ds = { designSystem: { sources: ["local", "library"] } };
		// Cancelled during the capture, after the probe answered.
		const f1 = libFigma();
		const ctl = new AbortController();
		const one = setup({
			figmas: [f1],
			backend: {
				raws: () => {
					ctl.abort();
					return KITCHEN;
				},
			},
		});
		const r1 = await one.call({ html: HTML, ...ds }, { mcpReq: { signal: ctl.signal } });
		expect(f1.importedKeys).toEqual(["lk1", "lk2"]);
		expect(r1.data.code).toBe("CANCELLED");
		expect(r1.data.error).toBe(
			"Import cancelled. No layers were left in the file. 2 library variable references were added to this file to read their values.",
		);
		// Cancelled while the probe was still importing: the count is unknown, and said so.
		resetPipelineStateForTests();
		const f0 = libFigma();
		const zero = setup({ figmas: [f0] });
		const ctl0 = new AbortController();
		zero.bridge.envelopeHook = (c, env) => {
			if (c.label === "probe") ctl0.abort();
			return env;
		};
		const r0 = await zero.call({ html: HTML, ...ds }, { mcpReq: { signal: ctl0.signal } });
		expect(r0.data.error).toBe(
			"Import cancelled. No layers were left in the file. Library variable references may have been added to this file.",
		);
		// A browser failure, which otherwise carries no note.
		resetPipelineStateForTests();
		const two = setup({
			figmas: [libFigma()],
			backend: {
				raws: [KITCHEN],
				openError: new (require("../../src/core/html-import/errors").HtmlImportError)(
					"NAVIGATION_FAILED",
					"Couldn't load x: net::ERR_CONNECTION_REFUSED.",
				),
			},
		});
		const r2 = await two.call({ html: HTML, ...ds });
		expect(r2.data.code).toBe("NAVIGATION_FAILED");
		expect(r2.data.error).toContain("2 library variable references were added to this file");
	});

	it("fonts that failed to load are each listed with the runs drawn in the fallback", async () => {
		const figma = new MockFigma({
			fonts: FONTS,
			fileKey: "file-a",
			failingFonts: ["Inter|Bold", "Inter|Semi Bold"],
		});
		const { call } = setup({ figmas: [figma] });
		const r = await call({ html: HTML });
		expect(r.isError).toBe(false);
		const failed = r.data.fonts.substitutions.filter((s: Any) => s.reason === "load-failed");
		expect(failed.map((s: Any) => s.requested).sort()).toEqual(["Inter Bold", "Inter Semi Bold"]);
		for (const s of failed) expect(s.count).toBeGreaterThan(0);
		const used = new Map(r.data.fonts.used.map((u: Any) => [`${u.family} ${u.style}`, u.count]));
		for (const s of failed) expect(s.count).toBe(used.get(s.requested));
		const w = r.data.warnings.find((x: Any) => x.code === "FONT_LOAD_FAILED");
		expect([...w.examples].sort()).toEqual(["Inter Bold", "Inter Semi Bold"]);
		expect(r.data.warnings.map((x: Any) => x.code)).not.toContain("FONT_FALLBACK");
	});

	it("warns when frames land outside a clipping frame parent's visible area", async () => {
		const { call, figma } = setup();
		const board = figma.addNode("FRAME", "Desktop", figma.currentPage);
		board.resize(1440, 900);
		board.clipsContent = true;
		const header = figma.addNode("FRAME", "Header", board);
		header.resize(1440, 80);
		const r = await call({ html: HTML, placement: { parentId: board.id } });
		expect(r.isError).toBe(false);
		expect(r.data.warnings.map((w: Any) => w.code)).toContain("PLACED_OUTSIDE_PARENT_CLIP");
		const inside = await call({ html: HTML, dryRun: true, placement: { parentId: board.id, x: 0, y: 0 } });
		expect(inside.data.warnings.map((w: Any) => w.code)).not.toContain("PLACED_OUTSIDE_PARENT_CLIP");
	});
});

describe("attach-mode confirmation refusals", () => {
	const caps = {
		"io.modelcontextprotocol/clientCapabilities": { elicitation: {} },
	};
	it.each([
		["decline", { action: "decline" }, "The confirmation was declined"],
		["cancel", { action: "cancel" }, "The confirmation was dismissed"],
		["accept with proceed:false", { action: "accept", content: { proceed: false } }, "The confirmation was declined"],
	])("multi-round-trip: %s opens no tab and runs nothing past the probe", async (_l, answer, message) => {
		const { call, backend, bridge, figma } = setup({ backend: { raws: [KITCHEN], kind: "local-attach" } });
		const first = await call({ url: "https://example.com/" }, { mcpReq: { signal: new AbortController().signal, envelope: caps } });
		expect(first.raw.resultType).toBe("input_required");
		const key = Object.keys(first.raw.inputRequests)[0] as string;
		expect(key).toMatch(/^confirm_attach_/);
		bridge.calls.length = 0;
		const second = await call(
			{ url: "https://example.com/" },
			{ mcpReq: { signal: new AbortController().signal, envelope: caps, inputResponses: { [key]: answer } } },
		);
		expect(second.data).toMatchObject({ success: false, confirmed: false });
		expect(second.data.message).toContain(message);
		expect(backend.opened).toBe(0);
		expect(bridge.labels()).toEqual(["probe"]);
		expect(figma.currentPage.children).toEqual([]);
	});

	const libFigma = (over: { fileKey?: string | null; fileName?: string } = {}) => {
		const f = new MockFigma({ fonts: FONTS, fileKey: "file-a", fileName: "My file", ...over });
		f.libraries = [{ libraryName: "Altitude", name: "Color", key: "lib1" }];
		f.libraryVariables = {
			lib1: [
				{ key: "lk1", resolvedType: "COLOR", name: "a" },
				{ key: "lk2", resolvedType: "COLOR", name: "b" },
			],
		};
		return f;
	};
	const LIB = { designSystem: { sources: ["local", "library"] } };

	it.each([
		["decline", { action: "decline" }, "The confirmation was declined"],
		["cancel", { action: "cancel" }, "The confirmation was dismissed"],
		["accept with proceed:false", { action: "accept", content: { proceed: false } }, "The confirmation was declined"],
	])(
		"library sources: %s imports no library variable, so 'Nothing was changed in Figma' is true (review)",
		async (_l, answer, message) => {
			const figma = libFigma();
			const { call, backend } = setup({ figmas: [figma], backend: { raws: [KITCHEN], kind: "local-attach" } });
			const args = { url: "https://example.com/", ...LIB };
			const first = await call(args, { mcpReq: { signal: new AbortController().signal, envelope: caps } });
			expect(first.raw.resultType).toBe("input_required");
			// Asking wrote nothing: the probe before the question only reads.
			expect(figma.importedKeys).toEqual([]);
			const key = Object.keys(first.raw.inputRequests)[0] as string;
			const second = await call(args, {
				mcpReq: { signal: new AbortController().signal, envelope: caps, inputResponses: { [key]: answer } },
			});
			expect(second.data).toMatchObject({ success: false, confirmed: false });
			expect(second.data.message).toContain(message);
			expect(second.data.message).toContain("Nothing was changed in Figma.");
			expect(figma.importedKeys).toEqual([]);
			expect(figma.variables_.size).toBe(0);
			expect(backend.opened).toBe(0);
		},
	);

	it("library sources: once accepted, the library variables are imported (in the probed file) and used", async () => {
		const figma = libFigma();
		const other = libFigma({ fileKey: "file-b", fileName: "Other file" });
		const { call, backend, bridge } = setup({
			figmas: [figma, other],
			backend: { raws: [KITCHEN], kind: "local-attach" },
		});
		const args = { url: "https://example.com/", ...LIB };
		const first = await call(args, { mcpReq: { signal: new AbortController().signal, envelope: caps } });
		const key = Object.keys(first.raw.inputRequests)[0] as string;
		bridge.calls.length = 0;
		// The person switches files while the second round's question is still being answered.
		bridge.envelopeHook = (c, env, i) => {
			if (c.label === "probe" && i === 0) bridge.active = "file-b";
			return env;
		};
		const r = await call(args, {
			mcpReq: { signal: new AbortController().signal, envelope: caps, inputResponses: { [key]: { action: "accept", content: { proceed: true } } } },
		});
		expect(r.isError).toBe(false);
		expect(backend.opened).toBe(1);
		const labels = bridge.labels();
		expect(labels.slice(0, 2)).toEqual(["probe", "probe"]);
		// The second probe is pinned to the probed file, not the one that became active.
		expect(bridge.calls[1]?.fileKey).toBe("file-a");
		expect(figma.importedKeys).toEqual(["lk1", "lk2"]);
		expect(other.importedKeys).toEqual([]);
		expect(r.data.tokens.libraries).toMatchObject({ checked: true, imported: 2, failed: 0 });
		expect(r.data.ai_instruction).toContain("2 library variable references were added");
	});

	it("library sources without a fileKey: a file switched during the dialog gets nothing and the import stops (FILE_CHANGED)", async () => {
		const figma = libFigma({ fileKey: null, fileName: "My file" });
		const other = libFigma({ fileKey: "file-b", fileName: "Other file" });
		const { call, backend, bridge } = setup({
			figmas: [figma, other],
			backend: { raws: [KITCHEN], kind: "local-attach" },
		});
		bridge.envelopeHook = (c, env, i) => {
			if (c.label === "probe" && i === 0) bridge.active = "file-b";
			return env;
		};
		// No elicitation support: the confirmation step answers "unsupported" and the import goes on.
		const r = await call({ url: "https://example.com/", ...LIB });
		expect(r.isError).toBe(true);
		expect(r.data.code).toBe("FILE_CHANGED");
		expect(r.data.error).toContain("My file → Other file");
		// The probe refused before importing anything, so no library note is added.
		expect(r.data.error).not.toMatch(/library variable/i);
		expect(figma.importedKeys).toEqual([]);
		expect(other.importedKeys).toEqual([]);
		expect(backend.opened).toBe(0);
	});

	it.each([
		["decline", { action: "decline" }],
		["cancel", { action: "cancel" }],
		["accept with proceed:false", { action: "accept", content: { proceed: false } }],
	])("task mode: %s completes not-confirmed with no tab opened", async (_l, answer) => {
		installTasks(
			{ server: { setRequestHandler: () => undefined, registerCapabilities: () => undefined } } as never,
			defaultTaskStore,
		);
		const { call, backend, figma } = setup({ backend: { raws: [KITCHEN], kind: "local-attach" } });
		const ctx = {
			mcpReq: {
				signal: new AbortController().signal,
				envelope: {
					"io.modelcontextprotocol/clientCapabilities": {
						extensions: { [TASKS_EXTENSION_ID]: {} },
						elicitation: {},
					},
				},
			},
		};
		const r = await call({ url: "https://example.com/" }, ctx);
		const id = r.raw.taskId as string;
		const waitFor = async (pred: (t: Any) => boolean): Promise<Any> => {
			for (let i = 0; i < 300; i++) {
				const t = defaultTaskStore.get(id);
				if (t && pred(t)) return t;
				await new Promise((res) => setTimeout(res, 10));
			}
			throw new Error(`task stuck: ${JSON.stringify(defaultTaskStore.get(id))}`);
		};
		const asked = await waitFor((t) => t.status === "input_required");
		const key = Object.keys(asked.inputRequests)[0] as string;
		defaultTaskStore.update(id, { [key]: answer });
		const done = await waitFor((t) => t.status === "completed" || t.status === "failed");
		expect(done.status).toBe("completed");
		expect(JSON.parse(done.result.content[0].text)).toMatchObject({ success: false, confirmed: false });
		expect(backend.opened).toBe(0);
		expect(figma.currentPage.children).toEqual([]);
	});
});

describe("result size with many frames", () => {
	it("40 frames with long selectors, fidelity, tokens and warnings stay under 20 KB; every frame stays reachable by id", () => {
		const frames = Array.from({ length: 40 }, (_, i) => ({
			nodeId: `12:${1000 + i}`,
			name: `www.example-store.com — Desktop 1440 · product card number ${i}`,
			viewport: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
			selector: `main > section.products > div.grid > article.product-card:nth-of-type(${i}) ${"x".repeat(160)}`,
			size: { width: 1440, height: 5000 },
			layers: 123,
			text: 45,
			images: 12,
			vectors: 3,
			rasters: 0,
			autoLayoutFrames: 30,
			gridFrames: 2,
			absoluteFrames: 5,
			layoutFallbacks: { OVERLAP: 2, UNEVEN_GAPS: 1 },
			zOrder: "chrome" as const,
			truncated: false,
			fidelity: {
				similarity: 0.93,
				worstRegions: Array.from({ length: 5 }, () => ({ x: 900, y: 1200, width: 180, height: 240, mismatch: 0.61 })),
			},
		}));
		const r = buildResult({
			dryRun: false,
			source: { kind: "url", url: "https://example.com/", title: "Store" },
			container: { nodeId: "1:2", type: "SECTION", name: "HTML import · example.com", pageId: "0:1", pageName: "Page 1", createdByImport: true },
			frames,
			fontPlan: null,
			tokens: {
				mode: "bind",
				modesUsed: [],
				coverage: Object.fromEntries(
					["color", "spacing", "radius", "typography", "effect", "stroke", "size", "opacity"].map((k) => [k, { values: 100, bound: 50, exact: 40 }]),
				),
				unmatched: Array.from({ length: 20 }, (_, i) => ({ value: `#${String(i).padStart(6, "0")}`, usage: "fill", count: i, nearest: { name: "color/text/muted", distance: 2.1 }, examples: ["Card title", "Price"] })),
				drift: [],
				ambiguous: [],
				textStylesApplied: 0,
				effectStylesApplied: 0,
				hintSource: "cascade",
				libraries: { checked: false, imported: 0, available: [] },
			} as Any,
			warnings: Array.from({ length: 10 }, (_, i) => ({ code: `WARN_${i}`, message: "m".repeat(200), count: i })),
			timing: { totalMs: 1, browserMs: 1, captureMs: 1, buildMs: 1 },
		});
		expect(JSON.stringify(r).length).toBeLessThanOrEqual(RESULT_MAX_CHARS);
		const ids = [...r.frames.map((f) => f.nodeId), ...(r.moreFrames ?? []).map((f) => f.nodeId)];
		expect(ids).toEqual(frames.map((f) => f.nodeId));
	});
});
