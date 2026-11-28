/**
 * Shared types for figma_import_html.
 *
 * This file holds the request contract (ImportRequest, the resolved form of the tool arguments),
 * the per-mode limits shape, and the capture-layer interfaces every backend implements (Local
 * launched Chrome, Local attach, Cloud Browser Rendering). Capture/normalize/build types
 * (RawCapture, LayerSpec, BuildPlan) are added by the milestones that produce them.
 *
 * Type-only module: it must stay importable from the Worker bundle, so it has no runtime imports.
 */

import type { WarningCollector } from "./warnings.js";

export type ImportMode = "local" | "cloud";

/** Every cap the import enforces, keyed by mode in LIMITS (limits.ts, spec §2.6). */
export interface ModeLimits {
	htmlMaxChars: number;
	/** Collector JSON string size; past it the collector stops descending (TRUNCATED_LAYERS). */
	rawCaptureMaxBytes: number;
	elementsVisitedMax: number;
	maxLayersDefault: number;
	maxLayersMax: number;
	/** All frames of one call; frames past it are dropped with LAYER_BUDGET. */
	totalLayersMax: number;
	/** Subresource requests per viewport, page plus child targets. */
	requestBudget: number;
	imageMaxBytes: number;
	imageTotalMaxBytes: number;
	imageMaxCount: number;
	imageMaxDim: number;
	svgMaxBytes: number;
	svgTotalMaxBytes: number;
	svgMaxCount: number;
	rasterMaxCount: number;
	cssExtraSheetsMaxBytes: number;
	varHintNodesMax: number;
	varHintMs: number;
	/** Cloud takes a DOMSnapshot only under both caps; Infinity in Local. */
	snapshotMaxElements: number;
	snapshotMaxHtmlChars: number;
	/** The whole BUILD script, measured as sent (payload JSON escaped once more inside the literal). */
	chunkMaxBytes: number;
	chunkMaxOps: number;
	/**
	 * One plugin message as the Cloud relay sends it (the script JSON-escaped again in the
	 * EXECUTE_CODE envelope): build chunks and image uploads stay under it. Infinity in Local.
	 */
	relayMessageMaxBytes: number;
	imageBatchMaxBytes: number;
	chunkTimeoutMs: number;
	probeTimeoutMs: number;
	/** Added to probeTimeoutMs when library variables are imported. */
	probeLibraryExtraMs: number;
	buildBudgetMs: number;
	timeoutMsDefault: number;
	timeoutMsMax: number;
	totalTimeoutMsDefault: number;
	totalTimeoutMsMax: number;
	browserLaunchTimeoutMs: number;
	/** Browser Rendering keep_alive; 0 where it doesn't apply. */
	cloudKeepAliveMs: number;
	/** Largest single CDP message accepted from the browser (pipe and attach transports). */
	cdpFrameMaxBytes: number;
	/** viewports × captured elements per call. */
	frameMaxCount: number;
	/** includeReferenceScreenshot tiles, counted apart from imageTotalMaxBytes (images.ts). */
	referenceTotalMaxBytes: number;
	fidelityWidth: number;
}

/** A result warning, deduped by code (warnings.ts). */
export interface Warning {
	code: string;
	message: string;
	count: number;
	examples?: string[];
}

// ---------------------------------------------------------------------------------------------
// Request (resolved arguments)
// ---------------------------------------------------------------------------------------------

export type ActionType =
	| "click"
	| "hover"
	| "focus"
	| "type"
	| "press"
	| "wait"
	| "waitFor"
	| "scrollTo";
export type ActionKey =
	| "Enter"
	| "Escape"
	| "Tab"
	| "Space"
	| "ArrowDown"
	| "ArrowUp"
	| "ArrowLeft"
	| "ArrowRight";

export interface ActionSpec {
	type: ActionType;
	selector?: string;
	text?: string;
	key?: ActionKey;
	ms?: number;
	y?: number;
	timeoutMs?: number;
}

export interface ResolvedViewport {
	width: number;
	height: number;
	name: string;
	deviceScaleFactor: number;
	mobile: boolean;
}

export interface ResolvedDesignSystem {
	mode: "bind" | "report" | "off";
	sources: Array<"local" | "library">;
	allowLibraryImport: boolean;
	colorTolerance: number;
	lengthTolerance: number;
	bindSizes: boolean;
	bindOnNameMatch: boolean;
	textStyles: boolean;
	effectStyles: boolean;
	modes: Array<{ collection: string; mode: string }>;
	maxLibraryVariables: number;
}

export interface ResolvedPlacement {
	parentId?: string;
	x?: number;
	y?: number;
	section: boolean;
	name?: string;
}

/**
 * What to load. `url` and `file` carry the caller's string as given; the URL policy (url-policy.ts)
 * normalizes and checks it before anything is loaded.
 */
export type ImportTargetSpec =
	| { kind: "url"; url: string }
	| { kind: "file"; url: string }
	| { kind: "html"; html: string; baseUrl?: string; documentUrl: string };

export interface ImportRequest {
	mode: ImportMode;
	limits: ModeLimits;
	target: ImportTargetSpec;
	viewports: ResolvedViewport[];
	fullPage: boolean;
	expandScrollContainers: boolean;
	maxHeight: number;
	colorScheme: "light" | "dark";
	selectors: string[];
	selectorAll: boolean;
	exclude: string[];
	hideOverlays: boolean;
	waitForSelector?: string;
	settleMs: number;
	actions: ActionSpec[];
	javascript: boolean;
	freezeAnimations: boolean;
	autoLayout: "exact" | "relaxed" | "off";
	simplify: "none" | "safe" | "aggressive";
	images: "embed" | "placeholder" | "skip";
	rasterizeUnsupported: boolean;
	maxLayers: number;
	includeReferenceScreenshot: boolean;
	verifyFidelity: boolean;
	designSystem: ResolvedDesignSystem;
	fontFallback: string;
	fontMap: Array<{ from: string; to: string }>;
	placement: ResolvedPlacement;
	timeoutMs: number;
	totalTimeoutMs: number;
	onError: "cleanup" | "keep";
	dryRun: boolean;
	/** Local: pins the build to this connected file. Cloud: passed through so the connector rejects it. */
	fileKey?: string;
}

// ---------------------------------------------------------------------------------------------
// URL policy (url-policy.ts, spec §13.2)
// ---------------------------------------------------------------------------------------------

/** DNS-over-HTTPS lookup (Cloud): every A and AAAA answer for host, CNAMEs followed. */
export type DohResolver = (host: string) => Promise<string[]>;

/**
 * Local file:// root check, injected from local/ so url-policy.ts stays Worker-safe. Resolves the
 * real path of a file inside the configured roots, or throws HtmlImportError
 * (FILE_OUTSIDE_ROOTS / INVALID_INPUT).
 */
export type FileCheck = (fileUrl: string) => Promise<{ realPath: string }>;

export type CheckedTarget =
	| {
			kind: "url";
			/** WHATWG-normalized href (numeric hosts canonicalized, case folded). */
			url: string;
			origin: string;
			hostname: string;
			/** localhost, *.localhost, 127/8 or ::1: the only hosts whose cert errors Local ignores. */
			loopback: boolean;
	  }
	| { kind: "file"; url: string; realPath: string };

export type SubresourceBlockReason =
	| "invalid-url"
	| "scheme"
	| "invalid-host"
	| "private-address"
	| "dns-unverified"
	| "dns-host-cap"
	| "file-disabled"
	| "file-outside-roots";

export type SubresourceVerdict =
	| { allow: true }
	| { allow: false; reason: SubresourceBlockReason };

/** One policy per capture: the mode is bound at creation and DNS answers are cached per instance. */
export interface UrlPolicy {
	readonly mode: ImportMode;
	/** Top-level url/file target. Throws HtmlImportError. */
	checkTarget(input: string): Promise<CheckedTarget>;
	/** `baseUrl` for html targets: the same checks, file: not allowed. Throws HtmlImportError. */
	checkBaseUrl(input: string): Promise<CheckedTarget>;
	/** Every paused request and every loadNetworkResource; never throws. */
	checkSubresource(url: string): Promise<SubresourceVerdict>;
}

// ---------------------------------------------------------------------------------------------
// Capture layer (spec §4.1)
// ---------------------------------------------------------------------------------------------

export type BackendKind =
	| "local-chrome"
	| "local-attach"
	| "cloud-browser-rendering";

export interface CaptureOpenOptions {
	signal: AbortSignal;
	mode: ImportMode;
	policy: UrlPolicy;
	limits: ModeLimits;
	protectedLocalPorts: number[];
	/** Launch-time warnings (NO_SANDBOX_ROOT, BROWSER_ARG_IGNORED, PROFILE_CLEANUP_FAILED). */
	warnings?: WarningCollector;
}

export interface CaptureBackend {
	readonly kind: BackendKind;
	/**
	 * Local only: the file:// root check built from FIGMA_HTML_IMPORT_FILE_ROOTS, for the URL
	 * policy. Absent when no roots are configured (file:// is then off) and in Cloud.
	 */
	readonly checkFile?: FileCheck;
	/**
	 * Cloud only: the DoH resolver the URL policy checks host names with (§4.3). Not in the spec's
	 * interface: the pipeline builds the policy before open(), so the backend has to hand it over.
	 */
	readonly resolveHost?: DohResolver;
	/**
	 * Attach mode only: click/type/press are allowed in the person's own browser
	 * (FIGMA_HTML_IMPORT_CDP_ALLOW_ACTIONS=1). Not in the spec's interface: the attach backend reads
	 * the env opt-in, so local.ts's registration needs no extra option.
	 */
	readonly allowStateChangingActions?: boolean;
	/** Opens one browser + one page for the whole call. Throws HtmlImportError. */
	open(opts: CaptureOpenOptions): Promise<CaptureSession>;
}

export interface ViewportEmulation {
	width: number;
	height: number;
	deviceScaleFactor: number;
	mobile: boolean;
	colorScheme: "light" | "dark";
	/** prefers-reduced-motion: reduce (set when freezeAnimations is on). */
	reducedMotion: boolean;
	javascript: boolean;
}

export type LoadTarget =
	| { kind: "url"; url: string }
	| { kind: "file"; url: string /* file:// */ }
	| {
			kind: "html";
			html: string;
			documentUrl: string /* baseUrl or https://html-import.invalid/ */;
	  };

export interface LoadResult {
	finalUrl: string;
	status: number | null;
	title: string;
	domContentLoaded: boolean;
	loadFired: boolean;
	timedOut: boolean;
}

/** Input the action runner dispatches (cdp/actions.ts, spec §4.4.7). Coordinates are viewport CSS px. */
export type InputEvent =
	| { type: "mouseMove"; x: number; y: number }
	| { type: "click"; x: number; y: number }
	| { type: "insertText"; text: string }
	| { type: "key"; key: ActionKey };

export type Rect4 = [number, number, number, number];

/** One generated box (::before / ::after / ::marker) from the DOM snapshot. */
export interface SnapshotPseudo {
	/** Raw index (data-fh-i) of the host element. */
	host: number;
	kind: "before" | "after" | "marker";
	/**
	 * layout.bounds in document CSS px (verified: document coordinates, not viewport). For iframe
	 * documents the iframe's border box origin plus a centred border/padding estimate is added;
	 * `hostBox` lets the normalizer place it exactly against the host's measured rect.
	 */
	box: Rect4;
	/** Generated text with counters and quotes resolved by Chrome (its LayoutText fragments joined). */
	text?: string;
	/** One rect per line of the generated text, same coordinate space as `box`. */
	lines?: Rect4[];
	/** The host element's own snapshot box, in the same space as `box`. */
	hostBox?: Rect4;
	/** Snapshot document index: 0 = the page, > 0 = an iframe document. */
	doc: number;
}

/** Parsed DOMSnapshot (spec §4.4.9). */
export interface DomSnapshotSummary {
	/** raw index (data-fh-i) → Chrome's global paint order. */
	paintOrder: Map<number, number>;
	pseudo: SnapshotPseudo[];
	/** raw index → backend node id, for CSS.getMatchedStylesForNode. */
	backendNodeIds: Map<number, number>;
	/** > 1 when iframes are included. */
	documents: number;
}

/**
 * Optional gating input for domSnapshot() (spec §4.4.9): Cloud takes the snapshot only when the
 * collector visited ≤ snapshotMaxElements elements and PREPARE measured ≤ snapshotMaxHtmlChars.
 * Without these numbers Cloud skips the snapshot (fail safe); Local always takes it.
 */
export interface DomSnapshotOptions {
	elementsVisited?: number;
	htmlChars?: number;
}

/**
 * One node whose bindable values want a var() hint (spec §4.4.10). The shape is the minimum the
 * capture interface needs; the cascade-hints milestone may extend it.
 */
export interface CascadeHintRequest {
	/** Raw collector index (data-fh-i). */
	index: number;
	/** Dedupe signature computed by the collector: tag | class | style | parent signature. */
	sig: string;
	/** CSS longhands to attribute. */
	props: string[];
}

export interface CascadeHints {
	/** raw index → property → custom property name ("--brand"). */
	hints: Map<number, Record<string, string>>;
	/** True when varHintNodesMax / varHintMs stopped the pass early (VAR_ATTRIBUTION_PARTIAL). */
	partial: boolean;
}

export interface LoadOptions {
	timeoutMs: number;
	settleMs: number;
	signal: AbortSignal;
	/**
	 * Polled after the load events, within the same timeoutMs (SELECTOR_NOT_FOUND /
	 * SELECTOR_INVALID). Not in the spec's interface: load() owns every wait between navigation
	 * and settling, so the selector wait sits where §4.4.4 lists it.
	 */
	waitForSelector?: string;
}

export interface EvaluateOptions {
	timeoutMs: number;
	world?: "isolated" | "main";
	/** Aborts the wait for the reply (the in-page script itself is stopped by timeoutMs). */
	signal?: AbortSignal;
	/**
	 * Main world only: await a returned promise (BLOB_SOURCE). Capture-page scripts are
	 * synchronous (§4.4.0), so this is refused for the isolated world.
	 */
	awaitPromise?: boolean;
}

export interface CaptureStats {
	requests: number;
	blocked: number;
	/** Origins only. */
	blockedExamples: string[];
	childTargets: number;
	/** Main-frame document navigations since the session opened (actions use it to detect one). */
	navigations?: number;
}

export interface CaptureSession {
	readonly browserVersion: string;
	emulate(v: ViewportEmulation): Promise<void>;
	load(target: LoadTarget, o: LoadOptions): Promise<LoadResult>;
	/**
	 * Synchronous expression only (returnByValue, awaitPromise:false); the driver applies timeoutMs
	 * itself. world: "isolated" (default; recreated after every main-frame navigation) or "main"
	 * (BLOB_SOURCE only).
	 */
	evaluate<T = unknown>(expression: string, o: EvaluateOptions): Promise<T>;
	/** Async helper page (about:blank, JS on, no network) for TRANSCODE_SOURCE; created lazily. */
	evaluateInUtility<T = unknown>(
		expression: string,
		o: { timeoutMs: number },
	): Promise<T>;
	waitForNetworkIdle(o: {
		quietMs: number;
		maxMs: number;
		maxInflight: number;
	}): Promise<boolean>;
	dispatch(input: InputEvent): Promise<void>;
	getResource(
		url: string,
	): Promise<{ bytes: Uint8Array; mimeType: string } | null>;
	/** null when gated off or failed. */
	domSnapshot(o?: DomSnapshotOptions): Promise<DomSnapshotSummary | null>;
	/**
	 * One cheap CSS.getMatchedStylesForNode call on documentElement, made before COLLECTOR
	 * (spec §4.4.10): false when the CSS domain is unavailable, so the in-page matcher produces the
	 * hints instead. Optional: a session without it is treated as available.
	 */
	cascadeAvailable?(): Promise<boolean>;
	cascadeHints(
		reqs: CascadeHintRequest[],
		o: { maxNodes: number; maxMs: number },
	): Promise<CascadeHints>;
	/** CSS domain; capped; fallback hints only. */
	crossOriginSheets(): Promise<Array<{ href: string; text: string }>>;
	/** PNG bytes. */
	screenshot(
		clip: { x: number; y: number; width: number; height: number },
		scale: number,
	): Promise<Uint8Array>;
	stats(): CaptureStats;
	/** Idempotent, never throws. */
	close(): Promise<void>;
}

/** Minimal CDP surface for one page target. Local: CdpConnection + sessionId. Cloud: puppeteer CDPSession. */
export interface PageCdp {
	send<T = any>(
		method: string,
		params?: object,
		timeoutMs?: number,
	): Promise<T>;
	/** Returns an unsubscribe function. */
	on(event: string, handler: (params: any) => void): () => void;
	detach(): Promise<void>;
}

/** A second page target (about:blank) for transcoding; closed with the session (spec §4.4.8). */
export interface UtilityPage {
	cdp: PageCdp;
	close(): Promise<void>;
}

/** Browser.getVersion reply. */
export interface BrowserVersionInfo {
	protocolVersion: string;
	/** e.g. "HeadlessChrome/158.0.8127.88". */
	product: string;
	revision: string;
	userAgent: string;
	jsVersion: string;
}

/** What every backend hands the page driver (CdpPageDriver, spec §4.4). */
export interface DriverOptions {
	mode: ImportMode;
	backendKind: BackendKind;
	policy: UrlPolicy;
	limits: ModeLimits;
	warnings: WarningCollector;
	protectedLocalPorts: number[];
	versionInfo: BrowserVersionInfo;
	/** CDP handle for an auto-attached child target (OOPIF / worker). */
	openChild(sessionId: string): PageCdp;
	/** Lazily creates the utility page (§4.4.8). */
	openUtilityPage(): Promise<UtilityPage>;
	/** Closes the page target (BRIDGE_ACCESS_BLOCKED ends any socket that got through). */
	closePageTarget(): Promise<void>;
	/** Backend teardown, run by the driver's close() after its own cleanup. */
	extraClose(): Promise<void>;
}

export type DriverFactory = (page: PageCdp, o: DriverOptions) => CaptureSession;

// ---------------------------------------------------------------------------------------------
// In-page capture (collector.ts, spec §5)
// ---------------------------------------------------------------------------------------------

/** PREPARE_SOURCE options (spec §5.2). */
export interface PrepareOptions {
	freeze: boolean;
	exclude: string[];
	hideOverlays: boolean;
	/** Capture selectors: overlay candidates inside (or containing) a capture root are kept. */
	roots: string[] | null;
	/** Measure documentElement.outerHTML.length (Cloud snapshot gating); skipped otherwise. */
	measureHtml: boolean;
	/** Elements whose transforms are examined; the rest keep theirs and are rasterized. */
	maxTransformed: number;
}

/** What PREPARE_SOURCE.scrollContainer() found (spec §5.2 step 5). */
export interface ScrollContainerResult {
	found: boolean;
	/** Short page-derived name (id/class/tag), ≤ 60 chars. */
	name?: string;
	expanded: boolean;
	docHeight: number;
}

export interface PrepareResult {
	docWidth: number;
	docHeight: number;
	scrollX: number;
	scrollY: number;
	/** -1 when not measured. */
	htmlChars: number;
	counts: Record<string, number>;
	overlaysHidden: string[];
	/** The freeze sheet applied (false when a page CSP blocked it: FREEZE_PARTIAL). */
	freezeSheet: boolean;
	scrollContainer?: { name: string; expanded: boolean };
	/** An exclude selector that doesn't parse (SELECTOR_INVALID). */
	invalidSelector?: string;
}

/** COLLECTOR_SOURCE options (spec §5.3). */
export interface CollectorOptions {
	/** Capture selectors, or null for the whole page. */
	roots: string[] | null;
	selectorAll: boolean;
	/** Matched elements kept as roots (the per-call frame cap that's left); extras are counted. */
	maxRoots: number;
	maxElements: number;
	/** Approximate JSON size at which the walk stops descending (TRUNCATED_LAYERS). */
	maxBytes: number;
	/** Wall-clock budget inside the page; the driver's evaluate timeout is the hard stop. */
	maxMs: number;
	rasterizeUnsupported: boolean;
	imageMode: "embed" | "placeholder" | "skip";
	/** `<noscript>` content renders (and is walked) only when page JavaScript is off. */
	javascript: boolean;
	svgMaxBytes: number;
	svgTotalMaxBytes: number;
	svgMaxCount: number;
	rasterMaxCount: number;
	/** Canvas data URLs larger than this (as base64) are rasterized instead. */
	imageMaxBytes: number;
	/** In-page var() matcher fallback (§5.3.4); handled by the design-system milestone. */
	pageMatcher: boolean;
	extraSheets: Array<{ href: string; text: string }>;
}

/** [x, y, width, height] in document CSS px, 2 decimals. */
export type RawRect = Rect4;

/** [start, end, runStyleIndex, elementIndex, href?]. elementIndex = the raw node owning the run's style. */
export type RawRun = [number, number, number, number, string?];

export interface RawText {
	chars: string;
	runs: RawRun[];
	lines: number;
	/** Union of the glyph rects (Range rects). */
	rect: RawRect;
	/** Inline elements with box decoration: their per-line fragment rects and element style. */
	decor?: Array<{ rects: RawRect[]; s: number }>;
	trunc?: 1;
	clamp?: number;
	ta: string;
	ti: string;
	ws: string;
}

export interface RawNodeAttrs {
	id?: string;
	cls?: string;
	role?: string;
	aria?: string;
	alt?: string;
	href?: string;
	testid?: string;
	figma?: string;
	title?: string;
	ph?: string;
	type?: string;
	name?: string;
}

export interface RawNode {
	i: number;
	/** Parent raw index; -1 for roots. */
	p: number;
	k: "el" | "text" | "svg" | "img" | "control" | "raster";
	tag: string;
	a?: RawNodeAttrs;
	/** Untransformed border box, document coords. */
	r: RawRect;
	/** Content box, when it differs from r. */
	cr?: RawRect;
	/** Style index (0 = the empty style, used by anonymous text). */
	s: number;
	/** Cascade-hint dedupe signature (§4.4.10): interned id of tag|class|style|parent signature. */
	sig: string;
	/** data-fh-t: "<matrix…>|<originX> <originY>". */
	tf?: string;
	vh?: 1;
	fixed?: 1;
	sticky?: 1;
	/** Set by mergePseudo() in the normalizer, never by the collector. */
	pseudo?: "before" | "after";
	inlineFlow?: 1;
	/**
	 * Extension: an inline element inside a text node (strong, a, span…). It has no layer of its
	 * own; it exists so its runs, decoration and cascade hints have a node identity (data-fh-i).
	 */
	inl?: 1;
	text?: RawText;
	list?: {
		ordered: boolean;
		start: number;
		reversed: boolean;
		styleType: string;
		items: number[];
	};
	svg?: number;
	img?: number;
	control?: {
		kind: string;
		text: string;
		placeholder: boolean;
		phColor?: string;
		nativeArrow?: boolean;
	};
	/** Raster reason. */
	raster?: string;
	/** Extension: past rasterMaxCount; becomes a placeholder (RASTER_CAP). */
	ph?: 1;
	/** Palette scope, var refs (design-system milestone). */
	ps?: number;
	vr?: Record<string, [string, string]>;
}

export interface RawImage {
	url: string;
	kind: "img" | "bg" | "svg-img" | "canvas" | "poster" | "pseudo";
	natural?: [number, number];
	dataUrl?: string;
}

/**
 * Custom properties the page defines (spec §5.3.4): the root element's, plus "scopes", elements
 * whose own rules or inline style redefine some. A scope records only the entries whose value
 * differs from its parent's; `up` (extension) is the enclosing scope (-1 = the root palette), so
 * a node's effective palette is root ← … ← its nearest scope (RawNode.ps).
 */
export interface RawPalette {
	root: [string, string][];
	scopes: { node: number; vars: [string, string][]; up?: number }[];
}

export interface RawCapture {
	v: 1;
	url: string;
	title: string;
	lang: string;
	viewport: { w: number; h: number; dpr: number };
	doc: { w: number; h: number };
	/** Root/body background propagation. `from` (extension) says whose background the canvas took. */
	canvas: { bg: string; bgi?: string; from?: "html" | "body" | "none" };
	/** Node indices (page root or selector matches). */
	roots: number[];
	/** Extension: the selector each root came from (selector captures only). */
	rootSelectors?: string[];
	/** Extension: first opaque ancestor background-color per root (selector captures; "" = none). */
	rootBackgrounds?: string[];
	nodes: RawNode[];
	styles: Record<string, string>[];
	runStyles: Record<string, string>[];
	svgs: string[];
	images: RawImage[];
	palette: RawPalette;
	/** Extension: computed font-size of the root element (rem-valued custom properties, §10.4). */
	rootFontPx?: number;
	truncatedAt: number[];
	overlaysHidden: string[];
	counts: Record<string, number>;
	/** Collector-level warning codes, "CODE" or "CODE:example" (capture-viewport reports them). */
	warnings: string[];
	pseudoStyles: {
		host: number;
		kind: "before" | "after";
		s: number;
		rs: number;
		content: string;
	}[];
	opacityHidden: { name: string; rect: RawRect }[];
	scrollContainer?: { name: string; expanded: boolean };
}

/**
 * What COLLECTOR_SOURCE returns when it can't capture: a JSON object with `error` instead of the
 * RawCapture fields.
 */
export interface CollectorFailure {
	v: 1;
	error: {
		code: "SELECTOR_INVALID" | "SELECTOR_NOT_FOUND" | "SELECTOR_HIDDEN";
		selector: string;
	};
}

// ---------------------------------------------------------------------------------------------
// Tool result (spec §2.4). Kept under ~20 KB: lists are capped and nodes summarized.
// ---------------------------------------------------------------------------------------------

export type TokenBucket =
	| "color"
	| "spacing"
	| "radius"
	| "effect"
	| "typography"
	| "strokeWidth"
	| "size"
	| "opacity";

export type FontSubstitutionReason =
	| "not-installed"
	| "generic"
	| "weight-approx"
	| "italic-missing"
	| "load-failed"
	| "mapped";

export interface ImportHtmlFrameResult {
	/** Absent in dryRun. */
	nodeId?: string;
	/** e.g. "example.com — Desktop 1440". */
	name: string;
	viewport: {
		width: number;
		height: number;
		deviceScaleFactor: number;
		mobile: boolean;
	};
	/** When captured via selectors. */
	selector?: string;
	size: { width: number; height: number };
	layers: number;
	text: number;
	images: number;
	vectors: number;
	rasters: number;
	autoLayoutFrames: number;
	gridFrames: number;
	absoluteFrames: number;
	/** Reason code → count (spec §7.7). An object map in the result, not in any input schema. */
	layoutFallbacks: Record<string, number>;
	/** Paint order from DOMSnapshot, or the fallback heuristic (spec §8.3). */
	zOrder: "chrome" | "approximated";
	truncated: boolean;
	fidelity?: {
		similarity: number;
		worstRegions: Array<{
			x: number;
			y: number;
			width: number;
			height: number;
			mismatch: number;
		}>;
	};
}

export interface ImportHtmlTokensResult {
	mode: "bind" | "report";
	modesUsed: Array<{
		collection: string;
		mode: string;
		reason: "default" | "colorScheme" | "explicit";
	}>;
	/** The same buckets figma_audit_adherence counts, so its findings on the import line up. */
	coverage: Record<
		TokenBucket,
		{
			values: number;
			bound: number;
			exact: number;
			nearest: number;
			unmatched: number;
		}
	>;
	textStylesApplied: number;
	effectStylesApplied: number;
	/** ≤ 25 per kind, ≤ 60 total; examples are layer names. */
	unmatched: Array<{
		kind: string;
		value: string;
		count: number;
		nearest?: { token: string; distance: number };
		examples: string[];
	}>;
	/** ≤ 25. */
	drift: Array<{
		cssVar: string;
		cssValue: string;
		token: string;
		tokenValue: string;
		count: number;
	}>;
	/** ≤ 15. */
	ambiguous: Array<{
		value: string;
		chosen: string;
		alternatives: string[];
		count: number;
	}>;
	libraries: {
		/** ≤ 10, read-only listing (always). */
		available: Array<{ library: string; collection: string }>;
		/** True only when library values were imported and matched. */
		checked: boolean;
		imported?: number;
		failed?: number;
	};
	hintSource: "cascade" | "page-matcher" | "none";
	note?: string;
}

export interface ImportHtmlResult {
	success: true;
	dryRun: boolean;
	/** url is origin + pathname only (redactUrlForResult): no query, no userinfo. */
	source: {
		kind: "url" | "html" | "file";
		url: string;
		title: string;
		status?: number;
	};
	container?: {
		nodeId: string;
		type: "SECTION" | "FRAME" | "PAGE";
		name: string;
		pageId: string;
		pageName: string;
		/**
		 * true: the import's own Section (deleting it removes exactly the import). false: the
		 * person's existing page, section or frame, which also holds their own layers.
		 */
		createdByImport: boolean;
	};
	frames: ImportHtmlFrameResult[];
	/**
	 * Present only when the result had to be compacted to stay under ~20 KB (many frames): the
	 * frames past `frames[]`, by id and name (warning FRAMES_SUMMARIZED).
	 */
	moreFrames?: Array<{ nodeId?: string; name: string; similarity?: number }>;
	fonts: {
		/** Top 20. */
		used: Array<{ family: string; style: string; count: number }>;
		/** Top 20. */
		substitutions: Array<{
			requested: string;
			used: string;
			reason: FontSubstitutionReason;
			count: number;
			sample?: string;
		}>;
	};
	tokens?: ImportHtmlTokensResult;
	/** ≤ 40, deduped by code (WarningCollector). */
	warnings: Warning[];
	/** dryRun only, ≤ 60 rows. */
	outline?: Array<{
		depth: number;
		name: string;
		type: string;
		layout: string;
		w: number;
		h: number;
		children: number;
	}>;
	timing: {
		totalMs: number;
		browserMs: number;
		captureMs: number;
		buildMs: number;
	};
	/** e.g. "Chrome/158.0.8127.88" (Local) or "Cloudflare Browser Rendering". */
	browser?: string;
	ai_instruction: string;
}

// ---------------------------------------------------------------------------------------------
// LayerSpec: the normalized, Figma-shaped tree (spec §6.1). normalize.ts builds it from a
// RawCapture; layout-infer / simplify / zorder refine it; plan.ts turns it into build ops.
// All boxes are document CSS px (the page frame's origin is the document origin; selector roots
// are shifted so the root sits at 0,0).
// ---------------------------------------------------------------------------------------------

export interface Box {
	x: number;
	y: number;
	w: number;
	h: number;
}

export interface Sides {
	top: number;
	right: number;
	bottom: number;
	left: number;
}

export interface Corners {
	topLeft: number;
	topRight: number;
	bottomRight: number;
	bottomLeft: number;
}

/** Figma Transform: [[a, c, e], [b, d, f]] (row-major 2×3). */
export type Matrix2x3 = [[number, number, number], [number, number, number]];

/** Figma BlendMode minus PASS_THROUGH (the default for frames, never emitted). */
export type BlendModeName =
	| "NORMAL"
	| "DARKEN"
	| "MULTIPLY"
	| "LINEAR_BURN"
	| "COLOR_BURN"
	| "LIGHTEN"
	| "SCREEN"
	| "LINEAR_DODGE"
	| "COLOR_DODGE"
	| "OVERLAY"
	| "SOFT_LIGHT"
	| "HARD_LIGHT"
	| "DIFFERENCE"
	| "EXCLUSION"
	| "HUE"
	| "SATURATION"
	| "COLOR"
	| "LUMINOSITY";

export interface RGBA {
	/** Clamped sRGB, 0–1. */
	r: number;
	g: number;
	b: number;
	a: number;
	/** The original CSS when it isn't plain sRGB (oklch(), lab(), hsl()…). */
	css?: string;
	/** Unclamped values when the source was color(display-p3 …). */
	p3?: { r: number; g: number; b: number };
}

export interface GradientStop {
	position: number;
	color: RGBA;
}

export type ImageScaleMode = "FILL" | "FIT" | "CROP" | "TILE";

/**
 * A CSS background image whose Figma fit depends on the image's natural size, which is only
 * known once the bytes are read (images pipeline). resolveBackgroundFit() (image-fit.ts) turns it
 * into scaleMode / imageTransform / scalingFactor then.
 */
export interface BackgroundFit {
	/** Computed background-size of this layer (`auto`, `cover`, `120px auto`, `50% 50%`). */
	size: string;
	/** Computed background-position of this layer. */
	position: string;
	/** Computed background-repeat of this layer. */
	repeat: string;
	/** Positioning area (background-origin box) relative to the node's border box. */
	area: Box;
	/** The node's border-box size. */
	node: { w: number; h: number };
}

export type PaintSpec =
	| {
			type: "SOLID";
			color: RGBA;
			opacity?: number;
			blendMode?: BlendModeName;
	  }
	| {
			type: "GRADIENT_LINEAR" | "GRADIENT_RADIAL" | "GRADIENT_ANGULAR";
			stops: GradientStop[];
			/** Figma gradientTransform (node unit space → gradient space). */
			transform: Matrix2x3;
			opacity?: number;
			blendMode?: BlendModeName;
	  }
	| {
			type: "IMAGE";
			/** Image request key until the images pipeline substitutes the Figma hash. */
			image: string;
			scaleMode: ImageScaleMode;
			imageTransform?: Matrix2x3;
			scalingFactor?: number;
			opacity?: number;
			blendMode?: BlendModeName;
			/** Present while the fit still needs the natural size (CSS backgrounds). */
			fit?: BackgroundFit;
	  };

export type EffectSpec =
	| {
			type: "DROP_SHADOW" | "INNER_SHADOW";
			color: RGBA;
			offset: { x: number; y: number };
			radius: number;
			spread: number;
	  }
	| { type: "LAYER_BLUR" | "BACKGROUND_BLUR"; radius: number };

export interface StrokeSpec {
	color: RGBA;
	weights: Sides;
	style: "SOLID" | "DASHED" | "DOTTED";
	align: "INSIDE" | "OUTSIDE";
	dash?: [number, number];
	/** Dotted borders draw round dots. */
	cap?: "ROUND";
}

export type PrimaryAlign =
	| "MIN"
	| "MAX"
	| "CENTER"
	| "SPACE_BETWEEN"
	| "SPACE_AROUND"
	| "SPACE_EVENLY";
export type CounterAlign = "MIN" | "MAX" | "CENTER" | "BASELINE";
export type ChildSizing = "FIXED" | "HUG" | "FILL";
export type ConstraintKind = "MIN" | "CENTER" | "MAX" | "STRETCH" | "SCALE";

/** Stack auto layout (spec §7.3). `padding` is the Figma padding (CSS padding + absorbed margins). */
export interface AutoLayoutSpec {
	mode: "HORIZONTAL" | "VERTICAL";
	wrap: boolean;
	itemSpacing: number;
	/** Wrap only: spacing between lines. */
	counterAxisSpacing?: number;
	primaryAlign: PrimaryAlign;
	counterAlign: CounterAlign;
	/** Wrap only. */
	alignContent?: "AUTO" | "SPACE_BETWEEN";
	padding: Sides;
	/** The container's own sizing per axis (HUG = Figma AUTO, applied in FINALIZE). */
	sizingH: "FIXED" | "HUG";
	sizingV: "FIXED" | "HUG";
	strokesIncludedInLayout: boolean;
	/** "First on top" (spec §8.3). */
	itemReverseZIndex?: boolean;
	/** What the stack was inferred from. */
	source: "flex" | "grid" | "block" | "inline" | "table";
}

export interface GridTrackSpec {
	type: "FLEX" | "FIXED" | "HUG";
	/** FIXED: px. FLEX: fr (always 1 here). */
	value?: number;
}

export interface GridLayoutSpec {
	mode: "GRID";
	columns: GridTrackSpec[];
	rows: GridTrackSpec[];
	columnGap: number;
	rowGap: number;
	padding: Sides;
	sizingH: "FIXED" | "HUG";
	sizingV: "FIXED" | "HUG";
	strokesIncludedInLayout: boolean;
}

export type GridChildAlign = "MIN" | "CENTER" | "MAX" | "AUTO";

/** How a node sits in its parent (spec §7.3), filled by layout inference. */
export interface LayoutChildSpec {
	positioning: "AUTO" | "ABSOLUTE";
	sizingH: ChildSizing;
	sizingV: ChildSizing;
	/** Absolute children, and children of frames without auto layout. */
	constraints?: { horizontal: ConstraintKind; vertical: ConstraintKind };
	grid?: {
		row: number;
		column: number;
		rowSpan: number;
		columnSpan: number;
		horizontalAlign: GridChildAlign;
		verticalAlign: GridChildAlign;
	};
}

/** Reason codes for containers that stayed absolute (spec §7.7). */
export type LayoutFallbackCode =
	| "RELATIVE_OFFSET"
	| "TRANSFORMED_CHILD"
	| "FLOAT_LAYOUT"
	| "WRITING_MODE"
	| "WRAP_REVERSE"
	| "MIXED_FLOW"
	| "UNEVEN_SPACING"
	| "MIXED_ALIGN"
	| "GRID_OVERLAP"
	| "UNSUPPORTED_GRID"
	| "SIMULATION_MISMATCH"
	| "PAINT_ORDER_CONFLICT"
	| "DISABLED";

/** Design-system bindings (spec §10.5); filled by DS planning. */
export interface BindSpec {
	fills?: Array<string | null>;
	strokeColor?: string;
	fields?: Partial<Record<string, string>>;
	effectStyleId?: string;
	effects?: Array<{
		color?: string;
		radius?: string;
		spread?: string;
		offsetX?: string;
		offsetY?: string;
	} | null>;
	/**
	 * Extension: fill variable of each "Border/<side>" overlay rect (FrameSpec.sideOverlays), which
	 * the planner turns into rect ops of their own (shapeFill, §10.2).
	 */
	sideOverlays?: Partial<Record<"top" | "right" | "bottom" | "left", string>>;
}

export interface SpecTransform {
	/** Degrees, clockwise (CSS rotate direction). */
	rotation: number;
	/** Already applied to the box (informational). */
	scaleX: number;
	scaleY: number;
	/**
	 * The CSS translation, already folded into `box` (and into every descendant's box), so the
	 * planner must not add it again.
	 */
	tx: number;
	ty: number;
	/** Transform origin relative to the box's top-left corner. */
	originX: number;
	originY: number;
}

export interface BaseSpec {
	/** "f0:n123" (frame index + raw index); synthetic nodes add a suffix ("f0:n123~shadow"). */
	id: string;
	name: string;
	tag: string;
	role?: string;
	/** Document space, translation applied, rotation not (the builder rotates about the origin). */
	box: Box;
	opacity?: number;
	blendMode?: BlendModeName;
	/** Present only when the node is rotated. */
	transform?: SpecTransform;
	flow: "in" | "abs" | "fixed";
	/** px offsets from the containing block, for constraints (abs/fixed only). */
	inset?: { top?: number; right?: number; bottom?: number; left?: number };
	child?: LayoutChildSpec;
	hints?: { varRefs?: Record<string, [string, string]>; palette?: number };
	bind?: BindSpec;
}

export interface FrameSpec extends BaseSpec {
	type: "FRAME";
	fills: PaintSpec[];
	strokes?: StrokeSpec;
	radius?: Corners;
	effects?: EffectSpec[];
	clips: boolean;
	/** CSS padding (layout padding lives in `layout.padding`). */
	padding: Sides;
	layout?: AutoLayoutSpec | GridLayoutSpec;
	children: SpecNode[];
	/** Border sides whose color differs from the stroke: absolute rects drawn first ("Border/<side>"). */
	sideOverlays?: Array<{
		side: "top" | "right" | "bottom" | "left";
		color: RGBA;
		width: number;
	}>;
	isRoot?: boolean;
	/** Root only: page-level position:fixed children, kept last (numberOfFixedChildren). */
	fixedChildren?: number;
	/** Why the container has no auto layout (absent when it has one or has no in-flow children). */
	layoutFallback?: LayoutFallbackCode;
}

export interface TextRun {
	start: number;
	end: number;
	fontStack: string[];
	weight: number;
	italic: boolean;
	size: number;
	lineHeight: { unit: "AUTO" } | { unit: "PIXELS"; value: number };
	letterSpacing: number;
	color: RGBA;
	decoration: "NONE" | "UNDERLINE" | "STRIKETHROUGH";
	/** Figma's TextDecorationStyle (no DASHED). */
	decorationStyle?: "SOLID" | "DOTTED" | "WAVY";
	decorationColor?: RGBA;
	/** px; absent = AUTO. */
	decorationThickness?: number;
	decorationOffset?:
		| { unit: "AUTO" }
		| { unit: "PIXELS" | "PERCENT"; value: number };
	decorationSkipInk?: boolean;
	textCase: "ORIGINAL" | "UPPER" | "LOWER" | "TITLE" | "SMALL_CAPS";
	href?: string;
	varRefs?: Record<string, [string, string]>;
	/** Set by font planning (fonts.ts). */
	font?: { family: string; style: string };
	/**
	 * Design-system bindings for this run (spec §10.5), filled by DS planning. A run with a
	 * textStyleId carries no typography fields (the style defines them); only `fill` may be bound.
	 */
	bind?: RunBindSpec;
}

/** Per-run bindings (spec §10.5). Field names are BINDABLE_FIELDS text fields, or "fill". */
export interface RunBindSpec {
	textStyleId?: string;
	fields?: Partial<
		Record<
			| "fontSize"
			| "lineHeight"
			| "letterSpacing"
			| "fontFamily"
			| "fontStyle"
			| "fontWeight"
			| "fill",
			string
		>
	>;
}

export interface TextSpec extends BaseSpec {
	type: "TEXT";
	characters: string;
	runs: TextRun[];
	align: "LEFT" | "CENTER" | "RIGHT" | "JUSTIFIED";
	autoResize: "WIDTH_AND_HEIGHT" | "HEIGHT" | "NONE";
	truncation?: { maxLines: number | null };
	paragraphIndent?: number;
	list?: {
		type: "ORDERED" | "UNORDERED";
		spacing: number;
		ranges: Array<[number, number]>;
	};
	/** background-clip:text paints for the whole node; when present the builder skips run fills. */
	fills?: PaintSpec[];
	effects?: EffectSpec[];
	stroke?: { color: RGBA; width: number };
}

export interface SvgSpec extends BaseSpec {
	type: "SVG";
	/** Index into the frame's svg table; -1 while `svgRequest` is pending. */
	svg: number;
	/** Image key to use when the SVG can't be built (or an `<img src=*.svg>` can't be read). */
	fallbackImage?: string;
	/** SvgImageRequest key for `<img>` SVGs resolved by the images pipeline. */
	svgRequest?: string;
}

export interface ImageSpec extends BaseSpec {
	type: "IMAGE";
	/** Image (or raster) request key until the images pipeline substitutes the Figma hash. */
	image: string;
	scaleMode: ImageScaleMode;
	imageTransform?: Matrix2x3;
	scalingFactor?: number;
	radius?: Corners;
	strokes?: StrokeSpec;
	effects?: EffectSpec[];
	/** Raster reason when this is a screenshot of something Figma can't represent. */
	raster?: string;
}

/**
 * Plain rectangle: the "Shadow" helper (spread rule), inline-decoration fragments, uncovered
 * background images and image placeholders. Not in the spec's union, but its build op ("rect")
 * is (§11.2).
 */
export interface RectSpec extends BaseSpec {
	type: "RECT";
	fills: PaintSpec[];
	strokes?: StrokeSpec;
	radius?: Corners;
	effects?: EffectSpec[];
	synthetic: "shadow" | "decor" | "background" | "placeholder";
}

export type SpecNode = FrameSpec | TextSpec | SvgSpec | ImageSpec | RectSpec;

export interface FrameStats {
	layers: number;
	text: number;
	images: number;
	vectors: number;
	rasters: number;
	autoLayoutFrames: number;
	gridFrames: number;
	absoluteFrames: number;
}

/** One output frame (one viewport × one captured root). */
export interface FrameSpecRoot {
	/** Frame index within the call (ids are prefixed "f<frameIndex>:"). */
	frameIndex: number;
	name: string;
	viewport: ResolvedViewport;
	selector?: string;
	root: FrameSpec;
	/** SVG markups referenced by SvgSpec.svg (only the ones this frame uses). */
	svgs: string[];
	zOrder: "chrome" | "approximated";
	layoutFallbacks: Record<string, number>;
	stats: FrameStats;
	truncated: boolean;
	/** Internal per-node data for the refinement stages; finishFrame() drops it. */
	meta?: Map<string, SpecNodeMeta>;
	/**
	 * The page's custom-property palette for design-system matching (SpecNode.hints.palette
	 * indexes its scopes). Set by the pipeline from the viewport's RawCapture; shared, not copied.
	 */
	dsContext?: { palette: RawPalette; rootFontPx: number };
}

export interface ImageRequest {
	key: string;
	url: string;
	kind: RawImage["kind"];
	natural?: [number, number];
	dataUrl?: string;
	/** Spec ids whose paint or node uses this image. */
	nodes: string[];
}

export interface RasterRequest {
	key: string;
	/** Document CSS px, as the collector measured (the screenshot clip). */
	rect: { x: number; y: number; width: number; height: number };
	scale: number;
	reason: string;
	nodeId: string;
}

export interface SvgImageRequest {
	key: string;
	url: string;
	width: number;
	height: number;
	nodeId: string;
	/** Image request key used when SVG_TEXT_SOURCE fails (transcoded raster instead). */
	fallbackImage: string;
}

/**
 * CSS facts a node keeps for the refinement stages (layout inference, simplify, z-order). Not part
 * of the build plan.
 */
export interface SpecNodeMeta {
	/** Raw collector index, or -1 for synthetic nodes. */
	raw: number;
	/** Pre-order DOM rank (tie-breaker for paint order). */
	dom: number;
	/** Paint order: Chrome's (DOMSnapshot) or synthesized by the fallback heuristic. */
	po: number;
	/** `po` is Chrome's own for this element (not inherited from the parent). */
	ownPo?: boolean;
	/** Synthetic first children (shadow helper, decoration, uncovered backgrounds) stay first. */
	pin?: boolean;
	/** §8.2 priority of the name (0 = data-figma-name … 6 = tag). */
	nameRank: number;
	/** The element's own computed style keys (as a container). */
	style: Readonly<Record<string, string>>;
	/** The style that decides how the node sits in its parent (a collapsed wrapper's, §8.1). */
	childStyle: Readonly<Record<string, string>>;
	/** Any non-identity CSS transform (TRANSFORMED_CHILD, stacking context). */
	transformed: boolean;
	/** CSS translation of the transform (constraint CENTER detection). */
	translate: [number, number];
	/** Text: laid out by a block-level box (its width is the containing block's). */
	blockText?: boolean;
	/** Mixed inline content container (spec §5.3.2). */
	inlineFlow?: boolean;
	/** Set by layout inference: the node would hug its content on that axis (§7.4). */
	hugH?: boolean;
	hugV?: boolean;
	/** Set by layout inference on children of stacks: FILL on that axis. */
	fillH?: boolean;
	fillV?: boolean;
	/** Moved out of its DOM parent by z-order hoisting. */
	hoisted?: boolean;
	/** Table cell: FIXED width in its row (spec §7.2 step 4). */
	tableCell?: boolean;
}

// ---------------------------------------------------------------------------------------------
// Figma side: probe result (spec §11.1) and the build plan (§11.2). Everything here crosses the
// plugin boundary as JSON inside encodePayload(), so it is plain data only.
// ---------------------------------------------------------------------------------------------

/** A variable value per mode as the probe emits it (spec §11.1 step 5). */
export type ProbeVariableValue =
	| { r: number; g: number; b: number; a: number }
	| number
	| string
	| boolean
	| { alias: string }
	| {
			composed: {
				color:
					| { r: number; g: number; b: number; a: number }
					| { alias: string };
				opacity: number | { alias: string };
			};
	  }
	| null;

export interface ProbeVariable {
	id: string;
	key: string;
	name: string;
	collectionId: string;
	type: "COLOR" | "FLOAT" | "STRING" | "BOOLEAN";
	scopes: string[];
	web: string | null;
	remote: boolean;
	hidden: boolean;
	/** modeId → value. */
	values: Record<string, ProbeVariableValue>;
}

export interface ProbeCollection {
	id: string;
	name: string;
	modes: Array<{ modeId: string; name: string }>;
	defaultModeId: string;
	remote: boolean;
}

export interface ProbeTextStyle {
	id: string;
	name: string;
	fontName: { family: string; style: string };
	fontSize: number;
	lineHeight: { unit: "AUTO" } | { unit: "PIXELS" | "PERCENT"; value: number };
	letterSpacing: { unit: "PIXELS" | "PERCENT"; value: number };
	textCase: string;
	textDecoration: string;
	remote: boolean;
	/**
	 * Paragraph settings applying the style also replaces (TextStyle typings); absent fields
	 * weren't readable. The matcher refuses a style whose values differ from what the import sets.
	 */
	paragraph?: {
		paragraphIndent?: number;
		paragraphSpacing?: number;
		listSpacing?: number;
		leadingTrim?: string;
		textWrapStyle?: string;
		hangingList?: boolean;
		hangingPunctuation?: boolean;
	};
}

export interface ProbeEffectStyle {
	id: string;
	name: string;
	/** Figma Effect objects as read (DROP_SHADOW / INNER_SHADOW / LAYER_BLUR / BACKGROUND_BLUR). */
	effects: Array<{
		type: string;
		radius: number;
		visible: boolean;
		color?: { r: number; g: number; b: number; a: number };
		offset?: { x: number; y: number };
		spread?: number;
	}>;
	remote: boolean;
}

export interface ProbeDesignSystem {
	variables: ProbeVariable[];
	collections: ProbeCollection[];
	/** Read-only listing of library collections enabled in this file (≤ 50). */
	libraries: Array<{
		libraryName: string;
		collectionName: string;
		key: string;
	}>;
	textStyles: ProbeTextStyle[];
	effectStyles: ProbeEffectStyle[];
	/** Library variables imported this call (only when importLibrary was on). */
	libraryImported: number;
	libraryFailed: number;
	notes: string[];
}

export interface ProbeParent {
	id: string;
	type: "PAGE" | "SECTION" | "FRAME";
	name: string;
	pageId: string;
	x: number;
	y: number;
	w: number;
	h: number;
	/** "NONE" | "HORIZONTAL" | "VERTICAL" | "GRID" (frames only). */
	layoutMode: string;
	/** FRAME parents: clipsContent (content outside the frame's bounds isn't visible). */
	clips?: boolean;
	/** Where new content fits inside the parent (relative to it), right of its children. */
	freeSpace: { x: number; y: number };
}

export interface ProbeResult {
	editorType: string;
	/** null when the private plugin API is unavailable (scripts then compare file names). */
	fileKey: string | null;
	fileName: string;
	/** The page the import lands on (the parent's page, or the current page). */
	page: { id: string; name: string };
	currentPageId: string;
	colorProfile: string;
	/** [[family, [styles…]]…]; absent when the cached list was reused. */
	fonts?: Array<[string, string[]]>;
	parent?: ProbeParent;
	/** Clear space on the target page: right of its top-level children. */
	freeSpace: { x: number; y: number };
	ds?: ProbeDesignSystem;
}

/** Paints as the plugin applies them (buildPaint in BUILD_CHUNK_SCRIPT). */
export type PaintOp =
	| {
			type: "SOLID";
			color: { r: number; g: number; b: number };
			opacity: number;
			css?: string;
			p3?: { r: number; g: number; b: number };
			blendMode?: BlendModeName;
	  }
	| {
			type: "GRADIENT_LINEAR" | "GRADIENT_RADIAL" | "GRADIENT_ANGULAR";
			gradientTransform: Matrix2x3;
			gradientStops: Array<{
				position: number;
				color: { r: number; g: number; b: number; a: number };
			}>;
			opacity: number;
			blendMode?: BlendModeName;
	  }
	| {
			type: "IMAGE";
			imageHash: string;
			scaleMode: ImageScaleMode;
			imageTransform?: Matrix2x3;
			scalingFactor?: number;
			opacity: number;
			blendMode?: BlendModeName;
	  };

export interface StrokeOp {
	paint: Extract<PaintOp, { type: "SOLID" }>;
	weights: Sides;
	style: "SOLID" | "DASHED" | "DOTTED";
	align: "INSIDE" | "OUTSIDE";
	dash?: [number, number];
	cap?: "ROUND";
}

export type EffectOp =
	| {
			type: "DROP_SHADOW" | "INNER_SHADOW";
			color: { r: number; g: number; b: number; a: number };
			offset: { x: number; y: number };
			radius: number;
			spread: number;
			visible: true;
			blendMode: "NORMAL";
	  }
	| { type: "LAYER_BLUR" | "BACKGROUND_BLUR"; radius: number; visible: true };

export interface ChildOp {
	positioning: "AUTO" | "ABSOLUTE";
	sizingH: ChildSizing;
	sizingV: ChildSizing;
	constraints?: { horizontal: ConstraintKind; vertical: ConstraintKind };
	grid?: LayoutChildSpec["grid"];
}

export interface StackLayoutOp {
	mode: "HORIZONTAL" | "VERTICAL";
	wrap: boolean;
	itemSpacing: number;
	counterAxisSpacing?: number;
	primaryAlign: "MIN" | "MAX" | "CENTER" | "SPACE_BETWEEN";
	counterAlign: CounterAlign;
	alignContent?: "AUTO" | "SPACE_BETWEEN";
	padding: Sides;
	strokesIncludedInLayout: boolean;
}

export interface GridLayoutOp {
	mode: "GRID";
	columns: GridTrackSpec[];
	rows: GridTrackSpec[];
	columnGap: number;
	rowGap: number;
	padding: Sides;
	strokesIncludedInLayout: boolean;
}

export interface TextRunOp {
	s: number;
	e: number;
	font: { family: string; style: string };
	size: number;
	lh: { unit: "AUTO" } | { unit: "PIXELS"; value: number };
	ls: number;
	/** Absent when the node has whole-node fills (background-clip:text). */
	fill?: Extract<PaintOp, { type: "SOLID" }>;
	deco: "NONE" | "UNDERLINE" | "STRIKETHROUGH";
	decoStyle?: "SOLID" | "DOTTED" | "WAVY";
	decoColor?: Extract<PaintOp, { type: "SOLID" }>;
	decoThickness?: number;
	decoOffset?: { unit: "AUTO" } | { unit: "PIXELS" | "PERCENT"; value: number };
	skipInk?: boolean;
	textCase: TextRun["textCase"];
	href?: string;
	textStyleId?: string;
	/** field → variable id ("fill" binds the range fill). */
	bind?: Record<string, string>;
}

/** Bindings an op carries into the plugin (spec §10.5); ids are Figma variable / style ids. */
export interface OpBind {
	fills?: Array<string | null>;
	strokeColor?: string;
	fields?: Record<string, string>;
	effects?: Array<{
		color?: string;
		radius?: string;
		spread?: string;
		offsetX?: string;
		offsetY?: string;
	} | null>;
}

export interface BuildOpBase {
	/** Spec id ("f0:n12"), or "@c" for the container. */
	id: string;
	/** Parent spec id, "@c" (the Section), "@page" (the probed page) or "@parent" (placement.parentId). */
	parent: string;
	name: string;
	/** Untransformed box relative to the parent's box (§11.2). */
	rel: Box;
	/** Top-level node in the person's file: marked with setPluginData("fhImport", importId). */
	tag?: true;
	/** Return the Figma id (frames, roots, fixed children): later chunks parent to them. */
	keepId?: true;
	/** Rotation about (ox, oy) in the node's own box, degrees clockwise (CSS). */
	rot?: { angle: number; ox: number; oy: number };
	child?: ChildOp;
	opacity?: number;
	blendMode?: BlendModeName;
	effects?: EffectOp[];
	effectStyleId?: string;
	bind?: OpBind;
	/** Root frames only: collections pinned to a non-default mode (spec §11.2). */
	explicitModes?: Array<{ collectionId: string; modeId: string }>;
}

export interface ContainerOp extends BuildOpBase {
	op: "container";
}

export interface FrameOp extends BuildOpBase {
	op: "frame";
	fills: PaintOp[];
	strokes?: StrokeOp;
	radius?: Corners;
	clips: boolean;
	layout?: StackLayoutOp | GridLayoutOp;
	root?: true;
}

export interface RectOp extends BuildOpBase {
	op: "rect" | "image";
	fills: PaintOp[];
	strokes?: StrokeOp;
	radius?: Corners;
}

export interface TextOp extends BuildOpBase {
	op: "text";
	characters: string;
	runs: TextRunOp[];
	align: TextSpec["align"];
	autoResize: TextSpec["autoResize"];
	/** Only in-flow child of an auto-layout parent: a hugging one-line text may align the parent. */
	soleChild?: boolean;
	truncation?: { maxLines: number | null };
	paragraphIndent?: number;
	list?: TextSpec["list"];
	/** Whole-node fills (gradient text); run fills are skipped when present. */
	fills?: PaintOp[];
	stroke?: { paint: Extract<PaintOp, { type: "SOLID" }>; width: number };
}

export interface SvgOp extends BuildOpBase {
	op: "svg";
	/** Key into the chunk's `svgs` table. */
	svg: string;
}

export type BuildOp = ContainerOp | FrameOp | RectOp | TextOp | SvgOp;

/** One FINALIZE entry, post-order (spec §11.5). */
export interface FinalizeEntry {
	id: string;
	/** The frame's own auto-layout axes that hug (Figma AUTO). */
	ownH?: true;
	ownV?: true;
	/** Sizing as a child of an auto-layout parent. */
	childH?: "HUG";
	childV?: "HUG";
	itemReverseZIndex?: true;
}

export interface ReferenceTile {
	imageHash: string;
	/** Relative to the root frame. */
	rel: Box;
}

export interface BuildChunk {
	index: number;
	ops: BuildOp[];
	/** svg key → sanitized markup, only the ones this chunk's ops use. */
	svgs: Record<string, string>;
	fonts: Array<{ family: string; style: string }>;
	vars: string[];
	collections: string[];
	/**
	 * Weighted op count (text 3, svg 2, other 1), and the payload's bytes as sent: `bytes` inside
	 * the script (every quote and backslash escaped once more), `relayBytes` inside the Cloud relay
	 * message (escaped once more again).
	 */
	weight: number;
	bytes: number;
	relayBytes: number;
}

export interface BuildPlan {
	importId: string;
	/** Section / parent / page the import lands in. */
	container:
		| { kind: "section"; name: string; parent: "@page" | "@parent" }
		| { kind: "parent" | "page"; name: string };
	chunks: BuildChunk[];
	finalize: FinalizeEntry[];
	/** Root frame spec ids, in frame order. */
	roots: string[];
	/** Root spec id → the layer name the build gives it (differs from FrameSpecRoot.name with placement.name and no Section). */
	rootNames: Map<string, string>;
	/** Root id → number of page-level fixed children (moved last, numberOfFixedChildren). */
	fixed: Array<{ root: string; ids: string[] }>;
	reference: Array<{ root: string; tiles: ReferenceTile[] }>;
	/** spec id → parent spec id, for remapFailedParents. */
	parentOf: Map<string, string>;
	/** spec id → box in container coordinates (roots placed), for remapFailedParents. */
	absBox: Map<string, Box>;
	/** spec ids of containers with auto layout (stack or grid). */
	autoLayout: Set<string>;
	/** spec ids that are top-level (tagged). */
	topLevel: Set<string>;
	/** Section size after layout (container coordinates), for the result and FINALIZE. */
	sectionPadding: number;
	svgColorBindings: Record<string, string>;
	stats: { ops: number; text: number; svgs: number; images: number };
}
