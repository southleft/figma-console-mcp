/**
 * Drift lint (spec §4.16): every code with a minimal case. Doc-level static
 * codes come from the scanner and pass through lintDocs; config-scope codes
 * come from the config loader, the index and the run planner (C1), and are
 * checked here too so the whole §4.16 table is covered in one place.
 */

import { planCliRun } from "../../src/core/codeconnect/cli-config";
import { reactCodeModel, reactExports } from "../../src/core/codeconnect/code-model";
import { type LoadedConfig, loadConfig } from "../../src/core/codeconnect/config";
import type { LintContext } from "../../src/core/codeconnect/figma-context";
import { createInlineFsPort, createNodeFsPort, type FsPort, INLINE_ROOT } from "../../src/core/codeconnect/fs-port";
import { exampleAttributes, levenshtein, lintDocs } from "../../src/core/codeconnect/lint";
import { parseCodeConnectSource, scanRepo } from "../../src/core/codeconnect/scan";
import type { CodeConnectDoc, FigmaComponentContext, LintIssue } from "../../src/core/codeconnect/types";
import { fixtureContext } from "./goldens";
import { cleanupTempDirs, copyFixture, FILE_KEY, figmaUrl, makeTempDir, writeFiles } from "./helpers";

// Some tests spawn real child processes or read whole fixture repos; under a loaded CI
// machine the default 5 s per test is too tight. Timing assertions inside stay explicit.
jest.setTimeout(60_000);

let nodeFs: FsPort;
beforeAll(async () => {
	nodeFs = await createNodeFsPort();
});
afterEach(() => cleanupTempDirs());

const cfg: LoadedConfig = {
	path: "figma.config.json",
	projectDir: ".",
	cc: {},
	legacy: false,
	effective: { parser: "react", parserSource: "config", include: ["src/**/*.figma.ts"], includeSource: "config", exclude: [], label: "React", labelSource: "config" },
	issues: [],
};

function parse(body: string, opts: { nodeId?: string; file?: string; header?: string } = {}): CodeConnectDoc {
	const header = opts.header ?? `// url=${figmaUrl(opts.nodeId ?? "10:30")}`;
	const r = parseCodeConnectSource(opts.file ?? "src/Button.figma.ts", `${header}\nimport figma from 'figma'\nconst instance = figma.selectedInstance\n${body}\nexport default { example: figma.code\`x\` }`, { cfg, root: "/r" });
	return r.docs[0];
}

const contexts = (entries: Array<[string, LintContext]>) => new Map(entries.map(([id, c]) => [`${FILE_KEY}:${id}`, c]));
const button = fixtureContext("button");
const codes = (issues: LintIssue[]) => issues.map((i) => i.code);

describe("node and property checks", () => {
	it("E_NODE_NOT_FOUND, E_NOT_COMPONENT, E_IS_VARIANT", async () => {
		const issues = await lintDocs(
			[parse("", { nodeId: "1:1" }), parse("", { nodeId: "1:2" }), parse("", { nodeId: "10:31" })],
			contexts([
				["1:1", { missing: true }],
				["1:2", { notComponent: "FRAME" }],
				["10:31", { variantOf: "10:30" }],
			]),
		);
		expect(issues.map((i) => [i.code, i.severity, i.scope])).toEqual([
			["E_NODE_NOT_FOUND", "error", "doc"],
			["E_NOT_COMPONENT", "error", "doc"],
			["E_IS_VARIANT", "error", "doc"],
		]);
		expect(issues[0].message).toBe(`Node 1:1 isn't in ${FILE_KEY}. It may have been deleted or moved to another file.`);
		expect(issues[2].fix).toBe("Point the url at the component set: node-id=10-30.");
	});

	it("E_UNKNOWN_PROPERTY with a case-insensitive or Levenshtein suggestion; E_WRONG_ACCESSOR", async () => {
		const d = parse(
			[
				"const a = instance.getEnum('size', { Small: 'sm' })",
				"const b = instance.getString('Lable')",
				"const c = instance.getString('Totally Different')",
				"const d = instance.getEnum('Label', { A: 'a' })",
				"const e = instance.getInstanceSwap('Size')",
				"const f = instance.getSlot('Icon')",
				"const g = instance.getBoolean('Variant')",
				"const h = instance.getBoolean('Show Icon')",
			].join("\n"),
		);
		const issues = (await lintDocs([d], contexts([["10:30", button]]))).filter((i) => i.code.startsWith("E_"));
		expect(issues.map((i) => [i.code, i.line])).toEqual([
			["E_UNKNOWN_PROPERTY", 4],
			["E_UNKNOWN_PROPERTY", 5],
			["E_UNKNOWN_PROPERTY", 6],
			["E_WRONG_ACCESSOR", 7],
			["E_WRONG_ACCESSOR", 8],
			["E_WRONG_ACCESSOR", 9],
			["E_WRONG_ACCESSOR", 10],
		]);
		expect(issues[0].message).toBe("'size' isn't a property of Button. Did you mean 'Size'?");
		expect(issues[1].fix).toBe("Did you mean 'Label'?");
		expect(issues[2].fix).toBeUndefined();
		expect(issues[3].message).toBe("getEnum('Label') reads a TEXT property; use getString.");
		expect(levenshtein("Lable", "Label")).toBe(2);
		expect(levenshtein("abc", "abcdefgh", 2)).toBe(3);
	});

	it("W_ENUM_MISSING_VALUES and W_ENUM_STALE_VALUES", async () => {
		const d = parse("const s = instance.getEnum('Size', { Small: 'sm', Large: 'lg', Huge: 'xl' })");
		const issues = await lintDocs([d], contexts([["10:30", button]]));
		expect(issues.map((i) => [i.code, i.message])).toEqual([
			["W_ENUM_MISSING_VALUES", "Size map is missing 'Medium' — instances with Size=Medium render undefined."],
			["W_ENUM_STALE_VALUES", "'Huge' is no longer a Size option."],
		]);
	});

	it("flag maps (every value true/false/undefined) aren't missing values: the left-out options omit the prop; stale keys still warn", async () => {
		const d = parse(
			[
				"const disabled = instance.getEnum('State', { Disabled: true })",
				"const busy = instance.getEnum('State', { Loading: true, Pressed: undefined, Error: false })",
				"const stale = instance.getEnum('State', { Gone: true })",
				// A value map that happens to hold one boolean is still a value map.
				"const mixed = instance.getEnum('State', { Disabled: true, Hover: 'hover' })",
				"const none = instance.getEnum('State', { Disabled: undefined })",
			].join("\n"),
		);
		expect(d.refs.map((r) => [r.prop, r.flagMap === true])).toEqual([
			["State", true],
			["State", true],
			["State", true],
			["State", false],
			["State", false],
		]);
		const issues = await lintDocs([d], contexts([["10:30", button]]));
		expect(issues.map((i) => [i.code, i.line])).toEqual([
			["W_ENUM_STALE_VALUES", 6],
			["W_ENUM_MISSING_VALUES", 7],
			["W_ENUM_MISSING_VALUES", 8],
		]);

		// Legacy parser files: figma.enum('State', { Disabled: true }) is Figma's documented flag pattern.
		const legacy = parseCodeConnectSource(
			"src/Button.figma.tsx",
			`import figma from '@figma/code-connect'\nimport { Button } from './Button'\nfigma.connect(Button, '${figmaUrl("10:30")}', {\n  props: { disabled: figma.enum('State', { Disabled: true }), size: figma.enum('Size', { Small: 'sm' }) },\n  example: (p) => <Button {...p} />,\n})\n`,
			{ cfg, root: "/r" },
		).docs[0];
		expect(legacy.refs.map((r) => [r.prop, r.flagMap === true])).toEqual([
			["State", true],
			["Size", false],
		]);
		const legacyIssues = await lintDocs([legacy], contexts([["10:30", button]]));
		expect(legacyIssues.filter((i) => i.code === "W_ENUM_MISSING_VALUES").map((i) => i.message)).toEqual([
			"Size map is missing 'Medium', 'Large' — instances with Size=Medium, Size=Large render undefined.",
		]);
	});

	it("refs through exposed instances are checked against that instance's props; unresolved receivers are skipped", async () => {
		const input = fixtureContext("input");
		const d = parse(
			["const l = instance.findInstance('Label')", "const t = l.type === 'INSTANCE' ? l.getString('Txt') : undefined", "const other = something.getString('Whatever')"].join("\n"),
			{ nodeId: "10:70" },
		);
		const issues = await lintDocs([d], contexts([["10:70", input]]));
		expect(issues.map((i) => [i.code, i.message])).toEqual([["E_UNKNOWN_PROPERTY", "'Txt' isn't a property of Label in Input. Did you mean 'Text'?"]]);
	});

	it("W_LAYER_NOT_FOUND honors * wildcards and skips truncated layer lists", async () => {
		const d = parse(["const a = instance.findInstance('Icon')", "const b = instance.findText('Lab*')", "const c = instance.findInstance('Leading Icon')"].join("\n"));
		const issues = await lintDocs([d], contexts([["10:30", button]]));
		expect(issues.map((i) => [i.code, i.message])).toEqual([["W_LAYER_NOT_FOUND", "No layer named 'Leading Icon' in Button."]]);
		const truncated = await lintDocs([d], contexts([["10:30", { ...button, layerNamesTruncated: true }]]));
		expect(codes(truncated)).toEqual([]);
		const off = await lintDocs([d], contexts([["10:30", button]]), { checks: { layers: false } });
		expect(codes(off)).toEqual([]);
	});

	it("wildcard layer names match linearly: many-star patterns against long names don't hang", async () => {
		const longName = "lorem ipsum dolor sit amet ".repeat(9).slice(0, 256);
		const ctx = { ...button, layerNames: [...button.layerNames, longName] };
		const d = parse(["const a = instance.findText('* * * * * * * * * * * *Z')", "const b = instance.findText('lorem*amet*')", "const c = instance.findInstance('**Icon**')"].join("\n"));
		const started = Date.now();
		const issues = await lintDocs([d], contexts([["10:30", ctx]]));
		// A backtracking regex took minutes here; linear matching takes milliseconds. Generous for loaded CI.
		expect(Date.now() - started).toBeLessThan(30_000);
		expect(issues.map((i) => i.message)).toEqual(["No layer named '* * * * * * * * * * * *Z' in Button."]);
	});

	it("W_UNPUBLISHED and I_UNPUBLISHED_CHANGES", async () => {
		const card = fixtureContext("card");
		const issues = await lintDocs([parse("", { nodeId: "10:50" }), parse("", { nodeId: "10:30" })], contexts([["10:50", card], ["10:30", { ...button, publishStatus: "CHANGED" }]]));
		expect(issues.map((i) => [i.code, i.severity])).toEqual([
			["W_UNPUBLISHED", "warning"],
			["I_UNPUBLISHED_CHANGES", "info"],
		]);
		expect(issues[0].message).toBe("Dev Mode shows Code Connect only for components published to a team library.");
	});

	it("I_OTHER_FILE, I_DYNAMIC_REFS, I_NOT_LINTED", async () => {
		const other = parse("", { header: `// url=${figmaUrl("1:1", "OtherFile000000001")}` });
		const dynamic = parse("const n = 'Size'\nconst v = instance.getEnum(n, {})");
		const swift = parseCodeConnectSource("Sources/B.figma.swift", `struct B: FigmaConnect { let figmaNodeUrl = "${figmaUrl("10:50")}" }`, { cfg, root: "/r" }).docs[0];
		const issues = await lintDocs([other, dynamic, swift], contexts([["10:30", button]]), { libraryFileKey: FILE_KEY });
		expect(codes(issues)).toEqual(["I_OTHER_FILE", "I_DYNAMIC_REFS", "I_NOT_LINTED"]);
		expect(issues[1].message).toBe("1 property name is computed at runtime and wasn't checked.");
	});
});

describe("cross-doc checks", () => {
	it("W_DUPLICATE_DOC only for true duplicates (variant-restricted pair not flagged); W_ID_COLLISION per label", async () => {
		const legacyCfg: LoadedConfig = { ...cfg, effective: { ...cfg.effective, label: null, labelSource: "default" } };
		const pair = parseCodeConnectSource(
			"src/Button.figma.tsx",
			[
				"import figma from '@figma/code-connect'",
				`figma.connect(Button, '${figmaUrl("10:30")}', { variant: { Variant: 'Primary' }, example: () => <Button primary /> })`,
				`figma.connect(Button, '${figmaUrl("10:30")}', { variant: { Variant: 'Ghost' }, example: () => <Button ghost /> })`,
			].join("\n"),
			{ cfg: legacyCfg, root: "/r" },
		).docs;
		expect(pair).toHaveLength(2);
		const pairIssues = await lintDocs(pair, new Map());
		expect(codes(pairIssues)).toEqual([]);

		const a = parse("", { file: "src/A.figma.ts" });
		const b = parse("", { file: "src/B.figma.ts" });
		const dup = await lintDocs([a, b], new Map());
		expect(codes(dup)).toEqual(["W_DUPLICATE_DOC", "W_DUPLICATE_DOC"]);
		expect(dup[0].fix).toBe("Other docs: src/B.figma.ts");

		const withId = (nodeId: string, id: string, label = "React") => ({ ...parse("", { nodeId, file: `src/${nodeId.replace(":", "_")}.figma.ts` }), id, label });
		const ids = await lintDocs([withId("1:1", "shared"), withId("1:2", "shared"), withId("1:3", "shared", "Vue")], new Map());
		expect(ids.map((i) => [i.code, i.file])).toEqual([
			["W_ID_COLLISION", "src/1_1.figma.ts"],
			["W_ID_COLLISION", "src/1_2.figma.ts"],
		]);
	});
});

describe("repo checks", () => {
	it("W_SOURCE_MISSING and I_SOURCE_NOT_URL; full URLs are fine", async () => {
		const root = makeTempDir();
		writeFiles(root, { "src/components/Button.tsx": "export function Button() {}" });
		const header = (source: string, n: number) => `// url=${figmaUrl(`1:${n}`)}\n// source=${source}`;
		const ok = parse("", { header: header("src/components/Button.tsx", 1) });
		const sibling = parse("", { header: header("components/Button.tsx", 2), file: "src/Button.figma.ts" });
		const missing = parse("", { header: header("src/components/Nope.tsx", 3) });
		const outside = parse("", { header: header("../../etc/passwd", 4) });
		const url = parse("", { header: header("https://github.com/acme/ui/blob/main/src/components/Button.tsx", 5) });
		const issues = await lintDocs([ok, sibling, missing, outside, url], new Map(), { fs: nodeFs, root });
		expect(issues.map((i) => [i.code, i.message.slice(0, 30)])).toEqual([
			["I_SOURCE_NOT_URL", "Dev Mode shows this as text, n"],
			["I_SOURCE_NOT_URL", "Dev Mode shows this as text, n"],
			["I_SOURCE_NOT_URL", "Dev Mode shows this as text, n"],
			["W_SOURCE_MISSING", "// source=src/components/Nope."],
			["I_SOURCE_NOT_URL", "Dev Mode shows this as text, n"],
			["W_SOURCE_MISSING", "// source=../../etc/passwd isn"],
		]);
	});

	it("files passed inline: no W_SOURCE_MISSING (component sources aren't among them, e.g. Cloud Mode)", async () => {
		const header = `// url=${figmaUrl("1:1")}\n// source=src/components/Button.tsx`;
		const doc = parse("", { header });
		const inline = createInlineFsPort([{ path: "src/Button.figma.ts", content: "x" }]);
		const issues = await lintDocs([doc], new Map(), { fs: inline, root: INLINE_ROOT });
		expect(issues.map((i) => i.code)).toEqual(["I_SOURCE_NOT_URL"]);
		expect(JSON.stringify(issues)).not.toContain("repoRoot");
	});

	it("W_COMPONENT_NOT_EXPORTED (confidence ≥ medium); W_UNKNOWN_CODE_PROP only at high confidence", async () => {
		const cardSrc = "export interface CardProps { title?: string; children?: React.ReactNode }\nexport function Card({ title }: CardProps) { return null }";
		const model = reactCodeModel(cardSrc, { figmaName: "Card", path: "src/Card.tsx" });
		expect(model.confidence).toBe("high");
		const d = parseCodeConnectSource(
			"src/Card.figma.ts",
			[
				`// url=${figmaUrl("10:50")}`,
				"// component=Kard",
				"import figma from 'figma'",
				"const instance = figma.selectedInstance",
				"const title = instance.getString('Title')",
				"export default { example: figma.code`<Card${figma.helpers.react.renderProp('title', title)}${figma.helpers.react.renderProp('elevation', 2)} data-x=\"1\" key=\"k\" shadow=\"lg\" />` }",
			].join("\n"),
			{ cfg, root: "/r" },
		).docs[0];
		const card = fixtureContext("card");
		const info = { model, exports: reactExports(cardSrc).map((e) => e.name) };
		const issues = await lintDocs([d], contexts([["10:50", { ...card, publishStatus: "CURRENT" }]]), { codeModels: new Map([["src/Card.figma.ts", info]]) });
		expect(issues.map((i) => [i.code, i.message])).toEqual([
			["W_COMPONENT_NOT_EXPORTED", "// component=Kard isn't exported by src/Card.tsx."],
			["W_UNKNOWN_CODE_PROP", "The example passes elevation, which Card's props don't declare."],
			["W_UNKNOWN_CODE_PROP", "The example passes shadow, which Card's props don't declare."],
		]);
		const medium = await lintDocs([d], contexts([["10:50", { ...card, publishStatus: "CURRENT" }]]), { codeModels: new Map([["src/Card.figma.ts", { ...info, model: { ...model, confidence: "medium" } }]]) });
		expect(codes(medium)).toEqual(["W_COMPONENT_NOT_EXPORTED"]);
		const low = await lintDocs([d], contexts([["10:50", { ...card, publishStatus: "CURRENT" }]]), { codeModels: new Map([["src/Card.figma.ts", { ...info, model: { ...model, confidence: "low" } }]]) });
		expect(codes(low)).toEqual([]);
		expect(exampleAttributes("export default { example: figma.code`<A b=\"1\" c={2}${figma.helpers.react.renderProp('d', x)} />` }").sort()).toEqual(["b", "c", "d"]);
	});
});

describe("static and config-scope codes (pass-through from the scanner, loader and planner)", () => {
	it("E_SYNTAX, E_MISSING_URL, E_BAD_URL, W_URL_HOST, E_INVALID_IMPORT, E_REEXPORT, E_RELATIVE_REQUIRE pass through lintDocs", async () => {
		const p = (file: string, src: string) => parseCodeConnectSource(file, src, { cfg, root: "/r" }).docs;
		const docs = [
			...p("src/A.figma.ts", `// url=${figmaUrl("1:1")}\nconst x = 'unterminated`),
			...p("src/B.figma.ts", "// component=B\nimport figma from 'figma'\nexport default {}"),
			...p("src/C.figma.ts", "// url=https://www.figma.com/design/K/x\nexport default {}"),
			...p("src/D.figma.ts", "// url=https://figma.evil.example/design/AbCdEfGhIj/x?node-id=1-1\nexport default {}"),
			...p("src/E.figma.ts", `// url=${figmaUrl("1:2")}\nimport { pad } from 'lodash'\nexport * from './x'\nconst h = require('./h')\nexport default {}`),
		];
		const issues = await lintDocs(docs, new Map());
		expect(codes(issues)).toEqual(["E_SYNTAX", "E_MISSING_URL", "E_BAD_URL", "W_URL_HOST", "E_INVALID_IMPORT", "E_REEXPORT", "E_RELATIVE_REQUIRE"]);
		expect(issues.every((i) => i.scope === "doc")).toBe(true);
	});

	it("E_NOT_A_TEMPLATE, E_PARSER_FILE_V2, E_CONFIG_NOT_TEMPLATE_ONLY, E_CONFIG_CUSTOM_NO_INCLUDE, W_CONFIG_NO_INCLUDE, W_CONFIG_LEGACY, W_GLOB_UNSUPPORTED", async () => {
		const reactRoot = copyFixture("repo-react");
		const reactCfg = await loadConfig(nodeFs, reactRoot, ".");
		const reactIndex = await scanRepo({ fs: nodeFs, root: reactRoot, configs: [reactCfg] });
		expect(codes(reactIndex.issues)).toContain("E_NOT_A_TEMPLATE");

		const noInclude = copyFixture("repo-react-noinclude");
		const niCfg = await loadConfig(nodeFs, noInclude, ".");
		const niIndex = await scanRepo({ fs: nodeFs, root: noInclude, configs: [niCfg] });
		expect(codes(niCfg.issues)).toContain("W_CONFIG_NO_INCLUDE");
		expect(niIndex.issues.find((i) => i.code === "E_CONFIG_NOT_TEMPLATE_ONLY")?.scope).toBe("config");

		const v1 = copyFixture("repo-v1");
		const v1Cfg = await loadConfig(nodeFs, v1, ".");
		const v1Index = await scanRepo({ fs: nodeFs, root: v1, configs: [v1Cfg] });
		const plan = planCliRun(v1Cfg, v1Index, { major: 2 }, "publish", undefined, { root: v1 });
		expect(codes(plan.issues)).toContain("E_PARSER_FILE_V2");

		const legacy = await loadConfig(nodeFs, copyFixture("repo-legacy-config"), ".");
		expect(codes(legacy.issues)).toContain("W_CONFIG_LEGACY");

		const custom = makeTempDir();
		writeFiles(custom, { "figma.config.json": JSON.stringify({ codeConnect: { parser: "custom", parserCommand: "x" } }) });
		expect(codes((await loadConfig(nodeFs, custom, ".")).issues)).toContain("E_CONFIG_CUSTOM_NO_INCLUDE");

		const glob = makeTempDir();
		writeFiles(glob, { "figma.config.json": JSON.stringify({ codeConnect: { include: ["src/@(a|b)/*.figma.ts"] } }) });
		expect(codes((await loadConfig(nodeFs, glob, ".")).issues)).toContain("W_GLOB_UNSUPPORTED");
	});

	it("contexts for partial (remote) components skip property checks", async () => {
		const partial: FigmaComponentContext = { ...button, properties: [], partial: "values only" };
		const issues = await lintDocs([parse("const s = instance.getEnum('Size', { Small: 'sm' })")], contexts([["10:30", partial]]));
		expect(codes(issues)).toEqual([]);
	});
});
