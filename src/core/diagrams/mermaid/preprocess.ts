/**
 * Mermaid preprocessing shared by every diagram type (spec §9.1): size caps,
 * code fences, front matter, `%%{…}%%` directives, `%%` comments and
 * diagram-type detection.
 *
 * Removed content is blanked in place rather than deleted, so line numbers
 * (and, for directives, columns) in errors point at what the user wrote.
 */

import { DiagramError, parseError, type WarningSink } from "../errors.js";
import { formatCount, limitError, type DiagramLimits } from "../limits.js";

export type MermaidType = "flowchart" | "state" | "sequence" | "er" | "gantt" | "architecture";

export const SUPPORTED_HEADERS: ReadonlyMap<string, MermaidType> = new Map([
	["graph", "flowchart"],
	["flowchart", "flowchart"],
	["flowchart-elk", "flowchart"],
	["stateDiagram", "state"],
	["stateDiagram-v2", "state"],
	["sequenceDiagram", "sequence"],
	["erDiagram", "er"],
	["gantt", "gantt"],
	["architecture-beta", "architecture"],
]);

export const UNSUPPORTED_HEADERS: readonly string[] = [
	"classDiagram",
	"classDiagram-v2",
	"pie",
	"mindmap",
	"timeline",
	"journey",
	"quadrantChart",
	"gitGraph",
	"C4Context",
	"C4Container",
	"C4Component",
	"C4Dynamic",
	"C4Deployment",
	"requirementDiagram",
	"sankey-beta",
	"xychart-beta",
	"block-beta",
	"packet-beta",
	"kanban",
	"radar-beta",
	"treemap-beta",
	"zenuml",
];

/** The supported list as error messages and `supported` arrays give it. */
export const SUPPORTED_TYPE_NAMES: readonly string[] = [
	"flowchart (graph)",
	"stateDiagram / stateDiagram-v2",
	"sequenceDiagram",
	"erDiagram",
	"gantt",
	"architecture-beta",
];

export interface Preprocessed {
	type: MermaidType;
	/** The header token as written ("graph", "stateDiagram-v2", …). */
	header: string;
	/** 1-based line of the header. */
	headerLine: number;
	/** Offset in `text` just after the header token. */
	headerEnd: number;
	/** Cleaned source, lines joined with "\n". */
	text: string;
	/** Cleaned lines (index = line − 1). */
	lines: string[];
	/** Normalized original lines, for snippets. */
	original: string[];
	/** Offset of each line in `text`. */
	lineStarts: number[];
	title?: string;
	displayMode?: string;
}

const FENCE_RE = /^\s*(`{3,}|~{3,})\s*([A-Za-z0-9_-]*)[^`~]*$/;
const HEADER_TOKEN_RE = /^(\s*)([A-Za-z][A-Za-z0-9_-]*)/;

function isBlank(s: string): boolean {
	return s.trim().length === 0;
}

function firstNonBlank(lines: string[], from = 0): number {
	for (let i = from; i < lines.length; i++) if (!isBlank(lines[i])) return i;
	return -1;
}

/** YAML scalar: plain, 'single' ('' escapes a quote) or "double" (\" and \\ escapes). */
function yamlScalar(v: string): string {
	const t = v.trim();
	if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
		return t.slice(1, -1).replace(/\\(["\\nt])/g, (_m, c: string) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
	}
	if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
	// Plain scalars end at a comment.
	const hash = t.search(/\s#/);
	return (hash >= 0 ? t.slice(0, hash) : t).trim();
}

export function preprocessMermaid(input: string, limits: DiagramLimits, warnings: WarningSink): Preprocessed {
	const normalized = input.replace(/\r\n?/g, "\n");
	if (normalized.length > limits.MERMAID_MAX_CHARS) {
		throw limitError(
			limits,
			"mermaidChars",
			normalized.length,
			limits.MERMAID_MAX_CHARS,
			`The Mermaid source is ${formatCount(normalized.length)} characters; the limit is ${formatCount(limits.MERMAID_MAX_CHARS)}.`,
		);
	}
	const original = normalized.split("\n");
	if (original.length > limits.MERMAID_MAX_LINES) {
		throw limitError(
			limits,
			"mermaidLines",
			original.length,
			limits.MERMAID_MAX_LINES,
			`The Mermaid source has ${formatCount(original.length)} lines; the limit is ${formatCount(limits.MERMAID_MAX_LINES)}.`,
		);
	}
	for (let i = 0; i < original.length; i++) {
		if (original[i].length > limits.MERMAID_MAX_LINE_CHARS) {
			throw limitError(
				limits,
				"lineChars",
				original[i].length,
				limits.MERMAID_MAX_LINE_CHARS,
				`Line ${i + 1} is ${formatCount(original[i].length)} characters; the limit is ${formatCount(limits.MERMAID_MAX_LINE_CHARS)} per line.`,
				i + 1,
			);
		}
	}

	const lines = original.slice();

	// 1. Code fences
	const f = firstNonBlank(lines);
	if (f >= 0) {
		const m = FENCE_RE.exec(lines[f]);
		if (m && (m[2] === "" || m[2].toLowerCase() === "mermaid")) {
			lines[f] = "";
			let last = lines.length - 1;
			while (last > f && isBlank(lines[last])) last--;
			if (last > f) {
				const close = lines[last].trim();
				if (close.length >= m[1].length && close === close[0].repeat(close.length) && close[0] === m[1][0]) {
					lines[last] = "";
				}
			}
			warnings.add("FENCE_STRIPPED");
		}
	}

	// 2. Front matter
	let title: string | undefined;
	let displayMode: string | undefined;
	const fm = firstNonBlank(lines);
	if (fm >= 0 && lines[fm].trim() === "---") {
		let end = -1;
		for (let i = fm + 1; i < lines.length; i++) {
			if (lines[i].trim() === "---") {
				end = i;
				break;
			}
		}
		if (end < 0) {
			throw parseError({
				line: fm + 1,
				column: 1,
				sourceLine: original[fm],
				message: `Mermaid parse error on line ${fm + 1}: front matter opened here was never closed with '---'.`,
			});
		}
		const ignored: string[] = [];
		for (let i = fm + 1; i < end; i++) {
			const km = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:(.*)$/.exec(lines[i]);
			if (!km) continue; // indented (nested) lines belong to an ignored key
			const key = km[1];
			if (key === "title") title = yamlScalar(km[2]);
			else if (key === "displayMode") displayMode = yamlScalar(km[2]);
			else if (!ignored.includes(key)) ignored.push(key);
		}
		if (ignored.length) warnings.add("DIRECTIVE_IGNORED", { example: `front matter: ${ignored.join(", ")}` });
		for (let i = fm; i <= end; i++) lines[i] = "";
	}

	// 3. %%{ … }%% directives (may span lines): blank them, keeping newlines and columns.
	let joined = lines.join("\n");
	if (joined.includes("%%{")) {
		let out = "";
		let i = 0;
		while (i < joined.length) {
			const open = joined.indexOf("%%{", i);
			if (open < 0) {
				out += joined.slice(i);
				break;
			}
			const close = joined.indexOf("}%%", open + 3);
			if (close < 0) {
				const line = joined.slice(0, open).split("\n").length;
				const col = open - joined.lastIndexOf("\n", open - 1);
				throw parseError({
					line,
					column: col,
					sourceLine: original[line - 1] ?? "",
					message: `Mermaid parse error on line ${line}, column ${col}: the %%{ directive was never closed with }%%.`,
				});
			}
			out += joined.slice(i, open) + joined.slice(open, close + 3).replace(/[^\n]/g, " ");
			i = close + 3;
			warnings.add("DIRECTIVE_IGNORED", { example: "%%{ … }%%" });
		}
		joined = out;
	}
	const cleaned = joined.split("\n");

	// 4. %% comments outside quoted and markdown strings. Markdown strings ("`…`")
	// may span lines; a plain quote that never closes ends with its line.
	let inMarkdown = false;
	for (let li = 0; li < cleaned.length; li++) {
		const line = cleaned[li];
		let inQuote = inMarkdown;
		let cut = -1;
		for (let i = 0; i < line.length; i++) {
			const c = line[i];
			if (inMarkdown) {
				if (c === "`" && line[i + 1] === '"') {
					inMarkdown = false;
					inQuote = false;
					i++;
				}
				continue;
			}
			if (c === '"') {
				if (!inQuote && line[i + 1] === "`") {
					inMarkdown = true;
					inQuote = true;
					i++;
					continue;
				}
				inQuote = !inQuote;
				continue;
			}
			if (!inQuote && c === "%" && line[i + 1] === "%") {
				cut = i;
				break;
			}
		}
		if (cut >= 0) cleaned[li] = line.slice(0, cut);
	}

	const text = cleaned.join("\n");
	const lineStarts: number[] = [];
	{
		let off = 0;
		for (const l of cleaned) {
			lineStarts.push(off);
			off += l.length + 1;
		}
	}

	// 5. Type detection
	const h = firstNonBlank(cleaned);
	if (h < 0) {
		throw new DiagramError({ code: "EMPTY_DIAGRAM", message: "The Mermaid source is empty (or only comments)." });
	}
	const tm = HEADER_TOKEN_RE.exec(cleaned[h]);
	const column = (tm ? tm[1].length : cleaned[h].length - cleaned[h].trimStart().length) + 1;
	const token = tm ? tm[2] : "";
	const type = SUPPORTED_HEADERS.get(token);
	if (!type) {
		const unsupported = UNSUPPORTED_HEADERS.find((u) => u.toLowerCase() === token.toLowerCase());
		if (unsupported) {
			throw new DiagramError({
				code: "UNSUPPORTED_DIAGRAM_TYPE",
				message: `Mermaid '${unsupported}' diagrams aren't supported. Supported: ${SUPPORTED_TYPE_NAMES.join(", ")}. For anything else, pass a JSON graph (nodes, edges, groups).`,
				line: h + 1,
				supported: [...SUPPORTED_TYPE_NAMES],
			});
		}
		const near = [...SUPPORTED_HEADERS.keys()].find((k) => k.toLowerCase() === token.toLowerCase());
		if (near) {
			throw parseError({
				line: h + 1,
				column,
				sourceLine: original[h],
				expected: [`'${near}'`],
				found: `'${token}'`,
				message: `Mermaid parse error on line ${h + 1}, column ${column}: unknown diagram type '${token}'; did you mean '${near}'? Diagram types are case-sensitive.`,
			});
		}
		const foundCh = token || cleaned[h].trim()[0];
		throw parseError({
			line: h + 1,
			column,
			sourceLine: original[h],
			expected: ["a diagram type (flowchart, stateDiagram-v2, sequenceDiagram, erDiagram, gantt, architecture-beta)"],
			found: `'${foundCh}'`,
		});
	}
	if (token === "flowchart-elk") warnings.add("DIRECTIVE_IGNORED", { example: "flowchart-elk (ELK layout)", line: h + 1 });

	return {
		type,
		header: token,
		headerLine: h + 1,
		headerEnd: lineStarts[h] + column - 1 + token.length,
		text,
		lines: cleaned,
		original,
		lineStarts,
		title,
		displayMode,
	};
}
