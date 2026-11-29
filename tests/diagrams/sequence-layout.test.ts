/**
 * Sequence layout (spec §13.6, §21.2 sequence-layout.test.ts).
 */

import type { DrawItem } from "../../src/core/diagrams/layout/drawing";
import { layoutSequence, SEQ, type SequenceLayout } from "../../src/core/diagrams/layout/sequence-layout";
import { estimateSizer } from "../../src/core/diagrams/layout/text-requests";
import type { Rect } from "../../src/core/diagrams/layout/types";
import type { AttachedEnd, ConnectorElement, FloatingEnd, ShapeElement, TextElement } from "../../src/core/diagrams/plan";
import { resolveStyle } from "../../src/core/diagrams/style";
import { drawingModel, drawingFixture, drawingPlanFor } from "./script-helpers";

function lay(body: string, opts: { mirror?: boolean } = {}): SequenceLayout {
	const m = drawingModel(`sequenceDiagram\n${body}`);
	if (m.kind !== "sequence") throw new Error("not a sequence");
	return layoutSequence(m.seq, resolveStyle(undefined, "sequence"), estimateSizer, opts);
}

const item = (l: SequenceLayout, key: string): DrawItem => {
	const it = l.items.find((x) => x.el.key === key);
	if (!it) throw new Error(`no item ${key}`);
	return it;
};
const has = (l: SequenceLayout, key: string) => l.items.some((x) => x.el.key === key);
const conn = (l: SequenceLayout, key: string) => item(l, key).el as ConnectorElement;
const float = (e: ConnectorElement["from"]) => e as FloatingEnd;
const bottom = (r: Rect) => r.y + r.h;

describe("columns", () => {
	it("keeps participant order left to right", () => {
		const l = lay("participant C\nparticipant A\nparticipant B\nA->>B: x");
		const xs = ["C", "A", "B"].map((id) => l.columns.get(id) as number);
		expect(xs[0]).toBeLessThan(xs[1]);
		expect(xs[1]).toBeLessThan(xs[2]);
	});

	it("grows gaps for long labels between adjacent and non-adjacent participants", () => {
		const short = lay("A->>B: x\nB->>C: y");
		const long = "a message label long enough to need much more room than the default gap";
		const adj = lay(`A->>B: ${long}\nB->>C: y`);
		const w = (l: SequenceLayout, a: string, b: string) => (l.columns.get(b) as number) - (l.columns.get(a) as number);
		expect(w(adj, "A", "B")).toBeGreaterThan(w(short, "A", "B"));
		const labelW = item(adj, "x:msglabel:0").rect.w;
		expect(w(adj, "A", "B")).toBeGreaterThanOrEqual(labelW + 32 - 1);
		const far = lay(`A->>B: x\nB->>C: y\nA->>C: ${long}`);
		const label2 = item(far, "x:msglabel:2").rect.w;
		expect(w(far, "A", "C")).toBeGreaterThanOrEqual(label2 + 32 - 1);
		// Labels wrap at 280 px and two minimum gaps are already 336 px, so a non-adjacent
		// requirement is met by the initial columns; a spanning note still is.
		const wide = lay(`A->>C: x\nNote over A,C: ${long} ${long}`);
		const noteW = item(wide, "x:note:0").rect.w;
		expect(w(wide, "A", "C")).toBeGreaterThanOrEqual(noteW - 2 * SEQ.noteOverhang - 1);
	});

	it("makes room for self-messages and side notes", () => {
		const self = lay("A->>A: a fairly long self message label here\nA->>B: x");
		const gap = (self.columns.get("B") as number) - (self.columns.get("A") as number);
		expect(gap).toBeGreaterThanOrEqual(SEQ.selfLoopW + item(self, "x:msglabel:0").rect.w + SEQ.noteGap);
		const note = lay("A->>B: x\nNote right of A: a note with enough words to be wide");
		const n = item(note, "x:note:0").rect;
		expect(n.x + n.w).toBeLessThanOrEqual((note.columns.get("B") as number) - SEQ.noteInset + 1);
		const left = lay("A->>B: x\nNote left of B: a note with enough words to be wide");
		const nl = item(left, "x:note:0").rect;
		expect(nl.x).toBeGreaterThanOrEqual((left.columns.get("A") as number) + SEQ.noteInset - 1);
	});
});

describe("rows", () => {
	it("message y strictly increases; each label sits fully above its arrow and below the previous row", () => {
		const l = drawingFixture("sequence-full.mmd");
		if (l.kind !== "sequence") throw new Error();
		const lay2 = layoutSequence(l.seq, resolveStyle(undefined, "sequence"), estimateSizer, {});
		for (let i = 1; i < lay2.messageY.length; i++) expect(lay2.messageY[i]).toBeGreaterThan(lay2.messageY[i - 1]);
		const simple = lay("A->>B: first line<br>second line\nB->>A: back\nA->>B: again");
		for (let m = 0; m < 3; m++) {
			const label = item(simple, `x:msglabel:${m}`).rect;
			expect(bottom(label) + SEQ.labelGap).toBe(simple.messageY[m]);
			if (m > 0) expect(label.y).toBeGreaterThanOrEqual(simple.messageY[m - 1] + 1);
		}
		// Rows are at least 36 px apart even without labels.
		const bare = lay("A->>B\nB->>A");
		expect(bare.messageY[1] - bare.messageY[0]).toBeGreaterThanOrEqual(SEQ.minRow);
	});

	it("draws a self-message as three segments plus a label to its right", () => {
		const l = lay("A->>A: think");
		const a = conn(l, "x:selfa:0");
		const b = conn(l, "x:selfb:0");
		const e = conn(l, "e:0");
		expect(float(a.to)).toEqual(float(b.from));
		expect(float(b.to)).toEqual(float(e.from));
		expect(float(a.to).x - float(a.from).x).toBe(SEQ.selfLoopW);
		expect(float(e.to).x).toBe(float(a.from).x);
		expect(float(b.to).y - float(b.from).y).toBeGreaterThanOrEqual(SEQ.selfLoopMinH);
		expect(e.endCap).toBe("ARROW_EQUILATERAL");
		expect(a.lineType).toBe("STRAIGHT");
		const g = item(l, "x:selfgroup:0").el;
		expect(g).toMatchObject({ t: "group", children: ["x:selfa:0", "x:selfb:0", "e:0"] });
		expect(item(l, "x:msglabel:0").rect.x).toBe(float(a.to).x + SEQ.selfLabelGap);
	});

	it("offsets nested activations and ends messages at bar edges", () => {
		const l = lay("A->>+B: one\nB->>+B: two\nB-->>-B: three\nB-->>-A: four");
		const bars = l.items.filter((x) => x.el.key.startsWith("x:act:")).map((x) => x.rect);
		expect(bars).toHaveLength(2);
		const cb = l.columns.get("B") as number;
		expect(bars[0].x).toBe(cb - SEQ.activationW / 2);
		expect(bars[1].x).toBe(cb - SEQ.activationW / 2 + SEQ.activationStep);
		expect(bars[0].w).toBe(SEQ.activationW);
		// A → B ends at the bar's left edge; B → A starts there too.
		expect(float(conn(l, "e:0").to).x).toBe(bars[0].x);
		expect(float(conn(l, "e:3").from).x).toBe(bars[0].x);
	});

	it("places notes left, right, over one and over two", () => {
		const l = lay("A->>B: x\nNote left of A: L\nNote right of A: R\nNote over B: O\nNote over A,B: span");
		const ca = l.columns.get("A") as number;
		const cbx = l.columns.get("B") as number;
		const [nl, nr, no, ns] = [0, 1, 2, 3].map((i) => item(l, `x:note:${i}`).rect);
		expect(nl.x + nl.w).toBe(ca - SEQ.noteInset);
		expect(nr.x).toBe(ca + SEQ.noteInset);
		expect(Math.abs(no.x + no.w / 2 - cbx)).toBeLessThanOrEqual(1);
		expect(ns.x).toBeLessThanOrEqual(ca - SEQ.noteOverhang + 1);
		expect(ns.x + ns.w).toBeGreaterThanOrEqual(cbx + SEQ.noteOverhang - 1);
		for (let i = 1; i < 4; i++) expect(item(l, `x:note:${i}`).rect.y).toBeGreaterThan(item(l, `x:note:${i - 1}`).rect.y);
		const note = item(l, "x:note:0").el as ShapeElement;
		expect(note).toMatchObject({ shapeType: "SQUARE", fill: "#FFECBD", fontSize: 14 });
	});
});

describe("blocks", () => {
	it("frames enclose their contents, nested frames are inset, separators sit between branches", () => {
		const l = lay("alt yes\n  loop again\n    A->>B: in loop\n  end\nelse no\n  A->>B: other\nend");
		const outer = item(l, "x:block:0").rect;
		const inner = item(l, "x:block:1").rect;
		const contains = (o: Rect, i: Rect) => i.x >= o.x && i.y >= o.y && i.x + i.w <= o.x + o.w && i.y + i.h <= o.y + o.h;
		expect(contains(outer, inner)).toBe(true);
		expect(inner.x).toBeGreaterThan(outer.x);
		expect(inner.x + inner.w).toBeLessThan(outer.x + outer.w);
		for (const key of ["x:msglabel:0", "x:msglabel:1"]) expect(contains(outer, item(l, key).rect)).toBe(true);
		expect(contains(inner, item(l, "x:msglabel:0").rect)).toBe(true);
		const sep = item(l, "x:branch:0-0");
		expect(sep.rect.y).toBeGreaterThan(bottom(inner));
		expect(sep.rect.y).toBeLessThan(item(l, "x:msglabel:1").rect.y);
		expect(sep.el).toMatchObject({ t: "line", length: outer.w });
		const label = item(l, "x:blocklabel:0").el as TextElement;
		expect(label.text).toBe("alt [yes]");
		expect(label.runs).toEqual([[0, 3, "bold"]]);
		expect((item(l, "x:branchlabel:0-0").el as TextElement).font).toBe("italic");
		expect(item(l, "x:blockgroup:0").el).toMatchObject({ t: "group", name: "alt: yes" });
	});

	it("rect backgrounds span their block and sit behind everything but boxes", () => {
		const l = lay("rect rgb(255, 230, 230)\n  A->>B: x\nend");
		const bg = item(l, "x:rectbg:0");
		expect(bg.layer).toBeLessThan(item(l, "n:A").layer);
		expect(bg.rect.y).toBeLessThanOrEqual(item(l, "x:msglabel:0").rect.y);
	});
});

describe("create, destroy, lifelines and mirror", () => {
	it("create puts the header at its row; destroy ends the lifeline with a marker", () => {
		const l = lay("A->>B: x\ncreate participant C\nA->>C: hi\ndestroy C\nC-->>A: bye");
		const head = item(l, "n:C").rect;
		expect(head.y).toBeGreaterThan(l.messageY[0]);
		expect(head.y + head.h).toBeLessThan(l.messageY[1]);
		const life = conn(l, "x:lifeline:C");
		expect(float(life.to).y).toBe(l.messageY[2]);
		expect(has(l, "x:pbottom:C")).toBe(false);
		const marker = item(l, "x:destroy:C");
		expect(Math.abs(marker.rect.y + marker.rect.h / 2 - l.messageY[2])).toBeLessThanOrEqual(1);
		expect((marker.el as TextElement).text).toBe("×");
	});

	it("lifelines are ELBOWED BOTTOM→TOP with equal x at both ends", () => {
		const l = lay("A->>B: x");
		for (const id of ["A", "B"]) {
			const c = conn(l, `x:lifeline:${id}`);
			expect(c.lineType).toBe("ELBOWED");
			const from = c.from as AttachedEnd;
			const to = c.to as AttachedEnd;
			expect([from.key, from.magnet, to.key, to.magnet]).toEqual([`n:${id}`, "BOTTOM", `x:pbottom:${id}`, "TOP"]);
			expect(from.at[0]).toBe(to.at[0]);
			expect(c.dash).toBeDefined();
			expect([c.startCap, c.endCap]).toEqual(["NONE", "NONE"]);
		}
	});

	it("mirror off: no bottom boxes, floating bottom ends straight below", () => {
		const l = lay("A->>B: x", { mirror: false });
		expect(has(l, "x:pbottom:A")).toBe(false);
		const c = conn(l, "x:lifeline:A");
		expect(float(c.to)).toEqual({ x: (c.from as AttachedEnd).at[0], y: l.finalY });
		const on = lay("A->>B: x");
		expect(item(on, "x:pbottom:A").rect.y).toBe(on.finalY + SEQ.mirrorGap);
	});

	it("cross arrows get a × marker and no cap; central starts get a filled circle", () => {
		const l = lay("A-xB: gone\nA()->>B: c");
		expect(conn(l, "e:0").endCap).toBe("NONE");
		expect(has(l, "x:cross:0")).toBe(true);
		expect(conn(l, "e:1").startCap).toBe("CIRCLE_FILLED");
	});
});

describe("layers, boxes and labels", () => {
	it("boxes sit behind columns; lifelines below shapes; labels above connectors", () => {
		const l = lay("box Aqua Team\nparticipant A\nparticipant B\nend\nA->>B: x");
		const layer = (k: string) => item(l, k).layer;
		expect(layer("x:box:0")).toBeLessThan(layer("x:lifeline:A"));
		expect(layer("x:lifeline:A")).toBeLessThan(layer("n:A"));
		expect(layer("n:A")).toBeLessThan(layer("e:0"));
		expect(layer("e:0")).toBeLessThan(layer("x:msglabel:0"));
		const box = item(l, "x:box:0").rect;
		const a = item(l, "n:A").rect;
		expect(box.x).toBeLessThanOrEqual(a.x - SEQ.boxPad);
		expect(box.y).toBeLessThan(a.y);
		expect(item(l, "x:boxlabel:0").rect.y).toBeLessThan(a.y);
		// Items come out in layer order.
		for (let i = 1; i < l.items.length; i++) expect(l.items[i].layer).toBeGreaterThanOrEqual(l.items[i - 1].layer);
	});

	it("participants take their type's shape, bold labels and the participant colors", () => {
		const l = lay('actor U\nparticipant D@{ "type": "database" }\nparticipant Q@{ "type": "queue" }\nparticipant C@{ "type": "collections" }\nU->>D: x');
		const st = (id: string) => (item(l, `n:${id}`).el as ShapeElement).shapeType;
		expect([st("U"), st("D"), st("Q"), st("C")]).toEqual(["ELLIPSE", "ENG_DATABASE", "ENG_QUEUE", "DOCUMENT_MULTIPLE"]);
		const u = item(l, "n:U").el as ShapeElement;
		expect([u.font, u.fill]).toEqual(["bold", "#C2E5FF"]);
	});

	it("autonumber prefixes the label TEXT and keeps the logical label", () => {
		const m = drawingFixture("sequence-autonumber.mmd");
		if (m.kind !== "sequence") throw new Error();
		const l = layoutSequence(m.seq, resolveStyle(undefined, "sequence"), estimateSizer, {});
		const t = item(l, "x:msglabel:0").el as TextElement;
		expect(t.text).toBe("1. Hello John, how are you?");
		expect(t.label).toBe("Hello John, how are you?");
		const bold = item(l, "x:msglabel:2").el as TextElement;
		expect(bold.text).toBe("10. Bold start");
		expect(bold.runs).toEqual([[4, 8, "bold"]]);
		expect((item(l, "x:msglabel:4").el as TextElement).label).toBeUndefined();
	});

	it("the plan swaps rects for shapes and lines for connectors when FigJam refuses them", () => {
		const m = drawingFixture("sequence-full.mmd");
		const caps = { floatingSpace: "absolute" as const, defaultConnectorWeight: 2, connectToGroupChild: true, createRectangle: false, createLine: false };
		const { plan } = drawingPlanFor(m, { caps });
		const act = plan.elements.find((e) => e.key === "x:act:0") as ShapeElement;
		expect(act).toMatchObject({ t: "shape", shapeType: "SQUARE", text: "" });
		const sep = plan.elements.find((e) => e.key.startsWith("x:branch:")) as ConnectorElement;
		expect(sep).toMatchObject({ t: "connector", lineType: "STRAIGHT", startCap: "NONE", endCap: "NONE" });
		const normal = drawingPlanFor(m).plan;
		expect(normal.elements.find((e) => e.key === "x:act:0")?.t).toBe("rect");
		// Same element order (z-order) either way.
		expect(plan.elements.map((e) => e.key)).toEqual(normal.elements.map((e) => e.key));
	});
});
