/**
 * Template emitter (spec §4.12): golden files, re-parse, TypeScript type-check
 * against the vendored figma types, escaping, naming and ids.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";
import type { LoadedConfig } from "../../src/core/codeconnect/config";
import {
	defaultOutputPath,
	emitTemplate,
	kebabCase,
	templateIdFor,
	typesReferenceFor,
	variableBase,
} from "../../src/core/codeconnect/emit-template";
import type { Binding, MappingPlan } from "../../src/core/codeconnect/mapping";
import { extractMetadataFields, isRawTemplate, parseCodeConnectSource } from "../../src/core/codeconnect/scan";
import { selfCheckTemplate } from "../../src/core/codeconnect/self-check";
import type { CodeConnectDoc, FigmaProp } from "../../src/core/codeconnect/types";
import { GOLDEN_DIR, goldenCases, TYPES_REF } from "./goldens";
import { cleanupTempDirs, FIXTURES, figmaUrl, makeTempDir } from "./helpers";

afterEach(() => cleanupTempDirs());

const cfg: LoadedConfig = {
	path: "figma.config.json",
	projectDir: ".",
	cc: {},
	legacy: false,
	effective: {
		parser: "react",
		parserSource: "config",
		include: ["src/**/*.figma.ts"],
		includeSource: "config",
		exclude: ["node_modules/**"],
		label: "React",
		labelSource: "config",
	},
	issues: [],
};

const cases = goldenCases();
const emitted = new Map(cases.map((c) => [c.name, emitTemplate(c.plan, c.ctx)]));

/** The props a plan's template must reference, by accessor. */
function expectedRefs(plan: MappingPlan): Array<[string, string, string | null]> {
	const out: Array<[string, string, string | null]> = [];
	const via = (f: FigmaProp) => f.via?.layer ?? null;
	for (const b of plan.bindings as Binding[]) {
		if (b.kind === "enum") out.push(["getEnum", b.figma.base, via(b.figma)]);
		else if (b.kind === "boolean") out.push([b.figma.type === "VARIANT" ? "getEnum" : "getBoolean", b.figma.base, via(b.figma)]);
		else if (b.kind === "flags") for (const _ of new Set(b.flags.map((f) => f.codeProp))) out.push(["getEnum", b.figma.base, via(b.figma)]);
		else if (b.kind === "string" || b.kind === "children-text") out.push(["getString", b.figma.base, via(b.figma)]);
		else if (b.kind === "instance") {
			if (b.gate) out.push(["getBoolean", b.gate.base, null]);
			out.push(["getInstanceSwap", b.figma.base, null]);
		} else if (b.kind === "slot") out.push(["getSlot", b.figma.base, null]);
	}
	return out.sort();
}

describe("golden files", () => {
	it.each(cases.map((c) => [c.name]))("%s matches its golden", (name) => {
		const c = cases.find((x) => x.name === name);
		if (!c) throw new Error(name);
		const file = path.join(GOLDEN_DIR, c.file);
		const content = emitted.get(name) as string;
		if (process.env.UPDATE_GOLDEN === "1") {
			fs.mkdirSync(GOLDEN_DIR, { recursive: true });
			fs.writeFileSync(file, content);
		}
		expect(content).toBe(fs.readFileSync(file, "utf8"));
	});

	it("each golden re-parses to one doc with the same url/id/refs and no issues; passes copied isRawTemplate/extractMetadataFields", () => {
		for (const c of cases) {
			const content = emitted.get(c.name) as string;
			expect(isRawTemplate(content)).toBe(true);
			const fields = extractMetadataFields(content).fields;
			expect(fields.url).toBe(c.ctx.url);
			expect(fields.component).toBe(c.ctx.component);
			expect(fields.source).toBe(c.ctx.source);
			const r = parseCodeConnectSource(`src/${c.file}`, content, { cfg, root: "/r" });
			expect(r.kind).toBe("template");
			expect(r.docs).toHaveLength(1);
			const doc = r.docs[0] as CodeConnectDoc;
			expect(doc.issues).toEqual([]);
			expect(doc.url).toBe(c.ctx.url);
			expect(doc.id).toBe(c.ctx.templateId);
			expect(doc.nestable).toBe(true);
			expect(doc.dynamicRefs).toBe(0);
			if (c.plan.status === "generated") {
				expect(doc.refs.map((x) => [x.method, x.prop, x.via ?? null] as [string, string, string | null]).sort()).toEqual(expectedRefs(c.plan));
				expect(doc.imports).toEqual(c.ctx.importLine ? [c.ctx.importLine] : []);
			} else {
				expect(doc.refs.map((x) => x.prop)).toEqual(["Variant", "Size", "State", "Show Icon", "Icon", "Label"]);
			}
		}
	});

	it("each golden type-checks with the TypeScript compiler API against the vendored figma-types-no-require.d.ts and parses as JS for the .figma.js variant", () => {
		const dir = makeTempDir("cc-tsc-");
		const pkg = path.join(dir, "node_modules", "@figma", "code-connect");
		fs.mkdirSync(pkg, { recursive: true });
		fs.copyFileSync(path.join(FIXTURES, "types", "figma-types-no-require.d.ts"), path.join(pkg, "figma-types-no-require.d.ts"));
		fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "@figma/code-connect", version: "2.1.1", types: "figma-types-no-require.d.ts" }));
		const files = cases.map((c) => {
			const f = path.join(dir, c.file);
			fs.writeFileSync(f, emitted.get(c.name) as string);
			return f;
		});
		// Negative control: proves the figma types are in effect, so a clean result means something.
		const broken = path.join(dir, "Broken.figma.ts");
		fs.writeFileSync(broken, `/// <reference types="${TYPES_REF}" />\nimport figma from 'figma'\nconst x = figma.selectedInstance.getEnumm('Size', {})\nexport default { example: figma.code\`\${x}\` }\n`);
		files.push(broken);
		const program = ts.createProgram([...files, path.join(pkg, "figma-types-no-require.d.ts")], {
			strict: true,
			noEmit: true,
			target: ts.ScriptTarget.ES2020,
			module: ts.ModuleKind.ESNext,
			moduleResolution: ts.ModuleResolutionKind.Node10,
			esModuleInterop: true,
			// The vendored d.ts trips a declaration-file diagnostic of its own (an `export =` beside type exports);
			// projects compile it with skipLibCheck, and our generated files are still checked strictly.
			skipLibCheck: true,
			types: [],
			lib: ["lib.es2020.d.ts"],
		});
		const diags = ts.getPreEmitDiagnostics(program).map((d) => `${d.file ? path.basename(d.file.fileName) : ""}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
		expect(diags).toEqual([expect.stringMatching(/^Broken\.figma\.ts: Property 'getEnumm' does not exist/)]);
		for (const c of cases) {
			const js = ts.createSourceFile(c.file.replace(/\.ts$/, ".js"), emitted.get(c.name) as string, ts.ScriptTarget.ES2020, true, ts.ScriptKind.JS);
			expect((js as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics).toEqual([]);
		}
	});

	it("the Card golden and every other generated golden pass the generator self-check", () => {
		for (const c of cases.filter((x) => x.plan.status === "generated")) {
			const r = selfCheckTemplate({ content: emitted.get(c.name) as string, path: `src/${c.file}`, cfg, root: "/r", url: c.ctx.url, figma: c.figma, language: c.language });
			expect({ name: c.name, problems: r.problems }).toEqual({ name: c.name, problems: [] });
			expect(r.ok).toBe(true);
		}
		const card = selfCheckTemplate({ content: emitted.get("card") as string, path: "src/Card.figma.ts", cfg, root: "/r", url: figmaUrl("10:50"), figma: cases[1].figma, language: "jsx" });
		expect([...new Set(card.approximations.map((a) => a.kind))]).toEqual(["slot-placeholder"]);
		expect(card.approximations.map((a) => a.note).sort()).toEqual([expect.stringMatching(/^Slot Content/), expect.stringMatching(/^Slot Footer/)]);
	});
});

describe("emitter details", () => {
	const button = cases[0];

	it("/// <reference> emitted only when the CLI package provides figma-types-no-require; never figma-types, never a missing file", () => {
		expect(typesReferenceFor({ hasNoRequireTypes: true, hasRequireTypes: true, version: "2.1.1" })).toEqual({ reference: TYPES_REF });
		// 1.4.3–1.4.8: only figma-types.d.ts, whose global `require` would enter the whole TS program.
		const requireOnly = typesReferenceFor({ hasNoRequireTypes: false, hasRequireTypes: true, version: "1.4.5" });
		expect(requireOnly.reference).toBeUndefined();
		expect(requireOnly.warning).toMatch(/1\.4\.5 ships only figma-types\.d\.ts, whose global require declaration conflicts.*Upgrade @figma\/code-connect \(1\.4\.9\+/);
		// ≤ 1.4.2: no types file at all; a reference would be TS2688 in the project's own tsc.
		const none = typesReferenceFor({ hasNoRequireTypes: false, hasRequireTypes: false, version: "1.4.1" });
		expect(none.reference).toBeUndefined();
		expect(none.warning).toMatch(/1\.4\.1 ships no conflict-free types file .*Upgrade/);
		expect(typesReferenceFor(null)).toEqual({ warning: "Install @figma/code-connect for editor types in .figma.ts files." });
		expect(typesReferenceFor({ hasNoRequireTypes: true, hasRequireTypes: true, version: "2.1.1" }, "never")).toEqual({});
		const without = emitTemplate(button.plan, { ...button.ctx, typesReference: undefined });
		expect(without).not.toContain("/// <reference");
		expect(emitted.get("button")).toContain(`/// <reference types="${TYPES_REF}" />`);
	});

	it("escaping cases: hostile Figma names stay in comments and strings; directive line breaks are refused", () => {
		const hostile: FigmaProp = { name: "Size\nrequire('x')*/", base: "Size\nrequire('x')*/", type: "VARIANT", defaultValue: "A", options: ["A'b", "C`${d}", "E\\f"] };
		const plan: MappingPlan = {
			bindings: [{ kind: "enum", figma: hostile, codeProp: "size", values: [{ figma: "A'b", code: "a'b", how: "exact" }, { figma: "C`${d}", code: "c", how: "exact" }, { figma: "E\\f", code: undefined, how: "unmatched" }] }],
			unmatchedFigma: [{ name: "Evil */ x\ny", type: "TEXT", reason: "no\nprop" }],
			unmatchedCode: [],
			nested: [],
			warnings: [],
			status: "generated",
		};
		const content = emitTemplate(plan, { ...button.ctx, figmaName: "Btn\nrequire('evil')" });
		const r = parseCodeConnectSource("src/Btn.figma.ts", content, { cfg, root: "/r" });
		expect(r.docs).toHaveLength(1);
		expect(r.docs[0].issues).toEqual([]);
		expect(r.docs[0].refs).toEqual([{ method: "getEnum", prop: "Size\nrequire('x')*/", mapKeys: ["A'b", "C`${d}", "E\\f"], line: expect.any(Number) }]);
		expect(content.split("\n").filter((l) => /^\s*require/.test(l))).toEqual([]);
		expect(() => emitTemplate(plan, { ...button.ctx, url: `${button.ctx.url}\n// url=https://evil` })).toThrow(expect.objectContaining({ code: "CC_UNSAFE_NAME" }));
		expect(() => emitTemplate(plan, { ...button.ctx, source: "src/a\rb.tsx" })).toThrow(expect.objectContaining({ code: "CC_UNSAFE_NAME" }));
	});

	it("variable collisions; reserved words; .figma.js body identical", () => {
		const f = (base: string): FigmaProp => ({ name: base, base, type: "TEXT", defaultValue: "" });
		const plan: MappingPlan = {
			bindings: [
				{ kind: "string", figma: f("A"), codeProp: "label" },
				{ kind: "string", figma: f("B"), codeProp: "Label" },
				{ kind: "string", figma: f("C"), codeProp: "default" },
				{ kind: "string", figma: f("D"), codeProp: "instance" },
			],
			unmatchedFigma: [],
			unmatchedCode: [],
			nested: [],
			warnings: [],
			status: "generated",
		};
		const content = emitTemplate(plan, button.ctx);
		expect(content).toContain("const label = instance.getString('A')");
		expect(content).toContain("const label2 = instance.getString('B')");
		expect(content).toContain("const _default = instance.getString('C')");
		expect(content).toContain("const _instance = instance.getString('D')");
		expect(emitTemplate(plan, { ...button.ctx, language: "js" })).toBe(content);
		expect(variableBase("aria-invalid")).toBe("ariaInvalid");
		expect(variableBase("Helper Text")).toBe("helperText");
		expect(variableBase("readOnly")).toBe("readOnly");
		expect(variableBase("2 Columns")).toBe("_2Columns");
	});

	it("id collision suffix; kebab-case ids", () => {
		expect(kebabCase("ButtonGroup")).toBe("button-group");
		expect(kebabCase("acme-button")).toBe("acme-button");
		expect(kebabCase("HTMLInput")).toBe("html-input");
		const docs = (id: string, nodeId: string, label = "React") => ({ id, nodeId, fileKey: "K", label }) as CodeConnectDoc;
		const index = { byId: new Map([["button", [docs("button", "1:1")]], ["button-2", [docs("button-2", "2:2")]]]) } as never;
		expect(templateIdFor("Button", { index, label: "React", nodeKey: "K:1:1" })).toEqual({ id: "button" });
		const clash = templateIdFor("Button", { index, label: "React", nodeKey: "K:9:9" });
		expect(clash.id).toBe("button-3");
		expect(clash.warning).toMatch(/already used/);
		expect(templateIdFor("Button", { index, label: "Vue", nodeKey: "K:9:9" })).toEqual({ id: "button" });
	});

	it("default output path", () => {
		expect(defaultOutputPath({ cfg, componentName: "Button", ext: "ts", codePath: "src/components/Button.tsx" })).toBe("src/components/Button.figma.ts");
		expect(defaultOutputPath({ cfg: { ...cfg, effective: { ...cfg.effective, include: ["figma/**/*.figma.ts"] } }, componentName: "Button", ext: "ts", codePath: "src/components/Button.tsx" })).toBe("figma/Button.figma.ts");
		expect(defaultOutputPath({ cfg: { ...cfg, effective: { ...cfg.effective, include: ["**/*.{tsx,jsx}"], includeSource: "parser-default" } }, componentName: "Button", ext: "ts", codePath: "lib/Button.tsx" })).toBe("lib/Button.figma.ts");
		expect(defaultOutputPath({ cfg: { ...cfg, projectDir: "packages/web" }, componentName: "Button", ext: "ts" })).toBe("packages/web/src/Button.figma.ts");
		expect(defaultOutputPath({ cfg: { ...cfg, effective: { ...cfg.effective, include: null } }, componentName: "Button", ext: "ts" })).toBe("figma/Button.figma.ts");
	});

	it("a skeleton declares every accessor and is marked as a skeleton", () => {
		const skel = emitted.get("skeleton") as string;
		expect(skel).toContain("// No code component was found.");
		for (const call of ["getEnum('Variant'", "getEnum('Size'", "getEnum('State'", "getBoolean('Show Icon')", "getInstanceSwap('Icon')", "getString('Label')"]) {
			expect(skel).toContain(call);
		}
		expect(skel).toContain("example: figma.code`<Button />`");
	});
});
