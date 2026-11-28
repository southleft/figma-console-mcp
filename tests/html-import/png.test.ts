/**
 * png.ts (html.md §16 png.test.ts): the streaming block decoder against a naive full-bitmap
 * decoder, for every color type and all five row filters; interlaced and malformed input; the
 * maxHeight cut; and bounded memory on a 512 × 8192 image.
 */
import {
	decodePngToBlocks,
	PngDecodeError,
	parsePngChunks,
	unfilterRow,
} from "../../src/core/html-import/png";
import { encodePng, naiveBlocks, type Pixel } from "./png-encode";

const pattern = (x: number, y: number): Pixel => [
	(x * 37 + y * 11) & 0xff,
	(x * 5 + y * 71) & 0xff,
	(x * 13 ^ y * 3) & 0xff,
	255,
];

async function expectMatchesNaive(png: Uint8Array, cols = 256): Promise<void> {
	const got = await decodePngToBlocks(png, { cols });
	const want = naiveBlocks(png, cols);
	expect(got.rows).toBe(want.rows);
	expect(Buffer.from(got.rgb).equals(Buffer.from(want.rgb))).toBe(true);
}

describe("decodePngToBlocks matches a naive decoder", () => {
	it("RGB 8-bit with all five filter types (one per row, cycling)", async () => {
		await expectMatchesNaive(
			encodePng({ width: 300, height: 41, colorType: 2, pixel: pattern }),
		);
	});

	it("RGBA 8-bit, alpha composited on white, IDAT split into small chunks", async () => {
		const png = encodePng({
			width: 257,
			height: 30,
			colorType: 6,
			pixel: (x, y) => [x & 0xff, y * 8, 200, (x * 3 + y) & 0xff],
			idatChunk: 97,
		});
		await expectMatchesNaive(png);
		const blocks = await decodePngToBlocks(
			encodePng({ width: 256, height: 1, colorType: 6, pixel: () => [0, 0, 0, 0] }),
		);
		// Fully transparent black is white once composited.
		expect([...blocks.rgb.subarray(0, 3)]).toEqual([255, 255, 255]);
	});

	it("gray 8-bit and gray+alpha", async () => {
		await expectMatchesNaive(
			encodePng({ width: 260, height: 20, colorType: 0, pixel: pattern }),
		);
		await expectMatchesNaive(
			encodePng({
				width: 260,
				height: 20,
				colorType: 4,
				pixel: (x, y) => [(x + y) & 0xff, 0, 0, (x * 7) & 0xff],
			}),
		);
	});

	it("palette 8-bit with tRNS alphas, and palette 4/2/1-bit", async () => {
		const palette: Pixel[] = [
			[255, 0, 0, 255],
			[0, 128, 0, 128],
			[0, 0, 255, 255],
			[20, 30, 40, 0],
		];
		for (const bitDepth of [8, 4, 2] as const)
			await expectMatchesNaive(
				encodePng({
					width: 270,
					height: 18,
					colorType: 3,
					bitDepth,
					palette,
					pixel: (x, y) => palette[(x + y) % 4] as Pixel,
				}),
			);
		const two: Pixel[] = [
			[0, 0, 0, 255],
			[255, 255, 255, 255],
		];
		await expectMatchesNaive(
			encodePng({
				width: 300,
				height: 9,
				colorType: 3,
				bitDepth: 1,
				palette: two,
				pixel: (x) => two[x % 2] as Pixel,
			}),
		);
	});

	it("16-bit RGBA and RGB with a tRNS key color", async () => {
		await expectMatchesNaive(
			encodePng({ width: 256, height: 12, colorType: 6, bitDepth: 16, pixel: pattern }),
		);
		await expectMatchesNaive(
			encodePng({
				width: 256,
				height: 12,
				colorType: 2,
				pixel: (x) => (x % 3 === 0 ? [10, 20, 30, 255] : [200, 100, 50, 255]),
				trnsKey: [10, 20, 30],
			}),
		);
	});

	it("images narrower than the grid still fill every block", async () => {
		const png = encodePng({ width: 40, height: 10, colorType: 2, pixel: pattern });
		await expectMatchesNaive(png);
		const got = await decodePngToBlocks(png);
		expect(got.rows).toBe(64);
	});

	it("reports the block grid and decoded size", async () => {
		const got = await decodePngToBlocks(
			encodePng({ width: 512, height: 100, colorType: 2, pixel: pattern }),
		);
		expect({ cols: got.cols, rows: got.rows, width: got.width, height: got.height }).toEqual({
			cols: 256,
			rows: 50,
			width: 512,
			height: 100,
		});
	});
});

describe("input the comparison can't use", () => {
	it("interlaced → PngDecodeError('interlaced') (the pipeline reports FIDELITY_SKIPPED)", async () => {
		const png = encodePng({
			width: 10,
			height: 10,
			colorType: 2,
			pixel: pattern,
			interlace: true,
		});
		await expect(decodePngToBlocks(png)).rejects.toMatchObject({
			name: "PngDecodeError",
			reason: "interlaced",
		});
	});

	it("not a PNG, truncated, missing image data, corrupt deflate", async () => {
		await expect(decodePngToBlocks(new Uint8Array([1, 2, 3]))).rejects.toMatchObject({
			reason: "signature",
		});
		const good = encodePng({ width: 300, height: 40, colorType: 2, pixel: pattern });
		await expect(decodePngToBlocks(good.subarray(0, 60))).rejects.toBeInstanceOf(
			PngDecodeError,
		);
		const noIdat = good.slice(0, 33);
		await expect(decodePngToBlocks(noIdat)).rejects.toMatchObject({ reason: "truncated" });
		const corrupt = good.slice();
		const idat = parsePngChunks(corrupt).idat[0] as Uint8Array;
		for (let i = 2; i < idat.length - 4; i++) idat[i] = 0xff;
		await expect(decodePngToBlocks(corrupt)).rejects.toBeInstanceOf(PngDecodeError);
	});

	it("unsupported depth for a color type", async () => {
		const png = encodePng({ width: 4, height: 4, colorType: 2, pixel: pattern });
		png[24] = 4; // IHDR bit depth: RGB at 4 bits doesn't exist.
		await expect(decodePngToBlocks(png)).rejects.toMatchObject({ reason: "unsupported" });
	});

	it("an unknown row filter is corrupt", () => {
		expect(() =>
			unfilterRow(9, new Uint8Array(4), new Uint8Array(4), 1),
		).toThrow(PngDecodeError);
	});
});

describe("streaming and memory", () => {
	it("maxHeight stops decoding early and covers only the top rows", async () => {
		const png = encodePng({
			width: 512,
			height: 400,
			colorType: 2,
			pixel: (_x, y) => (y < 100 ? [255, 0, 0, 255] : [0, 0, 255, 255]),
		});
		const got = await decodePngToBlocks(png, { maxHeight: 100 });
		expect(got.decodedHeight).toBe(100);
		expect(got.rows).toBe(50);
		expect([...got.rgb.subarray(0, 3)]).toEqual([255, 0, 0]);
		expect([...got.rgb.subarray(got.rgb.length - 3)]).toEqual([255, 0, 0]);
	});

	it("a 512 × 8192 PNG never allocates (or receives) a full RGBA buffer", async () => {
		const png = encodePng({
			width: 512,
			height: 8192,
			colorType: 6,
			pixel: (x, y) => [(x + y) & 0xff, y & 0xff, x & 0xff, 255],
			filter: () => 1,
		});
		const stats = { largestAllocation: 0, largestChunk: 0 };
		const t0 = Date.now();
		const got = await decodePngToBlocks(png, { stats });
		const full = 512 * 8192 * 4;
		expect(got.rows).toBe(4096);
		expect(stats.largestAllocation).toBeLessThan(full / 4);
		expect(stats.largestChunk).toBeLessThan(full / 4);
		expect(stats.largestChunk).toBeGreaterThan(0);
		expect(Date.now() - t0).toBeLessThan(10_000);
	}, 30_000);
});
