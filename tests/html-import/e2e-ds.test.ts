/**
 * Real-Chrome check of design-system hints (html.md §4.4.10, §5.3.4, §16 e2e cascade.html case).
 * Skipped unless HTML_IMPORT_E2E=1 and a Chromium browser is discoverable. No Figma involved.
 *
 * Both hint paths run on the same page: Chrome's cascade (CSS.getMatchedStylesForNode) and the
 * in-page matcher (forced by a session whose cascadeAvailable() answers false). They must agree on
 * inheritance, @layer order and !important, and the hints must survive verification into
 * ds-match bindings.
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import {
	captureViewport,
	type ViewportCapture,
} from "../../src/core/html-import/capture-viewport";
import { planDesignSystem } from "../../src/core/html-import/ds-match";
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
import { planFontsForFrames } from "../../src/core/html-import/plan";
import type {
	CaptureSession,
	FrameSpec,
	RawCapture,
	SpecNode,
} from "../../src/core/html-import/types";
import { createUrlPolicy } from "../../src/core/html-import/url-policy";
import { WarningCollector } from "../../src/core/html-import/warnings";
import {
	collection,
	dsOptions,
	figmaColor,
	probeDs,
	variable,
} from "./ds-builders";

const PAGES = path.join(__dirname, "..", "fixtures", "html-import", "pages");
const enabled = process.env.HTML_IMPORT_E2E === "1";
const suite = enabled ? describe : describe.skip;

suite("e2e: real Chrome → design-system hints", () => {
	let session: CaptureSession | null = null;
	let skip = false;

	beforeAll(async () => {
		if ("error" in discoverBrowserCached()) {
			skip = true;
			return;
		}
		session = await createLocalCaptureBackend({ env: {} }).open({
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
		expect(liveChromeCountForTests()).toBe(0);
	}, 30_000);

	async function capture(
		page: string,
		pageMatcher: boolean,
	): Promise<{ cap: ViewportCapture; warnings: WarningCollector }> {
		if (!session) throw new Error("no session");
		const s = session;
		// Forcing the fallback: a view of the session whose CSS domain "isn't available".
		const bound: CaptureSession = pageMatcher
			? (new Proxy(s, {
					get(target, prop) {
						if (prop === "cascadeAvailable") return async () => false;
						const v = Reflect.get(target, prop);
						return typeof v === "function" ? v.bind(target) : v;
					},
				}) as CaptureSession)
			: s;
		const warnings = new WarningCollector();
		const cap = await captureViewport({
			session: bound,
			request: {
				mode: "local",
				limits: LIMITS.local,
				fullPage: true,
				expandScrollContainers: false,
				maxHeight: 16000,
				colorScheme: "light",
				selectors: [],
				selectorAll: false,
				exclude: [],
				hideOverlays: true,
				settleMs: 100,
				actions: [],
				javascript: true,
				freezeAnimations: true,
				rasterizeUnsupported: true,
				images: "embed",
				timeoutMs: 20_000,
			},
			viewport: {
				width: 1024,
				height: 768,
				name: "1024",
				deviceScaleFactor: 1,
				mobile: false,
			},
			target: {
				kind: "html",
				html: readFileSync(path.join(PAGES, page), "utf8"),
				documentUrl: DEFAULT_DOCUMENT_URL,
			},
			backendKind: "local-chrome",
			signal: new AbortController().signal,
			warnings,
			cascadeHints: true,
		});
		return { cap, warnings };
	}

	const idx = (raw: RawCapture, id: string): number => {
		const n = raw.nodes.find((x) => x.a?.id === id);
		if (!n) throw new Error(`no node #${id}`);
		return n.i;
	};
	/** The hint names for a node, from either path (cascade map or the matcher's vr). */
	function hintsAt(c: ViewportCapture, id: string): Record<string, string> {
		const i = idx(c.raw, id);
		if (c.hintSource === "cascade") return c.hints?.hints.get(i) ?? {};
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(c.raw.nodes[i]?.vr ?? {}))
			out[k] = v[0];
		return out;
	}
	const KEY: Record<string, string> = {
		color: "c",
		"background-color": "bg",
		"padding-top": "pt",
		"border-top-left-radius": "rtl",
		"border-top-color": "btc",
	};
	function normalized(c: ViewportCapture, id: string): Record<string, string> {
		const h = hintsAt(c, id);
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(h)) out[KEY[k] ?? k] = v;
		return out;
	}

	it.each([
		["cascade", false],
		["page-matcher", true],
	] as const)(
		"%s: inherited body color, @layer utilities over base, !important over inline, shorthands",
		async (source, forced) => {
			if (skip) return;
			const { cap } = await capture("cascade.html", forced);
			expect(cap.hintSource).toBe(source);
			expect(normalized(cap, "inherit")).toMatchObject({ c: "--fg" });
			expect(normalized(cap, "tw")).toMatchObject({ c: "--util" });
			expect(normalized(cap, "loud")).toMatchObject({ c: "--loud" });
			expect(normalized(cap, "card")).toMatchObject({
				bg: "--brand",
				pt: "--space-4",
				rtl: "--radius",
				btc: "--line",
			});
			expect(normalized(cap, "in-card")).toMatchObject({ c: "--muted" });
			if (source === "cascade") {
				const v = cap.hintValues?.get(idx(cap.raw, "card"));
				expect(v?.["padding-top"]).toBe("1rem");
				expect(v?.["background-color"]).toBe("#4f46e5");
			}
			// The redefined --brand under .theme-alt is a palette scope.
			const alt = cap.raw.nodes[idx(cap.raw, "alt")];
			expect(alt?.ps).toBeGreaterThanOrEqual(0);
			expect(cap.raw.palette.scopes[alt?.ps as number]?.vars).toContainEqual([
				"--brand",
				"#be185d",
			]);
			expect(cap.raw.rootFontPx).toBe(16);
		},
		60_000,
	);

	it("kitchen-sink: the primary buttons' background comes from --color-brand (hintSource cascade)", async () => {
		if (skip) return;
		const { cap } = await capture("kitchen-sink.html", false);
		expect(cap.hintSource).toBe("cascade");
		const buttons = cap.raw.nodes.filter(
			(n) =>
				n.tag === "button" &&
				/\bbtn\b/.test(n.a?.cls ?? "") &&
				!/secondary/.test(n.a?.cls ?? ""),
		);
		expect(buttons.length).toBeGreaterThan(0);
		for (const b of buttons)
			expect(cap.hints?.hints.get(b.i)?.["background-color"]).toBe(
				"--color-brand",
			);
	}, 60_000);

	it("verified hints reach ds-match: the hinted variable wins over a same-valued one", async () => {
		if (skip) return;
		const { cap, warnings } = await capture("cascade.html", false);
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
				viewport: {
					width: 1024,
					height: 768,
					name: "1024",
					deviceScaleFactor: 1,
					mobile: false,
				},
				frameIndex: 0,
				snapshot: cap.snapshot,
				hints: cap.hints,
				...(cap.hintValues ? { hintValues: cap.hintValues } : {}),
			},
			{
				autoLayout: "exact",
				simplify: "safe",
				maxLayers: 4000,
				rasterMaxCount: 30,
			},
		);
		const frames = res.frames;
		for (const f of frames)
			f.dsContext = {
				palette: cap.raw.palette,
				rootFontPx: cap.raw.rootFontPx ?? 16,
			};
		const col = collection("C:c", "Color");
		const brand = variable(col, "brand", "COLOR", figmaColor(79, 70, 229));
		const indigo = variable(
			col,
			"indigo/600",
			"COLOR",
			figmaColor(79, 70, 229),
		);
		const space = variable(col, "space/4", "FLOAT", 16);
		const other16 = variable(col, "size/16", "FLOAT", 16);
		const fontPlan = planFontsForFrames(frames, [["Inter", ["Regular"]]], {
			fontMap: [],
			fontFallback: "Inter",
		});
		const out = planDesignSystem(
			frames,
			{ ds: probeDs([col], [brand, indigo, space, other16]) },
			{
				designSystem: dsOptions(),
				colorScheme: "light",
				dryRun: false,
				fontPlan,
				hintSource: cap.hintSource,
			},
		);
		const cardSpec = find(
			frames[0]?.root,
			(n) => n.id === `f0:n${idx(cap.raw, "card")}`,
		) as FrameSpec | undefined;
		expect(cardSpec?.bind?.fills).toEqual([brand.id]);
		expect(cardSpec?.bind?.fields?.paddingTop).toBe(space.id);
		expect(out.tokens.hintSource).toBe("cascade");
	}, 60_000);
});

function find(
	n: SpecNode | undefined,
	pred: (n: SpecNode) => boolean,
): SpecNode | undefined {
	if (!n) return undefined;
	if (pred(n)) return n;
	if (n.type === "FRAME")
		for (const c of n.children) {
			const hit = find(c, pred);
			if (hit) return hit;
		}
	return undefined;
}
