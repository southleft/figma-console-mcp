/**
 * Density budget (spec §13.1): a linear-time predictor of what dagre's
 * crossing minimization will cost, checked before any layout runs.
 *
 * Node and edge counts don't predict dagre's time (a 500/700 tree-like graph
 * is fast, a 250/600 random one three times slower). Its time goes into the
 * layered graph: the nodes plus one dummy per rank an edge skips. This
 * estimates that size with a DFS orientation and longest-path ranks, which is
 * looser than dagre's network-simplex ranks but tracks it closely enough to
 * reject the graphs that would block the event loop for seconds.
 */

import { DiagramError } from "../errors.js";
import { formatCount, type DiagramLimits } from "../limits.js";
import type { GraphModel } from "../model.js";
import { GraphStructure } from "./structure.js";

export interface DensityEstimate {
	/** Leaf nodes plus skipped-rank dummies. */
	layeredSize: number;
	nodes: number;
	edges: number;
	dummies: number;
	/** Longest-path rank count (max rank + 1). */
	ranks: number;
}

export const DENSITY_HINT = "This graph is too dense for automatic layout. Split it into smaller diagrams or remove cross-links.";

export interface DensityInput {
	/** Node count of the flattened graph. */
	n: number;
	/** Edges as index pairs into 0..n-1, with a minimum rank length each. */
	edges: ReadonlyArray<{ from: number; to: number; minlen: number }>;
}

/**
 * Flattens a GraphModel for the estimate: leaf nodes (notes excluded, since
 * they never enter dagre); edges to groups redirected to their anchors; a group
 * with no leaves counts as one node of its own; invisible edges included.
 */
export function flattenForDensity(graph: GraphModel): DensityInput {
	const detached = new Set(graph.nodes.filter((n) => n.noteFor).map((n) => n.id));
	const st = new GraphStructure(graph, detached);
	const index = new Map<string, number>();
	let n = 0;
	for (const node of graph.nodes) {
		if (detached.has(node.id)) continue;
		index.set(node.id, n++);
	}
	const emptyGroupIndex = new Map<string, number>();
	const edges: Array<{ from: number; to: number; minlen: number }> = [];
	const endpoint = (id: string): number | undefined => {
		const flat = st.flatEndpoint(id);
		if (flat !== null) return index.get(flat);
		if (st.isGroup(id)) {
			// An empty group is laid out as a box of its own.
			let i = emptyGroupIndex.get(id);
			if (i === undefined) {
				i = n++;
				emptyGroupIndex.set(id, i);
			}
			return i;
		}
		return undefined;
	};
	for (const e of graph.edges) {
		if (detached.has(e.from) || detached.has(e.to)) continue;
		const a = endpoint(e.from);
		const b = endpoint(e.to);
		if (a === undefined || b === undefined) continue;
		edges.push({ from: a, to: b, minlen: Math.max(1, e.minLength | 0) });
	}
	return { n, edges };
}

/** O(n + e). Iterative throughout, so deep chains can't overflow the stack. */
export function estimateLayeredSize(input: DensityInput): DensityEstimate {
	const { n, edges } = input;
	// Adjacency in edge source order (CSR arrays keep it linear and allocation-light).
	const outCount = new Int32Array(n + 1);
	for (const e of edges) outCount[e.from + 1]++;
	for (let i = 0; i < n; i++) outCount[i + 1] += outCount[i];
	const outEdges = new Int32Array(edges.length);
	const fill = outCount.slice(0, n);
	edges.forEach((e, i) => {
		outEdges[fill[e.from]++] = i;
	});

	// 1. Orient acyclically: DFS in source order; an edge into a node still on
	//    the stack is a back edge and gets reversed. Self-loops never span ranks.
	const reversed = new Uint8Array(edges.length);
	const state = new Uint8Array(n); // 0 white, 1 on stack, 2 done
	const stackNode = new Int32Array(n);
	const stackPos = new Int32Array(n);
	for (let root = 0; root < n; root++) {
		if (state[root] !== 0) continue;
		let sp = 0;
		stackNode[0] = root;
		stackPos[0] = outCount[root];
		state[root] = 1;
		while (sp >= 0) {
			const u = stackNode[sp];
			if (stackPos[sp] < outCount[u + 1]) {
				const ei = outEdges[stackPos[sp]++];
				const v = edges[ei].to;
				if (v === u) continue;
				if (state[v] === 1) reversed[ei] = 1;
				else if (state[v] === 0) {
					state[v] = 1;
					sp++;
					stackNode[sp] = v;
					stackPos[sp] = outCount[v];
				}
			} else {
				state[u] = 2;
				sp--;
			}
		}
	}

	// 2. Longest-path ranks (Kahn) over the oriented edges, honoring minlen.
	const indeg = new Int32Array(n);
	const oCount = new Int32Array(n + 1);
	for (let i = 0; i < edges.length; i++) {
		const e = edges[i];
		if (e.from === e.to) continue;
		const from = reversed[i] ? e.to : e.from;
		const to = reversed[i] ? e.from : e.to;
		oCount[from + 1]++;
		indeg[to]++;
	}
	for (let i = 0; i < n; i++) oCount[i + 1] += oCount[i];
	const oEdges = new Int32Array(oCount[n]);
	const oFill = oCount.slice(0, n);
	for (let i = 0; i < edges.length; i++) {
		const e = edges[i];
		if (e.from === e.to) continue;
		const from = reversed[i] ? e.to : e.from;
		oEdges[oFill[from]++] = i;
	}
	const rank = new Int32Array(n);
	const queue = new Int32Array(n);
	let qh = 0;
	let qt = 0;
	for (let i = 0; i < n; i++) if (indeg[i] === 0) queue[qt++] = i;
	let maxRank = 0;
	while (qh < qt) {
		const u = queue[qh++];
		for (let k = oCount[u]; k < oCount[u + 1]; k++) {
			const ei = oEdges[k];
			const e = edges[ei];
			const v = reversed[ei] ? e.from : e.to;
			const r = rank[u] + e.minlen;
			if (r > rank[v]) rank[v] = r;
			if (--indeg[v] === 0) queue[qt++] = v;
		}
		if (rank[u] > maxRank) maxRank = rank[u];
	}

	// 3. One dummy per rank skipped.
	let dummies = 0;
	for (const e of edges) {
		if (e.from === e.to) continue;
		const span = Math.abs(rank[e.to] - rank[e.from]);
		if (span > 1) dummies += span - 1;
	}
	return { layeredSize: n + dummies, nodes: n, edges: edges.length, dummies, ranks: n ? maxRank + 1 : 0 };
}

export function layeredSizeEstimate(graph: GraphModel): DensityEstimate {
	return estimateLayeredSize(flattenForDensity(graph));
}

export function edgeBackstop(nodes: number, limits: DiagramLimits): number {
	return Math.floor(limits.EDGE_BACKSTOP_FACTOR * nodes + limits.EDGE_BACKSTOP_CONSTANT);
}

/**
 * Throws LIMIT_EXCEEDED (layeredSize or edgeDensity) without ever calling the
 * layout engine, so a rejected graph costs microseconds.
 */
export function checkDensity(graph: GraphModel, limits: DiagramLimits): DensityEstimate {
	const est = layeredSizeEstimate(graph);
	const edgeMax = edgeBackstop(graph.nodes.length, limits);
	if (graph.edges.length > edgeMax) {
		throw new DiagramError({
			code: "LIMIT_EXCEEDED",
			message: `This graph is too dense for automatic layout (${formatCount(graph.edges.length)} edges for ${formatCount(graph.nodes.length)} nodes; the limit is ${formatCount(edgeMax)}). Split it into smaller diagrams or remove cross-links.`,
			hint: DENSITY_HINT,
			details: { limit: "edgeDensity", value: graph.edges.length, max: edgeMax, mode: limits.MODE },
		});
	}
	if (est.layeredSize > limits.MAX_LAYERED_SIZE) {
		throw new DiagramError({
			code: "LIMIT_EXCEEDED",
			message: `This graph is too dense for automatic layout (layered size ${formatCount(est.layeredSize)}; the limit is ${formatCount(limits.MAX_LAYERED_SIZE)}). Split it into smaller diagrams or remove cross-links.`,
			hint: DENSITY_HINT,
			details: { limit: "layeredSize", value: est.layeredSize, max: limits.MAX_LAYERED_SIZE, mode: limits.MODE },
		});
	}
	return est;
}
