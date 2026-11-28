import { DiagramError, WarningSink } from "../../src/core/diagrams/errors";
import {
	attributeLine,
	checkTableCells,
	chooseEntityStyle,
	entityShapeLabel,
	erCells,
	erColumns,
	tableGeometry,
	type ErLayout,
} from "../../src/core/diagrams/layout/er-layout";
import type { TextSizer } from "../../src/core/diagrams/layout/text-requests";
import { OPTIMISTIC_PROBES, type Rect } from "../../src/core/diagrams/layout/types";
import { CLOUD_LIMITS, LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import type { DNode, ErAttribute } from "../../src/core/diagrams/model";
import { ERD_CAP_STUB, TABLE_METRICS } from "../../src/core/diagrams/shape-metrics";
import { LINE_HEIGHT_EM } from "../../src/core/diagrams/text-estimate";
import { fixture, fromMermaid, lay, siblingOverlaps } from "./layout-helpers";

const entity = (id: string, attributes: ErAttribute[], label = id): Pick<DNode, "label" | "entity"> => ({ label: { text: label }, entity: { attributes } });

/** A sizer that answers from a table: width = 10 px per character, one line unless given. */
function stubSizer(lines: Record<string, number> = {}): TextSizer & { seen: Array<{ text: string; font: string; wrap: number }> } {
	const seen: Array<{ text: string; font: string; wrap: number }> = [];
	const f = ((req) => {
		seen.push({ text: req.text, font: req.font, wrap: req.wrapWidth });
		const n = lines[req.text] ?? 1;
		return { w: Math.min(req.wrapWidth || Infinity, req.text.length * 10), h: Math.ceil(n * 14 * LINE_HEIGHT_EM) };
	}) as TextSizer & { seen: Array<{ text: string; font: string; wrap: number }> };
	f.seen = seen;
	return f;
}

describe("ER layout", () => {
	it("leaves room for FigJam's ERD cap stubs plus the label between related tables", () => {
		for (const spacing of ["compact", "normal", "roomy"] as const) {
			const g = fromMermaid("erDiagram\n  CUSTOMER ||--o{ ORDER : places\n  ORDER ||--|{ LINE_ITEM : contains\n  CUSTOMER { string id PK }\n  ORDER { string id PK }\n  LINE_ITEM { int qty }");
			const { layout } = lay(g, { style: { spacing } });
			const a = layout.nodes.get("CUSTOMER") as Rect;
			const b = layout.nodes.get("ORDER") as Rect;
			const label = layout.sizes.edgeLabels.values().next().value as { w: number; h: number };
			// Straight run between the tables must hold both ~42 px stubs and the label box.
			expect(b.y - (a.y + a.h)).toBeGreaterThanOrEqual(2 * ERD_CAP_STUB + label.h);
		}
	});

	it("table geometry from measured cells and the table probe", () => {
		const e = entity("USER", [
			{ type: "int", name: "id", keys: ["PK"] },
			{ type: "string", name: "email", keys: ["UK"], comment: "lowercased" },
			{ type: "text", name: "bio", keys: [] },
		]);
		const sizer = stubSizer({ lowercased: 2 });
		const t = tableGeometry(e, sizer, { tableMetrics: { rowHeight: 36, lineHeight: 18 } });
		expect(t.cols).toEqual(["type", "name", "keys", "comment"]);
		expect(t.cells).toEqual([
			["USER", "", "", ""],
			["int", "id", "PK", ""],
			["string", "email", "UK", "lowercased"],
			["text", "bio", "", ""],
		]);
		// Widest text per column + 2 × cellPadX (20, FigJam's cell inset).
		// FigJam's 64 px minimum column width wins for the narrow third column.
		expect(t.colWidths).toEqual([60 + 40, 50 + 40, 64, 100 + 40]);
		// Single-line rows use the probed row height; the 2-line row is 2 × 18 + 2 × (36 − 18) / 2.
		expect(t.rowHeights).toEqual([36, 36, 54, 36]);
		expect(t.w).toBe(t.colWidths.reduce((a, b) => a + b, 0));
		expect(t.h).toBe(162);
		// Header row in bold, body in medium, wrapped at the column cap.
		expect(sizer.seen.find((s) => s.text === "USER")).toEqual({ text: "USER", font: "bold", wrap: TABLE_METRICS.maxColumnWidth });
		expect(sizer.seen.find((s) => s.text === "email")?.font).toBe("medium");
	});

	it("falls back to FigJam's live row metrics (62 px at 14 px) without a probe", () => {
		const t = tableGeometry(entity("A", [{ type: "int", name: "id", keys: [] }]), stubSizer(), { tableMetrics: null });
		expect(t.rowHeights).toEqual([62, 62]);
	});

	it("keys and comment columns appear only when some attribute has them", () => {
		expect(erColumns([{ type: "int", name: "a", keys: [] }])).toEqual(["type", "name"]);
		expect(erColumns([{ type: "int", name: "a", keys: ["FK"] }])).toEqual(["type", "name", "keys"]);
		expect(erColumns([{ type: "int", name: "a", keys: [], comment: "c" }])).toEqual(["type", "name", "comment"]);
		expect(erColumns([{ type: "int", name: "a", keys: [], comment: "" }])).toEqual(["type", "name"]);
		expect(erCells(entity("E", [{ type: "int", name: "n", keys: [], nullable: true }])).cells).toEqual([
			["E", ""],
			["int?", "n"],
		]);
	});

	it("caps column text at 320 px (wrapping above that)", () => {
		const long = "x".repeat(60);
		const t = tableGeometry(entity("E", [{ type: "int", name: "n", keys: [], comment: long }]), stubSizer(), { tableMetrics: null });
		expect(t.colWidths[2]).toBe(320 + 40);
	});

	it("re-checks the table cell cap as drawn", () => {
		const g = fromMermaid("erDiagram\n  A {\n    int a PK \"c\"\n  }");
		expect(checkTableCells(g, LOCAL_LIMITS)).toBe(8);
		const e = (() => {
			try {
				checkTableCells(g, { ...CLOUD_LIMITS, MAX_CELLS: 7 });
			} catch (x) {
				return x as DiagramError;
			}
			throw new Error("expected an error");
		})();
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.details).toMatchObject({ limit: "cells", value: 8, max: 7 });
	});

	it("draws tables by default and sizes nodes from them", () => {
		const g = fromMermaid(fixture("er-full.mmd"));
		const { layout, warnings } = lay(g);
		const ents = (layout as ErLayout).entities;
		expect([...ents.values()].every((e) => e.style === "table")).toBe(true);
		const customer = ents.get("CUSTOMER");
		expect(layout.nodes.get("CUSTOMER")).toMatchObject({ w: customer?.size.w, h: customer?.size.h });
		expect(warnings.has("ER_TABLES_UNAVAILABLE")).toBe(false);
		expect(siblingOverlaps(g, layout)).toEqual([]);
		// Relationships keep their ERD caps and side magnets on tables.
		expect(layout.edges.every((e) => e.fromMagnet !== "AUTO" && e.toMagnet !== "AUTO")).toBe(true);
	});

	it("falls back to shapes when the table probes fail (with ER_TABLES_UNAVAILABLE) or on request", () => {
		const g = fromMermaid(fixture("er-full.mmd"));
		const probes = { ...OPTIMISTIC_PROBES, connectToTable: { auto: false, side: false } };
		const failed = lay(g, { probes });
		const ents = (failed.layout as ErLayout).entities;
		expect([...ents.values()].every((e) => e.style === "shape")).toBe(true);
		expect(failed.warnings.get("ER_TABLES_UNAVAILABLE")?.level).toBe("warn");
		const asked = lay(g, { entityStyle: "shape" });
		expect([...(asked.layout as ErLayout).entities.values()].every((e) => e.style === "shape")).toBe(true);
		expect(asked.warnings.has("ER_TABLES_UNAVAILABLE")).toBe(false);
		expect(chooseEntityStyle(undefined, OPTIMISTIC_PROBES)).toBe("table");
		const w = new WarningSink();
		expect(chooseEntityStyle("table", probes, w)).toBe("shape");
		expect(w.has("ER_TABLES_UNAVAILABLE")).toBe(true);
	});

	it("shape labels: bold entity name, then one line per attribute", () => {
		const label = entityShapeLabel(
			entity("ORDER", [
				{ type: "int", name: "id", keys: ["PK"] },
				{ type: "int", name: "customer_id", keys: ["PK", "FK"], comment: "owner" },
				{ type: "string", name: "note", keys: [] },
			]),
		);
		expect(label).toEqual({ text: "ORDER\nPK id: int\nPK,FK customer_id: int — owner\nnote: string", runs: [{ start: 0, end: 5, bold: true }] });
		expect(attributeLine({ type: "int", name: "x", keys: [], nullable: true })).toBe("x: int?");
	});

	it("uses AUTO on tables when only side magnets fail there", () => {
		const g = fromMermaid(fixture("er-full.mmd"));
		const probes = { ...OPTIMISTIC_PROBES, connectToTable: { auto: true, side: false } };
		const { layout } = lay(g, { probes });
		expect([...(layout as ErLayout).entities.values()].every((e) => e.style === "table")).toBe(true);
		for (const e of layout.edges) {
			expect(e.fromMagnet).toBe("AUTO");
			expect(e.toMagnet).toBe("AUTO");
		}
	});

	it("tables are obstacles for routes like any shape", () => {
		const g = fromMermaid(fixture("er-full.mmd"));
		const { layout } = lay(g);
		expect(layout.routeOverlaps).toBe(0);
		const r = layout.nodes.get("ORDER") as Rect;
		expect(r.w).toBeGreaterThan(120);
	});
});
