/**
 * Tokenizer, static Code Connect parser, classification and the repo index
 * (spec §4.7).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { type LoadedConfig, loadConfig, loadConfigs } from "../../src/core/codeconnect/config";
import { createNodeFsPort, type FsDirEntry, type FsPort, type FsStat } from "../../src/core/codeconnect/fs-port";
import { cacheGet, cacheSet, clearIndexCacheForTesting, getIndexCacheStats } from "../../src/core/codeconnect/index-cache";
import { tokenize } from "../../src/core/codeconnect/js-tokenizer";
import { LIMITS } from "../../src/core/codeconnect/limits";
import {
	backMatches,
	extractMetadataFields,
	indexInlineFiles,
	isRawTemplate,
	matchBracketBack,
	parseCodeConnectSource,
	scanRepo,
} from "../../src/core/codeconnect/scan";
import { emitTemplate } from "../../src/core/codeconnect/emit-template";
import type { MappingPlan } from "../../src/core/codeconnect/mapping";
import type { CodeModel, FigmaProp } from "../../src/core/codeconnect/types";
import { cleanupTempDirs, copyFixture, FILE_KEY, figmaUrl, fixtureAsInline, makeTempDir, writeFiles } from "./helpers";

// Some tests spawn real child processes or read whole fixture repos; under a loaded CI
// machine the default 5 s per test is too tight. Timing assertions inside stay explicit.
jest.setTimeout(60_000);

let nodeFs: FsPort;
beforeAll(async () => {
	nodeFs = await createNodeFsPort();
});
afterEach(() => {
	cleanupTempDirs();
	clearIndexCacheForTesting();
});

function cfgFor(overrides: Partial<LoadedConfig["effective"]> = {}, extra: Partial<LoadedConfig> = {}): LoadedConfig {
	return {
		path: "figma.config.json",
		projectDir: ".",
		cc: {},
		legacy: false,
		effective: {
			parser: null,
			parserSource: "none",
			include: ["**/*.figma.ts"],
			includeSource: "config",
			exclude: ["node_modules/**"],
			label: "React",
			labelSource: "config",
			...overrides,
		},
		issues: [],
		...extra,
	};
}

const CFG = cfgFor();
const parse = (file: string, content: string, cfg = CFG) => parseCodeConnectSource(file, content, { cfg, root: "/repo" });
const lines = (...l: string[]) => `${l.join("\n")}\n`;
const URL_LINE = `// url=${figmaUrl("42:100")}`;
const codes = (issues: Array<{ code: string }>) => issues.map((i) => i.code);

// ---------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------

describe("tokenizer", () => {
	const types = (src: string, jsx = false) => tokenize(src, { jsx }).tokens.map((t) => `${t.type}:${t.value}`);

	it("comments, strings with escapes, template literals with nested ${ `${x}` } and ${'}'}", () => {
		const r = tokenize("a // c1 'x' {\n/* b ' } */ b");
		expect(r.error).toBeUndefined();
		expect(r.tokens.map((t) => t.value)).toEqual(["a", "b"]);
		expect(r.comments.map((c) => c.kind)).toEqual(["line", "block"]);
		expect(r.tokens[1].line).toBe(2);

		expect(types("'it\\'s' \"a\\nb\" '\\u0041\\x42\\u{1F600}'")).toEqual(["string:it's", "string:a\nb", "string:AB\u{1F600}"]);
		expect(types("'line\\\ncontinued'")).toEqual(["string:linecontinued"]);

		expect(types("`a${ `b${x}c` }d`")).toEqual([
			"template-start:a",
			"template-start:b",
			"ident:x",
			"template-end:c",
			"template-end:d",
		]);
		expect(types("`x${'}'}y`")).toEqual(["template-start:x", "string:}", "template-end:y"]);
		expect(types("`x${ {a: 1} }y${z}w`")).toEqual([
			"template-start:x",
			"punct:{",
			"ident:a",
			"punct::",
			"number:1",
			"punct:}",
			"template-middle:y",
			"ident:z",
			"template-end:w",
		]);
		expect(types("`plain \\` text`")).toEqual(["template-full:plain ` text"]);
	});

	it("regex literals after ( / = / return, division after )", () => {
		expect(types("f(/a)b/g)")).toEqual(["ident:f", "punct:(", "regex:/a)b/g", "punct:)"]);
		expect(types("x = /[/]+/")).toEqual(["ident:x", "punct:=", "regex:/[/]+/"]);
		expect(types("return /x\\/y/.test(s)")[1]).toBe("regex:/x\\/y/");
		expect(types("(a) / 2 / b").filter((t) => t.startsWith("regex"))).toEqual([]);
		expect(types("x.default / 2 / y").filter((t) => t.startsWith("regex"))).toEqual([]);
		expect(types("a ? /x/ : /y/").filter((t) => t.startsWith("regex"))).toHaveLength(2);
		expect(types("a?.b ? 1 : 2")).toContain("punct:?.");
		expect(types("a?.5:1")).not.toContain("punct:?.");
		expect(types("0x1F 1_000 1.5e-3 .5 10n")).toEqual(["number:0x1F", "number:1_000", "number:1.5e-3", "number:.5", "number:10n"]);
	});

	it("unterminated constructs → error line", () => {
		expect(tokenize("'abc\n").error).toEqual({ line: 1, message: "Unterminated string." });
		expect(tokenize("x\n`abc").error).toEqual({ line: 2, message: "Unterminated template literal." });
		expect(tokenize("a\n\n/* x").error?.line).toBe(3);
		expect(tokenize("x = /abc\n/").error).toEqual({ line: 1, message: "Unterminated regular expression." });
		expect(tokenize("ok\n\\").error).toEqual({ line: 2, message: 'Unexpected character "\\".' });
		expect(tokenize("x".repeat(10) + "(".repeat(70)).error?.message).toContain("Nesting");
		expect(tokenize("a b c", { maxTokens: 2 }).error?.message).toContain("tokens");
	});

	it("skips JSX elements in parser files", () => {
		const src = fs.readFileSync(path.join(__dirname, "../fixtures/codeconnect/repo-v1/src/Button.figma.tsx"), "utf8");
		const r = tokenize(src, { jsx: true });
		expect(r.error).toBeUndefined();
		expect(r.tokens.filter((t) => t.type === "jsx").length).toBe(3);
		expect(types("a < b && c > d", true)).not.toContain(expect.stringMatching(/^jsx/));
	});
});

// ---------------------------------------------------------------------------
// Template parsing
// ---------------------------------------------------------------------------

describe("template refs", () => {
	it("an apostrophe in a comment inside a getEnum map (// Figma's Huge isn't in code) doesn't corrupt map keys", () => {
		const src = lines(
			URL_LINE,
			"import figma from 'figma'",
			"const instance = figma.selectedInstance",
			"const size = instance.getEnum('Size', {",
			"  Small: 'sm', // Figma's Small",
			"  // Figma's Huge isn't in code",
			"  'Extra Large': 'xl',",
			"  Medium: undefined,",
			"})",
			"export default { example: figma.code`<B size=${size} />`, id: 'b' }",
		);
		const [doc] = parse("src/B.figma.ts", src).docs;
		expect(doc.refs).toEqual([{ method: "getEnum", prop: "Size", mapKeys: ["Small", "Extra Large", "Medium"], line: 4 }]);
		expect(doc.issues).toEqual([]);
	});

	it("a commented-out accessor isn't a ref", () => {
		const src = lines(
			URL_LINE,
			"import figma from 'figma'",
			"const instance = figma.selectedInstance",
			"// const old = instance.getString('Old Label')",
			"/* instance.getBoolean('Gone') */",
			"const label = instance.getString('Label')",
			"export default { example: figma.code`instance.getString('NotARef') ${label}`, id: 'x' }",
		);
		const [doc] = parse("src/X.figma.ts", src).docs;
		expect(doc.refs.map((r) => r.prop)).toEqual(["Label"]);
	});

	it("resolves receivers: selected instance, layer aliases, chains, unknown", () => {
		const src = lines(
			URL_LINE,
			"import figma from 'figma'",
			"const instance = figma.selectedInstance",
			"const labelLayer = instance.findInstance('Label')",
			"const a = labelLayer.type === 'INSTANCE' ? labelLayer.getString('Text') : undefined",
			"const b = figma.currentLayer.getBoolean('Disabled', { true: true, false: undefined })",
			"const c = instance.findInstance('Icon', { traverseInstances: true }).getInstanceSwap('Glyph')",
			"const d = instance.findText('Caption')",
			"const items = instance.findConnectedInstances(() => true).map((node) => node.getString('X'))",
			"const name = 'Dyn'",
			"const e = instance.getString(name)",
			"const f = instance.getEnum('Size' + suffix, {})",
			"export default { example: figma.code`${a}${b}${c}${items}${e}${f}`, id: 'x' }",
		);
		const [doc] = parse("src/X.figma.ts", src).docs;
		expect(doc.refs).toEqual([
			{ method: "getString", prop: "Text", via: "Label", line: 5 },
			{ method: "getBoolean", prop: "Disabled", mapKeys: ["true", "false"], flagMap: true, line: 6 },
			{ method: "getInstanceSwap", prop: "Glyph", via: "Icon", line: 7 },
			{ method: "getString", prop: "X", via: "?", line: 9 },
		]);
		expect(doc.dynamicRefs).toBe(2);
		expect(doc.layerRefs).toEqual([
			{ method: "findInstance", layer: "Label", line: 4 },
			{ method: "findInstance", layer: "Icon", line: 7, traverseInstances: true },
			{ method: "findText", layer: "Caption", line: 8 },
		]);
	});
});

describe("template imports", () => {
	const withImports = (...importLines: string[]) =>
		lines(URL_LINE, ...importLines, "export default { example: figma.code`x`, id: 'x' }");

	it("multi-line import {\\n  a,\\n} from './h' allowed; import 'lodash' → E_INVALID_IMPORT; export * from './x' → E_REEXPORT; require('./x') → E_RELATIVE_REQUIRE; import { x } from 'figma' → E_INVALID_IMPORT; import type { T } from 'pkg' allowed", () => {
		const ok = parse("a.figma.ts", withImports("import figma from 'figma'", "import {\n  a,\n} from './h'", "import type { T } from 'pkg'", "import type Def from 'pkg2'", "import './side-effect-helper'", "export type { T } from './types'"));
		expect(ok.docs[0].issues).toEqual([]);

		const sideEffect = parse("a.figma.ts", withImports("import figma from 'figma'", "import 'lodash'"));
		expect(codes(sideEffect.docs[0].issues)).toEqual(["E_INVALID_IMPORT"]);
		expect(sideEffect.docs[0].issues[0].line).toBe(3);

		const reexport = parse("a.figma.ts", withImports("import figma from 'figma'", "export * from './x'"));
		expect(codes(reexport.docs[0].issues)).toEqual(["E_REEXPORT"]);
		expect(codes(parse("a.figma.ts", withImports("export { a } from './x'")).docs[0].issues)).toEqual(["E_REEXPORT"]);
		expect(codes(parse("a.figma.ts", withImports("export * as ns from './x'")).docs[0].issues)).toEqual(["E_REEXPORT"]);

		const relReq = parse("a.figma.ts", withImports("const figma = require('figma')", "const h = require('./x')"));
		expect(codes(relReq.docs[0].issues)).toEqual(["E_RELATIVE_REQUIRE"]);
		expect(codes(parse("a.figma.ts", withImports("const _ = require('lodash')")).docs[0].issues)).toEqual(["E_INVALID_IMPORT"]);
		// A member call named require, or require inside template text, isn't one.
		expect(parse("a.figma.ts", withImports("import figma from 'figma'", "const r = x.require('lodash')")).docs[0].issues).toEqual([]);

		expect(codes(parse("a.figma.ts", withImports("import { x } from 'figma'")).docs[0].issues)).toEqual(["E_INVALID_IMPORT"]);
		expect(codes(parse("a.figma.ts", withImports("import * as figma from 'figma'")).docs[0].issues)).toEqual(["E_INVALID_IMPORT"]);
		expect(codes(parse("a.figma.ts", withImports("import figma, { y } from 'figma'")).docs[0].issues)).toEqual(["E_INVALID_IMPORT"]);
		// Clause-level `type` only; an inline `type` specifier still imports a module.
		expect(codes(parse("a.figma.ts", withImports("import { type T } from 'pkg'")).docs[0].issues)).toEqual(["E_INVALID_IMPORT"]);
		expect(codes(parse("a.figma.ts", withImports("import from from 'lodash'")).docs[0].issues)).toEqual(["E_INVALID_IMPORT"]);
		// Imports nested inside blocks aren't import declarations.
		expect(parse("a.figma.ts", withImports("function f() { return `import x from 'lodash'` }")).docs[0].issues).toEqual([]);
	});

	it("tracks a renamed figma import for receivers", () => {
		const src = lines(URL_LINE, "import f from 'figma'", "const i = f.selectedInstance", "const s = i.getString('Label')", "export default { example: f.code`${s}` }");
		expect(parse("a.figma.ts", src).docs[0].refs).toEqual([{ method: "getString", prop: "Label", line: 4 }]);
	});
});

describe("template export object", () => {
	it("numeric enum key 1: and shorthand id, in the export object", () => {
		const src = lines(
			URL_LINE,
			"import figma from 'figma'",
			"const instance = figma.selectedInstance",
			"const cols = instance.getEnum('Columns', { 1: 'one', 2: 'two', '3': 'three' })",
			"const id = 'grid'",
			"export default {",
			"  example: figma.code`<Grid cols=${cols} />`,",
			"  imports: ['import { Grid } from \"@acme/ui\"', `import { Row } from \"@acme/ui\"`, dynamic],",
			"  id,",
			"  metadata: { nestable: false, props: { cols } },",
			"}",
		);
		const [doc] = parse("src/Grid.figma.ts", src).docs;
		expect(doc.refs[0].mapKeys).toEqual(["1", "2", "3"]);
		expect(doc.id).toBe("grid");
		expect(doc.imports).toEqual(['import { Grid } from "@acme/ui"', 'import { Row } from "@acme/ui"']);
		expect(doc.nestable).toBe(false);
	});

	it("the emitter's web-components nested template parses to the same refs", () => {
		// A web-components plan with a slot, a nested instance and an exposed instance's prop.
		const size: FigmaProp = { name: "Size", base: "Size", type: "VARIANT", defaultValue: "Medium", options: ["Small", "Medium", "Large"] };
		const disabled: FigmaProp = { name: "Disabled#1:1", base: "Disabled", type: "BOOLEAN", defaultValue: false };
		const content: FigmaProp = { name: "Content#1:2", base: "Content", type: "SLOT", defaultValue: "" };
		const title: FigmaProp = { name: "Text#1:3", base: "Text", type: "TEXT", defaultValue: "", via: { layer: "Title", path: [] } };
		const plan: MappingPlan = {
			bindings: [
				{ kind: "enum", figma: size, codeProp: "size", values: [{ figma: "Small", code: "sm", how: "synonym" }, { figma: "Medium", code: undefined, how: "default-omitted" }, { figma: "Large", code: "lg", how: "synonym" }] },
				{ kind: "boolean", figma: disabled, codeProp: "disabled" },
				{ kind: "string", figma: title, codeProp: "heading" },
				{ kind: "slot", figma: content, target: { slot: "" } },
				{ kind: "nested", layer: "Badge", path: [], multiple: false, target: "children", component: "Badge" },
			],
			unmatchedFigma: [],
			unmatchedCode: [],
			nested: [],
			warnings: [],
			status: "generated",
		};
		const model: CodeModel = {
			framework: "web-components",
			componentName: "AcmeCard",
			tagName: "acme-card",
			exportKind: "named",
			acceptsChildren: true,
			props: [
				{ name: "size", kind: "enum", values: ["sm", "md", "lg"], attribute: "size", default: "md", typeText: "'sm' | 'md' | 'lg'" },
				{ name: "disabled", kind: "boolean", attribute: "disabled", typeText: "boolean" },
				{ name: "heading", kind: "string", attribute: "heading", typeText: "string" },
			],
			slots: [""],
			nativeProps: [],
			confidence: "high",
		};
		const src = emitTemplate(plan, {
			url: figmaUrl("42:100"),
			source: "https://github.com/acme/ui/blob/main/src/acme-card.ts",
			component: "acme-card",
			codeModel: model,
			templateId: "acme-card",
			language: "ts",
			framework: "web-components",
			typesReference: "@figma/code-connect/figma-types-no-require",
			figmaName: "Card",
		});
		const result = parse("src/acme-card.figma.ts", src, cfgFor({ label: "Web Components" }));
		expect(result.kind).toBe("template");
		const [doc] = result.docs;
		expect(doc.issues).toEqual([]);
		expect(doc.component).toBe("acme-card");
		expect(doc.id).toBe("acme-card");
		expect(doc.label).toBe("Web Components");
		expect(doc.refs.map((r) => [r.method, r.prop, r.via ?? null])).toEqual([
			["getEnum", "Size", null],
			["getBoolean", "Disabled", null],
			["getString", "Text", "Title"],
			["getSlot", "Content", null],
		]);
		expect(doc.refs[0].mapKeys).toEqual(["Small", "Medium", "Large"]);
		expect(doc.layerRefs.map((l) => l.layer)).toEqual(["Title", "Badge"]);
	});
});

describe("directives", () => {
	it("case-insensitive keys, blank/comment lines, /// <reference> line skipped, stops at first code line", () => {
		const src = lines(
			"",
			"// A leading comment",
			'/// <reference types="@figma/code-connect/figma-types-no-require" />',
			`// URL=${figmaUrl("1:2")}`,
			"// Component= Button ",
			"// source=src/Button.tsx",
			"import figma from 'figma'",
			"// component=Ignored",
		);
		expect(isRawTemplate(src)).toBe(true);
		const meta = extractMetadataFields(src);
		expect(meta.fields).toEqual({ url: figmaUrl("1:2"), component: "Button", source: "src/Button.tsx" });
		expect(meta.lines).toEqual({ url: 4, component: 5, source: 6 });
		const [doc] = parse("src/Button.figma.ts", lines("// component=X", src)).docs;
		expect(doc.nodeId).toBe("1:2");
		expect(doc.fileKey).toBe(FILE_KEY);
		// isRawTemplate's own regex is case-sensitive (CLI behavior).
		expect(isRawTemplate(`// URL=${figmaUrl("1:2")}\n`)).toBe(false);
		expect(isRawTemplate("import figma from 'figma'\n// url=x\n")).toBe(false);
	});

	it("missing url → E_MISSING_URL; codeProperties file skipped", () => {
		const missing = parse("src/A.figma.ts", lines("// component=A", "import figma from 'figma'", "export default { example: figma.code`<A />` }"));
		expect(missing.kind).toBe("template");
		expect(codes(missing.docs[0].issues)).toEqual(["E_MISSING_URL"]);
		expect(missing.docs[0].url).toBe("");
		const empty = parse("src/A.figma.ts", lines("// url=", "// component=A"));
		expect(codes(empty.docs[0].issues)).toEqual(["E_MISSING_URL"]);
		const skipped = parse("src/Props.figma.ts", lines("// component=Props", "export const codeProperties = {}"));
		expect(skipped).toEqual({ docs: [], kind: "template", issues: [] });
	});

	it("bad urls, non-Figma hosts and substitutions", () => {
		const bad = parse("a.figma.ts", lines("// url=https://www.figma.com/design/K/x", "export default {}"));
		expect(codes(bad.docs[0].issues)).toEqual(["E_BAD_URL"]);
		const host = parse("a.figma.ts", lines("// url=https://figma.acme.dev/design/Key/x?node-id=1-2", "export default {}"));
		expect(codes(host.docs[0].issues)).toEqual(["W_URL_HOST"]);
		const subCfg = cfgFor({}, { urlSubstitutions: { OLDKEY: FILE_KEY } });
		const sub = parse("a.figma.ts", lines("// url=https://www.figma.com/design/OLDKEY/x?node-id=1-2", "export default {}"), subCfg);
		expect(sub.docs[0].fileKey).toBe(FILE_KEY);
		expect(sub.docs[0].url).toContain(FILE_KEY);
	});

	it("syntax errors carry the line", () => {
		const r = parse("a.figma.ts", lines(URL_LINE, "import figma from 'figma'", "const s = 'unterminated"));
		expect(r.docs[0].issues).toEqual([expect.objectContaining({ code: "E_SYNTAX", line: 3, file: "a.figma.ts" })]);
	});
});

describe("classification", () => {
	it("template / batch / parser-file / not-template (E_NOT_A_TEMPLATE) / other", () => {
		expect(parse("a.figma.ts", lines(URL_LINE)).kind).toBe("template");
		expect(parse("a.figma.template.js", lines(URL_LINE)).kind).toBe("template");
		expect(parse("a.figma.batch.json", "[]").kind).toBe("batch");
		expect(parse("a.figma.tsx", "import figma from '@figma/code-connect'\nfigma.connect(A, 'u', {})").kind).toBe("parser-file");
		expect(parse("a.figma.ts", "import figma from '@figma/code-connect/html'\nfigma.connect('u', {})").kind).toBe("parser-file");
		const nt = parse("a.figma.ts", "import figma from 'figma'\nexport default {}\n");
		expect(nt.kind).toBe("not-template");
		expect(nt.docs).toEqual([]);
		expect(nt.issues).toEqual([expect.objectContaining({ code: "E_NOT_A_TEMPLATE", severity: "error", scope: "doc", file: "a.figma.ts" })]);
		expect(parse("src/B.tsx", "export function B() { return null }").kind).toBe("other");
		expect(parse("src/B.tsx", "// figma.connect(B, 'u') in a comment\nexport const x = 'figma.connect('").kind).toBe("other");
		expect(parse("a.figma.batch.ts", lines(URL_LINE)).kind).toBe("other");
		expect(parse("Button.figma.swift", 'struct B: FigmaConnect { let figmaNodeUrl = "u" }').kind).toBe("parser-file");
		expect(parse("Button.figma.kt", '@FigmaConnect(url = "u")').kind).toBe("parser-file");
	});
});

describe("batch files", () => {
	const template = lines(
		"import figma from 'figma'",
		"const instance = figma.selectedInstance",
		"const size = instance.getEnum('Size', { Small: 'sm', Large: 'lg' })",
		"const label = instance.getString(figma.batch.labelProp)",
		"export default { example: figma.code`<${figma.batch.component} size=${size}>${label}</>`, id: figma.batch.id }",
	);

	it("one doc per entry; templateFile outside root rejected", async () => {
		const root = path.join(makeTempDir(), "repo");
		writeFiles(root, {
			"src/icons.figma.batch.json": JSON.stringify({
				templateFile: "./icon.figma.batch.ts",
				components: [
					{ url: figmaUrl("5:1"), component: "IconAdd", id: "icon-add" },
					{ url: figmaUrl("5:2"), component: "IconClose", source: "src/IconClose.tsx" },
					{ component: "NoUrl" },
				],
			}),
			"src/icon.figma.batch.ts": template,
			"src/escape.figma.batch.json": JSON.stringify([{ templateFile: "../../outside.figma.batch.ts", components: [{ url: figmaUrl("6:1") }] }]),
			"src/wrongext.figma.batch.json": JSON.stringify({ templateFile: "./icon.figma.ts", components: [{ url: figmaUrl("6:2") }] }),
		});
		fs.writeFileSync(path.join(root, "..", "outside.figma.batch.ts"), template);
		const cfg = await loadConfig(nodeFs, root, ".");
		const index = await scanRepo({ fs: nodeFs, root, configs: [cfg] });
		const icons = index.docs.filter((d) => d.file === "src/icons.figma.batch.json");
		expect(icons.map((d) => [d.format, d.component, d.nodeId])).toEqual([
			["batch", "IconAdd", "5:1"],
			["batch", "IconClose", "5:2"],
			["batch", "NoUrl", null],
		]);
		expect(icons[0].refs).toEqual([{ method: "getEnum", prop: "Size", mapKeys: ["Small", "Large"], line: 3 }]);
		expect(icons[0].dynamicRefs).toBe(1);
		expect(icons[0].label).toBe("Code");
		expect(icons[1].source).toBe("src/IconClose.tsx");
		expect(codes(icons[2].issues)).toEqual(["E_MISSING_URL"]);
		const escape = index.docs.filter((d) => d.file === "src/escape.figma.batch.json");
		expect(escape.map((d) => codes(d.issues))).toEqual([["E_BATCH_INVALID"]]);
		const wrongExt = index.docs.filter((d) => d.file === "src/wrongext.figma.batch.json");
		expect(wrongExt.map((d) => codes(d.issues))).toEqual([["E_BATCH_INVALID"]]);
		expect(index.files.find((f) => f.file === "src/icons.figma.batch.json")?.kind).toBe("batch");
	});

	it("invalid batch JSON → E_SYNTAX doc", () => {
		const r = parse("x.figma.batch.json", "{ nope");
		expect(r.kind).toBe("batch");
		expect(codes(r.docs[0].issues)).toEqual(["E_SYNTAX"]);
	});
});

describe("review fixes: bounded batch files and scans", () => {
	const tpl = lines("import figma from 'figma'", "const instance = figma.selectedInstance", "const l = instance.getString('Label')", "export default { example: figma.code`<X>${l}</X>` }");

	it("the entry cap is per batch file (summed over groups), and non-object groups count against it", async () => {
		const group = { templateFile: "./t.figma.batch.ts", components: Array.from({ length: 2000 }, () => ({})) };
		const many = JSON.stringify(Array.from({ length: 42 }, () => group));
		const started = Date.now();
		const index = await indexInlineFiles([
			{ path: "figma.config.json", content: JSON.stringify({ codeConnect: { include: ["*.figma.batch.json"] } }) },
			{ path: "a.figma.batch.json", content: many },
			{ path: "t.figma.batch.ts", content: tpl },
		]);
		expect(index.docs.length).toBe(LIMITS.batchEntries + 1);
		expect(index.docs[index.docs.length - 1].issues[0].message).toMatch(/Only the first 2000 docs of a batch file/);
		// Every entry of one template shares its analysis instead of a copy each.
		expect(index.docs[0].refs).toBe(index.docs[1].refs);
		const zeros = await indexInlineFiles([
			{ path: "figma.config.json", content: JSON.stringify({ codeConnect: { include: ["*.figma.batch.json"] } }) },
			{ path: "z.figma.batch.json", content: JSON.stringify(Array.from({ length: 100_000 }, () => 0)) },
		]);
		expect(zeros.docs.length).toBe(LIMITS.batchEntries + 1);
		// Generous bound for loaded CI; this ran in well under a second.
		expect(Date.now() - started).toBeLessThan(20_000);
	});

	it("an index holds at most scanDocs docs and says it's truncated", async () => {
		const files = [{ path: "figma.config.json", content: JSON.stringify({ codeConnect: { include: ["*.figma.batch.json"] } }) }, { path: "t.figma.batch.ts", content: tpl }];
		const group = JSON.stringify({ templateFile: "./t.figma.batch.ts", components: Array.from({ length: 2000 }, () => ({})) });
		for (let i = 0; i < 11; i++) files.push({ path: `b${i}.figma.batch.json`, content: group });
		const index = await indexInlineFiles(files);
		expect(index.docs.length).toBe(LIMITS.scanDocs);
		expect(index.truncated).toBe(true);
	});

	it("a batch template is read once per scan, however many batch files point at it", async () => {
		const root = path.join(makeTempDir(), "repo");
		const files: Record<string, string> = { "t.figma.batch.ts": tpl, "figma.config.json": JSON.stringify({ codeConnect: { include: ["*.figma.batch.json"] } }) };
		for (let i = 0; i < 30; i++) files[`b${i}.figma.batch.json`] = JSON.stringify({ templateFile: "./t.figma.batch.ts", components: [{ url: figmaUrl(`5:${i}`) }] });
		writeFiles(root, files);
		const reads: string[] = [];
		const counting: FsPort = { ...nodeFs, readText: (p: string, max: number) => (reads.push(p), nodeFs.readText(p, max)) };
		const cfg = await loadConfig(counting, root, ".");
		const index = await scanRepo({ fs: counting, root, configs: [cfg] });
		expect(index.docs).toHaveLength(30);
		expect(reads.filter((p) => p.endsWith("t.figma.batch.ts"))).toHaveLength(1);
	});

	it("a scan stops reading at its total byte budget and reports the rest as unreadable", async () => {
		const limits = LIMITS as { scanTotalBytes: number };
		const saved = limits.scanTotalBytes;
		limits.scanTotalBytes = 600;
		try {
			const files = [{ path: "figma.config.json", content: JSON.stringify({ codeConnect: { include: ["*.figma.ts"] } }) }];
			for (let i = 0; i < 6; i++) files.push({ path: `T${i}.figma.ts`, content: `// url=${figmaUrl(`1:${i}`)}\nimport figma from 'figma'\nexport default { example: figma.code\`<T${i} />\` }\n` });
			const index = await indexInlineFiles(files);
			expect(index.truncated).toBe(true);
			expect(index.docs.length).toBeGreaterThan(0);
			expect(index.docs.length).toBeLessThan(6);
			expect(index.unreadable.map((u) => u.message)).toContain("not indexed: this scan reached its total size budget");
		} finally {
			limits.scanTotalBytes = saved;
		}
	});

	it("invalid batch JSON doesn't echo the file's content", () => {
		const r = parse("x.figma.batch.json", "hunter2-s3cret");
		expect(JSON.stringify(r.docs[0].issues)).not.toContain("hunter2");
	});
});

describe("review fixes: the parsed-doc cache is bounded by bytes too", () => {
	it("evicts by held text, and never keeps an entry heavier than the budget", () => {
		const third = Math.floor(LIMITS.docCacheBytes / 3);
		cacheSet("/r", "a", 1, third);
		cacheSet("/r", "b", 2, third);
		cacheSet("/r", "c", 3, third);
		expect(getIndexCacheStats()).toMatchObject({ entries: 3, bytes: 3 * third });
		cacheSet("/r", "d", 4, third);
		expect(cacheGet("/r", "a")).toBeUndefined();
		expect(cacheGet("/r", "d")).toBe(4);
		expect(getIndexCacheStats().bytes).toBeLessThanOrEqual(LIMITS.docCacheBytes);
		cacheSet("/r", "huge", 5, LIMITS.docCacheBytes + 1);
		expect(cacheGet("/r", "huge")).toBeUndefined();
	});
});

describe("review fixes: bracket matching is linear", () => {
	it("backMatches pairs closers exactly like the backward scan", () => {
		const alphabet = ["(", ")", "[", "]", "{", "}", "a", "."];
		let seed = 7;
		const rnd = () => {
			seed = (seed * 1103515245 + 12345) & 0x7fffffff;
			return seed;
		};
		for (let n = 0; n < 2000; n++) {
			const src = Array.from({ length: 1 + (rnd() % 30) }, () => alphabet[rnd() % alphabet.length]).join(" ");
			const toks = tokenize(src).tokens;
			const fast = backMatches(toks);
			for (let i = 0; i < toks.length; i++) {
				if (toks[i].type !== "punct" || !")]}".includes(toks[i].value)) continue;
				expect({ src, i, at: fast[i] }).toEqual({ src, i, at: matchBracketBack(toks, i) });
			}
		}
	});

	it("a template full of stray closers is parsed in linear time", () => {
		const unit = "x).getString('a')";
		const body = unit.repeat(Math.floor((400 * 1024) / unit.length));
		const src = `${URL_LINE}\nimport figma from 'figma'\n${body}\n`;
		// Calibrate against tokenizing the same text (a linear pass) in the same process, so machine
		// load cancels out: parsing re-tokenizes and walks the tokens a few times (~1-3× here). The
		// old per-call backward bracket scan made it ~100× slower (9.5 s under jest here, 25-40 s elsewhere).
		const t0 = Date.now();
		expect(tokenize(src).tokens.length).toBeLessThan(LIMITS.tokenizerMaxTokens);
		tokenize(src);
		const tokenizeMs = (Date.now() - t0) / 2;
		const started = Date.now();
		const r = parse("src/Hostile.figma.ts", src);
		expect(Date.now() - started).toBeLessThan(20 * tokenizeMs + 3_000);
		expect(r.kind).toBe("template");
		// Mismatched object braces: no entries trusted, and no walk to the end of the file per call.
		const objs = "y.getEnum('a', { ) })\n".repeat(Math.floor((256 * 1024) / 22));
		expect(parse("src/Objs.figma.ts", `${URL_LINE}\nimport figma from 'figma'\n${objs}`).kind).toBe("template");
	});
});

describe("legacy parser files", () => {
	it("react parser: identifier + url; prop helpers; variant restrictions recorded", () => {
		const src = fs.readFileSync(path.join(__dirname, "../fixtures/codeconnect/repo-v1/src/Button.figma.tsx"), "utf8");
		const cfg = cfgFor({ parser: "react", label: null, labelSource: "default" });
		const r = parse("src/Button.figma.tsx", src, cfg);
		expect(r.kind).toBe("parser-file");
		expect(r.docs).toHaveLength(3);
		const [main, icon, text] = r.docs;
		expect(main).toMatchObject({ format: "react-parser", component: "Button", nodeId: "30:1", fileKey: FILE_KEY, label: "React" });
		expect(main.issues).toEqual([]);
		expect(main.refs.map((x) => [x.method, x.prop, x.via ?? null])).toEqual([
			["enum", "Variant", null],
			["enum", "Size", null],
			["boolean", "Disabled", null],
			["string", "Label", null],
			["boolean", "Show Icon", null],
			["instance", "Icon", null],
			["string", "Text", "Label Layer"],
		]);
		expect(main.refs[1].mapKeys).toEqual(["Small", "Medium", "Large"]);
		expect(main.refs[4].mapKeys).toEqual(["true", "false"]);
		expect(main.layerRefs).toEqual([{ method: "nestedProps", layer: "Label Layer", line: expect.any(Number) }]);
		expect(icon).toMatchObject({ component: "IconButton", nodeId: "30:2", variantRestriction: { Type: "Icon" } });
		expect(icon.refs).toContainEqual(expect.objectContaining({ method: "enum", prop: "Type", mapKeys: ["Icon"] }));
		expect(text).toMatchObject({ component: "Button", nodeId: "30:2", variantRestriction: { Type: "Text" } });
	});

	it("html url-first", () => {
		const src = lines(
			"import figma, { html } from '@figma/code-connect/html'",
			`figma.connect('${figmaUrl("8:1")}', {`,
			"  props: { label: figma.string('Label'), kids: figma.children(['Icon', 'Badge']), t: figma.textContent('Title') },",
			"  imports: ['import \"@acme/button\"'],",
			"  example: (props) => html`<acme-button>${props.label}</acme-button>`,",
			"})",
		);
		const r = parse("src/button.figma.ts", src, cfgFor({ parser: "html", label: null, labelSource: "default" }));
		expect(r.kind).toBe("parser-file");
		expect(r.docs[0]).toMatchObject({ format: "html-parser", nodeId: "8:1", label: "Web Components", imports: ['import "@acme/button"'] });
		expect(r.docs[0].component).toBeUndefined();
		expect(r.docs[0].layerRefs.map((l) => [l.method, l.layer])).toEqual([
			["children", "Icon"],
			["children", "Badge"],
			["findText", "Title"],
		]);
	});

	it("swift/compose I_NOT_LINTED", () => {
		const swift = parse(
			"Sources/Button.figma.swift",
			`struct ButtonDoc: FigmaConnect {\n  let component = AcmeButton.self\n  let figmaNodeUrl: String = "${figmaUrl("9:1")}"\n}`,
			cfgFor({ parser: "swift", label: null, labelSource: "default" }),
		);
		expect(swift.docs).toEqual([expect.objectContaining({ format: "swift", nodeId: "9:1", label: "SwiftUI", refs: [], line: 3 })]);
		expect(codes(swift.docs[0].issues)).toEqual(["I_NOT_LINTED"]);
		const kt = fs.readFileSync(path.join(__dirname, "../fixtures/codeconnect/repo-compose-autodetect/src/Button.figma.kt"), "utf8");
		const compose = parse("src/Button.figma.kt", kt, cfgFor({ parser: "compose", label: null, labelSource: "default" }));
		expect(compose.docs).toEqual([expect.objectContaining({ format: "compose", nodeId: "70:1", label: "Compose" })]);
		expect(codes(compose.docs[0].issues)).toEqual(["I_NOT_LINTED"]);
	});
});

// ---------------------------------------------------------------------------
// The index
// ---------------------------------------------------------------------------

describe("scanRepo", () => {
	it("indexes the repo-react fixture", async () => {
		const root = copyFixture("repo-react");
		const { configs } = await loadConfigs(nodeFs, root, "auto");
		const index = await scanRepo({ fs: nodeFs, root, configs });
		expect(index.files.map((f) => [f.file, f.kind])).toEqual([
			["src/components/Bad.figma.ts", "template"],
			["src/components/Badge.figma.ts", "template"],
			["src/components/NoDirective.figma.ts", "not-template"],
			["src/components/Stale.figma.ts", "template"],
		]);
		expect(index.docs.map((d) => d.file)).toEqual([
			"src/components/Bad.figma.ts",
			"src/components/Badge.figma.ts",
			"src/components/Stale.figma.ts",
		]);
		const badge = index.byNode.get(`${FILE_KEY}:10:20`)?.[0];
		expect(badge).toMatchObject({ component: "Badge", id: "badge", nestable: true, label: "React", config: "figma.config.json", source: "src/components/Badge.tsx" });
		expect(index.byId.get("button")?.[0].file).toBe("src/components/Stale.figma.ts");
		const bad = index.docs.find((d) => d.file.endsWith("Bad.figma.ts"));
		expect(codes(bad?.issues ?? [])).toEqual(["E_INVALID_IMPORT"]);
		expect(bad?.issues[0]).toMatchObject({ file: "src/components/Bad.figma.ts", config: "figma.config.json", nodeId: "10:40", component: "Card" });
		const stale = index.docs.find((d) => d.file.endsWith("Stale.figma.ts"));
		expect(stale?.refs.map((r) => [r.prop, r.mapKeys])).toEqual([
			["size", ["Small", "Medium", "Large"]],
			["Variant", ["Primary", "Huge"]],
		]);
		expect(stale?.layerRefs.map((l) => l.layer)).toEqual(["Leading Icon"]);
		expect(codes(index.issues)).toEqual(["E_NOT_A_TEMPLATE", "E_CONFIG_NOT_TEMPLATE_ONLY"]);
		expect(index.filesMatched).toBe(4);
		expect(index.truncated).toBe(false);
	});

	it("repo-react-noinclude: the parser-default include matches source, so E_CONFIG_NOT_TEMPLATE_ONLY names src/B.tsx", async () => {
		const root = copyFixture("repo-react-noinclude");
		const { configs } = await loadConfigs(nodeFs, root, "auto");
		const index = await scanRepo({ fs: nodeFs, root, configs });
		// The template is still found (parserless fallback) although the CLI's
		// own include (**/*.{tsx,jsx}) wouldn't match it.
		expect(index.files.map((f) => [f.file, f.kind])).toEqual([
			["src/B.figma.ts", "template"],
			["src/B.tsx", "other"],
		]);
		expect(index.docs.map((d) => [d.file, d.label])).toEqual([["src/B.figma.ts", "React"]]);
		const issue = index.issues.find((i) => i.code === "E_CONFIG_NOT_TEMPLATE_ONLY");
		expect(issue?.message).toContain("1 non-template file, e.g. src/B.tsx");
		expect(issue?.scope).toBe("config");
	});

	it("only files the CLI's own include matches count toward E_CONFIG_NOT_TEMPLATE_ONLY", async () => {
		const root = path.join(makeTempDir(), "repo");
		writeFiles(root, {
			"package.json": '{"dependencies":{"react":"18"}}',
			"figma.config.json": '{"codeConnect":{"label":"React"}}',
			// Template-like name, not a template, matched only by the fallback.
			"src/Draft.figma.ts": "export default {}\n",
			"src/C.figma.ts": lines(`// url=${figmaUrl("2:2")}`),
		});
		const { configs } = await loadConfigs(nodeFs, root, "auto");
		const index = await scanRepo({ fs: nodeFs, root, configs });
		expect(codes(index.issues)).toEqual(["E_NOT_A_TEMPLATE"]);
	});

	it("walker: skips node_modules/.git/symlinks; include/exclude", async () => {
		const base = makeTempDir();
		const root = path.join(base, "repo");
		const outside = path.join(base, "outside");
		writeFiles(outside, { "Evil.figma.ts": lines(`// url=${figmaUrl("99:1")}`) });
		writeFiles(root, {
			"figma.config.json": JSON.stringify({ codeConnect: { include: ["**/*.figma.ts"], exclude: ["src/legacy/**"] } }),
			"src/A.figma.ts": lines(`// url=${figmaUrl("1:1")}`),
			"src/legacy/Old.figma.ts": lines(`// url=${figmaUrl("1:2")}`),
			"node_modules/pkg/Dep.figma.ts": lines(`// url=${figmaUrl("1:3")}`),
			"packages/x/node_modules/pkg/Dep.figma.ts": lines(`// url=${figmaUrl("1:4")}`),
			".git/Hook.figma.ts": lines(`// url=${figmaUrl("1:5")}`),
			".storybook/S.figma.ts": lines(`// url=${figmaUrl("1:6")}`),
		});
		fs.symlinkSync(outside, path.join(root, "src", "linked"));
		fs.symlinkSync(path.join(outside, "Evil.figma.ts"), path.join(root, "src", "Link.figma.ts"));
		const cfg = await loadConfig(nodeFs, root, ".");
		const index = await scanRepo({ fs: nodeFs, root, configs: [cfg] });
		expect(index.files.map((f) => f.file)).toEqual(["src/A.figma.ts"]);

		// A dot-folder is walked only when an include segment starts with ".".
		writeFiles(root, { "figma.config.json": JSON.stringify({ codeConnect: { include: [".storybook/*.figma.ts", "src/*.figma.ts"] } }) });
		const dotCfg = await loadConfig(nodeFs, root, ".");
		const dotIndex = await scanRepo({ fs: nodeFs, root, configs: [dotCfg] });
		expect(dotIndex.files.map((f) => f.file)).toEqual([".storybook/S.figma.ts", "src/A.figma.ts"]);
	});

	it("1 MB file → unreadable", async () => {
		const root = path.join(makeTempDir(), "repo");
		writeFiles(root, {
			"src/Ok.figma.ts": lines(`// url=${figmaUrl("1:1")}`),
			"src/Huge.figma.ts": `// url=${figmaUrl("1:2")}\n${"x".repeat(1024 * 1024)}`,
		});
		const cfg = await loadConfig(nodeFs, root, ".");
		const index = await scanRepo({ fs: nodeFs, root, configs: [cfg] });
		expect(index.unreadable).toEqual([{ file: "src/Huge.figma.ts", message: "over the 1 MB template limit" }]);
		expect(index.docs.map((d) => d.file)).toEqual(["src/Ok.figma.ts"]);
	});

	it("caps → truncated (entries, matched files, depth)", async () => {
		const cfg = cfgFor({ include: ["**/*.figma.ts"] });

		const wide = virtualPort((dir) => (dir === "/v" ? range(50_001).map((i) => ({ name: `f${i}.txt`, type: "file" as const })) : []));
		const wideIndex = await scanRepo({ fs: wide, root: "/v", configs: [cfg] });
		expect(wideIndex.truncated).toBe(true);
		expect(wideIndex.filesScanned).toBe(50_000);

		const many = virtualPort((dir) => (dir === "/v" ? range(2_100).map((i) => ({ name: `C${i}.figma.ts`, type: "file" as const })) : []));
		const manyIndex = await scanRepo({ fs: many, root: "/v", configs: [cfg] });
		expect(manyIndex.truncated).toBe(true);
		expect(manyIndex.filesMatched).toBe(2_000);
		expect(manyIndex.docs).toHaveLength(2_000);

		const deep = virtualPort((dir) => {
			const depth = dir === "/v" ? 0 : dir.split("/").length - 2;
			return depth < 25 ? [{ name: "d", type: "dir" as const }, { name: `L${depth}.figma.ts`, type: "file" as const }] : [];
		});
		const deepIndex = await scanRepo({ fs: deep, root: "/v", configs: [cfg] });
		expect(deepIndex.truncated).toBe(true);
		expect(deepIndex.files).toHaveLength(21);
	});

	it("monorepo: nested projects are indexed with their own config and label", async () => {
		const root = copyFixture("repo-monorepo");
		const { configs } = await loadConfigs(nodeFs, root, "auto");
		const index = await scanRepo({ fs: nodeFs, root, configs });
		expect(index.docs.map((d) => [d.file, d.label, d.config])).toEqual([
			["packages/ios/Sources/ButtonView.figma.ts", "SwiftUI", "packages/ios/figma.config.json"],
			["packages/web/src/Button.figma.ts", "React", "packages/web/figma.config.json"],
		]);
		// Both labels map the same node.
		expect(index.byNode.get(`${FILE_KEY}:40:1`)).toHaveLength(2);
		const swiftOnly = await scanRepo({ fs: nodeFs, root, configs, label: "SwiftUI" });
		expect(swiftOnly.docs.map((d) => d.label)).toEqual(["SwiftUI"]);
	});

	it("a root config doesn't claim files of a nested project", async () => {
		const root = path.join(makeTempDir(), "repo");
		writeFiles(root, {
			"figma.config.json": JSON.stringify({ codeConnect: { include: ["**/*.figma.ts"], label: "Root" } }),
			"src/R.figma.ts": lines(`// url=${figmaUrl("1:1")}`),
			"packages/a/figma.config.json": JSON.stringify({ codeConnect: { include: ["**/*.figma.ts"], label: "A" } }),
			"packages/a/src/A.figma.ts": lines(`// url=${figmaUrl("1:2")}`),
		});
		const { configs } = await loadConfigs(nodeFs, root, "auto");
		const index = await scanRepo({ fs: nodeFs, root, configs });
		expect(index.docs.map((d) => [d.file, d.label])).toEqual([
			["packages/a/src/A.figma.ts", "A"],
			["src/R.figma.ts", "Root"],
		]);
	});

	it("inline index equals repo index for the same contents", async () => {
		for (const name of ["repo-react", "repo-monorepo", "repo-v1", "repo-react-noinclude"]) {
			const root = copyFixture(name);
			const { configs } = await loadConfigs(nodeFs, root, "auto");
			const fromRepo = await scanRepo({ fs: nodeFs, root, configs });
			const fromInline = await indexInlineFiles(fixtureAsInline(name));
			expect(fromInline.docs).toEqual(fromRepo.docs);
			expect(fromInline.files.map((f) => [f.file, f.kind, f.config])).toEqual(fromRepo.files.map((f) => [f.file, f.kind, f.config]));
			expect(fromInline.issues).toEqual(fromRepo.issues);
			expect([...fromInline.byNode.keys()]).toEqual([...fromRepo.byNode.keys()]);
		}
	});

	it("a new .figma.ts added after a scan is found by the next scan without any config change (cache keyed per file)", async () => {
		const root = copyFixture("repo-react");
		const { configs } = await loadConfigs(nodeFs, root, "auto");
		const first = await scanRepo({ fs: nodeFs, root, configs });
		expect(getIndexCacheStats().entries).toBe(4);
		writeFiles(root, { "src/components/Card.figma.ts": lines(`// url=${figmaUrl("10:50")}`, "// component=Card") });
		const second = await scanRepo({ fs: nodeFs, root, configs });
		expect(second.docs.length).toBe(first.docs.length + 1);
		expect(second.byNode.has(`${FILE_KEY}:10:50`)).toBe(true);

		// Cached docs are copies: mutating a result doesn't leak into the next scan.
		second.docs[0].refs.length = 0;
		second.docs[0].issues.push({ severity: "info", scope: "doc", code: "X", message: "x" });
		const third = await scanRepo({ fs: nodeFs, root, configs });
		expect(third.docs[0]).toEqual(first.docs[0]);

		// An edited file is re-parsed (mtime/size key).
		const badge = path.join(root, "src", "components", "Badge.figma.ts");
		fs.writeFileSync(badge, fs.readFileSync(badge, "utf8").replace("'Label'", "'Text'"));
		const later = new Date(Date.now() + 5000);
		fs.utimesSync(badge, later, later);
		const fourth = await scanRepo({ fs: nodeFs, root, configs });
		expect(fourth.byId.get("badge")?.[0].refs.map((r) => r.prop)).toEqual(["Variant", "Text"]);
	});
});

function range(n: number): number[] {
	return Array.from({ length: n }, (_, i) => i);
}

/** A synthetic read-only port for cap tests: listing per folder, tiny file contents. */
function virtualPort(list: (dir: string) => FsDirEntry[]): FsPort {
	const stat = (p: string): FsStat => {
		const isFile = /\.[a-z]+$/.test(p);
		return { size: 64, mtimeMs: 1, isFile, isDirectory: !isFile, isSymbolicLink: false };
	};
	const unsupported = async (): Promise<never> => {
		throw new Error("read-only");
	};
	return {
		kind: "inline",
		realpath: async (p) => p,
		lstat: async (p) => stat(p),
		readdir: async (p) => list(p),
		readText: async () => `// url=${figmaUrl("1:1")}\n`,
		writeExclusive: unsupported,
		writeAtomic: unsupported,
		mkdirp: unsupported,
		mkdtemp: unsupported,
		rmTree: unsupported,
	};
}
