/**
 * Test-only PNG encoder and naive reference decoder (not a test file). The encoder writes every
 * color type and bit depth the streaming decoder supports, with a chosen filter per row; the
 * reference decoder inflates everything at once, builds the full RGBA bitmap and averages blocks
 * the simple way, so the streaming result can be checked against it exactly.
 */
import { deflateSync, inflateSync } from "node:zlib";

export type Pixel = [number, number, number, number];

export interface EncodeOptions {
	width: number;
	height: number;
	/** 0 gray, 2 RGB, 3 palette, 4 gray+alpha, 6 RGBA. */
	colorType: 0 | 2 | 3 | 4 | 6;
	bitDepth?: 1 | 2 | 4 | 8 | 16;
	/** RGBA (0–255) for every pixel; palette images map colors through `palette`. */
	pixel: (x: number, y: number) => Pixel;
	/** Filter type for row y (0–4); default cycles through all five. */
	filter?: (y: number) => number;
	/** Palette images: the colors (RGBA) in index order. */
	palette?: Pixel[];
	/** Gray/RGB: a transparent key color (raw samples). */
	trnsKey?: number[];
	interlace?: boolean;
	/** Split IDAT into chunks of this many bytes. */
	idatChunk?: number;
}

const CRC_TABLE = (() => {
	const t = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		t[n] = c >>> 0;
	}
	return t;
})();

function crc32(bytes: Uint8Array): number {
	let c = 0xffffffff;
	for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] as number) ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
	const out = new Uint8Array(12 + data.length);
	const dv = new DataView(out.buffer);
	dv.setUint32(0, data.length);
	for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
	out.set(data, 8);
	dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
	return out;
}

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	if (pa <= pb && pa <= pc) return a;
	return pb <= pc ? b : c;
}

/** Raw (unfiltered) scanline bytes for row y. */
function rawRow(o: EncodeOptions, y: number): Uint8Array {
	const d = o.bitDepth ?? 8;
	const ch = CHANNELS[o.colorType] as number;
	const stride = Math.ceil((o.width * ch * d) / 8);
	const row = new Uint8Array(stride);
	const max = (1 << Math.min(d, 8)) - 1;
	const put = (x: number, sampleIndex: number, v255: number) => {
		if (d === 16) {
			const v = Math.round((v255 / 255) * 65535);
			const i = (x * ch + sampleIndex) * 2;
			row[i] = v >> 8;
			row[i + 1] = v & 0xff;
		} else if (d === 8) row[x * ch + sampleIndex] = v255;
		else {
			const v = Math.round((v255 / 255) * max);
			const bit = x * d;
			row[bit >> 3] = (row[bit >> 3] as number) | (v << (8 - d - (bit & 7)));
		}
	};
	for (let x = 0; x < o.width; x++) {
		const [r, g, b, a] = o.pixel(x, y);
		if (o.colorType === 3) {
			const idx = (o.palette ?? []).findIndex(
				(p) => p[0] === r && p[1] === g && p[2] === b && p[3] === a,
			);
			const bit = x * d;
			if (d === 8) row[x] = Math.max(0, idx);
			else row[bit >> 3] = (row[bit >> 3] as number) | (Math.max(0, idx) << (8 - d - (bit & 7)));
		} else if (o.colorType === 0) put(x, 0, r);
		else if (o.colorType === 4) {
			put(x, 0, r);
			put(x, 1, a);
		} else if (o.colorType === 2) {
			put(x, 0, r);
			put(x, 1, g);
			put(x, 2, b);
		} else {
			put(x, 0, r);
			put(x, 1, g);
			put(x, 2, b);
			put(x, 3, a);
		}
		void g;
		void b;
	}
	return row;
}

export function encodePng(o: EncodeOptions): Uint8Array {
	const d = o.bitDepth ?? 8;
	const ch = CHANNELS[o.colorType] as number;
	const bpp = Math.max(1, (ch * d) >> 3);
	const stride = Math.ceil((o.width * ch * d) / 8);
	const filtered = new Uint8Array(o.height * (stride + 1));
	let prev: Uint8Array = new Uint8Array(stride);
	for (let y = 0; y < o.height; y++) {
		const raw = rawRow(o, y);
		const f = o.filter ? o.filter(y) : y % 5;
		const out = filtered.subarray(y * (stride + 1), (y + 1) * (stride + 1));
		out[0] = f;
		for (let i = 0; i < stride; i++) {
			const a = i >= bpp ? (raw[i - bpp] as number) : 0;
			const b = prev[i] as number;
			const c = i >= bpp ? (prev[i - bpp] as number) : 0;
			const x = raw[i] as number;
			const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : paeth(a, b, c);
			out[i + 1] = (x - pred) & 0xff;
		}
		prev = raw;
	}
	const ihdr = new Uint8Array(13);
	const dv = new DataView(ihdr.buffer);
	dv.setUint32(0, o.width);
	dv.setUint32(4, o.height);
	ihdr[8] = d;
	ihdr[9] = o.colorType;
	ihdr[12] = o.interlace ? 1 : 0;
	const parts: Uint8Array[] = [
		new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
		chunk("IHDR", ihdr),
	];
	if (o.colorType === 3) {
		const pal = o.palette ?? [];
		parts.push(chunk("PLTE", new Uint8Array(pal.flatMap((p) => [p[0], p[1], p[2]]))));
		if (pal.some((p) => p[3] !== 255)) parts.push(chunk("tRNS", new Uint8Array(pal.map((p) => p[3]))));
	}
	if (o.trnsKey) {
		const t = new Uint8Array(o.trnsKey.length * 2);
		o.trnsKey.forEach((v, i) => {
			t[i * 2] = v >> 8;
			t[i * 2 + 1] = v & 0xff;
		});
		parts.push(chunk("tRNS", t));
	}
	const z = new Uint8Array(deflateSync(filtered));
	const step = o.idatChunk ?? z.length;
	for (let i = 0; i < z.length; i += step) parts.push(chunk("IDAT", z.subarray(i, i + step)));
	parts.push(chunk("IEND", new Uint8Array(0)));
	const total = parts.reduce((s, p) => s + p.length, 0);
	const png = new Uint8Array(total);
	let off = 0;
	for (const p of parts) {
		png.set(p, off);
		off += p.length;
	}
	return png;
}

/** A solid-color RGBA PNG (default filter cycle). */
export function solidPng(width: number, height: number, rgba: Pixel, paint?: (x: number, y: number) => Pixel | null): Uint8Array {
	return encodePng({ width, height, colorType: 6, pixel: (x, y) => paint?.(x, y) ?? rgba });
}

/**
 * Naive reference: inflate all IDAT at once, unfilter the whole image into one buffer, composite
 * on white, then average blocks with the same pixel → block mapping as png.ts.
 */
export function naiveBlocks(png: Uint8Array, cols = 256): { rows: number; rgb: Uint8Array } {
	const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
	let o = 8;
	let width = 0;
	let height = 0;
	let d = 8;
	let ct = 6;
	let palette: Uint8Array | null = null;
	let trns: Uint8Array | null = null;
	const idat: Uint8Array[] = [];
	while (o < png.length) {
		const len = dv.getUint32(o);
		const type = String.fromCharCode(...png.subarray(o + 4, o + 8));
		const data = png.subarray(o + 8, o + 8 + len);
		if (type === "IHDR") {
			width = dv.getUint32(o + 8);
			height = dv.getUint32(o + 12);
			d = data[8] as number;
			ct = data[9] as number;
		} else if (type === "PLTE") palette = data;
		else if (type === "tRNS") trns = data;
		else if (type === "IDAT") idat.push(data);
		o += 12 + len;
	}
	const all = new Uint8Array(inflateSync(Buffer.concat(idat.map((x) => Buffer.from(x)))));
	const ch = CHANNELS[ct] as number;
	const stride = Math.ceil((width * ch * d) / 8);
	const bpp = Math.max(1, (ch * d) >> 3);
	const rgba = new Uint8Array(width * height * 4);
	let prev: Uint8Array = new Uint8Array(stride);
	for (let y = 0; y < height; y++) {
		const f = all[y * (stride + 1)] as number;
		const cur = all.slice(y * (stride + 1) + 1, (y + 1) * (stride + 1));
		for (let i = 0; i < stride; i++) {
			const a = i >= bpp ? (cur[i - bpp] as number) : 0;
			const b = prev[i] as number;
			const c = i >= bpp ? (prev[i - bpp] as number) : 0;
			const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : paeth(a, b, c);
			cur[i] = ((cur[i] as number) + pred) & 0xff;
		}
		for (let x = 0; x < width; x++) {
			let r = 0;
			let g = 0;
			let bl = 0;
			let al = 255;
			const sample = (s: number): number => {
				if (d === 16) return cur[(x * ch + s) * 2] as number;
				if (d === 8) return cur[x * ch + s] as number;
				const bit = (x * ch + s) * d;
				const v = ((cur[bit >> 3] as number) >> (8 - d - (bit & 7))) & ((1 << d) - 1);
				return v;
			};
			const raw16 = (s: number): number =>
				d === 16 ? (((cur[(x * ch + s) * 2] as number) << 8) | (cur[(x * ch + s) * 2 + 1] as number)) : sample(s);
			if (ct === 3) {
				const i = sample(0);
				r = palette?.[i * 3] ?? 0;
				g = palette?.[i * 3 + 1] ?? 0;
				bl = palette?.[i * 3 + 2] ?? 0;
				if (trns && i < trns.length) al = trns[i] as number;
			} else if (ct === 0) {
				const v = sample(0);
				r = g = bl = d < 8 ? Math.round((v * 255) / ((1 << d) - 1)) : v;
				if (trns && raw16(0) === (((trns[0] as number) << 8) | (trns[1] as number))) al = 0;
			} else if (ct === 4) {
				r = g = bl = sample(0);
				al = sample(1);
			} else if (ct === 2) {
				r = sample(0);
				g = sample(1);
				bl = sample(2);
				if (
					trns &&
					raw16(0) === (((trns[0] as number) << 8) | (trns[1] as number)) &&
					raw16(1) === (((trns[2] as number) << 8) | (trns[3] as number)) &&
					raw16(2) === (((trns[4] as number) << 8) | (trns[5] as number))
				)
					al = 0;
			} else {
				r = sample(0);
				g = sample(1);
				bl = sample(2);
				al = sample(3);
			}
			const comp = (v: number) => Math.floor((v * al + 255 * (255 - al) + 127) / 255);
			const p = (y * width + x) * 4;
			rgba[p] = comp(r);
			rgba[p + 1] = comp(g);
			rgba[p + 2] = comp(bl);
			rgba[p + 3] = 255;
		}
		prev = cur;
	}
	const rows = Math.ceil((height * cols) / width);
	const sums = new Float64Array(rows * cols * 4);
	for (let y = 0; y < height; y++) {
		const by0 = Math.min(rows - 1, Math.floor((y * cols) / width));
		const by1 = Math.max(by0 + 1, Math.min(rows, Math.floor(((y + 1) * cols) / width)));
		for (let x = 0; x < width; x++) {
			const bx0 = Math.min(cols - 1, Math.floor((x * cols) / width));
			const bx1 = Math.max(bx0 + 1, Math.min(cols, Math.floor(((x + 1) * cols) / width)));
			const p = (y * width + x) * 4;
			for (let by = by0; by < by1; by++)
				for (let bx = bx0; bx < bx1; bx++) {
					const s = (by * cols + bx) * 4;
					sums[s] = (sums[s] as number) + (rgba[p] as number);
					sums[s + 1] = (sums[s + 1] as number) + (rgba[p + 1] as number);
					sums[s + 2] = (sums[s + 2] as number) + (rgba[p + 2] as number);
					sums[s + 3] = (sums[s + 3] as number) + 1;
				}
		}
	}
	const rgb = new Uint8Array(rows * cols * 3).fill(255);
	for (let i = 0; i < rows * cols; i++) {
		const n = sums[i * 4 + 3] as number;
		if (!n) continue;
		rgb[i * 3] = Math.round((sums[i * 4] as number) / n);
		rgb[i * 3 + 1] = Math.round((sums[i * 4 + 1] as number) / n);
		rgb[i * 3 + 2] = Math.round((sums[i * 4 + 2] as number) / n);
	}
	return { rows, rgb };
}
