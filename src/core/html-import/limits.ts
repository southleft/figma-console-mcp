/**
 * LIMITS: the single source for every cap figma_import_html enforces (spec §2.6).
 *
 * Cloud numbers are sized for a 128 MB Worker isolate shared with other users' sessions and for
 * Browser Rendering's quotas; Local numbers only protect the person's machine and the MCP client.
 * The schema (schema.ts) reads its maxima and defaults from here, so the two never drift.
 */

import type { ImportMode, ModeLimits } from "./types.js";

const KB = 1024;
const MB = 1024 * 1024;

/** max(rawCaptureMaxBytes × 1.5, 64 MB): a capture reply must fit, with room for JSON overhead. */
function cdpFrameCap(rawCaptureMaxBytes: number): number {
	return Math.max(Math.ceil(rawCaptureMaxBytes * 1.5), 64 * MB);
}

const LOCAL: ModeLimits = {
	htmlMaxChars: 5_000_000,
	rawCaptureMaxBytes: 32 * MB,
	elementsVisitedMax: 30_000,
	maxLayersDefault: 4_000,
	maxLayersMax: 12_000,
	totalLayersMax: 20_000,
	requestBudget: 2_000,
	imageMaxBytes: 8 * MB,
	imageTotalMaxBytes: 60 * MB,
	imageMaxCount: 300,
	imageMaxDim: 4096,
	svgMaxBytes: 300 * KB,
	svgTotalMaxBytes: 8 * MB,
	svgMaxCount: 600,
	rasterMaxCount: 30,
	cssExtraSheetsMaxBytes: 3 * MB,
	varHintNodesMax: 1_500,
	varHintMs: 4_000,
	snapshotMaxElements: Number.POSITIVE_INFINITY,
	snapshotMaxHtmlChars: Number.POSITIVE_INFINITY,
	chunkMaxBytes: 2 * MB,
	chunkMaxOps: 500,
	relayMessageMaxBytes: Number.POSITIVE_INFINITY,
	imageBatchMaxBytes: 3 * MB,
	chunkTimeoutMs: 90_000,
	probeTimeoutMs: 60_000,
	probeLibraryExtraMs: 60_000,
	buildBudgetMs: 600_000,
	timeoutMsDefault: 45_000,
	timeoutMsMax: 180_000,
	totalTimeoutMsDefault: 300_000,
	totalTimeoutMsMax: 900_000,
	browserLaunchTimeoutMs: 20_000,
	cloudKeepAliveMs: 0,
	cdpFrameMaxBytes: cdpFrameCap(32 * MB),
	frameMaxCount: 40,
	referenceTotalMaxBytes: 60 * MB,
	fidelityWidth: 512,
};

const CLOUD: ModeLimits = {
	htmlMaxChars: 5_000_000,
	rawCaptureMaxBytes: 4 * MB,
	elementsVisitedMax: 12_000,
	maxLayersDefault: 3_000,
	maxLayersMax: 3_000,
	totalLayersMax: 8_000,
	requestBudget: 1_000,
	imageMaxBytes: 5 * MB,
	imageTotalMaxBytes: 8 * MB,
	imageMaxCount: 100,
	imageMaxDim: 4096,
	svgMaxBytes: 300 * KB,
	svgTotalMaxBytes: 3 * MB,
	svgMaxCount: 300,
	rasterMaxCount: 15,
	cssExtraSheetsMaxBytes: 1 * MB,
	varHintNodesMax: 600,
	varHintMs: 3_000,
	snapshotMaxElements: 8_000,
	snapshotMaxHtmlChars: 4_000_000,
	// The script itself; relayMessageMaxBytes bounds the message the relay sends.
	chunkMaxBytes: 700 * KB,
	chunkMaxOps: 400,
	// Every build chunk and image batch stays under 1 MiB per relay message, measured as sent,
	// whatever the relay's own limit is.
	relayMessageMaxBytes: 1_000_000,
	// ~800 KB once base64-encoded; a larger image travels in parts (images.ts).
	imageBatchMaxBytes: 600 * KB,
	chunkTimeoutMs: 60_000,
	probeTimeoutMs: 45_000,
	probeLibraryExtraMs: 30_000,
	buildBudgetMs: 180_000,
	timeoutMsDefault: 45_000,
	timeoutMsMax: 50_000,
	totalTimeoutMsDefault: 240_000,
	totalTimeoutMsMax: 240_000,
	browserLaunchTimeoutMs: 30_000,
	// Browser Rendering closes a session after 60 s idle by default; image uploads through the
	// relay can leave the browser idle longer than that.
	cloudKeepAliveMs: 120_000,
	cdpFrameMaxBytes: cdpFrameCap(4 * MB),
	frameMaxCount: 6,
	// Uploaded in parts like any large image; one viewport's tiles are held at a time.
	referenceTotalMaxBytes: 8 * MB,
	fidelityWidth: 512,
};

export const LIMITS: Readonly<Record<ImportMode, Readonly<ModeLimits>>> =
	Object.freeze({
		local: Object.freeze(LOCAL),
		cloud: Object.freeze(CLOUD),
	});

export function limitsFor(mode: ImportMode): Readonly<ModeLimits> {
	return LIMITS[mode];
}

/**
 * Schema-level bounds. These are the widest values any mode accepts; per-mode caps (Cloud) are
 * applied afterwards by resolveOptions() with a CLAMPED warning.
 */
export const SCHEMA_BOUNDS = Object.freeze({
	urlMaxChars: 4096,
	htmlMaxChars: LOCAL.htmlMaxChars,
	selectorMaxChars: 500,
	selectorsMax: 20,
	actionsMax: 20,
	viewportsMax: 4,
	viewportWidthMin: 240,
	viewportWidthMax: 3840,
	viewportHeightMin: 320,
	viewportHeightMax: 4000,
	maxHeightMin: 600,
	maxHeightMax: 40_000,
	maxLayersMin: 50,
	maxLayersMax: LOCAL.maxLayersMax,
	timeoutMsMin: 5_000,
	timeoutMsMax: LOCAL.timeoutMsMax,
	totalTimeoutMsMin: 30_000,
	totalTimeoutMsMax: LOCAL.totalTimeoutMsMax,
	/** Canvas coordinates for placement.x/y; Figma's canvas is far smaller in practice. */
	coordinateAbs: 1_000_000,
});

/** Spec §2.3 defaults that are not mode-dependent. */
export const DEFAULTS = Object.freeze({
	viewportWidth: 1440,
	fullPage: true,
	expandScrollContainers: false,
	maxHeight: 16_000,
	colorScheme: "light" as const,
	selectorAll: false,
	hideOverlays: true,
	settleMs: 500,
	javascript: true,
	freezeAnimations: true,
	autoLayout: "exact" as const,
	simplify: "safe" as const,
	images: "embed" as const,
	rasterizeUnsupported: true,
	includeReferenceScreenshot: false,
	verifyFidelity: false,
	fontFallback: "Inter",
	onError: "cleanup" as const,
	dryRun: false,
	waitForTimeoutMs: 5_000,
	designSystem: Object.freeze({
		mode: "bind" as const,
		colorTolerance: 1,
		lengthTolerance: 0.5,
		bindSizes: false,
		bindOnNameMatch: false,
		textStyles: true,
		effectStyles: true,
		allowLibraryImport: false,
		maxLibraryVariables: 500,
	}),
});

/**
 * Synthetic document URL for html targets without baseUrl. `.invalid` is reserved and never
 * resolves, so relative subresources fail fast; https makes the page a secure context (crypto.subtle,
 * secure-context-only web components) without any TLS (spec §13.2, verified in exp 2).
 */
export const DEFAULT_DOCUMENT_URL = "https://html-import.invalid/";

/** Spec §2.3: 900 for width ≥ 1024, 1024 for 768–1023, 844 below. */
export function defaultViewportHeight(width: number): number {
	if (width >= 1024) return 900;
	if (width >= 768) return 1024;
	return 844;
}
