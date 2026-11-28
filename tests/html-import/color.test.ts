/**
 * color.ts (html.md §3.1, §10.3): transfer functions, wide-gamut conversion, CIEDE2000 against
 * Sharma, Wu & Dalal (2005) test data, hex rounding.
 */
import {
	deltaE2000,
	deltaESrgb,
	displayP3ToSrgb,
	linearToSrgb,
	oklchToSrgb,
	srgbToDisplayP3,
	srgbToLab,
	srgbToLinear,
	toHex,
} from "../../src/core/html-import/color";

describe("color conversions", () => {
	it("sRGB ↔ linear round-trips across the range, including the linear segment", () => {
		for (const v of [0, 0.001, 0.02, 0.04045, 0.1, 0.5, 0.9, 1]) {
			expect(linearToSrgb(srgbToLinear(v))).toBeCloseTo(v, 6);
		}
		expect(srgbToLinear(0.5)).toBeCloseTo(0.214, 3);
		// Sign-preserving for out-of-gamut values.
		expect(srgbToLinear(-0.5)).toBeCloseTo(-0.214, 3);
	});

	it("display-p3 red is outside sRGB; sRGB colors round-trip through P3", () => {
		const [r, g, b] = displayP3ToSrgb([1, 0, 0]);
		expect(r).toBeCloseTo(1.093, 2);
		expect(g).toBeCloseTo(-0.2267, 2);
		expect(b).toBeCloseTo(-0.1501, 2);
		const back = displayP3ToSrgb(srgbToDisplayP3([0.2, 0.4, 0.6]));
		expect(back[0]).toBeCloseTo(0.2, 6);
		expect(back[1]).toBeCloseTo(0.4, 6);
		expect(back[2]).toBeCloseTo(0.6, 6);
	});

	it("oklch(0.628 0.2577 29.23) is sRGB red within 1/255", () => {
		const [r, g, b] = oklchToSrgb([0.628, 0.2577, 29.23]);
		expect(Math.abs(r - 1)).toBeLessThan(1 / 255);
		expect(Math.abs(g)).toBeLessThan(1 / 255);
		expect(Math.abs(b)).toBeLessThan(1 / 255);
	});

	it("ΔE2000 matches the Sharma, Wu & Dalal 2005 test pairs to 4 decimals", () => {
		const pairs: Array<
			[[number, number, number], [number, number, number], number]
		> = [
			[[50, 2.6772, -79.7751], [50, 0, -82.7485], 2.0425], // #1
			[[50, 3.1571, -77.2803], [50, 0, -82.7485], 2.8615], // #2
			[[50, 2.5, 0], [73, 25, -18], 27.1492], // #17
			[[60.2574, -34.0099, 36.2677], [60.4626, -34.1751, 39.4387], 1.2644], // #25
		];
		for (const [a, b, want] of pairs) {
			expect(deltaE2000(a, b)).toBeCloseTo(want, 4);
			expect(deltaE2000(b, a)).toBeCloseTo(want, 4);
		}
		expect(deltaE2000([50, 10, 10], [50, 10, 10])).toBe(0);
	});

	it("sRGB → Lab (D65) gives the reference values for white and red", () => {
		const white = srgbToLab([1, 1, 1]);
		expect(white[0]).toBeCloseTo(100, 3);
		expect(Math.abs(white[1])).toBeLessThan(0.01);
		const red = srgbToLab([1, 0, 0]);
		expect(red[0]).toBeCloseTo(53.24, 1);
		expect(red[1]).toBeCloseTo(80.09, 1);
		expect(red[2]).toBeCloseTo(67.2, 1);
		expect(deltaESrgb([1, 0, 0], [254 / 255, 0, 0])).toBeLessThan(1);
		expect(deltaESrgb([1, 0, 0], [0, 0, 1])).toBeGreaterThan(50);
	});

	it("toHex rounds to 8 bits and appends alpha only below 1", () => {
		expect(toHex({ r: 1, g: 0, b: 0.5 })).toBe("#ff0080");
		expect(toHex({ r: 0.1, g: 0.2, b: 0.3, a: 1 })).toBe("#1a334d");
		expect(toHex({ r: 0, g: 0, b: 0, a: 0.5 })).toBe("#00000080");
		// 0.999 rounds to 255: treated as opaque.
		expect(toHex({ r: 0, g: 0, b: 0, a: 0.999 })).toBe("#000000");
		expect(toHex({ r: 1.4, g: -0.2, b: Number.NaN })).toBe("#ff0000");
	});
});
