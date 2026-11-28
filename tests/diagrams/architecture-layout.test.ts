/**
 * Architecture grid layout (spec §13.5, §21.2 architecture-layout.test.ts).
 */

import { WarningSink } from "../../src/core/diagrams/errors";
import { sideVector } from "../../src/core/diagrams/layout/architecture-layout";
import { OPTIMISTIC_PROBES, type LayoutProbes, type Rect } from "../../src/core/diagrams/layout/types";
import { fixture, fromMermaid, lay, paddingViolations, siblingOverlaps, center } from "./layout-helpers";

const arch = (body: string) => fromMermaid(`architecture-beta\n${body}`);

describe("side vectors", () => {
	it.each([
		["RIGHT", "LEFT", [1, 0]],
		["LEFT", "RIGHT", [-1, 0]],
		["BOTTOM", "TOP", [0, 1]],
		["TOP", "BOTTOM", [0, -1]],
		["TOP", "LEFT", [1, -1]],
		["RIGHT", "TOP", [1, 1]],
		["LEFT", "BOTTOM", [-1, -1]],
		["BOTTOM", "RIGHT", [-1, 1]],
		["RIGHT", "RIGHT", [0, 1]],
		["TOP", "TOP", [1, 0]],
	] as const)("%s → %s = %j", (a, b, v) => {
		expect(sideVector(a, b)).toEqual(v);
	});
});

describe("grid placement", () => {
	it("R→L puts the target to the right, B→T below, corner sides go diagonal", () => {
		const g = arch("service a\nservice b\nservice c\nservice d\na:R --> L:b\na:B --> T:c\na:T --> L:d");
		const { layout } = lay(g);
		const [a, b, c, d] = ["a", "b", "c", "d"].map((id) => center(layout.nodes.get(id) as Rect));
		expect(b.x).toBeGreaterThan(a.x);
		expect(Math.abs(b.y - a.y)).toBeLessThan(1);
		expect(c.y).toBeGreaterThan(a.y);
		expect(Math.abs(c.x - a.x)).toBeLessThan(1);
		expect(d.x).toBeGreaterThan(a.x);
		expect(d.y).toBeLessThan(a.y);
	});

	it("steps along the vector when a cell is taken", () => {
		const g = arch("service a\nservice b\nservice c\na:R -- L:b\na:R -- L:c");
		const { layout } = lay(g);
		const [a, b, c] = ["a", "b", "c"].map((id) => layout.nodes.get(id) as Rect);
		expect(b.x).toBeGreaterThan(a.x);
		expect(c.x).toBeGreaterThan(b.x);
	});

	it("puts disconnected components one column right of everything placed", () => {
		const g = arch("service a\nservice b\nservice c\na:B -- T:b");
		const { layout } = lay(g);
		const [a, b, c] = ["a", "b", "c"].map((id) => layout.nodes.get(id) as Rect);
		expect(c.x).toBeGreaterThan(Math.max(a.x + a.w, b.x + b.w));
	});

	it("honors align row and column", () => {
		const row = lay(arch("service a\nservice b\nservice c\nservice x\na:B -- T:x\nalign row a b c")).layout;
		const ys = ["a", "b", "c"].map((id) => center(row.nodes.get(id) as Rect).y);
		expect(new Set(ys.map(Math.round)).size).toBe(1);
		const xs = ["a", "b", "c"].map((id) => (row.nodes.get(id) as Rect).x);
		expect(xs[0]).toBeLessThan(xs[1]);
		expect(xs[1]).toBeLessThan(xs[2]);
		const col = lay(arch("service a\nservice b\nservice c\nalign column a b c")).layout;
		const cx = ["a", "b", "c"].map((id) => center(col.nodes.get(id) as Rect).x);
		expect(new Set(cx.map(Math.round)).size).toBe(1);
		const cy = ["a", "b", "c"].map((id) => (col.nodes.get(id) as Rect).y);
		expect(cy[0]).toBeLessThan(cy[1]);
		expect(cy[1]).toBeLessThan(cy[2]);
	});

	it("boxes groups with padding, resolves collisions, and sizes junctions at 12 px", () => {
		const g = fromMermaid(fixture("architecture.mmd"));
		const { layout } = lay(g);
		expect(paddingViolations(g, layout)).toEqual([]);
		expect(siblingOverlaps(g, layout, 24)).toEqual([]);
		expect(layout.nodes.get("j1")).toMatchObject({ w: 12, h: 12 });
		const api = layout.groups.get("api") as Rect;
		const cloud = layout.groups.get("cloud_net") as Rect;
		expect(api.x).toBeGreaterThanOrEqual(cloud.x + 32);
		expect(api.y).toBeGreaterThanOrEqual(cloud.y + 56);
		// Every node sits inside the root padding.
		for (const r of layout.nodes.values()) {
			expect(r.x).toBeGreaterThanOrEqual(64);
			expect(r.y).toBeGreaterThanOrEqual(64);
			expect(r.x + r.w).toBeLessThanOrEqual(layout.size.w - 64);
		}
	});

	it("lays a child group's box in its parent's grid by the lifted edges", () => {
		const g = arch("group g[G]\nservice a in g\nservice b\nb:R --> L:a");
		const { layout } = lay(g);
		expect((layout.groups.get("g") as Rect).x).toBeGreaterThan((layout.nodes.get("b") as Rect).x);
	});
});

describe("connectors", () => {
	it("magnets equal the declared sides and layout is deterministic", () => {
		const g = fromMermaid(fixture("architecture.mmd"));
		const one = lay(g).layout;
		const two = lay(g).layout;
		expect(JSON.stringify([...one.nodes])).toBe(JSON.stringify([...two.nodes]));
		for (const e of one.edges) {
			const me = g.edges[e.index];
			expect(e.fromMagnet).toBe(me.sides?.from);
			expect(e.toMagnet).toBe(me.sides?.to);
			expect(e.lineType).toBe("elbowed");
		}
		expect(one.kind).toBe("architecture");
		expect(one.engineCalls).toBe(0);
	});

	it("{group} ends attach to the section, or to the named service when FigJam refuses sections", () => {
		const g = fromMermaid(fixture("architecture.mmd"));
		const ok = lay(g).layout.edges.find((e) => e.from === "cloud_net");
		expect(ok?.attachFrom).toEqual({ id: "cloud_net", kind: "group" });
		const refused: LayoutProbes = { ...OPTIMISTIC_PROBES, connectToSection: { auto: false, side: false } };
		const warnings = new WarningSink();
		const fb = lay(g, { probes: refused, warnings }).layout.edges.find((e) => e.from === "cloud_net");
		expect(fb?.attachFrom).toEqual({ id: "worker", kind: "node" });
		expect(warnings.has("CONNECT_TO_SECTION_FALLBACK")).toBe(true);
	});

	it("uses AUTO on sections when only side magnets are refused", () => {
		const g = fromMermaid(fixture("architecture.mmd"));
		const probes: LayoutProbes = { ...OPTIMISTIC_PROBES, connectToSection: { auto: true, side: false } };
		const e = lay(g, { probes }).layout.edges.find((x) => x.from === "cloud_net");
		expect(e?.fromMagnet).toBe("AUTO");
		expect(e?.toMagnet).toBe("LEFT");
	});

	it("reports crossings as ROUTE_OVERLAPS but never changes a declared side", () => {
		const warnings = new WarningSink();
		const { layout } = lay(fromMermaid(fixture("architecture.mmd")), { warnings });
		expect(layout.routeOverlaps).toBeGreaterThanOrEqual(1);
		expect(warnings.get("ROUTE_OVERLAPS")?.examples[0]).toMatch(/app → j1/);
	});
});
