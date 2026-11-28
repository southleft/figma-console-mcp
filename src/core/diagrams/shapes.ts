/**
 * Node shapes: the abstract NodeShape set, Mermaid's shape names and aliases,
 * the classic delimiter table, and how each maps onto a FigJam shapeType.
 *
 * Canonical names are Mermaid's short names (what `@{ shape: … }` accepts), so
 * the reverse direction can write them back unchanged. JSON input may also
 * name a FigJam shapeType directly; those are NodeShapes too.
 *
 * Orientation of PARALLELOGRAM_* and TRAPEZOID against Mermaid's lean/trapezoid
 * shapes is a live-verification item (spec §25 #7): if FigJam leans the other
 * way, swap the entries below (data only).
 */

export const FIGJAM_SHAPE_TYPES = [
	"SQUARE",
	"ELLIPSE",
	"ROUNDED_RECTANGLE",
	"DIAMOND",
	"TRIANGLE_UP",
	"TRIANGLE_DOWN",
	"PARALLELOGRAM_RIGHT",
	"PARALLELOGRAM_LEFT",
	"ENG_DATABASE",
	"ENG_QUEUE",
	"ENG_FILE",
	"ENG_FOLDER",
	"TRAPEZOID",
	"PREDEFINED_PROCESS",
	"SHIELD",
	"DOCUMENT_SINGLE",
	"DOCUMENT_MULTIPLE",
	"MANUAL_INPUT",
	"HEXAGON",
	"CHEVRON",
	"PENTAGON",
	"OCTAGON",
	"STAR",
	"PLUS",
	"ARROW_LEFT",
	"ARROW_RIGHT",
	"SUMMING_JUNCTION",
	"OR",
	"SPEECH_BUBBLE",
	"INTERNAL_STORAGE",
] as const;

export type FigJamShapeType = (typeof FIGJAM_SHAPE_TYPES)[number];

/**
 * How a shape is drawn beyond its shapeType:
 * - shape: a plain ShapeWithText
 * - circle: ELLIPSE kept square
 * - double-circle: square ELLIPSE with a heavy stroke (approximation)
 * - text-like: SQUARE with no fill and no stroke, still connectable
 * - filled-circle: 14 px filled ELLIPSE, no text
 * - small-circle: 24 px filled ELLIPSE
 * - bullseye: outer ELLIPSE plus inner filled ELLIPSE, grouped
 * - bar: a filled black bar (fork/join)
 */
export type ShapeRender =
	| "shape"
	| "circle"
	| "double-circle"
	| "text-like"
	| "filled-circle"
	| "small-circle"
	| "bullseye"
	| "bar";

interface MermaidShapeDef {
	figjam: FigJamShapeType;
	aliases: readonly string[];
	/** Human name for warnings: "FigJam has no <label> shape". */
	label: string;
	approximated?: boolean;
	render?: ShapeRender;
}

/**
 * Every short name and alias from Mermaid's shape docs (v11/v12), plus the
 * classic names the delimiter table produces. `folder` and the newer pictorial
 * shapes (person, browser, …) are included so models can use them.
 */
const MERMAID_SHAPES_DEF = {
	rect: { figjam: "SQUARE", aliases: ["proc", "process", "rectangle"], label: "rectangle" },
	rounded: { figjam: "ROUNDED_RECTANGLE", aliases: ["event"], label: "rounded rectangle" },
	stadium: { figjam: "ROUNDED_RECTANGLE", aliases: ["pill", "terminal"], label: "stadium", approximated: true },
	"fr-rect": {
		figjam: "PREDEFINED_PROCESS",
		aliases: ["framed-rectangle", "subproc", "subprocess", "subroutine"],
		label: "subroutine",
	},
	cyl: { figjam: "ENG_DATABASE", aliases: ["cylinder", "database", "db"], label: "cylinder" },
	circle: { figjam: "ELLIPSE", aliases: ["circ"], label: "circle", render: "circle" },
	"dbl-circ": {
		figjam: "ELLIPSE",
		aliases: ["double-circle"],
		label: "double circle",
		approximated: true,
		render: "double-circle",
	},
	odd: { figjam: "CHEVRON", aliases: ["asymmetric"], label: "asymmetric", approximated: true },
	diam: { figjam: "DIAMOND", aliases: ["decision", "diamond", "question"], label: "diamond" },
	hex: { figjam: "HEXAGON", aliases: ["hexagon", "prepare"], label: "hexagon" },
	"lean-r": { figjam: "PARALLELOGRAM_RIGHT", aliases: ["in-out", "lean-right"], label: "lean-right parallelogram" },
	"lean-l": { figjam: "PARALLELOGRAM_LEFT", aliases: ["lean-left", "out-in"], label: "lean-left parallelogram" },
	"trap-b": { figjam: "TRAPEZOID", aliases: ["priority", "trapezoid", "trapezoid-bottom"], label: "trapezoid" },
	"trap-t": {
		figjam: "TRAPEZOID",
		aliases: ["inv-trapezoid", "manual", "trapezoid-top"],
		label: "inverted trapezoid",
		approximated: true,
	},
	"notch-rect": { figjam: "ENG_FILE", aliases: ["card", "notched-rectangle"], label: "card" },
	doc: { figjam: "DOCUMENT_SINGLE", aliases: ["document"], label: "document" },
	docs: { figjam: "DOCUMENT_MULTIPLE", aliases: ["documents", "st-doc", "stacked-document"], label: "stacked document" },
	folder: { figjam: "ENG_FOLDER", aliases: [], label: "folder" },
	"h-cyl": { figjam: "ENG_QUEUE", aliases: ["das", "horizontal-cylinder"], label: "horizontal cylinder" },
	"win-pane": { figjam: "INTERNAL_STORAGE", aliases: ["internal-storage", "window-pane"], label: "window pane" },
	"sl-rect": { figjam: "MANUAL_INPUT", aliases: ["manual-input", "sloped-rectangle"], label: "manual input" },
	tri: { figjam: "TRIANGLE_UP", aliases: ["extract", "triangle"], label: "triangle" },
	"flip-tri": { figjam: "TRIANGLE_DOWN", aliases: ["flipped-triangle", "manual-file"], label: "flipped triangle" },
	"cross-circ": { figjam: "SUMMING_JUNCTION", aliases: ["crossed-circle", "summary"], label: "crossed circle" },
	"f-circ": {
		figjam: "ELLIPSE",
		aliases: ["filled-circle", "junction"],
		label: "filled circle",
		render: "filled-circle",
	},
	"sm-circ": { figjam: "ELLIPSE", aliases: ["small-circle", "start"], label: "small circle", render: "small-circle" },
	"fr-circ": { figjam: "ELLIPSE", aliases: ["framed-circle", "stop"], label: "framed circle", render: "bullseye" },
	fork: { figjam: "SQUARE", aliases: ["join"], label: "fork bar", render: "bar" },
	text: { figjam: "SQUARE", aliases: [], label: "text block", render: "text-like" },
	brace: { figjam: "SQUARE", aliases: ["brace-l", "comment"], label: "brace", approximated: true, render: "text-like" },
	"brace-r": { figjam: "SQUARE", aliases: [], label: "right brace", approximated: true, render: "text-like" },
	braces: { figjam: "SQUARE", aliases: [], label: "braces", approximated: true, render: "text-like" },
	// Approximations: nearest FigJam shape, plus SHAPE_APPROXIMATED.
	delay: { figjam: "ROUNDED_RECTANGLE", aliases: ["half-rounded-rectangle"], label: "delay", approximated: true },
	"curv-trap": { figjam: "TRAPEZOID", aliases: ["curved-trapezoid", "display"], label: "display", approximated: true },
	"div-rect": {
		figjam: "SQUARE",
		aliases: ["div-proc", "divided-process", "divided-rectangle"],
		label: "divided rectangle",
		approximated: true,
	},
	"lin-rect": {
		figjam: "PREDEFINED_PROCESS",
		aliases: ["lin-proc", "lined-process", "lined-rectangle", "shaded-process"],
		label: "lined rectangle",
		approximated: true,
	},
	"tag-rect": {
		figjam: "ENG_FILE",
		aliases: ["tag-proc", "tagged-process", "tagged-rectangle"],
		label: "tagged rectangle",
		approximated: true,
	},
	"lin-doc": { figjam: "DOCUMENT_SINGLE", aliases: ["lined-document"], label: "lined document", approximated: true },
	"tag-doc": { figjam: "DOCUMENT_SINGLE", aliases: ["tagged-document"], label: "tagged document", approximated: true },
	"st-rect": {
		figjam: "SQUARE",
		aliases: ["processes", "procs", "stacked-rectangle"],
		label: "stacked rectangle",
		approximated: true,
	},
	"lin-cyl": { figjam: "ENG_DATABASE", aliases: ["disk", "lined-cylinder"], label: "lined cylinder", approximated: true },
	"notch-pent": { figjam: "PENTAGON", aliases: ["loop-limit", "notched-pentagon"], label: "loop limit", approximated: true },
	"bow-rect": {
		figjam: "ENG_QUEUE",
		aliases: ["bow-tie-rectangle", "stored-data"],
		label: "bow-tie rectangle",
		approximated: true,
	},
	hourglass: { figjam: "TRIANGLE_DOWN", aliases: ["collate"], label: "hourglass", approximated: true },
	bolt: { figjam: "CHEVRON", aliases: ["com-link", "lightning-bolt"], label: "lightning bolt", approximated: true },
	flag: { figjam: "DOCUMENT_SINGLE", aliases: ["paper-tape"], label: "paper tape", approximated: true },
	bang: { figjam: "STAR", aliases: [], label: "bang", approximated: true },
	cloud: { figjam: "ROUNDED_RECTANGLE", aliases: [], label: "cloud", approximated: true },
	person: { figjam: "ROUNDED_RECTANGLE", aliases: [], label: "person", approximated: true },
	browser: { figjam: "SQUARE", aliases: [], label: "browser", approximated: true },
	bucket: { figjam: "TRAPEZOID", aliases: [], label: "bucket", approximated: true },
	console: { figjam: "SQUARE", aliases: [], label: "console", approximated: true },
	datastore: { figjam: "ENG_DATABASE", aliases: [], label: "datastore", approximated: true },
} as const satisfies Record<string, MermaidShapeDef>;

export type MermaidShapeName = keyof typeof MERMAID_SHAPES_DEF;
export type NodeShape = MermaidShapeName | FigJamShapeType;

export const MERMAID_SHAPES: Readonly<Record<MermaidShapeName, MermaidShapeDef>> = MERMAID_SHAPES_DEF;

/** Canonical Mermaid short names, in table order. */
export const MERMAID_SHAPE_NAMES = Object.keys(MERMAID_SHAPES_DEF) as MermaidShapeName[];

const MERMAID_LOOKUP: ReadonlyMap<string, MermaidShapeName> = (() => {
	const m = new Map<string, MermaidShapeName>();
	for (const name of MERMAID_SHAPE_NAMES) {
		m.set(name, name);
		for (const alias of MERMAID_SHAPES[name].aliases) {
			if (!m.has(alias)) m.set(alias, name);
		}
	}
	return m;
})();

const FIGJAM_SET: ReadonlySet<string> = new Set(FIGJAM_SHAPE_TYPES);

export function isFigJamShapeType(s: string): s is FigJamShapeType {
	return FIGJAM_SET.has(s);
}

/** Every accepted Mermaid name (short names and aliases). */
export function allMermaidShapeNames(): string[] {
	return [...MERMAID_LOOKUP.keys()];
}

/** `@{ shape: … }` lookup: short names and aliases, case-insensitive. */
export function resolveMermaidShape(name: string): MermaidShapeName | undefined {
	return MERMAID_LOOKUP.get(name.trim().toLowerCase());
}

/** JSON `shape`: a FigJam shapeType (uppercase) first, then Mermaid names and aliases. */
export function resolveJsonShape(name: string): NodeShape | undefined {
	const trimmed = name.trim();
	if (isFigJamShapeType(trimmed)) return trimmed;
	const mermaid = resolveMermaidShape(trimmed);
	if (mermaid) return mermaid;
	// FigJam-only names written in any case ("star", "speech-bubble").
	const upper = trimmed.toUpperCase().replace(/-/g, "_");
	return isFigJamShapeType(upper) ? upper : undefined;
}

/** Names listed in "unknown shape" errors: Mermaid short names, then FigJam shapeTypes. */
export function canonicalShapeNames(includeFigJam: boolean): string[] {
	return includeFigJam ? [...MERMAID_SHAPE_NAMES, ...FIGJAM_SHAPE_TYPES] : [...MERMAID_SHAPE_NAMES];
}

export interface ShapeInfo {
	shape: NodeShape;
	figjam: FigJamShapeType;
	render: ShapeRender;
	approximated: boolean;
	label: string;
}

export function shapeInfo(shape: NodeShape): ShapeInfo {
	if (isFigJamShapeType(shape)) {
		return { shape, figjam: shape, render: "shape", approximated: false, label: figjamShapeLabel(shape) };
	}
	const def: MermaidShapeDef = MERMAID_SHAPES[shape];
	return {
		shape,
		figjam: def.figjam,
		render: def.render ?? "shape",
		approximated: def.approximated === true,
		label: def.label,
	};
}

export function isTextLike(shape: NodeShape): boolean {
	return shapeInfo(shape).render === "text-like";
}

/** Human description used in SHAPE_APPROXIMATED examples. */
export function figjamShapeLabel(t: FigJamShapeType): string {
	return t.toLowerCase().replace(/_/g, " ").replace(/^eng /, "");
}

// ---------------------------------------------------------------------------
// Classic flowchart delimiters (§9.4), longest opener first.
// ---------------------------------------------------------------------------

export interface ClassicShape {
	open: string;
	/** Candidate closers; `[/` and `[\` decide the shape by which closer ends the text. */
	closers: ReadonlyArray<{ close: string; shape: MermaidShapeName }>;
}

export const CLASSIC_SHAPES: readonly ClassicShape[] = [
	{ open: "(((", closers: [{ close: ")))", shape: "dbl-circ" }] },
	{ open: "([", closers: [{ close: "])", shape: "stadium" }] },
	{ open: "((", closers: [{ close: "))", shape: "circle" }] },
	{ open: "(", closers: [{ close: ")", shape: "rounded" }] },
	{ open: "[[", closers: [{ close: "]]", shape: "fr-rect" }] },
	{ open: "[(", closers: [{ close: ")]", shape: "cyl" }] },
	{
		open: "[/",
		closers: [
			{ close: "/]", shape: "lean-r" },
			{ close: "\\]", shape: "trap-b" },
		],
	},
	{
		open: "[\\",
		closers: [
			{ close: "\\]", shape: "lean-l" },
			{ close: "/]", shape: "trap-t" },
		],
	},
	{ open: "[", closers: [{ close: "]", shape: "rect" }] },
	{ open: "{{", closers: [{ close: "}}", shape: "hex" }] },
	{ open: "{", closers: [{ close: "}", shape: "diam" }] },
	{ open: ">", closers: [{ close: "]", shape: "odd" }] },
];

/** Classic delimiters for a shape, for the reverse direction (first match wins). */
export function classicDelimiters(shape: NodeShape): { open: string; close: string } | undefined {
	for (const c of CLASSIC_SHAPES) {
		for (const cl of c.closers) {
			if (cl.shape === shape) return { open: c.open, close: cl.close };
		}
	}
	return undefined;
}

/**
 * FigJam shapeType → NodeShape for hand-drawn boards. Plain types map to
 * their Mermaid equivalent when one exists, otherwise stay FigJam-only.
 */
export const FIGJAM_TO_NODE_SHAPE: Readonly<Record<FigJamShapeType, NodeShape>> = {
	SQUARE: "rect",
	ELLIPSE: "circle",
	ROUNDED_RECTANGLE: "rounded",
	DIAMOND: "diam",
	TRIANGLE_UP: "tri",
	TRIANGLE_DOWN: "flip-tri",
	PARALLELOGRAM_RIGHT: "lean-r",
	PARALLELOGRAM_LEFT: "lean-l",
	ENG_DATABASE: "cyl",
	ENG_QUEUE: "h-cyl",
	ENG_FILE: "notch-rect",
	ENG_FOLDER: "folder",
	TRAPEZOID: "trap-b",
	PREDEFINED_PROCESS: "fr-rect",
	SHIELD: "SHIELD",
	DOCUMENT_SINGLE: "doc",
	DOCUMENT_MULTIPLE: "docs",
	MANUAL_INPUT: "sl-rect",
	HEXAGON: "hex",
	CHEVRON: "CHEVRON",
	PENTAGON: "PENTAGON",
	OCTAGON: "OCTAGON",
	STAR: "STAR",
	PLUS: "PLUS",
	ARROW_LEFT: "ARROW_LEFT",
	ARROW_RIGHT: "ARROW_RIGHT",
	SUMMING_JUNCTION: "cross-circ",
	OR: "OR",
	SPEECH_BUBBLE: "SPEECH_BUBBLE",
	INTERNAL_STORAGE: "win-pane",
};
