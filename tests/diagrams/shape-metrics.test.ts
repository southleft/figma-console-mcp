import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	connectorLabelBox,
	FIGJAM_MIN_80,
	FIT_MARGIN,
	FIXED_SIZES,
	hasRule,
	outerSize,
	SHAPE_LINE_HEIGHT_EM,
	TEXTLESS_SHAPE_TYPES,
	textArea,
	textAreaWidth,
} from "../../src/core/diagrams/shape-metrics";
import { FIGJAM_SHAPE_TYPES, MERMAID_SHAPE_NAMES, shapeInfo, type FigJamShapeType } from "../../src/core/diagrams/shapes";

/** Deterministic pseudo-random text boxes (LCG) for the property checks. */
function* textBoxes(n: number): Generator<[number, number]> {
	let s = 12345;
	const next = () => {
		s = (Math.imul(s, 1103515245) + 12345) >>> 0;
		return s / 0x100000000;
	};
	for (let i = 0; i < n; i++) yield [Math.round(next() * 600), Math.round(next() * 16) * 24];
}

const TEXT_TYPES = FIGJAM_SHAPE_TYPES.filter((t) => !TEXTLESS_SHAPE_TYPES.has(t));

interface Fixture {
	samples: Array<[FigJamShapeType, number, number, number | null, number]>;
}
const fixture: Fixture = JSON.parse(readFileSync(join(__dirname, "../fixtures/diagrams/figjam-text-area-samples.json"), "utf8"));

describe("shape metrics", () => {
	it("every FigJam shapeType has a rule", () => {
		for (const t of FIGJAM_SHAPE_TYPES) {
			expect(hasRule(t)).toBe(true);
			const s = outerSize(t, 100, 24);
			expect(s.w).toBeGreaterThan(0);
			expect(s.h).toBeGreaterThan(0);
		}
	});

	it("every Mermaid shape maps to a FigJam type with a rule", () => {
		for (const name of MERMAID_SHAPE_NAMES) expect(hasRule(shapeInfo(name).figjam)).toBe(true);
	});

	it("never promises more room than FigJam gave (2,128 live measurements)", () => {
		expect(fixture.samples.length).toBeGreaterThan(2000);
		const bad: string[] = [];
		for (const [t, W, H, awLo, ahLo] of fixture.samples) {
			const a = textArea(t, W, H);
			if (awLo !== null && a.w > awLo + 1e-9) bad.push(`${t} ${W}x${H} w ${a.w.toFixed(1)} > ${awLo}`);
			if (a.h > ahLo + 1e-9) bad.push(`${t} ${W}x${H} h ${a.h.toFixed(1)} > ${ahLo}`);
		}
		expect(bad).toEqual([]);
		// Every measured shapeType is covered.
		const seen = new Set(fixture.samples.map((s) => s[0]));
		for (const t of TEXT_TYPES) expect(seen.has(t)).toBe(true);
	});

	it("the text box fits the chosen size's text area (property, every text shape)", () => {
		for (const t of TEXT_TYPES) {
			for (const [tw, th] of textBoxes(120)) {
				const s = outerSize(t, tw, th);
				const a = textArea(t, s.w, s.h);
				if (tw > 0) expect(a.w).toBeGreaterThanOrEqual(tw + FIT_MARGIN);
				if (th > 0) expect(a.h).toBeGreaterThanOrEqual(th + FIT_MARGIN);
			}
		}
	});

	it("sizes grow with the text (no regime jump makes a longer label smaller)", () => {
		for (const t of TEXT_TYPES) {
			let prev = outerSize(t, 100, 24);
			for (let lines = 2; lines <= 12; lines++) {
				const s = outerSize(t, 100, lines * 24);
				expect(s.h).toBeGreaterThanOrEqual(prev.h);
				prev = s;
			}
		}
	});

	it("one 16 px line fits a typical shape without huge boxes", () => {
		const line = 16 * SHAPE_LINE_HEIGHT_EM;
		expect(outerSize("SQUARE", 100, line)).toEqual({ w: 125, h: 56 });
		expect(outerSize("ROUNDED_RECTANGLE", 100, line).h).toBeLessThanOrEqual(72);
		expect(outerSize("ELLIPSE", 100, line).h).toBeLessThanOrEqual(64);
		// Cylinders and files keep tall caps in FigJam: one line needs a tall shape.
		expect(outerSize("ENG_DATABASE", 100, line).h).toBeGreaterThan(120);
		expect(outerSize("ENG_FILE", 100, line).h).toBeGreaterThan(160);
	});

	it("minimums apply", () => {
		expect(outerSize("SQUARE", 0, 0)).toEqual({ w: 120, h: 56 });
		expect(outerSize("PREDEFINED_PROCESS", 0, 0)).toEqual({ w: 140, h: 80 });
		expect(outerSize("ENG_DATABASE", 0, 0)).toEqual({ w: 100, h: 80 });
		expect(outerSize("DIAMOND", 0, 0)).toEqual({ w: 120, h: 80 });
		expect(outerSize("TRIANGLE_UP", 0, 0)).toEqual({ w: 120, h: 100 });
		expect(outerSize("STAR", 0, 0)).toEqual({ w: 120, h: 72 });
		expect(outerSize("SQUARE", 0, 0, "text-like")).toEqual({ w: 40, h: 24 });
		expect(outerSize("ELLIPSE", 0, 0, "circle")).toEqual({ w: 64, h: 64 });
	});

	it("never plans a size FigJam would clamp (16 types have an 80 × 80 floor)", () => {
		for (const t of FIGJAM_MIN_80) {
			for (const [tw, th] of [[0, 0], [20, 24], [200, 24]] as const) {
				const s = outerSize(t, tw, th);
				expect(s.w).toBeGreaterThanOrEqual(80);
				expect(s.h).toBeGreaterThanOrEqual(80);
			}
		}
	});

	it("shapes FigJam draws no text in are fixed symbols", () => {
		for (const t of TEXTLESS_SHAPE_TYPES) {
			expect(outerSize(t, 500, 200)).toEqual(FIXED_SIZES.symbol);
			expect(textArea(t, 400, 400)).toEqual({ w: 0, h: 0 });
			expect(textAreaWidth(t, 260)).toBe(0);
		}
	});

	it("text-like shapes are borderless squares sized by the square's text area", () => {
		const s = outerSize("SQUARE", 200, 24, "text-like");
		const a = textArea("SQUARE", s.w, s.h);
		expect(a.w).toBeGreaterThanOrEqual(202);
		expect(a.h).toBeGreaterThanOrEqual(26);
		expect(s.w).toBeLessThan(240);
	});

	it("circle roles are round and hold the text", () => {
		for (const render of ["circle", "double-circle"] as const) {
			const s = outerSize("ELLIPSE", 120, 48, render);
			expect(s.w).toBe(s.h);
			const a = textArea("ELLIPSE", s.w, s.h);
			expect(a.w).toBeGreaterThanOrEqual(122);
			expect(a.h).toBeGreaterThanOrEqual(50);
		}
	});

	it("connector labels reserve FigJam's label box (live probe: 'places' at 14 px is 67 × 41)", () => {
		expect(connectorLabelBox({ w: 43, h: 21 }, 14)).toEqual({ w: 67, h: 41 });
		expect(connectorLabelBox({ w: 31, h: 42 }, 14)).toEqual({ w: 55, h: 65 });
		expect(connectorLabelBox({ w: 0, h: 0 }, 14)).toEqual({ w: 0, h: 0 });
	});

	it("fixed-size renders ignore the text", () => {
		expect(outerSize("ELLIPSE", 500, 500, "filled-circle")).toEqual(FIXED_SIZES.filledCircle);
		expect(outerSize("ELLIPSE", 500, 500, "small-circle")).toEqual(FIXED_SIZES.smallCircle);
		expect(outerSize("ELLIPSE", 500, 500, "bullseye")).toEqual(FIXED_SIZES.endBullseye);
		expect(outerSize("SQUARE", 500, 500, "bar")).toEqual(FIXED_SIZES.forkTB);
	});

	it("text area widths keep outer widths within maxNodeWidth", () => {
		for (const t of TEXT_TYPES) {
			if (t === "DIAMOND" || t === "ELLIPSE") continue; // spec gives explicit fractions for these
			for (const max of [200, 260, 400]) {
				const tw = textAreaWidth(t, max);
				expect(tw).toBeGreaterThanOrEqual(40);
				// A few wrapped lines at that width stay within the cap (or the shape's minimum).
				const outer = outerSize(t, tw, 3 * 24);
				expect(outer.w).toBeLessThanOrEqual(Math.max(max, outerSize(t, 0, 0).w) + 1);
			}
		}
		expect(textAreaWidth("SQUARE", 260)).toBe(219);
		expect(textAreaWidth("DIAMOND", 260)).toBe(156);
		expect(textAreaWidth("DIAMOND", 640)).toBe(160);
		expect(textAreaWidth("ELLIPSE", 260)).toBe(182);
	});
});
