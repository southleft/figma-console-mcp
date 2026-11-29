/**
 * One viewport's capture sequence (html.md §12.1 step 8, §4.4.6, §5.2): order of steps, the scroll
 * pass, warnings, collector failures and snapshot gating input. Runs over a recording fake session.
 */
import {
	type CaptureRequest,
	captureViewport,
	cascadeRequests,
	reportRawWarnings,
	tileClips,
} from "../../src/core/html-import/capture-viewport";
import type { HtmlImportError } from "../../src/core/html-import/errors";
import {
	DEFAULT_DOCUMENT_URL,
	LIMITS,
} from "../../src/core/html-import/limits";
import type {
	PrepareResult,
	RawCapture,
} from "../../src/core/html-import/types";
import { WarningCollector } from "../../src/core/html-import/warnings";
import { FakeSession } from "./fake-session";

function request(over: Partial<CaptureRequest> = {}): CaptureRequest {
	return {
		mode: "local",
		limits: LIMITS.local,
		fullPage: true,
		expandScrollContainers: false,
		maxHeight: 16_000,
		colorScheme: "light",
		selectors: [],
		selectorAll: false,
		exclude: [],
		hideOverlays: true,
		settleMs: 0,
		actions: [],
		javascript: true,
		freezeAnimations: true,
		rasterizeUnsupported: true,
		images: "embed",
		timeoutMs: 45_000,
		...over,
	};
}

function rawCapture(over: Partial<RawCapture> = {}): RawCapture {
	return {
		v: 1,
		url: "https://example.com/",
		title: "T",
		lang: "en",
		viewport: { w: 1440, h: 900, dpr: 1 },
		doc: { w: 1440, h: 3000 },
		canvas: { bg: "rgb(255, 255, 255)", from: "html" },
		roots: [0],
		nodes: [
			{
				i: 0,
				p: -1,
				k: "el",
				tag: "html",
				r: [0, 0, 1440, 3000],
				s: 0,
				sig: "1",
			},
		],
		styles: [{}],
		runStyles: [],
		svgs: [],
		images: [],
		palette: { root: [], scopes: [] },
		truncatedAt: [],
		overlaysHidden: [],
		counts: { visited: 42 },
		warnings: [],
		pseudoStyles: [],
		opacityHidden: [],
		...over,
	};
}

function prepared(over: Partial<PrepareResult> = {}): PrepareResult {
	return {
		docWidth: 1440,
		docHeight: 3000,
		scrollX: 0,
		scrollY: 0,
		htmlChars: -1,
		counts: {},
		overlaysHidden: [],
		freezeSheet: true,
		...over,
	};
}

function fakeSession(
	o: {
		scrollHeight?: number;
		raw?: unknown;
		prepare?: PrepareResult;
		scrollContainer?: unknown;
	} = {},
): FakeSession {
	const s = new FakeSession();
	s.routes.scrollMain = (args) => ({
		scrollHeight: o.scrollHeight ?? 3000,
		y: args.y,
	});
	s.routes.eagerMain = () => ({ images: 0 });
	s.routes.scrollContainerMain = () =>
		o.scrollContainer ?? { found: false, expanded: false, docHeight: 3000 };
	s.routes.prepareMain = () => o.prepare ?? prepared();
	s.routes.collectMain = () => JSON.stringify(o.raw ?? rawCapture());
	return s;
}

const viewport = {
	width: 1440,
	height: 900,
	name: "Desktop",
	deviceScaleFactor: 1,
	mobile: false,
};
const input = (
	session: FakeSession,
	over: Partial<CaptureRequest> = {},
	warnings = new WarningCollector(),
) => ({
	session,
	request: request(over),
	viewport,
	target: {
		kind: "html" as const,
		html: "<p>x</p>",
		documentUrl: DEFAULT_DOCUMENT_URL,
	},
	backendKind: "local-chrome" as const,
	signal: new AbortController().signal,
	warnings,
});

describe("captureViewport", () => {
	it("runs emulate → load → eager → scroll container → scroll pass → reset → PREPARE → COLLECTOR → snapshot", async () => {
		const s = fakeSession();
		const cap = await captureViewport(input(s));
		const order = s.log.filter((x) => x !== "scrollMain" && x !== "idle");
		expect(order).toEqual([
			"emulate",
			"load",
			"eagerMain",
			"scrollContainerMain",
			"prepareMain",
			"collectMain",
			"snapshot",
		]);
		expect(s.emulated[0]).toEqual({
			width: 1440,
			height: 900,
			deviceScaleFactor: 1,
			mobile: false,
			colorScheme: "light",
			reducedMotion: true,
			javascript: true,
		});
		expect(cap.raw.nodes.length).toBe(1);
		expect(cap.rawChars).toBe(JSON.stringify(rawCapture()).length);
		expect(cap.snapshot).toBeNull();
		expect(s.snapshotOptions[0]).toEqual({
			elementsVisited: 42,
			htmlChars: -1,
		});
	});

	// Found live: a 480 px mobile frame of a page with no viewport meta tag came out 1724 px tall
	// (the 980 px layout's height) with a false overflow warning.
	it("a mobile page with no viewport meta tag is laid out at the requested width, with a warning", async () => {
		const mobile = { width: 480, height: 844, name: "Narrow", deviceScaleFactor: 2, mobile: true };
		const run = async (layoutWidth: number) => {
			const s = fakeSession();
			s.routes[""] = () => layoutWidth; // window.innerWidth
			const warnings = new WarningCollector();
			await captureViewport({ ...input(s, {}, warnings), viewport: mobile });
			return { s, codes: warnings.list().map((w) => w.code) };
		};
		const noMeta = await run(980);
		expect(noMeta.s.emulated.map((e) => e.mobile)).toEqual([true, false]);
		expect(noMeta.s.emulated[1]).toMatchObject({ width: 480, height: 844, deviceScaleFactor: 2 });
		expect(noMeta.codes).toContain("NO_VIEWPORT_META");
		// With a viewport meta tag the layout is already 480 wide: nothing changes.
		const withMeta = await run(480);
		expect(withMeta.s.emulated.map((e) => e.mobile)).toEqual([true]);
		expect(withMeta.codes).not.toContain("NO_VIEWPORT_META");
	});

	it("scroll pass: steps of 0.8 × viewport to the bottom (sleeping in the driver), then back to top and idle", async () => {
		const s = fakeSession({ scrollHeight: 3000 });
		await captureViewport(input(s));
		const ys = s.evaluations
			.filter((e) => e.name === "scrollMain")
			.map((e) => e.args.y);
		// 720 px steps until y ≥ 3000, then 0 (scroll pass end) and 0 again (collect from the top).
		expect(ys).toEqual([0, 720, 1440, 2160, 2880, 3600, 0, 0]);
		expect(s.idleCalls[0]).toEqual({
			quietMs: 500,
			maxMs: 3000,
			maxInflight: 0,
		});
	});

	it("caps the scroll pass at maxHeight and skips it for short pages and selector captures", async () => {
		const tall = fakeSession({ scrollHeight: 100_000 });
		await captureViewport(input(tall, { maxHeight: 2000 }));
		expect(
			tall.evaluations
				.filter((e) => e.name === "scrollMain")
				.map((e) => e.args.y),
		).toEqual([0, 720, 1440, 2160, 0, 0]);
		const short = fakeSession({ scrollHeight: 900 });
		await captureViewport(input(short));
		expect(
			short.evaluations
				.filter((e) => e.name === "scrollMain")
				.map((e) => e.args.y),
		).toEqual([0, 0, 0]);
		const sel = fakeSession({ raw: rawCapture({ rootSelectors: [".card"] }) });
		await captureViewport(input(sel, { selectors: [".card"] }));
		expect(
			sel.evaluations
				.filter((e) => e.name === "scrollMain")
				.map((e) => e.args.y),
		).toEqual([0]);
		expect(
			sel.evaluations.find((e) => e.name === "collectMain")?.args.roots,
		).toEqual([".card"]);
	});

	it("passes the request's limits and options to PREPARE and COLLECTOR (Cloud measures HTML for gating)", async () => {
		const s = fakeSession({ prepare: prepared({ htmlChars: 1234 }) });
		await captureViewport(
			input(s, {
				mode: "cloud",
				limits: LIMITS.cloud,
				exclude: [".chat"],
				hideOverlays: false,
				javascript: false,
			}),
		);
		const prep = s.evaluations.find((e) => e.name === "prepareMain")?.args;
		expect(prep).toEqual({
			freeze: true,
			exclude: [".chat"],
			hideOverlays: false,
			roots: null,
			measureHtml: true,
			maxTransformed: 2000,
		});
		const col = s.evaluations.find((e) => e.name === "collectMain")?.args;
		expect(col).toMatchObject({
			maxElements: LIMITS.cloud.elementsVisitedMax,
			maxBytes: LIMITS.cloud.rawCaptureMaxBytes,
			maxRoots: LIMITS.cloud.frameMaxCount,
			rasterMaxCount: LIMITS.cloud.rasterMaxCount,
			javascript: false,
			pageMatcher: false,
		});
		expect(col.styleKeys.element.length).toBeGreaterThan(50);
		expect(s.snapshotOptions[0]).toEqual({
			elementsVisited: 42,
			htmlChars: 1234,
		});
	});

	it("reports inner scroll containers, the freeze being blocked, hidden overlays and collector warnings", async () => {
		const warnings = new WarningCollector();
		const s = fakeSession({
			scrollContainer: {
				found: true,
				name: "#content",
				expanded: false,
				docHeight: 900,
			},
			prepare: prepared({
				freezeSheet: false,
				overlaysHidden: ["#cookie", "div.modal"],
			}),
			raw: rawCapture({
				warnings: [
					"CROSS_ORIGIN_IFRAME:#ad",
					"CROSS_ORIGIN_IFRAME:#map",
					"TRUNCATED_LAYERS",
					"bad code",
				],
			}),
		});
		await captureViewport(input(s, {}, warnings));
		const byCode = Object.fromEntries(warnings.list().map((w) => [w.code, w]));
		expect(byCode.INNER_SCROLL_CONTAINER?.message).toContain(
			"expandScrollContainers: true",
		);
		expect(byCode.FREEZE_PARTIAL).toBeDefined();
		expect(byCode.OVERLAYS_HIDDEN).toMatchObject({
			count: 2,
			examples: ["#cookie", "div.modal"],
		});
		expect(byCode.CROSS_ORIGIN_IFRAME).toMatchObject({
			count: 2,
			examples: ["#ad", "#map"],
		});
		expect(byCode.TRUNCATED_LAYERS).toBeDefined();
		expect(Object.keys(byCode)).not.toContain("bad code");

		const expanded = new WarningCollector();
		await captureViewport(
			input(
				fakeSession({
					scrollContainer: {
						found: true,
						name: "main",
						expanded: true,
						docHeight: 4000,
					},
				}),
				{ expandScrollContainers: true },
				expanded,
			),
		);
		expect(expanded.has("SCROLL_CONTAINER_EXPANDED")).toBe(true);
	});

	it("runs actions after the scroll pass and keeps the scroll for a hover (ACTION_SCROLLED)", async () => {
		const warnings = new WarningCollector();
		const s = fakeSession({ prepare: prepared({ scrollY: 640 }) });
		s.routes.elementRectMain = () => ({
			x: 5,
			y: 5,
			w: 1,
			h: 1,
			tag: "a",
			type: "",
			autocomplete: "",
			frame: false,
		});
		await captureViewport(
			input(s, { actions: [{ type: "hover", selector: ".menu" }] }, warnings),
		);
		expect(s.log.indexOf("dispatch:mouseMove")).toBeGreaterThan(
			s.log.lastIndexOf("scrollContainerMain"),
		);
		expect(s.log.indexOf("dispatch:mouseMove")).toBeLessThan(
			s.log.indexOf("prepareMain"),
		);
		// No scroll-to-top between the hover and PREPARE.
		const afterHover = s.log.slice(
			s.log.indexOf("dispatch:mouseMove"),
			s.log.indexOf("prepareMain"),
		);
		expect(afterHover).not.toContain("scrollMain");
		expect(warnings.has("ACTION_SCROLLED")).toBe(true);
	});

	it("maps collector failures and an invalid exclude selector to selector errors", async () => {
		const failing = (raw: unknown) =>
			captureViewport(input(fakeSession({ raw }), { selectors: [".x"] }));
		const err = async (p: Promise<unknown>) =>
			(await p.then(
				() => null,
				(e: unknown) => e,
			)) as HtmlImportError;
		expect(
			(
				await err(
					failing({
						v: 1,
						error: { code: "SELECTOR_NOT_FOUND", selector: ".x" },
					}),
				)
			).message,
		).toBe("No element matches `.x` at 1440px.");
		expect(
			(
				await err(
					failing({ v: 1, error: { code: "SELECTOR_HIDDEN", selector: ".x" } }),
				)
			).code,
		).toBe("SELECTOR_NOT_FOUND");
		expect(
			(
				await err(
					failing({
						v: 1,
						error: { code: "SELECTOR_INVALID", selector: "[[" },
					}),
				)
			).code,
		).toBe("SELECTOR_INVALID");
		const bad = await err(
			captureViewport(
				input(fakeSession({ prepare: prepared({ invalidSelector: "!!" }) })),
			),
		);
		expect(bad.code).toBe("SELECTOR_INVALID");
		expect(bad.message).toBe("`!!` isn't a valid CSS selector.");
	});

	it("passes waitForSelector to load and stops when cancelled", async () => {
		const s = fakeSession();
		await captureViewport(
			input(s, { waitForSelector: "#app", settleMs: 250, timeoutMs: 9000 }),
		);
		expect(s.loads[0]?.o).toMatchObject({
			waitForSelector: "#app",
			settleMs: 250,
			timeoutMs: 9000,
		});
		const ac = new AbortController();
		ac.abort();
		const e = await captureViewport({
			...input(fakeSession()),
			signal: ac.signal,
		}).catch((x: unknown) => x);
		expect((e as HtmlImportError).code).toBe("CANCELLED");
	});
});

describe("cascade hints (§4.4.10)", () => {
	const hinted = () =>
		rawCapture({
			nodes: [
				{
					i: 0,
					p: -1,
					k: "el",
					tag: "html",
					r: [0, 0, 1440, 3000],
					s: 0,
					sig: "1",
				},
				{
					i: 1,
					p: 0,
					k: "el",
					tag: "div",
					r: [0, 0, 200, 100],
					s: 1,
					sig: "2",
					text: {
						chars: "Hi",
						runs: [[0, 2, 0, 1]],
						lines: 1,
						rect: [0, 0, 20, 20],
						ta: "start",
						ti: "0px",
						ws: "normal",
					},
				},
				{
					i: 2,
					p: 0,
					k: "text",
					tag: "#text",
					r: [0, 0, 1, 1],
					s: 0,
					sig: "1",
				},
			],
			styles: [
				{},
				{
					bg: "rgb(255, 255, 255)",
					pt: "16px",
					btw: "1px",
					bts: "solid",
					btc: "rgb(0, 0, 0)",
					rtl: "8px",
					rg: "normal",
					cg: "12px",
					sh: "rgba(0, 0, 0, 0.1) 0px 1px 3px 0px",
				},
			],
			runStyles: [{ c: "rgb(17, 24, 39)", tfc: "rgb(17, 24, 39)" }],
		});

	it("builds one request per tagged node with bindable values (element and text properties)", () => {
		expect(cascadeRequests(hinted())).toEqual([
			{
				index: 1,
				sig: "2",
				props: [
					"background-color",
					"border-top-color",
					"border-top-width",
					"padding-top",
					"column-gap",
					"border-top-left-radius",
					"box-shadow",
					"color",
					"font-size",
					"line-height",
					"letter-spacing",
					"font-family",
					"font-weight",
				],
			},
		]);
	});

	it("cascade available: checks before COLLECTOR, asks Chrome after the snapshot, verifies with VAR_RESOLVE", async () => {
		const s = fakeSession({ raw: hinted() });
		s.cascadeResult = {
			hints: new Map([[1, { "background-color": "--bg", color: "--fg" }]]),
			partial: false,
		};
		s.routes.varResolveMain = (args) =>
			(args.pairs as Array<[number, string]>).map((p) =>
				p[1] === "--bg" ? "#fff" : "#111827",
			);
		const cap = await captureViewport({ ...input(s), cascadeHints: true });
		const order = s.log.filter(
			(x) =>
				!["scrollMain", "idle", "eagerMain", "scrollContainerMain"].includes(x),
		);
		expect(order).toEqual([
			"emulate",
			"load",
			"prepareMain",
			"cascadeAvailable",
			"collectMain",
			"snapshot",
			"cascadeHints",
			"varResolveMain",
		]);
		expect(
			s.evaluations.find((e) => e.name === "collectMain")?.args.pageMatcher,
		).toBe(false);
		expect(s.cascadeRequests[0]?.map((r) => r.index)).toEqual([1]);
		expect(cap.hintSource).toBe("cascade");
		expect(cap.hints?.hints.get(1)).toEqual({
			"background-color": "--bg",
			color: "--fg",
		});
		expect(cap.hintValues?.get(1)).toEqual({
			"background-color": "#fff",
			color: "#111827",
		});
	});

	it("cascade unavailable: COLLECTOR runs the page matcher with the cross-origin sheet texts", async () => {
		const s = fakeSession();
		s.cascadeOk = false;
		s.sheets = [
			{ href: "https://cdn.example/a.css", text: ".a{color:var(--a)}" },
		];
		const cap = await captureViewport({ ...input(s), cascadeHints: true });
		const col = s.evaluations.find((e) => e.name === "collectMain")?.args;
		expect(col.pageMatcher).toBe(true);
		expect(col.extraSheets).toEqual(s.sheets);
		expect(s.log).not.toContain("cascadeHints");
		expect(cap.hintSource).toBe("page-matcher");
		expect(cap.hints).toBeNull();
	});

	it("off: no availability check, no hints (hintSource none); partial passes warn VAR_ATTRIBUTION_PARTIAL", async () => {
		const off = fakeSession();
		const cap = await captureViewport(input(off));
		expect(off.log).not.toContain("cascadeAvailable");
		expect(cap.hintSource).toBe("none");
		const warnings = new WarningCollector();
		const s = fakeSession({ raw: hinted() });
		s.cascadeResult = { hints: new Map(), partial: true };
		await captureViewport({ ...input(s, {}, warnings), cascadeHints: true });
		expect(warnings.list().map((w) => w.code)).toContain(
			"VAR_ATTRIBUTION_PARTIAL",
		);
		const raw = new WarningCollector();
		reportRawWarnings({ warnings: ["VAR_ATTRIBUTION_PARTIAL"] }, raw);
		expect(raw.list()[0]?.message).toMatch(/custom property/);
	});
});

describe("helpers", () => {
	it("tileClips splits tall clips at 4096 output pixels", () => {
		expect(tileClips({ x: 0, y: 0, width: 400, height: 5000 }, 2)).toEqual([
			{ x: 0, y: 0, width: 400, height: 2048 },
			{ x: 0, y: 2048, width: 400, height: 2048 },
			{ x: 0, y: 4096, width: 400, height: 904 },
		]);
		expect(tileClips({ x: 0, y: 10, width: 400, height: 100 }, 1)).toEqual([
			{ x: 0, y: 10, width: 400, height: 100 },
		]);
	});

	it("reportRawWarnings folds codes and examples and ignores malformed entries", () => {
		const w = new WarningCollector();
		reportRawWarnings(
			{
				warnings: [
					"RASTER_CAP",
					"RASTER_CAP",
					"SVG_CAP:x",
					"lower",
					"NEW_CODE:y",
				],
			},
			w,
		);
		expect(w.count("RASTER_CAP")).toBe(2);
		expect(w.list().find((x) => x.code === "NEW_CODE")?.examples).toEqual([
			"y",
		]);
		expect(w.has("lower")).toBe(false);
	});
});
