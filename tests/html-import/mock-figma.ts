/**
 * Recording fake of the Figma plugin API for running the generated HTML-import plugin scripts in
 * node:vm (html.md §16 plugin-scripts.test.ts). Not a test file.
 *
 * What it models, because the scripts depend on it:
 * - `figma.create*()` puts the new node on `figma.currentPage` at (0, 0) until it is appended;
 * - `removed` is true for a removed node and for every descendant of one;
 * - plugin data and `findAllWithCriteria({ pluginData: { keys } })`;
 * - pages that must be `loadAsync()`ed before their children are read (dynamic-page);
 * - FILL sizing only on children of auto-layout frames, fonts only once loaded, the Figma
 *   TextDecorationStyle enum (no DASHED), effect setters that can be told to throw;
 * - the Desktop Bridge EXECUTE_CODE envelope ({ success, result, fileContext }) and its
 *   plugin-side timeout, which resolves while the script keeps running.
 */
import * as vm from "node:vm";
import type { PluginConnector } from "../../src/core/html-import/plugin-scripts";

// biome-ignore lint/suspicious/noExplicitAny: the fake mirrors an untyped plugin API.
type Any = any;

export interface MockOptions {
	fileKey?: string | null;
	fileName?: string;
	editorType?: string;
	fonts?: Array<{ family: string; style: string }>;
	/** "Family|Style" keys whose loadFontAsync rejects. */
	failingFonts?: string[];
	/** loadFontAsync waits for this (a test holds a chunk in its font prefetch). */
	fontGate?: Promise<void>;
	/** "Family|Style" keys whose loadFontAsync never settles (found live: SF Pro on macOS). */
	hangingFonts?: string[];
	/** Text style ids setRangeTextStyleIdAsync rejects (deleted mid-import). */
	missingTextStyles?: string[];
	/** Throw from this node property setter (by node name match, or any when name is "*"). */
	throwOnSet?: Array<{ prop: string; name?: string }>;
	/** createNodeFromSvg throws for markup containing this marker. */
	svgFailMarker?: string;
	/** figma.util.solidPaint throws. */
	solidPaintThrows?: boolean;
	/** getRangeTextStyleId answers "" (a style that didn't stick). */
	detachTextStyles?: boolean;
	/** Blur effects without blurType are rejected (a newer API's stricter validation). */
	requireBlurType?: boolean;
	/** Called inside getNodeByIdAsync before it resolves (lets a test interleave CLEANUP). */
	onGetNode?: (id: string) => Promise<void> | void;
	/** exportAsync's PNG bytes (default: an 8-byte PNG signature); throw to fail the export. */
	exportPng?: (node: MockNode, width: number) => Uint8Array;
}

const TEXT_DECORATION_STYLES = new Set(["SOLID", "WAVY", "DOTTED"]);

export class MockNode {
	[key: string]: Any;
	id: string;
	type: string;
	name = "";
	parent: MockNode | null = null;
	_children: MockNode[] = [];
	x = 0;
	y = 0;
	width = 100;
	height = 100;
	_removed = false;
	_pluginData = new Map<string, string>();
	_layoutMode = "NONE";
	_layoutSizingH = "FIXED";
	_layoutSizingV = "FIXED";
	_loaded = true;
	ranges: Array<{ method: string; s: number; e: number; v: Any }> = [];
	textStyleRanges: Array<{ s: number; e: number; id: string }> = [];
	bound: Record<string, string> = {};
	explicitModes: Record<string, string> = {};
	_fontName: { family: string; style: string } | null = null;
	_characters = "";
	_effects: Any[] = [];

	constructor(
		readonly figma: MockFigma,
		type: string,
		id: string,
	) {
		this.type = type;
		this.id = id;
		if (type === "TEXT") this._fontName = { family: "Inter", style: "Regular" };
	}

	get children(): MockNode[] {
		if (!this._loaded)
			throw new Error(`page ${this.id} isn't loaded; call loadAsync() first`);
		return this._children;
	}

	get removed(): boolean {
		if (this._removed) return true;
		let p = this.parent;
		while (p) {
			if (p._removed) return true;
			p = p.parent;
		}
		return false;
	}

	async loadAsync(): Promise<void> {
		this.figma.log.push(`loadAsync:${this.id}`);
		this._loaded = true;
	}

	private guardSet(prop: string): void {
		for (const t of this.figma.opts.throwOnSet ?? [])
			if (
				t.prop === prop &&
				(!t.name || t.name === "*" || t.name === this.name)
			)
				throw new Error(`mock: ${prop} refused`);
	}

	get layoutMode(): string {
		return this._layoutMode;
	}
	set layoutMode(v: string) {
		this.guardSet("layoutMode");
		this._layoutMode = v;
	}
	get layoutSizingHorizontal(): string {
		return this._layoutSizingH;
	}
	set layoutSizingHorizontal(v: string) {
		this.checkSizing(v);
		this._layoutSizingH = v;
		this.figma.log.push(`sizingH:${this.name}:${v}`);
	}
	get layoutSizingVertical(): string {
		return this._layoutSizingV;
	}
	set layoutSizingVertical(v: string) {
		this.checkSizing(v);
		this._layoutSizingV = v;
		this.figma.log.push(`sizingV:${this.name}:${v}`);
	}
	private checkSizing(v: string): void {
		const parentAuto = !!this.parent && this.parent._layoutMode !== "NONE";
		if (v === "FILL" && !parentAuto)
			throw new Error("FILL can only be set on children of auto-layout frames");
		if (
			v === "HUG" &&
			!parentAuto &&
			this._layoutMode === "NONE" &&
			this.type !== "TEXT"
		)
			throw new Error(
				"HUG can only be set on auto-layout frames, text or their children",
			);
	}
	get effects(): Any[] {
		return this._effects;
	}
	set effects(v: Any[]) {
		this.guardSet("effects");
		if (
			this.figma.opts.requireBlurType &&
			v.some((e) => /BLUR$/.test(e.type) && !e.blurType)
		)
			throw new Error("Required value missing at [0].blurType");
		this._effects = v;
	}
	get fontName(): { family: string; style: string } | null {
		return this._fontName;
	}
	set fontName(f: { family: string; style: string }) {
		if (!this.figma.loaded.has(`${f.family}|${f.style}`))
			throw new Error(`unloaded font ${f.family} ${f.style}`);
		this._fontName = f;
	}
	get characters(): string {
		return this._characters;
	}
	set characters(v: string) {
		const f = this._fontName;
		if (!f || !this.figma.loaded.has(`${f.family}|${f.style}`))
			throw new Error("characters need a loaded font");
		this._characters = v;
	}
	get relativeTransform(): number[][] {
		return [
			[1, 0, this.x],
			[0, 1, this.y],
		];
	}
	set relativeTransform(m: number[][]) {
		this._relativeTransform = m;
		this.x = m[0]?.[2] ?? 0;
		this.y = m[1]?.[2] ?? 0;
	}

	resize(w: number, h: number): void {
		if (!(w >= 0.01) || !(h >= 0.01)) throw new Error(`bad size ${w}x${h}`);
		this.width = w;
		this.height = h;
		if (this.parent && this.parent._layoutMode !== "NONE") {
			this._layoutSizingH = "FIXED";
			this._layoutSizingV = "FIXED";
		}
	}
	resizeWithoutConstraints(w: number, h: number): void {
		this.width = w;
		this.height = h;
	}
	rescale(s: number): void {
		this.width *= s;
		this.height *= s;
	}

	private detach(): void {
		if (this.parent) {
			const sib = this.parent._children;
			const i = sib.indexOf(this);
			if (i >= 0) sib.splice(i, 1);
		}
		this.parent = null;
	}
	appendChild(child: MockNode): void {
		if (child.removed) throw new Error("can't append a removed node");
		child.detach();
		this._children.push(child);
		child.parent = this;
		this.figma.log.push(`append:${child.name}>${this.name}`);
	}
	appendChildAt(child: MockNode, row: number, column: number): void {
		if (this._layoutMode !== "GRID")
			throw new Error("appendChildAt needs a grid");
		this.appendChild(child);
		child.gridRowAnchorIndex = row;
		child.gridColumnAnchorIndex = column;
		this.figma.log.push(`appendAt:${child.name}@${row},${column}`);
	}
	insertChild(index: number, child: MockNode): void {
		child.detach();
		this._children.splice(index, 0, child);
		child.parent = this;
	}
	remove(): void {
		this.detach();
		this._removed = true;
		this.figma.log.push(`remove:${this.name}`);
	}

	setPluginData(key: string, value: string): void {
		this._pluginData.set(key, value);
	}
	getPluginData(key: string): string {
		return this._pluginData.get(key) ?? "";
	}
	findAll(pred?: (n: MockNode) => boolean): MockNode[] {
		const out: MockNode[] = [];
		const walk = (n: MockNode) => {
			for (const c of n._children) {
				if (!pred || pred(c)) out.push(c);
				walk(c);
			}
		};
		walk(this);
		return out;
	}
	findAllWithCriteria(c: { pluginData?: { keys?: string[] } }): MockNode[] {
		const keys = c.pluginData?.keys ?? [];
		return this.findAll((n) => keys.some((k) => n._pluginData.has(k)));
	}

	setBoundVariable(field: string, v: { id: string }): void {
		this.bound[field] = v.id;
	}
	setExplicitVariableModeForCollection(
		c: { id: string },
		modeId: string,
	): void {
		this.explicitModes[c.id] = modeId;
	}
	async setEffectStyleIdAsync(id: string): Promise<void> {
		this.effectStyleId = id;
	}

	// ---- text ranges
	private range(method: string, s: number, e: number, v: Any): void {
		if (!(e > s) || e > this._characters.length)
			throw new Error(`bad range ${s}-${e}`);
		this.ranges.push({ method, s, e, v });
	}
	setRangeFontName(
		s: number,
		e: number,
		f: { family: string; style: string },
	): void {
		if (!this.figma.loaded.has(`${f.family}|${f.style}`))
			throw new Error(`unloaded font ${f.family} ${f.style}`);
		this.range("fontName", s, e, f);
	}
	setRangeFontSize(s: number, e: number, v: number): void {
		this.range("fontSize", s, e, v);
	}
	setRangeLineHeight(s: number, e: number, v: Any): void {
		this.range("lineHeight", s, e, v);
	}
	setRangeLetterSpacing(s: number, e: number, v: Any): void {
		this.range("letterSpacing", s, e, v);
	}
	setRangeFills(s: number, e: number, v: Any): void {
		this.range("fills", s, e, v);
	}
	setRangeTextDecoration(s: number, e: number, v: string): void {
		this.range("textDecoration", s, e, v);
	}
	setRangeTextDecorationStyle(s: number, e: number, v: string): void {
		if (!TEXT_DECORATION_STYLES.has(v))
			throw new Error(
				`Invalid enum value: expected SOLID | WAVY | DOTTED, got ${v}`,
			);
		this.range("textDecorationStyle", s, e, v);
	}
	setRangeTextDecorationColor(s: number, e: number, v: Any): void {
		this.range("textDecorationColor", s, e, v);
	}
	setRangeTextDecorationThickness(s: number, e: number, v: Any): void {
		this.range("textDecorationThickness", s, e, v);
	}
	setRangeTextDecorationOffset(s: number, e: number, v: Any): void {
		this.range("textDecorationOffset", s, e, v);
	}
	setRangeTextDecorationSkipInk(s: number, e: number, v: boolean): void {
		this.range("textDecorationSkipInk", s, e, v);
	}
	setRangeTextCase(s: number, e: number, v: string): void {
		this.range("textCase", s, e, v);
	}
	setRangeHyperlink(s: number, e: number, v: Any): void {
		this.range("hyperlink", s, e, v);
	}
	setRangeListOptions(s: number, e: number, v: Any): void {
		this.range("listOptions", s, e, v);
	}
	setRangeListSpacing(s: number, e: number, v: number): void {
		this.range("listSpacing", s, e, v);
	}
	setRangeBoundVariable(
		s: number,
		e: number,
		field: string,
		v: { id: string },
	): void {
		this.range(`bound:${field}`, s, e, v.id);
	}
	async setRangeTextStyleIdAsync(
		s: number,
		e: number,
		id: string,
	): Promise<void> {
		if (this.figma.opts.missingTextStyles?.includes(id))
			throw new Error(`Style ${id} not found`);
		// Like Figma (typings: "Requires the font to be loaded"): the style's font must be loaded.
		const style = this.figma.textStyles.find((x: Any) => x.id === id);
		const f = style?.fontName;
		if (f && !this.figma.loaded.has(`${f.family}|${f.style}`))
			throw new Error(`Cannot apply style: font "${f.family} ${f.style}" isn't loaded`);
		this.range("textStyleId", s, e, id);
		this.textStyleRanges.push({ s, e, id });
	}
	getRangeTextStyleId(s: number, e: number): string {
		if (this.figma.opts.detachTextStyles) return "";
		const hit = this.textStyleRanges.find((r) => r.s === s && r.e === e);
		return hit ? hit.id : "";
	}
	async exportAsync(o: Any): Promise<Uint8Array> {
		this.figma.log.push(`export:${this.name}:${o?.constraint?.value}`);
		if (this.figma.opts.exportPng)
			return this.figma.opts.exportPng(this, Number(o?.constraint?.value));
		return new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
	}
}

export interface MockVariable {
	id: string;
	key: string;
	name: string;
	variableCollectionId: string;
	resolvedType: string;
	scopes: string[];
	codeSyntax?: { WEB?: string };
	remote?: boolean;
	hiddenFromPublishing?: boolean;
	valuesByMode: Record<string, Any>;
}

export class MockFigma {
	readonly log: string[] = [];
	readonly loaded = new Set<string>();
	readonly nodes = new Map<string, MockNode>();
	readonly root: MockNode;
	currentPage: MockNode;
	editorType: string;
	fileKey: string | undefined;
	commitUndoCount = 0;
	zoomed: MockNode[][] = [];
	images: Array<{
		hash: string;
		size: number;
		width?: number;
		height?: number;
	}> = [];
	importedKeys: string[] = [];
	solidPaintCalls: Any[] = [];
	variables_: Map<string, MockVariable> = new Map();
	collections_: Map<string, Any> = new Map();
	libraries: Array<{ libraryName: string; name: string; key: string }> = [];
	libraryVariables: Record<
		string,
		Array<{ key: string; resolvedType: string; name: string }>
	> = {};
	textStyles: Any[] = [];
	effectStyles: Any[] = [];
	private next = 1;
	readonly opts: MockOptions;

	constructor(opts: MockOptions = {}) {
		this.opts = opts;
		this.editorType = opts.editorType ?? "figma";
		this.fileKey =
			opts.fileKey === null ? undefined : (opts.fileKey ?? "file-a");
		this.root = new MockNode(this, "DOCUMENT", "0:0");
		this.root.name = opts.fileName ?? "Test file";
		this.root.documentColorProfile = "SRGB";
		this.currentPage = this.addPage("Page 1");
	}

	newId(): string {
		return `1:${this.next++}`;
	}

	addPage(name: string, loaded = true): MockNode {
		const p = new MockNode(this, "PAGE", this.newId());
		p.name = name;
		p._loaded = loaded;
		this.root._children.push(p);
		p.parent = this.root;
		this.nodes.set(p.id, p);
		return p;
	}

	private make(type: string): MockNode {
		const n = new MockNode(this, type, this.newId());
		this.nodes.set(n.id, n);
		// Like Figma: a new node starts on the current page at (0, 0) until it is appended.
		this.currentPage._children.push(n);
		n.parent = this.currentPage;
		if (type === "FRAME") {
			n.fills = [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }];
			n.clipsContent = true;
		}
		return n;
	}

	/** A node placed somewhere by a test (not through a create* call the scripts make). */
	addNode(type: string, name: string, parent: MockNode): MockNode {
		const n = new MockNode(this, type, this.newId());
		n.name = name;
		this.nodes.set(n.id, n);
		parent.appendChild(n);
		return n;
	}

	// ---- the API surface the scripts call
	async getNodeByIdAsync(id: string): Promise<MockNode | null> {
		await this.opts.onGetNode?.(id);
		const n = this.nodes.get(id);
		// Like Figma: a removed node (or one under a removed ancestor) is gone.
		return n && !n.removed ? n : null;
	}
	async listAvailableFontsAsync(): Promise<
		Array<{ fontName: { family: string; style: string } }>
	> {
		return (this.opts.fonts ?? [{ family: "Inter", style: "Regular" }]).map(
			(f) => ({ fontName: f }),
		);
	}
	async loadFontAsync(f: { family: string; style: string }): Promise<void> {
		const key = `${f.family}|${f.style}`;
		this.log.push(`loadFont:${key}`);
		if (this.opts.fontGate) await this.opts.fontGate;
		if (this.opts.hangingFonts?.includes(key)) return new Promise<void>(() => {});
		if (this.opts.failingFonts?.includes(key))
			throw new Error(`font ${key} not available`);
		this.loaded.add(key);
	}
	createFrame(): MockNode {
		return this.make("FRAME");
	}
	createRectangle(): MockNode {
		return this.make("RECTANGLE");
	}
	createText(): MockNode {
		return this.make("TEXT");
	}
	createSection(): MockNode {
		return this.make("SECTION");
	}
	createNodeFromSvg(markup: string): MockNode {
		if (this.opts.svgFailMarker && markup.includes(this.opts.svgFailMarker))
			throw new Error("Failed to parse SVG");
		const n = this.make("FRAME");
		const w = /width="([\d.]+)"/.exec(markup);
		const h = /height="([\d.]+)"/.exec(markup);
		n.width = w ? Number(w[1]) : 24;
		n.height = h ? Number(h[1]) : 24;
		const v = new MockNode(this, "VECTOR", this.newId());
		this.nodes.set(v.id, v);
		v.name = "Vector";
		const fill = /fill="rgb\((\d+), ?(\d+), ?(\d+)\)"/.exec(markup);
		v.fills = fill
			? [
					{
						type: "SOLID",
						color: {
							r: Number(fill[1]) / 255,
							g: Number(fill[2]) / 255,
							b: Number(fill[3]) / 255,
						},
						opacity: 1,
					},
				]
			: [];
		v.strokes = [];
		n._children.push(v);
		v.parent = n;
		return n;
	}
	createImage(bytes: Uint8Array): { hash: string } {
		if (
			bytes.length >= 3 &&
			bytes[0] === 0x42 &&
			bytes[1] === 0x41 &&
			bytes[2] === 0x44
		)
			throw new Error("Image type is unsupported");
		const hash = `hash${this.images.length + 1}`;
		const isPng =
			bytes.length >= 24 &&
			bytes[1] === 0x50 &&
			bytes[2] === 0x4e &&
			bytes[3] === 0x47;
		const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		this.images.push({
			hash,
			size: bytes.length,
			...(isPng ? { width: dv.getUint32(16), height: dv.getUint32(20) } : {}),
		});
		return { hash };
	}
	base64Decode(b64: string): Uint8Array {
		return new Uint8Array(Buffer.from(b64, "base64"));
	}
	base64Encode(bytes: Uint8Array): string {
		return Buffer.from(bytes).toString("base64");
	}
	commitUndo(): void {
		this.commitUndoCount++;
		this.log.push("commitUndo");
	}
	readonly viewport = {
		scrollAndZoomIntoView: (nodes: MockNode[]) => {
			this.zoomed.push(nodes);
		},
	};
	readonly util = {
		solidPaint: (color: Any, overrides?: Any) => {
			this.solidPaintCalls.push(color);
			if (this.opts.solidPaintThrows)
				throw new Error("mock: solidPaint refused");
			if (typeof color === "string")
				return {
					type: "SOLID",
					color: { r: 0.5, g: 0.5, b: 0.5 },
					opacity: overrides?.opacity ?? 1,
					via: `css:${color}`,
				};
			return {
				type: "SOLID",
				color: { r: color.r, g: color.g, b: color.b },
				opacity: overrides?.opacity ?? 1,
				via: `space:${color.space}`,
			};
		},
	};
	readonly variables = {
		getLocalVariablesAsync: async () =>
			[...this.variables_.values()].filter((v) => !v.remote),
		getLocalVariableCollectionsAsync: async () =>
			[...this.collections_.values()].filter((c) => !c.remote),
		getVariableByIdAsync: async (id: string) => this.variables_.get(id) ?? null,
		getVariableCollectionByIdAsync: async (id: string) =>
			this.collections_.get(id) ?? null,
		setBoundVariableForPaint: (
			paint: Any,
			field: string,
			v: { id: string },
		) => ({
			...paint,
			boundVariables: { [field]: { type: "VARIABLE_ALIAS", id: v.id } },
		}),
		setBoundVariableForEffect: (
			effect: Any,
			field: string,
			v: { id: string },
		) => ({
			...effect,
			boundVariables: {
				...(effect.boundVariables ?? {}),
				[field]: { type: "VARIABLE_ALIAS", id: v.id },
			},
		}),
		importVariableByKeyAsync: async (key: string) => {
			this.importedKeys.push(key);
			if (key.startsWith("bad")) throw new Error("import failed");
			const v: MockVariable = {
				id: `lib:${key}`,
				key,
				name: `lib/${key}`,
				variableCollectionId: "libcol",
				resolvedType: "COLOR",
				scopes: ["ALL_SCOPES"],
				remote: true,
				valuesByMode: { m1: { r: 0, g: 0, b: 0, a: 1 } },
			};
			this.variables_.set(v.id, v);
			return v;
		},
	};
	readonly teamLibrary = {
		getAvailableLibraryVariableCollectionsAsync: async () => this.libraries,
		getVariablesInLibraryCollectionAsync: async (key: string) =>
			this.libraryVariables[key] ?? [],
	};
	async getLocalTextStylesAsync(): Promise<Any[]> {
		return this.textStyles;
	}
	async getLocalEffectStylesAsync(): Promise<Any[]> {
		return this.effectStyles;
	}

	/** Top-level nodes on a page that carry the import tag. */
	tagged(page: MockNode = this.currentPage): MockNode[] {
		return page._children.filter((n) => n._pluginData.has("fhImport"));
	}
	byName(name: string): MockNode | undefined {
		return [...this.nodes.values()].find((n) => n.name === name && !n.removed);
	}
}

export interface HostCall {
	label: string;
	code: string;
	timeoutMs: number | undefined;
	fileKey: string | undefined;
}

/**
 * The source scan Figma's plugin sandbox runs before evaluating (realms-shim's
 * rejectDangerousSources; the import case is confirmed live in .notes/parity/live-results.md): it
 * looks at the raw text, so a match inside a string literal still refuses the whole script.
 * Written here independently of src/core/html-import/sandbox-source.ts, so a gap there fails tests.
 */
const SANDBOX_SOURCE_CHECKS: ReadonlyArray<[RegExp, string]> = [
	[/<!--|-->/, "possible html comment syntax rejected"],
	[/\bimport\s*(?:\(|\/[/*])/, "possible import expression rejected"],
	[/\beval\s*(?:\(|\/[/*])/, "possible direct eval expression rejected"],
];

export function sandboxSourceProblem(source: string): string | null {
	for (const [re, what] of SANDBOX_SOURCE_CHECKS) {
		const i = source.search(re);
		if (i !== -1) return `${what} around line ${source.slice(0, i).split("\n").length}`;
	}
	return null;
}

/** Runs scripts the way code.js does: `(async function(){ … })()` in one persistent sandbox. */
export class PluginHost {
	readonly context: vm.Context;
	constructor(readonly figma: MockFigma) {
		// Figma's plugin sandbox has timers (code.js and the import scripts' deadlines use them).
		this.context = vm.createContext({ figma, console, setTimeout, clearTimeout });
	}

	async run(code: string, timeoutMs?: number): Promise<Any> {
		const wrapped = `(async function() {\n${code}\n})()`;
		// Like Figma: the source scan refuses the script before anything runs.
		const refused = sandboxSourceProblem(wrapped);
		if (refused) return { success: false, error: `Syntax error: ${refused}` };
		let promise: Promise<unknown>;
		try {
			promise = vm.runInContext(wrapped, this.context) as Promise<unknown>;
		} catch (e) {
			return { success: false, error: `Syntax error: ${(e as Error).message}` };
		}
		const envelope = async () => {
			try {
				const result = await promise;
				return {
					success: true,
					result:
						result === undefined
							? undefined
							: JSON.parse(JSON.stringify(result)),
					fileContext: {
						fileName: this.figma.root.name,
						fileKey: this.figma.fileKey ?? null,
					},
				};
			} catch (e) {
				const err = e as Error;
				return {
					success: false,
					error: `${err?.name ?? "Error"}: ${err?.message ?? String(e)}`,
				};
			}
		};
		if (timeoutMs === undefined) return envelope();
		// Like code.js: the plugin-side timeout resolves an envelope; the script keeps running.
		return Promise.race([
			envelope(),
			new Promise((resolve) =>
				setTimeout(
					() =>
						resolve({
							success: false,
							error: `Error: Execution timed out after ${timeoutMs}ms`,
						}),
					timeoutMs,
				),
			),
		]);
	}
}

export function scriptLabel(code: string): string {
	const m = /^\/\/ HTML import: (.*)$/m.exec(code);
	return m ? (m[1] as string) : "";
}

/**
 * A connector over one or more mock files: calls with a fileKey go to that file, others to the
 * active one. `realTimeouts` applies the plugin-side timeout (ms) instead of waiting forever.
 */
export class FakeBridge {
	readonly hosts = new Map<string, PluginHost>();
	active: string;
	readonly calls: HostCall[] = [];
	/** Replace or decorate the envelope a call returns (after the script ran). */
	envelopeHook?: (call: HostCall, env: Any, index: number) => Any;
	/** Reject instead of running (connector-level failures). */
	rejectHook?: (call: HostCall, index: number) => Error | null;
	/** Override the plugin-side timeout per call (ms). */
	timeoutHook?: (call: HostCall) => number | undefined;

	constructor(figmas: MockFigma[]) {
		for (const f of figmas) this.hosts.set(f.fileKey ?? "", new PluginHost(f));
		this.active = figmas[0]?.fileKey ?? "";
	}

	host(fileKey?: string): PluginHost {
		const h = this.hosts.get(fileKey ?? this.active);
		if (!h) throw new Error(`No WebSocket client connected for ${fileKey}`);
		return h;
	}

	connector(): PluginConnector & { executeCodeViaUI: jest.Mock } {
		const exec = jest.fn(
			async (code: string, timeoutMs?: number, fileKey?: string) => {
				const call: HostCall = {
					label: scriptLabel(code),
					code,
					timeoutMs,
					fileKey,
				};
				const index = this.calls.length;
				this.calls.push(call);
				const rej = this.rejectHook?.(call, index);
				if (rej) throw rej;
				const env = await this.host(fileKey).run(
					code,
					this.timeoutHook?.(call),
				);
				return this.envelopeHook ? this.envelopeHook(call, env, index) : env;
			},
		);
		return { executeCodeViaUI: exec };
	}

	labels(): string[] {
		return this.calls.map((c) => c.label);
	}
}

/** Runs one script against a mock directly and returns the envelope. */
export function runScript(
	figma: MockFigma,
	code: string,
	host?: PluginHost,
): Promise<Any> {
	return (host ?? new PluginHost(figma)).run(code);
}
