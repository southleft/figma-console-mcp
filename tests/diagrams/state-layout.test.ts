import { NOTE_GAP, regionRects, type StateLayout } from "../../src/core/diagrams/layout/state-layout";
import type { Rect } from "../../src/core/diagrams/layout/types";
import { center, fixture, fromMermaid, lay, paddingViolations, siblingOverlaps } from "./layout-helpers";

const sd = (body: string) => `stateDiagram-v2\n${body}`;

describe("state layout", () => {
	it("notes sit beside their targets, vertically centered, without overlap", () => {
		const g = fromMermaid(fixture("state-full.mmd"));
		const { layout } = lay(g);
		for (const n of g.nodes.filter((x) => x.noteFor)) {
			const note = layout.nodes.get(n.id) as Rect;
			const target = layout.nodes.get(n.noteFor?.target as string) as Rect;
			expect(center(note).y).toBeCloseTo(center(target).y, -0.5);
			if (n.noteFor?.side === "right") expect(note.x).toBeGreaterThanOrEqual(target.x + target.w + NOTE_GAP - 1);
			else expect(note.x + note.w).toBeLessThanOrEqual(target.x - NOTE_GAP + 1);
		}
		expect(siblingOverlaps(g, layout)).toEqual([]);
		expect(paddingViolations(g, layout)).toEqual([]);
	});

	it("pushes a colliding note outward in x", () => {
		const g = fromMermaid(sd("  A --> B\n  note right of A : first note\n  note right of A : second note"));
		const { layout } = lay(g);
		const a = layout.nodes.get("A") as Rect;
		const n1 = layout.nodes.get("__note_1") as Rect;
		const n2 = layout.nodes.get("__note_2") as Rect;
		expect(n1.x).toBe(a.x + a.w + NOTE_GAP);
		expect(n2.x).toBeGreaterThanOrEqual(n1.x + n1.w + 16);
		expect(siblingOverlaps(g, layout)).toEqual([]);
	});

	it("notes and their links stay out of the engine and route to facing sides", () => {
		const g = fromMermaid(sd("  A --> B\n  note left of B : hello"));
		const { layout } = lay(g);
		const link = layout.edges.find((e) => e.from === "__note_1");
		expect(link).toMatchObject({ fromMagnet: "RIGHT", toMagnet: "LEFT" });
		expect(link?.route.length).toBeGreaterThan(1);
	});

	it("composites are boxes; regions sit side by side on the cross axis", () => {
		const g = fromMermaid(fixture("state-full.mmd"));
		const { layout } = lay(g);
		const [r1, r2] = regionRects(layout, g, "Shipping");
		expect(r1.y).toBe(r2.y);
		expect(r2.x).toBeGreaterThanOrEqual(r1.x + r1.w);
		const shipping = layout.groups.get("Shipping") as Rect;
		for (const r of [r1, r2]) {
			expect(r.x).toBeGreaterThanOrEqual(shipping.x + 24);
			expect(r.y).toBeGreaterThanOrEqual(shipping.y + 48);
		}
		// Fulfilment declares direction LR and no edge crosses into it: its states run left to right.
		const picking = center(layout.nodes.get("Picking") as Rect);
		const packing = center(layout.nodes.get("Packing") as Rect);
		expect(packing.x).toBeGreaterThan(picking.x);
		expect(packing.y).toBeCloseTo(picking.y, 0);
		// Transitions into a composite attach to its section.
		expect(layout.edges.find((e) => e.from === "check" && e.to === "Fulfilment")?.attachTo).toEqual({ id: "Fulfilment", kind: "group" });
	});

	it("regions run top to bottom side by side in LR diagrams too", () => {
		const g = fromMermaid(sd("  direction LR\n  state P {\n    a --> b\n    --\n    c --> d\n  }"));
		const { layout } = lay(g);
		const [r1, r2] = regionRects(layout, g, "P");
		expect(r1.x).toBe(r2.x);
		expect(r2.y).toBeGreaterThanOrEqual(r1.y + r1.h);
	});

	it("pseudo-states have fixed sizes; the bullseye is a group with an inner ellipse", () => {
		const g = fromMermaid(sd("  [*] --> A\n  state c <<choice>>\n  state f <<fork>>\n  A --> c\n  c --> f\n  f --> B\n  B --> [*]"));
		const { layout } = lay(g);
		expect(layout.nodes.get("__start_root")).toMatchObject({ w: 24, h: 24 });
		expect(layout.nodes.get("__end_root")).toMatchObject({ w: 30, h: 30 });
		expect(layout.nodes.get("c")).toMatchObject({ w: 32, h: 32 });
		expect(layout.nodes.get("f")).toMatchObject({ w: 80, h: 8 });
		const decor = (layout as StateLayout).decor;
		const end = decor.get("__end_root");
		expect(end).toMatchObject({ render: "bullseye", group: true });
		const outer = layout.nodes.get("__end_root") as Rect;
		expect(end?.inner).toEqual({ x: outer.x + 6, y: outer.y + 6, w: 18, h: 18 });
		expect(decor.get("__start_root")).toEqual({ render: "start", group: false });
		expect(decor.get("c")).toEqual({ render: "choice", group: false });
		expect(decor.get("f")).toEqual({ render: "bar", group: false });
		expect(decor.has("A")).toBe(false);
	});

	it("forks turn vertical in LR scopes", () => {
		const g = fromMermaid(sd("  direction LR\n  state f <<fork>>\n  A --> f\n  f --> B"));
		expect(lay(g).layout.nodes.get("f")).toMatchObject({ w: 8, h: 80 });
	});

	it("state diagrams default to curved connectors", () => {
		const g = fromMermaid(sd("  A --> B"));
		expect(lay(g).layout.edges[0].lineType).toBe("curved");
	});
});
