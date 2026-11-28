/**
 * Streaming PNG decoder for the fidelity check (spec §12.5): bytes in, per-block RGB averages out.
 *
 * The comparison only needs block averages, so the bitmap is never materialized: IDAT data is
 * inflated with the platform's DecompressionStream("deflate") (a zlib stream; Node ≥ 18 and
 * Workers), rows are unfiltered as they arrive with only the previous row kept, and each row is
 * folded into the block row it belongs to. Memory stays O(width + cols × rows), never
 * width × height × 4, which matters in a 128 MB Worker isolate.
 *
 * A block is width/cols px square, so two images of the same page scaled to different widths
 * land on the same grid: block (r, c) covers the same CSS area in both.
 *
 * Worker-safe: no Node imports; DecompressionStream is read from globalThis with a minimal type
 * because tsconfig.local's lib doesn't declare it.
 */

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

/** Widest image accepted; Figma exports and our screenshots are ≤ 4096 px wide. */
export const PNG_MAX_WIDTH = 16_384;
/** Block rows produced at most (8192 rows × 256 cols × 3 bytes = 6 MB). */
export const PNG_MAX_BLOCK_ROWS = 8_192;

export type PngDecodeReason =
	| "signature"
	| "header"
	| "interlaced"
	| "unsupported"
	| "truncated"
	| "corrupt"
	| "too-large"
	| "no-inflate";

export class PngDecodeError extends Error {
	readonly reason: PngDecodeReason;
	constructor(reason: PngDecodeReason, message: string) {
		super(message);
		this.name = "PngDecodeError";
		this.reason = reason;
	}
}

export interface PngBlocks {
	/** Block columns; a block is width/cols px square. */
	cols: number;
	/** Block rows covering the decoded part of the image. */
	rows: number;
	/** Image size in px. */
	width: number;
	height: number;
	/** Rows actually decoded (≤ height when maxHeight stopped decoding early). */
	decodedHeight: number;
	/** RGB averages, alpha composited on white: rows × cols × 3 bytes. */
	rgb: Uint8Array;
}

export interface DecodePngOptions {
	/** Default 256. */
	cols?: number;
	/** Image rows past this aren't decoded (the comparison covers the top region only). */
	maxHeight?: number;
	/** Tests: the largest buffer this decoder allocated, and the largest inflated chunk received. */
	stats?: { largestAllocation: number; largestChunk: number };
}

interface Header {
	width: number;
	height: number;
	bitDepth: number;
	colorType: number;
	interlace: number;
}

interface ByteReader {
	read(): Promise<{ done: boolean; value?: Uint8Array }>;
	cancel(reason?: unknown): Promise<void>;
}
interface ByteWriter {
	write(chunk: Uint8Array): Promise<void>;
	close(): Promise<void>;
	abort(reason?: unknown): Promise<void>;
}
type DecompressionCtor = new (
	format: "deflate",
) => {
	readable: { getReader(): ByteReader };
	writable: { getWriter(): ByteWriter };
};

function decompressionCtor(): DecompressionCtor | null {
	const g = globalThis as { DecompressionStream?: unknown };
	return typeof g.DecompressionStream === "function"
		? (g.DecompressionStream as DecompressionCtor)
		: null;
}

function u32(b: Uint8Array, o: number): number {
	return (
		(((b[o] as number) << 24) >>> 0) +
		((b[o + 1] as number) << 16) +
		((b[o + 2] as number) << 8) +
		(b[o + 3] as number)
	);
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const DEPTHS: Record<number, number[]> = {
	0: [1, 2, 4, 8, 16],
	2: [8, 16],
	3: [1, 2, 4, 8],
	4: [8, 16],
	6: [8, 16],
};

interface Parsed {
	header: Header;
	palette: Uint8Array | null;
	trns: Uint8Array | null;
	idat: Uint8Array[];
}

/** Chunk walk: IHDR, PLTE, tRNS and IDAT views (no copies). Throws PngDecodeError. */
export function parsePngChunks(bytes: Uint8Array): Parsed {
	if (bytes.length < 8 || SIGNATURE.some((v, i) => bytes[i] !== v))
		throw new PngDecodeError("signature", "Not a PNG image.");
	let header: Header | null = null;
	let palette: Uint8Array | null = null;
	let trns: Uint8Array | null = null;
	const idat: Uint8Array[] = [];
	let o = 8;
	while (o + 8 <= bytes.length) {
		const len = u32(bytes, o);
		const type = String.fromCharCode(
			bytes[o + 4] as number,
			bytes[o + 5] as number,
			bytes[o + 6] as number,
			bytes[o + 7] as number,
		);
		const start = o + 8;
		const end = start + len;
		if (end + 4 > bytes.length)
			throw new PngDecodeError("truncated", "The PNG image is truncated.");
		const data = bytes.subarray(start, end);
		if (type === "IHDR") {
			if (len < 13)
				throw new PngDecodeError("header", "The PNG header is malformed.");
			header = {
				width: u32(data, 0),
				height: u32(data, 4),
				bitDepth: data[8] as number,
				colorType: data[9] as number,
				interlace: data[12] as number,
			};
			if ((data[10] as number) !== 0 || (data[11] as number) !== 0)
				throw new PngDecodeError(
					"unsupported",
					"The PNG uses an unknown compression or filter method.",
				);
		} else if (type === "PLTE") palette = data;
		else if (type === "tRNS") trns = data;
		else if (type === "IDAT") idat.push(data);
		else if (type === "IEND") break;
		o = end + 4;
	}
	if (!header)
		throw new PngDecodeError("header", "The PNG has no header chunk.");
	if (!idat.length)
		throw new PngDecodeError("truncated", "The PNG has no image data.");
	return { header, palette, trns, idat };
}

function paeth(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	if (pa <= pb && pa <= pc) return a;
	return pb <= pc ? b : c;
}

/** Reverses one scanline's filter in place (PNG filter types 0–4). */
export function unfilterRow(
	filter: number,
	cur: Uint8Array,
	prev: Uint8Array,
	bpp: number,
): void {
	const n = cur.length;
	switch (filter) {
		case 0:
			return;
		case 1:
			for (let i = bpp; i < n; i++)
				cur[i] = ((cur[i] as number) + (cur[i - bpp] as number)) & 0xff;
			return;
		case 2:
			for (let i = 0; i < n; i++)
				cur[i] = ((cur[i] as number) + (prev[i] as number)) & 0xff;
			return;
		case 3:
			for (let i = 0; i < n; i++) {
				const left = i >= bpp ? (cur[i - bpp] as number) : 0;
				cur[i] =
					((cur[i] as number) + ((left + (prev[i] as number)) >> 1)) & 0xff;
			}
			return;
		case 4:
			for (let i = 0; i < n; i++) {
				const a = i >= bpp ? (cur[i - bpp] as number) : 0;
				const c = i >= bpp ? (prev[i - bpp] as number) : 0;
				cur[i] = ((cur[i] as number) + paeth(a, prev[i] as number, c)) & 0xff;
			}
			return;
		default:
			throw new PngDecodeError("corrupt", "The PNG has an unknown row filter.");
	}
}

/**
 * Writes one row's composited RGB into `out` (3 bytes per pixel). Sub-byte samples are scaled to
 * 0–255; 16-bit samples use their high byte; tRNS keys and palette alphas are honored.
 */
function rowToRgb(
	row: Uint8Array,
	h: Header,
	palette: Uint8Array | null,
	trns: Uint8Array | null,
	out: Uint8Array,
): void {
	const { width, bitDepth: d, colorType: ct } = h;
	const comp = (c: number, a: number) => (c * a + 255 * (255 - a) + 127) / 255;
	if (ct === 3 || (ct === 0 && d < 8)) {
		const max = (1 << d) - 1;
		const key =
			ct === 0 && trns && trns.length >= 2
				? ((trns[0] as number) << 8) | (trns[1] as number)
				: -1;
		for (let x = 0; x < width; x++) {
			const bit = x * d;
			const v = ((row[bit >> 3] as number) >> (8 - d - (bit & 7))) & max;
			let r: number;
			let g: number;
			let b: number;
			let a = 255;
			if (ct === 3) {
				r = palette?.[v * 3] ?? 0;
				g = palette?.[v * 3 + 1] ?? 0;
				b = palette?.[v * 3 + 2] ?? 0;
				if (trns && v < trns.length) a = trns[v] as number;
			} else {
				r = g = b = Math.round((v * 255) / max);
				if (v === key) a = 0;
			}
			const o = x * 3;
			out[o] = comp(r, a);
			out[o + 1] = comp(g, a);
			out[o + 2] = comp(b, a);
		}
		return;
	}
	const bytesPer = d === 16 ? 2 : 1;
	const ch = CHANNELS[ct] as number;
	const step = ch * bytesPer;
	const sample = (i: number) =>
		d === 16
			? ((row[i] as number) << 8) | (row[i + 1] as number)
			: (row[i] as number);
	const hi = (i: number) => row[i] as number;
	let keyR = -1;
	let keyG = -1;
	let keyB = -1;
	if (trns && ct === 0 && trns.length >= 2)
		keyR = ((trns[0] as number) << 8) | (trns[1] as number);
	if (trns && ct === 2 && trns.length >= 6) {
		keyR = ((trns[0] as number) << 8) | (trns[1] as number);
		keyG = ((trns[2] as number) << 8) | (trns[3] as number);
		keyB = ((trns[4] as number) << 8) | (trns[5] as number);
	}
	for (let x = 0; x < width; x++) {
		const i = x * step;
		let r: number;
		let g: number;
		let b: number;
		let a = 255;
		if (ct === 0) {
			r = g = b = hi(i);
			if (sample(i) === keyR) a = 0;
		} else if (ct === 4) {
			r = g = b = hi(i);
			a = hi(i + bytesPer);
		} else if (ct === 2) {
			r = hi(i);
			g = hi(i + bytesPer);
			b = hi(i + 2 * bytesPer);
			if (
				keyR >= 0 &&
				sample(i) === keyR &&
				sample(i + bytesPer) === keyG &&
				sample(i + 2 * bytesPer) === keyB
			)
				a = 0;
		} else {
			r = hi(i);
			g = hi(i + bytesPer);
			b = hi(i + 2 * bytesPer);
			a = hi(i + 3 * bytesPer);
		}
		const o = x * 3;
		out[o] = comp(r, a);
		out[o + 1] = comp(g, a);
		out[o + 2] = comp(b, a);
	}
}

/**
 * Block index ranges per pixel: pixel x covers block columns [start[x], end[x]). With images
 * narrower than `cols`, one pixel spans several blocks, so no block is left empty.
 */
function spans(
	n: number,
	cols: number,
	limit: number,
): { start: Int32Array; end: Int32Array } {
	const start = new Int32Array(n);
	const end = new Int32Array(n);
	for (let i = 0; i < n; i++) {
		const s = Math.min(limit - 1, Math.floor((i * cols) / n));
		const e = Math.max(
			s + 1,
			Math.min(limit, Math.floor(((i + 1) * cols) / n)),
		);
		start[i] = s;
		end[i] = e;
	}
	return { start, end };
}

export async function decodePngToBlocks(
	bytes: Uint8Array,
	o: DecodePngOptions = {},
): Promise<PngBlocks> {
	const cols = Math.max(1, Math.floor(o.cols ?? 256));
	const { header: h, palette, trns, idat } = parsePngChunks(bytes);
	if (h.interlace !== 0)
		throw new PngDecodeError("interlaced", "Interlaced PNGs aren't compared.");
	if (!(DEPTHS[h.colorType] ?? []).includes(h.bitDepth))
		throw new PngDecodeError(
			"unsupported",
			`PNG color type ${h.colorType} at ${h.bitDepth} bits isn't supported.`,
		);
	if (h.colorType === 3 && !palette)
		throw new PngDecodeError("corrupt", "The PNG palette is missing.");
	if (h.width < 1 || h.height < 1 || h.width > PNG_MAX_WIDTH)
		throw new PngDecodeError("too-large", "The PNG is empty or too wide.");
	const rowsToDecode = Math.min(
		h.height,
		Math.max(1, Math.floor(o.maxHeight ?? h.height)),
	);
	const blockRows = Math.ceil((rowsToDecode * cols) / h.width);
	if (blockRows > PNG_MAX_BLOCK_ROWS)
		throw new PngDecodeError(
			"too-large",
			"The PNG is too tall for its width to compare.",
		);
	const Ctor = decompressionCtor();
	if (!Ctor)
		throw new PngDecodeError(
			"no-inflate",
			"DecompressionStream isn't available in this runtime.",
		);

	const ch = CHANNELS[h.colorType] as number;
	const bitsPerPixel = ch * h.bitDepth;
	const stride = Math.ceil((h.width * bitsPerPixel) / 8);
	const bpp = Math.max(1, bitsPerPixel >> 3);
	const stats = o.stats;
	const note = (n: number) => {
		if (stats && n > stats.largestAllocation) stats.largestAllocation = n;
	};
	let cur = new Uint8Array(stride + 1);
	let prev = new Uint8Array(stride + 1);
	const rgbRow = new Uint8Array(h.width * 3);
	const rgb = new Uint8Array(blockRows * cols * 3).fill(255);
	const colSpan = spans(h.width, cols, cols);
	note(stride + 1);
	note(h.width * 3);
	note(blockRows * cols * 3);
	note(h.width * 8);

	// Open block rows: sums of r, g, b and a pixel count per block column.
	const open = new Map<number, Float64Array>();
	const flush = (br: number) => {
		const acc = open.get(br);
		if (!acc) return;
		open.delete(br);
		for (let c = 0; c < cols; c++) {
			const n = acc[c * 4 + 3] as number;
			if (!n) continue;
			const o3 = (br * cols + c) * 3;
			rgb[o3] = Math.round((acc[c * 4] as number) / n);
			rgb[o3 + 1] = Math.round((acc[c * 4 + 1] as number) / n);
			rgb[o3 + 2] = Math.round((acc[c * 4 + 2] as number) / n);
		}
	};
	let y = 0;
	const foldRow = () => {
		const by0 = Math.min(blockRows - 1, Math.floor((y * cols) / h.width));
		const by1 = Math.max(
			by0 + 1,
			Math.min(blockRows, Math.floor(((y + 1) * cols) / h.width)),
		);
		for (const k of [...open.keys()]) if (k < by0) flush(k);
		rowToRgb(cur.subarray(1), h, palette, trns, rgbRow);
		for (let br = by0; br < by1; br++) {
			let acc = open.get(br);
			if (!acc) {
				acc = new Float64Array(cols * 4);
				note(cols * 32);
				open.set(br, acc);
			}
			for (let x = 0; x < h.width; x++) {
				const r = rgbRow[x * 3] as number;
				const g = rgbRow[x * 3 + 1] as number;
				const b = rgbRow[x * 3 + 2] as number;
				const e = colSpan.end[x] as number;
				for (let c = colSpan.start[x] as number; c < e; c++) {
					acc[c * 4] = (acc[c * 4] as number) + r;
					acc[c * 4 + 1] = (acc[c * 4 + 1] as number) + g;
					acc[c * 4 + 2] = (acc[c * 4 + 2] as number) + b;
					acc[c * 4 + 3] = (acc[c * 4 + 3] as number) + 1;
				}
			}
		}
	};

	const ds = new Ctor("deflate");
	const writer = ds.writable.getWriter();
	const reader = ds.readable.getReader();
	// Writes run alongside the reads: awaiting each write before reading would deadlock once the
	// readable side's queue fills.
	const pump = (async () => {
		for (const chunk of idat) await writer.write(chunk);
		await writer.close();
	})().catch(() => undefined);

	let fill = 0;
	try {
		while (y < rowsToDecode) {
			let next: { done: boolean; value?: Uint8Array };
			try {
				next = await reader.read();
			} catch {
				throw new PngDecodeError("corrupt", "The PNG image data is corrupt.");
			}
			if (next.done) break;
			const chunk = next.value;
			if (!chunk) continue;
			if (stats && chunk.length > stats.largestChunk)
				stats.largestChunk = chunk.length;
			let i = 0;
			while (i < chunk.length && y < rowsToDecode) {
				const take = Math.min(stride + 1 - fill, chunk.length - i);
				cur.set(chunk.subarray(i, i + take), fill);
				fill += take;
				i += take;
				if (fill === stride + 1) {
					unfilterRow(cur[0] as number, cur.subarray(1), prev.subarray(1), bpp);
					foldRow();
					y++;
					fill = 0;
					const t = prev;
					prev = cur;
					cur = t;
				}
			}
		}
	} finally {
		// Also after an early stop at maxHeight: the rest of the stream is never read.
		await reader.cancel().catch(() => undefined);
		await writer.abort().catch(() => undefined);
		await pump;
	}
	if (y < rowsToDecode)
		throw new PngDecodeError("truncated", "The PNG image data ends early.");
	for (const k of [...open.keys()]) flush(k);
	return {
		cols,
		rows: blockRows,
		width: h.width,
		height: h.height,
		decodedHeight: rowsToDecode,
		rgb,
	};
}
