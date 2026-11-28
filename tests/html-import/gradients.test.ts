/**
 * gradients.ts (html.md §6.4, §16 gradients.test.ts).
 */
import {
	applyMatrix,
	invertMatrix,
	linearTransform,
	multiplyMatrix,
	parseGradient,
	sideOrCornerAngle,
} from "../../src/core/html-import/gradients";
import type { Matrix2x3, PaintSpec } from "../../src/core/html-import/types";
import { WarningCollector } from "../../src/core/html-import/warnings";

type Gradient = Extract<PaintSpec, { stops: unknown }>;

function grad(
	v: string,
	w = 100,
	h = 100,
	warnings?: WarningCollector,
): Gradient {
	const g = parseGradient(v, w, h, warnings);
	if (!g || g.type === "SOLID" || g.type === "IMAGE")
		throw new Error(`no gradient for ${v}`);
	return g;
}

function expectMatrix(m: Matrix2x3, want: Matrix2x3) {
	for (let r = 0; r < 2; r++)
		for (let c = 0; c < 3; c++)
			expect(m[r]?.[c]).toBeCloseTo(want[r]?.[c] as number, 6);
}

describe("linear gradients", () => {
	it("`to right` → identity and `to bottom` → [[0,1,0],[−1,0,1]]", () => {
		expectMatrix(grad("linear-gradient(to right, red, blue)").transform, [
			[1, 0, 0],
			[0, 1, 0],
		]);
		expectMatrix(grad("linear-gradient(to bottom, red, blue)").transform, [
			[0, 1, 0],
			[-1, 0, 1],
		]);
		// Default direction is to bottom; 90deg is to right.
		expectMatrix(
			grad("linear-gradient(red, blue)").transform,
			grad("linear-gradient(180deg, red, blue)").transform,
		);
		expectMatrix(grad("linear-gradient(90deg, red, blue)").transform, [
			[1, 0, 0],
			[0, 1, 0],
		]);
	});

	it("on a non-square box the gradient axis still runs edge to edge", () => {
		const m = grad("linear-gradient(to right, red, blue)", 400, 100).transform;
		expect(applyMatrix(m, 0, 0.3)[0]).toBeCloseTo(0, 6);
		expect(applyMatrix(m, 1, 0.9)[0]).toBeCloseTo(1, 6);
	});

	it("45deg differs from `to top right` on 200×100 (magic corner)", () => {
		const corner = sideOrCornerAngle(["top", "right"], 200, 100) as number;
		expect(corner).toBeCloseTo((Math.atan2(100, 200) * 180) / Math.PI, 6);
		const magic = grad(
			"linear-gradient(to top right, red, blue)",
			200,
			100,
		).transform;
		const deg45 = grad("linear-gradient(45deg, red, blue)", 200, 100).transform;
		expect(magic[0][0]).not.toBeCloseTo(deg45[0][0], 3);
		// The 50% line of a magic-corner gradient passes through the two other corners.
		expect(applyMatrix(magic, 0, 0)[0]).toBeCloseTo(0.5, 6);
		expect(applyMatrix(magic, 1, 1)[0]).toBeCloseTo(0.5, 6);
		// …and the start/end corners sit at 0 and 1.
		expect(applyMatrix(magic, 0, 1)[0]).toBeCloseTo(0, 6);
		expect(applyMatrix(magic, 1, 0)[0]).toBeCloseTo(1, 6);
	});

	it("missing stop positions are interpolated per CSS", () => {
		const g = grad(
			"linear-gradient(to right, red, rgb(0, 128, 0), blue 80%, white)",
		);
		expect(g.stops.map((s) => s.position)).toEqual([0, 0.4, 0.8, 1]);
		// Non-monotonic positions clamp to the previous one.
		const c = grad("linear-gradient(to right, red 50%, blue 20%)");
		expect(c.stops.map((s) => s.position)).toEqual([0, 0.5, 0.5, 1]);
	});

	it("px stops divide by the gradient line length (400 px)", () => {
		const g = grad(
			"linear-gradient(to right, red 100px, blue 300px)",
			400,
			100,
		);
		expect(g.stops.map((s) => s.position)).toEqual([0, 0.25, 0.75, 1]);
	});

	it("repeating gradients expand across [0, 1] and cap at 64 stops", () => {
		const g = grad(
			"repeating-linear-gradient(to right, red 0px, blue 2px)",
			400,
			10,
		);
		expect(g.stops.length).toBeLessThanOrEqual(64);
		expect(g.stops.length).toBeGreaterThan(32);
		const short = grad("repeating-linear-gradient(to right, red 0%, blue 25%)");
		expect(short.stops[0]?.position).toBe(0);
		expect(short.stops[short.stops.length - 1]?.position).toBe(1);
		expect(short.stops.length).toBeGreaterThanOrEqual(8);
	});

	it("midpoint hints are dropped with GRADIENT_HINT_DROPPED", () => {
		const w = new WarningCollector();
		const g = grad("linear-gradient(to right, red, 30%, blue)", 100, 100, w);
		expect(g.stops).toHaveLength(2);
		expect(w.has("GRADIENT_HINT_DROPPED")).toBe(true);
	});

	it("interpolation hints (`in oklab`) are ignored; non-gradients return null", () => {
		expect(
			grad("linear-gradient(90deg in oklab, red, blue)").stops,
		).toHaveLength(2);
		expect(parseGradient('url("a.png")', 10, 10)).toBeNull();
		expect(
			parseGradient("linear-gradient(to nowhere, red, blue)", 10, 10),
		).toBeNull();
	});

	it("linearTransform matches a hand-built gradient line", () => {
		const m = linearTransform(180, 50, 50);
		expect(applyMatrix(m, 0.5, 0)).toEqual([0, 0.5]);
		expect(applyMatrix(m, 0.5, 1)).toEqual([1, 0.5]);
	});
});

describe("radial gradients", () => {
	it("circle closest-side at 25% 75% on 200×100", () => {
		const g = grad(
			"radial-gradient(circle closest-side at 25% 75%, red, blue)",
			200,
			100,
		);
		expect(g.type).toBe("GRADIENT_RADIAL");
		// Center → gradient (0.5, 0.5); radius 25 px along x → 0.5 + 25/200·(2·200/50)/…
		expect(applyMatrix(g.transform, 0.25, 0.75)[0]).toBeCloseTo(0.5, 6);
		expect(applyMatrix(g.transform, 0.25, 0.75)[1]).toBeCloseTo(0.5, 6);
		expectMatrix(g.transform, [
			[4, 0, -0.5],
			[0, 2, -1],
		]);
	});

	it("ellipse farthest-corner passes through the corners", () => {
		const g = grad(
			"radial-gradient(ellipse farthest-corner at 50% 50%, red, blue)",
			200,
			100,
		);
		const [x, y] = applyMatrix(g.transform, 0, 0);
		expect(Math.hypot(x - 0.5, y - 0.5)).toBeCloseTo(0.5, 6);
		// Default shape and size are the same thing.
		expectMatrix(
			grad("radial-gradient(red, blue)", 200, 100).transform,
			g.transform,
		);
	});
});

describe("conic gradients", () => {
	it("from 90deg rotates the angular start (Figma starts at 3 o'clock)", () => {
		const east = grad("conic-gradient(from 90deg, red, blue)").transform;
		const north = grad("conic-gradient(red, blue)").transform;
		expect(east).not.toEqual(north);
		// The gradient's start ray (gradient-space +x from the centre) points east for `from 90deg`…
		const inv = invertMatrix(east) as Matrix2x3;
		const [ex, ey] = applyMatrix(inv, 1, 0.5);
		expect(ex).toBeGreaterThan(0.5);
		expect(ey).toBeCloseTo(0.5, 6);
		// …and north for the default `from 0deg`.
		const invN = invertMatrix(north) as Matrix2x3;
		const [nx, ny] = applyMatrix(invN, 1, 0.5);
		expect(nx).toBeCloseTo(0.5, 6);
		expect(ny).toBeLessThan(0.5);
		const g = grad(
			"conic-gradient(from 0.25turn at 25% 25%, red 0deg, blue 180deg, red 360deg)",
		);
		expect(g.type).toBe("GRADIENT_ANGULAR");
		expect(g.stops.map((s) => s.position)).toEqual([0, 0.5, 1]);
	});
});

describe("invertMatrix", () => {
	it("M · invert(M) = I; a singular matrix → null", () => {
		const m: Matrix2x3 = [
			[2, 0.5, 3],
			[-1, 4, -2],
		];
		const inv = invertMatrix(m) as Matrix2x3;
		expectMatrix(multiplyMatrix(m, inv), [
			[1, 0, 0],
			[0, 1, 0],
		]);
		expect(
			invertMatrix([
				[1, 2, 0],
				[2, 4, 0],
			]),
		).toBeNull();
	});
});
