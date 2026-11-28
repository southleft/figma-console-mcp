/**
 * The success result (spec §2.4): frames summarized, lists capped, the whole result kept under
 * ~20 KB so it never crowds the model's context. Page-derived strings (layer names, title) only
 * appear truncated, and the URL only as origin + path.
 */

import { aiInstruction } from "./contract.js";
import type { FontPlan } from "./fonts.js";
import { redactUrlForResult } from "./redact.js";
import { walkSpec } from "./spec-util.js";
import type {
	FrameSpecRoot,
	ImportHtmlFrameResult,
	ImportHtmlResult,
	ImportHtmlTokensResult,
	SpecNode,
	Warning,
} from "./types.js";

export const RESULT_MAX_CHARS = 20_000;
const OUTLINE_MAX_ROWS = 60;
const OUTLINE_MAX_DEPTH = 4;
const TITLE_MAX = 120;

function clip(s: string, max: number): string {
	const t = s
		// biome-ignore lint/suspicious/noControlCharactersInRegex: page-derived names may carry control characters.
		.replace(/[\u0000-\u001f\u007f]/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export function frameResult(
	f: FrameSpecRoot,
	o: {
		nodeId?: string;
		size?: { w: number; h: number };
		fidelity?: ImportHtmlFrameResult["fidelity"];
		/** The root's final layer name when the plan renamed it (placement.name without a Section). */
		name?: string;
	} = {},
): ImportHtmlFrameResult {
	const out: ImportHtmlFrameResult = {
		name: o.name ?? f.name,
		viewport: {
			width: f.viewport.width,
			height: f.viewport.height,
			deviceScaleFactor: f.viewport.deviceScaleFactor,
			mobile: f.viewport.mobile,
		},
		size: {
			width: Math.round(o.size?.w ?? f.root.box.w),
			height: Math.round(o.size?.h ?? f.root.box.h),
		},
		...f.stats,
		layoutFallbacks: { ...f.layoutFallbacks },
		zOrder: f.zOrder,
		truncated: f.truncated,
	};
	if (o.nodeId) out.nodeId = o.nodeId;
	if (f.selector !== undefined) out.selector = clip(f.selector, 200);
	if (o.fidelity) out.fidelity = o.fidelity;
	return out;
}

function layoutLabel(n: SpecNode): string {
	if (n.type !== "FRAME") return n.type === "TEXT" ? "TEXT" : "";
	if (!n.layout) return n.children.length ? "ABSOLUTE" : "NONE";
	if (n.layout.mode === "GRID")
		return `GRID ${n.layout.columns.length}×${n.layout.rows.length}`;
	return n.layout.wrap ? `${n.layout.mode} WRAP` : n.layout.mode;
}

/** dryRun outline: the frame tree's containers, depth-first, ≤ 60 rows. */
export function outline(
	frames: readonly FrameSpecRoot[],
	max = OUTLINE_MAX_ROWS,
	/** Root id → the layer name the build gives it (placement.name without a Section). */
	rootNames?: ReadonlyMap<string, string>,
): NonNullable<ImportHtmlResult["outline"]> {
	const rows: NonNullable<ImportHtmlResult["outline"]> = [];
	for (const f of frames) {
		walkSpec(f.root, (n, _parent, depth) => {
			if (rows.length >= max) return false;
			if (n.type !== "FRAME") return false;
			rows.push({
				depth,
				name: clip(
					depth === 0 ? (rootNames?.get(f.root.id) ?? f.name) : n.name,
					60,
				),
				type: n.type,
				layout: layoutLabel(n),
				w: Math.round(n.box.w),
				h: Math.round(n.box.h),
				children: n.children.length,
			});
			return depth < OUTLINE_MAX_DEPTH;
		});
		if (rows.length >= max) break;
	}
	return rows;
}

export interface ResultParts {
	dryRun: boolean;
	source: {
		kind: "url" | "html" | "file";
		url: string;
		title: string;
		status?: number | null;
	};
	container?: ImportHtmlResult["container"];
	frames: ImportHtmlFrameResult[];
	fontPlan: FontPlan | null;
	/** Fonts the plugin couldn't load (substituted with the fallback). */
	loadFailed?: Array<{ requested: string; used: string; count: number }>;
	tokens?: ImportHtmlTokensResult;
	warnings: Warning[];
	outline?: ImportHtmlResult["outline"];
	timing: ImportHtmlResult["timing"];
	browser?: string;
}

export function buildResult(p: ResultParts): ImportHtmlResult {
	const subs = [...(p.fontPlan?.substitutions ?? [])];
	for (const f of p.loadFailed ?? [])
		subs.push({
			requested: f.requested,
			used: f.used,
			reason: "load-failed",
			count: f.count,
		});
	const result: ImportHtmlResult = {
		success: true,
		dryRun: p.dryRun,
		source: {
			kind: p.source.kind,
			url: redactUrlForResult(p.source.url),
			title: clip(p.source.title, TITLE_MAX),
		},
		// Copies: fitResult trims them in place.
		frames: p.frames.map((f) => ({
			...f,
			...(f.fidelity ? { fidelity: { ...f.fidelity } } : {}),
		})),
		fonts: {
			used: (p.fontPlan?.used ?? []).slice(0, 20),
			substitutions: subs.slice(0, 20),
		},
		warnings: p.warnings,
		timing: p.timing,
		ai_instruction: aiInstruction({
			dryRun: p.dryRun,
			libraryImported: p.tokens?.libraries.imported ?? 0,
			...(p.container
				? { containerCreatedByImport: p.container.createdByImport }
				: {}),
		}),
	};
	if (typeof p.source.status === "number")
		result.source.status = p.source.status;
	if (p.container) result.container = p.container;
	if (p.tokens) result.tokens = p.tokens;
	if (p.outline) result.outline = p.outline;
	if (p.browser) result.browser = p.browser;
	return fitResult(result);
}

/** Trims the optional lists until the JSON is under RESULT_MAX_CHARS. */
export function fitResult(r: ImportHtmlResult): ImportHtmlResult {
	const size = () => JSON.stringify(r).length;
	if (size() <= RESULT_MAX_CHARS) return r;
	for (const w of r.warnings) delete w.examples;
	if (size() <= RESULT_MAX_CHARS) return r;
	if (r.outline) r.outline = r.outline.slice(0, 25);
	if (size() <= RESULT_MAX_CHARS) return r;
	r.warnings = r.warnings.slice(0, 20);
	r.fonts.used = r.fonts.used.slice(0, 8);
	r.fonts.substitutions = r.fonts.substitutions.slice(0, 8);
	if (r.tokens) {
		r.tokens.unmatched = r.tokens.unmatched.slice(0, 20);
		r.tokens.drift = r.tokens.drift.slice(0, 10);
		r.tokens.ambiguous = r.tokens.ambiguous.slice(0, 5);
	}
	if (size() <= RESULT_MAX_CHARS) return r;
	for (const f of r.frames) f.layoutFallbacks = {};
	if (r.outline) r.outline = r.outline.slice(0, 10);
	r.warnings = r.warnings.slice(0, 10);
	if (size() <= RESULT_MAX_CHARS) return r;
	// Many frames (Local allows 40): the per-frame parts, largest first. Fidelity regions are about
	// 290 chars a frame; the similarity score stays.
	for (const f of r.frames)
		if (f.fidelity) f.fidelity.worstRegions = f.fidelity.worstRegions.slice(0, 1);
	if (size() <= RESULT_MAX_CHARS) return r;
	for (const f of r.frames) if (f.fidelity) f.fidelity.worstRegions = [];
	if (size() <= RESULT_MAX_CHARS) return r;
	// selectorAll repeats one selector on every frame: keep it on the first of each run.
	let prev: string | undefined;
	for (const f of r.frames) {
		const sel = f.selector;
		if (sel !== undefined && sel === prev) delete f.selector;
		else if (sel !== undefined) f.selector = clip(sel, 60);
		prev = sel;
		f.name = clip(f.name, 60);
	}
	if (size() <= RESULT_MAX_CHARS) return r;
	if (r.outline) delete r.outline;
	if (r.tokens) {
		r.tokens.unmatched = r.tokens.unmatched.slice(0, 5);
		r.tokens.drift = r.tokens.drift.slice(0, 3);
		r.tokens.ambiguous = r.tokens.ambiguous.slice(0, 2);
	}
	if (size() <= RESULT_MAX_CHARS) return r;
	// Last resort: frames past the first few keep only their id, name and score, so every built
	// frame can still be screenshotted (and removed) by id.
	const more: NonNullable<ImportHtmlResult["moreFrames"]> = [];
	while (r.frames.length > 1 && size() > RESULT_MAX_CHARS - 400) {
		const f = r.frames.pop() as ImportHtmlFrameResult;
		more.unshift({
			...(f.nodeId ? { nodeId: f.nodeId } : {}),
			name: f.name,
			...(f.fidelity ? { similarity: f.fidelity.similarity } : {}),
		});
		r.moreFrames = more;
	}
	if (more.length) {
		r.warnings = r.warnings.slice(0, 9);
		r.warnings.push({
			code: "FRAMES_SUMMARIZED",
			message: `${more.length} frames are listed in moreFrames by id and name only, to keep the result small.`,
			count: more.length,
		});
	}
	return r;
}

/** "HeadlessChrome/158.0.8127.88" → "Chrome/158.0.8127.88". */
export function browserLabel(
	product: string | undefined,
	kind: string,
): string | undefined {
	if (kind === "cloud-browser-rendering") return "Cloudflare Browser Rendering";
	if (!product) return undefined;
	return clip(product.replace(/^Headless/, ""), 60);
}
