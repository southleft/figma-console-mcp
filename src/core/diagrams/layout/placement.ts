/**
 * Where the diagram goes on the page (spec §13.8), from the board survey the
 * measure pass returns. Pure: the survey is data, and every coordinate comes
 * back rounded to whole pixels.
 */

import { DiagramError, type WarningSink } from "../errors.js";
import { inflate, rectsOverlap, unionRects, type Rect, type Size } from "./types.js";

/** Clearance kept around the diagram when testing for a free spot. */
export const PLACEMENT_MARGIN = 80;
/** Gap to the right of existing content. */
export const RIGHT_OF_CONTENT_GAP = 200;
/** Gap to the right of a `nearNodeId` target, and the step when that spot is taken. */
export const NEAR_NODE_GAP = 120;
export const NEAR_NODE_STEP = 80;
export const NEAR_NODE_MAX_STEPS = 50;
/** Inset of a diagram appended to a section, and the margin the section grows by. */
export const INSIDE_SECTION_INSET = 64;

export interface SurveyTarget {
	id: string;
	found: boolean;
	/** False when the node is on another page. */
	onPage?: boolean;
	pageName?: string;
	type?: string;
	/** Page-absolute bounds. */
	rect?: Rect;
	/** Sections: page-absolute bounds of direct children. */
	children?: Rect[];
}

export interface BoardSurvey {
	/** figma.viewport.bounds, page coordinates. */
	viewport: Rect;
	/** Top-level item bounding boxes (capped at 3,000). */
	items: Rect[];
	/** True when the item list was cut at the cap. */
	truncated: boolean;
	near?: SurveyTarget;
	inside?: SurveyTarget;
}

export interface PlacementArg {
	x?: number;
	y?: number;
	nearNodeId?: string;
	insideSectionId?: string;
}

export interface ReplaceTarget {
	/** Old root's page-absolute top-left (container section). */
	rootAbs?: { x: number; y: number };
	/** Union bbox of the old diagram's nodes (container none). */
	union?: Rect;
	parentId?: string;
	index?: number;
}

export type PlacementMode = "auto-viewport" | "auto-right-of-content" | "explicit" | "near-node" | "inside-section" | "replace";

export interface Placement {
	mode: PlacementMode;
	/** Page-absolute top-left of the root (or of the content with container none). */
	origin: { x: number; y: number };
	movedToAvoidOverlap: boolean;
	/** Section the root is appended to (inside-section), and the root's position local to it. */
	parentId?: string;
	local?: { x: number; y: number };
	parentResize?: { id: string; w: number; h: number };
	insertIndex?: number;
	/** Explicit x/y only: how many existing items the diagram overlaps. */
	overlapsExisting?: number;
}

const round = (n: number) => Math.round(n);

function placementError(message: string): DiagramError {
	return new DiagramError({ code: "INVALID_INPUT", message, hint: "Pick a node on the current page, or omit placement to auto-place." });
}

function checkTarget(t: SurveyTarget | undefined, id: string, wantSection: boolean): SurveyTarget & { rect: Rect } {
	if (!t || !t.found || !t.rect) throw placementError(`node ${id} not found.`);
	if (t.onPage === false) {
		throw placementError(`node ${id} isn't on the current page (it's on "${t.pageName ?? "another page"}"). Switch to that page or pick a node on this one.`);
	}
	if (wantSection && t.type !== "SECTION") throw placementError(`node ${id} is not a section (it's a ${t.type ?? "different kind of node"}).`);
	return t as SurveyTarget & { rect: Rect };
}

function isFree(r: Rect, items: readonly Rect[], margin: number): boolean {
	const probe = inflate(r, margin);
	return !items.some((it) => rectsOverlap(probe, it));
}

function rightOfContent(size: Size, survey: BoardSurvey): Placement {
	const u = unionRects(survey.items);
	if (!u) {
		const c = { x: survey.viewport.x + survey.viewport.w / 2, y: survey.viewport.y + survey.viewport.h / 2 };
		return { mode: "auto-viewport", origin: { x: round(c.x - size.w / 2), y: round(c.y - size.h / 2) }, movedToAvoidOverlap: false };
	}
	return { mode: "auto-right-of-content", origin: { x: round(u.x + u.w + RIGHT_OF_CONTENT_GAP), y: round(u.y) }, movedToAvoidOverlap: true };
}

export function place(size: Size, survey: BoardSurvey, arg?: PlacementArg, replace?: ReplaceTarget, warnings?: WarningSink): Placement {
	if (replace) {
		const at = replace.rootAbs ?? (replace.union ? { x: replace.union.x, y: replace.union.y } : null);
		if (at) {
			const p: Placement = { mode: "replace", origin: { x: round(at.x), y: round(at.y) }, movedToAvoidOverlap: false };
			if (replace.parentId !== undefined) p.parentId = replace.parentId;
			if (replace.index !== undefined) p.insertIndex = replace.index;
			return p;
		}
	}

	if (arg && arg.x !== undefined && arg.y !== undefined) {
		const r = { x: arg.x, y: arg.y, w: size.w, h: size.h };
		const overlaps = survey.items.filter((it) => rectsOverlap(r, it)).length;
		const p: Placement = { mode: "explicit", origin: { x: round(arg.x), y: round(arg.y) }, movedToAvoidOverlap: false };
		if (overlaps > 0) {
			p.overlapsExisting = overlaps;
			warnings?.add("OVERLAPS_EXISTING", { example: `${overlaps} item${overlaps === 1 ? "" : "s"}`, count: overlaps });
		}
		return p;
	}

	if (arg?.nearNodeId !== undefined) {
		const t = checkTarget(survey.near, arg.nearNodeId, false);
		const x = t.rect.x + t.rect.w + NEAR_NODE_GAP;
		for (let step = 0; step <= NEAR_NODE_MAX_STEPS; step++) {
			const y = t.rect.y + step * NEAR_NODE_STEP;
			if (isFree({ x, y, w: size.w, h: size.h }, survey.items, PLACEMENT_MARGIN)) {
				return { mode: "near-node", origin: { x: round(x), y: round(y) }, movedToAvoidOverlap: step > 0 };
			}
		}
		const fb = rightOfContent(size, survey);
		return { ...fb, movedToAvoidOverlap: true };
	}

	if (arg?.insideSectionId !== undefined) {
		const t = checkTarget(survey.inside, arg.insideSectionId, true);
		const kids = t.children ?? [];
		const maxBottom = kids.length ? Math.max(...kids.map((k) => k.y + k.h - t.rect.y)) : null;
		const local = { x: INSIDE_SECTION_INSET, y: maxBottom === null ? INSIDE_SECTION_INSET : maxBottom + INSIDE_SECTION_INSET };
		return {
			mode: "inside-section",
			origin: { x: round(t.rect.x + local.x), y: round(t.rect.y + local.y) },
			movedToAvoidOverlap: false,
			parentId: arg.insideSectionId,
			local: { x: round(local.x), y: round(local.y) },
			parentResize: {
				id: arg.insideSectionId,
				w: round(Math.max(t.rect.w, local.x + size.w + INSIDE_SECTION_INSET)),
				h: round(Math.max(t.rect.h, local.y + size.h + INSIDE_SECTION_INSET)),
			},
		};
	}

	// Auto: centered in view when that area is free, otherwise right of everything.
	const vc = { x: survey.viewport.x + survey.viewport.w / 2, y: survey.viewport.y + survey.viewport.h / 2 };
	const centered = { x: vc.x - size.w / 2, y: vc.y - size.h / 2, w: size.w, h: size.h };
	if (survey.items.length === 0) {
		return { mode: "auto-viewport", origin: { x: round(centered.x), y: round(centered.y) }, movedToAvoidOverlap: false };
	}
	if (!survey.truncated && isFree(centered, survey.items, PLACEMENT_MARGIN)) {
		return { mode: "auto-viewport", origin: { x: round(centered.x), y: round(centered.y) }, movedToAvoidOverlap: false };
	}
	return rightOfContent(size, survey);
}
