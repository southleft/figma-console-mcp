/**
 * Input schema and argument resolution for figma_import_html (spec §2.3).
 *
 * The schema is Gemini-safe: no z.any, no z.record, no unions of objects, a cap on every string,
 * number and array. It is built per mode: Cloud leaves out `fileKey` and the file:// wording, since
 * those can only fail there (integration D6), and uses Cloud's own defaults for the two values whose
 * Local defaults exceed a Cloud cap.
 *
 * validateImportArgs() re-parses with the mode's schema (handlers can be reached on SDKs that skip
 * validation), runs the cross-field checks, lists every problem in one INVALID_INPUT, and returns
 * the resolved ImportRequest with Cloud clamps applied and reported as CLAMPED warnings.
 */

import { z } from "zod";
import { invalidInputError } from "./errors.js";
import {
	DEFAULT_DOCUMENT_URL,
	DEFAULTS,
	defaultViewportHeight,
	LIMITS,
	SCHEMA_BOUNDS,
} from "./limits.js";
import type {
	ActionSpec,
	ImportMode,
	ImportRequest,
	ImportTargetSpec,
	ResolvedDesignSystem,
	ResolvedViewport,
} from "./types.js";
import type { WarningCollector } from "./warnings.js";

const B = SCHEMA_BOUNDS;

const viewport = z.object({
	width: z
		.number()
		.int()
		.min(B.viewportWidthMin)
		.max(B.viewportWidthMax)
		.describe("CSS px viewport width, e.g. 1440, 768, 390."),
	height: z
		.number()
		.int()
		.min(B.viewportHeightMin)
		.max(B.viewportHeightMax)
		.optional()
		.describe(
			"Viewport height (affects 100vh sections). Default: 900 for width ≥ 1024, 1024 for 768–1023, 844 below.",
		),
	name: z
		.string()
		.max(60)
		.optional()
		.describe("Frame label, e.g. 'Desktop'. Default: the width."),
	deviceScaleFactor: z
		.number()
		.min(1)
		.max(3)
		.optional()
		.describe(
			"Device pixel ratio for responsive images and rasterized parts. Default 1 (2 when mobile).",
		),
	mobile: z
		.boolean()
		.optional()
		.describe(
			"Emulate a phone (touch, mobile UA, meta viewport). Default: width < 768.",
		),
});

const ACTION_KEYS = [
	"Enter",
	"Escape",
	"Tab",
	"Space",
	"ArrowDown",
	"ArrowUp",
	"ArrowLeft",
	"ArrowRight",
] as const;

const action = z.object({
	type: z.enum([
		"click",
		"hover",
		"focus",
		"type",
		"press",
		"wait",
		"waitFor",
		"scrollTo",
	]),
	selector: z
		.string()
		.max(B.selectorMaxChars)
		.optional()
		.describe("CSS selector (click, hover, focus, type, waitFor, scrollTo)."),
	text: z
		.string()
		.max(500)
		.optional()
		.describe(
			"Text to type (type). Password and payment-card fields are refused.",
		),
	key: z.enum(ACTION_KEYS).optional(),
	ms: z
		.number()
		.int()
		.min(0)
		.max(10_000)
		.optional()
		.describe("Milliseconds (wait)."),
	y: z
		.number()
		.int()
		.min(0)
		.max(40_000)
		.optional()
		.describe("Scroll position in px (scrollTo without selector)."),
	timeoutMs: z
		.number()
		.int()
		.min(100)
		.max(30_000)
		.optional()
		.describe("waitFor timeout. Default 5000."),
});

const designSystem = z
	.object({
		mode: z
			.enum(["bind", "report", "off"])
			.optional()
			.default("bind")
			.describe(
				"bind = bind matching variables/styles; report = only report coverage; off = skip.",
			),
		sources: z
			.array(z.enum(["local", "library"]))
			.max(2)
			.optional()
			.describe(
				"Where tokens come from. Default ['local']. 'library' imports up to maxLibraryVariables variables from libraries enabled in this file to read their values; this adds references to them in the file.",
			),
		allowLibraryImport: z
			.boolean()
			.optional()
			.describe(
				"With dryRun or mode 'report': allow importing library variables to read their values. Default false (libraries are listed as not checked).",
			),
		colorTolerance: z
			.number()
			.min(0)
			.max(10)
			.optional()
			.describe(
				"Max CIEDE2000 distance for a color match. Default 1 (imperceptible). 0 = exact.",
			),
		lengthTolerance: z
			.number()
			.min(0)
			.max(4)
			.optional()
			.describe(
				"Max px difference for spacing/radius/stroke matches. Default 0.5.",
			),
		bindSizes: z
			.boolean()
			.optional()
			.describe(
				"Also bind fixed width/height to WIDTH_HEIGHT variables. Default false.",
			),
		bindOnNameMatch: z
			.boolean()
			.optional()
			.describe(
				"Bind when a CSS var name matches a Figma variable even if values differ (Figma value wins). Default false; mismatches are reported as drift.",
			),
		textStyles: z
			.boolean()
			.optional()
			.describe("Apply matching local text styles. Default true."),
		effectStyles: z
			.boolean()
			.optional()
			.describe("Apply matching local effect styles. Default true."),
		modes: z
			.array(
				z.object({
					collection: z.string().max(200),
					mode: z.string().max(200),
				}),
			)
			.max(10)
			.optional()
			.describe(
				"Mode to match against per collection, e.g. [{collection:'Theme', mode:'Dark'}]. Default: a mode named like the colorScheme, else the collection default.",
			),
		maxLibraryVariables: z
			.number()
			.int()
			.min(0)
			.max(2000)
			.optional()
			.describe("Cap for 'library'. Default 500."),
	})
	.optional();

const placement = z
	.object({
		parentId: z
			.string()
			.max(100)
			.optional()
			.describe(
				"Page, Section or Frame to place the import in. Default: clear space on the current page.",
			),
		x: z.number().min(-B.coordinateAbs).max(B.coordinateAbs).optional(),
		y: z.number().min(-B.coordinateAbs).max(B.coordinateAbs).optional(),
		section: z
			.boolean()
			.optional()
			.describe(
				"Wrap the frames in a new Section. Default true when no parentId.",
			),
		name: z
			.string()
			.max(120)
			.optional()
			.describe("Section/frame base name. Default: page host or title."),
	})
	.optional();

function baseShape(isRemoteMode: boolean) {
	const limits = LIMITS[isRemoteMode ? "cloud" : "local"];
	return {
		url: z
			.string()
			.max(B.urlMaxChars)
			.optional()
			.describe(
				isRemoteMode
					? "Page to capture: a public http(s) URL."
					: "Page to capture: http(s). Local Mode also allows localhost and, when FIGMA_HTML_IMPORT_FILE_ROOTS is set, file:// inside those folders.",
			),
		html: z
			.string()
			.max(B.htmlMaxChars)
			.optional()
			.describe(
				"HTML document to render instead of a URL (pass url or html, not both).",
			),
		baseUrl: z
			.string()
			.max(B.urlMaxChars)
			.optional()
			.describe(
				"With html: origin/base for relative URLs (CSS, images). Default: an offline placeholder origin.",
			),
		viewports: z
			.array(viewport)
			.min(1)
			.max(B.viewportsMax)
			.optional()
			.describe("Default [{ width: 1440 }]."),
		fullPage: z
			.boolean()
			.optional()
			.default(DEFAULTS.fullPage)
			.describe(
				"Capture the full scroll height (up to maxHeight). false = the first viewport only.",
			),
		expandScrollContainers: z
			.boolean()
			.optional()
			.default(DEFAULTS.expandScrollContainers)
			.describe(
				"For app shells that scroll an inner element instead of the page: expand that element to its full content height before capturing.",
			),
		maxHeight: z
			.number()
			.int()
			.min(B.maxHeightMin)
			.max(B.maxHeightMax)
			.optional()
			.default(DEFAULTS.maxHeight),
		colorScheme: z
			.enum(["light", "dark"])
			.optional()
			.default(DEFAULTS.colorScheme),
		selectors: z
			.array(z.string().max(B.selectorMaxChars))
			.max(B.selectorsMax)
			.optional()
			.describe(
				"Capture these elements as separate frames instead of the whole page.",
			),
		selectorAll: z
			.boolean()
			.optional()
			.default(DEFAULTS.selectorAll)
			.describe(
				"Use every match of each selector, not just the first. Frames beyond the per-call cap (40 Local, 6 Cloud) are dropped with a warning.",
			),
		exclude: z
			.array(z.string().max(B.selectorMaxChars))
			.max(B.selectorsMax)
			.optional()
			.describe("Elements to leave out (chat widgets, banners)."),
		hideOverlays: z
			.boolean()
			.optional()
			.default(DEFAULTS.hideOverlays)
			.describe(
				"Hide cookie/consent banners and modal overlays that cover the page.",
			),
		waitForSelector: z
			.string()
			.max(B.selectorMaxChars)
			.optional()
			.describe("Wait for this element before capturing."),
		settleMs: z
			.number()
			.int()
			.min(0)
			.max(10_000)
			.optional()
			.default(DEFAULTS.settleMs)
			.describe("Extra wait after load and after actions."),
		actions: z
			.array(action)
			.max(B.actionsMax)
			.optional()
			.describe(
				"Steps to run before capture, to reach a state (open a menu, hover a button, fill a field).",
			),
		javascript: z
			.boolean()
			.optional()
			.default(DEFAULTS.javascript)
			.describe(
				"Run the page's JavaScript. false renders static HTML/CSS only.",
			),
		freezeAnimations: z
			.boolean()
			.optional()
			.default(DEFAULTS.freezeAnimations)
			.describe("Jump CSS animations/transitions to their end state."),
		autoLayout: z
			.enum(["exact", "relaxed", "off"])
			.optional()
			.default(DEFAULTS.autoLayout)
			.describe(
				"exact: auto layout only where it reproduces the page within 1px; relaxed: within 4px; off: absolute positions everywhere.",
			),
		simplify: z
			.enum(["none", "safe", "aggressive"])
			.optional()
			.default(DEFAULTS.simplify)
			.describe("Collapse wrapper elements that add nothing visible."),
		images: z
			.enum(["embed", "placeholder", "skip"])
			.optional()
			.default(DEFAULTS.images),
		rasterizeUnsupported: z
			.boolean()
			.optional()
			.default(DEFAULTS.rasterizeUnsupported)
			.describe(
				"Screenshot what Figma can't represent (canvas, video, cross-origin iframes, native checkboxes, CSS filters) as image layers.",
			),
		maxLayers: z
			.number()
			.int()
			.min(B.maxLayersMin)
			.max(B.maxLayersMax)
			.optional()
			.default(limits.maxLayersDefault)
			.describe(
				"Layer budget per frame; deeper content beyond it is rasterized. Cloud Mode caps this at 3000.",
			),
		includeReferenceScreenshot: z
			.boolean()
			.optional()
			.default(DEFAULTS.includeReferenceScreenshot)
			.describe(
				"Add the browser screenshot as a hidden, locked layer for comparison.",
			),
		verifyFidelity: z
			.boolean()
			.optional()
			.default(DEFAULTS.verifyFidelity)
			.describe(
				"After building, compare a Figma export with the browser screenshot and return a similarity score and the worst regions.",
			),
		designSystem,
		fontFallback: z
			.string()
			.max(100)
			.optional()
			.describe(
				"Font family used when none in the page's font stack exists in Figma. Default Inter.",
			),
		fontMap: z
			.array(z.object({ from: z.string().max(100), to: z.string().max(100) }))
			.max(50)
			.optional()
			.describe(
				"Explicit family substitutions, e.g. [{from:'Söhne', to:'Inter'}].",
			),
		placement,
		timeoutMs: z
			.number()
			.int()
			.min(B.timeoutMsMin)
			.max(B.timeoutMsMax)
			.optional()
			.default(limits.timeoutMsDefault)
			.describe(
				"Max time to load and capture each viewport. Cloud Mode caps this at 50000.",
			),
		totalTimeoutMs: z
			.number()
			.int()
			.min(B.totalTimeoutMsMin)
			.max(B.totalTimeoutMsMax)
			.optional()
			.default(limits.totalTimeoutMsDefault)
			.describe(
				"Max time for the whole call (capture + build). Cloud Mode caps this at 240000.",
			),
		onError: z
			.enum(["cleanup", "keep"])
			.optional()
			.default(DEFAULTS.onError)
			.describe(
				"If building fails midway: remove what was created (default) or keep it.",
			),
		dryRun: z
			.boolean()
			.optional()
			.default(DEFAULTS.dryRun)
			.describe(
				"Capture and analyze only; report counts, fonts and token coverage without writing to Figma.",
			),
	};
}

const fileKeyField = z
	.string()
	.max(200)
	.optional()
	.describe(
		"Local Mode only. Build in this connected file instead of the active one.",
	);

/** Local schema (the superset). */
export const importHtmlInput = z.object({
	...baseShape(false),
	fileKey: fileKeyField,
});
/** Cloud schema: no fileKey, no file:// wording, Cloud defaults (integration D6). */
export const importHtmlInputCloud = z.object(baseShape(true));

/** The tool's input schema for one mode. */
export function buildImportHtmlInput(o: { isRemoteMode?: boolean } = {}) {
	return o.isRemoteMode ? importHtmlInputCloud : importHtmlInput;
}

/** Arguments as a caller may send them (everything optional). */
export type ImportHtmlArgs = z.input<typeof importHtmlInput>;
/** Arguments after schema parsing (defaults applied). */
export type ImportHtmlParsed = z.output<typeof importHtmlInput>;

function issuePath(path: ReadonlyArray<PropertyKey>): string {
	if (path.length === 0) return "arguments";
	return path
		.map((p) => (typeof p === "number" ? `[${p}]` : String(p)))
		.join(".")
		.replace(/\.\[/g, "[");
}

const ACTION_NEEDS: Record<ActionSpec["type"], string> = {
	click: "a selector",
	hover: "a selector",
	focus: "a selector",
	waitFor: "a selector",
	type: "a selector and text",
	press: "a key",
	wait: "ms",
	scrollTo: "a selector or y",
};

function actionIsComplete(a: ActionSpec): boolean {
	const has = (s: string | undefined): boolean =>
		typeof s === "string" && s.trim() !== "";
	switch (a.type) {
		case "click":
		case "hover":
		case "focus":
		case "waitFor":
			return has(a.selector);
		case "type":
			return has(a.selector) && typeof a.text === "string";
		case "press":
			return a.key !== undefined;
		case "wait":
			return a.ms !== undefined;
		case "scrollTo":
			return has(a.selector) || a.y !== undefined;
		default:
			return false;
	}
}

function given(s: string | undefined): s is string {
	return typeof s === "string" && s.trim() !== "";
}

/** Cross-field problems (spec §2.3), one sentence each. */
export function crossFieldProblems(
	args: ImportHtmlParsed,
	mode: ImportMode,
): string[] {
	const problems: string[] = [];
	const limits = LIMITS[mode];
	const hasUrl = given(args.url);
	const hasHtml = typeof args.html === "string" && args.html.length > 0;
	if (hasUrl === hasHtml)
		problems.push(hasUrl ? "Pass url or html, not both." : "Pass url or html.");
	if (given(args.baseUrl) && !hasHtml)
		problems.push("baseUrl only applies with html.");

	(args.actions ?? []).forEach((a, i) => {
		if (!actionIsComplete(a))
			problems.push(`actions[${i}] (${a.type}) needs ${ACTION_NEEDS[a.type]}.`);
	});

	const selectorCount = args.selectors?.length ?? 0;
	const viewportCount = args.viewports?.length ?? 1;
	const frames = Math.max(1, selectorCount) * viewportCount;
	if (frames > limits.frameMaxCount) {
		problems.push(
			`Too many frames: ${Math.max(1, selectorCount)} selectors × ${viewportCount} viewports = ${frames}; the limit is ${limits.frameMaxCount}.`,
		);
	}

	if (
		args.designSystem?.sources !== undefined &&
		args.designSystem.sources.length === 0
	) {
		problems.push(
			"designSystem.sources can't be empty; leave it out for ['local'].",
		);
	}

	if (args.fontMap) {
		const seen = new Set<string>();
		for (const entry of args.fontMap) {
			const key = entry.from.trim().toLowerCase();
			if (seen.has(key)) {
				problems.push(`fontMap has '${entry.from}' more than once.`);
				break;
			}
			seen.add(key);
		}
	}
	return problems;
}

function resolveViewport(
	v: NonNullable<ImportHtmlParsed["viewports"]>[number],
): ResolvedViewport {
	const mobile = v.mobile ?? v.width < 768;
	return {
		width: v.width,
		height: v.height ?? defaultViewportHeight(v.width),
		name: v.name?.trim() || String(v.width),
		deviceScaleFactor: v.deviceScaleFactor ?? (mobile ? 2 : 1),
		mobile,
	};
}

function resolveTarget(args: ImportHtmlParsed): ImportTargetSpec {
	if (given(args.url)) {
		const url = args.url.trim();
		return /^file:/i.test(url) ? { kind: "file", url } : { kind: "url", url };
	}
	const html = args.html ?? "";
	const baseUrl = given(args.baseUrl) ? args.baseUrl.trim() : undefined;
	return baseUrl
		? { kind: "html", html, baseUrl, documentUrl: canonicalHref(baseUrl) }
		: { kind: "html", html, documentUrl: DEFAULT_DOCUMENT_URL };
}

/**
 * The WHATWG-canonical form of a URL ("https://Example.com" → "https://example.com/"), which is
 * what Chrome navigates to and reports; the HTML fulfillment compares against it. Unparseable
 * input is kept as is (the URL policy rejects it).
 */
function canonicalHref(url: string): string {
	try {
		return new URL(url).href;
	} catch {
		return url;
	}
}

/**
 * Defaults and Cloud clamps (spec §2.3). A value above a Cloud cap is lowered with a CLAMPED
 * warning, except when it is the Local default (maxLayers 4000, totalTimeoutMs 300000): those are
 * clamped silently, since the caller didn't ask for them.
 */
export function resolveOptions(
	args: ImportHtmlParsed,
	mode: ImportMode,
	warnings?: WarningCollector,
): ImportRequest {
	const limits = LIMITS[mode];
	const local = LIMITS.local;
	const clamp = (
		field: string,
		asked: number,
		cap: number,
		localDefault: number,
	): number => {
		if (asked <= cap) return asked;
		if (mode === "cloud" && asked !== localDefault) {
			warnings?.add(
				"CLAMPED",
				"Values above the Cloud Mode limits were lowered.",
				{
					example: `${field}: ${asked} → ${cap}`,
				},
			);
		}
		return cap;
	};

	const ds = args.designSystem;
	const designSystem: ResolvedDesignSystem = {
		mode: ds?.mode ?? DEFAULTS.designSystem.mode,
		sources: ds?.sources?.length ? [...new Set(ds.sources)] : ["local"],
		allowLibraryImport:
			ds?.allowLibraryImport ?? DEFAULTS.designSystem.allowLibraryImport,
		colorTolerance: ds?.colorTolerance ?? DEFAULTS.designSystem.colorTolerance,
		lengthTolerance:
			ds?.lengthTolerance ?? DEFAULTS.designSystem.lengthTolerance,
		bindSizes: ds?.bindSizes ?? DEFAULTS.designSystem.bindSizes,
		bindOnNameMatch:
			ds?.bindOnNameMatch ?? DEFAULTS.designSystem.bindOnNameMatch,
		textStyles: ds?.textStyles ?? DEFAULTS.designSystem.textStyles,
		effectStyles: ds?.effectStyles ?? DEFAULTS.designSystem.effectStyles,
		modes: (ds?.modes ?? []).map((m) => ({
			collection: m.collection,
			mode: m.mode,
		})),
		maxLibraryVariables:
			ds?.maxLibraryVariables ?? DEFAULTS.designSystem.maxLibraryVariables,
	};

	const actions: ActionSpec[] = (args.actions ?? []).map((a) => {
		const out: ActionSpec = { type: a.type };
		if (a.selector !== undefined) out.selector = a.selector;
		if (a.text !== undefined) out.text = a.text;
		if (a.key !== undefined) out.key = a.key;
		if (a.ms !== undefined) out.ms = a.ms;
		if (a.y !== undefined) out.y = a.y;
		if (a.type === "waitFor")
			out.timeoutMs = a.timeoutMs ?? DEFAULTS.waitForTimeoutMs;
		else if (a.timeoutMs !== undefined) out.timeoutMs = a.timeoutMs;
		return out;
	});

	const p = args.placement;
	const parentId = given(p?.parentId) ? p.parentId.trim() : undefined;
	const placement: ImportRequest["placement"] = {
		section: p?.section ?? parentId === undefined,
	};
	if (parentId !== undefined) placement.parentId = parentId;
	if (p?.x !== undefined) placement.x = p.x;
	if (p?.y !== undefined) placement.y = p.y;
	if (given(p?.name)) placement.name = p.name.trim();

	const request: ImportRequest = {
		mode,
		limits,
		target: resolveTarget(args),
		viewports: (args.viewports?.length
			? args.viewports
			: [{ width: DEFAULTS.viewportWidth }]
		).map(resolveViewport),
		fullPage: args.fullPage ?? DEFAULTS.fullPage,
		expandScrollContainers:
			args.expandScrollContainers ?? DEFAULTS.expandScrollContainers,
		maxHeight: args.maxHeight ?? DEFAULTS.maxHeight,
		colorScheme: args.colorScheme ?? DEFAULTS.colorScheme,
		selectors: (args.selectors ?? [])
			.map((s) => s.trim())
			.filter((s) => s !== ""),
		selectorAll: args.selectorAll ?? DEFAULTS.selectorAll,
		exclude: (args.exclude ?? []).map((s) => s.trim()).filter((s) => s !== ""),
		hideOverlays: args.hideOverlays ?? DEFAULTS.hideOverlays,
		settleMs: args.settleMs ?? DEFAULTS.settleMs,
		actions,
		javascript: args.javascript ?? DEFAULTS.javascript,
		freezeAnimations: args.freezeAnimations ?? DEFAULTS.freezeAnimations,
		autoLayout: args.autoLayout ?? DEFAULTS.autoLayout,
		simplify: args.simplify ?? DEFAULTS.simplify,
		images: args.images ?? DEFAULTS.images,
		rasterizeUnsupported:
			args.rasterizeUnsupported ?? DEFAULTS.rasterizeUnsupported,
		maxLayers: clamp(
			"maxLayers",
			args.maxLayers ?? limits.maxLayersDefault,
			limits.maxLayersMax,
			local.maxLayersDefault,
		),
		includeReferenceScreenshot:
			args.includeReferenceScreenshot ?? DEFAULTS.includeReferenceScreenshot,
		verifyFidelity: args.verifyFidelity ?? DEFAULTS.verifyFidelity,
		designSystem,
		fontFallback: given(args.fontFallback)
			? args.fontFallback.trim()
			: DEFAULTS.fontFallback,
		fontMap: (args.fontMap ?? []).map((m) => ({
			from: m.from.trim(),
			to: m.to.trim(),
		})),
		placement,
		timeoutMs: clamp(
			"timeoutMs",
			args.timeoutMs ?? limits.timeoutMsDefault,
			limits.timeoutMsMax,
			local.timeoutMsDefault,
		),
		totalTimeoutMs: clamp(
			"totalTimeoutMs",
			args.totalTimeoutMs ?? limits.totalTimeoutMsDefault,
			limits.totalTimeoutMsMax,
			local.totalTimeoutMsDefault,
		),
		onError: args.onError ?? DEFAULTS.onError,
		dryRun: args.dryRun ?? DEFAULTS.dryRun,
	};
	if (given(args.waitForSelector))
		request.waitForSelector = args.waitForSelector.trim();
	if (given(args.fileKey)) request.fileKey = args.fileKey.trim();
	return request;
}

/**
 * Parses `raw` with the mode's schema, checks cross-field rules, and resolves the request. Throws
 * HtmlImportError(INVALID_INPUT) listing every problem.
 */
export function validateImportArgs(
	raw: unknown,
	o: { mode: ImportMode; warnings?: WarningCollector },
): ImportRequest {
	const schema = o.mode === "cloud" ? importHtmlInputCloud : importHtmlInput;
	const parsed = schema.safeParse(raw ?? {});
	if (!parsed.success) {
		throw invalidInputError(
			parsed.error.issues.map((i) => `${issuePath(i.path)}: ${i.message}.`),
		);
	}
	const args = parsed.data as ImportHtmlParsed;
	const problems = crossFieldProblems(args, o.mode);

	// Cloud's schema has no fileKey (integration D6): the v1 SDK strips unknown arguments before
	// the handler runs, and this parse strips them again, so a Cloud call always builds in the one
	// paired file. There is no run-time path that could see (or reject) a Cloud fileKey.
	const request = resolveOptions(args, o.mode, o.warnings);
	if (request.totalTimeoutMs < request.timeoutMs) {
		problems.push(
			`totalTimeoutMs (${request.totalTimeoutMs}) must be at least timeoutMs (${request.timeoutMs}).`,
		);
	}
	if (problems.length > 0) throw invalidInputError(problems);
	return request;
}
