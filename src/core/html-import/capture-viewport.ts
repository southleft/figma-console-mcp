/**
 * One viewport's capture sequence (spec §12.1 step 8, browser half):
 * emulate → load (load events, waitForSelector, font/image waits, settle, bot check) → inner scroll
 * container → scroll pass → actions → scroll reset → PREPARE → [cascade availability] → COLLECTOR
 * → DOM snapshot → [cascade hints + their verification values].
 *
 * Built on the CaptureSession interface only, so Local, attach and Cloud share it. Every wait is
 * server-side (§4.4.0). Resources and screenshots belong to the pipeline, which runs them right
 * after this returns, on the same layout.
 *
 * Cascade hints (§4.4.10) run only when design-system matching wants them: one cheap availability
 * call before COLLECTOR decides between Chrome's cascade (after the snapshot, by signature) and
 * the in-page matcher (COLLECTOR with pageMatcher, fed the cross-origin sheet texts).
 */

import { sleep } from "./async-util.js";
import { runActions } from "./cdp/actions.js";
import {
	COLLECTOR_SOURCE,
	PREPARE_SOURCE,
	SCROLL_SOURCE,
	VAR_RESOLVE_SOURCE,
} from "./collector.js";
import { abortError, HtmlImportError } from "./errors.js";
import type {
	BackendKind,
	CaptureSession,
	CascadeHintRequest,
	CascadeHints,
	CollectorFailure,
	DomSnapshotSummary,
	ImportRequest,
	LoadResult,
	LoadTarget,
	PrepareResult,
	RawCapture,
	ResolvedViewport,
	ScrollContainerResult,
} from "./types.js";
import type { WarningCollector } from "./warnings.js";

const SCROLL_STEP_SLEEP_MS = 120;
const SCROLL_STEPS_MAX = 60;
const PROBE_TIMEOUT_MS = 5_000;
const PREPARE_TIMEOUT_MS = 20_000;
/** JS-on pages get a moment to react to finished animations before measuring (§5.2 step 1). */
const POST_FREEZE_SLEEP_MS = 50;
/** Transformed elements PREPARE examines; the rest stay transformed and are rasterized. */
const MAX_TRANSFORMED = 2_000;
const MIN_COLLECT_TIMEOUT_MS = 10_000;
const VAR_RESOLVE_TIMEOUT_MS = 10_000;
/** (node, custom property) pairs verified in one VAR_RESOLVE batch; past it hints are dropped. */
const VAR_RESOLVE_PAIRS_MAX = 30_000;

export type CaptureRequest = Pick<
	ImportRequest,
	| "mode"
	| "limits"
	| "fullPage"
	| "expandScrollContainers"
	| "maxHeight"
	| "colorScheme"
	| "selectors"
	| "selectorAll"
	| "exclude"
	| "hideOverlays"
	| "waitForSelector"
	| "settleMs"
	| "actions"
	| "javascript"
	| "freezeAnimations"
	| "rasterizeUnsupported"
	| "images"
	| "timeoutMs"
>;

export interface CaptureViewportInput {
	session: CaptureSession;
	request: CaptureRequest;
	viewport: ResolvedViewport;
	target: LoadTarget;
	backendKind: BackendKind;
	signal: AbortSignal;
	warnings: WarningCollector;
	/** Frames this viewport may still produce (selector captures; the per-call frame cap). */
	maxRoots?: number;
	/** Attach mode turns click/type/press off unless the env opt-in is set. */
	allowStateChangingActions?: boolean;
	/** CSS custom-property hints for design-system matching (off: hintSource "none"). */
	cascadeHints?: boolean;
}

export interface ViewportCapture {
	load: LoadResult;
	prepare: PrepareResult;
	raw: RawCapture;
	/** Length of the collector's JSON string (the pipeline's memory accounting). */
	rawChars: number;
	snapshot: DomSnapshotSummary | null;
	/** Chrome's cascade hints (raw index → CSS property → "--name"); null without them. */
	hints: CascadeHints | null;
	/** The custom properties' values at each hinted node (VAR_RESOLVE), for verification. */
	hintValues: Map<number, Record<string, string>> | null;
	hintSource: "cascade" | "page-matcher" | "none";
	timings: {
		loadMs: number;
		scrollMs: number;
		actionsMs: number;
		prepareMs: number;
		collectMs: number;
		snapshotMs: number;
	};
}

const VAR_PARTIAL_MESSAGE =
	"Not every value could be traced to the CSS custom property that produced it (large or slow page); those values were matched to tokens by value alone.";

/** Messages for the collector's own warning codes (RawCapture.warnings). */
const RAW_WARNING_MESSAGES: Record<string, string> = {
	TRUNCATED_LAYERS:
		"The page has more elements than the capture budget; content past it is rasterized or left out.",
	RASTER_CAP:
		"More parts needed rasterizing than the per-frame cap; the rest are placeholders.",
	CROSS_ORIGIN_IFRAME:
		"Cross-origin iframes can't be read, so they are imported as images.",
	CLOSED_SHADOW_ROOT:
		"Web components with closed shadow roots are imported as images.",
	SVG_CAP: "The SVG budget was reached; further SVGs are imported as images.",
	TRANSFORM_RASTERIZED:
		"3D or perspective transforms can't be rebuilt as layers, so they are imported as images.",
	VAR_ATTRIBUTION_PARTIAL: VAR_PARTIAL_MESSAGE,
};

/** Folds RawCapture.warnings ("CODE" / "CODE:example") into the result's warning collector. */
export function reportRawWarnings(
	raw: Pick<RawCapture, "warnings">,
	warnings: WarningCollector,
): void {
	for (const entry of raw.warnings ?? []) {
		const colon = entry.indexOf(":");
		const code = colon === -1 ? entry : entry.slice(0, colon);
		const example = colon === -1 ? undefined : entry.slice(colon + 1);
		if (!/^[A-Z][A-Z0-9_]{2,40}$/.test(code)) continue;
		const message =
			RAW_WARNING_MESSAGES[code] ??
			"The capture reported a problem with part of the page.";
		warnings.add(code, message, example ? { example } : undefined);
	}
}

/** Splits a tall clip into tiles of at most maxTilePx output pixels (Figma's image limit). */
export function tileClips(
	clip: { x: number; y: number; width: number; height: number },
	scale: number,
	maxTilePx = 4096,
): Array<{ x: number; y: number; width: number; height: number }> {
	const maxCss = Math.max(1, Math.floor(maxTilePx / Math.max(scale, 0.01)));
	const out: Array<{ x: number; y: number; width: number; height: number }> =
		[];
	for (let y = clip.y; y < clip.y + clip.height; y += maxCss) {
		out.push({
			x: clip.x,
			y,
			width: clip.width,
			height: Math.min(maxCss, clip.y + clip.height - y),
		});
	}
	return out;
}

function collectorError(f: CollectorFailure, width: number): HtmlImportError {
	const sel = f.error.selector;
	switch (f.error.code) {
		case "SELECTOR_INVALID":
			return new HtmlImportError(
				"SELECTOR_INVALID",
				`\`${sel}\` isn't a valid CSS selector.`,
			);
		case "SELECTOR_HIDDEN":
			return new HtmlImportError(
				"SELECTOR_NOT_FOUND",
				`\`${sel}\` matches only elements that aren't visible at ${width}px.`,
			);
		default:
			return new HtmlImportError(
				"SELECTOR_NOT_FOUND",
				`No element matches \`${sel}\` at ${width}px.`,
			);
	}
}

async function scrollPass(
	session: CaptureSession,
	viewportHeight: number,
	maxHeight: number,
	signal: AbortSignal,
): Promise<void> {
	const step = Math.max(1, Math.floor(viewportHeight * 0.8));
	let y = 0;
	for (let n = 0; n < SCROLL_STEPS_MAX; n++) {
		const r = await session.evaluate<{ scrollHeight: number; y: number }>(
			SCROLL_SOURCE(y),
			{
				timeoutMs: PROBE_TIMEOUT_MS,
				signal,
			},
		);
		const limit = Math.min(r?.scrollHeight ?? 0, maxHeight);
		// Nothing below the first screen: no lazy content to reveal.
		if (n === 0 && limit <= viewportHeight + 1) break;
		if (y >= limit) break;
		await sleep(SCROLL_STEP_SLEEP_MS, signal);
		y += step;
	}
	await session.evaluate(SCROLL_SOURCE(0), {
		timeoutMs: PROBE_TIMEOUT_MS,
		signal,
	});
	await session.waitForNetworkIdle({
		quietMs: 500,
		maxMs: 3000,
		maxInflight: 0,
	});
}

export async function captureViewport(
	input: CaptureViewportInput,
): Promise<ViewportCapture> {
	const { session, request: req, viewport: vp, signal, warnings } = input;
	const t0 = Date.now();
	const check = (): void => {
		if (signal.aborted) throw abortError(signal);
	};

	await session.emulate({
		width: vp.width,
		height: vp.height,
		deviceScaleFactor: vp.deviceScaleFactor,
		mobile: vp.mobile,
		colorScheme: req.colorScheme,
		reducedMotion: req.freezeAnimations,
		javascript: req.javascript,
	});
	const loadOpts: Parameters<CaptureSession["load"]>[1] = {
		timeoutMs: req.timeoutMs,
		settleMs: req.settleMs,
		signal,
	};
	if (req.waitForSelector) loadOpts.waitForSelector = req.waitForSelector;
	const load = await session.load(input.target, loadOpts);
	const tLoad = Date.now();
	check();

	// A page without <meta name="viewport"> is laid out 980 px wide on a phone. Captured as-is, a
	// 480 px frame got the 980 px layout's height (844 × 980 / 480 = 1724 px, mostly blank) and a
	// false overflow warning (found live). Lay it out at the width that was asked for instead.
	if (vp.mobile) {
		const layoutWidth = await session.evaluate<number>("window.innerWidth", { timeoutMs: PROBE_TIMEOUT_MS, signal });
		if (typeof layoutWidth === "number" && layoutWidth > vp.width + 1) {
			await session.emulate({
				width: vp.width,
				height: vp.height,
				deviceScaleFactor: vp.deviceScaleFactor,
				mobile: false,
				colorScheme: req.colorScheme,
				reducedMotion: req.freezeAnimations,
				javascript: req.javascript,
			});
			warnings.add(
				"NO_VIEWPORT_META",
				`This page has no viewport meta tag, so a phone would show its ${Math.round(layoutWidth)} px desktop layout zoomed out. It was captured laid out at ${vp.width} px instead.`,
			);
			check();
		}
	}

	const hasSelectors = req.selectors.length > 0;
	if (req.fullPage) {
		await session.evaluate(PREPARE_SOURCE.eager(), {
			timeoutMs: PROBE_TIMEOUT_MS,
			signal,
		});
		const sc = await session.evaluate<ScrollContainerResult>(
			PREPARE_SOURCE.scrollContainer(req.expandScrollContainers),
			{ timeoutMs: PREPARE_TIMEOUT_MS, signal },
		);
		if (sc?.found) {
			if (sc.expanded) {
				warnings.add(
					"SCROLL_CONTAINER_EXPANDED",
					`This page scrolls inside ${sc.name ?? "an inner element"}; it was expanded to its full height. Layouts that pin a footer to the viewport can shift.`,
				);
			} else {
				warnings.add(
					"INNER_SCROLL_CONTAINER",
					`This page scrolls inside ${sc.name ?? "an inner element"}; only the visible part was captured. Pass expandScrollContainers: true to capture all of it.`,
				);
			}
		}
		if (!hasSelectors)
			await scrollPass(session, vp.height, req.maxHeight, signal);
	}
	const tScroll = Date.now();
	check();

	let hovered = false;
	if (req.actions.length > 0) {
		const r = await runActions(session, req.actions, {
			signal,
			settleMs: req.settleMs,
			width: vp.width,
			timeoutMs: req.timeoutMs,
			allowStateChanging: input.allowStateChangingActions !== false,
		});
		hovered = r.hovered;
	}
	// Keep the scroll a hover needs (moving would drop :hover); otherwise collect from the top.
	if (!hovered)
		await session.evaluate(SCROLL_SOURCE(0), {
			timeoutMs: PROBE_TIMEOUT_MS,
			signal,
		});
	const tActions = Date.now();
	check();

	const prepare = await session.evaluate<PrepareResult>(
		PREPARE_SOURCE({
			freeze: req.freezeAnimations,
			exclude: req.exclude,
			hideOverlays: req.hideOverlays,
			roots: hasSelectors ? req.selectors : null,
			measureHtml: req.mode === "cloud",
			maxTransformed: MAX_TRANSFORMED,
		}),
		{ timeoutMs: PREPARE_TIMEOUT_MS, signal },
	);
	if (prepare.invalidSelector !== undefined) {
		throw new HtmlImportError(
			"SELECTOR_INVALID",
			`\`${prepare.invalidSelector}\` isn't a valid CSS selector.`,
		);
	}
	if (req.freezeAnimations && !prepare.freezeSheet) {
		warnings.add(
			"FREEZE_PARTIAL",
			"The page's security policy blocked the animation freeze; animations started later by page scripts may be mid-way.",
		);
	}
	for (const name of prepare.overlaysHidden) {
		warnings.add(
			"OVERLAYS_HIDDEN",
			"Cookie banners, chat widgets or modal overlays were hidden.",
			{
				example: name,
			},
		);
	}
	if (hovered && prepare.scrollY !== 0) {
		warnings.add(
			"ACTION_SCROLLED",
			"A hover action needed the page scrolled, so it was captured scrolled; fixed elements sit where they were on screen.",
		);
	}
	if (req.javascript && req.freezeAnimations)
		await sleep(POST_FREEZE_SLEEP_MS, signal);
	const tPrepare = Date.now();
	check();

	// Cascade availability decides how var() hints are found (spec §4.4.10).
	let hintSource: ViewportCapture["hintSource"] = "none";
	let extraSheets: Array<{ href: string; text: string }> = [];
	if (input.cascadeHints) {
		const available = session.cascadeAvailable
			? await session.cascadeAvailable()
			: true;
		if (available) hintSource = "cascade";
		else {
			hintSource = "page-matcher";
			extraSheets = await session.crossOriginSheets().catch(() => []);
		}
		check();
	}

	const collectTimeout = Math.max(MIN_COLLECT_TIMEOUT_MS, req.timeoutMs);
	const limits = req.limits;
	const json = await session.evaluate<string>(
		COLLECTOR_SOURCE({
			roots: hasSelectors ? req.selectors : null,
			selectorAll: req.selectorAll,
			maxRoots: Math.max(1, input.maxRoots ?? limits.frameMaxCount),
			maxElements: limits.elementsVisitedMax,
			maxBytes: limits.rawCaptureMaxBytes,
			maxMs: collectTimeout - 2_000,
			rasterizeUnsupported: req.rasterizeUnsupported,
			imageMode: req.images,
			javascript: req.javascript,
			svgMaxBytes: limits.svgMaxBytes,
			svgTotalMaxBytes: limits.svgTotalMaxBytes,
			svgMaxCount: limits.svgMaxCount,
			rasterMaxCount: limits.rasterMaxCount,
			imageMaxBytes: limits.imageMaxBytes,
			pageMatcher: hintSource === "page-matcher",
			extraSheets,
		}),
		{ timeoutMs: collectTimeout, signal },
	);
	if (typeof json !== "string")
		throw new Error("The collector returned no capture.");
	const parsed = JSON.parse(json) as RawCapture | CollectorFailure;
	if ("error" in parsed) throw collectorError(parsed, vp.width);
	const raw = parsed;
	reportRawWarnings(raw, warnings);
	const tCollect = Date.now();
	check();

	const snapshot = await session.domSnapshot({
		elementsVisited: raw.counts.visited ?? raw.nodes.length,
		htmlChars: prepare.htmlChars,
	});
	const tSnapshot = Date.now();

	let hints: CascadeHints | null = null;
	let hintValues: Map<number, Record<string, string>> | null = null;
	if (hintSource === "cascade") {
		hints = await session.cascadeHints(cascadeRequests(raw), {
			maxNodes: limits.varHintNodesMax,
			maxMs: limits.varHintMs,
		});
		check();
		const resolved = await resolveHintValues(session, hints, signal);
		hintValues = resolved.values;
		if (hints.partial || resolved.partial)
			warnings.add("VAR_ATTRIBUTION_PARTIAL", VAR_PARTIAL_MESSAGE);
	}

	return {
		load,
		prepare,
		raw,
		rawChars: json.length,
		snapshot,
		hints,
		hintValues,
		hintSource,
		timings: {
			loadMs: tLoad - t0,
			scrollMs: tScroll - tLoad,
			actionsMs: tActions - tScroll,
			prepareMs: tPrepare - tActions,
			collectMs: tCollect - tPrepare,
			snapshotMs: tSnapshot - tCollect,
		},
	};
}

// ---------------------------------------------------------------------------------------------
// Cascade hint requests and verification (spec §4.4.10 steps 1 and 7)
// ---------------------------------------------------------------------------------------------

const SIDES = [
	["t", "top"],
	["r", "right"],
	["b", "bottom"],
	["l", "left"],
] as const;
const CORNERS = [
	["rtl", "top-left"],
	["rtr", "top-right"],
	["rbr", "bottom-right"],
	["rbl", "bottom-left"],
] as const;
const TEXT_PROPS = [
	"color",
	"font-size",
	"line-height",
	"letter-spacing",
	"font-family",
	"font-weight",
] as const;

function nonZero(v: string | undefined): boolean {
	return !!v && v !== "0px" && v !== "normal" && v !== "0";
}

/**
 * One request per tagged node with bindable values: frames with paints, borders, padding, gaps,
 * radii, shadows or outlines, and every element that owns text runs (for the text properties).
 * Anonymous text nodes have no element (their runs point at the parent, which is requested).
 */
export function cascadeRequests(raw: RawCapture): CascadeHintRequest[] {
	const owners = new Set<number>();
	const fillOwners = new Set<number>();
	for (const n of raw.nodes) {
		for (const r of n.text?.runs ?? []) {
			owners.add(r[3]);
			const rs = raw.runStyles[r[2]];
			if (rs?.tfc && rs.tfc !== rs.c) fillOwners.add(r[3]);
		}
	}
	const out: CascadeHintRequest[] = [];
	for (const n of raw.nodes) {
		if (n.k === "text") continue;
		const s = raw.styles[n.s] ?? {};
		const props: string[] = [];
		if (s.bg && s.bg !== "rgba(0, 0, 0, 0)" && s.bg !== "transparent")
			props.push("background-color");
		for (const [k, side] of SIDES) {
			if (nonZero(s[`b${k}w`])) {
				props.push(`border-${side}-color`, `border-${side}-width`);
			}
			if (nonZero(s[`p${k}`])) props.push(`padding-${side}`);
		}
		if (nonZero(s.rg)) props.push("row-gap");
		if (nonZero(s.cg)) props.push("column-gap");
		for (const [k, corner] of CORNERS)
			if (nonZero(s[k])) props.push(`border-${corner}-radius`);
		if (s.sh) props.push("box-shadow");
		if (s.ols && s.ols !== "none") props.push("outline-color");
		if (owners.has(n.i)) {
			props.push(...TEXT_PROPS);
			if (fillOwners.has(n.i)) props.push("-webkit-text-fill-color");
		}
		if (props.length) out.push({ index: n.i, sig: n.sig, props });
	}
	return out;
}

/**
 * Step 7: each hint's custom property read at its node in one in-page batch, so the normalizer
 * and ds-match keep a hint only when that value equals the computed one (§10.4).
 */
async function resolveHintValues(
	session: CaptureSession,
	hints: CascadeHints,
	signal: AbortSignal,
): Promise<{ values: Map<number, Record<string, string>>; partial: boolean }> {
	const pairs: Array<[number, string]> = [];
	const keys: Array<[number, string]> = [];
	let partial = false;
	for (const [idx, props] of hints.hints) {
		for (const [prop, name] of Object.entries(props)) {
			if (pairs.length >= VAR_RESOLVE_PAIRS_MAX) {
				partial = true;
				break;
			}
			pairs.push([idx, name]);
			keys.push([idx, prop]);
		}
	}
	const values = new Map<number, Record<string, string>>();
	if (!pairs.length) return { values, partial };
	let resolved: unknown;
	try {
		resolved = await session.evaluate<unknown>(VAR_RESOLVE_SOURCE(pairs), {
			timeoutMs: VAR_RESOLVE_TIMEOUT_MS,
			signal,
		});
	} catch (err) {
		if (signal.aborted) throw err;
		return { values, partial: true };
	}
	if (!Array.isArray(resolved)) return { values, partial: true };
	keys.forEach(([idx, prop], i) => {
		const v = resolved[i];
		if (typeof v !== "string") return;
		const rec = values.get(idx) ?? {};
		rec[prop] = v.slice(0, 200);
		values.set(idx, rec);
	});
	return { values, partial };
}
