/**
 * Magnet choice (spec §13.2 parts 2–6): candidate magnet pairs per edge,
 * scoring their predicted FigJam routes against shapes, sections, labels and
 * other routes, greedy assignment, the one-round refinement request, and the
 * post-build correction of routes FigJam actually drew through shapes.
 *
 * Candidates are listed in "TB space" (rank axis = y) and mapped to real
 * sides for the diagram's direction, so one preference table serves all four
 * directions.
 */

import type { WarningSink } from "../errors.js";
import type { Direction, LineType, Side } from "../model.js";
import {
	GridIndex,
	labelBox,
	polylineCrossings,
	polylineRectHits,
	predictRoute,
	ROUTE_PARAMS,
	selfLoopRoute,
	type RouteParams,
} from "./routes.js";
import {
	centerOf,
	inflate,
	polylineHitsRect,
	polylineLength,
	rectsOverlap,
	segmentBounds,
	type LayoutProbes,
	type Magnet,
	type Point,
	type Rect,
	type Size,
} from "./types.js";

/** What an endpoint is drawn as; decides which magnets FigJam accepts on it. */
export type EndpointKind = "shape" | "table" | "section" | "sticky";

export interface MagnetEdge {
	key: string;
	/** Source order index (ties and examples). */
	index: number;
	/** Endpoint ids as drawn (a group id when the connector attaches to its section). */
	from: string;
	to: string;
	fromRect: Rect;
	toRect: Rect;
	fromKind: EndpointKind;
	toKind: EndpointKind;
	lineType: LineType;
	labelSize?: Size;
	isNoteLink?: boolean;
	selfLoop: boolean;
	/** Declared sides (architecture): the only candidate. */
	sides?: { from?: Side; to?: Side };
	/** For ROUTE_OVERLAPS examples: "cart → done". */
	describe: string;
	sourceLine: number;
}

export interface Obstacle {
	id: string;
	rect: Rect;
}

export interface SectionObstacle extends Obstacle {
	/** True when the section contains the endpoint (node or group id) or is it. */
	contains(id: string): boolean;
}

export interface MagnetContext {
	direction: Direction;
	nodes: readonly Obstacle[];
	sections: readonly SectionObstacle[];
	probes: LayoutProbes;
	/** Rank-axis band below which two centers count as the same rank. */
	band: number;
	/** Rank index per drawn endpoint id, for spans (greedy order, refinement, risk). */
	rankOf(id: string): number;
	P?: RouteParams;
	warnings?: WarningSink;
}

export interface ScoreBreakdown {
	nodeHits: number;
	sectionHits: number;
	labelHits: number;
	crossings: number;
	bends: number;
	length: number;
}

export interface Candidate {
	from: Magnet;
	to: Magnet;
	/** Geometric sides used for prediction (an AUTO end keeps the side FigJam is expected to pick). */
	fromSide: Side | "CENTER";
	toSide: Side | "CENTER";
	preference: number;
}

export interface ScoredCandidate extends Candidate {
	score: number;
	breakdown: ScoreBreakdown;
	route: Point[];
	labelBox?: Rect;
}

export interface MagnetChoice {
	key: string;
	from: Magnet;
	to: Magnet;
	route: Point[];
	labelBox?: Rect;
	score: number;
	/** The score's hit part only (nodes, sections, labels, crossings). */
	hitScore: number;
	breakdown: ScoreBreakdown;
	rankSpan: number;
	back: boolean;
	/** Worth checking against FigJam's real route after the build (§13.2 step 6). */
	risky: boolean;
	skipped?: "self-loop";
	/** Every candidate, best first; `exact: false` scores are lower bounds (scoring stopped early). */
	alternatives: Alternative[];
}

export interface Alternative {
	from: Magnet;
	to: Magnet;
	fromSide: Side | "CENTER";
	toSide: Side | "CENTER";
	score: number;
	exact: boolean;
}

export interface MagnetResult {
	choices: Map<string, MagnetChoice>;
	/** Edge keys that asked for refinementMinlen = 2. */
	refinements: Set<string>;
	routeOverlaps: number;
	overlapExamples: string[];
}

// ---------------------------------------------------------------------------
// TB-space side mapping
// ---------------------------------------------------------------------------

const SIDE_MAP: Record<Direction, Record<Side, Side>> = {
	TB: { TOP: "TOP", BOTTOM: "BOTTOM", LEFT: "LEFT", RIGHT: "RIGHT" },
	BT: { TOP: "BOTTOM", BOTTOM: "TOP", LEFT: "LEFT", RIGHT: "RIGHT" },
	// LR: the rank axis is x, so TB's "down" (BOTTOM) is RIGHT.
	LR: { TOP: "LEFT", BOTTOM: "RIGHT", LEFT: "TOP", RIGHT: "BOTTOM" },
	RL: { TOP: "RIGHT", BOTTOM: "LEFT", LEFT: "TOP", RIGHT: "BOTTOM" },
};

export function tbSide(direction: Direction, side: Side): Side {
	return SIDE_MAP[direction][side];
}

/** A vector in real coordinates expressed in TB space (rank axis = +y). */
export function toTB(direction: Direction, v: Point): Point {
	switch (direction) {
		case "TB":
			return { x: v.x, y: v.y };
		case "BT":
			return { x: v.x, y: -v.y };
		case "LR":
			return { x: v.y, y: v.x };
		case "RL":
			return { x: v.y, y: -v.x };
	}
}

type Pair = [Side, Side];

const FORWARD: Pair[] = [
	["BOTTOM", "TOP"],
	["RIGHT", "TOP"],
	["LEFT", "TOP"],
	["BOTTOM", "LEFT"],
	["BOTTOM", "RIGHT"],
	["RIGHT", "RIGHT"],
	["LEFT", "LEFT"],
	["RIGHT", "LEFT"],
	["LEFT", "RIGHT"],
];

// ---------------------------------------------------------------------------
// Candidates
// ---------------------------------------------------------------------------

export interface CandidateContext {
	direction: Direction;
	probes: LayoutProbes;
	band: number;
	/** Cross-axis midline of the diagram in TB space (back edges go round the nearer outer side). */
	midlineTB: number;
}

function sideMagnetsAllowed(kind: EndpointKind, probes: LayoutProbes): boolean {
	if (kind === "table") return probes.connectToTable.side;
	if (kind === "section") return probes.connectToSection.side;
	return true;
}

/** Candidate magnet pairs for one edge, most preferred first, duplicates removed. */
export function candidatesFor(e: MagnetEdge, ctx: CandidateContext): Candidate[] {
	if (e.lineType === "straight") {
		return [{ from: "CENTER", to: "CENTER", fromSide: "CENTER", toSide: "CENTER", preference: 0 }];
	}
	const dir = ctx.direction;
	const map = (pairs: Pair[]): Pair[] => pairs.map(([a, b]) => [tbSide(dir, a), tbSide(dir, b)]);
	let pairs: Pair[];
	if (e.sides && e.sides.from && e.sides.to) {
		pairs = [[e.sides.from, e.sides.to]];
	} else if (e.selfLoop) {
		pairs = map([["RIGHT", "TOP"]]);
	} else {
		const ca = centerOf(e.fromRect);
		const cb = centerOf(e.toRect);
		const d = toTB(dir, { x: cb.x - ca.x, y: cb.y - ca.y });
		const caTB = toTB(dir, ca);
		if (e.isNoteLink) {
			// Notes sit beside their target: connect the facing sides.
			pairs = d.x >= 0 ? map([["RIGHT", "LEFT"]]) : map([["LEFT", "RIGHT"]]);
		} else if (d.y > ctx.band) {
			pairs = map(FORWARD);
		} else if (d.y < -ctx.band) {
			const outerFirst: Pair[] =
				caTB.x > ctx.midlineTB
					? [
							["RIGHT", "RIGHT"],
							["LEFT", "LEFT"],
						]
					: [
							["LEFT", "LEFT"],
							["RIGHT", "RIGHT"],
						];
			pairs = map([...outerFirst, ["TOP", "BOTTOM"], ["RIGHT", "LEFT"], ["LEFT", "RIGHT"]]);
		} else {
			const facing: Pair = d.x >= 0 ? ["RIGHT", "LEFT"] : ["LEFT", "RIGHT"];
			pairs = map([facing, ["TOP", "TOP"], ["BOTTOM", "BOTTOM"]]);
		}
	}

	// Curved connectors use AUTO when FigJam refuses side magnets on them;
	// tables and sections use AUTO on their end when their side probe failed.
	const curvedAuto = e.lineType === "curved" && !ctx.probes.curvedSideMagnets;
	const fromAuto = curvedAuto || !sideMagnetsAllowed(e.fromKind, ctx.probes);
	const toAuto = curvedAuto || !sideMagnetsAllowed(e.toKind, ctx.probes);
	const out: Candidate[] = [];
	const seen = new Set<string>();
	pairs.forEach(([a, b], i) => {
		const from: Magnet = fromAuto ? "AUTO" : a;
		const to: Magnet = toAuto ? "AUTO" : b;
		const k = `${from}>${to}`;
		if (seen.has(k)) return;
		seen.add(k);
		out.push({ from, to, fromSide: a, toSide: b, preference: i });
	});
	return out;
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

interface ScoreState {
	nodeIndex: GridIndex<string>;
	sectionIndex: GridIndex<SectionObstacle>;
	labelIndex: GridIndex<string>;
	segmentIndex: GridIndex<{ a: Point; b: Point; owner: string }>;
	nodeRects: Map<string, Rect>;
}

export function routeFor(e: MagnetEdge, c: Candidate, P: RouteParams): Point[] {
	if (e.selfLoop) return selfLoopRoute(e.fromRect, P);
	const fromMagnet: Magnet = c.fromSide === "CENTER" ? "CENTER" : c.fromSide;
	const toMagnet: Magnet = c.toSide === "CENTER" ? "CENTER" : c.toSide;
	return predictRoute(e.lineType, { rect: e.fromRect, magnet: fromMagnet }, { rect: e.toRect, magnet: toMagnet }, P);
}

/**
 * Scores a route in stages, cheapest first, and stops as soon as the running
 * total reaches `limit` (the best score so far): most edges' first candidate
 * is clean, so later candidates usually stop after the shape test. The
 * breakdown is exact whenever the returned score is below `limit`.
 */
function scoreRoute(
	e: MagnetEdge,
	route: Point[],
	label: Rect | undefined,
	preference: number,
	st: ScoreState,
	P: RouteParams,
	limit = Infinity,
): { score: number; breakdown: ScoreBreakdown; hitScore: number; exact: boolean } {
	const W = P.weights;
	const bends = Math.max(0, route.length - 2);
	const length = polylineLength(route);
	const breakdown: ScoreBreakdown = { nodeHits: 0, sectionHits: 0, labelHits: 0, crossings: 0, bends, length };
	let score = W.bend * bends + length / W.lengthDivisor + W.preference * preference;
	let hitScore = 0;
	const done = () => ({ score, breakdown, hitScore, exact: score < limit });
	if (score >= limit) return done();

	const skipEnds = (id: string) => id === e.from || id === e.to;
	let nodeHits = polylineRectHits(route, st.nodeIndex, skipEnds).length;
	// A route that doubles back through its own endpoint shape is as bad as
	// crossing any other shape; the exit and entry segments are exempt.
	if (!e.selfLoop && route.length > 2) {
		if (polylineHitsRect(route, inflate(e.fromRect, -1), true, false)) nodeHits++;
		if (e.to !== e.from && polylineHitsRect(route, inflate(e.toRect, -1), false, true)) nodeHits++;
	}
	breakdown.nodeHits = nodeHits;
	hitScore += W.nodeHit * nodeHits;
	score += W.nodeHit * nodeHits;
	if (score >= limit) return done();

	if (label) {
		let onNode = false;
		st.nodeIndex.visit(label, (r) => {
			if (!onNode && rectsOverlap(label, r)) onNode = true;
		});
		let onLabel = false;
		st.labelIndex.visit(label, (r) => {
			if (!onLabel && rectsOverlap(label, r)) onLabel = true;
		});
		breakdown.labelHits = (onNode ? 1 : 0) + (onLabel ? 1 : 0);
		hitScore += W.labelHit * breakdown.labelHits;
		score += W.labelHit * breakdown.labelHits;
		if (score >= limit) return done();
	}

	breakdown.sectionHits = polylineRectHits(route, st.sectionIndex, (sec) => sec.contains(e.from) || sec.contains(e.to)).length;
	hitScore += W.sectionHit * breakdown.sectionHits;
	score += W.sectionHit * breakdown.sectionHits;
	if (score >= limit) return done();

	const room = limit === Infinity ? Infinity : Math.ceil((limit - score) / W.crossing);
	breakdown.crossings = polylineCrossings(route, st.segmentIndex, e.key, room);
	hitScore += W.crossing * breakdown.crossings;
	score += W.crossing * breakdown.crossings;
	return done();
}

function buildState(ctx: Pick<MagnetContext, "nodes" | "sections">, P: RouteParams): ScoreState {
	const nodeIndex = new GridIndex<string>(P.gridCell);
	const nodeRects = new Map<string, Rect>();
	for (const n of ctx.nodes) {
		nodeIndex.insert(inflate(n.rect, P.nodeInflate), n.id);
		nodeRects.set(n.id, n.rect);
	}
	const sectionIndex = new GridIndex<SectionObstacle>(P.gridCell);
	for (const s of ctx.sections) sectionIndex.insert(s.rect, s);
	return {
		nodeIndex,
		sectionIndex,
		labelIndex: new GridIndex<string>(P.gridCell),
		segmentIndex: new GridIndex<{ a: Point; b: Point; owner: string }>(P.gridCell),
		nodeRects,
	};
}

function commit(e: MagnetEdge, route: Point[], label: Rect | undefined, st: ScoreState): void {
	for (let i = 0; i + 1 < route.length; i++) {
		st.segmentIndex.insert(segmentBounds(route[i], route[i + 1]), { a: route[i], b: route[i + 1], owner: e.key });
	}
	if (label) st.labelIndex.insert(label, e.key);
}

function midlineOf(ctx: MagnetContext): number {
	let min = Infinity;
	let max = -Infinity;
	for (const n of ctx.nodes) {
		const c = toTB(ctx.direction, centerOf(n.rect));
		if (c.x < min) min = c.x;
		if (c.x > max) max = c.x;
	}
	return min === Infinity ? 0 : (min + max) / 2;
}

/**
 * Greedy assignment: shortest rank spans first (they claim the natural
 * routes), then source order. Deterministic for a given layout.
 */
export function assignMagnets(edges: readonly MagnetEdge[], ctx: MagnetContext): MagnetResult {
	const P = ctx.P ?? ROUTE_PARAMS;
	const st = buildState(ctx, P);
	const cctx: CandidateContext = { direction: ctx.direction, probes: ctx.probes, band: ctx.band, midlineTB: midlineOf(ctx) };
	const spanOf = (e: MagnetEdge) => Math.abs(ctx.rankOf(e.to) - ctx.rankOf(e.from));
	const order = edges.map((e, i) => ({ e, i, span: spanOf(e) })).sort((a, b) => a.span - b.span || a.e.index - b.e.index || a.i - b.i);

	const choices = new Map<string, MagnetChoice>();
	const refinements = new Set<string>();
	let routeOverlaps = 0;
	const overlapExamples: string[] = [];

	for (const { e, span } of order) {
		const ca = centerOf(e.fromRect);
		const cb = centerOf(e.toRect);
		const dTB = toTB(ctx.direction, { x: cb.x - ca.x, y: cb.y - ca.y });
		const back = !e.selfLoop && dTB.y < -ctx.band;
		if (e.selfLoop && !ctx.probes.selfLoop) {
			ctx.warnings?.add("SELF_LOOP_SKIPPED", { example: e.describe, line: e.sourceLine });
			choices.set(e.key, {
				key: e.key,
				from: "RIGHT",
				to: "TOP",
				route: [],
				score: 0,
				hitScore: 0,
				breakdown: { nodeHits: 0, sectionHits: 0, labelHits: 0, crossings: 0, bends: 0, length: 0 },
				rankSpan: 0,
				back: false,
				risky: false,
				skipped: "self-loop",
				alternatives: [],
			});
			continue;
		}
		const cands = candidatesFor(e, cctx);
		let best: ScoredCandidate | null = null;
		let bestHit = 0;
		const alternatives: Alternative[] = [];
		for (const c of cands) {
			const route = routeFor(e, c, P);
			const label = e.labelSize ? labelBox(route, e.labelSize.w, e.labelSize.h, P) : undefined;
			const s = scoreRoute(e, route, label, c.preference, st, P, best ? best.score : Infinity);
			alternatives.push({ from: c.from, to: c.to, fromSide: c.fromSide, toSide: c.toSide, score: s.score, exact: s.exact });
			// Strictly lower wins, so ties keep the more preferred candidate.
			if (s.exact && (!best || s.score < best.score)) {
				best = { ...c, score: s.score, breakdown: s.breakdown, route, labelBox: label };
				bestHit = s.hitScore;
			}
		}
		if (!best) continue;
		alternatives.sort((a, b) => a.score - b.score);
		const hitScore = bestHit;
		commit(e, best.route, best.labelBox, st);
		const forward = !e.selfLoop && dTB.y > ctx.band;
		if (forward && span === 1 && best.breakdown.labelHits > 0) refinements.add(e.key);
		if (best.breakdown.nodeHits > 0 || best.breakdown.labelHits > 0) {
			routeOverlaps++;
			if (overlapExamples.length < 10) overlapExamples.push(`${e.describe} (line ${e.sourceLine})`);
		}
		const risky = e.lineType !== "straight" && (hitScore > 0 || span > 1 || back);
		choices.set(e.key, {
			key: e.key,
			from: best.from,
			to: best.to,
			route: best.route,
			labelBox: best.labelBox,
			score: best.score,
			hitScore,
			breakdown: best.breakdown,
			rankSpan: span,
			back,
			risky,
			alternatives,
		});
	}
	return { choices, refinements, routeOverlaps, overlapExamples };
}

/** Adds the aggregated ROUTE_OVERLAPS warning (warn) with up to 10 examples. */
export function reportRouteOverlaps(result: Pick<MagnetResult, "routeOverlaps" | "overlapExamples">, warnings: WarningSink | undefined): void {
	if (!warnings || result.routeOverlaps === 0) return;
	result.overlapExamples.forEach((ex, i) => warnings.add("ROUTE_OVERLAPS", { example: ex, count: i === 0 ? result.routeOverlaps : 0 }));
}

// ---------------------------------------------------------------------------
// Actual-route correction (§13.2 step 6)
// ---------------------------------------------------------------------------

export interface RealRoute {
	key: string;
	/** FigJam's drawn path, already mapped to diagram space. */
	points: Point[];
}

export interface Reattachment {
	key: string;
	from: Magnet;
	to: Magnet;
	/** Re-scored real route vs the chosen replacement's prediction. */
	actualScore: number;
	predictedScore: number;
}

/**
 * For each checked connector whose real route crosses a shape, re-predicts
 * every untried candidate against the read-back geometry and picks the best
 * one that beats the real route's re-score (the tried pair's prediction was
 * contradicted, so it never qualifies). One round only: the finalize pass
 * applies the result and nothing re-checks it.
 */
export function correctRoutes(
	edges: readonly MagnetEdge[],
	choices: ReadonlyMap<string, MagnetChoice>,
	real: readonly RealRoute[],
	ctx: Pick<MagnetContext, "nodes" | "sections" | "P">,
): Reattachment[] {
	const P = ctx.P ?? ROUTE_PARAMS;
	const st = buildState(ctx, P);
	const byKey = new Map<string, MagnetEdge>();
	for (const e of edges) byKey.set(e.key, e);
	const out: Reattachment[] = [];
	for (const r of real) {
		const e = byKey.get(r.key);
		const chosen = choices.get(r.key);
		if (!e || !chosen || chosen.skipped || r.points.length < 2) continue;
		const actual = scoreRoute(e, r.points, undefined, 0, st, P);
		if (actual.breakdown.nodeHits === 0) continue;
		let pick: { alt: Alternative; score: number } | null = null;
		for (const alt of chosen.alternatives) {
			if (alt.from === chosen.from && alt.to === chosen.to) continue;
			const route = routeFor(e, { from: alt.from, to: alt.to, fromSide: alt.fromSide, toSide: alt.toSide, preference: 0 }, P);
			const label = e.labelSize ? labelBox(route, e.labelSize.w, e.labelSize.h, P) : undefined;
			const s = scoreRoute(e, route, label, 0, st, P, pick ? pick.score : actual.score);
			if (s.exact && (!pick || s.score < pick.score)) pick = { alt, score: s.score };
		}
		if (pick) out.push({ key: r.key, from: pick.alt.from, to: pick.alt.to, actualScore: actual.score, predictedScore: pick.score });
	}
	return out;
}
