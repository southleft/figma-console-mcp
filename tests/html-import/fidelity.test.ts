/**
 * fidelity.ts (html.md §16 fidelity.test.ts): identical images score 1; a 64 × 64 red square is
 * found by the worst region; different heights compare the rows both cover; block grids scale to
 * frame coordinates.
 */
import { compareBlocks } from "../../src/core/html-import/fidelity";
import { decodePngToBlocks, type PngBlocks } from "../../src/core/html-import/png";
import { solidPng } from "./png-encode";

const WHITE: [number, number, number, number] = [255, 255, 255, 255];
const RED: [number, number, number, number] = [255, 0, 0, 255];

function blocks(rows: number, cols: number, rgb?: (r: number, c: number) => [number, number, number]): PngBlocks {
	const data = new Uint8Array(rows * cols * 3).fill(255);
	if (rgb)
		for (let r = 0; r < rows; r++)
			for (let c = 0; c < cols; c++) data.set(rgb(r, c), (r * cols + c) * 3);
	return { cols, rows, width: cols, height: rows, decodedHeight: rows, rgb: data };
}

describe("compareBlocks", () => {
	it("identical images → similarity 1, no worst regions", async () => {
		const png = solidPng(512, 300, WHITE);
		const a = await decodePngToBlocks(png);
		const b = await decodePngToBlocks(png);
		const r = compareBlocks(a, b, { frameWidth: 1024 });
		expect(r.similarity).toBe(1);
		expect(r.worstRegions).toEqual([]);
		expect(r.comparedRows).toBe(150);
	});

	it("a 64×64 red square difference → the worst region covers it", async () => {
		const a = await decodePngToBlocks(solidPng(512, 512, WHITE));
		const b = await decodePngToBlocks(
			solidPng(512, 512, WHITE, (x, y) =>
				x >= 320 && x < 384 && y >= 64 && y < 128 ? RED : null,
			),
		);
		const r = compareBlocks(a, b, { frameWidth: 512 });
		expect(r.similarity).toBeLessThan(1);
		expect(r.similarity).toBeCloseTo(1 - (32 * 32) / (256 * 256), 4);
		const worst = r.worstRegions[0];
		expect(worst).toBeDefined();
		if (!worst) return;
		expect(worst.mismatch).toBe(1);
		// The square spans exactly one 64-px cell of the 8 × 8 grid.
		expect(worst).toMatchObject({ x: 320, y: 64, width: 64, height: 64 });
		expect(r.worstRegions).toHaveLength(1);
	});

	it("regions scale back to frame coordinates (frame 1440 wide, image 512)", () => {
		const a = blocks(100, 256);
		const b = blocks(100, 256, (r, c) => (r < 13 && c < 32 ? [0, 0, 0] : [255, 255, 255]));
		const r = compareBlocks(a, b, { frameWidth: 1440, frameHeight: 560 });
		expect(r.worstRegions[0]).toMatchObject({ x: 0, y: 0, width: 180 });
		const ys = r.worstRegions.map((w) => w.y + w.height);
		expect(Math.max(...ys)).toBeLessThanOrEqual(560);
	});

	it("different heights compare the common rows only", () => {
		const a = blocks(50, 256);
		const b = blocks(80, 256, (r) => (r >= 50 ? [0, 0, 0] : [255, 255, 255]));
		const r = compareBlocks(a, b, { frameWidth: 256 });
		expect(r.comparedRows).toBe(50);
		expect(r.similarity).toBe(1);
	});

	it("small color noise below the threshold isn't a mismatch; a real color change is", () => {
		const a = blocks(16, 256, () => [100, 100, 100]);
		const noise = blocks(16, 256, () => [115, 110, 92]);
		expect(compareBlocks(a, noise, { frameWidth: 256 }).similarity).toBe(1);
		const changed = blocks(16, 256, () => [140, 100, 100]);
		expect(compareBlocks(a, changed, { frameWidth: 256 }).similarity).toBe(0);
	});

	it("at most five worst regions, highest mismatch first", () => {
		const a = blocks(64, 256);
		const b = blocks(64, 256, (r, c) => ((r + c) % (1 + (c >> 5)) === 0 ? [0, 0, 0] : [255, 255, 255]));
		const r = compareBlocks(a, b, { frameWidth: 256 });
		expect(r.worstRegions.length).toBeLessThanOrEqual(5);
		const m = r.worstRegions.map((w) => w.mismatch);
		expect([...m].sort((p, q) => q - p)).toEqual(m);
	});

	it("different grids are a programming error", () => {
		expect(() => compareBlocks(blocks(1, 256), blocks(1, 128), { frameWidth: 1 })).toThrow();
	});
});
