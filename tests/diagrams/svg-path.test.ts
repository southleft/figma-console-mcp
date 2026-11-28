/**
 * SVG path parsing for the post-build route check (spec §21.2 svg-path.test.ts).
 * connector-svgs.json holds exports in the format live FigJam produces
 * (calibration #5, live-results.md §5): outlined, filled runs split around the
 * label, with no stroked centerline. FakeFigJam exports the same format.
 */

import { readFileSync } from "fs";
import { join } from "path";
import { connectorRouteFromSvg, extractConnectorPath, parsePathData, svgPointsToDiagram } from "../../src/core/diagrams/svg-path";
import { orientRoute } from "../../src/core/diagrams/pipeline";
import { FakeFigJam, connectorSvg } from "./fake-figjam";

const round = (pts: Array<{ x: number; y: number }>) => pts.map((p) => [Math.round(p.x * 1000) / 1000, Math.round(p.y * 1000) / 1000]);

interface SvgCase {
	name: string;
	svg: string;
	box: [number, number, number, number];
	weight: number;
	color: string;
	expected: Array<[number, number]>;
}
const CASES = (JSON.parse(readFileSync(join(__dirname, "../fixtures/diagrams/connector-svgs.json"), "utf8")) as { cases: SvgCase[] }).cases;

/** Same route either way round (an outline has no direction), within `tol` px per coordinate. */
function sameRoute(got: Array<{ x: number; y: number }> | null, want: Array<[number, number]>, tol = 1): boolean {
	if (!got || got.length !== want.length) return false;
	const close = (pts: Array<{ x: number; y: number }>) => pts.every((p, i) => Math.abs(p.x - want[i][0]) <= tol && Math.abs(p.y - want[i][1]) <= tol);
	return close(got) || close([...got].reverse());
}

describe("parsePathData", () => {
	it("parses M L H V Z, absolute and relative", () => {
		expect(round((parsePathData("M10 20 L30 20 H50 V60 Z") as never[][])[0])).toEqual([
			[10, 20],
			[30, 20],
			[50, 20],
			[50, 60],
			[10, 20],
		]);
		expect(round((parsePathData("m10,20 l20,0 h20 v40 z") as never[][])[0])).toEqual([
			[10, 20],
			[30, 20],
			[50, 20],
			[50, 60],
			[10, 20],
		]);
	});

	it("treats extra M pairs as line-tos and repeats commands implicitly", () => {
		expect(round((parsePathData("M0 0 10 0 10 10") as never[][])[0])).toEqual([
			[0, 0],
			[10, 0],
			[10, 10],
		]);
		expect(round((parsePathData("m0 0 10 0 0 10") as never[][])[0])).toEqual([
			[0, 0],
			[10, 0],
			[10, 10],
		]);
		expect(round((parsePathData("M0 0 L1 1 2 2 3 3") as never[][])[0])).toHaveLength(4);
	});

	it("flattens C, S, Q and T curves through their end points", () => {
		const c = (parsePathData("M0 0 C 0 50 100 50 100 0") as Array<Array<{ x: number; y: number }>>)[0];
		expect(c[0]).toEqual({ x: 0, y: 0 });
		expect(c[c.length - 1]).toEqual({ x: 100, y: 0 });
		expect(Math.max(...c.map((p) => p.y))).toBeCloseTo(37.5, 1);
		const s = (parsePathData("M0 0 C 0 10 10 10 10 0 S 20 -10 20 0") as Array<Array<{ x: number; y: number }>>)[0];
		expect(s[s.length - 1]).toEqual({ x: 20, y: 0 });
		expect(Math.min(...s.map((p) => p.y))).toBeLessThan(0);
		const q = (parsePathData("M0 0 Q 50 50 100 0 T 200 0") as Array<Array<{ x: number; y: number }>>)[0];
		expect(q[q.length - 1]).toEqual({ x: 200, y: 0 });
		expect(Math.min(...q.map((p) => p.y))).toBeLessThan(0);
		const rel = (parsePathData("m0 0 c 0 50 100 50 100 0 s 100 -50 100 0") as Array<Array<{ x: number; y: number }>>)[0];
		expect(rel[rel.length - 1]).toEqual({ x: 200, y: 0 });
	});

	it("splits subpaths and starts a new one after Z", () => {
		const paths = parsePathData("M0 0 L10 0 Z L20 20 M100 100 L110 100") as Array<Array<{ x: number; y: number }>>;
		expect(paths).toHaveLength(3);
		expect(paths[1][0]).toEqual({ x: 0, y: 0 });
		expect(paths[2][0]).toEqual({ x: 100, y: 100 });
	});

	it("returns null for malformed input and never throws", () => {
		for (const bad of ["", "L10 10", "M10", "M10 10 L5", "M 1e999 0 L 0 0", "M0 0 X10 10", "M0 0 Z 5", "<path/>", "M0 0 L" + " 1 2".repeat(25_000)]) {
			expect(() => parsePathData(bad)).not.toThrow();
			expect(parsePathData(bad)).toBeNull();
		}
		expect(parsePathData(undefined as unknown as string)).toBeNull();
	});
});

describe("extractConnectorPath", () => {
	it("still uses a stroked centerline when an export has one, ignoring filled caps and label shapes", () => {
		const svg =
			'<svg width="300" height="120" viewBox="0 0 300 120" fill="none" xmlns="http://www.w3.org/2000/svg">' +
			'<rect x="100" y="40" width="60" height="20" fill="white"/>' +
			'<path d="M10 10 L20 10" stroke="#1E1E1E" fill="none"/>' +
			"<path d='M10 10 V100 H290' stroke=\"#1E1E1E\" stroke-width=\"2\" fill='none'/>" +
			'<path d="M290 100 L280 95 L280 105 Z" fill="#1E1E1E"/>' +
			"</svg>";
		expect(extractConnectorPath(svg)).toEqual([
			{ x: 10, y: 10 },
			{ x: 10, y: 100 },
			{ x: 290, y: 100 },
		]);
	});

	it("removes a non-zero viewBox origin", () => {
		const svg = '<svg viewBox="-5 -10 100 100"><path d="M0 0 L50 0" stroke="#000" fill="none"/></svg>';
		expect(extractConnectorPath(svg)).toEqual([
			{ x: 5, y: 10 },
			{ x: 55, y: 10 },
		]);
	});

	it("reconstructs the live probe's export: filled outlines, round start cap, label gap (live-results.md §5)", () => {
		const live = CASES.find((c) => c.name === "live-probe-labeled-elbowed") as SvgCase;
		// The format the old extractor couldn't read: no path is stroked.
		expect(live.svg).not.toMatch(/stroke=/);
		expect(live.svg).toMatch(/<path d="M2 18\.5C0\.895 18\.5 0 19\.395 0 20\.5/);
		const pts = extractConnectorPath(live.svg, { strokeWeight: 4, strokeHex: "#757575" });
		expect(sameRoute(pts, [[2, 20.5], [265.5, 20.5]], 0.01)).toBe(true);
		// The weight can be estimated from the outlines, and the color filter isn't required.
		expect(sameRoute(extractConnectorPath(live.svg), [[2, 20.5], [265.5, 20.5]], 0.01)).toBe(true);
	});

	it("ignores paths in clip paths and other definitions, which aren't drawn", () => {
		const live = CASES.find((c) => c.name === "live-probe-labeled-elbowed") as SvgCase;
		const clip = '<defs><clipPath id="c0"><path d="M0 0H268V4H0Z" fill="#757575"/><path d="M0 8H268V12H0Z" fill="#757575"/></clipPath></defs>';
		const wrapped = live.svg.replace(/(<svg[^>]*>)/, `$1<g clip-path="url(#c0)">`).replace("</svg>", `</g>${clip}</svg>`);
		expect(sameRoute(extractConnectorPath(wrapped, { strokeWeight: 4, strokeHex: "#757575" }), [[2, 20.5], [265.5, 20.5]], 0.01)).toBe(true);
	});

	it.each(CASES.map((c) => [c.name, c] as const))("maps the recorded-format export %s to its route on the page", (_name, c) => {
		const route = connectorRouteFromSvg(c.svg, { box: { x: c.box[0], y: c.box[1], w: c.box[2], h: c.box[3] }, render: null }, "box", { x: 0, y: 0 }, { strokeWeight: c.weight, strokeHex: c.color });
		expect(sameRoute(route, c.expected)).toBe(true);
	});

	it("returns null when there's no line, the outlines are ambiguous, or the SVG is malformed", () => {
		expect(extractConnectorPath('<svg><path d="M0 0 L10 0" fill="#000"/></svg>')).toBeNull();
		expect(extractConnectorPath("<svg><path d='nonsense' stroke='#000' fill='none'/></svg>")).toBeNull();
		expect(extractConnectorPath("not svg at all")).toBeNull();
		expect(extractConnectorPath("<svg><path d=\"M0 0 L10 0\" stroke=\"#000\" fill=\"none")).toBeNull();
		// Two unrelated runs of the same length: no single chain is clearly the line.
		const two = '<svg width="200" height="200" viewBox="0 0 200 200" fill="none"><path d="M0 0H100V4H0Z" fill="#757575"/><path d="M150 50V150H154V50Z" fill="#757575"/></svg>';
		expect(extractConnectorPath(two, { strokeWeight: 4 })).toBeNull();
		// A rotated (non-axis) outline isn't an elbow run.
		const diagonal = '<svg width="110" height="110" viewBox="0 0 110 110" fill="none"><path d="M0 2.8L2.8 0L110 107.2L107.2 110Z" fill="#757575"/></svg>';
		expect(extractConnectorPath(diagonal, { strokeWeight: 4 })).toBeNull();
	});
});

describe("mapping to diagram space", () => {
	const pts = [
		{ x: 2, y: 2 },
		{ x: 52, y: 2 },
	];
	const bounds = { box: { x: 1002, y: 2002, w: 50, h: 0 }, render: { x: 1000, y: 2000, w: 54, h: 4 } };

	it("uses the render bounds' corner, or solves the offset from the bounding box", () => {
		expect(svgPointsToDiagram(pts, bounds, "render", { x: 1000, y: 2000 })).toEqual([
			{ x: 2, y: 2 },
			{ x: 52, y: 2 },
		]);
		// From the box: the route spans the box exactly, so (2, 2) in the SVG is the box's corner.
		expect(svgPointsToDiagram(pts, bounds, "box", { x: 1000, y: 2000 })).toEqual([
			{ x: 2, y: 2 },
			{ x: 52, y: 2 },
		]);
		// Render bounds are never available on FigJam connectors: the box stands in.
		expect(svgPointsToDiagram(pts, { box: bounds.box, render: null }, "render", { x: 1000, y: 2000 })).toEqual([
			{ x: 2, y: 2 },
			{ x: 52, y: 2 },
		]);
		expect(svgPointsToDiagram(pts, { box: null, render: null }, "render", { x: 0, y: 0 })).toBeNull();
	});

	it("accounts for the SVG overhanging the box (caps and arrowhead), on whichever side it is", () => {
		// The live probe: SVG 268 wide for a 263.5 box; the route starts 2 px in (round cap) and ends 2.5 px short of the edge.
		const route = [
			{ x: 2, y: 20.5 },
			{ x: 265.5, y: 20.5 },
		];
		expect(svgPointsToDiagram(route, { box: { x: 1000, y: 500, w: 263.5, h: 41 }, render: null }, "box", { x: 0, y: 0 }, { w: 268, h: 41 })).toEqual([
			{ x: 1000, y: 520.5 },
			{ x: 1263.5, y: 520.5 },
		]);
		// Mirrored: the arrowhead on the left.
		const mirrored = [
			{ x: 2.5, y: 20.5 },
			{ x: 266, y: 20.5 },
		];
		expect(svgPointsToDiagram(mirrored, { box: { x: 1000, y: 500, w: 263.5, h: 41 }, render: null }, "box", { x: 0, y: 0 }, { w: 268, h: 41 })).toEqual([
			{ x: 1000, y: 520.5 },
			{ x: 1263.5, y: 520.5 },
		]);
	});

	it("refuses an export that can't be aligned with its box", () => {
		const route = [
			{ x: 0, y: 0 },
			{ x: 500, y: 0 },
		];
		expect(svgPointsToDiagram(route, { box: { x: 0, y: 0, w: 100, h: 10 }, render: null }, "box", { x: 0, y: 0 }, { w: 500, h: 10 })).toBeNull();
	});

	it("recovers the drawn route from a FakeFigJam export (outlined, split around its label), start to end", async () => {
		const fake = new FakeFigJam();
		await (fake.api.loadFontAsync as (f: { family: string; style: string }) => Promise<void>)({ family: "Inter", style: "Medium" });
		const a = fake.make("SHAPE_WITH_TEXT", { x: 100, y: 100, w: 120, h: 60 });
		const b = fake.make("SHAPE_WITH_TEXT", { x: 400, y: 300, w: 120, h: 60 });
		const c = fake.make("CONNECTOR");
		c.connectorStart = { endpointNodeId: a.id, magnet: "BOTTOM" };
		c.connectorEnd = { endpointNodeId: b.id, magnet: "TOP" };
		(c.text as { fontName: { family: string; style: string } }).fontName = { family: "Inter", style: "Medium" };
		(c.text as { characters: string }).characters = "yes";
		const svg = await c.exportAsync({ format: "SVG_STRING" });
		expect(svg).not.toMatch(/stroke=/);
		const bb = c.absoluteBoundingBox as { x: number; y: number; width: number; height: number };
		const route = connectorRouteFromSvg(svg, { box: { x: bb.x, y: bb.y, w: bb.width, h: bb.height }, render: null }, "box", { x: 0, y: 0 }, { strokeWeight: c.strokeWeight, strokeHex: "#757575" });
		const real = c.route();
		expect(route).not.toBeNull();
		const oriented = orientRoute(route as Array<{ x: number; y: number }>, a.absRect(), b.absRect());
		expect(round(oriented)).toEqual(round(real));
	});

	it("reconstructs a longer elbow route through every corner", () => {
		const route = [
			{ x: 0, y: 0 },
			{ x: 0, y: 20 },
			{ x: 150, y: 20 },
			{ x: 150, y: 200 },
			{ x: 60, y: 200 },
			{ x: 60, y: 240 },
		];
		const svg = connectorSvg(route, 4, "#1E1E1E", "TRIANGLE_FILLED", { w: 40, h: 19, color: "#B3B3B3" });
		const pts = connectorRouteFromSvg(svg, { box: { x: 0, y: 0, w: 150, h: 240 }, render: null }, "box", { x: 0, y: 0 }, { strokeWeight: 4, strokeHex: "#1E1E1E" });
		expect(sameRoute(pts, route.map((p) => [p.x, p.y] as [number, number]), 0.01)).toBe(true);
	});
});
