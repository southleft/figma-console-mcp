import {
	clipToBorder,
	elbowRoute,
	GridIndex,
	labelAnchor,
	labelBox,
	magnetPoint,
	polylineCrossings,
	polylineRectHits,
	predictRoute,
	ROUTE_PARAMS,
	selfLoopRoute,
	straightRoute,
	type RouteParams,
} from "../../src/core/diagrams/layout/routes";
import { inflate, segmentHitsRect, segmentsCross, type Point, type Rect } from "../../src/core/diagrams/layout/types";

const R = (x: number, y: number, w = 100, h = 50): Rect => ({ x, y, w, h });
const pts = (p: Point[]) => p.map((q) => [Math.round(q.x), Math.round(q.y)]);

function lcg(seed: number) {
	let s = seed >>> 0;
	return () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
		return s / 4294967296;
	};
}

describe("predictRoute shapes", () => {
	it("Z for BOTTOM→TOP with the target below: three segments bending at the midpoint", () => {
		const a = R(0, 0);
		const b = R(200, 200);
		const route = predictRoute("elbowed", { rect: a, magnet: "BOTTOM" }, { rect: b, magnet: "TOP" });
		expect(pts(route)).toEqual([
			[50, 50],
			[50, 125],
			[250, 125],
			[250, 200],
		]);
	});

	it("collapses a Z to a straight drop when the magnets line up", () => {
		const route = predictRoute("elbowed", { rect: R(0, 0), magnet: "BOTTOM" }, { rect: R(0, 200), magnet: "TOP" });
		expect(pts(route)).toEqual([
			[50, 50],
			[50, 200],
		]);
	});

	it("U for RIGHT→RIGHT at the farther stub end", () => {
		const a = R(0, 0);
		const b = R(40, 200);
		const route = elbowRoute(a, "RIGHT", b, "RIGHT", 20);
		// a's stub ends at 120, b's at 160: the U runs at x = 160.
		expect(pts(route)).toEqual([
			[100, 25],
			[160, 25],
			[160, 225],
			[140, 225],
		]);
	});

	it("L for perpendicular sides when the corner is in front of both", () => {
		const route = elbowRoute(R(0, 0), "RIGHT", R(300, 200), "TOP", 20);
		expect(pts(route)).toEqual([
			[100, 25],
			[350, 25],
			[350, 200],
		]);
	});

	it("detours around the source when the corner is behind a stub", () => {
		// Target is up and to the left of a's bottom magnet: no L possible.
		const a = R(200, 200);
		const b = R(0, 0);
		const route = elbowRoute(a, "BOTTOM", b, "RIGHT", 20);
		expect(route.length).toBeGreaterThan(3);
		// The route never passes through the source shape.
		for (let i = 1; i + 1 < route.length; i++) expect(segmentHitsRect(route[i], route[i + 1], inflate(a, -1))).toBe(false);
		expect(route[route.length - 1]).toEqual(magnetPoint(b, "RIGHT"));
	});

	it("S through the midline between the rects when the target is behind", () => {
		const a = R(0, 300);
		const b = R(300, 0);
		const route = elbowRoute(a, "BOTTOM", b, "TOP", 20);
		// Gap between the rects on x is 100..300: the S runs at x = 200.
		expect(pts(route)).toEqual([
			[50, 350],
			[50, 370],
			[200, 370],
			[200, -20],
			[350, -20],
			[350, 0],
		]);
	});

	it("S goes around the outside when the rects overlap on the cross axis", () => {
		const route = elbowRoute(R(0, 300), "BOTTOM", R(20, 0), "TOP", 20);
		const xs = route.map((p) => p.x);
		expect(Math.max(...xs)).toBeGreaterThanOrEqual(140);
	});

	it("rotates consistently for every source side", () => {
		const a = R(0, 0);
		// Each case is the canonical Z rotated: the second rect sits beyond the source side.
		expect(pts(elbowRoute(a, "TOP", R(200, -300), "BOTTOM", 20))).toEqual([
			[50, 0],
			[50, -125],
			[250, -125],
			[250, -250],
		]);
		expect(pts(elbowRoute(a, "RIGHT", R(300, 200), "LEFT", 20))).toEqual([
			[100, 25],
			[200, 25],
			[200, 225],
			[300, 225],
		]);
		expect(pts(elbowRoute(a, "LEFT", R(-300, 200), "RIGHT", 20))).toEqual([
			[0, 25],
			[-100, 25],
			[-100, 225],
			[-200, 225],
		]);
	});

	it("straight runs center to center, clipped at both borders", () => {
		const a = R(0, 0, 100, 100);
		const b = R(300, 0, 100, 100);
		expect(pts(straightRoute(a, b))).toEqual([
			[100, 50],
			[300, 50],
		]);
		expect(pts(predictRoute("straight", { rect: a, magnet: "CENTER" }, { rect: b, magnet: "CENTER" }))).toEqual([
			[100, 50],
			[300, 50],
		]);
		const diag = clipToBorder(a, { x: 300, y: 300 });
		expect(diag).toEqual({ x: 100, y: 100 });
	});

	it("curved uses the elbowed control polyline", () => {
		const a = { rect: R(0, 0), magnet: "BOTTOM" as const };
		const b = { rect: R(200, 200), magnet: "TOP" as const };
		expect(predictRoute("curved", a, b)).toEqual(predictRoute("elbowed", a, b));
	});

	it("self-loop RIGHT → TOP leaves right and enters from above", () => {
		const r = R(0, 0);
		const route = selfLoopRoute(r);
		expect(route[0]).toEqual(magnetPoint(r, "RIGHT"));
		expect(route[route.length - 1]).toEqual(magnetPoint(r, "TOP"));
		for (let i = 1; i + 1 < route.length - 1; i++) expect(segmentHitsRect(route[i], route[i + 1], r)).toBe(false);
	});
});

describe("labels", () => {
	it("centers the label box on the arc-length midpoint, inflated by 4", () => {
		const route = [
			{ x: 0, y: 0 },
			{ x: 0, y: 100 },
			{ x: 300, y: 100 },
		];
		expect(labelAnchor(route)).toEqual({ x: 100, y: 100 });
		expect(labelBox(route, 40, 20)).toEqual({ x: 76, y: 86, w: 48, h: 28 });
	});

	it("uses the middle segment when calibration says so", () => {
		const P: RouteParams = { ...ROUTE_PARAMS, labelAt: "middle-segment" };
		const z = [
			{ x: 0, y: 0 },
			{ x: 0, y: 50 },
			{ x: 200, y: 50 },
			{ x: 200, y: 100 },
		];
		expect(labelAnchor(z, P)).toEqual({ x: 100, y: 50 });
		const two = [
			{ x: 0, y: 0 },
			{ x: 0, y: 100 },
			{ x: 300, y: 100 },
		];
		expect(labelAnchor(two, P)).toEqual({ x: 0, y: 50 });
	});
});

describe("crossing tests and the grid index", () => {
	it("segment/rect tests use the interior: grazing a border isn't a hit", () => {
		const r = R(0, 0, 100, 100);
		expect(segmentHitsRect({ x: -10, y: 50 }, { x: 110, y: 50 }, r)).toBe(true);
		expect(segmentHitsRect({ x: -10, y: 0 }, { x: 110, y: 0 }, r)).toBe(false);
		expect(segmentHitsRect({ x: -10, y: -10 }, { x: -1, y: 120 }, r)).toBe(false);
		expect(segmentHitsRect({ x: 50, y: 50 }, { x: 60, y: 60 }, r)).toBe(true);
		// Inflated rects catch near misses.
		expect(segmentHitsRect({ x: -10, y: -3 }, { x: 110, y: -3 }, inflate(r, 6))).toBe(true);
	});

	it("proper crossings only (shared endpoints and touches don't count)", () => {
		expect(segmentsCross({ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }, { x: 10, y: 0 })).toBe(true);
		expect(segmentsCross({ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 10, y: 10 }, { x: 20, y: 0 })).toBe(false);
		expect(segmentsCross({ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 5, y: 0 }, { x: 5, y: 10 })).toBe(false);
	});

	it("the grid index returns the same hits as brute force on random inputs", () => {
		const r = lcg(42);
		for (let round = 0; round < 25; round++) {
			const rects: Array<{ id: string; rect: Rect }> = [];
			const index = new GridIndex<string>(200);
			for (let i = 0; i < 60; i++) {
				const rect = R(r() * 2000 - 500, r() * 2000 - 500, 20 + r() * 300, 20 + r() * 200);
				rects.push({ id: `r${i}`, rect });
				index.insert(rect, `r${i}`);
			}
			for (let k = 0; k < 20; k++) {
				const route: Point[] = [{ x: r() * 2000 - 500, y: r() * 2000 - 500 }];
				for (let s = 0; s < 4; s++) route.push(r() < 0.5 ? { x: r() * 2000 - 500, y: route[route.length - 1].y } : { x: route[route.length - 1].x, y: r() * 2000 - 500 });
				const viaGrid = new Set(polylineRectHits(route, index));
				const brute = new Set(rects.filter((it) => route.some((p, i) => i + 1 < route.length && segmentHitsRect(p, route[i + 1], it.rect))).map((it) => it.id));
				expect([...viaGrid].sort()).toEqual([...brute].sort());
			}
		}
	});

	it("counts crossings with indexed segments of other owners", () => {
		const segs = new GridIndex<{ a: Point; b: Point; owner: string }>(200);
		segs.insert({ x: 0, y: 50, w: 400, h: 0 }, { a: { x: 0, y: 50 }, b: { x: 400, y: 50 }, owner: "e:1" });
		const route = [
			{ x: 100, y: 0 },
			{ x: 100, y: 100 },
			{ x: 300, y: 100 },
			{ x: 300, y: 0 },
		];
		expect(polylineCrossings(route, segs, "e:2")).toBe(2);
		expect(polylineCrossings(route, segs, "e:1")).toBe(0);
	});
});

describe("calibration constants", () => {
	it("live in one exported object (calibration edits only that)", () => {
		expect(Object.keys(ROUTE_PARAMS).sort()).toEqual(["gridCell", "labelAt", "labelInflate", "nodeInflate", "stub", "svgOrigin", "weights"]);
		expect(ROUTE_PARAMS.weights).toEqual({ nodeHit: 1000, sectionHit: 300, labelHit: 400, crossing: 60, bend: 8, lengthDivisor: 50, preference: 2 });
		// A different stub changes the prediction, so the object is really what routes read.
		const P: RouteParams = { ...ROUTE_PARAMS, stub: 50 };
		const route = predictRoute("elbowed", { rect: R(0, 0), magnet: "RIGHT" }, { rect: R(0, 200), magnet: "RIGHT" }, P);
		expect(Math.max(...route.map((p) => p.x))).toBe(150);
	});
});
