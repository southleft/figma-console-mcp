/**
 * images.ts (html.md §6.5, §16 images.test.ts): sniffing, transcoding, caps, dedupe across
 * viewports, SVG images to vectors, rasters, and releasing the bytes after upload.
 */
import { computeStats } from "../../src/core/html-import/frame-spec";
import {
	ImagePipeline,
	needsTranscode,
	sniffImage,
} from "../../src/core/html-import/images";
import { LIMITS } from "../../src/core/html-import/limits";
import type {
	CaptureSession,
	FrameSpec,
	FrameSpecRoot,
	ImageRequest,
	RasterRequest,
	SvgImageRequest,
	SvgSpec,
} from "../../src/core/html-import/types";
import { WarningCollector } from "../../src/core/html-import/warnings";
import { sourceArgs, sourceName } from "./fake-session";

function png(w: number, h: number, salt = 0): Uint8Array {
	const b = new Uint8Array(33 + salt);
	b.set([
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48,
		0x44, 0x52,
	]);
	const dv = new DataView(b.buffer);
	dv.setUint32(16, w);
	dv.setUint32(20, h);
	for (let i = 0; i < salt; i++) b[33 + i] = i & 0xff;
	return b;
}

function jpeg(
	w: number,
	h: number,
	o: { components?: number; adobe?: number } = {},
): Uint8Array {
	const parts: number[] = [
		0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0,
		1, 0, 0,
	];
	if (o.adobe !== undefined)
		parts.push(
			0xff,
			0xee,
			0,
			14,
			0x41,
			0x64,
			0x6f,
			0x62,
			0x65,
			0,
			100,
			0,
			0,
			0,
			0,
			o.adobe,
		);
	const c = o.components ?? 3;
	parts.push(
		0xff,
		0xc0,
		0,
		8 + 3 * c,
		8,
		(h >> 8) & 0xff,
		h & 0xff,
		(w >> 8) & 0xff,
		w & 0xff,
		c,
	);
	for (let i = 0; i < c; i++) parts.push(i + 1, 0x11, 0);
	parts.push(0xff, 0xd9);
	return new Uint8Array(parts);
}

const ascii = (s: string) => new TextEncoder().encode(s);

describe("sniffImage / needsTranscode", () => {
	it("recognizes formats by magic bytes and reads header dimensions", () => {
		expect(sniffImage(png(640, 480))).toEqual({
			type: "png",
			width: 640,
			height: 480,
		});
		expect(sniffImage(jpeg(300, 200))).toMatchObject({
			type: "jpeg",
			width: 300,
			height: 200,
			cmyk: false,
		});
		const gif = new Uint8Array([
			0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x20, 0x01, 0x10, 0x00,
		]);
		expect(sniffImage(gif)).toEqual({ type: "gif", width: 288, height: 16 });
		expect(sniffImage(ascii("RIFF\0\0\0\0WEBPVP8 ")).type).toBe("webp");
		expect(sniffImage(ascii("\0\0\0\x1cftypavif\0\0")).type).toBe("avif");
		expect(sniffImage(ascii("\0\0\0\x1cftypheic\0\0")).type).toBe("heic");
		expect(
			sniffImage(
				ascii('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'),
			).type,
		).toBe("svg");
		expect(sniffImage(ascii("  <svg viewBox='0 0 1 1'/>")).type).toBe("svg");
		expect(sniffImage(ascii("BM....")).type).toBe("bmp");
		expect(sniffImage(ascii("hello")).type).toBe("unknown");
	});

	it("CMYK JPEGs (4 components, Adobe transform 0 or 2) are transcoded; YCbCr isn't", () => {
		expect(sniffImage(jpeg(10, 10, { components: 4 })).cmyk).toBe(true);
		expect(
			needsTranscode(sniffImage(jpeg(10, 10, { components: 4 })), 4096),
		).toBe(true);
		expect(needsTranscode(sniffImage(jpeg(10, 10, { adobe: 0 })), 4096)).toBe(
			true,
		);
		expect(needsTranscode(sniffImage(jpeg(10, 10, { adobe: 2 })), 4096)).toBe(
			true,
		);
		expect(needsTranscode(sniffImage(jpeg(10, 10, { adobe: 1 })), 4096)).toBe(
			false,
		);
		expect(needsTranscode(sniffImage(jpeg(10, 10)), 4096)).toBe(false);
	});

	it("WebP and anything over 4096 px are transcoded; PNG/GIF within limits aren't", () => {
		expect(needsTranscode({ type: "webp" }, 4096)).toBe(true);
		expect(needsTranscode(sniffImage(png(5000, 10)), 4096)).toBe(true);
		expect(needsTranscode(sniffImage(png(4096, 4096)), 4096)).toBe(false);
		expect(needsTranscode({ type: "gif", width: 10, height: 10 }, 4096)).toBe(
			false,
		);
	});
});

// biome-ignore lint/suspicious/noExplicitAny: fake session replies are untyped.
type Any = any;

class ImageSession {
	readonly resources = new Map<string, Uint8Array>();
	readonly transcodes: Array<{
		mime: string;
		maxDim: number;
		w?: number;
		h?: number;
	}> = [];
	readonly screenshots: Array<{ clip: Any; scale: number }> = [];
	readonly svgTexts: string[] = [];
	svgReply: string | null =
		'<svg width="24" height="24"><path d="M0 0"/></svg>';
	transcodeFails = false;
	readonly browserVersion = "Chrome/158";
	async getResource(url: string) {
		const b = this.resources.get(url);
		if (url.startsWith("data:")) {
			const comma = url.indexOf(",");
			return {
				bytes: new Uint8Array(Buffer.from(url.slice(comma + 1), "base64")),
				mimeType: "image/png",
			};
		}
		return b ? { bytes: b, mimeType: "application/octet-stream" } : null;
	}
	async screenshot(clip: Any, scale: number) {
		this.screenshots.push({ clip, scale });
		return png(
			Math.round(clip.width * scale),
			Math.round(clip.height * scale),
			this.screenshots.length,
		);
	}
	async evaluateInUtility(expression: string) {
		const a = sourceArgs(expression);
		this.transcodes.push({ mime: a.mime, maxDim: a.maxDim, w: a.w, h: a.h });
		if (this.transcodeFails) throw new Error("decode failed");
		return {
			b64: Buffer.from(
				png(Math.min(a.maxDim, 5000), 100, this.transcodes.length),
			).toString("base64"),
			w: Math.min(a.maxDim, 5000),
			h: 100,
			downscaled: true,
		};
	}
	async evaluate(expression: string) {
		expect(sourceName(expression)).toBe("svgTextMain");
		this.svgTexts.push(sourceArgs(expression).text);
		return this.svgReply;
	}
	asSession(): CaptureSession {
		return this as unknown as CaptureSession;
	}
}

function frameWith(
	children: FrameSpec["children"],
	frameIndex = 0,
): FrameSpecRoot {
	const root: FrameSpec = {
		type: "FRAME",
		id: `f${frameIndex}:n0`,
		name: "r",
		tag: "html",
		box: { x: 0, y: 0, w: 100, h: 100 },
		flow: "in",
		fills: [],
		clips: true,
		padding: { top: 0, right: 0, bottom: 0, left: 0 },
		children,
		isRoot: true,
	};
	return {
		frameIndex,
		name: "x",
		viewport: {
			width: 100,
			height: 100,
			name: "100",
			deviceScaleFactor: 1,
			mobile: false,
		},
		root,
		svgs: [],
		zOrder: "chrome",
		layoutFallbacks: {},
		stats: computeStats(root),
		truncated: false,
	};
}

const req = (
	key: string,
	url: string,
	over: Partial<ImageRequest> = {},
): ImageRequest => ({ key, url, kind: "img", nodes: [`f0:${key}`], ...over });

function pipeline(
	over: Partial<ConstructorParameters<typeof ImagePipeline>[0]> = {},
) {
	const uploads: Array<Array<{ id: string; b64: string }>> = [];
	const warnings = new WarningCollector();
	let n = 0;
	const p = new ImagePipeline({
		limits: LIMITS.local,
		warnings,
		dryRun: false,
		mode: "embed",
		upload: async (items) => {
			uploads.push(items);
			const hashes: Record<string, string> = {};
			for (const it of items) hashes[it.id] = `hash-${++n}`;
			return { hashes, failed: [] };
		},
		...over,
	});
	return { p, uploads, warnings };
}

async function runVp(
	p: ImagePipeline,
	s: ImageSession,
	o: {
		images?: ImageRequest[];
		rasters?: RasterRequest[];
		svgs?: SvgImageRequest[];
		frames?: FrameSpecRoot[];
	},
) {
	await p.processViewport({
		session: s.asSession(),
		frames: o.frames ?? [],
		imageRequests: o.images ?? [],
		rasterRequests: o.rasters ?? [],
		svgImageRequests: o.svgs ?? [],
		signal: new AbortController().signal,
	});
}

describe("ImagePipeline", () => {
	it("uploads PNG/JPEG as is and dedupes identical bytes, also across viewports (no re-upload)", async () => {
		const s = new ImageSession();
		s.resources.set("https://a.test/1.png", png(10, 20));
		s.resources.set("https://a.test/copy.png", png(10, 20));
		s.resources.set("https://a.test/2.jpg", jpeg(30, 40));
		const { p, uploads } = pipeline();
		await runVp(p, s, {
			images: [
				req("v0:0", "https://a.test/1.png"),
				req("v0:1", "https://a.test/copy.png"),
				req("v0:2", "https://a.test/2.jpg"),
			],
		});
		expect(uploads).toHaveLength(1);
		expect(uploads[0]).toHaveLength(2);
		expect(p.lookup("v0:0")).toEqual(p.lookup("v0:1"));
		expect(p.lookup("v0:2")).toEqual({
			hash: expect.any(String),
			width: 30,
			height: 40,
		});
		await runVp(p, s, { images: [req("v1:0", "https://a.test/1.png")] });
		expect(uploads).toHaveLength(1);
		expect(p.lookup("v1:0")).toEqual(p.lookup("v0:0"));
		expect(s.transcodes).toEqual([]);
	});

	it("transcodes WebP, CMYK JPEG and > 4096 px images in the utility page", async () => {
		const s = new ImageSession();
		s.resources.set("https://a.test/a.webp", ascii("RIFF\0\0\0\0WEBPVP8 data"));
		s.resources.set("https://a.test/cmyk.jpg", jpeg(10, 10, { components: 4 }));
		s.resources.set("https://a.test/huge.png", png(6000, 100));
		const { p, warnings } = pipeline();
		await runVp(p, s, {
			images: [
				req("v0:0", "https://a.test/a.webp", { natural: [64, 32] }),
				req("v0:1", "https://a.test/cmyk.jpg"),
				req("v0:2", "https://a.test/huge.png"),
			],
		});
		expect(s.transcodes.map((t) => t.mime)).toEqual([
			"image/webp",
			"image/jpeg",
			"image/png",
		]);
		expect(s.transcodes.every((t) => t.maxDim === 4096)).toBe(true);
		// Natural size stays the CSS intrinsic size (fit math), not the transcoded one.
		expect(p.lookup("v0:0")).toMatchObject({ width: 64, height: 32 });
		expect(p.lookup("v0:2")).toMatchObject({ width: 6000, height: 100 });
		expect(warnings.has("IMAGE_DOWNSCALED")).toBe(true);
	});

	it("per-image, total and count caps become placeholders with warnings", async () => {
		const s = new ImageSession();
		s.resources.set(
			"https://a.test/big.png",
			new Uint8Array(LIMITS.local.imageMaxBytes + 1).fill(1),
		);
		const small = { ...LIMITS.local, imageMaxCount: 2, imageTotalMaxBytes: 60 };
		const { p, warnings } = pipeline({ limits: small });
		for (let i = 0; i < 4; i++)
			s.resources.set(`https://a.test/${i}.png`, png(1, 1, i));
		await runVp(p, s, {
			images: [
				req("v0:big", "https://a.test/big.png"),
				req("v0:0", "https://a.test/0.png"),
				req("v0:1", "https://a.test/1.png"),
				req("v0:2", "https://a.test/2.png"),
				req("v0:404", "https://a.test/missing.png"),
			],
		});
		expect(p.lookup("v0:big")).toBeNull();
		expect(p.lookup("v0:0")).not.toBeNull();
		expect(p.lookup("v0:1")).toBeNull(); // 33 + 34 bytes > 60 total
		expect(p.lookup("v0:404")).toBeNull();
		const examples = (
			warnings.list().find((w) => w.code === "IMAGE_SKIPPED")?.examples ?? []
		).join(" ");
		expect(examples).toContain("size");
		expect(examples).toContain("total");
		expect(examples).toContain("fetch");
		const tight = pipeline({ limits: { ...LIMITS.local, imageMaxCount: 1 } });
		await runVp(tight.p, s, {
			images: [
				req("v0:0", "https://a.test/0.png"),
				req("v0:1", "https://a.test/1.png"),
			],
		});
		expect(tight.p.lookup("v0:1")).toBeNull();
		expect(tight.warnings.list()[0]?.examples).toEqual(["count"]);
	});

	it("decodes data: URLs through the session", async () => {
		const s = new ImageSession();
		const { p } = pipeline();
		const url = `data:image/png;base64,${Buffer.from(png(5, 6)).toString("base64")}`;
		await runVp(p, s, { images: [req("v0:0", "inline", { dataUrl: url })] });
		expect(p.lookup("v0:0")).toMatchObject({ width: 5, height: 6 });
	});

	it("releaseAfterUpload drops every byte; only hashes remain", async () => {
		const s = new ImageSession();
		s.resources.set("https://a.test/1.png", png(10, 20, 500));
		let retainedDuringUpload = -1;
		const holder: { p?: ImagePipeline } = {};
		const { p } = pipeline({
			upload: async (items) => {
				retainedDuringUpload = holder.p?.retainedBytes ?? -1;
				return {
					hashes: Object.fromEntries(items.map((i) => [i.id, "h"])),
					failed: [],
				};
			},
		});
		holder.p = p;
		await runVp(p, s, { images: [req("v0:0", "https://a.test/1.png")] });
		expect(retainedDuringUpload).toBeGreaterThan(500);
		expect(p.retainedBytes).toBe(0);
		expect(p.lookup("v0:0")).toEqual({ hash: "h", width: 10, height: 20 });
		expect(Object.keys(p as unknown as Record<string, unknown>)).not.toContain(
			"bytes",
		);
	});

	it("a Figma createImage failure becomes a placeholder with IMAGE_SKIPPED:figma", async () => {
		const s = new ImageSession();
		s.resources.set("https://a.test/1.png", png(10, 20));
		const { p, warnings } = pipeline({
			upload: async () => ({
				hashes: {},
				failed: [{ id: "x", error: "unsupported" }],
			}),
		});
		await runVp(p, s, { images: [req("v0:0", "https://a.test/1.png")] });
		expect(p.lookup("v0:0")).toBeNull();
		expect(warnings.list()[0]?.examples).toEqual(["figma"]);
	});

	it("screenshots rasters on the current layout, at their scale whatever the device pixel ratio", async () => {
		const s = new ImageSession();
		const { p } = pipeline();
		const raster = (key: string): RasterRequest => ({
			key,
			rect: { x: 10, y: 20, width: 30, height: 40 },
			scale: 2,
			reason: "canvas",
			nodeId: "f0:n5",
		});
		await runVp(p, s, { rasters: [raster("v0:raster:f0:n5")] });
		expect(s.screenshots).toEqual([
			{ clip: { x: 10, y: 20, width: 30, height: 40 }, scale: 2 },
		]);
		expect(p.lookup("v0:raster:f0:n5")).toMatchObject({
			width: 30,
			height: 40,
		});
		// Chrome multiplies the clip scale by the DPR: at DPR 2 a scale-2 raster asks for 1.
		await p.processViewport({
			session: s.asSession(),
			frames: [],
			imageRequests: [],
			rasterRequests: [raster("v1:raster:f1:n5")],
			svgImageRequests: [],
			deviceScaleFactor: 2,
			signal: new AbortController().signal,
		});
		expect(s.screenshots[1]?.scale).toBe(1);
	});

	it("<img src=*.svg> becomes vector markup in its frame; its raster fallback isn't fetched", async () => {
		const s = new ImageSession();
		s.resources.set(
			"https://a.test/logo.svg",
			ascii('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>'),
		);
		const svgNode: SvgSpec = {
			type: "SVG",
			id: "f0:n3",
			name: "Logo",
			tag: "img",
			box: { x: 0, y: 0, w: 24, h: 24 },
			flow: "in",
			svg: -1,
			svgRequest: "v0:4~svg",
			fallbackImage: "v0:4",
		};
		const frame = frameWith([svgNode]);
		const { p, uploads } = pipeline();
		await runVp(p, s, {
			frames: [frame],
			svgs: [
				{
					key: "v0:4~svg",
					url: "https://a.test/logo.svg",
					width: 24,
					height: 24,
					nodeId: "f0:n3",
					fallbackImage: "v0:4",
				},
			],
			images: [
				req("v0:4", "https://a.test/logo.svg", {
					kind: "svg-img",
					nodes: ["f0:n3"],
				}),
			],
		});
		expect(svgNode.svg).toBe(0);
		expect(svgNode.svgRequest).toBeUndefined();
		expect(frame.svgs).toEqual([
			'<svg width="24" height="24"><path d="M0 0"/></svg>',
		]);
		expect(s.svgTexts[0]).toContain("viewBox");
		expect(uploads).toEqual([]);
	});

	it("an SVG image that can't be parsed falls back to its transcoded raster", async () => {
		const s = new ImageSession();
		s.svgReply = null;
		s.resources.set("https://a.test/logo.svg", ascii("<svg"));
		const svgNode: SvgSpec = {
			type: "SVG",
			id: "f0:n3",
			name: "Logo",
			tag: "img",
			box: { x: 0, y: 0, w: 24, h: 24 },
			flow: "in",
			svg: -1,
			svgRequest: "v0:4~svg",
			fallbackImage: "v0:4",
		};
		const frame = frameWith([svgNode]);
		const { p } = pipeline();
		await runVp(p, s, {
			frames: [frame],
			svgs: [
				{
					key: "v0:4~svg",
					url: "https://a.test/logo.svg",
					width: 24,
					height: 24,
					nodeId: "f0:n3",
					fallbackImage: "v0:4",
				},
			],
			images: [
				req("v0:4", "https://a.test/logo.svg", {
					kind: "svg-img",
					nodes: ["f0:n3"],
					natural: [24, 24],
				}),
			],
		});
		expect((svgNode as unknown as { type: string; image: string }).type).toBe(
			"IMAGE",
		);
		expect((svgNode as unknown as { image: string }).image).toBe("v0:4");
		expect(s.transcodes[0]).toMatchObject({
			mime: "image/svg+xml",
			w: 24,
			h: 24,
		});
		expect(p.lookup("v0:4")).not.toBeNull();
	});

	it("dryRun fetches nothing; placeholder mode resolves every key to a placeholder", async () => {
		const s = new ImageSession();
		s.resources.set("https://a.test/1.png", png(1, 1));
		const dry = pipeline({ dryRun: true });
		await runVp(dry.p, s, {
			images: [req("v0:0", "https://a.test/1.png")],
			rasters: [
				{
					key: "r",
					rect: { x: 0, y: 0, width: 1, height: 1 },
					scale: 1,
					reason: "x",
					nodeId: "f0:n1",
				},
			],
		});
		expect(dry.p.lookup("v0:0")).toBeUndefined();
		expect(s.screenshots).toEqual([]);
		const ph = pipeline({ mode: "placeholder" });
		await runVp(ph.p, s, { images: [req("v0:0", "https://a.test/1.png")] });
		expect(ph.p.lookup("v0:0")).toBeNull();
		expect(ph.uploads).toEqual([]);
	});

	it("an image larger than a batch travels in parts, every message under the batch size (Cloud)", async () => {
		const s = new ImageSession();
		const limits = LIMITS.cloud;
		const big = png(2400, 1600, 2 * 1024 * 1024);
		s.resources.set("https://a.test/hero.png", big);
		s.resources.set("https://a.test/small.png", png(10, 10, 5));
		const uploads: Array<Array<{ id: string; b64: string; part?: { i: number; n: number } }>> = [];
		const parts = new Map<string, string[]>();
		const p = new ImagePipeline({
			limits,
			warnings: new WarningCollector(),
			dryRun: false,
			mode: "embed",
			// Like IMAGES_SCRIPT: a part is held until its image's last part arrives.
			upload: async (items) => {
				uploads.push(items);
				const hashes: Record<string, string> = {};
				for (const it of items) {
					if (!it.part) {
						hashes[it.id] = `h:${it.id}`;
						continue;
					}
					const got = parts.get(it.id) ?? [];
					got[it.part.i] = it.b64;
					parts.set(it.id, got);
					if (got.filter((x) => typeof x === "string").length === it.part.n) {
						expect(Buffer.from(got.join(""), "base64").equals(Buffer.from(big))).toBe(true);
						hashes[it.id] = `h:${it.id}`;
					}
				}
				return { hashes, failed: [] };
			},
		});
		await runVp(p, s, {
			images: [req("v0:0", "https://a.test/hero.png"), req("v0:1", "https://a.test/small.png")],
		});
		const maxB64 = Math.ceil((limits.imageBatchMaxBytes * 4) / 3);
		for (const batch of uploads) {
			const chars = batch.reduce((n, it) => n + it.b64.length, 0);
			expect(chars).toBeLessThanOrEqual(maxB64);
		}
		expect(uploads.filter((b) => b[0]?.part).length).toBeGreaterThan(3);
		expect(p.lookup("v0:0")?.hash).toMatch(/^h:/);
		expect(p.lookup("v0:1")?.hash).toMatch(/^h:/);
	});

	it("reference-screenshot tiles have their own budget and never turn page images into placeholders", async () => {
		const s = new ImageSession();
		const limits = { ...LIMITS.cloud, imageTotalMaxBytes: 700, referenceTotalMaxBytes: 150 };
		for (let i = 0; i < 5; i++) s.resources.set(`https://a.test/${i}.png`, png(10, 10, 100 + i));
		const warnings = new WarningCollector();
		const { p } = pipeline({ limits, warnings });
		const tile = (frame: string, i: number, h: number): RasterRequest => ({
			key: `v0:ref:${frame}:${i}`,
			rect: { x: 0, y: i * h, width: 4, height: h },
			scale: 1,
			reason: "reference",
			nodeId: frame,
		});
		await p.processViewport({
			session: s.asSession(),
			frames: [],
			imageRequests: Array.from({ length: 5 }, (_, i) => req(`v0:${i}`, `https://a.test/${i}.png`)),
			rasterRequests: [],
			svgImageRequests: [],
			// Frame A's two tiles fit the reference budget; frame B's would overflow it.
			extraRasters: [tile("f0:n0", 0, 1), tile("f0:n0", 1, 1), tile("f1:n0", 0, 1), tile("f1:n0", 1, 1), tile("f1:n0", 2, 1)],
			signal: new AbortController().signal,
		});
		for (let i = 0; i < 5; i++) expect(p.lookup(`v0:${i}`)?.hash).toBeDefined();
		expect(warnings.has("IMAGE_SKIPPED")).toBe(false);
		expect(p.lookup("v0:ref:f0:n0:0")?.hash).toBeDefined();
		expect(p.lookup("v0:ref:f0:n0:1")?.hash).toBeDefined();
		// Frame B keeps none of its tiles (a partial reference would have gaps).
		for (let i = 0; i < 3; i++) expect(p.lookup(`v0:ref:f1:n0:${i}`)).toBeNull();
		expect(warnings.has("REFERENCE_SKIPPED")).toBe(true);
	});

	it("batches uploads by imageBatchMaxBytes", async () => {
		const s = new ImageSession();
		const limits = { ...LIMITS.local, imageBatchMaxBytes: 100 };
		for (let i = 0; i < 5; i++)
			s.resources.set(`https://a.test/${i}.png`, png(1, 1, 40 + i));
		const { p, uploads } = pipeline({ limits });
		await runVp(p, s, {
			images: Array.from({ length: 5 }, (_, i) =>
				req(`v0:${i}`, `https://a.test/${i}.png`),
			),
		});
		expect(uploads.length).toBe(5);
	});
});
