/**
 * Synchronous Plugin API calls that throw under `documentAccess: dynamic-page`.
 *
 * The bridge's manifest uses dynamic page loading, where the synchronous
 * getters (node.mainComponent, figma.getNodeById, figma.variables.getVariableById,
 * figma.getLocalTextStyles…) throw "Cannot call with documentAccess:
 * dynamic-page. Use …Async instead". Inside a try/catch that turns a feature
 * off without a trace. That is how the deep read lost every mainComponent
 * (tests/deep-component-main-component.test.ts), and the same pattern had:
 *
 *  - left figma_lint_design's token-misuse rule dead (getVariableById);
 *  - dropped the details from figma_get_selection({ verbose: true }), with no
 *    error (getNodeById);
 *  - put getNodeById in the fix snippets figma_check_design_parity hands out
 *    to run through figma_execute, and n.mainComponent in a docs example.
 */
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";

const root = join(__dirname, "..");
const read = (...p: string[]) => readFileSync(join(root, ...p), "utf8");

function filesUnder(dir: string, exts: string[]): string[] {
	const out: string[] = [];
	for (const name of readdirSync(join(root, dir))) {
		const rel = join(dir, name);
		if (statSync(join(root, rel)).isDirectory()) out.push(...filesUnder(rel, exts));
		else if (exts.some((e) => name.endsWith(e))) out.push(rel);
	}
	return out;
}

describe("no synchronous getter that dynamic-page forbids", () => {
	// Call forms only, with the figma. prefix: the REST client has its own getLocalVariables().
	const BANNED = [
		/figma\.getNodeById\(/,
		/figma\.getStyleById\(/,
		/figma\.variables\.(getVariableById|getVariableCollectionById|getLocalVariables|getLocalVariableCollections)\(/,
		/figma\.(getLocalTextStyles|getLocalPaintStyles|getLocalEffectStyles|getLocalGridStyles)\(/,
	];
	const files = [
		"figma-desktop-bridge/code.js",
		...filesUnder("src", [".ts"]),
		...filesUnder("docs", [".md", ".mdx"]),
		...filesUnder("skills", [".md"]),
	];

	it("in the plugin, the scripts the server sends it, the docs or the skills", () => {
		const hits: string[] = [];
		for (const file of files) {
			read(file)
				.split("\n")
				.forEach((line, i) => {
					if (BANNED.some((re) => re.test(line))) hits.push(`${file}:${i + 1}: ${line.trim().slice(0, 100)}`);
				});
		}
		expect(hits).toEqual([]);
	});
});

describe("figma_lint_design token-misuse (was silently dead)", () => {
	const src = read("figma-desktop-bridge", "code.js");
	const start = src.indexOf("      console.log('🌉 [Desktop Bridge] Running design lint...');");
	const end = src.indexOf("    } catch (error) {\n      var errorMsg = error && error.message ? error.message : String(error);\n      console.error('🌉 [Desktop Bridge] Lint design error:'");
	const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
	const runLint = new AsyncFunction("figma", "msg", src.slice(start, end));

	const NAMES: Record<string, string> = {
		"V:bg": "bg/surface/raised",
		"V:text": "text/primary",
		"V:semantic": "semantic/color/background/weaker",
	};
	const fill = (variableId: string) => [{ type: "SOLID", visible: true, opacity: 1, color: { r: 0.5, g: 0.5, b: 0.5 }, boundVariables: { color: { type: "VARIABLE_ALIAS", id: variableId } } }];
	let n = 0;
	const node = (type: string, name: string, o: any = {}, children: any[] = []) => {
		const x: any = { id: `${++n}:1`, type, name, visible: true, width: 100, height: 40, fills: [], strokes: [], layoutMode: "VERTICAL", ...o };
		if (type !== "TEXT") {
			x.children = children;
			for (const c of children) c.parent = x;
		}
		return x;
	};
	async function lint(rootNode: any) {
		let result: any;
		const figma = {
			currentPage: rootNode,
			getNodeByIdAsync: async () => rootNode,
			getLocalPaintStylesAsync: async () => [],
			getLocalTextStylesAsync: async () => [],
			variables: {
				getLocalVariablesAsync: async () => [],
				// What Figma does in dynamic-page mode.
				getVariableById: () => {
					throw new Error("in getVariableById: Cannot call with documentAccess: dynamic-page. Use figma.variables.getVariableByIdAsync instead.");
				},
				getVariableByIdAsync: jest.fn(async (id: string) => (NAMES[id] ? { id, name: NAMES[id] } : null)),
			},
			ui: { postMessage: (m: any) => (result = m) },
		};
		const log = jest.spyOn(console, "log").mockImplementation(() => {});
		try {
			await runLint(figma, { type: "LINT_DESIGN", nodeId: rootNode.id, rules: ["token-misuse"], requestId: "t" });
		} finally {
			log.mockRestore();
		}
		if (!result?.success) throw new Error(result?.error ?? "lint failed");
		return { data: result.data, figma, findings: (result.data.categories.find((c: any) => c.rule === "token-misuse")?.nodes ?? []) as any[] };
	}

	it("flags a background token used as a text colour", async () => {
		const label = node("TEXT", "Label", { fills: fill("V:bg") });
		const { findings } = await lint(node("FRAME", "Screen", {}, [label]));
		expect(findings).toHaveLength(1);
		expect(findings[0]).toMatchObject({ id: label.id, name: "Label", type: "TEXT", variable: "bg/surface/raised", usage: "text fill" });
	});

	it("flags a text token used as a container fill", async () => {
		const panel = node("FRAME", "Panel", { fills: fill("V:text") }, [node("TEXT", "Label", { fills: fill("V:text") })]);
		const { findings } = await lint(node("FRAME", "Screen", {}, [panel]));
		expect(findings.map((f) => `${f.name}: ${f.usage}`)).toEqual(["Panel: background fill"]);
	});

	it("says nothing about tokens whose names don't start with a role", async () => {
		const { findings } = await lint(node("FRAME", "Screen", { fills: fill("V:semantic") }, [node("TEXT", "Label", { fills: fill("V:semantic") })]));
		expect(findings).toEqual([]);
	});

	it("looks each variable up once", async () => {
		const labels = Array.from({ length: 5 }, (_, i) => node("TEXT", `Label ${i}`, { fills: fill("V:bg") }));
		const { findings, figma } = await lint(node("FRAME", "Screen", {}, labels));
		expect(findings).toHaveLength(5);
		expect(figma.variables.getVariableByIdAsync).toHaveBeenCalledTimes(1);
	});
});

describe("figma_get_selection verbose details", () => {
	const src = read("src", "local.ts");

	it("reads the selected nodes with the async getter, and reports a failed read", async () => {
		const from = src.indexOf("`var ids = [${nodeIds}];");
		const to = src.indexOf("return results;`", from);
		expect(from).toBeGreaterThan(0);
		const script = src.slice(from + 1, to + "return results;".length).replace("${nodeIds}", '"1:2","9:9"');
		const figma = {
			getNodeById: () => {
				throw new Error("in getNodeById: Cannot call with documentAccess: dynamic-page. Use figma.getNodeByIdAsync instead.");
			},
			getNodeByIdAsync: async (id: string) => (id === "1:2" ? { id, name: "Button", type: "INSTANCE", fills: [], opacity: 1, componentProperties: {} } : null),
		};
		const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
		const details = await new AsyncFunction("figma", script)(figma);
		expect(details).toEqual([{ id: "1:2", name: "Button", type: "INSTANCE", fills: [], opacity: 1, componentProperties: {} }]);
		expect(src).toMatch(/result\.detailsError = `Could not fetch detailed properties: \$\{details\.error \?\? "unknown error"\}`/);
	});
});
