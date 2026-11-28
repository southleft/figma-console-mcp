/**
 * Zod schemas shared by the diagram tools and by board-data.ts, which parses
 * options stored on the board with exactly the same schemas and caps as tool
 * input (spec §18). Gemini-safe: no z.any, z.lazy or z.record; groups are flat
 * with `parent` references.
 */

import { z } from "zod";
import { CAPS } from "./model.js";

export const DIRECTION = z.enum(["TB", "TD", "BT", "LR", "RL"]);

export const COLOR = z
	.string()
	.regex(/^(#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|[A-Za-z][A-Za-z_-]{2,30})$/)
	.describe(
		"Hex (#rgb, #rgba, #rrggbb, #rrggbbaa) or a name. Names resolve to a FigJam palette color first (lightBlue, yellow, violet, ...), then to a CSS color name.",
	);

/** No ':' (Mermaid can't express it). to-mermaid still remaps ids Mermaid can't take as-is. */
export const GRAPH_ID = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
export const FIGMA_NODE_ID = /^\d+[:-]\d+$/;
export const LINE_TYPE = z.enum(["elbowed", "straight", "curved"]);

export const graphSchema = z.object({
	direction: DIRECTION.optional().describe("Default TB."),
	markdown: z
		.boolean()
		.optional()
		.describe(
			"Parse **bold** and *italic* in labels (CommonMark rules). Default false: labels are literal apart from \\n and <br> line breaks.",
		),
	nodes: z
		.array(
			z.object({
				id: z
					.string()
					.regex(GRAPH_ID)
					.describe("Unique id (letters, digits, _ . -). Edges refer to it; the result maps it to the Figma node id."),
				label: z.string().max(1000).optional().describe("Text shown (defaults to id). \\n or <br> for line breaks."),
				shape: z
					.string()
					.max(40)
					.optional()
					.describe(
						"Mermaid shape name (rect, rounded, stadium, diamond, circle, cyl, hex, lean-r, trap-b, doc, docs, folder, h-cyl, text, ...) or a FigJam shapeType (DIAMOND, ENG_DATABASE, ...). Default rounded.",
					),
				kind: z
					.enum(["shape", "sticky", "text"])
					.optional()
					.describe("shape (default), sticky note, or plain text (still connectable)."),
				group: z.string().regex(GRAPH_ID).optional().describe("Id of the group (section) the node sits in."),
				color: COLOR.optional(),
				textColor: COLOR.optional(),
				link: z.string().max(2000).optional().describe("https://, http:// or mailto: link set on the label."),
			}),
		)
		.min(1)
		.max(500),
	edges: z
		.array(
			z.object({
				from: z.string().regex(GRAPH_ID).describe("Node or group id."),
				to: z.string().regex(GRAPH_ID).describe("Node or group id."),
				label: z.string().max(300).optional(),
				line: z.enum(["solid", "dotted", "thick"]).optional(),
				arrow: z.enum(["end", "start", "both", "none"]).optional().describe("Default end."),
				startCap: z.enum(CAPS).optional().describe("Overrides arrow at the start. ERD_* caps draw crow's-foot cardinality."),
				endCap: z.enum(CAPS).optional().describe("Overrides arrow at the end."),
				color: COLOR.optional(),
				lineType: LINE_TYPE.optional(),
				minLength: z.number().int().min(1).max(8).optional().describe("Minimum ranks between the two ends."),
			}),
		)
		.max(1000)
		.optional(),
	groups: z
		.array(
			z.object({
				id: z.string().regex(GRAPH_ID),
				label: z.string().max(200).optional(),
				parent: z.string().regex(GRAPH_ID).optional().describe("Enclosing group id."),
				color: COLOR.optional(),
				direction: DIRECTION.optional().describe("Used when no edge crosses this group's border."),
			}),
		)
		.max(100)
		.optional(),
});

export type GraphInput = z.infer<typeof graphSchema>;

export const styleSchema = z.object({
	theme: z.enum(["figjam", "mono", "mermaid"]).optional().describe("Default figjam."),
	colorMode: z
		.enum(["palette", "exact"])
		.optional()
		.describe("palette (default) snaps colors to FigJam's palette; exact keeps your colors, including alpha."),
	fontSize: z.number().int().min(10).max(32).optional().describe("Node text size. Default 16."),
	spacing: z.enum(["compact", "normal", "roomy"]).optional(),
	lineType: LINE_TYPE.optional().describe("Default elbowed (curved for state diagrams)."),
	arrowhead: z
		.enum(["open", "filled"])
		.optional()
		.describe("Flowchart/JSON arrowheads. Default open (FigJam's default)."),
	maxNodeWidth: z.number().int().min(120).max(640).optional().describe("Text wraps beyond this. Default 260. Diamonds and ellipses wrap narrower and may come out wider."),
});

export type StyleOptions = z.infer<typeof styleSchema>;

export const sequenceOptionsSchema = z.object({
	mirrorParticipants: z.boolean().optional().describe("Repeat participant boxes at the bottom. Default true."),
});

export const ganttOptionsSchema = z.object({
	showDependencies: z.boolean().optional().describe("Draw arrows for 'after' dependencies. Default false."),
	today: z
		.string()
		.regex(/^\d{4}-\d{2}-\d{2}$/)
		.optional()
		.describe("Date for the today marker. Default: current UTC date."),
	pixelsPerDay: z.number().min(0.5).max(400).optional(),
});

export const erOptionsSchema = z.object({
	entityStyle: z
		.enum(["table", "shape"])
		.optional()
		.describe("table (default) draws FigJam tables; shape draws one shape per entity."),
});

export const CONTAINER = z.enum(["section", "none"]);
