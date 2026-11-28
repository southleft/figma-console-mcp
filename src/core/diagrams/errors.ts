/**
 * Structured diagram errors and aggregated warnings (spec §9.3, §19).
 *
 * Parsers stop at the first error (best-effort recovery draws wrong diagrams),
 * so a DiagramError always describes one concrete problem with enough context
 * (line, column, expected, found, snippet) for a model to fix its source.
 */

export type DiagramErrorCode =
	| "INVALID_INPUT"
	| "MERMAID_PARSE_ERROR"
	| "UNSUPPORTED_DIAGRAM_TYPE"
	| "EMPTY_DIAGRAM"
	| "LIMIT_EXCEEDED"
	| "GRAPH_INVALID"
	| "LAYOUT_FAILED"
	| "PLAN_TOO_LARGE"
	| "NOT_CONNECTED"
	| "BRIDGE_BUSY"
	| "NOT_FIGJAM"
	| "READ_ONLY"
	| "BUILD_FAILED"
	| "TIMEOUT"
	| "SCRIPT_ERROR"
	| "BRIDGE_ERROR"
	| "DIAGRAM_NOT_FOUND"
	| "EDITS_WOULD_BE_LOST"
	| "EDITS_CHANGED"
	| "TARGET_CHANGED";

/** Connection hints. They name Local Mode help (figma_get_status, the troubleshoot-connection skill); see hintForMode. */
export const NOT_CONNECTED_HINT =
	"Open the FigJam board, run the Desktop Bridge plugin in it, then call figma_get_status. The troubleshoot-connection skill walks through fixes.";
export const BRIDGE_ERROR_HINT = "See details.bridgeMessage. figma_get_status shows the connection state.";
export const PLUGIN_CURRENT_HINT = "Make sure the Desktop Bridge plugin is current (figma_get_status), then call again.";

/**
 * Cloud Mode wording for the connection hints: Cloud serves no skills, and its
 * stateless /mcp endpoint registers no figma_get_status, so Cloud results point
 * at pairing instead. The tool layer applies it to every error it returns.
 */
const CLOUD_HINTS: ReadonlyMap<string, string> = new Map([
	[
		NOT_CONNECTED_HINT,
		"Open the FigJam board, run the Desktop Bridge plugin in it and pair it with this session (figma_pair_plugin gives a pairing code), then call again.",
	],
	[BRIDGE_ERROR_HINT, "See details.bridgeMessage. If the plugin isn't paired with this session, figma_pair_plugin gives a new pairing code."],
	[PLUGIN_CURRENT_HINT, "Make sure the Desktop Bridge plugin is current and paired with this session, then call again."],
]);

/** The hint as the mode should say it (Cloud rewords the connection hints). */
export function hintForMode(hint: string, isRemoteMode: boolean): string {
	return (isRemoteMode && CLOUD_HINTS.get(hint)) || hint;
}

export const DEFAULT_HINTS: Partial<Record<DiagramErrorCode, string>> = {
	MERMAID_PARSE_ERROR: "Fix that line and call again. dryRun: true checks syntax without drawing.",
	UNSUPPORTED_DIAGRAM_TYPE: "Pass a JSON graph instead.",
	LIMIT_EXCEEDED: "Split the diagram, or simplify it.",
	LAYOUT_FAILED: "Report this with the source.",
	PLAN_TOO_LARGE: "Split the diagram into smaller ones.",
	NOT_CONNECTED: NOT_CONNECTED_HINT,
	READ_ONLY: "You need edit access to this board.",
	BUILD_FAILED: "Nothing was left on the board.",
	SCRIPT_ERROR: "This is a bug in figma-console-mcp; please report it with the tool arguments.",
	DIAGRAM_NOT_FOUND: "figjam_read_diagram() lists diagrams on this page.",
	EDITS_CHANGED: "The diagram changed while you were confirming; call again to review the new edits.",
};

export interface DiagramErrorInit {
	code: DiagramErrorCode;
	message: string;
	line?: number;
	column?: number;
	expected?: string[];
	found?: string;
	snippet?: string;
	hint?: string;
	supported?: string[];
	rolledBack?: boolean | "unknown";
	details?: unknown;
}

/** The `isError` payload shape tools return (spec §5.4). */
export interface DiagramErrorPayload {
	error: string;
	code: DiagramErrorCode;
	hint?: string;
	line?: number;
	column?: number;
	expected?: string[];
	found?: string;
	snippet?: string;
	supported?: string[];
	rolledBack?: boolean | "unknown";
	details?: unknown;
}

export class DiagramError extends Error {
	readonly code: DiagramErrorCode;
	readonly line?: number;
	readonly column?: number;
	readonly expected?: string[];
	readonly found?: string;
	readonly snippet?: string;
	readonly hint?: string;
	readonly supported?: string[];
	readonly rolledBack?: boolean | "unknown";
	readonly details?: unknown;

	constructor(init: DiagramErrorInit) {
		super(init.message);
		this.name = "DiagramError";
		this.code = init.code;
		this.line = init.line;
		this.column = init.column;
		this.expected = init.expected;
		this.found = init.found;
		this.snippet = init.snippet;
		this.hint = init.hint ?? DEFAULT_HINTS[init.code];
		this.supported = init.supported;
		this.rolledBack = init.rolledBack;
		this.details = init.details;
	}

	toPayload(): DiagramErrorPayload {
		const out: DiagramErrorPayload = { error: this.message, code: this.code };
		if (this.hint !== undefined) out.hint = this.hint;
		if (this.line !== undefined) out.line = this.line;
		if (this.column !== undefined) out.column = this.column;
		if (this.expected !== undefined) out.expected = this.expected;
		if (this.found !== undefined) out.found = this.found;
		if (this.snippet !== undefined) out.snippet = this.snippet;
		if (this.supported !== undefined) out.supported = this.supported;
		if (this.rolledBack !== undefined) out.rolledBack = this.rolledBack;
		if (this.details !== undefined) out.details = this.details;
		return out;
	}
}

export function isDiagramError(err: unknown): err is DiagramError {
	return err instanceof DiagramError;
}

const SNIPPET_WIDTH = 160;

/**
 * Source line plus a caret line under `column` (1-based). Long lines are cut to
 * a 160-character window centered on the column so the caret stays visible.
 */
export function makeSnippet(sourceLine: string, column: number): string {
	// Tabs would misalign the caret; one column per character keeps it exact.
	const flat = sourceLine.replace(/\t/g, " ");
	const col = Math.max(1, column);
	let start = 0;
	if (flat.length > SNIPPET_WIDTH) {
		start = Math.max(0, Math.min(col - 1 - SNIPPET_WIDTH / 2, flat.length - SNIPPET_WIDTH));
	}
	const shown = flat.slice(start, start + SNIPPET_WIDTH);
	const caretAt = Math.min(Math.max(0, col - 1 - start), SNIPPET_WIDTH - 1);
	return `${shown}\n${" ".repeat(caretAt)}^`;
}

/** `'x'`, `end of line` or `end of input`, as the parse-error message format wants. */
export function describeFound(ch: string | undefined, where: "char" | "eol" | "eof"): string {
	if (where === "eof" || ch === undefined) return where === "eol" ? "end of line" : "end of input";
	if (where === "eol" || ch === "\n") return "end of line";
	return `'${ch}'`;
}

export function formatExpected(expected: string[]): string {
	if (expected.length === 0) return "something else";
	if (expected.length === 1) return expected[0];
	return `${expected.slice(0, -1).join(", ")} or ${expected[expected.length - 1]}`;
}

export interface ParseErrorInit {
	line: number;
	column: number;
	sourceLine: string;
	expected?: string[];
	found?: string;
	/** Overrides the standard "expected … but found …" message. */
	message?: string;
	hint?: string;
	details?: unknown;
}

export function parseError(init: ParseErrorInit): DiagramError {
	const expected = init.expected ?? [];
	const found = init.found ?? "end of line";
	const message =
		init.message ??
		`Mermaid parse error on line ${init.line}, column ${init.column}: expected ${formatExpected(expected)} but found ${found}.`;
	return new DiagramError({
		code: "MERMAID_PARSE_ERROR",
		message,
		line: init.line,
		column: init.column,
		expected: expected.length ? expected : undefined,
		found: init.message && init.found === undefined ? undefined : found,
		snippet: makeSnippet(init.sourceLine, init.column),
		hint: init.hint,
		details: init.details,
	});
}

// ---------------------------------------------------------------------------
// Warnings
// ---------------------------------------------------------------------------

export type WarningLevel = "info" | "warn";

export const WARNING_LEVELS = {
	FENCE_STRIPPED: "info",
	DIRECTIVE_IGNORED: "info",
	NEWLINE_ESCAPE_CONVERTED: "info",
	HTML_STRIPPED: "info",
	ENTITY_UNKNOWN: "info",
	ICON_IGNORED: "info",
	SHAPE_APPROXIMATED: "info",
	NODE_DATA_KEY_IGNORED: "info",
	LINK_CAP_LETTER: "info",
	INTERACTION_IGNORED: "info",
	UNSUPPORTED_STATEMENT: "info",
	COLOR_SNAPPED: "info",
	SUBGRAPH_DIRECTION_IGNORED: "info",
	LAYOUT_FALLBACK: "info",
	SIZE_DRIFT: "info",
	TICKS_COARSENED: "info",
	MESSAGE_WITHOUT_TEXT: "info",
	ANIMATION_IGNORED: "info",
	ROUTE_CHECK_SKIPPED: "info",
	GROUP_SKIPPED: "info",
	ROOT_GROWN: "info",
	STALE_NODES_REMOVED: "info",
	ID_REMAPPED: "info",
	LABEL_TRUNCATED: "info",
	LABEL_HIDDEN: "info",
	ARROWHEAD_APPROXIMATED: "warn",
	STYLE_IGNORED: "warn",
	LOW_CONTRAST: "warn",
	LINK_REJECTED: "warn",
	NODE_IN_MULTIPLE_GROUPS: "warn",
	CONNECT_TO_SECTION_FALLBACK: "warn",
	ER_TABLES_UNAVAILABLE: "warn",
	SELF_LOOP_SKIPPED: "warn",
	OVERLAPS_EXISTING: "warn",
	FONT_FALLBACK: "warn",
	EXCLUDES_NOT_SHADED: "warn",
	ENDPOINT_FALLBACK: "warn",
	ROUTE_OVERLAPS: "warn",
	EDITS_DISCARDED: "warn",
	REPLACE_INCOMPLETE: "warn",
	META_INVALID: "warn",
	FINALIZE_FAILED: "warn",
} as const satisfies Record<string, WarningLevel>;

export type WarningCode = keyof typeof WARNING_LEVELS;

const DEFAULT_WARNING_MESSAGES: Record<WarningCode, string> = {
	FENCE_STRIPPED: "Removed the Markdown code fence around the Mermaid source.",
	DIRECTIVE_IGNORED: "Ignored Mermaid configuration (front matter config, %%{init}%% directives or layout engines).",
	NEWLINE_ESCAPE_CONVERTED: "Turned literal \\n in labels into line breaks.",
	HTML_STRIPPED: "Removed HTML tags FigJam can't show; their text was kept.",
	ENTITY_UNKNOWN: "Left unknown entity codes as typed.",
	ICON_IGNORED: "Icons and images aren't fetched; drew the label instead.",
	SHAPE_APPROXIMATED: "FigJam has no exact match for some shapes; drew the nearest FigJam shape.",
	NODE_DATA_KEY_IGNORED: "Ignored unknown keys in @{ … } data.",
	LINK_CAP_LETTER: "Treated a letter right after a link as an o/x arrowhead; add a space if it was part of the node id.",
	INTERACTION_IGNORED: "Ignored click callbacks and other interactions FigJam can't run.",
	UNSUPPORTED_STATEMENT: "Ignored statements that don't affect the drawing.",
	COLOR_SNAPPED: "Snapped colors to the nearest FigJam palette color (style.colorMode: \"exact\" keeps them).",
	SUBGRAPH_DIRECTION_IGNORED: "Ignored a subgraph direction because links cross its border (Mermaid does the same).",
	LAYOUT_FALLBACK: "Laid out groups as nested boxes because the compound layout failed.",
	SIZE_DRIFT: "Adjusted nodes FigJam resized after drawing.",
	TICKS_COARSENED: "Used a coarser axis tick interval to stay under the tick limit.",
	MESSAGE_WITHOUT_TEXT: "Accepted messages without ': text'.",
	ANIMATION_IGNORED: "Edge animation isn't supported in FigJam and was ignored.",
	ROUTE_CHECK_SKIPPED: "Couldn't check the drawn route of some connectors.",
	GROUP_SKIPPED: "Couldn't group some decorative parts; they were left ungrouped.",
	ROOT_GROWN: "Grew the diagram's section to keep nodes people added.",
	STALE_NODES_REMOVED: "Removed leftovers from an earlier interrupted replace.",
	ID_REMAPPED: "Renamed ids that aren't valid Mermaid or graph ids (see idMap).",
	LABEL_TRUNCATED: "Shortened labels over the length limit.",
	LABEL_HIDDEN: "FigJam shows no text inside crossed-circle and OR shapes; their labels are kept on the shape but not visible.",
	ARROWHEAD_APPROXIMATED: "FigJam has no matching arrowhead for some links; drew the nearest one.",
	STYLE_IGNORED: "Ignored style properties or values FigJam can't apply.",
	LOW_CONTRAST: "Some text colors have under 3:1 contrast against their fill.",
	LINK_REJECTED: "Dropped links that aren't http, https or mailto.",
	NODE_IN_MULTIPLE_GROUPS: "Some nodes are listed in several unrelated subgraphs; each stays in the first one.",
	CONNECT_TO_SECTION_FALLBACK: "FigJam refused connectors to sections; attached them to a node inside instead.",
	ER_TABLES_UNAVAILABLE: "FigJam tables weren't available; drew entities as shapes.",
	SELF_LOOP_SKIPPED: "FigJam refused self-loop connectors; they were skipped.",
	OVERLAPS_EXISTING: "The diagram overlaps other content on the board.",
	FONT_FALLBACK: "A font wasn't available; used a fallback.",
	EXCLUDES_NOT_SHADED: "Too many excluded days to shade them all.",
	ENDPOINT_FALLBACK: "FigJam refused some connector endpoints; used a fallback attachment.",
	ROUTE_OVERLAPS: "Some connectors cross shapes or labels.",
	EDITS_DISCARDED: "Replaced a diagram people had edited; their edits were discarded.",
	REPLACE_INCOMPLETE:
		"Some nodes from the previous version are still on the board; they are marked stale and the next figjam_replace_diagram removes them.",
	META_INVALID: "Ignored invalid diagram data stored on the board.",
	FINALIZE_FAILED: "The diagram is complete, but the final adjustment pass failed.",
};

export interface Warning {
	code: WarningCode;
	level: WarningLevel;
	message: string;
	count: number;
	examples: string[];
	/** Per-category counts (ENDPOINT_FALLBACK levels); summed on merge. */
	details?: Record<string, number>;
}

export interface WarningOptions {
	message?: string;
	example?: string;
	line?: number;
	count?: number;
	details?: Record<string, number>;
}

export const MAX_WARNING_EXAMPLES = 10;
export const MAX_WARNING_CODES = 25;

/** Aggregates warnings by code so a 400-node diagram yields one entry per problem. */
export class WarningSink {
	private readonly byCode = new Map<WarningCode, Warning>();

	add(code: WarningCode, opts: WarningOptions = {}): void {
		let w = this.byCode.get(code);
		if (!w) {
			w = {
				code,
				level: WARNING_LEVELS[code],
				message: opts.message ?? DEFAULT_WARNING_MESSAGES[code],
				count: 0,
				examples: [],
			};
			this.byCode.set(code, w);
		}
		w.count += opts.count ?? 1;
		const example = formatExample(opts.example, opts.line);
		if (example !== undefined && w.examples.length < MAX_WARNING_EXAMPLES && !w.examples.includes(example)) {
			w.examples.push(example);
		}
		if (opts.details) {
			const d = w.details ?? (w.details = Object.create(null) as Record<string, number>);
			for (const [k, v] of Object.entries(opts.details)) d[k] = (d[k] ?? 0) + v;
		}
	}

	has(code: WarningCode): boolean {
		return this.byCode.has(code);
	}

	get(code: WarningCode): Warning | undefined {
		return this.byCode.get(code);
	}

	get size(): number {
		return this.byCode.size;
	}

	merge(warnings: readonly Warning[]): void {
		for (const w of warnings) {
			const existing = this.byCode.get(w.code);
			if (!existing) {
				this.byCode.set(w.code, {
					...w,
					examples: w.examples.slice(0, MAX_WARNING_EXAMPLES),
					details: w.details ? { ...w.details } : undefined,
				});
				continue;
			}
			existing.count += w.count;
			for (const ex of w.examples) {
				if (existing.examples.length >= MAX_WARNING_EXAMPLES) break;
				if (!existing.examples.includes(ex)) existing.examples.push(ex);
			}
			if (w.details) {
				const d = existing.details ?? (existing.details = Object.create(null) as Record<string, number>);
				for (const [k, v] of Object.entries(w.details)) d[k] = (d[k] ?? 0) + v;
			}
		}
	}

	/**
	 * At most 25 codes. `warn` entries come first so a flood of info notes can
	 * never push out something the user should act on.
	 */
	toArray(): Warning[] {
		const all = [...this.byCode.values()];
		const ordered = [...all.filter((w) => w.level === "warn"), ...all.filter((w) => w.level === "info")];
		return ordered.slice(0, MAX_WARNING_CODES).map((w) => {
			const out: Warning = { code: w.code, level: w.level, message: w.message, count: w.count, examples: [...w.examples] };
			if (w.details) out.details = { ...w.details };
			return out;
		});
	}
}

function formatExample(example: string | undefined, line: number | undefined): string | undefined {
	if (example !== undefined && line !== undefined) return `${example} (line ${line})`;
	if (example !== undefined) return example;
	if (line !== undefined) return `line ${line}`;
	return undefined;
}
