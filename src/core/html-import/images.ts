/**
 * The images pipeline (spec §6.5 "Pipeline per unique URL", §12.1 step 8): fetch, sniff, transcode,
 * cap, dedupe by hash and upload, one viewport at a time while the browser is still open.
 *
 * Normalize only *requests* images (ImageRequest / RasterRequest / SvgImageRequest keys in the
 * spec). For each viewport this module reads the bytes through the capture session (cache,
 * response bodies, or a policy-checked network load), screenshots rasters on the layout the
 * collector measured, turns `<img src=*.svg>` into vector markup, transcodes what Figma's
 * createImage can't take (WebP, AVIF, CMYK JPEG, > 4096 px) in the utility page, uploads the new
 * images with IMAGES_SCRIPT and then drops the bytes (releaseAfterUpload), keeping only
 * `key → { hash, width, height }`. Identical bytes share one Figma image, across viewports too.
 *
 * Worker-safe (Web Crypto hashing, no Node built-ins). dryRun fetches nothing.
 */

import { base64DecodedLength, base64ToBytes, bytesToBase64 } from "./base64.js";
import { SVG_TEXT_SOURCE, TRANSCODE_SOURCE } from "./collector.js";
import { abortError, isHtmlImportError } from "./errors.js";
import { sha256Hex } from "./hash.js";
import type { ImagesResult, ImageUploadItem } from "./plugin-scripts.js";
import { walkSpec } from "./spec-util.js";
import type {
	CaptureSession,
	FrameSpecRoot,
	ImageRequest,
	ImageSpec,
	ModeLimits,
	RasterRequest,
	SpecNode,
	SvgImageRequest,
	SvgSpec,
} from "./types.js";
import type { WarningCollector } from "./warnings.js";

export type SniffedType =
	| "png"
	| "jpeg"
	| "gif"
	| "webp"
	| "avif"
	| "heic"
	| "bmp"
	| "ico"
	| "svg"
	| "unknown";

export interface Sniffed {
	type: SniffedType;
	width?: number;
	height?: number;
	/** JPEG: 4 components (CMYK/YCCK) in the frame header. */
	cmyk?: boolean;
	/** JPEG: Adobe APP14 colour transform (0 = none/CMYK, 1 = YCbCr, 2 = YCCK). */
	adobeTransform?: number;
}

/** What createImage receives, plus the natural size CSS sizing used (before any downscale). */
export interface ResolvedImage {
	hash: string;
	width: number;
	height: number;
}

const TRANSCODE_TIMEOUT_MS = 15_000;
const SVG_TEXT_TIMEOUT_MS = 5_000;

function u16be(b: Uint8Array, i: number): number {
	return ((b[i] ?? 0) << 8) | (b[i + 1] ?? 0);
}
function u16le(b: Uint8Array, i: number): number {
	return (b[i] ?? 0) | ((b[i + 1] ?? 0) << 8);
}
function u32be(b: Uint8Array, i: number): number {
	return (
		((b[i] ?? 0) * 0x1000000 +
			(((b[i + 1] ?? 0) << 16) | ((b[i + 2] ?? 0) << 8) | (b[i + 3] ?? 0))) >>>
		0
	);
}
function ascii(b: Uint8Array, i: number, n: number): string {
	let s = "";
	for (let k = 0; k < n && i + k < b.length; k++)
		s += String.fromCharCode(b[i + k] as number);
	return s;
}

function sniffJpeg(b: Uint8Array): Sniffed {
	const out: Sniffed = { type: "jpeg" };
	let i = 2;
	// Markers until the first SOFn: dimensions, component count, and an Adobe APP14 on the way.
	while (i + 4 <= b.length) {
		if (b[i] !== 0xff) {
			i++;
			continue;
		}
		const marker = b[i + 1] as number;
		if (marker === 0xff) {
			i++;
			continue;
		}
		if (
			marker === 0xd8 ||
			(marker >= 0xd0 && marker <= 0xd7) ||
			marker === 0x01
		) {
			i += 2;
			continue;
		}
		const len = u16be(b, i + 2);
		if (len < 2) break;
		if (marker === 0xee && ascii(b, i + 4, 5) === "Adobe" && len >= 12)
			out.adobeTransform = b[i + 4 + 11] as number;
		const isSof =
			marker >= 0xc0 &&
			marker <= 0xcf &&
			marker !== 0xc4 &&
			marker !== 0xc8 &&
			marker !== 0xcc;
		if (isSof && i + 9 < b.length) {
			out.height = u16be(b, i + 5);
			out.width = u16be(b, i + 7);
			out.cmyk = (b[i + 9] as number) === 4;
			return out;
		}
		if (marker === 0xda) break;
		i += 2 + len;
	}
	return out;
}

/** Magic-byte sniffing and header dimensions (PNG IHDR, JPEG SOFn, GIF LSD). */
export function sniffImage(b: Uint8Array): Sniffed {
	if (b.length >= 24 && b[0] === 0x89 && ascii(b, 1, 3) === "PNG")
		return { type: "png", width: u32be(b, 16), height: u32be(b, 20) };
	if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)
		return sniffJpeg(b);
	if (b.length >= 10 && ascii(b, 0, 4) === "GIF8")
		return { type: "gif", width: u16le(b, 6), height: u16le(b, 8) };
	if (b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP")
		return { type: "webp" };
	if (b.length >= 12 && ascii(b, 4, 4) === "ftyp") {
		const brand = ascii(b, 8, 4);
		return { type: /^avi[fs]$/.test(brand) ? "avif" : "heic" };
	}
	if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return { type: "bmp" };
	if (b.length >= 4 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0)
		return { type: "ico" };
	const head = new TextDecoder("utf-8", { fatal: false })
		.decode(b.subarray(0, Math.min(b.length, 512)))
		.replace(/^\uFEFF/, "")
		.trimStart()
		.toLowerCase();
	if (
		head.startsWith("<svg") ||
		(head.startsWith("<?xml") && head.includes("<svg"))
	)
		return { type: "svg" };
	if (head.startsWith("<?xml") || head.startsWith("<!--")) {
		const more = new TextDecoder().decode(
			b.subarray(0, Math.min(b.length, 4096)),
		);
		if (/<svg[\s>]/i.test(more)) return { type: "svg" };
	}
	return { type: "unknown" };
}

/** Figma's createImage takes PNG, JPEG and GIF up to 4096 px; JPEGs it may reject are transcoded. */
export function needsTranscode(s: Sniffed, maxDim: number): boolean {
	if (s.type !== "png" && s.type !== "jpeg" && s.type !== "gif") return true;
	if (
		s.type === "jpeg" &&
		(s.cmyk || s.adobeTransform === 0 || s.adobeTransform === 2)
	)
		return true;
	if (!s.width || !s.height) return s.type !== "gif";
	return s.width > maxDim || s.height > maxDim;
}

const MIME: Partial<Record<SniffedType, string>> = {
	png: "image/png",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	heic: "image/heic",
	bmp: "image/bmp",
	ico: "image/x-icon",
	svg: "image/svg+xml",
};

function originOf(url: string): string {
	try {
		const u = new URL(url);
		if (u.protocol === "data:") return "data:";
		if (u.protocol === "blob:") return "blob:";
		return u.origin === "null" ? u.protocol : u.origin;
	} catch {
		return "";
	}
}

export interface ImagePipelineOptions {
	limits: Pick<
		ModeLimits,
		| "imageMaxBytes"
		| "imageTotalMaxBytes"
		| "imageMaxCount"
		| "imageMaxDim"
		| "imageBatchMaxBytes"
		| "svgMaxBytes"
	> &
		Partial<Pick<ModeLimits, "referenceTotalMaxBytes">>;
	warnings: WarningCollector;
	dryRun: boolean;
	mode: "embed" | "placeholder" | "skip";
	/**
	 * Runs IMAGES_SCRIPT for one batch (the pipeline pins the file). Absent: nothing uploads. An
	 * image larger than imageBatchMaxBytes goes as several one-part calls (`part` set).
	 */
	upload?: (items: ImageUploadItem[]) => Promise<ImagesResult>;
}

interface PendingImage {
	imageId: string;
	bytes: Uint8Array;
	width: number;
	height: number;
	keys: string[];
	/** Charged to the reference-screenshot budget (includeReferenceScreenshot), not the content one. */
	reference: boolean;
}

export interface ViewportImagesInput {
	session: CaptureSession;
	frames: FrameSpecRoot[];
	imageRequests: ImageRequest[];
	rasterRequests: RasterRequest[];
	svgImageRequests: SvgImageRequest[];
	/** Extra screenshots (reference tiles) handled like rasters. */
	extraRasters?: RasterRequest[];
	/**
	 * The emulated device pixel ratio. Chrome multiplies a screenshot clip's scale by it (measured:
	 * a 390 px clip at scale 1 and DPR 2 is 780 px wide), so raster scales are divided by it.
	 */
	deviceScaleFactor?: number;
	signal: AbortSignal;
}

function skipped(
	warnings: WarningCollector,
	reason: string,
	example?: string,
): void {
	const text: Record<string, string> = {
		fetch:
			"Some images couldn't be read from the page and were replaced by placeholders.",
		size: "Some images were larger than the per-image limit and were replaced by placeholders.",
		total:
			"The call's image budget ran out; the remaining images were replaced by placeholders.",
		count:
			"The page has more images than the per-call limit; the rest were replaced by placeholders.",
		decode:
			"Some images couldn't be converted for Figma and were replaced by placeholders.",
		figma: "Figma rejected some images; they were replaced by placeholders.",
		raster:
			"Some parts couldn't be screenshotted and were replaced by placeholders.",
	};
	warnings.add(
		"IMAGE_SKIPPED",
		text[reason] ?? "Some images were replaced by placeholders.",
		{ example: example ? `${reason}: ${example}` : reason },
	);
}

export class ImagePipeline {
	private readonly byKey = new Map<string, ResolvedImage | null>();
	private readonly byImageId = new Map<string, ResolvedImage | null>();
	private pending: PendingImage[] = [];
	private readonly pendingById = new Map<string, PendingImage>();
	private totalBytes = 0;
	private uniqueCount = 0;
	/** Reference-screenshot tiles have their own budget, so they never crowd out page images. */
	private referenceBytes = 0;
	/** Bytes currently held (pending upload). Back to 0 after releaseAfterUpload(). */
	retainedBytes = 0;
	/** Images uploaded to Figma this call (new hashes). */
	uploaded = 0;

	constructor(private readonly o: ImagePipelineOptions) {}

	/** key → the uploaded image, null when it became a placeholder, undefined when never resolved. */
	lookup(key: string): ResolvedImage | null | undefined {
		return this.byKey.get(key);
	}

	/** Every resolution so far (for the plan). */
	resolver(): (key: string) => ResolvedImage | null | undefined {
		return (key) => this.byKey.get(key);
	}

	private check(signal: AbortSignal): void {
		if (signal.aborted) throw abortError(signal);
	}

	/**
	 * One viewport's images, while its layout is still the one the collector measured: SVG images
	 * first (a resolved vector doesn't need its raster fallback), then rasters, then the rest; then
	 * the upload and release.
	 */
	async processViewport(input: ViewportImagesInput): Promise<void> {
		const { session, signal } = input;
		if (this.o.dryRun) return;
		const fallbackOnly = new Set<string>();
		if (this.o.mode === "embed" && input.svgImageRequests.length) {
			const spec = new Map<string, { node: SvgSpec; frame: FrameSpecRoot }>();
			for (const f of input.frames)
				walkSpec(f.root, (n) => {
					if (n.type === "SVG" && n.svgRequest)
						spec.set(n.id, { node: n, frame: f });
					return true;
				});
			for (const req of input.svgImageRequests) {
				this.check(signal);
				const hit = spec.get(req.nodeId);
				if (!hit) continue;
				const markup = await this.svgMarkup(session, req, signal);
				if (markup) {
					hit.frame.svgs.push(markup);
					hit.node.svg = hit.frame.svgs.length - 1;
					delete hit.node.svgRequest;
					fallbackOnly.add(req.fallbackImage);
				} else {
					toImageSpec(hit.node, req.fallbackImage);
				}
			}
		}
		const dpr = Math.max(1, input.deviceScaleFactor ?? 1);
		for (const r of input.rasterRequests) {
			this.check(signal);
			await this.raster(session, r, dpr);
		}
		const users = new Map<string, number>();
		if (fallbackOnly.size)
			for (const f of input.frames)
				walkSpec(f.root, (n) => {
					for (const k of imageKeysOf(n)) users.set(k, (users.get(k) ?? 0) + 1);
					return true;
				});
		for (const req of input.imageRequests) {
			this.check(signal);
			if (this.byKey.has(req.key)) continue;
			if (fallbackOnly.has(req.key) && !users.get(req.key)) continue;
			if (this.o.mode !== "embed") {
				this.byKey.set(req.key, null);
				continue;
			}
			await this.image(session, req);
		}
		// Reference tiles last, on their own budget: a hidden comparison layer must never turn the
		// page's real images into placeholders. A frame keeps all of its tiles or none.
		await this.referenceTiles(session, input.extraRasters ?? [], dpr, signal);
		await this.flush(signal);
	}

	private async referenceTiles(
		session: CaptureSession,
		tiles: readonly RasterRequest[],
		dpr: number,
		signal: AbortSignal,
	): Promise<void> {
		const groups = new Map<string, RasterRequest[]>();
		for (const t of tiles) {
			const g = groups.get(t.nodeId) ?? [];
			g.push(t);
			groups.set(t.nodeId, g);
		}
		let dropped = 0;
		for (const group of groups.values()) {
			let ok = true;
			for (const t of group) {
				this.check(signal);
				await this.raster(session, t, dpr, true);
				// Queued tiles have no entry until the upload; null means skipped or failed.
				if (this.byKey.get(t.key) === null) {
					ok = false;
					break;
				}
			}
			if (ok) continue;
			dropped++;
			this.dropKeys(group.map((t) => t.key));
		}
		if (dropped)
			this.o.warnings.add(
				"REFERENCE_SKIPPED",
				"The reference screenshot (includeReferenceScreenshot) was left out for some frames: it didn't fit its image budget or couldn't be taken.",
				{ count: dropped },
			);
	}

	/** Un-queues keys (a reference that's dropped whole), releasing images only they used. */
	private dropKeys(keys: readonly string[]): void {
		const drop = new Set(keys);
		for (const k of keys) this.byKey.set(k, null);
		this.pending = this.pending.filter((p) => {
			if (!p.keys.some((k) => drop.has(k))) return true;
			p.keys = p.keys.filter((k) => !drop.has(k));
			if (p.keys.length) return true;
			this.pendingById.delete(p.imageId);
			this.retainedBytes -= p.bytes.length;
			if (p.reference) this.referenceBytes -= p.bytes.length;
			else {
				this.totalBytes -= p.bytes.length;
				this.uniqueCount--;
			}
			return false;
		});
	}

	private async svgMarkup(
		session: CaptureSession,
		req: SvgImageRequest,
		signal: AbortSignal,
	): Promise<string | null> {
		try {
			const res = await session.getResource(req.url);
			if (!res || res.bytes.length > this.o.limits.svgMaxBytes) return null;
			const text = new TextDecoder().decode(res.bytes);
			const markup = await session.evaluate<string | null>(
				SVG_TEXT_SOURCE(text, req.width, req.height, this.o.limits.svgMaxBytes),
				{ timeoutMs: SVG_TEXT_TIMEOUT_MS, signal },
			);
			return typeof markup === "string" && markup ? markup : null;
		} catch (err) {
			if (isHtmlImportError(err) && err.code !== "TIMEOUT") throw err;
			return null;
		}
	}

	private async raster(
		session: CaptureSession,
		r: RasterRequest,
		dpr: number,
		reference = false,
	): Promise<void> {
		if (this.byKey.has(r.key)) return;
		let bytes: Uint8Array;
		try {
			bytes = await session.screenshot(r.rect, r.scale / dpr);
		} catch (err) {
			if (isHtmlImportError(err)) throw err;
			this.byKey.set(r.key, null);
			// A reference tile has no placeholder; its frame's reference is dropped (REFERENCE_SKIPPED).
			if (!reference) skipped(this.o.warnings, "raster", r.reason);
			return;
		}
		const s = sniffImage(bytes);
		// Natural size in CSS px, so the raster maps 1:1 onto its box.
		await this.accept(
			session,
			r.key,
			bytes,
			s,
			"image/png",
			{ w: r.rect.width, h: r.rect.height },
			reference,
		);
	}

	private async image(
		session: CaptureSession,
		req: ImageRequest,
	): Promise<void> {
		let res: { bytes: Uint8Array; mimeType: string } | null = null;
		try {
			res = await session.getResource(req.dataUrl ?? req.url);
		} catch (err) {
			if (isHtmlImportError(err)) throw err;
			res = null;
		}
		if (!res) {
			this.byKey.set(req.key, null);
			skipped(this.o.warnings, "fetch", originOf(req.url));
			return;
		}
		if (res.bytes.length > this.o.limits.imageMaxBytes) {
			this.byKey.set(req.key, null);
			skipped(this.o.warnings, "size", originOf(req.url));
			return;
		}
		const s = sniffImage(res.bytes);
		const natural =
			req.natural && req.natural[0] > 0 && req.natural[1] > 0
				? { w: req.natural[0], h: req.natural[1] }
				: undefined;
		await this.accept(session, req.key, res.bytes, s, res.mimeType, natural);
	}

	/** Transcode if needed, cap, hash and queue for upload. */
	private async accept(
		session: CaptureSession,
		key: string,
		source: Uint8Array,
		s: Sniffed,
		mime: string,
		natural?: { w: number; h: number },
		reference = false,
	): Promise<void> {
		let bytes = source;
		let width = natural?.w ?? s.width ?? 0;
		let height = natural?.h ?? s.height ?? 0;
		const maxDim = this.o.limits.imageMaxDim;
		if (needsTranscode(s, maxDim)) {
			const out = await this.transcode(
				session,
				source,
				MIME[s.type] ?? mime,
				natural,
			);
			if (!out) {
				this.byKey.set(key, null);
				skipped(this.o.warnings, "decode", s.type);
				return;
			}
			bytes = out.bytes;
			if (!width || !height) {
				width = out.w;
				height = out.h;
			}
			if (out.downscaled)
				this.o.warnings.add(
					"IMAGE_DOWNSCALED",
					`Images larger than ${maxDim} px were downscaled to fit Figma's image limit.`,
				);
		}
		if (!width || !height) {
			const again = sniffImage(bytes);
			width = again.width ?? 1;
			height = again.height ?? 1;
		}
		const imageId = (await sha256Hex(bytes)).slice(0, 24);
		const known = this.byImageId.get(imageId);
		if (known !== undefined) {
			this.byKey.set(key, known);
			return;
		}
		const queued = this.pendingById.get(imageId);
		if (queued) {
			queued.keys.push(key);
			return;
		}
		if (reference) {
			const cap =
				this.o.limits.referenceTotalMaxBytes ??
				this.o.limits.imageTotalMaxBytes;
			if (this.referenceBytes + bytes.length > cap) {
				this.byKey.set(key, null);
				return;
			}
			this.referenceBytes += bytes.length;
			this.retainedBytes += bytes.length;
			const ref: PendingImage = {
				imageId,
				bytes,
				width,
				height,
				keys: [key],
				reference: true,
			};
			this.pending.push(ref);
			this.pendingById.set(imageId, ref);
			return;
		}
		if (this.uniqueCount >= this.o.limits.imageMaxCount) {
			this.byKey.set(key, null);
			skipped(this.o.warnings, "count");
			return;
		}
		if (this.totalBytes + bytes.length > this.o.limits.imageTotalMaxBytes) {
			this.byKey.set(key, null);
			skipped(this.o.warnings, "total");
			return;
		}
		this.uniqueCount++;
		this.totalBytes += bytes.length;
		this.retainedBytes += bytes.length;
		const p: PendingImage = {
			imageId,
			bytes,
			width,
			height,
			keys: [key],
			reference: false,
		};
		this.pending.push(p);
		this.pendingById.set(imageId, p);
	}

	private async transcode(
		session: CaptureSession,
		bytes: Uint8Array,
		mime: string,
		hint?: { w: number; h: number },
	): Promise<{
		bytes: Uint8Array;
		w: number;
		h: number;
		downscaled: boolean;
	} | null> {
		try {
			const r = await session.evaluateInUtility<{
				b64: string;
				w: number;
				h: number;
				downscaled: boolean;
			} | null>(
				TRANSCODE_SOURCE(
					bytesToBase64(bytes),
					mime,
					this.o.limits.imageMaxDim,
					hint ? { w: Math.round(hint.w), h: Math.round(hint.h) } : undefined,
				),
				{ timeoutMs: TRANSCODE_TIMEOUT_MS },
			);
			if (!r || typeof r.b64 !== "string") return null;
			if (base64DecodedLength(r.b64) > this.o.limits.imageMaxBytes * 4)
				return null;
			return {
				bytes: base64ToBytes(r.b64),
				w: Number(r.w) || 0,
				h: Number(r.h) || 0,
				downscaled: !!r.downscaled,
			};
		} catch (err) {
			if (isHtmlImportError(err) && err.code !== "TIMEOUT") throw err;
			return null;
		}
	}

	/**
	 * Uploads what's pending (batched by imageBatchMaxBytes), then releases the bytes. An image
	 * larger than a batch travels alone, its base64 split into parts of at most a batch each, so no
	 * single plugin message grows past the batch size (Cloud: the relay's 1 MiB per message).
	 */
	async flush(signal?: AbortSignal): Promise<void> {
		const pending = this.pending;
		if (!pending.length) return;
		const upload = this.o.upload;
		const cap = this.o.limits.imageBatchMaxBytes;
		const batches: PendingImage[][] = [];
		let cur: PendingImage[] = [];
		let size = 0;
		for (const p of pending) {
			if (p.bytes.length > cap) {
				batches.push([p]);
				continue;
			}
			if (cur.length && size + p.bytes.length > cap) {
				batches.push(cur);
				cur = [];
				size = 0;
			}
			cur.push(p);
			size += p.bytes.length;
		}
		if (cur.length) batches.push(cur);
		// Base64 characters per part: a whole number of 4-character groups within one batch.
		const partChars = Math.max(4, Math.floor((cap * 4) / 3 / 4) * 4);
		try {
			for (const batch of batches) {
				if (signal?.aborted) throw abortError(signal);
				let res: ImagesResult = { hashes: {}, failed: [] };
				const one = batch[0] as PendingImage;
				if (upload && batch.length === 1 && one.bytes.length > cap) {
					const b64 = bytesToBase64(one.bytes);
					const n = Math.ceil(b64.length / partChars);
					for (let i = 0; i < n; i++) {
						if (signal?.aborted) throw abortError(signal);
						res = await upload([
							{
								id: one.imageId,
								b64: b64.slice(i * partChars, (i + 1) * partChars),
								part: { i, n },
							},
						]);
					}
				} else if (upload) {
					res = await upload(
						batch.map((p) => ({ id: p.imageId, b64: bytesToBase64(p.bytes) })),
					);
				}
				for (const p of batch) {
					const hash = res.hashes?.[p.imageId];
					const resolved: ResolvedImage | null =
						typeof hash === "string" && hash
							? { hash, width: p.width, height: p.height }
							: null;
					if (resolved) this.uploaded++;
					else if (upload && !p.reference) skipped(this.o.warnings, "figma");
					this.byImageId.set(p.imageId, resolved);
					for (const k of p.keys) this.byKey.set(k, resolved);
				}
			}
		} finally {
			this.releaseAfterUpload();
		}
	}

	/**
	 * Counts bytes the pipeline keeps outside this class (the fidelity reference screenshots, §12.5)
	 * against imageTotalMaxBytes. False when they don't fit; nothing is counted then.
	 */
	reserveBytes(bytes: number): boolean {
		if (this.totalBytes + bytes > this.o.limits.imageTotalMaxBytes)
			return false;
		this.totalBytes += bytes;
		return true;
	}

	/** Drops every byte buffer; only key → { hash, width, height } stays. */
	releaseAfterUpload(): void {
		for (const p of this.pending) {
			for (const k of p.keys) if (!this.byKey.has(k)) this.byKey.set(k, null);
			if (!this.byImageId.has(p.imageId)) this.byImageId.set(p.imageId, null);
		}
		this.pending = [];
		this.pendingById.clear();
		this.retainedBytes = 0;
	}
}

/** Image keys a spec node uses (node image, IMAGE paints, svg fallback). */
export function imageKeysOf(n: SpecNode): string[] {
	const out: string[] = [];
	if (n.type === "IMAGE") out.push(n.image);
	if (n.type === "SVG" && n.fallbackImage && n.svgRequest)
		out.push(n.fallbackImage);
	if (n.type === "FRAME" || n.type === "RECT" || n.type === "TEXT")
		for (const p of n.fills ?? []) if (p.type === "IMAGE") out.push(p.image);
	return out;
}

/** An SVG image that couldn't become a vector: draw its raster fallback instead. */
function toImageSpec(n: SvgSpec, key: string): void {
	const img = n as unknown as ImageSpec & {
		svg?: number;
		svgRequest?: string;
		fallbackImage?: string;
	};
	img.type = "IMAGE";
	img.image = key;
	img.scaleMode = "FIT";
	delete img.svg;
	delete img.svgRequest;
	delete img.fallbackImage;
}
