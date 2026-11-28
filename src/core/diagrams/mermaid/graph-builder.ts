/**
 * GraphBuilder: the only way flowchart, state, ER, architecture and JSON
 * parsers add nodes, edges and groups (spec §9.4).
 *
 * Every id-keyed table is a Map (so `__proto__` and `constructor` are ordinary
 * ids) and every addition goes through a LimitCounter first. Callers that
 * expand products (`A & B --> C & D`) reserve the whole product before adding
 * any edge, so an oversized product fails without allocating.
 */

import { LimitCounter, type DiagramLimits } from "../limits.js";
import type { DEdge, DGroup, DNode, Direction, GraphKind, GraphModel } from "../model.js";
import { edgeKey } from "../ids.js";

export class GraphBuilder {
	readonly counter: LimitCounter;
	private readonly nodesById = new Map<string, DNode>();
	private readonly nodeOrder: DNode[] = [];
	private readonly removed = new Set<DNode>();
	private readonly groupsById = new Map<string, DGroup>();
	private readonly groupOrder: DGroup[] = [];
	private readonly edgeList: DEdge[] = [];
	private preReserved = 0;

	constructor(
		readonly kind: GraphKind,
		limits: DiagramLimits,
		counter?: LimitCounter,
	) {
		this.counter = counter ?? new LimitCounter(limits);
	}

	hasNode(id: string): boolean {
		return this.nodesById.has(id);
	}

	getNode(id: string): DNode | undefined {
		return this.nodesById.get(id);
	}

	hasGroup(id: string): boolean {
		return this.groupsById.has(id);
	}

	getGroup(id: string): DGroup | undefined {
		return this.groupsById.get(id);
	}

	get nodeCount(): number {
		return this.nodesById.size;
	}

	get edgeCount(): number {
		return this.edgeList.length;
	}

	get groupCount(): number {
		return this.groupsById.size;
	}

	/** Returns the node with `id`, creating it with `make()` (after reserving capacity) if it's new. */
	ensureNode(id: string, line: number | undefined, make: () => DNode): { node: DNode; created: boolean } {
		const existing = this.nodesById.get(id);
		if (existing) return { node: existing, created: false };
		this.counter.reserveNode(line);
		const node = make();
		this.nodesById.set(id, node);
		this.nodeOrder.push(node);
		return { node, created: true };
	}

	/** Adds a node that must not exist yet. */
	addNode(node: DNode, line?: number): DNode {
		const r = this.ensureNode(node.id, line, () => node);
		return r.node;
	}

	removeNode(id: string): boolean {
		const node = this.nodesById.get(id);
		if (!node) return false;
		this.nodesById.delete(id);
		this.removed.add(node);
		this.counter.release("nodes");
		return true;
	}

	/** Reserves `n` edges up front; later addEdge calls consume the reservation. */
	reserveEdges(n: number, line?: number, detail?: string): void {
		this.counter.reserveEdges(n, line, detail);
		this.preReserved += n;
	}

	addEdge(edge: Omit<DEdge, "key">, line?: number): DEdge {
		if (this.preReserved > 0) this.preReserved--;
		else this.counter.reserveEdges(1, line ?? edge.sourceLine);
		const full: DEdge = { key: edgeKey(this.edgeList.length), ...edge };
		this.edgeList.push(full);
		return full;
	}

	/** `depth` is the group's nesting depth (1 = top level), computed by the caller. */
	addGroup(group: DGroup, depth: number, line?: number): DGroup {
		this.counter.checkDepth(depth, line ?? group.line, "Groups");
		this.counter.reserveGroup(line ?? group.line);
		this.groupsById.set(group.id, group);
		this.groupOrder.push(group);
		return group;
	}

	nodes(): DNode[] {
		return this.removed.size ? this.nodeOrder.filter((n) => !this.removed.has(n)) : this.nodeOrder.slice();
	}

	edges(): DEdge[] {
		return this.edgeList.slice();
	}

	edgeAt(index: number): DEdge | undefined {
		return this.edgeList[index];
	}

	groups(): DGroup[] {
		return this.groupOrder.slice();
	}

	build(direction: Direction, directionExplicit: boolean, align?: GraphModel["align"]): GraphModel {
		const g: GraphModel = {
			kind: this.kind,
			direction,
			directionExplicit,
			nodes: this.nodes(),
			edges: this.edges(),
			groups: this.groups(),
		};
		if (align && align.length) g.align = align;
		return g;
	}
}
