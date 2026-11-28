/**
 * A CaptureBackend over FakeSession for pipeline / tool tests (not a test file): the collector
 * route answers with a prepared RawCapture, resources and screenshots come from memory.
 */
import type {
	BackendKind,
	CaptureBackend,
	CaptureOpenOptions,
	CaptureSession,
	CascadeHints,
	FileCheck,
	LoadResult,
	LoadTarget,
	RawCapture,
} from "../../src/core/html-import/types";
import { FakeSession } from "./fake-session";
import { RawBuilder } from "./raw-builder";

// biome-ignore lint/suspicious/noExplicitAny: collector arguments are untyped JSON.
type Any = any;

export function pngBytes(w: number, h: number, salt = 0): Uint8Array {
	const b = new Uint8Array(33 + salt);
	b.set([
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48,
		0x44, 0x52,
	]);
	const dv = new DataView(b.buffer);
	dv.setUint32(16, Math.max(1, Math.round(w)));
	dv.setUint32(20, Math.max(1, Math.round(h)));
	for (let i = 0; i < salt; i++) b[33 + i] = (i * 7) & 0xff;
	return b;
}

export interface FakeBackendOptions {
	/** Per collector call (viewport order), or a function of the collector args. */
	raws: RawCapture[] | ((args: Any, call: number) => RawCapture);
	kind?: BackendKind;
	/** open() waits for this before resolving (concurrency tests). */
	gate?: Promise<void>;
	resources?: Record<string, Uint8Array>;
	checkFile?: FileCheck;
	openError?: Error;
	/** Cascade-hint behaviour of every session: availability, hints, VAR_RESOLVE values. */
	cascade?: {
		available?: boolean;
		hints?: CascadeHints;
		/** Custom property → value, answered by VAR_RESOLVE. */
		values?: Record<string, string>;
	};
	/** Screenshot bytes for (clip, scale); default a header-only PNG of the clip size. */
	screenshot?: (
		clip: { x: number; y: number; width: number; height: number },
		scale: number,
	) => Uint8Array;
}

export class FakeBackend implements CaptureBackend {
	readonly kind: BackendKind;
	readonly checkFile?: FileCheck;
	opened = 0;
	readonly sessions: FakeSession[] = [];
	readonly openOptions: CaptureOpenOptions[] = [];
	private collects = 0;

	constructor(private readonly o: FakeBackendOptions) {
		this.kind = o.kind ?? "local-chrome";
		if (o.checkFile) this.checkFile = o.checkFile;
	}

	get closed(): number {
		return this.sessions.filter((s) => s.log.includes("close")).length;
	}

	async open(opts: CaptureOpenOptions): Promise<CaptureSession> {
		this.opened++;
		this.openOptions.push(opts);
		if (this.o.gate) await this.o.gate;
		if (this.o.openError) throw this.o.openError;
		const s = new FakeSession();
		const raws = this.o.raws;
		s.routes.scrollMain = (a) => ({ scrollHeight: 100, y: a.y });
		s.routes.eagerMain = () => ({ images: 0 });
		s.routes.scrollContainerMain = () => ({
			found: false,
			expanded: false,
			docHeight: 100,
		});
		s.routes.prepareMain = () => ({
			docWidth: 1440,
			docHeight: 100,
			scrollX: 0,
			scrollY: 0,
			htmlChars: -1,
			counts: {},
			overlaysHidden: [],
			freezeSheet: true,
		});
		s.routes.collectMain = (args) => {
			const call = this.collects++;
			const raw =
				typeof raws === "function"
					? raws(args, call)
					: (raws[call % raws.length] as RawCapture);
			return JSON.stringify(raw);
		};
		if (this.o.cascade) {
			const c = this.o.cascade;
			s.cascadeOk = c.available !== false;
			if (c.hints) s.cascadeResult = c.hints;
			s.routes.varResolveMain = (a) =>
				(a.pairs as Array<[number, string]>).map(
					(p) => c.values?.[p[1]] ?? null,
				);
		}
		s.routes.svgTextMain = (a) =>
			`<svg width="${a.w}" height="${a.h}"><path fill="rgb(255, 0, 0)" d="M0 0"/></svg>`;
		s.load = async (target: LoadTarget): Promise<LoadResult> => {
			s.log.push("load");
			s.loads.push({
				target,
				o: { timeoutMs: 0, settleMs: 0, signal: new AbortController().signal },
			});
			return {
				finalUrl: target.kind === "html" ? target.documentUrl : target.url,
				status: 200,
				title: "Fixture page",
				domContentLoaded: true,
				loadFired: true,
				timedOut: false,
			};
		};
		const resources = this.o.resources ?? {};
		s.getResource = (async (url: string) => {
			if (url.startsWith("data:")) {
				const comma = url.indexOf(",");
				const meta = url.slice(5, comma);
				const body = url.slice(comma + 1);
				const bytes = /;base64$/.test(meta)
					? Buffer.from(body, "base64")
					: Buffer.from(decodeURIComponent(body));
				return {
					bytes: new Uint8Array(bytes),
					mimeType: meta.split(";")[0] ?? "",
				};
			}
			const b = resources[url];
			return b ? { bytes: b, mimeType: "image/png" } : null;
		}) as FakeSession["getResource"];
		const shot = this.o.screenshot;
		s.screenshot = (async (
			clip: { x: number; y: number; width: number; height: number },
			scale: number,
		) => {
			s.log.push(`screenshot:${clip.width}x${clip.height}@${scale.toFixed(4)}`);
			return shot
				? shot(clip, scale)
				: pngBytes(clip.width, clip.height, this.sessions.length);
		}) as FakeSession["screenshot"];
		this.sessions.push(s);
		return s;
	}
}

/** A page of `n` paragraphs (text weighs 3 in chunking), plus an svg and an image. */
export function paragraphsRaw(
	n: number,
	o: { width?: number; url?: string; rowH?: number } = {},
): RawCapture {
	const w = o.width ?? 800;
	const rowH = o.rowH ?? 20;
	const b = new RawBuilder(w, Math.max(100, n * rowH + 80));
	b.svg(
		b.body,
		[10, 0, 24, 24],
		'<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><path fill="rgb(255, 0, 0)" d="M0 0h24v24H0z"/></svg>',
	);
	b.img(b.body, [40, 0, 40, 30], "https://img.test/a.png", [80, 60]);
	for (let i = 0; i < n; i++)
		b.leaf(
			b.body,
			{ tag: "p", r: [0, 40 + i * rowH, w, rowH], style: { d: "block" } },
			{ chars: `Paragraph number ${i}` },
		);
	return b.build({
		url: o.url ?? "https://example.com/page",
		title: "Paragraphs",
	});
}

/** `n` cards that a selector matches; roots are cut to the collector's maxRoots like the real one. */
export function cardsRaw(n: number, maxRoots: number): RawCapture {
	const b = new RawBuilder(1000, 1000);
	const roots: number[] = [];
	for (let i = 0; i < n; i++) {
		const card = b.box(b.body, [0, i * 100, 300, 90]);
		b.leaf(
			card,
			{ tag: "h3", r: [10, i * 100 + 10, 200, 20], style: { d: "block" } },
			{ chars: `Card ${i}` },
		);
		roots.push(card);
	}
	const kept = roots.slice(0, maxRoots);
	const raw = b.build({ roots: kept });
	raw.rootSelectors = kept.map(() => ".card");
	raw.rootBackgrounds = kept.map(() => "rgb(255, 255, 255)");
	// Like the collector: matches past maxRoots are counted as capped.
	raw.counts = { rootMatches: n, rootsCapped: Math.max(0, n - kept.length) };
	// Selector roots have no parent in the capture.
	for (const r of kept) (raw.nodes[r] as RawCapture["nodes"][number]).p = -1;
	return raw;
}
