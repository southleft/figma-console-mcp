/**
 * Fidelity score (spec §12.5): the browser's screenshot of a frame against Figma's export of the
 * built frame, both reduced to block averages by png.ts.
 *
 * A block mismatches when its average colors are more than 32 apart (RGB Euclidean), which
 * ignores anti-aliasing and font-hinting noise but catches a missing background, a wrong color or
 * a shifted element. The score is the share of matching blocks over the rows both images cover;
 * the worst regions are the cells of an 8 × 8 grid with the highest mismatch share, in frame
 * coordinates, so the model can screenshot exactly that area.
 *
 * Pure and Worker-safe.
 */

import type { PngBlocks } from "./png.js";

export const BLOCK_MISMATCH_DISTANCE = 32;
export const REGION_GRID = 8;
export const WORST_REGIONS_MAX = 5;

export interface FidelityRegion {
	x: number;
	y: number;
	width: number;
	height: number;
	/** Share of mismatching blocks in the region, 0–1. */
	mismatch: number;
}

export interface FidelityResult {
	/** 1 − mismatching blocks / compared blocks, 4 decimals. */
	similarity: number;
	worstRegions: FidelityRegion[];
}

export interface CompareOptions {
	/** Frame width in Figma px: a block is frameWidth / cols px square in frame coordinates. */
	frameWidth: number;
	/** Regions are clipped to the frame's height when given. */
	frameHeight?: number;
}

function round(v: number, digits: number): number {
	const f = 10 ** digits;
	return Math.round(v * f) / f;
}

/**
 * Compares the rows both images cover. Throws when the grids differ (different `cols`), which
 * only a programming error can cause.
 */
export function compareBlocks(
	a: PngBlocks,
	b: PngBlocks,
	o: CompareOptions,
): FidelityResult & { comparedRows: number } {
	if (a.cols !== b.cols)
		throw new Error("compareBlocks: both images need the same block grid.");
	const cols = a.cols;
	const rows = Math.min(a.rows, b.rows);
	if (rows <= 0 || cols <= 0)
		return { similarity: 0, worstRegions: [], comparedRows: 0 };
	const limit = BLOCK_MISMATCH_DISTANCE * BLOCK_MISMATCH_DISTANCE;
	const gridCols = Math.min(REGION_GRID, cols);
	const gridRows = Math.min(REGION_GRID, rows);
	const cellMiss = new Float64Array(gridCols * gridRows);
	const cellTotal = new Float64Array(gridCols * gridRows);
	let mismatched = 0;
	for (let r = 0; r < rows; r++) {
		const gy = Math.min(gridRows - 1, Math.floor((r * gridRows) / rows));
		for (let c = 0; c < cols; c++) {
			const i = (r * cols + c) * 3;
			const dr = (a.rgb[i] as number) - (b.rgb[i] as number);
			const dg = (a.rgb[i + 1] as number) - (b.rgb[i + 1] as number);
			const db = (a.rgb[i + 2] as number) - (b.rgb[i + 2] as number);
			const gx = Math.min(gridCols - 1, Math.floor((c * gridCols) / cols));
			const cell = gy * gridCols + gx;
			cellTotal[cell] = (cellTotal[cell] as number) + 1;
			if (dr * dr + dg * dg + db * db > limit) {
				mismatched++;
				cellMiss[cell] = (cellMiss[cell] as number) + 1;
			}
		}
	}
	const pxPerBlock = o.frameWidth / cols;
	const maxY = o.frameHeight ?? Number.POSITIVE_INFINITY;
	const cells: FidelityRegion[] = [];
	for (let gy = 0; gy < gridRows; gy++) {
		const r0 = Math.ceil((gy * rows) / gridRows);
		const r1 = Math.ceil(((gy + 1) * rows) / gridRows);
		for (let gx = 0; gx < gridCols; gx++) {
			const cell = gy * gridCols + gx;
			const total = cellTotal[cell] as number;
			const miss = cellMiss[cell] as number;
			if (!total || !miss) continue;
			const c0 = Math.ceil((gx * cols) / gridCols);
			const c1 = Math.ceil(((gx + 1) * cols) / gridCols);
			const x = Math.round(c0 * pxPerBlock);
			const y = Math.round(r0 * pxPerBlock);
			if (y >= maxY) continue;
			cells.push({
				x,
				y,
				width: Math.max(1, Math.round(c1 * pxPerBlock) - x),
				height: Math.max(1, Math.round(Math.min(r1 * pxPerBlock, maxY)) - y),
				mismatch: round(miss / total, 3),
			});
		}
	}
	cells.sort((p, q) => q.mismatch - p.mismatch || p.y - q.y || p.x - q.x);
	return {
		similarity: round(1 - mismatched / (rows * cols), 4),
		worstRegions: cells.slice(0, WORST_REGIONS_MAX),
		comparedRows: rows,
	};
}
