/**
 * Group tree helpers shared by the density estimate and the graph layout:
 * parent chains, children in source order, and the leaf "anchor" an edge to a
 * group is redirected to (spec §13.1 step 5).
 *
 * All tables are Maps keyed by source id; the root scope is `null`.
 */

import type { DEdge, DGroup, DNode, GraphModel } from "../model.js";

export class GraphStructure {
	readonly nodesById = new Map<string, DNode>();
	readonly groupsById = new Map<string, DGroup>();
	/** Container → direct child node ids, in source order (null = root). */
	readonly childNodes = new Map<string | null, string[]>();
	/** Container → direct child group ids, in source order (null = root). */
	readonly childGroups = new Map<string | null, string[]>();
	private readonly chainCache = new Map<string, string[]>();
	private readonly anchorCache = new Map<string, string | null>();
	private readonly nodeOrder = new Map<string, number>();

	constructor(
		readonly graph: GraphModel,
		/** Nodes left out of layout (state notes); they never anchor a group. */
		readonly detached: ReadonlySet<string> = new Set(),
	) {
		for (const g of graph.groups) this.groupsById.set(g.id, g);
		this.childNodes.set(null, []);
		this.childGroups.set(null, []);
		for (const g of graph.groups) {
			this.childNodes.set(g.id, []);
			this.childGroups.set(g.id, []);
		}
		for (const g of graph.groups) {
			const parent = this.validParent(g.parent);
			(this.childGroups.get(parent) as string[]).push(g.id);
		}
		graph.nodes.forEach((n, i) => {
			this.nodesById.set(n.id, n);
			this.nodeOrder.set(n.id, i);
			const container = this.containerOfNode(n);
			(this.childNodes.get(container) as string[]).push(n.id);
		});
	}

	private validParent(p: string | undefined): string | null {
		return p !== undefined && this.groupsById.has(p) ? p : null;
	}

	containerOfNode(n: DNode): string | null {
		return n.group !== undefined && this.groupsById.has(n.group) ? n.group : null;
	}

	parentOfGroup(id: string): string | null {
		const g = this.groupsById.get(id);
		return g ? this.validParent(g.parent) : null;
	}

	isGroup(id: string): boolean {
		return this.groupsById.has(id);
	}

	isNode(id: string): boolean {
		return this.nodesById.has(id);
	}

	/**
	 * Groups strictly containing `id` (node or group), innermost first.
	 * Bounded by the group count, so a malformed parent cycle can't spin.
	 */
	chain(id: string): string[] {
		const cached = this.chainCache.get(id);
		if (cached) return cached;
		const out: string[] = [];
		let cur: string | null;
		const node = this.nodesById.get(id);
		if (node) cur = this.containerOfNode(node);
		else if (this.groupsById.has(id)) cur = this.parentOfGroup(id);
		else cur = null;
		let guard = this.groupsById.size + 1;
		while (cur !== null && guard-- > 0) {
			out.push(cur);
			cur = this.parentOfGroup(cur);
		}
		this.chainCache.set(id, out);
		return out;
	}

	/** Nesting depth of a group (1 = top level). */
	depth(groupId: string): number {
		return this.chain(groupId).length + 1;
	}

	/** True when `inner` (node or group) sits strictly inside group `outer`. */
	isInside(outer: string, inner: string): boolean {
		return this.chain(inner).includes(outer);
	}

	/** Leaf nodes inside `groupId` at any depth, in source order. */
	descendantNodes(groupId: string): string[] {
		const out: string[] = [];
		for (const n of this.graph.nodes) {
			if (this.detached.has(n.id)) continue;
			if (this.chain(n.id).includes(groupId)) out.push(n.id);
		}
		return out;
	}

	/**
	 * The leaf an edge to `groupId` is redirected to for layout: the first leaf
	 * descendant in source order, preferring one with no incoming edges from
	 * inside the group. Null for a group with no leaves.
	 */
	anchor(groupId: string): string | null {
		if (this.anchorCache.has(groupId)) return this.anchorCache.get(groupId) as string | null;
		const leaves = this.descendantNodes(groupId);
		let result: string | null = null;
		if (leaves.length) {
			const insideSet = new Set(leaves);
			const hasInnerIncoming = new Set<string>();
			for (const e of this.graph.edges) {
				if (insideSet.has(e.to) && e.from !== e.to && (insideSet.has(e.from) || this.isInsideOrSelf(groupId, e.from))) {
					hasInnerIncoming.add(e.to);
				}
			}
			result = leaves.find((l) => !hasInnerIncoming.has(l)) ?? leaves[0];
		}
		this.anchorCache.set(groupId, result);
		return result;
	}

	private isInsideOrSelf(groupId: string, id: string): boolean {
		return id === groupId || this.isInside(groupId, id);
	}

	/** Edge endpoints with groups redirected to their anchors (null when a group has no leaves). */
	flatEndpoint(id: string): string | null {
		if (this.nodesById.has(id)) return id;
		if (this.groupsById.has(id)) return this.anchor(id);
		return null;
	}

	/** Edges that take part in layout: both ends known and neither end detached. */
	layoutEdges(): DEdge[] {
		return this.graph.edges.filter(
			(e) =>
				(this.nodesById.has(e.from) || this.groupsById.has(e.from)) &&
				(this.nodesById.has(e.to) || this.groupsById.has(e.to)) &&
				!this.detached.has(e.from) &&
				!this.detached.has(e.to),
		);
	}

	sourceIndex(nodeId: string): number {
		return this.nodeOrder.get(nodeId) ?? Number.MAX_SAFE_INTEGER;
	}
}
