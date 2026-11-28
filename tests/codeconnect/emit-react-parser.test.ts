/**
 * Legacy React parser emitter for CLI 1.x repos (spec §4.13).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";
import { reactCodeModel } from "../../src/core/codeconnect/code-model";
import type { LoadedConfig } from "../../src/core/codeconnect/config";
import { emitReactParser } from "../../src/core/codeconnect/emit-react-parser";
import { planMapping } from "../../src/core/codeconnect/mapping";
import { parseCodeConnectSource } from "../../src/core/codeconnect/scan";
import { fixtureContext, GOLDEN_DIR } from "./goldens";
import { FIXTURES, figmaUrl } from "./helpers";

const read = (rel: string) => fs.readFileSync(path.join(FIXTURES, rel), "utf8");
const OPTS = { omitDefaultValues: true, nestedInstances: "connected" as const, overrides: [] };
const cfg: LoadedConfig = {
	path: "figma.config.json",
	projectDir: ".",
	cc: { parser: "react" },
	legacy: false,
	effective: { parser: "react", parserSource: "config", include: ["src/**/*.tsx"], includeSource: "config", exclude: ["node_modules/**"], label: null, labelSource: "default" },
	issues: [],
};

describe("emitReactParser", () => {
	const model = reactCodeModel(read("repo-react/src/components/Button.tsx"), { figmaName: "Button", path: "src/components/Button.tsx" });
	const plan = planMapping(fixtureContext("button"), model, OPTS);
	const content = emitReactParser(plan, { url: figmaUrl("10:30"), componentName: "Button", exportKind: "named", importPath: "./Button", figmaName: "Button" });

	it("golden Button .figma.tsx; relative import path", () => {
		const file = path.join(GOLDEN_DIR, "Button.figma.tsx");
		if (process.env.UPDATE_GOLDEN === "1") fs.writeFileSync(file, content);
		expect(content).toBe(fs.readFileSync(file, "utf8"));
		expect(content).toContain("import { Button } from './Button'");
		const tsx = ts.createSourceFile("Button.figma.tsx", content, ts.ScriptTarget.ES2020, true, ts.ScriptKind.TSX);
		expect((tsx as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics).toEqual([]);
	});

	it("the scanner reads it back as a react-parser doc with the same props", () => {
		const r = parseCodeConnectSource("src/components/Button.figma.tsx", content, { cfg, root: "/r" });
		expect(r.kind).toBe("parser-file");
		expect(r.docs).toHaveLength(1);
		const doc = r.docs[0];
		expect(doc.format).toBe("react-parser");
		expect(doc.component).toBe("Button");
		expect(doc.url).toBe(figmaUrl("10:30"));
		expect(doc.issues).toEqual([]);
		expect(doc.refs.map((x) => [x.method, x.prop]).sort()).toEqual(
			[
				["enum", "Variant"],
				["enum", "Size"],
				["enum", "State"],
				["enum", "State"],
				["enum", "State"],
				["boolean", "Show Icon"],
				["instance", "Icon"],
				["string", "Label"],
			].sort(),
		);
	});

	it("exposed props become figma.nestedProps; default exports import by default", () => {
		const input = reactCodeModel(read("repo-react/src/components/Input.tsx"), { figmaName: "Input" });
		const out = emitReactParser(planMapping(fixtureContext("input"), input, OPTS), {
			url: figmaUrl("10:70"),
			componentName: "Input",
			exportKind: "default",
			importPath: "../components/Input",
			figmaName: "Input",
		});
		expect(out).toContain("import Input from '../components/Input'");
		expect(out).toContain("labelProps: figma.nestedProps('Label', { required: figma.boolean('Required'), label: figma.string('Text') })");
		expect(out).toContain("required={labelProps.required}");
		expect(out).toContain("label={labelProps.label}");
		const r = parseCodeConnectSource("src/Input.figma.tsx", out, { cfg, root: "/r" });
		expect(r.docs[0].refs.filter((x) => x.via === "Label").map((x) => x.prop).sort()).toEqual(["Required", "Text"]);
	});

	it("refuses a component name that isn't an identifier and a url with a line break", () => {
		expect(() => emitReactParser(plan, { url: figmaUrl("10:30"), componentName: "Button<script>", exportKind: "named", importPath: "./Button", figmaName: "Button" })).toThrow(
			expect.objectContaining({ code: "CC_UNSAFE_NAME" }),
		);
		expect(() => emitReactParser(plan, { url: `${figmaUrl("10:30")}\nx`, componentName: "Button", exportKind: "named", importPath: "./Button", figmaName: "Button" })).toThrow(
			expect.objectContaining({ code: "CC_UNSAFE_NAME" }),
		);
	});
});
