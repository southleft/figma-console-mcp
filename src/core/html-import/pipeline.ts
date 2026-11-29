/**
 * runImport (spec §12): validate → URL policy → lock → probe Figma (pins the file) → [attach
 * confirmation] → [Cloud quota slot] → open the browser → per viewport, one at a time: capture,
 * normalize, layout, images (uploaded while the browser is still open) → close the browser →
 * plan → build chunks → finalize → report.
 *
 * Every plugin call goes through runPluginScript (one unwrapping rule, file pinning). Every await
 * on the browser or the plugin is bounded by its stage timeout and the call's total budget, and
 * stops on cancellation. Once the first build chunk has been sent, any failure runs CLEANUP
 * (twice when a chunk may still be running in the plugin) unless onError is "keep"; a timed-out
 * chunk is never re-sent, because the plugin keeps executing it.
 *
 * Logging: origin, widths, mode, counts and codes only. Never the URL path or query, HTML, page
 * text, CDP traffic, tokens or image bytes.
 *
 * Worker-safe: the backend (Local Chrome, attach, Cloud) is injected.
 */

import { anySignal, sleep } from "./async-util.js";
import { base64ToBytes } from "./base64.js";
import { captureViewport, tileClips } from "./capture-viewport.js";
import {
	abortError,
	busyError,
	captureUnavailableError,
	HtmlImportError,
	isHtmlImportError,
	type ToolErrorResult,
	toErrorPayload,
	toToolError,
} from "./errors.js";
import { compareBlocks } from "./fidelity.js";
import type { FigmaFontList, FontPlan } from "./fonts.js";
import { buildFrameSpecs } from "./frame-spec.js";
import { randomImportId } from "./hash.js";
import { ImagePipeline } from "./images.js";
import {
	type DsPlan,
	planBuild,
	planFontsForFrames,
	remapFailedParents,
	rootLayerNames,
	splitChunk,
} from "./plan.js";
import {
	BUILD_CHUNK_SCRIPT,
	type BuildChunkPayload,
	type BuildChunkResult,
	CLEANUP_SCRIPT,
	EXPORT_SCRIPT,
	type ExportResult,
	FINALIZE_SCRIPT,
	type FilePin,
	type FinalizeResult,
	IMAGES_SCRIPT,
	type ImagesResult,
	type PluginConnector,
	PROBE_SCRIPT,
	type ProbeOptions,
	runPluginScript,
} from "./plugin-scripts.js";
import { decodePngToBlocks, PngDecodeError } from "./png.js";
import { redactUrlForLog } from "./redact.js";
import { browserLabel, buildResult, frameResult, outline } from "./report.js";
import { validateImportArgs } from "./schema.js";
import type {
	BackendKind,
	Box,
	BuildChunk,
	CaptureBackend,
	CaptureSession,
	FrameSpecRoot,
	ImportHtmlFrameResult,
	ImportHtmlResult,
	ImportHtmlTokensResult,
	ImportMode,
	ImportRequest,
	LoadResult,
	LoadTarget,
	ProbeResult,
	RasterRequest,
} from "./types.js";
import { createUrlPolicy } from "./url-policy.js";
import { WarningCollector } from "./warnings.js";

export interface ToolTextResult {
	content: Array<{ type: "text"; text: string }>;
	isError?: true;
}

export interface PipelineLogger {
	info(obj: Record<string, unknown>, msg?: string): void;
	warn(obj: Record<string, unknown>, msg?: string): void;
}

/**
 * Design-system snapping (spec §10), plugged in by the design-system stage: binds the frames'
 * values to the probed variables/styles (node.bind, run.bind) and reports coverage.
 */
export interface DesignSystemStage {
	plan(
		frames: FrameSpecRoot[],
		probe: ProbeResult,
		ctx: {
			req: ImportRequest;
			fontPlan: FontPlan;
			warnings: WarningCollector;
			/** Where the frames' var() hints came from (tokens.hintSource). */
			hintSource?: ImportHtmlTokensResult["hintSource"];
		},
	): { tokens?: ImportHtmlTokensResult; ds?: DsPlan };
}

export interface PipelineDeps {
	mode: ImportMode;
	getDesktopConnector: () => Promise<PluginConnector>;
	getCaptureBackend?: (target: {
		kind: "url" | "html" | "file";
	}) => CaptureBackend | Promise<CaptureBackend>;
	/** Cloud cost control: a release function, or HtmlImportError (QUOTA_EXCEEDED, BUSY…). */
	acquireSlot?: () => Promise<() => void>;
	protectedLocalPorts?: () => number[];
	designSystem?: DesignSystemStage;
	/** Attach mode only: click/type/press allowed (FIGMA_HTML_IMPORT_CDP_ALLOW_ACTIONS). */
	allowAttachActions?: boolean;
	logger?: PipelineLogger;
	/** Tests: ids and clock. */
	importId?: () => string;
	now?: () => number;
	heartbeatMs?: number;
	/** Delay before the second cleanup pass after a timed-out chunk (spec §11.6: 3 s). */
	cleanupRetryDelayMs?: number;
	/**
	 * Tests: called after each viewport's images were uploaded, with the image bytes still held
	 * (Cloud memory accounting: back to 0 before the next viewport loads).
	 */
	observeViewport?: (o: { index: number; retainedImageBytes: number }) => void;
}

export interface RunHooks {
	/** Combined task and request abort signal. */
	signal?: AbortSignal;
	/** Progress (percent 0–100) at stage boundaries and on the heartbeat. */
	progress?: (percent: number, message: string) => void;
	/**
	 * Attach mode confirmation (spec §4.2.6): null to proceed, or the result to return as is
	 * (input_required, or the not-confirmed result). Absent: proceed.
	 */
	confirmAttach?: (origin: string) => Promise<unknown | null> | unknown | null;
}

const CLEANUP_TIMEOUT_MS = 15_000;
const IMAGES_TIMEOUT_MS = 60_000;
/**
 * Kept free after a build chunk's own timeout. Cleanup doesn't need it (CLEANUP gets its own
 * 15 s even past the deadline, §12.3); it leaves room for finalize and the reply.
 */
const CHUNK_RESERVE_MS = 5_000;
/** A chunk isn't started with less time than this left (its timeout would be too short to build). */
const CHUNK_MIN_MS = 10_000;
/** The relay's EXECUTE_CODE envelope around the script (id, method, timeout). */
const RELAY_ENVELOPE_BYTES = 1024;
const HEARTBEAT_MS = 10_000;
/** Fidelity (§12.5): compared region height in output px, and the narrowest Figma export. */
const FIDELITY_MAX_PX = 8192;
const FIDELITY_MIN_EXPORT_WIDTH = 256;
/** An export reply larger than this isn't decoded (base64 chars). */
const FIDELITY_EXPORT_MAX_B64 = 16 * 1024 * 1024;
/**
 * Verification is skipped rather than started with less than this left: the import is already
 * built, and running into the total budget would make it a TOTAL_TIMEOUT that removes it.
 */
const FIDELITY_MIN_REMAINING_MS = 15_000;
const FIDELITY_RESERVE_MS = 10_000;

function fidelitySkipped(w: WarningCollector, reason: string): void {
	w.add(
		"FIDELITY_SKIPPED",
		"The fidelity comparison was skipped for some frames; screenshot them with figma_capture_screenshot to compare.",
		{ example: reason },
	);
}

/** Why a fidelity step failed, as a short warning example (never page content). */
function fidelityReason(err: unknown): string {
	if (err instanceof PngDecodeError)
		return err.reason === "interlaced"
			? "interlaced PNG"
			: `decode: ${err.reason}`;
	if (isHtmlImportError(err)) return `export: ${err.code}`;
	return "compare";
}

// Module state (integration D8): registerTools() can run once per HTTP request, so the lock can't
// live in the register function. Fonts are listed on every probe: both entry points build a new
// connector per call, and the list is per file and per person (installed and org fonts), so a
// cache keyed by connector never hit and one keyed by file could serve another person's fonts.
let localImportRunning = false;

/** Test-only. */
export function resetPipelineStateForTests(): void {
	localImportRunning = false;
}

function cleanupFailedNote(name: string, id: string | undefined): string {
	return `Cleanup didn't finish; delete the layers named '${name}'${id ? ` (container ${id})` : ""} by hand.`;
}

function json(data: unknown): ToolTextResult {
	return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

function withNote(err: HtmlImportError, note: string): HtmlImportError {
	if (!note) return err;
	const message = `${err.message.replace(/\s+$/, "")} ${note}`;
	return new HtmlImportError(err.code, message, err.hint);
}

function totalTimeoutError(totalMs: number): HtmlImportError {
	return new HtmlImportError(
		"TOTAL_TIMEOUT",
		`The import didn't finish within ${Math.round(totalMs / 1000)}s.`,
		"Capture fewer viewports or a smaller area, or raise totalTimeoutMs (Local Mode).",
	);
}

/** The budget left for building ran out before a chunk could start (not "the import ran 300 s"). */
function buildBudgetError(leftMs: number, totalMs: number): HtmlImportError {
	return new HtmlImportError(
		"TOTAL_TIMEOUT",
		`Only ${Math.max(0, Math.round(leftMs / 1000))}s of the ${Math.round(totalMs / 1000)}s budget were left to build the layers, which isn't enough to build them safely.`,
		"Raise totalTimeoutMs, or capture fewer viewports or a smaller area.",
	);
}

/** Library-variable references the probe may have added (they stay in the file on any error). */
function libraryNote(s: RunState): string {
	const lib = s.library;
	if (!lib) return "";
	if (lib.imported === undefined)
		return "Library variable references may have been added to this file.";
	return lib.imported > 0
		? `${lib.imported} library variable references were added to this file to read their values.`
		: "";
}

function originOf(req: ImportRequest): string {
	const t = req.target;
	return redactUrlForLog(t.kind === "html" ? t.documentUrl : t.url);
}

function hostName(url: string): string {
	try {
		const u = new URL(url);
		if (u.hostname === "html-import.invalid") return "";
		if (u.protocol === "file:") return u.pathname.split("/").pop() ?? "";
		return u.host;
	} catch {
		return "";
	}
}

/** Node-id prefix of a frame index ("f3:"), to drop requests of frames past the layer budget. */
function belongsTo(id: string, keep: ReadonlySet<number>): boolean {
	const m = /^f(\d+):/.exec(id);
	return !m || keep.has(Number(m[1]));
}

interface Ctx {
	req: ImportRequest;
	deps: PipelineDeps;
	hooks: RunHooks;
	warnings: WarningCollector;
	signal: AbortSignal;
	now: () => number;
	deadline: number;
	lastProgress: { percent: number; message: string } | null;
}

function progress(c: Ctx, percent: number, message: string): void {
	c.lastProgress = { percent, message };
	try {
		c.hooks.progress?.(
			Math.max(0, Math.min(100, Math.round(percent))),
			message,
		);
	} catch {
		// Progress is best effort.
	}
}

function check(c: Ctx): void {
	if (c.signal.aborted) throw abortError(c.signal);
}

function remaining(c: Ctx): number {
	return c.deadline - c.now();
}

/** Stage timeout bounded by the total budget (at least 1 s, so a call never gets 0). */
function bounded(c: Ctx, stageMs: number): number {
	return Math.max(1000, Math.min(stageMs, remaining(c)));
}

/**
 * The probe's team-library budget: the time its bridge timeout adds for library work, but never
 * so much that the library work outlasts a bridge timeout bounded() shortened, leaving 5 s for the
 * rest of the probe.
 */
export function probeLibraryBudgetMs(libraryExtraMs: number, probeTimeoutMs: number): number {
	return Math.min(libraryExtraMs, Math.max(1000, probeTimeoutMs - 5000));
}

export async function runImport(
	raw: unknown,
	deps: PipelineDeps,
	hooks: RunHooks = {},
): Promise<ToolTextResult | ToolErrorResult | unknown> {
	const now = deps.now ?? Date.now;
	const t0 = now();
	const warnings = new WarningCollector();
	let req: ImportRequest;
	try {
		req = validateImportArgs(raw, { mode: deps.mode, warnings });
	} catch (err) {
		return toToolError(err);
	}
	const budget = new AbortController();
	const budgetTimer = setTimeout(
		() => budget.abort(totalTimeoutError(req.totalTimeoutMs)),
		req.totalTimeoutMs,
	);
	const signal = anySignal([hooks.signal, budget.signal]);
	const c: Ctx = {
		req,
		deps,
		hooks,
		warnings,
		signal,
		now,
		deadline: t0 + req.totalTimeoutMs,
		lastProgress: null,
	};
	const heartbeat = setInterval(() => {
		if (c.lastProgress)
			progress(c, c.lastProgress.percent, c.lastProgress.message);
	}, deps.heartbeatMs ?? HEARTBEAT_MS);
	const log = deps.logger;
	const origin = originOf(req);
	log?.info(
		{
			origin,
			viewports: req.viewports.map((v) => v.width),
			mode: req.mode,
			dryRun: req.dryRun,
		},
		"html import started",
	);
	const state: RunState = { session: null, release: [], build: null };
	try {
		const result = await runStages(c, state);
		log?.info(
			{
				origin,
				ms: now() - t0,
				frames: state.frames ?? 0,
				layers: state.layers ?? 0,
			},
			"html import finished",
		);
		return result;
	} catch (err) {
		let e: HtmlImportError;
		if (
			c.signal.aborted &&
			(!isHtmlImportError(err) ||
				err.code === "CANCELLED" ||
				err.code === "TOTAL_TIMEOUT" ||
				err.code === "BROWSER_CLOSED")
		)
			e = abortError(c.signal);
		else if (isHtmlImportError(err)) e = err;
		else {
			const payload = toErrorPayload(err);
			e = new HtmlImportError("INTERNAL_ERROR", payload.error);
		}
		const note = await afterError(c, state, e);
		log?.warn({ origin, code: e.code, ms: now() - t0 }, "html import failed");
		return toToolError(withNote(e, note));
	} finally {
		clearTimeout(budgetTimer);
		clearInterval(heartbeat);
		if (state.session) await state.session.close().catch(() => undefined);
		for (const r of state.release.reverse()) {
			try {
				r();
			} catch {
				// Releasing a lock can't fail meaningfully.
			}
		}
	}
}

interface BuildState {
	connector: PluginConnector;
	pin: FilePin;
	routeKey?: string;
	probedFileName: string;
	importId: string;
	containerName: string;
	/** Figma id of the Section (or the first root when there is none), once created. */
	containerId?: string;
	sent: boolean;
	/** A chunk may still be running in the plugin (timeout or abort while waiting). */
	lingering: boolean;
}

interface RunState {
	session: CaptureSession | null;
	release: Array<() => void>;
	build: BuildState | null;
	frames?: number;
	layers?: number;
	/** The probe imported library variables (imported: the count, once the probe answered). */
	library?: { imported?: number };
}

/** Cleanup per onError once the build started; returns the §2.5 cleanup note. */
async function afterError(
	c: Ctx,
	s: RunState,
	e: HtmlImportError,
): Promise<string> {
	const b = s.build;
	const needsNote =
		["CANCELLED", "TOTAL_TIMEOUT", "FILE_CHANGED"].includes(e.code) ||
		e.code.startsWith("BUILD_") ||
		e.code.startsWith("FINALIZE_");
	// Library variables imported by the probe stay whatever happens next: say so on every error,
	// and never claim the file is untouched.
	const lib = libraryNote(s);
	const nothing = lib
		? `No layers were left in the file. ${lib}`
		: "Nothing was left in the file.";
	const withLib = (t: string) => (lib ? `${t} ${lib}` : t);
	if (!b?.sent) return needsNote ? nothing : lib;
	if (c.req.onError === "keep")
		return withLib(`Partial import kept: ${b.containerId ?? "see the canvas"}.`);
	const pass = async (last: boolean): Promise<boolean> => {
		try {
			await runPluginScript(
				b.connector,
				CLEANUP_SCRIPT({ ...b.pin, importId: b.importId, last }),
				{
					stage: "CLEANUP",
					timeoutMs: CLEANUP_TIMEOUT_MS,
					...(b.routeKey ? { fileKey: b.routeKey } : {}),
					probedFileName: b.probedFileName,
				},
			);
			return true;
		} catch {
			return false;
		}
	};
	let ok: boolean;
	if (b.lingering) {
		// The timed-out chunk keeps running in the plugin: the first pass sets the cancel flag and
		// removes what exists; the second removes whatever its current op still added.
		const first = await pass(false);
		await sleep(c.deps.cleanupRetryDelayMs ?? 3_000).catch(() => undefined);
		const second = await pass(true);
		ok = first || second;
	} else ok = await pass(true);
	return ok
		? nothing
		: withLib(cleanupFailedNote(b.containerName, b.containerId));
}

async function runStages(c: Ctx, s: RunState): Promise<unknown> {
	const { req, deps, warnings } = c;
	const L = req.limits;
	const t0 = c.now();

	// 2. URL policy (and the backend, which supplies the file:// root check / DoH resolver).
	if (!deps.getCaptureBackend) throw captureUnavailableError();
	const backend = await deps.getCaptureBackend({ kind: req.target.kind });
	const policy = createUrlPolicy({
		mode: req.mode,
		...(backend.checkFile ? { checkFile: backend.checkFile } : {}),
		...(backend.resolveHost ? { resolveHost: backend.resolveHost } : {}),
	});
	let loadTarget: LoadTarget;
	if (req.target.kind === "html") {
		// The canonical form (lowercase host, root slash, no dot segments) is what the browser
		// navigates to and reports, so the provided HTML is matched to its own navigation.
		const documentUrl = req.target.baseUrl
			? (await policy.checkBaseUrl(req.target.baseUrl)).url
			: req.target.documentUrl;
		loadTarget = { kind: "html", html: req.target.html, documentUrl };
	} else {
		const checked = await policy.checkTarget(req.target.url);
		loadTarget =
			checked.kind === "file"
				? { kind: "file", url: checked.url }
				: { kind: "url", url: checked.url };
	}
	check(c);

	// 3. One import at a time per process (Local); Cloud's concurrency is the quota slot's job.
	if (req.mode === "local") {
		if (localImportRunning) throw busyError();
		localImportRunning = true;
		s.release.push(() => {
			localImportRunning = false;
		});
	}

	// 4. Probe Figma (fails fast before any browser is launched).
	progress(c, 5, "Checking the Figma file");
	let connector: PluginConnector | null = null;
	let probe: ProbeResult | null = null;
	const routeKey = req.fileKey;
	// Attach mode asks the person before capturing in their own browser. Importing library
	// variables writes to their file and can't be undone (§19 #16), so it never runs before that
	// answer (confirm.ts: no write before the gate; a refusal says nothing was changed): the first
	// probe reads only, and the import runs once they said yes (step 5).
	const attachConfirm = backend.kind === "local-attach" && !!c.hooks.confirmAttach;
	let deferredLibrary: ProbeOptions | null = null;
	try {
		connector = await deps.getDesktopConnector();
	} catch (err) {
		if (!req.dryRun)
			throw new HtmlImportError(
				"BRIDGE_UNAVAILABLE",
				err instanceof Error
					? err.message.slice(0, 300)
					: "The Figma plugin isn't connected.",
				"Run figma_diagnose.",
			);
	}
	if (connector) {
		const ds = req.designSystem;
		const importLibrary =
			ds.mode !== "off" &&
			ds.sources.includes("library") &&
			((ds.mode === "bind" && !req.dryRun) || ds.allowLibraryImport);
		const o: ProbeOptions = { fonts: true };
		if (req.placement.parentId) o.parentId = req.placement.parentId;
		if (ds.mode !== "off" && deps.designSystem)
			o.ds = {
				textStyles: ds.textStyles,
				effectStyles: ds.effectStyles,
				importLibrary,
				maxLibraryVariables: ds.maxLibraryVariables,
			};
		if (o.ds?.importLibrary && attachConfirm) {
			// The fonts and placement come from this first probe; the second only adds the variables.
			deferredLibrary = { ...o, fonts: false, ds: { ...o.ds } };
			o.ds = { ...o.ds, importLibrary: false };
		}
		if (o.ds?.importLibrary) s.library = {};
		const probeMs = bounded(
			c,
			L.probeTimeoutMs + (o.ds?.importLibrary ? L.probeLibraryExtraMs : 0),
		);
		if (o.ds) o.ds.libraryBudgetMs = probeLibraryBudgetMs(L.probeLibraryExtraMs, probeMs);
		try {
			probe = await runPluginScript<ProbeResult>(connector, PROBE_SCRIPT(o), {
				stage: "PROBE",
				timeoutMs: probeMs,
				...(routeKey ? { fileKey: routeKey } : {}),
				...(req.placement.parentId ? { parentId: req.placement.parentId } : {}),
				signal: c.signal,
			});
		} catch (err) {
			// A dry run still works without Figma: it reports the capture alone.
			if (
				!(
					req.dryRun &&
					isHtmlImportError(err) &&
					err.code === "BRIDGE_UNAVAILABLE"
				)
			)
				throw err;
			connector = null;
		}
		if (probe && s.library) s.library.imported = probe.ds?.libraryImported ?? 0;
		if (probe?.ds?.notes?.includes("library-listing-failed") || probe?.ds?.notes?.includes("library-read-failed")) {
			warnings.add(
				"LIBRARY_UNAVAILABLE",
				"Figma's team library didn't answer in time (or refused), so some library variables weren't listed or imported; local variables and styles were still matched.",
			);
		}
	}
	if (!probe)
		warnings.add(
			"FIGMA_NOT_CHECKED",
			"Figma wasn't reachable, so this dry run reports the capture only: fonts and tokens weren't checked against the file.",
		);
	check(c);
	// Local pins every later call to the probed file; Cloud passes no fileKey (one paired plugin).
	const pinnedKey =
		routeKey ??
		(req.mode === "local" ? (probe?.fileKey ?? undefined) : undefined);
	const pin: FilePin | null = probe
		? {
				fileKey: probe.fileKey,
				fileName: probe.fileName,
				pageId: probe.page.id,
			}
		: null;

	// 5. Attach mode: the person confirms capturing in their own browser.
	if (attachConfirm && c.hooks.confirmAttach) {
		const answer = await c.hooks.confirmAttach(origin(loadTarget));
		if (answer !== null && answer !== undefined) return answer;
		// They said yes: now the library variables the first probe left out (step 4).
		if (deferredLibrary && connector && probe) {
			check(c);
			s.library = {};
			let lib: ProbeResult;
			const libProbeMs = bounded(c, L.probeTimeoutMs + L.probeLibraryExtraMs);
			try {
				lib = await runPluginScript<ProbeResult>(
					connector,
					PROBE_SCRIPT({
						...deferredLibrary,
						...(deferredLibrary.ds
							? { ds: { ...deferredLibrary.ds, libraryBudgetMs: probeLibraryBudgetMs(L.probeLibraryExtraMs, libProbeMs) } }
							: {}),
						expect: { fileKey: probe.fileKey, fileName: probe.fileName },
					}),
					{
						stage: "PROBE",
						timeoutMs: libProbeMs,
						// The probed file, never whichever is active after the dialog.
						...(pinnedKey ? { fileKey: pinnedKey } : {}),
						probedFileName: probe.fileName,
						...(req.placement.parentId
							? { parentId: req.placement.parentId }
							: {}),
						signal: c.signal,
					},
				);
			} catch (err) {
				// The probe reports these before it reads or imports anything: nothing was added.
				if (
					isHtmlImportError(err) &&
					["FILE_CHANGED", "PARENT_INVALID", "NOT_DESIGN_FILE"].includes(err.code)
				)
					delete s.library;
				throw err;
			}
			s.library.imported = lib.ds?.libraryImported ?? 0;
			if (lib.ds?.notes?.includes("library-listing-failed") || lib.ds?.notes?.includes("library-read-failed")) {
				warnings.add(
					"LIBRARY_UNAVAILABLE",
					"Figma's team library didn't answer in time (or refused), so some library variables weren't listed or imported; local variables and styles were still matched.",
				);
			}
			// Placement, fonts and the pinned page stay the first probe's.
			if (lib.ds) probe = { ...probe, ds: lib.ds };
		}
	}

	// 6. Cloud quota, after a good probe so a failure never uses up a daily import.
	if (deps.acquireSlot) s.release.push(await deps.acquireSlot());
	check(c);

	// 7. Browser.
	progress(c, 10, "Launching the browser");
	const tBrowser = c.now();
	const session = await backend.open({
		signal: c.signal,
		mode: req.mode,
		policy,
		limits: L,
		protectedLocalPorts: deps.protectedLocalPorts?.() ?? [],
		warnings,
	});
	s.session = session;
	const browser = browserLabel(session.browserVersion, backend.kind);

	const images = new ImagePipeline({
		limits: L,
		warnings,
		dryRun: req.dryRun || !connector || !pin,
		mode: req.images,
		...(connector && pin && !req.dryRun
			? {
					upload: (items: Array<{ id: string; b64: string }>) =>
						runPluginScript<ImagesResult>(
							connector as PluginConnector,
							IMAGES_SCRIPT({ ...pin, items }),
							{
								stage: "IMAGES",
								timeoutMs: bounded(c, IMAGES_TIMEOUT_MS),
								...(pinnedKey ? { fileKey: pinnedKey } : {}),
								probedFileName: pin.fileName,
								signal: c.signal,
							},
						),
				}
			: {}),
	});

	// 8. Viewports, one at a time.
	const availableFamilies = probe?.fonts
		? new Set(probe.fonts.map((f) => f[0]))
		: undefined;
	const frames: FrameSpecRoot[] = [];
	const reference = new Map<string, Array<{ key: string; rel: Box }>>();
	let frameIndex = 0;
	let totalLayers = 0;
	let captureMs = 0;
	let firstLoad: LoadResult | null = null;
	let kept = 0;
	/** Matches left out by the frame cap (collector counts, plus frames dropped below). */
	let capped = 0;
	let layerBudgetHit = false;
	// var() hints only feed design-system matching; without a stage they'd be wasted CDP calls.
	const wantHints = !!deps.designSystem && req.designSystem.mode !== "off";
	// Fidelity needs a build to export; a dry run (or one without Figma) has nothing to compare.
	const wantFidelity =
		req.verifyFidelity && !req.dryRun && !!connector && !!pin;
	if (req.verifyFidelity && !wantFidelity) fidelitySkipped(warnings, "dry run");
	const fidelityRefs = new Map<
		string,
		{ png: Uint8Array; frameW: number; frameH: number }
	>();
	const hintSources = new Set<ImportHtmlTokensResult["hintSource"]>();
	const nvp = req.viewports.length;
	for (let vi = 0; vi < nvp; vi++) {
		check(c);
		const vp = req.viewports[vi] as ImportRequest["viewports"][number];
		const framesLeft = L.frameMaxCount - frames.length;
		if (framesLeft <= 0 || layerBudgetHit) {
			// Never silent: name the widths that weren't captured (LAYER_BUDGET already warned).
			if (framesLeft <= 0) {
				const rest = req.viewports.slice(vi).map((v) => `${v.width}px`);
				warnings.add(
					"FRAME_CAP",
					`The ${L.frameMaxCount}-frame limit per call was reached, so ${rest.join(", ")} ${rest.length === 1 ? "wasn't" : "weren't"} captured. Use fewer viewports or selectors, or split the import into several calls.`,
					{ count: rest.length },
				);
			}
			break;
		}
		progress(
			c,
			15 + (40 * vi) / nvp,
			`Loading ${origin(loadTarget)} at ${vp.width}px`,
		);
		const tv = c.now();
		const cap = await captureViewport({
			session,
			request: req,
			viewport: vp,
			target: loadTarget,
			backendKind: backend.kind,
			signal: c.signal,
			warnings,
			maxRoots: framesLeft,
			allowStateChangingActions:
				backend.kind !== "local-attach" ||
				deps.allowAttachActions === true ||
				backend.allowStateChangingActions === true,
			cascadeHints: wantHints,
		});
		firstLoad ??= cap.load;
		hintSources.add(cap.hintSource);
		if (req.selectors.length) capped += cap.raw.counts.rootsCapped ?? 0;
		const sourceName =
			hostName(cap.load.finalUrl || cap.raw.url) ||
			cap.load.title ||
			cap.raw.title ||
			"";
		const res = buildFrameSpecs(
			cap.raw,
			{
				options: {
					maxHeight: req.maxHeight,
					fullPage: req.fullPage,
					images: req.images,
					rasterizeUnsupported: req.rasterizeUnsupported,
					rasterMaxCount: L.rasterMaxCount,
				},
				warnings,
				viewport: vp,
				frameIndex,
				snapshot: cap.snapshot,
				hints: cap.hints,
				...(cap.hintValues ? { hintValues: cap.hintValues } : {}),
				...(availableFamilies ? { availableFamilies } : {}),
				...(sourceName ? { sourceName } : {}),
			},
			{
				autoLayout: req.autoLayout,
				simplify: req.simplify,
				maxLayers: req.maxLayers,
				rasterMaxCount: L.rasterMaxCount,
			},
		);
		const keptIdx = new Set<number>();
		const keptFrames: FrameSpecRoot[] = [];
		for (const [k, f] of res.frames.entries()) {
			if (frames.length + keptFrames.length >= L.frameMaxCount) {
				if (req.selectors.length) capped += res.frames.length - k;
				break;
			}
			if (totalLayers + f.stats.layers > L.totalLayersMax) {
				layerBudgetHit = true;
				warnings.add(
					"LAYER_BUDGET",
					`This call would create more than ${L.totalLayersMax} layers; frames past that were left out. Capture fewer viewports or use selectors.`,
					{ example: f.name },
				);
				continue;
			}
			totalLayers += f.stats.layers;
			keptIdx.add(f.frameIndex);
			// Shared by the viewport's frames; ds-match reads it for palette hints.
			f.dsContext = {
				palette: cap.raw.palette,
				rootFontPx: cap.raw.rootFontPx ?? 16,
			};
			keptFrames.push(f);
		}
		// The page area a frame came from: its selector root's rect, or the page from the top.
		const clipOf = (f: FrameSpecRoot) => {
			const k = res.frames.indexOf(f);
			const rootIdx = cap.raw.roots[k];
			const rn = rootIdx === undefined ? undefined : cap.raw.nodes[rootIdx];
			const sel = !!cap.raw.rootSelectors?.length;
			return {
				x: sel && rn ? rn.r[0] : 0,
				y: sel && rn ? rn.r[1] : 0,
				width: f.root.box.w,
				height: f.root.box.h,
			};
		};
		// Fidelity reference (§12.5): taken now, while the layout is still the one the collector
		// measured, at the comparison width; the bytes wait for the Figma export after the build.
		if (wantFidelity)
			for (const f of keptFrames) {
				check(c);
				const clip = clipOf(f);
				if (clip.width < 1 || clip.height < 1) continue;
				const s = L.fidelityWidth / clip.width;
				const shot = {
					...clip,
					height: Math.max(
						1,
						Math.min(clip.height, Math.floor(FIDELITY_MAX_PX / s)),
					),
				};
				let png: Uint8Array;
				try {
					// Chrome multiplies the clip scale by the device pixel ratio (measured in H4).
					png = await session.screenshot(
						shot,
						s / Math.max(1, vp.deviceScaleFactor),
					);
				} catch (err) {
					if (c.signal.aborted || isHtmlImportError(err)) throw err;
					fidelitySkipped(warnings, "screenshot");
					continue;
				}
				if (!images.reserveBytes(png.length)) {
					fidelitySkipped(warnings, "image budget");
					continue;
				}
				fidelityRefs.set(f.root.id, {
					png,
					frameW: clip.width,
					frameH: clip.height,
				});
			}
		// Reference screenshots: the browser's own rendering of each frame, as hidden tiles.
		const extraRasters: RasterRequest[] = [];
		if (req.includeReferenceScreenshot && !req.dryRun) {
			keptFrames.forEach((f) => {
				const clip = clipOf(f);
				const tiles = tileClips(clip, 1).map((t, i) => {
					const key = `v${f.frameIndex}:ref:${i}`;
					extraRasters.push({
						key,
						rect: t,
						scale: 1,
						reason: "reference",
						nodeId: f.root.id,
					});
					return {
						key,
						rel: { x: t.x - clip.x, y: t.y - clip.y, w: t.width, h: t.height },
					};
				});
				reference.set(f.root.id, tiles);
			});
		}
		await images.processViewport({
			session,
			frames: keptFrames,
			imageRequests: res.imageRequests.filter((r) =>
				r.nodes.some((id) => belongsTo(id, keptIdx)),
			),
			rasterRequests: res.rasterRequests.filter((r) =>
				belongsTo(r.nodeId, keptIdx),
			),
			svgImageRequests: res.svgImageRequests.filter((r) =>
				belongsTo(r.nodeId, keptIdx),
			),
			extraRasters,
			deviceScaleFactor: vp.deviceScaleFactor,
			signal: c.signal,
		});
		deps.observeViewport?.({
			index: vi,
			retainedImageBytes: images.retainedBytes,
		});
		frames.push(...keptFrames);
		if (req.selectors.length) kept += keptFrames.length;
		frameIndex += Math.max(1, res.frames.length);
		captureMs += c.now() - tv;
		progress(c, 15 + (40 * (vi + 1)) / nvp, `Captured ${vp.width}px`);
	}
	// Only matches the cap really cut: hidden matches and ones inside an earlier root aren't.
	if (req.selectors.length && capped > 0)
		warnings.add(
			"FRAME_CAP",
			`Captured ${kept} of ${kept + capped} matching elements (the per-call frame limit is ${L.frameMaxCount}).`,
			{ count: capped },
		);

	// 9. The browser is closed before building: frees Chrome / the Cloudflare browser early.
	await session.close();
	s.session = null;
	const browserMs = c.now() - tBrowser;
	s.frames = frames.length;
	s.layers = totalLayers;
	check(c);

	const fontPlan = planFontsForFrames(
		frames,
		(probe?.fonts ?? []) as FigmaFontList,
		{
			fontMap: req.fontMap,
			fontFallback: req.fontFallback,
		},
	);
	const hintSource: ImportHtmlTokensResult["hintSource"] = hintSources.has(
		"cascade",
	)
		? "cascade"
		: hintSources.has("page-matcher")
			? "page-matcher"
			: "none";
	const dsOut =
		probe && deps.designSystem && req.designSystem.mode !== "off"
			? deps.designSystem.plan(frames, probe, {
					req,
					fontPlan,
					warnings,
					hintSource,
				})
			: null;
	// The palettes were only needed for matching.
	for (const f of frames) delete f.dsContext;
	const source = {
		kind: req.target.kind,
		url:
			firstLoad?.finalUrl ||
			(req.target.kind === "html" ? req.target.documentUrl : req.target.url),
		title: firstLoad?.title ?? "",
		status: firstLoad?.status ?? null,
	};

	// 10. dryRun: report what would be built.
	if (req.dryRun || !connector || !probe || !pin) {
		// The names the build would give the root layers (placement.name without a Section).
		const names = rootLayerNames(frames, req.placement, probe?.parent);
		const result = buildResult({
			dryRun: true,
			source,
			frames: frames.map((f) => {
				const name = names.get(f.root.id);
				return frameResult(f, name ? { name } : {});
			}),
			fontPlan: probe ? fontPlan : null,
			...(dsOut?.tokens ? { tokens: dsOut.tokens } : {}),
			warnings: warnings.list(),
			outline: outline(frames, undefined, names),
			timing: { totalMs: c.now() - t0, browserMs, captureMs, buildMs: 0 },
			...(browser ? { browser } : {}),
		});
		return json(result);
	}

	// 11–13. Plan, build, finalize.
	const tBuild = c.now();
	const importId = deps.importId?.() ?? randomImportId();
	const plan = planBuild(frames, {
		req,
		probe,
		importId,
		images: images.resolver(),
		fontPlan,
		sourceName: hostName(source.url) || source.title || "page",
		...(dsOut?.ds ? { ds: dsOut.ds } : {}),
		reference,
		warnings,
	});
	const b: BuildState = {
		connector,
		pin,
		...(pinnedKey ? { routeKey: pinnedKey } : {}),
		probedFileName: probe.fileName,
		importId,
		containerName:
			plan.container.kind === "section"
				? plan.container.name
				: ((frames[0] && plan.rootNames.get(frames[0].root.id)) ??
					frames[0]?.name ??
					"HTML import"),
		sent: false,
		lingering: false,
	};
	s.build = b;
	const buildDeadline = Math.min(c.deadline, tBuild + L.buildBudgetMs);
	const parents: Record<string, string> = {};
	const failed = new Set<string>();
	let textStyles = 0;
	let effectStyles = 0;
	const loadFailed = new Map<string, number>();
	const hasSvg = (ops: BuildChunkPayload["ops"]) =>
		ops.some((op) => op.op === "svg");
	const payloadOf = (chunk: BuildChunk, i: number, n: number) => {
		const need: Record<string, string> = {};
		for (const op of chunk.ops)
			if (parents[op.parent]) need[op.parent] = parents[op.parent] as string;
		if (parents["@c"]) need["@c"] = parents["@c"];
		const payload: BuildChunkPayload = {
			...pin,
			importId,
			...(req.placement.parentId ? { parentId: req.placement.parentId } : {}),
			isFirst: i === 0,
			chunk: { i: i + 1, n },
			parents: need,
			ops: chunk.ops,
			svgs: chunk.svgs,
			fonts: chunk.fonts,
			fallbackFont: fontPlan.fallback,
			fallbackFonts: chunkFallbacks(fontPlan, chunk.fonts),
			vars: chunk.vars,
			collections: chunk.collections,
			svgColorBindings: hasSvg(chunk.ops) ? plan.svgColorBindings : {},
		};
		return payload;
	};
	// What is really sent: the built script, and in Cloud the relay message that carries it.
	const oversize = (script: string) =>
		utf8Bytes(script) > L.chunkMaxBytes ||
		(Number.isFinite(L.relayMessageMaxBytes) &&
			utf8Bytes(JSON.stringify(script)) + RELAY_ENVELOPE_BYTES >
				L.relayMessageMaxBytes);
	const queue = [...plan.chunks];
	let i = 0;
	while (queue.length) {
		check(c);
		const n = i + queue.length;
		// Every chunk gets min(chunk timeout, what the budget leaves); with too little left the
		// import stops here (cleanup still gets its own time, past the deadline).
		const left = Math.min(remaining(c), buildDeadline - c.now());
		const chunkMs = Math.min(L.chunkTimeoutMs, left - CHUNK_RESERVE_MS);
		if (chunkMs < CHUNK_MIN_MS) throw buildBudgetError(left, req.totalTimeoutMs);
		const { chunk, skipped } = remapFailedParents(
			queue.shift() as BuildChunk,
			failed,
			plan,
		);
		if (skipped.length)
			warnings.add(
				"LAYERS_FAILED",
				"Some layers couldn't be created in Figma; their children were kept where possible.",
				{ count: skipped.length },
			);
		if (!chunk.ops.length) continue;
		const payload = payloadOf(chunk, i, n);
		const script = BUILD_CHUNK_SCRIPT(payload);
		// Send-time guard: planning estimates; this measures. An over-cap chunk goes as two halves.
		if (oversize(script)) {
			const halves = splitChunk(chunk, {
				svgColorBindings: plan.svgColorBindings,
			});
			if (halves) {
				queue.unshift(...halves);
				continue;
			}
			// A single op still too large (text is bounded when planned; an SVG near its byte cap
			// with dense quoting can be): sent anyway, the relay decides.
		}
		progress(c, 60 + (35 * i) / n, `Building layers ${i + 1}/${n}`);
		b.sent = true;
		let r: BuildChunkResult;
		try {
			r = await runPluginScript<BuildChunkResult>(connector, script, {
				stage: "BUILD",
				chunk: { i: i + 1, n },
				timeoutMs: chunkMs,
				...(pinnedKey ? { fileKey: pinnedKey } : {}),
				probedFileName: probe.fileName,
				signal: c.signal,
			});
		} catch (err) {
			// Never re-sent: the plugin keeps running a timed-out script (§12.3).
			if (
				(isHtmlImportError(err) && err.code === "BUILD_TIMEOUT") ||
				c.signal.aborted
			)
				b.lingering = true;
			// A chunk cut short by the call's budget ran out of budget, not out of chunk time.
			if (
				isHtmlImportError(err) &&
				err.code === "BUILD_TIMEOUT" &&
				chunkMs < L.chunkTimeoutMs
			)
				throw totalTimeoutError(req.totalTimeoutMs);
			throw err;
		}
		i++;
		Object.assign(parents, r.ids ?? {});
		b.containerId ??=
			parents["@c"] ?? (plan.roots[0] ? parents[plan.roots[0]] : undefined);
		if (r.fatal === "container")
			throw new HtmlImportError(
				"BUILD_FAILED",
				`Building layers failed at chunk ${i}/${n}: the Section couldn't be created.`,
			);
		if (r.fatal === "parent")
			throw new HtmlImportError(
				"PARENT_INVALID",
				`The placement node ${req.placement.parentId ?? ""} was deleted in Figma during the import.`,
				"Keep the placement node until the import finishes.",
			);
		if (r.cancelled)
			throw new HtmlImportError(
				"BUILD_FAILED",
				`Building layers failed at chunk ${i}/${n}: the import's container was deleted in Figma.`,
			);
		for (const id of r.failed ?? []) failed.add(id);
		// Per font (the chunk's own warnings keep only the first font's name).
		const perFont = r.fontsFailed && typeof r.fontsFailed === "object";
		mergePluginWarnings(
			warnings,
			(r.warnings ?? []).filter(
				(w) =>
					!perFont ||
					(w?.code !== "FONT_LOAD_FAILED" && w?.code !== "FONT_FALLBACK"),
			),
			loadFailed,
			fontPlan,
		);
		for (const [name, runs] of Object.entries(r.fontsFailed ?? {})) {
			loadFailed.set(name, (loadFailed.get(name) ?? 0) + Math.max(0, Number(runs) || 0));
			warnings.add(
				"FONT_LOAD_FAILED",
				PLUGIN_WARNING_MESSAGES.FONT_LOAD_FAILED as string,
				{ example: name },
			);
		}
		const opErrors = (r.errors ?? []).length;
		if (opErrors)
			warnings.add(
				"LAYERS_FAILED",
				"Some layers couldn't be created in Figma; their children were kept where possible.",
				{
					count: opErrors,
					example: r.errors?.[0]?.message,
				},
			);
		textStyles += r.textStyles ?? 0;
		effectStyles += r.effectStyles ?? 0;
	}
	check(c);
	progress(c, 97, "Finalizing");
	const mapIds = (ids: string[]) =>
		ids.map((id) => parents[id]).filter((x): x is string => !!x);
	const fin = await runPluginScript<FinalizeResult>(
		connector,
		FINALIZE_SCRIPT({
			...pin,
			importId,
			entries: plan.finalize
				.map((e) => {
					const { id, ...rest } = e;
					return { fid: parents[id] as string, ...rest };
				})
				.filter((e) => !!e.fid),
			fixed: plan.fixed
				.map((f) => ({ root: parents[f.root] as string, ids: mapIds(f.ids) }))
				.filter((f) => f.root && f.ids.length),
			reference: plan.reference
				.map((r) => ({ root: parents[r.root] as string, tiles: r.tiles }))
				.filter((r) => !!r.root),
			section:
				plan.container.kind === "section" ? (parents["@c"] ?? null) : null,
			sectionPadding: plan.sectionPadding,
			roots: mapIds(plan.roots),
		}),
		{
			stage: "FINALIZE",
			timeoutMs: bounded(
				c,
				Math.min(L.chunkTimeoutMs, Math.max(1000, buildDeadline - c.now())),
			),
			...(pinnedKey ? { fileKey: pinnedKey } : {}),
			probedFileName: probe.fileName,
			signal: c.signal,
		},
	);
	mergePluginWarnings(warnings, fin.warnings ?? [], loadFailed, fontPlan);

	// 14. Fidelity: Figma's export of each built frame against the browser's reference.
	const fidelity = new Map<string, ImportHtmlFrameResult["fidelity"]>();
	if (fidelityRefs.size) {
		progress(c, 99, "Verifying");
		let partial = 0;
		for (const f of frames) {
			const ref = fidelityRefs.get(f.root.id);
			// Dropped as soon as it is used: only one frame's PNGs are held at a time.
			fidelityRefs.delete(f.root.id);
			const nodeId = parents[f.root.id];
			if (!ref || !nodeId) continue;
			check(c);
			if (remaining(c) < FIDELITY_MIN_REMAINING_MS) {
				fidelitySkipped(warnings, "time");
				break;
			}
			try {
				const ex = await runPluginScript<ExportResult>(
					connector,
					EXPORT_SCRIPT({
						...pin,
						nodeId,
						width: L.fidelityWidth,
						maxHeight: FIDELITY_MAX_PX,
						minWidth: FIDELITY_MIN_EXPORT_WIDTH,
					}),
					{
						stage: "EXPORT",
						timeoutMs: bounded(
							c,
							Math.min(L.chunkTimeoutMs, remaining(c) - FIDELITY_RESERVE_MS),
						),
						...(pinnedKey ? { fileKey: pinnedKey } : {}),
						probedFileName: probe.fileName,
						signal: c.signal,
					},
				);
				if (
					!ex ||
					typeof ex.b64 !== "string" ||
					ex.b64.length > FIDELITY_EXPORT_MAX_B64
				)
					throw new PngDecodeError("too-large", "The export is too large.");
				const a = await decodePngToBlocks(ref.png, {
					maxHeight: FIDELITY_MAX_PX,
				});
				const b = await decodePngToBlocks(base64ToBytes(ex.b64), {
					maxHeight: FIDELITY_MAX_PX,
				});
				const r = compareBlocks(a, b, {
					frameWidth: ref.frameW,
					frameHeight: ref.frameH,
				});
				if (!r.comparedRows) throw new PngDecodeError("truncated", "empty");
				fidelity.set(f.root.id, {
					similarity: r.similarity,
					worstRegions: r.worstRegions,
				});
				// Rows both images cover, in frame px: less than the frame → only its top was compared.
				if ((r.comparedRows * ref.frameW) / a.cols < ref.frameH - 1) partial++;
			} catch (err) {
				// The import is built: a failed comparison is a warning, never a reason to remove it.
				if (c.signal.aborted) throw err;
				fidelitySkipped(warnings, fidelityReason(err));
			}
		}
		if (partial)
			warnings.add(
				"FIDELITY_PARTIAL",
				`The fidelity score covers only the top of frames taller than ${FIDELITY_MAX_PX} px at the ${L.fidelityWidth} px comparison width.`,
				{ count: partial },
			);
	}
	const buildMs = c.now() - tBuild;

	const container = containerResult(plan, probe, parents);
	const tokens = dsOut?.tokens
		? {
				...dsOut.tokens,
				textStylesApplied: textStyles,
				effectStylesApplied: effectStyles,
			}
		: undefined;
	const result: ImportHtmlResult = buildResult({
		dryRun: false,
		source,
		...(container ? { container } : {}),
		frames: frames.map((f) => {
			const nodeId = parents[f.root.id];
			const size = nodeId ? fin.frames?.[nodeId] : undefined;
			const fid = fidelity.get(f.root.id);
			const name = plan.rootNames.get(f.root.id);
			return frameResult(f, {
				...(nodeId ? { nodeId } : {}),
				...(size ? { size } : {}),
				...(fid ? { fidelity: fid } : {}),
				...(name ? { name } : {}),
			});
		}),
		fontPlan,
		loadFailed: [...loadFailed.entries()].map(([requested, count]) => ({
			requested,
			used: fallbackNameFor(fontPlan, requested),
			count: Math.max(1, count),
		})),
		...(tokens ? { tokens } : {}),
		warnings: warnings.list(),
		timing: { totalMs: c.now() - t0, browserMs, captureMs, buildMs },
		...(browser ? { browser } : {}),
	});
	return json(result);
}

function utf8Bytes(text: string): number {
	return new TextEncoder().encode(text).length;
}

function origin(t: LoadTarget): string {
	return redactUrlForLog(t.kind === "html" ? t.documentUrl : t.url);
}

const PLUGIN_WARNING_MESSAGES: Record<string, string> = {
	PROP_FAILED:
		"Some layer properties couldn't be applied in Figma; the layers were kept without them.",
	FONT_LOAD_FAILED:
		"Some fonts couldn't be loaded in Figma; the fallback font was used.",
	FONT_FALLBACK:
		"Some fonts couldn't be loaded in Figma; the fallback font was used.",
	TEXT_STYLE_DETACHED:
		"A text style didn't stay applied to some text ranges; their typography is set directly.",
	SVG_IMPORT_FAILED:
		"Some SVGs couldn't be converted to vectors in Figma; placeholders mark where they were.",
	REFERENCE_FAILED: "The reference screenshot layer couldn't be added.",
};

/** Plugin-side warnings ({code, count, example}) into the result's collector. */
function mergePluginWarnings(
	warnings: WarningCollector,
	list: Array<{ code: string; count: number; example?: string }>,
	loadFailed: Map<string, number>,
	_fontPlan: FontPlan,
): void {
	for (const w of list) {
		if (!w || typeof w.code !== "string") continue;
		const colon = w.code.indexOf(":");
		const code = colon >= 0 ? w.code.slice(0, colon) : w.code;
		const detail = colon >= 0 ? w.code.slice(colon + 1) : undefined;
		if (!/^[A-Z][A-Z0-9_]{2,40}$/.test(code)) continue;
		const count = Math.max(1, Math.min(100000, Number(w.count) || 1));
		// Counted per font from the chunk's fontsFailed (runs drawn in the fallback); a chunk that
		// predates it still names the first font.
		if (code === "FONT_LOAD_FAILED" && w.example && !loadFailed.has(w.example))
			loadFailed.set(w.example, 0);
		const message =
			PLUGIN_WARNING_MESSAGES[code] ??
			"The Figma plugin reported a problem with some layers.";
		const example = detail ?? w.example;
		warnings.add(code, message, { count, ...(example ? { example } : {}) });
	}
}

function containerResult(
	plan: ReturnType<typeof planBuild>,
	probe: ProbeResult,
	parents: Record<string, string>,
): ImportHtmlResult["container"] | undefined {
	const page = probe.page;
	if (plan.container.kind === "section") {
		const id = parents["@c"];
		return id
			? {
					nodeId: id,
					type: "SECTION",
					name: plan.container.name,
					pageId: page.id,
					pageName: page.name,
					createdByImport: true,
				}
			: undefined;
	}
	if (plan.container.kind === "parent" && probe.parent) {
		return {
			nodeId: probe.parent.id,
			type:
				probe.parent.type === "SECTION"
					? "SECTION"
					: probe.parent.type === "PAGE"
						? "PAGE"
						: "FRAME",
			name: probe.parent.name,
			pageId: page.id,
			pageName: page.name,
			// The person's own page, section or frame: never "delete the container".
			createdByImport: false,
		};
	}
	return {
		nodeId: page.id,
		type: "PAGE",
		name: page.name,
		pageId: page.id,
		pageName: page.name,
		createdByImport: false,
	};
}

export type { BackendKind };

/** The font the builder used for a font that failed to load ("SF Pro Bold" → "Inter Bold"). */
function fallbackNameFor(plan: FontPlan, failed: string): string {
	for (const [k, f] of Object.entries(plan.fallbackFor ?? {}))
		if (k.replace("|", " ") === failed) return `${f.family} ${f.style}`;
	return `${plan.fallback.family} ${plan.fallback.style}`;
}

/** The per-font fallbacks for the fonts one build chunk uses. */
function chunkFallbacks(
	plan: FontPlan,
	fonts: ReadonlyArray<{ family: string; style: string }>,
): Record<string, { family: string; style: string }> {
	const out: Record<string, { family: string; style: string }> = {};
	for (const f of fonts) {
		const k = `${f.family}|${f.style}`;
		const alt = plan.fallbackFor?.[k];
		if (alt) out[k] = alt;
	}
	return out;
}
