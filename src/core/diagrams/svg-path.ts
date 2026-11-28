/**
 * SVG path parsing for the post-build route check (spec §13.2 step 6).
 *
 * The build script exports risky connectors with `exportAsync({ format:
 * "SVG_STRING" })`. Live FigJam (probe 2026-11-27, live-results.md §5) draws
 * the connector line as OUTLINED, FILLED paths, not a stroked centerline: each
 * straight run is a closed outline strokeWeight thick (the start may carry a
 * round cap), the line is split around its label, and caps are separate
 * filled shapes. The SVG is a little larger than absoluteBoundingBox (cap and
 * arrowhead overhang), and absoluteRenderBounds isn't available on connectors.
 *
 * So this module reconstructs the route: it pairs the parallel axis-aligned
 * edges of each outline strokeWeight apart into centerline pieces, joins the
 * pieces at corners (extending both to where they meet) and across the label
 * gap, keeps the one chain that is the line (caps, crow's-foot bars and label
 * glyphs stay apart), and maps it to the page by aligning it with the
 * connector's bounding box per export. Only ELBOWED routes are reconstructed
 * (plan.ts checks nothing else). A stroked centerline, if an export has one,
 * is still used directly.
 *
 * Every function is total: malformed or ambiguous input returns null, never
 * throws, because an unreadable export only means that connector isn't checked.
 */

import type { Point, Rect } from "./layout/types.js";

/** Bounds caps: an export is ≤ 8 KB, so anything past these is not a connector. */
const MAX_COMMANDS = 4_000;
const MAX_POINTS = 20_000;
/** Segments each Bézier is flattened into: enough for crossing tests at diagram scale. */
const CURVE_STEPS = 8;

const NUMBER_RE = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const COMMAND_RE = /[MmLlHhVvCcSsQqTtZzAa]/y;
const SEPARATOR_RE = /[\s,]*/y;

/** Parameters each command letter consumes per repetition. */
const ARITY: Readonly<Record<string, number>> = {
	M: 2,
	L: 2,
	H: 1,
	V: 1,
	C: 6,
	S: 4,
	Q: 4,
	T: 2,
	A: 7,
	Z: 0,
};

interface Token {
	cmd: string;
	args: number[];
}

/** Command letters with their numbers; null when the text isn't path data. */
function tokenize(d: string): Token[] | null {
	const out: Token[] = [];
	let i = 0;
	const skip = () => {
		SEPARATOR_RE.lastIndex = i;
		SEPARATOR_RE.exec(d);
		i = SEPARATOR_RE.lastIndex;
	};
	skip();
	while (i < d.length) {
		COMMAND_RE.lastIndex = i;
		const m = COMMAND_RE.exec(d);
		if (!m) return null;
		i = COMMAND_RE.lastIndex;
		const args: number[] = [];
		skip();
		for (;;) {
			NUMBER_RE.lastIndex = i;
			const n = NUMBER_RE.exec(d);
			if (!n) break;
			const v = Number(n[0]);
			if (!Number.isFinite(v)) return null;
			args.push(v);
			i = NUMBER_RE.lastIndex;
			skip();
		}
		out.push({ cmd: m[0], args });
		if (out.length > MAX_COMMANDS) return null;
	}
	return out;
}

function cubic(p0: Point, p1: Point, p2: Point, p3: Point, out: Point[]): void {
	for (let s = 1; s <= CURVE_STEPS; s++) {
		const t = s / CURVE_STEPS;
		const u = 1 - t;
		out.push({
			x: u * u * u * p0.x + 3 * u * u * t * p1.x + 3 * u * t * t * p2.x + t * t * t * p3.x,
			y: u * u * u * p0.y + 3 * u * u * t * p1.y + 3 * u * t * t * p2.y + t * t * t * p3.y,
		});
	}
}

function quad(p0: Point, p1: Point, p2: Point, out: Point[]): void {
	for (let s = 1; s <= CURVE_STEPS; s++) {
		const t = s / CURVE_STEPS;
		const u = 1 - t;
		out.push({ x: u * u * p0.x + 2 * u * t * p1.x + t * t * p2.x, y: u * u * p0.y + 2 * u * t * p1.y + t * t * p2.y });
	}
}

/**
 * Parses path data (M L H V C S Q T Z, absolute and relative, implicit
 * repeats; A is approximated by its chord) into one polyline per subpath.
 */
export function parsePathData(d: string): Point[][] | null {
	try {
		if (typeof d !== "string" || d.length === 0) return null;
		const tokens = tokenize(d);
		if (!tokens || tokens.length === 0 || (tokens[0].cmd !== "M" && tokens[0].cmd !== "m")) return null;
		const paths: Point[][] = [];
		let cur: Point[] = [];
		let pen: Point = { x: 0, y: 0 };
		let start: Point = { x: 0, y: 0 };
		// Reflection points for S and T.
		let lastCubic: Point | null = null;
		let lastQuad: Point | null = null;
		let committed = 0;

		const flush = () => {
			if (cur.length > 1) {
				paths.push(cur);
				committed += cur.length;
			}
			cur = [];
		};
		for (const tok of tokens) {
			const upper = tok.cmd.toUpperCase();
			const rel = tok.cmd !== upper;
			const arity = ARITY[upper];
			if (arity === 0) {
				if (tok.args.length) return null;
				if (cur.length) cur.push({ ...start });
				pen = { ...start };
				flush();
				lastCubic = lastQuad = null;
				continue;
			}
			if (tok.args.length === 0 || tok.args.length % arity !== 0) return null;
			for (let k = 0; k < tok.args.length; k += arity) {
				const a = tok.args.slice(k, k + arity);
				const ox = rel ? pen.x : 0;
				const oy = rel ? pen.y : 0;
				// After the first pair, extra M pairs are line-tos (SVG's implicit repeat rule).
				const op = upper === "M" && k > 0 ? "L" : upper;
				// A drawing command right after Z starts a new subpath at the closed path's start.
				if (op !== "M" && cur.length === 0) cur.push({ ...pen });
				switch (op) {
					case "M":
						flush();
						pen = { x: ox + a[0], y: oy + a[1] };
						start = { ...pen };
						cur.push({ ...pen });
						lastCubic = lastQuad = null;
						break;
					case "L":
						pen = { x: ox + a[0], y: oy + a[1] };
						cur.push({ ...pen });
						lastCubic = lastQuad = null;
						break;
					case "H":
						pen = { x: ox + a[0], y: pen.y };
						cur.push({ ...pen });
						lastCubic = lastQuad = null;
						break;
					case "V":
						pen = { x: pen.x, y: oy + a[0] };
						cur.push({ ...pen });
						lastCubic = lastQuad = null;
						break;
					case "C": {
						const c1 = { x: ox + a[0], y: oy + a[1] };
						const c2 = { x: ox + a[2], y: oy + a[3] };
						const end = { x: ox + a[4], y: oy + a[5] };
						cubic(pen, c1, c2, end, cur);
						lastCubic = c2;
						lastQuad = null;
						pen = end;
						break;
					}
					case "S": {
						const c1: Point = lastCubic ? { x: 2 * pen.x - lastCubic.x, y: 2 * pen.y - lastCubic.y } : { ...pen };
						const c2 = { x: ox + a[0], y: oy + a[1] };
						const end = { x: ox + a[2], y: oy + a[3] };
						cubic(pen, c1, c2, end, cur);
						lastCubic = c2;
						lastQuad = null;
						pen = end;
						break;
					}
					case "Q": {
						const c = { x: ox + a[0], y: oy + a[1] };
						const end = { x: ox + a[2], y: oy + a[3] };
						quad(pen, c, end, cur);
						lastQuad = c;
						lastCubic = null;
						pen = end;
						break;
					}
					case "T": {
						const c: Point = lastQuad ? { x: 2 * pen.x - lastQuad.x, y: 2 * pen.y - lastQuad.y } : { ...pen };
						const end = { x: ox + a[0], y: oy + a[1] };
						quad(pen, c, end, cur);
						lastQuad = c;
						lastCubic = null;
						pen = end;
						break;
					}
					case "A":
						// Connectors don't use arcs; the chord is close enough for a crossing test.
						pen = { x: ox + a[5], y: oy + a[6] };
						cur.push({ ...pen });
						lastCubic = lastQuad = null;
						break;
					default:
						return null;
				}
				if (committed + cur.length > MAX_POINTS) return null;
			}
		}
		flush();
		return paths.length ? paths : null;
	} catch {
		return null;
	}
}

function polyLength(pts: readonly Point[]): number {
	let len = 0;
	for (let i = 0; i + 1 < pts.length; i++) len += Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].y - pts[i].y);
	return len;
}

const ATTR_RE = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function attributes(tagBody: string): Map<string, string> {
	const out = new Map<string, string>();
	ATTR_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = ATTR_RE.exec(tagBody)) !== null) out.set(m[1].toLowerCase(), m[2] ?? m[3] ?? "");
	return out;
}

interface SvgFrame {
	/** viewBox origin: path coordinates are relative to it. */
	origin: Point;
	/** The SVG's size in user units (viewBox, else width/height), when stated. */
	size: { w: number; h: number } | null;
	/** The root's fill, which paths without their own inherit (Figma writes fill="none" on the root). */
	fill: string | undefined;
}

function frameOf(svg: string): SvgFrame {
	const open = /<svg\b([^>]*)>/i.exec(svg);
	if (!open) return { origin: { x: 0, y: 0 }, size: null, fill: undefined };
	const a = attributes(open[1]);
	let origin = { x: 0, y: 0 };
	let size: { w: number; h: number } | null = null;
	const vb = a.get("viewbox");
	if (vb) {
		const nums = vb.trim().split(/[\s,]+/).map(Number);
		if (nums.length === 4 && nums.every((n) => Number.isFinite(n))) {
			origin = { x: nums[0], y: nums[1] };
			if (nums[2] > 0 && nums[3] > 0) size = { w: nums[2], h: nums[3] };
		}
	}
	if (!size) {
		const w = Number.parseFloat(a.get("width") ?? "");
		const h = Number.parseFloat(a.get("height") ?? "");
		if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) size = { w, h };
	}
	return { origin, size, fill: a.get("fill") };
}

/** A presentation property from the attribute or an inline style declaration. */
function prop(attrs: Map<string, string>, name: string): string | undefined {
	const style = attrs.get("style");
	if (style) {
		for (const decl of style.split(";")) {
			const i = decl.indexOf(":");
			if (i > 0 && decl.slice(0, i).trim().toLowerCase() === name) return decl.slice(i + 1).trim();
		}
	}
	return attrs.get(name);
}

const NAMED: Readonly<Record<string, string>> = { black: "#000000", white: "#FFFFFF" };

/** #RGB / #RRGGBB / black / white as #RRGGBB; anything else (rgb(), url(), currentColor) as null. */
function normColor(v: string | undefined): string | null {
	if (!v) return null;
	const t = v.trim().toLowerCase();
	if (Object.prototype.hasOwnProperty.call(NAMED, t)) return NAMED[t];
	if (/^#[0-9a-f]{6}$/.test(t)) return t.toUpperCase();
	if (/^#[0-9a-f]{3}$/.test(t)) return `#${t[1]}${t[1]}${t[2]}${t[2]}${t[3]}${t[3]}`.toUpperCase();
	return null;
}

/** translate(x[, y]) or matrix(1 0 0 1 x y); null for any other transform (rotations etc. aren't line runs). */
function translationOf(v: string | undefined): Point | null {
	if (v === undefined || v.trim() === "") return { x: 0, y: 0 };
	const tr = /^\s*translate\(\s*([-+.\deE]+)(?:[\s,]+([-+.\deE]+))?\s*\)\s*$/.exec(v);
	if (tr) {
		const x = Number(tr[1]);
		const y = tr[2] === undefined ? 0 : Number(tr[2]);
		return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
	}
	const mx = /^\s*matrix\(\s*([^)]*)\)\s*$/.exec(v);
	if (mx) {
		const n = mx[1].trim().split(/[\s,]+/).map(Number);
		if (n.length === 6 && n[0] === 1 && n[1] === 0 && n[2] === 0 && n[3] === 1 && Number.isFinite(n[4]) && Number.isFinite(n[5])) return { x: n[4], y: n[5] };
	}
	return null;
}

interface ParsedPaths {
	stroked: Point[][];
	filled: Array<{ color: string | null; polys: Point[][] }>;
}

function collectPaths(svg: string, frame: SvgFrame): ParsedPaths | null {
	const out: ParsedPaths = { stroked: [], filled: [] };
	// Clip paths, masks and other definitions aren't drawn.
	const drawn = svg.replace(/<(defs|clipPath|mask|symbol|pattern)\b[\s\S]*?<\/\1\s*>/gi, "");
	const pathRe = /<path\b([^>]*?)\/?>/gi;
	let m: RegExpExecArray | null;
	let count = 0;
	while ((m = pathRe.exec(drawn)) !== null) {
		if (++count > 2_000) return null;
		const attrs = attributes(m[1]);
		const d = attrs.get("d");
		if (!d) continue;
		const shift = translationOf(attrs.get("transform"));
		if (!shift) continue;
		const subs = parsePathData(d);
		if (!subs) continue;
		const moved = subs.map((sub) => sub.map((p) => ({ x: p.x + shift.x - frame.origin.x, y: p.y + shift.y - frame.origin.y })));
		const fill = (prop(attrs, "fill") ?? frame.fill ?? "black").trim().toLowerCase();
		const stroke = (prop(attrs, "stroke") ?? "").trim().toLowerCase();
		if (fill === "none") {
			if (stroke !== "" && stroke !== "none") out.stroked.push(...moved);
			continue;
		}
		out.filled.push({ color: normColor(fill), polys: moved });
	}
	return out;
}

// ---------------------------------------------------------------------------
// Centerline reconstruction from filled outlines
// ---------------------------------------------------------------------------

type Axis = "h" | "v";

/** A straight edge of an outline: horizontal at y = c (h) or vertical at x = c (v), spanning [a, b]. */
interface Edge {
	o: Axis;
	c: number;
	a: number;
	b: number;
}

/** A centerline run: the midline between two parallel outline edges one stroke apart. */
interface Piece {
	o: Axis;
	c: number;
	a: number;
	b: number;
}

/** Axis-aligned edges of one closed outline, collinear neighbours merged. */
function axisEdges(poly: readonly Point[], minLen: number): Edge[] {
	const raw: Edge[] = [];
	for (let i = 0; i + 1 < poly.length; i++) {
		const p = poly[i];
		const q = poly[i + 1];
		const dx = Math.abs(q.x - p.x);
		const dy = Math.abs(q.y - p.y);
		if (dx >= minLen && dy <= Math.max(0.02, dx * 0.01)) raw.push({ o: "h", c: (p.y + q.y) / 2, a: Math.min(p.x, q.x), b: Math.max(p.x, q.x) });
		else if (dy >= minLen && dx <= Math.max(0.02, dy * 0.01)) raw.push({ o: "v", c: (p.x + q.x) / 2, a: Math.min(p.y, q.y), b: Math.max(p.y, q.y) });
	}
	return mergeRuns(raw, 0.05, 0.05);
}

/** Merges same-axis runs on (nearly) the same line whose ranges overlap or meet within `gap`. */
function mergeRuns<T extends Edge>(list: readonly T[], cTol: number, gap: number): T[] {
	const out: T[] = [];
	for (const o of ["h", "v"] as const) {
		const same = list.filter((e) => e.o === o).sort((x, y) => x.c - y.c);
		let i = 0;
		while (i < same.length) {
			let j = i + 1;
			while (j < same.length && same[j].c - same[j - 1].c <= cTol) j++;
			const line = same.slice(i, j).sort((x, y) => x.a - y.a);
			let cur = { ...line[0] };
			for (let k = 1; k < line.length; k++) {
				const e = line[k];
				if (e.a <= cur.b + gap) cur.b = Math.max(cur.b, e.b);
				else {
					out.push(cur);
					cur = { ...e };
				}
			}
			out.push(cur);
			i = j;
		}
	}
	return out;
}

/** The most common distance between overlapping parallel edges of one outline: the stroke weight, when not given. */
function estimateWeight(outlines: readonly Edge[][]): number | null {
	const votes = new Map<number, number>();
	for (const edges of outlines) {
		for (let i = 0; i < edges.length; i++) {
			for (let j = i + 1; j < edges.length; j++) {
				const e = edges[i];
				const f = edges[j];
				if (e.o !== f.o) continue;
				const d = Math.abs(e.c - f.c);
				const overlap = Math.min(e.b, f.b) - Math.max(e.a, f.a);
				if (d < 0.5 || d > 40 || overlap <= d * 2) continue;
				const k = Math.round(d * 4) / 4;
				votes.set(k, (votes.get(k) ?? 0) + overlap);
			}
		}
	}
	let best: number | null = null;
	let bestVote = 0;
	for (const [k, v] of votes) if (v > bestVote) [best, bestVote] = [k, v];
	return best;
}

/** Centerline runs of one outline: midlines of parallel edge pairs about one stroke weight apart. */
function piecesOf(edges: readonly Edge[], w: number): Piece[] {
	const out: Piece[] = [];
	const tol = Math.max(0.6, 0.3 * w);
	const minLen = Math.max(1, 0.5 * w);
	for (let i = 0; i < edges.length; i++) {
		for (let j = i + 1; j < edges.length; j++) {
			const e = edges[i];
			const f = edges[j];
			if (e.o !== f.o || Math.abs(Math.abs(e.c - f.c) - w) > tol) continue;
			const a = Math.max(e.a, f.a);
			const b = Math.min(e.b, f.b);
			if (b - a < minLen) continue;
			out.push({ o: e.o, c: (e.c + f.c) / 2, a, b });
		}
	}
	return out;
}

interface Link {
	i: number;
	ei: 0 | 1;
	j: number;
	ej: 0 | 1;
	cost: number;
	/** The joint for a corner; null for a straight continuation across a gap (the label's). */
	at: Point | null;
}

function endCoord(p: Piece, e: 0 | 1): number {
	return e === 0 ? p.a : p.b;
}

function endPoint(p: Piece, e: 0 | 1): Point {
	const t = endCoord(p, e);
	return p.o === "h" ? { x: t, y: p.c } : { x: p.c, y: t };
}

/** Candidate joins between piece ends: corners (perpendicular, extended to where they meet) and gaps (collinear, facing). */
function candidateLinks(pieces: readonly Piece[], w: number): Link[] {
	const cornerTol = Math.max(24, 6 * w);
	const slack = Math.max(1, 0.5 * w);
	const lineTol = Math.max(1, 0.5 * w);
	const gapMax = 600;
	const links: Link[] = [];
	for (let i = 0; i < pieces.length; i++) {
		for (let j = i + 1; j < pieces.length; j++) {
			const P = pieces[i];
			const Q = pieces[j];
			for (const ei of [0, 1] as const) {
				for (const ej of [0, 1] as const) {
					const di = ei === 0 ? -1 : 1;
					const dj = ej === 0 ? -1 : 1;
					if (P.o !== Q.o) {
						// Where the two centerlines cross; both ends must stop short of it (or just past it), as at a corner.
						const at: Point = P.o === "h" ? { x: Q.c, y: P.c } : { x: P.c, y: Q.c };
						const beyondP = ((P.o === "h" ? at.x : at.y) - endCoord(P, ei)) * di;
						const beyondQ = ((Q.o === "h" ? at.x : at.y) - endCoord(Q, ej)) * dj;
						if (beyondP < -slack || beyondP > cornerTol || beyondQ < -slack || beyondQ > cornerTol) continue;
						links.push({ i, ei, j, ej, cost: Math.max(0, beyondP) + Math.max(0, beyondQ), at });
					} else if (Math.abs(P.c - Q.c) <= lineTol && di !== dj) {
						// Collinear and facing each other: the gap a label leaves.
						const gap = di === 1 ? Q.a - P.b : P.a - Q.b;
						if (gap < -slack || gap > gapMax) continue;
						links.push({ i, ei, j, ej, cost: 1_000 + Math.max(0, gap), at: null });
					}
				}
			}
		}
	}
	return links.sort((x, y) => x.cost - y.cost);
}

/** Joins pieces into chains and returns the longest as a polyline, or null when no single chain is clearly the line. */
function chainOf(pieces: readonly Piece[], w: number): Point[] | null {
	if (pieces.length === 0) return null;
	const parent = pieces.map((_, i) => i);
	const find = (x: number): number => {
		while (parent[x] !== x) x = parent[x] = parent[parent[x]];
		return x;
	};
	const used = new Set<string>();
	const next = new Map<string, { j: number; ej: 0 | 1; at: Point | null }>();
	for (const l of candidateLinks(pieces, w)) {
		const ki = `${l.i}:${l.ei}`;
		const kj = `${l.j}:${l.ej}`;
		if (used.has(ki) || used.has(kj) || find(l.i) === find(l.j)) continue;
		used.add(ki);
		used.add(kj);
		parent[find(l.i)] = find(l.j);
		next.set(ki, { j: l.j, ej: l.ej, at: l.at });
		next.set(kj, { j: l.i, ej: l.ei, at: l.at });
	}
	const lengthOf = new Map<number, number>();
	let total = 0;
	pieces.forEach((p, i) => {
		const len = p.b - p.a;
		total += len;
		lengthOf.set(find(i), (lengthOf.get(find(i)) ?? 0) + len);
	});
	let root = -1;
	let best = -1;
	for (const [r, len] of lengthOf) if (len > best) [root, best] = [r, len];
	// Caps, crow's-foot bars and glyphs are short; the line has to be most of what was found.
	if (best < 0.6 * total) return null;
	let start = -1;
	let startEnd: 0 | 1 = 0;
	for (let i = 0; i < pieces.length && start < 0; i++) {
		if (find(i) !== root) continue;
		for (const e of [0, 1] as const) {
			if (!next.has(`${i}:${e}`)) {
				start = i;
				startEnd = e;
				break;
			}
		}
	}
	if (start < 0) return null;
	const pts: Point[] = [endPoint(pieces[start], startEnd)];
	let cur = start;
	let curIn: 0 | 1 = startEnd;
	for (let guard = 0; guard <= pieces.length; guard++) {
		const out: 0 | 1 = curIn === 0 ? 1 : 0;
		const link = next.get(`${cur}:${out}`);
		if (!link) {
			pts.push(endPoint(pieces[cur], out));
			break;
		}
		if (link.at) pts.push(link.at);
		cur = link.j;
		curIn = link.ej;
	}
	return simplify(pts);
}

/** Drops repeated points and middle points on a straight run. */
function simplify(pts: readonly Point[]): Point[] {
	const out: Point[] = [];
	for (const p of pts) {
		const last = out[out.length - 1];
		if (last && Math.abs(last.x - p.x) < 1e-6 && Math.abs(last.y - p.y) < 1e-6) continue;
		if (out.length >= 2) {
			const a = out[out.length - 2];
			const b = out[out.length - 1];
			const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
			if (Math.abs(cross) < 1e-6) {
				out[out.length - 1] = { ...p };
				continue;
			}
		}
		out.push({ ...p });
	}
	return out;
}

export interface RouteHints {
	/** The connector's strokeWeight (FigJam's default is 4); estimated from the outlines when absent. */
	strokeWeight?: number;
	/** The connector's stroke as #RRGGBB: outlines in that color are the line, others (label glyphs) are ignored. */
	strokeHex?: string;
}

function fromOutlines(filled: ParsedPaths["filled"], hints: RouteHints): Point[] | null {
	const want = normColor(hints.strokeHex);
	const matching = want ? filled.filter((f) => f.color === want) : [];
	const groups = matching.length ? matching : filled;
	const polys = groups.flatMap((g) => g.polys).filter((p) => p.length >= 4);
	if (!polys.length) return null;
	const given = hints.strokeWeight;
	const minEdge = given !== undefined && Number.isFinite(given) && given > 0 ? Math.max(0.5, given / 2) : 0.5;
	const outlines = polys.map((p) => axisEdges(p, minEdge));
	const w = given !== undefined && Number.isFinite(given) && given >= 0.25 && given <= 100 ? given : estimateWeight(outlines);
	if (w === null) return null;
	const pieces = mergeRuns(
		outlines.flatMap((edges) => piecesOf(edges, w)),
		Math.max(0.5, 0.25 * w),
		Math.max(0.5, 0.25 * w),
	);
	return chainOf(pieces, w);
}

/**
 * The connector's route in an exported SVG, in SVG user space with the viewBox
 * origin removed: reconstructed from FigJam's filled outlines, or a stroked
 * centerline when the export has one. Not oriented: the caller knows which end
 * is the start.
 */
export function extractConnectorPath(svg: string, hints: RouteHints = {}): Point[] | null {
	try {
		if (typeof svg !== "string" || svg.length === 0) return null;
		const frame = frameOf(svg);
		const paths = collectPaths(svg, frame);
		if (!paths) return null;
		if (paths.stroked.length) {
			let best: Point[] | null = null;
			let bestLen = -1;
			for (const sub of paths.stroked) {
				const len = polyLength(sub);
				if (len > bestLen) [best, bestLen] = [sub, len];
			}
			return best && best.length >= 2 ? best : null;
		}
		const pts = fromOutlines(paths.filled, hints);
		return pts && pts.length >= 2 ? pts : null;
	} catch {
		return null;
	}
}

export interface ExportBounds {
	/** absoluteBoundingBox of the connector (its route, plus its label when it has one). */
	box: Rect | null;
	/** absoluteRenderBounds (not available on FigJam connectors, so usually null). */
	render: Rect | null;
}

/**
 * Where SVG (0, 0) is on the page along one axis. The route must lie inside
 * the bounding box ([lo1, hi1]); when the SVG is at least as large as the box
 * it also covers the box ([lo2, hi2]: cap and arrowhead overhang sits on
 * either side). The answer is the middle of what both allow; null when they
 * disagree by more than a few pixels (the export isn't what was assumed).
 */
function axisOffset(boxStart: number, boxSize: number, routeMin: number, routeMax: number, svgSize: number | null): number | null {
	let lo = boxStart - routeMin;
	let hi = boxStart + boxSize - routeMax;
	if (svgSize !== null && svgSize >= boxSize - 0.5) {
		lo = Math.max(lo, boxStart + boxSize - svgSize);
		hi = Math.min(hi, boxStart);
	}
	if (lo > hi + 3) return null;
	return (lo + hi) / 2;
}

/**
 * Maps SVG user-space points to diagram space. With "box" (FigJam: render
 * bounds aren't available) the offset is solved per export from the bounding
 * box, the SVG's size and the route's own extent (axisOffset); with "render"
 * the SVG origin is the render bounds' corner. The other bounds are a fallback.
 */
export function svgPointsToDiagram(
	points: readonly Point[],
	bounds: ExportBounds,
	svgOrigin: "render" | "box",
	diagramOrigin: Point,
	svgSize: { w: number; h: number } | null = null,
): Point[] | null {
	if (!points.length) return null;
	const finite = (r: Rect | null): r is Rect => !!r && [r.x, r.y, r.w, r.h].every((n) => Number.isFinite(n));
	const box = finite(bounds.box) ? bounds.box : null;
	const render = finite(bounds.render) ? bounds.render : null;
	let ox: number;
	let oy: number;
	if ((svgOrigin === "box" && box) || (!render && box)) {
		const xs = points.map((p) => p.x);
		const ys = points.map((p) => p.y);
		const tx = axisOffset(box.x, box.w, Math.min(...xs), Math.max(...xs), svgSize ? svgSize.w : null);
		const ty = axisOffset(box.y, box.h, Math.min(...ys), Math.max(...ys), svgSize ? svgSize.h : null);
		if (tx === null || ty === null) return null;
		ox = tx;
		oy = ty;
	} else if (render) {
		ox = render.x;
		oy = render.y;
	} else return null;
	return points.map((p) => ({ x: ox + p.x - diagramOrigin.x, y: oy + p.y - diagramOrigin.y }));
}

/** extractConnectorPath + svgPointsToDiagram, null when either fails. */
export function connectorRouteFromSvg(
	svg: string,
	bounds: ExportBounds,
	svgOrigin: "render" | "box",
	diagramOrigin: Point,
	hints: RouteHints = {},
): Point[] | null {
	const pts = extractConnectorPath(svg, hints);
	if (!pts || pts.length < 2) return null;
	let size: { w: number; h: number } | null = null;
	try {
		size = frameOf(svg).size;
	} catch {
		size = null;
	}
	return svgPointsToDiagram(pts, bounds, svgOrigin, diagramOrigin, size);
}
