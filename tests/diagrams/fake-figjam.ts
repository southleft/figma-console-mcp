/**
 * FakeFigJam: an in-memory subset of the Figma Plugin API for running the
 * generated diagram scripts in Jest (spec §21.1). Not a test file.
 *
 * Scripts run with `new AsyncFunction("figma", "setTimeout", "Date", code)`,
 * the same shape as tests/phase2-tools.test.ts, with the timer and clock
 * injected so yields and deadlines are observable.
 *
 * Geometry follows the Plugin API: x/y are relative to the nearest SECTION,
 * FRAME or PAGE ancestor (groups don't define a coordinate space), appending a
 * node keeps its relative x/y, and absolute bounds add up container offsets.
 * Text is measured with the server's estimator (advance × size), wrapping
 * under textAutoResize "HEIGHT". Line height follows the text's lineHeight:
 * AUTO is 1.21 em (TEXT nodes' default), shape text defaults to 150 % with
 * -1.1 % letter spacing, as FigJam's TextSublayer does (probed 2026-11-28).
 *
 * Defaults follow the live probe of 2026-11-27 (.notes/parity/live-results.md):
 * a new shape is a 176×176 ELLIPSE with Inter Medium 16 text and never grows
 * to fit its text; a new connector is ELBOWED, strokeWeight 4, #757575, no
 * dash, end cap ARROW_LINES, and its text's fontName is { family: "", style: "" }
 * (unloadable, so a label needs fontName set first); a floating end reads back
 * as { endpointNodeId: <page id>, position } in page coordinates; a new
 * createTable(2, 2) is 384×128 with Inter Medium 16 cells; a connector's SVG
 * export is outlined, filled paths split around the label.
 */

import { predictRoute, selfLoopRoute } from "../../src/core/diagrams/layout/routes";
import type { Point, Rect } from "../../src/core/diagrams/layout/types";
import type { LineType, TextRun } from "../../src/core/diagrams/model";
import { LINE_HEIGHT_EM, measureWidth, wrapEstimate } from "../../src/core/diagrams/text-estimate";

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export interface FailRule {
	method: string;
	/** 1-based call number among matching calls; default 1. */
	nth?: number;
	/** Only count calls involving a node of this type (the created or appended node). */
	type?: string;
	message?: string;
}

/**
 * Endpoint refusals: a node type ("SECTION", "TABLE", "TEXT", "SHAPE_WITH_TEXT", …)
 * or a role ("TEXT_LIKE": no-fill/no-stroke shape; "GROUP_CHILD": inside a group).
 */
export type RejectRule = { type: string; magnet?: "AUTO" | "SIDE" };

export interface FakeFigJamOptions {
	editorType?: string;
	fileName?: string;
	/** undefined → figma.fileKey is undefined (no private API). */
	fileKey?: string;
	viewport?: { x: number; y: number; width: number; height: number };
	/** "Family/Style" strings whose loadFontAsync rejects. */
	fontFailures?: string[];
	reject?: RejectRule[];
	rejectCurvedSideMagnets?: boolean;
	rejectSelfLoops?: boolean;
	noRectangle?: boolean;
	noLine?: boolean;
	failOn?: FailRule[];
	/** Clock behind the script's Date.now(). */
	clock?: () => number;
	/** Called on every instrumented API call (e.g. to advance a fake clock), with the node it acts on (the child for appendChild/insertChild). */
	onCall?: (method: string, node: FakeNode | null) => void;
	floatingSpace?: "absolute" | "parent";
	defaultConnectorWeight?: number;
	/** A different route than predictRoute, per connector (simulates FigJam routing differently). */
	routeOverride?: (c: FakeNode) => Point[] | null;
	exportFails?: (c: FakeNode) => boolean;
	/** The export never settles, as FigJam's sometimes doesn't for freshly built connectors (found live). */
	exportHangs?: (c: FakeNode) => boolean;
	/** loadFontAsync never settles for this font. */
	fontLoadHangs?: (f: FontName) => boolean;
	/** Real-time cap for the script's timers with a delay (default 50 ms), so a stall test doesn't wait out the budget. */
	timerCapMs?: number;
	/** Export a stroked centerline (an older SVG shape) instead of FigJam's outlined fills. */
	exportStrokedCenterline?: boolean;
	/** Called before each export resolves (e.g. to advance a fake clock: a slow export). */
	onExport?: (c: FakeNode) => void;
	groupFails?: boolean;
	/** Single-line table row height at 14 px (default: FigJam's, 1.5 em of text plus 20 px above and below). */
	tableRowHeight?: number;
	/** Horizontal text inset inside a table cell, both sides together (default 40, FigJam's: live probe 2026-11-28). */
	tableCellInsetX?: number;
}

const SIDES = new Set(["TOP", "BOTTOM", "LEFT", "RIGHT"]);
/** ShapeWithText types FigJam never sizes below 80 × 80. */
const MIN_80_SHAPES = new Set([
	"ENG_DATABASE", "ENG_QUEUE", "ENG_FILE", "ENG_FOLDER", "PREDEFINED_PROCESS", "DOCUMENT_SINGLE", "DOCUMENT_MULTIPLE", "MANUAL_INPUT",
	"CHEVRON", "PLUS", "ARROW_LEFT", "ARROW_RIGHT", "SUMMING_JUNCTION", "OR", "SPEECH_BUBBLE", "INTERNAL_STORAGE",
]);
/** A new connector's label font, as FigJam reports it: loadFontAsync rejects it. */
export const CONNECTOR_DEFAULT_FONT = { family: "", style: "" };
/** FigJam's table cell padding above and below the text (384×128 for a new 2×2 table at 16 px). */
const TABLE_PAD_Y = (64 - 1.5 * 16) / 2;
const CONTAINER_TYPES = new Set(["SECTION", "FRAME", "PAGE", "DOCUMENT"]);

export interface Paint {
	type: string;
	color?: { r: number; g: number; b: number };
	opacity?: number;
	visible?: boolean;
}

export interface FontName {
	family: string;
	style: string;
}

type Endpoint =
	| { endpointNodeId: string; magnet: string }
	| { endpointNodeId: string; position: { x: number; y: number } }
	| { position: { x: number; y: number } };

function solid(hex: string): Paint {
	return { type: "SOLID", color: { r: parseInt(hex.slice(1, 3), 16) / 255, g: parseInt(hex.slice(3, 5), 16) / 255, b: parseInt(hex.slice(5, 7), 16) / 255 }, opacity: 1 };
}

export function paintHex(paints: readonly Paint[] | undefined): string | null {
	const p = paints?.find((x) => x.type === "SOLID" && x.visible !== false && x.color);
	if (!p || !p.color) return null;
	const h = (v: number) => Math.round(v * 255).toString(16).padStart(2, "0").toUpperCase();
	return `#${h(p.color.r)}${h(p.color.g)}${h(p.color.b)}`;
}

// ---------------------------------------------------------------------------
// Text
// ---------------------------------------------------------------------------

export type LineHeight = { unit: "AUTO" } | { unit: "PERCENT" | "PIXELS"; value: number };
export type LetterSpacing = { unit: "PERCENT" | "PIXELS"; value: number };
/** FigJam's ShapeWithText text defaults (live probe 2026-11-28). */
export const SHAPE_TEXT_LINE_HEIGHT: LineHeight = { unit: "PERCENT", value: 150 };
export const SHAPE_TEXT_LETTER_SPACING: LetterSpacing = { unit: "PERCENT", value: -1.1 };

export class FakeText {
	private _characters = "";
	private _fontName: FontName;
	fontSize = 16;
	lineHeight: LineHeight = { unit: "AUTO" };
	letterSpacing: LetterSpacing = { unit: "PERCENT", value: 0 };
	fills: Paint[] = [solid("#1E1E1E")];
	hyperlink: { type: string; value: string } | null = null;
	ranges: Array<{ start: number; end: number; font: FontName }> = [];

	constructor(
		private readonly fj: FakeFigJam,
		font: FontName,
		private readonly owner: FakeNode | null,
	) {
		this._fontName = { ...font };
	}

	get fontName(): FontName {
		return { ...this._fontName };
	}

	set fontName(f: FontName) {
		this.fj.call("fontName", this.owner);
		if (!this.fj.isLoaded(f)) throw new Error(`Cannot use unloaded font "${f.family} ${f.style}". Please call figma.loadFontAsync first.`);
		this._fontName = { family: f.family, style: f.style };
		this.ranges = [];
	}

	get characters(): string {
		return this._characters;
	}

	set characters(s: string) {
		this.fj.call("characters", this.owner);
		if (!this.fj.isLoaded(this._fontName)) throw new Error(`Cannot write to node with unloaded font "${this._fontName.family} ${this._fontName.style}"`);
		this._characters = String(s);
		this.ranges = [];
	}

	setRangeFontName(start: number, end: number, f: FontName): void {
		this.fj.call("setRangeFontName", this.owner);
		if (start < 0 || end > this._characters.length || start >= end) throw new Error("Invalid range");
		if (!this.fj.isLoaded(f)) throw new Error("Cannot use unloaded font");
		this.ranges.push({ start, end, font: { ...f } });
	}

	isBold(): boolean {
		return /bold/i.test(this._fontName.style);
	}

	runs(): TextRun[] {
		return this.ranges.filter((r) => /bold/i.test(r.font.style)).map((r) => ({ start: r.start, end: r.end, bold: true }));
	}

	/** Width of the widest line with no wrapping. */
	naturalWidth(): number {
		const font = this.isBold() ? "bold" : "medium";
		let w = 0;
		let base = 0;
		for (const line of this._characters.split("\n")) {
			w = Math.max(w, measureWidth(line, this.fontSize, font, this.runs(), base));
			base += line.length + 1;
		}
		return w;
	}

	lineCount(wrapWidth: number): number {
		return Math.max(1, wrapEstimate(this._characters, wrapWidth, this.fontSize, this.isBold() ? "bold" : "medium", this.runs()).length);
	}

	/** One line's height under the current lineHeight. */
	linePitch(): number {
		const lh = this.lineHeight;
		if (lh.unit === "PERCENT") return (lh.value / 100) * this.fontSize;
		if (lh.unit === "PIXELS") return lh.value;
		return LINE_HEIGHT_EM * this.fontSize;
	}

	height(wrapWidth: number): number {
		return this.lineCount(wrapWidth) * this.linePitch();
	}

	clone(owner: FakeNode): FakeText {
		const t = new FakeText(this.fj, this._fontName, owner);
		t._characters = this._characters;
		t.fontSize = this.fontSize;
		t.lineHeight = { ...this.lineHeight };
		t.letterSpacing = { ...this.letterSpacing };
		t.fills = this.fills.map((p) => ({ ...p }));
		t.hyperlink = this.hyperlink ? { ...this.hyperlink } : null;
		t.ranges = this.ranges.map((r) => ({ ...r, font: { ...r.font } }));
		return t;
	}
}

// ---------------------------------------------------------------------------
// Nodes
// ---------------------------------------------------------------------------

export interface FakeCell {
	text: FakeText;
	fills: Paint[];
}

export class FakeNode {
	name = "";
	parent: FakeNode | null = null;
	children: FakeNode[] = [];
	removed = false;
	fills: Paint[] = [];
	strokes: Paint[] = [];
	strokeWeight = 1;
	dashPattern: number[] = [];
	opacity = 1;
	locked = false;
	cornerRadius = 0;
	readonly pluginData = new Map<string, string>();
	// Shape / sticky / connector text sublayer.
	text: FakeText | null = null;
	shapeType = "SQUARE";
	isWideWidth = false;
	// TEXT nodes
	textAutoResize: "NONE" | "WIDTH_AND_HEIGHT" | "HEIGHT" = "WIDTH_AND_HEIGHT";
	textAlignHorizontal = "LEFT";
	// Connector
	connectorLineType: "ELBOWED" | "STRAIGHT" | "CURVED" = "ELBOWED";
	connectorStartStrokeCap = "NONE";
	connectorEndStrokeCap = "ARROW_LINES";
	private _start: Endpoint = { position: { x: 0, y: 0 } };
	private _end: Endpoint = { position: { x: 0, y: 0 } };
	// Table
	numRows = 0;
	numColumns = 0;
	cells: FakeCell[][] = [];
	columnWidths: number[] = [];
	selection: FakeNode[] = [];

	protected _x = 0;
	protected _y = 0;
	protected _w = 100;
	protected _h = 100;

	constructor(
		readonly fj: FakeFigJam,
		readonly id: string,
		readonly type: string,
	) {}

	// ---- geometry ----

	/** The ancestor whose space x/y are in (groups are transparent). */
	coordParent(): FakeNode | null {
		let p = this.parent;
		while (p && !CONTAINER_TYPES.has(p.type)) p = p.parent;
		return p;
	}

	/** Page-absolute position of this node's own coordinate space origin (for containers). */
	originAbs(): Point {
		if (this.type === "PAGE" || this.type === "DOCUMENT") return { x: 0, y: 0 };
		const p = this.coordParent();
		const po = p ? p.originAbs() : { x: 0, y: 0 };
		return { x: po.x + this.x, y: po.y + this.y };
	}

	get x(): number {
		if (this.type === "GROUP") return this.groupBox().x;
		if (this.type === "CONNECTOR") return this.connectorBox().x - this.parentAbs().x;
		return this._x;
	}

	set x(v: number) {
		if (this.type === "GROUP") {
			const dx = v - this.x;
			for (const c of this.children) c.x = c.x + dx;
			return;
		}
		this._x = v;
	}

	get y(): number {
		if (this.type === "GROUP") return this.groupBox().y;
		if (this.type === "CONNECTOR") return this.connectorBox().y - this.parentAbs().y;
		return this._y;
	}

	set y(v: number) {
		if (this.type === "GROUP") {
			const dy = v - this.y;
			for (const c of this.children) c.y = c.y + dy;
			return;
		}
		this._y = v;
	}

	get width(): number {
		switch (this.type) {
			case "GROUP":
				return this.groupBox().w;
			case "CONNECTOR":
				return this.connectorBox().w;
			case "STICKY":
				return this.isWideWidth ? 480 : 240;
			case "TABLE":
				return this.columnWidths.reduce((a, b) => a + b, 0);
			case "TEXT":
				return this.textAutoResize === "WIDTH_AND_HEIGHT" ? (this.text as FakeText).naturalWidth() : this._w;
			default:
				return this._w;
		}
	}

	get height(): number {
		switch (this.type) {
			case "GROUP":
				return this.groupBox().h;
			case "CONNECTOR":
				return this.connectorBox().h;
			case "STICKY":
				return 240;
			case "TABLE":
				return this.rowHeights().reduce((a, b) => a + b, 0);
			case "TEXT": {
				const t = this.text as FakeText;
				if (this.textAutoResize === "NONE") return this._h;
				return t.height(this.textAutoResize === "HEIGHT" ? this._w : 0);
			}
			default:
				return this._h;
		}
	}

	parentAbs(): Point {
		const p = this.coordParent();
		return p ? p.originAbs() : { x: 0, y: 0 };
	}

	get absoluteTransform(): [[number, number, number], [number, number, number]] {
		const a = this.parentAbs();
		return [
			[1, 0, a.x + this.x],
			[0, 1, a.y + this.y],
		];
	}

	absRect(): Rect {
		const a = this.parentAbs();
		return { x: a.x + this.x, y: a.y + this.y, w: this.width, h: this.height };
	}

	get absoluteBoundingBox(): { x: number; y: number; width: number; height: number } | null {
		if (this.type === "PAGE" || this.type === "DOCUMENT") return null;
		const r = this.absRect();
		return { x: r.x, y: r.y, width: r.w, height: r.h };
	}

	get absoluteRenderBounds(): { x: number; y: number; width: number; height: number } | null {
		// Not available on FigJam connectors (live probe 2026-11-27).
		if (this.type === "CONNECTOR") return null;
		return this.absoluteBoundingBox;
	}

	resize(w: number, h: number): void {
		this.fj.call("resize", this);
		if (!(w >= 0.01) || !(h >= 0) || !Number.isFinite(w) || !Number.isFinite(h)) throw new Error("Invalid size");
		// FigJam clamps 16 shapeTypes to at least 80 × 80 (live probe 2026-11-28).
		const floor = this.type === "SHAPE_WITH_TEXT" && MIN_80_SHAPES.has(this.shapeType) ? 80 : 0;
		this._w = Math.max(w, floor);
		this._h = Math.max(h, floor);
	}

	resizeWithoutConstraints(w: number, h: number): void {
		this.fj.call("resizeWithoutConstraints", this);
		this._w = w;
		this._h = h;
	}

	private groupBox(): Rect {
		const rects = this.children.filter((c) => !c.removed).map((c) => ({ x: c.x, y: c.y, w: c.width, h: c.height }));
		if (!rects.length) return { x: 0, y: 0, w: 0, h: 0 };
		const x = Math.min(...rects.map((r) => r.x));
		const y = Math.min(...rects.map((r) => r.y));
		return { x, y, w: Math.max(...rects.map((r) => r.x + r.w)) - x, h: Math.max(...rects.map((r) => r.y + r.h)) - y };
	}

	// ---- TEXT nodes: the text API lives on the node itself ----

	private ownText(): FakeText {
		if (this.type !== "TEXT" || !this.text) throw new Error(`${this.type} has no text properties`);
		return this.text;
	}

	get characters(): string {
		return this.ownText().characters;
	}

	set characters(v: string) {
		this.ownText().characters = v;
	}

	get fontName(): FontName {
		return this.ownText().fontName;
	}

	set fontName(f: FontName) {
		this.ownText().fontName = f;
	}

	get fontSize(): number {
		return this.ownText().fontSize;
	}

	set fontSize(v: number) {
		this.ownText().fontSize = v;
	}

	get lineHeight(): LineHeight {
		return { ...this.ownText().lineHeight };
	}

	set lineHeight(v: LineHeight) {
		this.ownText().lineHeight = v.unit === "AUTO" ? { unit: "AUTO" } : { unit: v.unit, value: v.value };
	}

	get letterSpacing(): LetterSpacing {
		return { ...this.ownText().letterSpacing };
	}

	set letterSpacing(v: LetterSpacing) {
		this.ownText().letterSpacing = { unit: v.unit, value: v.value };
	}

	get hyperlink(): { type: string; value: string } | null {
		return this.ownText().hyperlink;
	}

	set hyperlink(v: { type: string; value: string } | null) {
		this.ownText().hyperlink = v;
	}

	setRangeFontName(start: number, end: number, f: FontName): void {
		this.ownText().setRangeFontName(start, end, f);
	}

	// ---- connectors ----

	/** A floating end reads back with the page's id, as FigJam does. */
	private readBack(ep: Endpoint): Endpoint {
		const copy = JSON.parse(JSON.stringify(ep)) as Endpoint;
		if (!("endpointNodeId" in copy)) {
			let p: FakeNode | null = this.parent;
			while (p && p.type !== "PAGE") p = p.parent;
			return { endpointNodeId: (p ?? this.fj.currentPage).id, position: copy.position };
		}
		return copy;
	}

	get connectorStart(): Endpoint {
		return this.readBack(this._start);
	}

	set connectorStart(v: Endpoint) {
		this._start = this.fj.validateEndpoint(this, v, "start");
	}

	get connectorEnd(): Endpoint {
		return this.readBack(this._end);
	}

	set connectorEnd(v: Endpoint) {
		this._end = this.fj.validateEndpoint(this, v, "end");
	}

	endpoints(): { start: Endpoint; end: Endpoint } {
		return { start: this._start, end: this._end };
	}

	route(): Point[] {
		const o = this.fj.opts.routeOverride?.(this);
		if (o) return o;
		const a = this.fj.endpointGeometry(this, this._start);
		const b = this.fj.endpointGeometry(this, this._end);
		const lt: LineType = this.connectorLineType === "STRAIGHT" ? "straight" : this.connectorLineType === "CURVED" ? "curved" : "elbowed";
		if (a.rect && b.rect) {
			if (a.nodeId === b.nodeId) return selfLoopRoute(a.rect);
			return predictRoute(lt, { rect: a.rect, magnet: a.magnet as never }, { rect: b.rect, magnet: b.magnet as never });
		}
		return [a.point, b.point];
	}

	private connectorBox(): Rect {
		const pts = this.route();
		const xs = pts.map((p) => p.x);
		const ys = pts.map((p) => p.y);
		const x = Math.min(...xs);
		const y = Math.min(...ys);
		return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
	}

	get attachedConnectors(): FakeNode[] {
		return this.fj.allNodes().filter((c) => {
			if (c.type !== "CONNECTOR" || c.removed) return false;
			const { start, end } = c.endpoints();
			return ("endpointNodeId" in start && start.endpointNodeId === this.id) || ("endpointNodeId" in end && end.endpointNodeId === this.id);
		});
	}

	async exportAsync(settings: { format: string }): Promise<string> {
		this.fj.call("exportAsync", this);
		if (this.fj.opts.exportHangs?.(this)) return new Promise<string>(() => {});
		if (this.fj.opts.exportFails?.(this)) throw new Error("export failed");
		if (settings.format !== "SVG_STRING") throw new Error("unsupported format");
		this.fj.opts.onExport?.(this);
		const bb = this.absoluteBoundingBox as { x: number; y: number; width: number; height: number };
		if (this.type !== "CONNECTOR") return `<svg width="${bb.width}" height="${bb.height}" viewBox="0 0 ${bb.width} ${bb.height}" xmlns="http://www.w3.org/2000/svg"></svg>`;
		const stroke = paintHex(this.strokes) ?? "#1E1E1E";
		if (this.fj.opts.exportStrokedCenterline) {
			const pad = this.strokeWeight / 2;
			const pts = this.route().map((p) => ({ x: p.x - bb.x + pad, y: p.y - bb.y + pad }));
			const d = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x} ${p.y}`).join(" ");
			const w = bb.width + 2 * pad;
			const h = bb.height + 2 * pad;
			return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="${d}" stroke="${stroke}" stroke-width="${this.strokeWeight}" fill="none"/></svg>`;
		}
		const text = this.text && this.text.characters ? this.text : null;
		return connectorSvg(this.route(), this.strokeWeight, stroke, this.connectorEndStrokeCap, text ? { w: text.naturalWidth(), h: text.height(0), color: paintHex(text.fills) ?? "#1E1E1E" } : null);
	}

	// ---- tables ----

	cellAt(r: number, c: number): FakeCell {
		this.fj.call("cellAt", this);
		if (r < 0 || c < 0 || r >= this.numRows || c >= this.numColumns) throw new Error("cell out of range");
		return this.cells[r][c];
	}

	resizeColumn(i: number, w: number): void {
		this.fj.call("resizeColumn", this);
		this.columnWidths[i] = Math.max(64, w); // FigJam's minimum column width (live probe 2026-11-28)
	}

	rowHeights(): number[] {
		const padY = this.fj.opts.tableRowHeight !== undefined ? (this.fj.opts.tableRowHeight - 1.5 * 14) / 2 : TABLE_PAD_Y;
		const inset = this.fj.opts.tableCellInsetX ?? 40;
		return this.cells.map((row) => {
			let h = 0;
			row.forEach((cell, ci) => {
				const lh = cell.text.linePitch();
				const lines = cell.text.lineCount(Math.max(1, this.columnWidths[ci] - inset));
				h = Math.max(h, lines * lh + 2 * padY);
			});
			return h;
		});
	}

	// ---- tree ----

	appendChild(child: FakeNode): void {
		this.insertChild(this.children.length, child, "appendChild");
	}

	insertChild(index: number, child: FakeNode, method = "insertChild"): void {
		this.fj.call(method, child);
		if (child === this) throw new Error("Cannot append a node to itself");
		if (child.parent) {
			const i = child.parent.children.indexOf(child);
			if (i >= 0) child.parent.children.splice(i, 1);
		}
		this.children.splice(Math.max(0, Math.min(index, this.children.length)), 0, child);
		child.parent = this;
	}

	remove(): void {
		this.fj.call("remove", this);
		if (this.removed) throw new Error("The node has been removed");
		if (this.parent) {
			const i = this.parent.children.indexOf(this);
			if (i >= 0) this.parent.children.splice(i, 1);
		}
		this.parent = null;
		const mark = (n: FakeNode) => {
			n.removed = true;
			for (const c of n.children) mark(c);
		};
		mark(this);
		this.fj.events.push(`remove:${this.type}`);
	}

	findAll(cb?: (n: FakeNode) => boolean): FakeNode[] {
		const out: FakeNode[] = [];
		const walk = (n: FakeNode) => {
			for (const c of n.children) {
				if (!cb || cb(c)) out.push(c);
				walk(c);
			}
		};
		walk(this);
		return out;
	}

	findAllWithCriteria(criteria: { types?: string[]; sharedPluginData?: { namespace: string; keys?: string[] } }): FakeNode[] {
		return this.findAll((n) => {
			if (criteria.types && !criteria.types.includes(n.type)) return false;
			const spd = criteria.sharedPluginData;
			if (spd) {
				const keys = spd.keys ?? n.getSharedPluginDataKeys(spd.namespace);
				if (!keys.some((k) => n.getSharedPluginData(spd.namespace, k) !== "")) return false;
			}
			return true;
		});
	}

	// ---- plugin data ----

	getSharedPluginData(ns: string, key: string): string {
		return this.pluginData.get(`${ns}\u0000${key}`) ?? "";
	}

	setSharedPluginData(ns: string, key: string, value: string): void {
		this.fj.call("setSharedPluginData", this);
		if (typeof value !== "string") throw new Error("value must be a string");
		const k = `${ns}\u0000${key}`;
		if (value === "") this.pluginData.delete(k);
		else this.pluginData.set(k, value);
	}

	getSharedPluginDataKeys(ns: string): string[] {
		const prefix = `${ns}\u0000`;
		return [...this.pluginData.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
	}

	/** Copies the node, its descendants and all their plugin data under new ids, next to the original. */
	clone(): FakeNode {
		const copy = this.fj.copyNode(this);
		if (this.parent) {
			const i = this.parent.children.indexOf(this);
			this.parent.children.splice(i + 1, 0, copy);
			copy.parent = this.parent;
		}
		return copy;
	}

	/** Internal: copy fields onto `n` (used by FakeFigJam.copyNode). */
	copyInto(n: FakeNode): void {
		n.name = this.name;
		n.fills = this.fills.map((p) => ({ ...p }));
		n.strokes = this.strokes.map((p) => ({ ...p }));
		n.strokeWeight = this.strokeWeight;
		n.dashPattern = [...this.dashPattern];
		n.opacity = this.opacity;
		n.shapeType = this.shapeType;
		n.isWideWidth = this.isWideWidth;
		n.textAutoResize = this.textAutoResize;
		n.connectorLineType = this.connectorLineType;
		n.connectorStartStrokeCap = this.connectorStartStrokeCap;
		n.connectorEndStrokeCap = this.connectorEndStrokeCap;
		n._start = JSON.parse(JSON.stringify(this._start)) as Endpoint;
		n._end = JSON.parse(JSON.stringify(this._end)) as Endpoint;
		n._x = this._x;
		n._y = this._y;
		n._w = this._w;
		n._h = this._h;
		n.numRows = this.numRows;
		n.numColumns = this.numColumns;
		n.columnWidths = [...this.columnWidths];
		n.cells = this.cells.map((row) => row.map((c) => ({ text: c.text.clone(n), fills: c.fills.map((p) => ({ ...p })) })));
		if (this.text) n.text = this.text.clone(n);
		for (const [k, v] of this.pluginData) n.pluginData.set(k, v);
	}
}

// ---------------------------------------------------------------------------
// Connector SVG export, the way FigJam writes it (live probe 2026-11-27)
// ---------------------------------------------------------------------------

const K = 0.5523;
const fmt = (n: number) => String(Math.round(n * 1000) / 1000);
const pt = (p: Point) => `${fmt(p.x)} ${fmt(p.y)}`;

/**
 * FigJam exports a connector as outlined, filled paths: each straight run is a
 * closed outline `weight` thick (the first with a round start cap, like the
 * live `M2 18.5C0.89 …`), runs stop short of each rounded corner, the line is
 * split around its label, the arrowhead is filled outlines, and the label's
 * glyphs are filled paths in the text color. The SVG's (0, 0) is the corner of
 * everything drawn, so it overhangs the route's bounding box.
 */
export function connectorSvg(route: Point[], weight: number, stroke: string, endCap: string, label: { w: number; h: number; color: string } | null): string {
	const h = weight / 2;
	const radius = 6;
	const shapes: Array<{ d: string; fill: string; pts: Point[] }> = [];
	const segs: Array<{ a: Point; b: Point }> = [];
	for (let i = 0; i + 1 < route.length; i++) if (Math.hypot(route[i + 1].x - route[i].x, route[i + 1].y - route[i].y) > 0.01) segs.push({ a: route[i], b: route[i + 1] });
	if (!segs.length) return '<svg width="1" height="1" viewBox="0 0 1 1" fill="none" xmlns="http://www.w3.org/2000/svg"></svg>';
	// The label sits at the route's arc-length middle; the line has a gap there as wide as the label plus padding.
	let gap: { seg: number; from: number; to: number } | null = null;
	let labelBox: Rect | null = null;
	if (label) {
		const total = segs.reduce((n, s) => n + Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y), 0);
		let left = total / 2;
		for (let i = 0; i < segs.length; i++) {
			const len = Math.hypot(segs[i].b.x - segs[i].a.x, segs[i].b.y - segs[i].a.y);
			if (left <= len) {
				const t = left / len;
				const c = { x: segs[i].a.x + (segs[i].b.x - segs[i].a.x) * t, y: segs[i].a.y + (segs[i].b.y - segs[i].a.y) * t };
				const horizontal = Math.abs(segs[i].b.y - segs[i].a.y) < 0.01;
				const half = (horizontal ? label.w : label.h) / 2 + 6;
				gap = { seg: i, from: Math.max(0, left - half), to: Math.min(len, left + half) };
				labelBox = { x: c.x - label.w / 2, y: c.y - label.h / 2, w: label.w, h: label.h };
				break;
			}
			left -= len;
		}
	}
	const outline = (a: Point, b: Point, roundStart: boolean) => {
		const len = Math.hypot(b.x - a.x, b.y - a.y);
		if (len < 0.5) return;
		const d = { x: (b.x - a.x) / len, y: (b.y - a.y) / len };
		const n = { x: -d.y, y: d.x };
		const P = (base: Point, u: number, v: number) => ({ x: base.x + d.x * u + n.x * v, y: base.y + d.y * u + n.y * v });
		const s0 = P(a, 0, h);
		const pts = [s0, P(b, 0, h), P(b, 0, -h), P(a, 0, -h)];
		let path = `M${pt(s0)}`;
		if (roundStart) {
			const tip = P(a, -h, 0);
			const s1 = P(a, 0, -h);
			path += `C${pt(P(a, -K * h, h))} ${pt(P(a, -h, K * h))} ${pt(tip)}C${pt(P(a, -h, -K * h))} ${pt(P(a, -K * h, -h))} ${pt(s1)}`;
			pts.push(tip);
			path += `L${pt(P(b, 0, -h))}L${pt(P(b, 0, h))}Z`;
		} else path += `L${pt(P(b, 0, h))}L${pt(P(b, 0, -h))}L${pt(P(a, 0, -h))}Z`;
		shapes.push({ d: path, fill: stroke, pts });
	};
	segs.forEach((s, i) => {
		const len = Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y);
		const d = { x: (s.b.x - s.a.x) / len, y: (s.b.y - s.a.y) / len };
		// Runs stop short of rounded corners; the corner itself is a curve (not a straight run).
		const startTrim = i > 0 ? radius + h : 0;
		const endTrim = i < segs.length - 1 ? radius + h : 0;
		const at = (t: number) => ({ x: s.a.x + d.x * t, y: s.a.y + d.y * t });
		const runs: Array<[number, number]> = gap && gap.seg === i ? [[startTrim, gap.from], [gap.to, len - endTrim]] : [[startTrim, len - endTrim]];
		runs.forEach(([u0, u1], k) => {
			if (u1 - u0 > 0.5) outline(at(u0), at(u1), i === 0 && k === 0);
		});
		if (i > 0) {
			const c = s.a;
			const p0 = { x: c.x - (segs[i - 1].b.x - segs[i - 1].a.x) / Math.hypot(segs[i - 1].b.x - segs[i - 1].a.x, segs[i - 1].b.y - segs[i - 1].a.y) * (radius + h), y: c.y - (segs[i - 1].b.y - segs[i - 1].a.y) / Math.hypot(segs[i - 1].b.x - segs[i - 1].a.x, segs[i - 1].b.y - segs[i - 1].a.y) * (radius + h) };
			const p1 = at(radius + h);
			shapes.push({ d: `M${pt(p0)}C${pt(c)} ${pt(c)} ${pt(p1)}C${pt(c)} ${pt(c)} ${pt(p0)}Z`, fill: stroke, pts: [p0, c, p1] });
		}
	});
	// Arrowhead: two filled strokes back from the tip (ARROW_LINES), or a filled triangle.
	const last = segs[segs.length - 1];
	const len = Math.hypot(last.b.x - last.a.x, last.b.y - last.a.y);
	const d = { x: (last.b.x - last.a.x) / len, y: (last.b.y - last.a.y) / len };
	const n = { x: -d.y, y: d.x };
	const tip = last.b;
	const arm = 3 * weight;
	if (endCap === "ARROW_LINES" || endCap === "ARROW_EQUILATERAL") {
		for (const side of [1, -1]) {
			const back = { x: tip.x - d.x * arm + n.x * side * arm * 0.6, y: tip.y - d.y * arm + n.y * side * arm * 0.6 };
			const len2 = Math.hypot(back.x - tip.x, back.y - tip.y);
			const u = { x: (back.x - tip.x) / len2, y: (back.y - tip.y) / len2 };
			const v = { x: -u.y * h, y: u.x * h };
			const q = [
				{ x: tip.x + v.x - u.x * h, y: tip.y + v.y - u.y * h },
				{ x: back.x + v.x, y: back.y + v.y },
				{ x: back.x - v.x, y: back.y - v.y },
				{ x: tip.x - v.x - u.x * h, y: tip.y - v.y - u.y * h },
			];
			shapes.push({ d: `M${q.map(pt).join("L")}Z`, fill: stroke, pts: q });
		}
	} else if (endCap !== "NONE") {
		const q = [
			{ x: tip.x + d.x * h, y: tip.y + d.y * h },
			{ x: tip.x - d.x * arm + n.x * arm * 0.6, y: tip.y - d.y * arm + n.y * arm * 0.6 },
			{ x: tip.x - d.x * arm - n.x * arm * 0.6, y: tip.y - d.y * arm - n.y * arm * 0.6 },
		];
		shapes.push({ d: `M${q.map(pt).join("L")}Z`, fill: stroke, pts: q });
	}
	// Label glyphs: a stem and a bar per character, in the text color, inside the label box.
	if (label && labelBox) {
		const chars = Math.max(1, Math.min(40, Math.round(label.w / 8)));
		const cw = label.w / chars;
		const top = labelBox.y + label.h * 0.2;
		const bottom = labelBox.y + label.h * 0.8;
		for (let i = 0; i < chars; i++) {
			const x = labelBox.x + i * cw + cw * 0.2;
			const stem = [
				{ x, y: top },
				{ x: x + 1.4, y: top },
				{ x: x + 1.4, y: bottom },
				{ x, y: bottom },
			];
			const midY = labelBox.y + label.h / 2;
			const bar = [
				{ x, y: midY - 0.7 },
				{ x: x + cw * 0.6, y: midY - 0.7 },
				{ x: x + cw * 0.6, y: midY + 0.7 },
				{ x, y: midY + 0.7 },
			];
			for (const g of [stem, bar]) shapes.push({ d: `M${g.map(pt).join("L")}Z`, fill: label.color, pts: g });
		}
	}
	const all = shapes.flatMap((x) => x.pts);
	const minX = Math.min(...all.map((p) => p.x));
	const minY = Math.min(...all.map((p) => p.y));
	const W = Math.max(...all.map((p) => p.x)) - minX;
	const H = Math.max(...all.map((p) => p.y)) - minY;
	// Path data is written relative to that corner, so re-emit each shape shifted.
	const shift = (path: string) =>
		path.replace(/(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/g, (_m, xs: string, ys: string) => `${fmt(Number(xs) - minX)} ${fmt(Number(ys) - minY)}`);
	const body = shapes.map((x) => `<path d="${shift(x.d)}" fill="${x.fill}"/>`).join("");
	return `<svg width="${fmt(W)}" height="${fmt(H)}" viewBox="0 0 ${fmt(W)} ${fmt(H)}" fill="none" xmlns="http://www.w3.org/2000/svg">${body}</svg>`;
}

// ---------------------------------------------------------------------------
// The figma global
// ---------------------------------------------------------------------------

const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;

/**
 * Figma's plugin sandbox refuses a whole script whose text looks like a
 * dynamic import — even inside a string or a comment — with "Syntax error:
 * possible import expression rejected around line N" (found live 2026-11-28 in
 * Design files, live-results.md). That message is word for word realms-shim's
 * rejectImportExpressions, whose pattern is \bimport\s*(?:\(|\/[/*]): "import"
 * followed by "(", or by "//" or "/*" (no "(" needed). The fake applies the
 * rule to every script it runs, so every test that draws, replaces or reads
 * also checks it. This pattern contains the real one (same followers; and it
 * also matches in any case, with no word boundary before "import", and with
 * escaped whitespace such as a JSON "\t" or an escaped U+2028 in between), so
 * a script it accepts the real check accepts too.
 */
export const SANDBOX_IMPORT_CALL = /import(?:\s|\\[ntrvf]|\\u202[89])*(?:\(|\/[/*])/i;

/** The sandbox's refusal message for a script, or null when it would run. */
export function sandboxRefusal(code: string): string | null {
	const m = SANDBOX_IMPORT_CALL.exec(code);
	if (!m) return null;
	// code.js wraps the script as "(async function() {\n<code>\n})()", so the reported line is one lower.
	const line = code.slice(0, m.index).split("\n").length + 1;
	return `possible import expression rejected around line ${line}`;
}

export interface RunCall {
	code: string;
	timeoutMs?: number;
	fileKey?: string;
}

export class FakeFigJam {
	readonly opts: FakeFigJamOptions;
	readonly events: string[] = [];
	readonly loadCalls: FontName[] = [];
	readonly loaded = new Set<string>();
	readonly zoomCalls: FakeNode[][] = [];
	readonly runs: RunCall[] = [];
	timeoutCalls = 0;
	commitUndoCalls = 0;
	readonly root: FakeNode;
	currentPage: FakeNode;
	editorType: string;
	fileKey: string | undefined;
	viewportBounds: { x: number; y: number; width: number; height: number };
	private nextId = 1;
	private readonly callCounts = new Map<string, number>();
	readonly byId = new Map<string, FakeNode>();
	readonly api: Record<string, unknown>;

	constructor(opts: FakeFigJamOptions = {}) {
		this.opts = opts;
		this.editorType = opts.editorType ?? "figjam";
		this.fileKey = opts.fileKey;
		this.viewportBounds = opts.viewport ?? { x: -500, y: -400, width: 1000, height: 800 };
		this.root = new FakeNode(this, "0:0", "DOCUMENT");
		this.root.name = opts.fileName ?? "Smoke board";
		this.currentPage = this.addPage("Page 1");
		this.api = this.buildApi();
	}

	// ---- bookkeeping ----

	call(method: string, node: FakeNode | null): void {
		this.opts.onCall?.(method, node);
		for (const rule of this.opts.failOn ?? []) {
			if (rule.method !== method) continue;
			if (rule.type && (!node || node.type !== rule.type)) continue;
			const key = `${rule.method}|${rule.type ?? ""}`;
			const n = (this.callCounts.get(key) ?? 0) + 1;
			this.callCounts.set(key, n);
			if (n === (rule.nth ?? 1)) throw new Error(rule.message ?? `Injected failure in ${method}`);
		}
	}

	isLoaded(f: FontName): boolean {
		return this.loaded.has(`${f.family}/${f.style}`);
	}

	addPage(name: string): FakeNode {
		const p = new FakeNode(this, `0:${this.root.children.length + 1}`, "PAGE");
		p.name = name;
		this.root.children.push(p);
		p.parent = this.root;
		this.byId.set(p.id, p);
		return p;
	}

	private newNode(type: string): FakeNode {
		const n = new FakeNode(this, `${10 + Math.floor(this.nextId / 1000)}:${this.nextId++}`, type);
		this.byId.set(n.id, n);
		return n;
	}

	allNodes(): FakeNode[] {
		return this.root.findAll();
	}

	/** Every live node on the current page (deep). */
	pageNodes(): FakeNode[] {
		return this.currentPage.findAll();
	}

	byType(type: string): FakeNode[] {
		return this.pageNodes().filter((n) => n.type === type);
	}

	/** Creates a node outside any script (fixtures for tests). */
	make(type: string, init: { x?: number; y?: number; w?: number; h?: number; parent?: FakeNode } = {}): FakeNode {
		const n = this.create(type);
		(init.parent ?? this.currentPage).appendChild(n);
		n.x = init.x ?? 0;
		n.y = init.y ?? 0;
		if (init.w !== undefined || init.h !== undefined) n.resizeWithoutConstraints(init.w ?? 100, init.h ?? 100);
		return n;
	}

	copyNode(src: FakeNode): FakeNode {
		const n = this.newNode(src.type);
		src.copyInto(n);
		for (const c of src.children) {
			const cc = this.copyNode(c);
			n.children.push(cc);
			cc.parent = n;
		}
		return n;
	}

	create(type: string): FakeNode {
		const n = this.newNode(type);
		switch (type) {
			case "SHAPE_WITH_TEXT":
				n.fills = [solid("#FFFFFF")];
				n.strokes = [solid("#1E1E1E")];
				n.shapeType = "ELLIPSE";
				n.resizeWithoutConstraints(176, 176);
				n.text = new FakeText(this, { family: "Inter", style: "Medium" }, n);
				n.text.lineHeight = { ...SHAPE_TEXT_LINE_HEIGHT };
				n.text.letterSpacing = { ...SHAPE_TEXT_LETTER_SPACING };
				break;
			case "STICKY":
				n.fills = [solid("#FFD966")];
				n.text = new FakeText(this, { family: "Inter", style: "Medium" }, n);
				break;
			case "CONNECTOR":
				n.strokes = [solid("#757575")];
				n.strokeWeight = this.opts.defaultConnectorWeight ?? 4;
				n.text = new FakeText(this, CONNECTOR_DEFAULT_FONT, n);
				break;
			case "TEXT":
				n.text = new FakeText(this, { family: "Inter", style: "Regular" }, n);
				break;
			case "SECTION":
				n.fills = [solid("#FFFFFF")];
				n.resizeWithoutConstraints(100, 100);
				break;
			default:
				break;
		}
		this.events.push(`create:${type}`);
		return n;
	}

	createTable(rows: number, cols: number): FakeNode {
		const n = this.create("TABLE");
		n.numRows = rows;
		n.numColumns = cols;
		n.columnWidths = Array.from({ length: cols }, () => 192);
		n.cells = Array.from({ length: rows }, () =>
			Array.from({ length: cols }, () => {
				// Table cells share the shape text defaults (150 % line height, -1.1 % letter spacing).
				const text = new FakeText(this, { family: "Inter", style: "Medium" }, n);
				text.lineHeight = { ...SHAPE_TEXT_LINE_HEIGHT };
				text.letterSpacing = { ...SHAPE_TEXT_LETTER_SPACING };
				return { text, fills: [] as Paint[] };
			}),
		);
		for (const row of n.cells) for (const c of row) c.text.fontSize = 16;
		return n;
	}

	// ---- connector rules ----

	validateEndpoint(c: FakeNode, v: Endpoint, which: "start" | "end"): Endpoint {
		this.call("connectorEndpoint", c);
		if (!v || typeof v !== "object") throw new Error("Invalid endpoint");
		// A position with no node, or with the page's id (what a floating end reads back as), is floating.
		const pageRef = "endpointNodeId" in v && this.byId.get(v.endpointNodeId)?.type === "PAGE";
		if ("position" in v && (!("endpointNodeId" in v) || pageRef)) {
			const p = v.position;
			if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) throw new Error("Invalid position");
			return { position: { x: p.x, y: p.y } };
		}
		const ep = v as { endpointNodeId: string; magnet: string };
		const target = this.byId.get(ep.endpointNodeId);
		if (!target || target.removed || target.type === "PAGE") throw new Error("Endpoint node not found");
		// Attached at a fixed point on the node.
		if ("position" in v && !("magnet" in v)) return { endpointNodeId: target.id, position: { ...v.position } };
		const magnet = ep.magnet;
		const line = c.connectorLineType;
		if (line === "STRAIGHT" && magnet !== "CENTER" && magnet !== "NONE") throw new Error("Straight connectors only accept CENTER or NONE");
		if (line !== "STRAIGHT" && magnet === "CENTER") throw new Error("CENTER magnet requires a straight connector");
		const isSide = SIDES.has(magnet);
		const kinds: string[] = [target.type];
		if (target.type === "SHAPE_WITH_TEXT" && target.fills.length === 0 && target.strokes.length === 0) kinds.push("TEXT_LIKE");
		if (target.parent && target.parent.type === "GROUP") kinds.push("GROUP_CHILD");
		for (const rule of this.opts.reject ?? []) {
			if (!kinds.includes(rule.type)) continue;
			if (rule.magnet === "AUTO" && magnet !== "AUTO") continue;
			if (rule.magnet === "SIDE" && !isSide) continue;
			throw new Error(`Cannot attach a connector to this ${rule.type}`);
		}
		if (this.opts.rejectCurvedSideMagnets && line === "CURVED" && isSide) throw new Error("Curved connectors don't support side magnets");
		if (this.opts.rejectSelfLoops) {
			const other = which === "start" ? c.endpoints().end : c.endpoints().start;
			if ("endpointNodeId" in other && other.endpointNodeId === target.id) throw new Error("Self-loops aren't supported");
		}
		return { endpointNodeId: target.id, magnet };
	}

	endpointGeometry(c: FakeNode, ep: Endpoint): { rect?: Rect; magnet?: string; nodeId?: string; point: Point } {
		if ("endpointNodeId" in ep) {
			const n = this.byId.get(ep.endpointNodeId);
			if (n && !n.removed && n.type !== "PAGE") {
				const r = n.absRect();
				if ("position" in ep) return { point: { x: r.x + ep.position.x, y: r.y + ep.position.y } };
				return { rect: r, magnet: ep.magnet, nodeId: n.id, point: { x: r.x + r.w / 2, y: r.y + r.h / 2 } };
			}
			if (!("position" in ep)) return { point: { x: 0, y: 0 } };
		}
		const p = ep.position;
		if ((this.opts.floatingSpace ?? "absolute") === "absolute") return { point: { x: p.x, y: p.y } };
		const base = c.parentAbs();
		return { point: { x: base.x + p.x, y: base.y + p.y } };
	}

	// ---- the figma object ----

	private buildApi(): Record<string, unknown> {
		const fj = this;
		const creator = (type: string, method: string) => () => {
			fj.call(method, null);
			if (type === "RECTANGLE" && fj.opts.noRectangle) throw new Error("createRectangle is not available in FigJam");
			if (type === "LINE" && fj.opts.noLine) throw new Error("createLine is not available in FigJam");
			const n = fj.create(type);
			fj.currentPage.appendChild(n);
			return n;
		};
		const viewport = {
			get bounds() {
				fj.call("viewport", null);
				return { ...fj.viewportBounds };
			},
			get center() {
				return { x: fj.viewportBounds.x + fj.viewportBounds.width / 2, y: fj.viewportBounds.y + fj.viewportBounds.height / 2 };
			},
			zoom: 1,
			scrollAndZoomIntoView(nodes: FakeNode[]) {
				fj.zoomCalls.push([...nodes]);
				fj.events.push("zoom");
			},
		};
		const api: Record<string, unknown> = {
			get editorType() {
				return fj.editorType;
			},
			get root() {
				return fj.root;
			},
			get currentPage() {
				return fj.currentPage;
			},
			viewport,
			mixed: Symbol("mixed"),
			createSection: creator("SECTION", "createSection"),
			createShapeWithText: creator("SHAPE_WITH_TEXT", "createShapeWithText"),
			createConnector: creator("CONNECTOR", "createConnector"),
			createText: creator("TEXT", "createText"),
			createSticky: creator("STICKY", "createSticky"),
			createRectangle: creator("RECTANGLE", "createRectangle"),
			createLine: creator("LINE", "createLine"),
			createTable(rows: number, cols: number) {
				fj.call("createTable", null);
				const n = fj.createTable(rows, cols);
				fj.currentPage.appendChild(n);
				return n;
			},
			group(nodes: FakeNode[], parent: FakeNode) {
				fj.call("group", null);
				if (fj.opts.groupFails) throw new Error("Grouping isn't supported here");
				if (!nodes.length) throw new Error("Cannot group zero nodes");
				const g = fj.create("GROUP");
				const index = Math.max(0, ...nodes.map((n) => (n.parent === parent ? parent.children.indexOf(n) : 0)));
				parent.insertChild(index + 1, g);
				// Children keep their position: groups share their container's coordinate space.
				for (const n of nodes) g.appendChild(n);
				return g;
			},
			async loadFontAsync(f: FontName) {
				fj.call("loadFontAsync", null);
				fj.loadCalls.push({ ...f });
				if (fj.opts.fontLoadHangs?.(f)) return new Promise<void>(() => {});
				const id = `${f.family}/${f.style}`;
				if ((fj.opts.fontFailures ?? []).includes(id) || f.family === CONNECTOR_DEFAULT_FONT.family) throw new Error(`Font not available: ${id}`);
				fj.loaded.add(id);
			},
			async getNodeByIdAsync(id: string) {
				fj.call("getNodeByIdAsync", null);
				const n = fj.byId.get(id);
				return n && !n.removed ? n : null;
			},
			commitUndo() {
				fj.commitUndoCalls++;
				fj.events.push("commitUndo");
			},
		};
		Object.defineProperty(api, "fileKey", { get: () => fj.fileKey, enumerable: true });
		return api;
	}

	// ---- running scripts ----

	/** Runs a generated script the way code.js does; throws what the script throws (and what the sandbox refuses). */
	async run(code: string): Promise<unknown> {
		const refused = sandboxRefusal(code);
		if (refused) throw new SyntaxError(refused);
		const fj = this;
		// A zero-delay timer is a yield: it runs on the next microtask so yields stay observable and fast.
		// A timer with a delay guards an await (the scripts' within()): it fires in real time, capped, so
		// work that settles normally always wins and a promise that never settles loses quickly.
		const fakeSetTimeout = (cb: () => void, ms?: number) => {
			if (ms !== undefined && ms > 0) {
				const t = setTimeout(cb, Math.min(ms, fj.opts.timerCapMs ?? 50));
				if (typeof (t as { unref?: () => void }).unref === "function") (t as { unref: () => void }).unref();
				return t;
			}
			fj.timeoutCalls++;
			void Promise.resolve().then(cb);
			return 0;
		};
		const clock = this.opts.clock ?? (() => Date.now());
		const fakeDate = { now: () => clock() };
		const fn = new AsyncFunction("figma", "setTimeout", "Date", code);
		return fn(this.api, fakeSetTimeout, fakeDate);
	}

	/** A Desktop Bridge connector over this board: the EXECUTE_CODE envelope code.js returns. */
	connector() {
		const fj = this;
		return {
			async executeCodeViaUI(code: string, timeoutMs?: number, fileKey?: string) {
				fj.runs.push({ code, timeoutMs, fileKey });
				let result: unknown;
				const refused = sandboxRefusal(code);
				if (refused) return { success: false, error: `Syntax error: ${refused}` };
				try {
					new AsyncFunction("figma", "setTimeout", "Date", code);
				} catch (e) {
					return { success: false, error: `Syntax error: ${(e as Error).message}` };
				}
				try {
					result = await fj.run(code);
				} catch (e) {
					const err = e as Error;
					return { success: false, error: `${err.name || "Error"}: ${err.message}` };
				}
				return { success: true, result, fileContext: { fileName: fj.root.name, fileKey: fj.fileKey ?? null } };
			},
		};
	}
}

/** Parses a node's dgmTag (test helper). */
export function tagOf(n: FakeNode): Record<string, unknown> | null {
	const raw = n.getSharedPluginData("figmaconsole", "dgmTag");
	return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
}
