/**
 * parseMermaid(): preprocess, detect the diagram type, dispatch to its parser,
 * and wrap the result in a DiagramModel (spec §9).
 */

import { DiagramError, WarningSink } from "../errors.js";
import { sourceHash } from "../ids.js";
import { checkLabelLength, LOCAL_LIMITS, type DiagramLimits } from "../limits.js";
import type { DiagramModel, GanttModel, GraphKind, GraphModel, SequenceModel } from "../model.js";
import { parseEr } from "./er.js";
import { parseFlowchart } from "./flowchart.js";
import { preprocessMermaid, SUPPORTED_TYPE_NAMES, type MermaidType, type Preprocessed } from "./preprocess.js";
import { parseArchitecture } from "./architecture.js";
import { parseGantt } from "./gantt.js";
import { parseSequence } from "./sequence.js";
import { parseState } from "./state.js";

export { SUPPORTED_TYPE_NAMES } from "./preprocess.js";

/** Every Mermaid type this tool accepts (its parser may land in a later milestone). */
export const SUPPORTED_MERMAID_TYPES: readonly MermaidType[] = ["flowchart", "state", "sequence", "er", "gantt", "architecture"];

export interface ParseOptions {
	/** Flowchart/JSON arrowheads: open (FigJam's ARROW_LINES, default) or filled (ARROW_EQUILATERAL; TRIANGLE_FILLED points backward). */
	arrowhead?: "open" | "filled";
}

export type ParsedBody = {
	title?: string;
	accTitle?: string;
	accDescr?: string;
} & ({ kind: GraphKind; graph: GraphModel } | { kind: "sequence"; seq: SequenceModel } | { kind: "gantt"; gantt: GanttModel });

export type TypeParser = (
	pre: Preprocessed,
	limits: DiagramLimits,
	warnings: WarningSink,
	opts: ParseOptions,
) => ParsedBody;

const PARSERS: Partial<Record<MermaidType, TypeParser>> = {
	flowchart: (pre, limits, warnings, opts) => {
		const r = parseFlowchart(pre, limits, warnings, opts);
		return { kind: "flowchart", graph: r.graph, accTitle: r.accTitle, accDescr: r.accDescr };
	},
	state: (pre, limits, warnings) => {
		const r = parseState(pre, limits, warnings);
		return { kind: "state", graph: r.graph, accTitle: r.accTitle, accDescr: r.accDescr };
	},
	er: (pre, limits, warnings) => {
		const r = parseEr(pre, limits, warnings);
		return { kind: "er", graph: r.graph, accTitle: r.accTitle, accDescr: r.accDescr };
	},
	sequence: (pre, limits, warnings) => {
		const r = parseSequence(pre, limits, warnings);
		return { kind: "sequence", seq: r.seq, title: r.title, accTitle: r.accTitle, accDescr: r.accDescr };
	},
	gantt: (pre, limits, warnings) => {
		const r = parseGantt(pre, limits, warnings);
		return { kind: "gantt", gantt: r.gantt, title: r.title, accTitle: r.accTitle, accDescr: r.accDescr };
	},
	architecture: (pre, limits, warnings) => {
		const r = parseArchitecture(pre, limits, warnings);
		return { kind: "architecture", graph: r.graph, title: r.title, accTitle: r.accTitle, accDescr: r.accDescr };
	},
};

/** Human names of the types whose parsers are in this build, for the "not available yet" message. */
const AVAILABLE_NAMES: ReadonlyArray<[MermaidType, string]> = [
	["flowchart", "flowchart (graph)"],
	["state", "stateDiagram / stateDiagram-v2"],
	["sequence", "sequenceDiagram"],
	["er", "erDiagram"],
	["gantt", "gantt"],
	["architecture", "architecture-beta"],
];

export function parseMermaid(text: string, limits: DiagramLimits = LOCAL_LIMITS, opts: ParseOptions = {}): DiagramModel {
	const warnings = new WarningSink();
	const pre = preprocessMermaid(text, limits, warnings);
	const parser = PARSERS[pre.type];
	if (!parser) {
		// Supported by the tool, but this build doesn't include the parser yet.
		throw new DiagramError({
			code: "UNSUPPORTED_DIAGRAM_TYPE",
			message: `Mermaid '${pre.header}' diagrams aren't available in this build yet. Available now: ${AVAILABLE_NAMES.filter(([t]) => PARSERS[t]).map(([, n]) => n).join(", ")}. For anything else, pass a JSON graph (nodes, edges, groups).`,
			line: pre.headerLine,
			supported: [...SUPPORTED_TYPE_NAMES],
		});
	}
	const body = parser(pre, limits, warnings, opts);
	const title = body.title ?? pre.title;
	if (title !== undefined) checkLabelLength(limits, title, limits.MAX_TITLE, "title");
	const base = {
		warnings: warnings.toArray(),
		source: { format: "mermaid" as const, hash: sourceHash(text), text },
		...(title !== undefined && title !== "" ? { title } : {}),
		...(body.accTitle !== undefined ? { accTitle: body.accTitle } : {}),
		...(body.accDescr !== undefined ? { accDescr: body.accDescr } : {}),
	};
	if (body.kind === "sequence") return { ...base, kind: "sequence", seq: body.seq };
	if (body.kind === "gantt") return { ...base, kind: "gantt", gantt: body.gantt };
	return { ...base, kind: body.kind, graph: body.graph };
}

export { preprocessMermaid } from "./preprocess.js";
export type { MermaidType, Preprocessed } from "./preprocess.js";
