import { DiagramError } from "../../src/core/diagrams/errors";
import { CLOUD_LIMITS, LOCAL_LIMITS, type DiagramLimits } from "../../src/core/diagrams/limits";
import type { DNode } from "../../src/core/diagrams/model";
import { GraphBuilder } from "../../src/core/diagrams/mermaid/graph-builder";

const mk = (id: string): DNode => ({ id, label: { text: id }, shape: "rect", role: "node", style: {}, classes: [], line: 1 });

function err(fn: () => unknown): DiagramError {
	try {
		fn();
	} catch (e) {
		if (e instanceof DiagramError) return e;
		throw e;
	}
	throw new Error("expected a DiagramError");
}

const edge = (from: string, to: string) => ({
	from,
	to,
	line: "solid" as const,
	startCap: "NONE" as const,
	endCap: "ARROW_LINES" as const,
	minLength: 1,
	style: {},
	sourceLine: 1,
});

describe("GraphBuilder", () => {
	it("reserveEdges throws LIMIT_EXCEEDED before allocation", () => {
		const b = new GraphBuilder("flowchart", LOCAL_LIMITS);
		b.ensureNode("a", 1, () => mk("a"));
		b.ensureNode("b", 1, () => mk("b"));
		b.addEdge(edge("a", "b"));
		const e = err(() => b.reserveEdges(400 * 400, 12, "an & group of 400 times one of 400"));
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.line).toBe(12);
		expect(e.message).toContain("160,000 edges");
		expect(b.edgeCount).toBe(1);
		expect(b.counter.count("edges")).toBe(1);
		expect(e.details).toEqual({ limit: "edges", value: 160_001, max: 1000, mode: "local" });
	});

	it("reserved edges are consumed by addEdge without double counting", () => {
		const b = new GraphBuilder("flowchart", LOCAL_LIMITS);
		b.reserveEdges(3, 1);
		for (let i = 0; i < 3; i++) b.addEdge(edge("a", "b"));
		expect(b.counter.count("edges")).toBe(3);
		b.addEdge(edge("a", "b"));
		expect(b.counter.count("edges")).toBe(4);
		expect(b.edges().map((e) => e.key)).toEqual(["e:0", "e:1", "e:2", "e:3"]);
	});

	it.each<[string, DiagramLimits, number, number, number]>([
		["Local", LOCAL_LIMITS, 500, 1000, 100],
		["Cloud", CLOUD_LIMITS, 300, 600, 60],
	])("%s caps", (_name, limits, nodes, edges, groups) => {
		const b = new GraphBuilder("graph", limits);
		for (let i = 0; i < nodes; i++) b.ensureNode(`n${i}`, i, () => mk(`n${i}`));
		expect(err(() => b.ensureNode("over", 9, () => mk("over"))).code).toBe("LIMIT_EXCEEDED");
		expect(b.nodeCount).toBe(nodes);
		b.reserveEdges(edges, 1);
		expect(err(() => b.reserveEdges(1, 2)).code).toBe("LIMIT_EXCEEDED");
		for (let i = 0; i < groups; i++) b.addGroup({ id: `g${i}`, label: { text: "" }, style: {}, role: "subgraph", line: 1 }, 1);
		expect(err(() => b.addGroup({ id: "gx", label: { text: "" }, style: {}, role: "subgraph", line: 1 }, 1)).code).toBe(
			"LIMIT_EXCEEDED",
		);
	});

	it("group depth over 10 is LIMIT_EXCEEDED", () => {
		const b = new GraphBuilder("graph", LOCAL_LIMITS);
		const e = err(() => b.addGroup({ id: "deep", label: { text: "" }, style: {}, role: "subgraph", line: 4 }, 11));
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.line).toBe(4);
	});

	it("Map-backed lookups accept prototype-named ids", () => {
		const ids = ["__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"];
		const b = new GraphBuilder("graph", LOCAL_LIMITS);
		for (const id of ids) {
			expect(b.hasNode(id)).toBe(false);
			expect(b.hasGroup(id)).toBe(false);
			b.ensureNode(id, 1, () => mk(id));
			b.addGroup({ id: `${id}`, label: { text: id }, style: {}, role: "subgraph", line: 1 }, 1);
		}
		for (const id of ids) {
			expect(b.getNode(id)?.id).toBe(id);
			expect(b.getGroup(id)?.id).toBe(id);
		}
		const g = b.build("TB", false);
		expect(g.nodes.map((n) => n.id)).toEqual(ids);
		expect(g.groups.map((n) => n.id)).toEqual(ids);
	});

	it("ensureNode returns the existing node; removeNode releases capacity", () => {
		const b = new GraphBuilder("flowchart", CLOUD_LIMITS);
		const first = b.ensureNode("a", 1, () => mk("a"));
		const again = b.ensureNode("a", 2, () => mk("a"));
		expect(first.created).toBe(true);
		expect(again.created).toBe(false);
		expect(again.node).toBe(first.node);
		expect(b.removeNode("a")).toBe(true);
		expect(b.counter.count("nodes")).toBe(0);
		expect(b.build("TB", false).nodes).toEqual([]);
	});
});
