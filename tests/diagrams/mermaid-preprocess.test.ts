import { DiagramError, WarningSink } from "../../src/core/diagrams/errors";
import { LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import { parseMermaid } from "../../src/core/diagrams/mermaid/index";
import {
	preprocessMermaid,
	SUPPORTED_HEADERS,
	SUPPORTED_TYPE_NAMES,
	UNSUPPORTED_HEADERS,
} from "../../src/core/diagrams/mermaid/preprocess";

function pre(text: string) {
	const warnings = new WarningSink();
	const result = preprocessMermaid(text, LOCAL_LIMITS, warnings);
	return { result, warnings };
}

function err(fn: () => unknown): DiagramError {
	try {
		fn();
	} catch (e) {
		if (e instanceof DiagramError) return e;
		throw e;
	}
	throw new Error("expected a DiagramError");
}

describe("preprocessMermaid", () => {
	it("strips mermaid code fences and warns FENCE_STRIPPED", () => {
		const { result, warnings } = pre("```mermaid\nflowchart LR\n  A --> B\n```\n");
		expect(result.type).toBe("flowchart");
		expect(result.headerLine).toBe(2);
		expect(result.lines[0]).toBe("");
		expect(result.lines[3]).toBe("");
		expect(warnings.has("FENCE_STRIPPED")).toBe(true);
	});

	it("strips a bare fence and a tilde fence", () => {
		expect(pre("```\ngraph TD\nA-->B\n```").result.type).toBe("flowchart");
		expect(pre("~~~mermaid\ngraph TD\nA-->B\n~~~").result.type).toBe("flowchart");
	});

	it("reads a front-matter title and displayMode; warns DIRECTIVE_IGNORED for config", () => {
		const { result, warnings } = pre(
			'---\ntitle: "Checkout \\"flow\\""\ndisplayMode: compact\nconfig:\n  theme: dark\n---\nflowchart LR\nA-->B',
		);
		expect(result.title).toBe('Checkout "flow"');
		expect(result.displayMode).toBe("compact");
		expect(result.headerLine).toBe(7);
		expect(warnings.get("DIRECTIVE_IGNORED")?.examples[0]).toContain("config");
	});

	it("reads single-quoted and plain front-matter scalars", () => {
		expect(pre("---\ntitle: 'It''s here'\n---\ngraph TD\nA").result.title).toBe("It's here");
		expect(pre("---\ntitle: Plain words # comment\n---\ngraph TD\nA").result.title).toBe("Plain words");
	});

	it("an unclosed front matter is an error on its line", () => {
		const e = err(() => pre("---\ntitle: x\ngraph TD\nA"));
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.line).toBe(1);
	});

	it("removes %%{init}%% directives, including multi-line ones", () => {
		const { result, warnings } = pre('%%{init: {"theme": "dark"}}%%\nflowchart LR\n%%{\n  init: { "flowchart": { "curve": "basis" } }\n}%%\nA --> B');
		expect(result.type).toBe("flowchart");
		expect(result.headerLine).toBe(2);
		expect(result.lines[2].trim()).toBe("");
		expect(result.lines[3].trim()).toBe("");
		expect(result.lines[4].trim()).toBe("");
		expect(result.lines[5]).toBe("A --> B");
		expect(warnings.get("DIRECTIVE_IGNORED")?.count).toBe(2);
	});

	it("an unclosed directive is an error", () => {
		const e = err(() => pre("%%{init: {}\nflowchart LR\nA"));
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.line).toBe(1);
	});

	it("removes %% comments but keeps %% inside quoted labels; line numbers stay stable", () => {
		const { result } = pre('flowchart LR\n%% a comment\nA["50%% done"] --> B %% trailing\nC["`md %% kept\nstill %% kept`"] %% gone');
		expect(result.lines[1]).toBe("");
		expect(result.lines[2]).toBe('A["50%% done"] --> B ');
		expect(result.lines[3]).toBe('C["`md %% kept');
		expect(result.lines[4]).toBe('still %% kept`"] ');
		expect(result.lines).toHaveLength(5);
		const m = parseMermaid('flowchart LR\n%% a comment\nA["50%% done"] --> B %% trailing');
		expect(m.kind === "flowchart" && m.graph.nodes[0].label.text).toBe("50%% done");
	});

	it.each([...SUPPORTED_HEADERS.entries()])("detects %s", (header, type) => {
		expect(pre(`${header}\n`).result.type).toBe(type);
	});

	it("TD equals TB", () => {
		const td = parseMermaid("graph TD\nA-->B");
		const tb = parseMermaid("graph TB\nA-->B");
		expect(td.kind === "flowchart" && td.graph.direction).toBe("TB");
		expect(tb.kind === "flowchart" && tb.graph.direction).toBe("TB");
	});

	it("flowchart-elk warns", () => {
		const { result, warnings } = pre("flowchart-elk LR\nA-->B");
		expect(result.type).toBe("flowchart");
		expect(warnings.get("DIRECTIVE_IGNORED")?.examples[0]).toContain("flowchart-elk");
	});

	it.each(UNSUPPORTED_HEADERS.map((h) => [h]))("rejects %s with UNSUPPORTED_DIAGRAM_TYPE and the supported list", (header) => {
		const e = err(() => pre(`${header}\n  something`));
		expect(e.code).toBe("UNSUPPORTED_DIAGRAM_TYPE");
		expect(e.supported).toEqual([...SUPPORTED_TYPE_NAMES]);
		expect(e.message).toContain(`'${header}'`);
		expect(e.message).toContain("pass a JSON graph");
		expect(e.hint).toBe("Pass a JSON graph instead.");
	});

	it("matches the spec's pie message", () => {
		const e = err(() => pre("pie\n  \"a\": 1"));
		expect(e.message).toBe(
			"Mermaid 'pie' diagrams aren't supported. Supported: flowchart (graph), stateDiagram / stateDiagram-v2, sequenceDiagram, erDiagram, gantt, architecture-beta. For anything else, pass a JSON graph (nodes, edges, groups).",
		);
	});

	it("suggests the lowercase header for Flowchart", () => {
		const e = err(() => pre("\n\nFlowchart LR\nA-->B"));
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.line).toBe(3);
		expect(e.message).toContain("did you mean 'flowchart'?");
	});

	it("an unknown header is a parse error listing the types", () => {
		const e = err(() => pre("diagram TD\nA"));
		expect(e.code).toBe("MERMAID_PARSE_ERROR");
		expect(e.message).toContain("expected a diagram type (flowchart, stateDiagram-v2, sequenceDiagram, erDiagram, gantt, architecture-beta)");
		expect(e.found).toBe("'diagram'");
	});

	it.each([[""], ["   \n\n"], ["%% only a comment\n%% another"], ["```mermaid\n```"]])("empty or comment-only input → EMPTY_DIAGRAM (%#)", (src) => {
		expect(err(() => pre(src)).code).toBe("EMPTY_DIAGRAM");
	});

	it("a line over 4,000 characters → LIMIT_EXCEEDED naming the line", () => {
		const e = err(() => pre(`flowchart LR\nA --> B\n${"x".repeat(4001)}`));
		expect(e.code).toBe("LIMIT_EXCEEDED");
		expect(e.line).toBe(3);
		expect(e.message).toContain("Line 3");
	});

	it("over 50,000 characters or 3,000 lines → LIMIT_EXCEEDED", () => {
		expect(err(() => pre(`graph TD\n${"a\n".repeat(25_001)}`)).code).toBe("LIMIT_EXCEEDED");
		expect(err(() => pre(`graph TD\n${"\n".repeat(3000)}`)).code).toBe("LIMIT_EXCEEDED");
	});

	it("normalizes CRLF", () => {
		const { result } = pre("flowchart LR\r\nA --> B\r\n");
		expect(result.lines[1]).toBe("A --> B");
	});

	it("pathological inputs (50k dashes, 10k nested brackets) finish under 2,000 ms", () => {
		const t0 = Date.now();
		// 50k dashes across lines that each stay under the per-line cap
		const dashLines = Array.from({ length: 13 }, (_, i) => `a${i}${"-".repeat(3800)}`).join("\n");
		expect(() => parseMermaid(`flowchart LR\n${dashLines}`)).toThrow(DiagramError);
		// one line of 50k dashes: rejected by the per-line cap without scanning further
		expect(() => parseMermaid(`flowchart LR\nA${"-".repeat(50_000)}`)).toThrow(DiagramError);
		// 10k nested brackets: 25 nodes, each with 200 nested pairs inside its label
		const brackets = Array.from({ length: 25 }, (_, i) => `n${i}${"[".repeat(201)}x${"]".repeat(201)}`).join("\n");
		const m = parseMermaid(`flowchart LR\n${brackets}`);
		expect(m.kind === "flowchart" && m.graph.nodes).toHaveLength(25);
		const unbalanced = Array.from({ length: 5 }, (_, i) => `n${i}${"[".repeat(3990)}`).join("\n");
		expect(() => parseMermaid(`flowchart LR\n${unbalanced}`)).toThrow(DiagramError);
		expect(Date.now() - t0).toBeLessThan(2000);
	});
});
