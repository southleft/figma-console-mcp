/**
 * Builds small RawCapture objects for the normalize / layout / z-order tests, shaped like what
 * COLLECTOR_SOURCE emits (pre-order nodes, deduped styles, run tuples, `inl` inline nodes).
 */
import type { NormalizeContext } from "../../src/core/html-import/normalize";
import type {
	DomSnapshotSummary,
	RawCapture,
	RawNode,
	RawRect,
	RawText,
	SpecNode,
} from "../../src/core/html-import/types";
import { WarningCollector } from "../../src/core/html-import/warnings";

export const RUN: Record<string, string> = {
	ff: "Inter, sans-serif",
	fz: "16px",
	fwt: "400",
	fst: "normal",
	lh: "24px",
	ls: "normal",
	c: "rgb(17, 24, 39)",
	tfc: "rgb(17, 24, 39)",
	tt: "none",
	tdl: "none",
	tds: "solid",
	tdc: "rgb(17, 24, 39)",
	tdt: "auto",
	tuo: "auto",
	tdsi: "auto",
	fvc: "normal",
	tsh: "none",
	tsw: "0px",
	tsc: "rgb(17, 24, 39)",
	va: "baseline",
};

export const BLOCK = { d: "block" };
export const RED = "rgb(255, 0, 0)";

export interface NodeInit {
	tag?: string;
	k?: RawNode["k"];
	r: RawRect;
	style?: Record<string, string>;
	a?: RawNode["a"];
	cr?: RawRect;
	extra?: Partial<RawNode>;
}

export interface TextInit {
	chars: string;
	/** Runs as [start, end, runStyle, ownerIndex?, href?]; default one run of `run`. */
	runs?: Array<[number, number, Record<string, string>, number?, string?]>;
	run?: Record<string, string>;
	lines?: number;
	rect?: RawRect;
	ta?: string;
	ti?: string;
	ws?: string;
	extra?: Partial<RawText>;
}

export class RawBuilder {
	readonly nodes: RawNode[] = [];
	readonly styles: Record<string, string>[] = [{}];
	readonly runStyles: Record<string, string>[] = [];
	readonly svgs: string[] = [];
	readonly images: RawCapture["images"] = [];
	readonly pseudoStyles: RawCapture["pseudoStyles"] = [];
	private readonly styleKeys = new Map<string, number>([["{}", 0]]);
	private readonly runKeys = new Map<string, number>();
	readonly root: number;
	readonly body: number;

	constructor(
		readonly vw = 1000,
		readonly docH = 800,
		opts: { noBody?: boolean } = {},
	) {
		this.root = this.add(-1, {
			tag: "html",
			r: [0, 0, vw, docH],
			style: BLOCK,
		});
		this.body = opts.noBody
			? -1
			: this.add(this.root, { tag: "body", r: [0, 0, vw, docH], style: BLOCK });
	}

	style(s: Record<string, string> = {}): number {
		const key = JSON.stringify(s);
		let i = this.styleKeys.get(key);
		if (i === undefined) {
			i = this.styles.length;
			this.styles.push(s);
			this.styleKeys.set(key, i);
		}
		return i;
	}

	runStyle(s: Record<string, string> = RUN): number {
		const full = { ...RUN, ...s };
		const key = JSON.stringify(full);
		let i = this.runKeys.get(key);
		if (i === undefined) {
			i = this.runStyles.length;
			this.runStyles.push(full);
			this.runKeys.set(key, i);
		}
		return i;
	}

	add(parent: number, init: NodeInit): number {
		const i = this.nodes.length;
		const n: RawNode = {
			i,
			p: parent,
			k: init.k ?? "el",
			tag: init.tag ?? "div",
			r: init.r,
			s: this.style(init.style ?? {}),
			sig: String(i + 1),
			...(init.extra ?? {}),
		};
		if (init.a) n.a = init.a;
		if (init.cr) n.cr = init.cr;
		this.nodes.push(n);
		return i;
	}

	/** A block element (div by default) with a background so simplify keeps it. */
	box(
		parent: number,
		r: RawRect,
		style: Record<string, string> = {},
		init: Partial<NodeInit> = {},
	): number {
		return this.add(parent, {
			...init,
			r,
			style: { d: "block", bg: RED, ...style },
		});
	}

	textOf(owner: number, t: TextInit, rect: RawRect): RawText {
		const runs = (t.runs ?? [[0, t.chars.length, t.run ?? RUN]]).map((r) => {
			const entry: [number, number, number, number, string?] = [
				r[0],
				r[1],
				this.runStyle(r[2]),
				r[3] ?? owner,
			];
			if (r[4]) entry.push(r[4]);
			return entry;
		});
		return {
			chars: t.chars,
			runs,
			lines: t.lines ?? 1,
			rect: t.rect ?? rect,
			ta: t.ta ?? "start",
			ti: t.ti ?? "0px",
			ws: t.ws ?? "normal",
			...(t.extra ?? {}),
		};
	}

	/** An element whose content is only text (a text leaf). */
	leaf(parent: number, init: NodeInit, t: TextInit): number {
		const i = this.add(parent, init);
		const n = this.nodes[i] as RawNode;
		n.text = this.textOf(i, t, init.r);
		return i;
	}

	/** Anonymous text (k "text", tag "#text", style 0) inside `parent`. */
	anon(parent: number, rect: RawRect, t: TextInit): number {
		const i = this.add(parent, { k: "text", tag: "#text", r: rect });
		const n = this.nodes[i] as RawNode;
		n.s = 0;
		n.text = this.textOf(parent, t, rect);
		return i;
	}

	/** An inline element owned by a text node (`inl`). */
	inline(
		owner: number,
		tag: string,
		r: RawRect,
		style: Record<string, string> = {},
		a?: RawNode["a"],
	): number {
		return this.add(owner, {
			tag,
			r,
			style,
			...(a ? { a } : {}),
			extra: { inl: 1 },
		});
	}

	svg(
		parent: number,
		r: RawRect,
		markup = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"></svg>',
		init: Partial<NodeInit> = {},
	): number {
		this.svgs.push(markup);
		return this.add(parent, {
			...init,
			k: "svg",
			tag: "svg",
			r,
			extra: { svg: this.svgs.length - 1, ...(init.extra ?? {}) },
		});
	}

	img(
		parent: number,
		r: RawRect,
		url: string,
		natural?: [number, number],
		init: Partial<NodeInit> = {},
	): number {
		this.images.push({ url, kind: "img", ...(natural ? { natural } : {}) });
		return this.add(parent, {
			...init,
			k: "img",
			tag: "img",
			r,
			extra: { img: this.images.length - 1, ...(init.extra ?? {}) },
		});
	}

	build(overrides: Partial<RawCapture> = {}): RawCapture {
		return {
			v: 1,
			url: "https://example.com/page",
			title: "Example",
			lang: "en",
			viewport: { w: this.vw, h: 800, dpr: 1 },
			doc: { w: this.vw, h: this.docH },
			canvas: { bg: "rgb(255, 255, 255)", from: "html" },
			roots: [this.root],
			nodes: this.nodes,
			styles: this.styles,
			runStyles: this.runStyles,
			svgs: this.svgs,
			images: this.images,
			palette: { root: [], scopes: [] },
			truncatedAt: [],
			overlaysHidden: [],
			counts: {},
			warnings: [],
			pseudoStyles: this.pseudoStyles,
			opacityHidden: [],
			...overrides,
		};
	}
}

export function snapshotOf(
	paint: Array<[number, number]>,
	pseudo: DomSnapshotSummary["pseudo"] = [],
): DomSnapshotSummary {
	return {
		paintOrder: new Map(paint),
		pseudo,
		backendNodeIds: new Map(),
		documents: 1,
	};
}

export function ctxFor(
	b: { vw: number },
	over: Omit<Partial<NormalizeContext>, "options"> & {
		options?: Partial<NormalizeContext["options"]>;
	} = {},
): NormalizeContext & { warnings: WarningCollector } {
	const warnings =
		(over.warnings as WarningCollector | undefined) ?? new WarningCollector();
	return {
		viewport: {
			width: b.vw,
			height: 800,
			name: "Desktop",
			deviceScaleFactor: 1,
			mobile: false,
		},
		frameIndex: 0,
		snapshot: null,
		hints: null,
		...over,
		warnings,
		options: {
			maxHeight: 16000,
			fullPage: true,
			images: "embed",
			rasterizeUnsupported: true,
			rasterMaxCount: 30,
			...(over.options ?? {}),
		},
	};
}

export function find(root: SpecNode, id: string): SpecNode | undefined {
	if (root.id === id) return root;
	if (root.type !== "FRAME") return undefined;
	for (const c of root.children) {
		const hit = find(c, id);
		if (hit) return hit;
	}
	return undefined;
}

export function mustFind<T extends SpecNode["type"]>(
	root: SpecNode,
	id: string,
	type?: T,
): Extract<SpecNode, { type: T }> {
	const n = find(root, id);
	if (!n) throw new Error(`no node ${id}`);
	if (type && n.type !== type)
		throw new Error(`${id} is ${n.type}, not ${type}`);
	return n as Extract<SpecNode, { type: T }>;
}

export function all(root: SpecNode): SpecNode[] {
	const out: SpecNode[] = [root];
	if (root.type === "FRAME") for (const c of root.children) out.push(...all(c));
	return out;
}
