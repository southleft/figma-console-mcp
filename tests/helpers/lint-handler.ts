/**
 * Runs the REAL LINT_DESIGN handler from figma-desktop-bridge/code.js against
 * mock nodes, so a lint rule is tested as the plugin runs it rather than as a
 * copy of its logic kept in a test.
 *
 * The handler body is sliced out of code.js between its first and last
 * statements and run as an async function with a stand-in `figma` global.
 */
import { readFileSync } from "fs";
import { join } from "path";

const src = readFileSync(join(__dirname, "..", "..", "figma-desktop-bridge", "code.js"), "utf8");
const start = src.indexOf("      console.log('🌉 [Desktop Bridge] Running design lint...');");
const end = src.indexOf("    } catch (error) {\n      var errorMsg = error && error.message ? error.message : String(error);\n      console.error('🌉 [Desktop Bridge] Lint design error:'");
if (start < 0 || end < 0 || end < start) throw new Error("LINT_DESIGN handler markers not found in code.js");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const handler = new AsyncFunction("figma", "msg", src.slice(start, end));

export interface LintRun {
	/** The handler's response data: categories, summary, nodesScanned… */
	data: any;
	/** Findings per rule id (empty rules are absent). */
	by: Record<string, any[]>;
}

/** Lint `root` with the plugin's handler. `rules` are rule ids or groups, as the tool takes them. */
export async function runLintHandler(root: any, msg: { rules?: string[]; maxDepth?: number; maxFindings?: number } = {}): Promise<LintRun> {
	let result: any;
	const figma = {
		mixed: Symbol("mixed"),
		currentPage: root,
		getNodeByIdAsync: async () => root,
		getLocalPaintStylesAsync: async () => [],
		getLocalTextStylesAsync: async () => [],
		getStyleByIdAsync: async () => null,
		variables: { getLocalVariablesAsync: async () => [], getVariableByIdAsync: async () => null },
		ui: { postMessage: (m: any) => (result = m) },
	};
	const log = jest.spyOn(console, "log").mockImplementation(() => {});
	try {
		await handler(figma, { type: "LINT_DESIGN", nodeId: root.id, requestId: "t", ...msg });
	} finally {
		log.mockRestore();
	}
	if (!result?.success) throw new Error(result?.error ?? "lint failed");
	const by: Record<string, any[]> = {};
	for (const c of result.data.categories) by[c.rule] = c.nodes;
	return { data: result.data, by };
}
