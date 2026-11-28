/**
 * Sanitizers for text placed into generated files (comments, directives,
 * string literals, template text).
 */

import { tokenize } from "../../src/core/codeconnect/js-tokenizer";
import { emitTemplate } from "../../src/core/codeconnect/emit-template";
import type { MappingPlan } from "../../src/core/codeconnect/mapping";
import { parseCodeConnectSource } from "../../src/core/codeconnect/scan";
import type { LoadedConfig } from "../../src/core/codeconnect/config";
import { commentText, directiveValue, jsString, templateText } from "../../src/core/codeconnect/text-safety";

// Built from code points: the test source itself stays free of invisible characters.
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const RLO = String.fromCharCode(0x202e);

const cfg: LoadedConfig = {
	path: null,
	projectDir: ".",
	cc: {},
	legacy: false,
	effective: {
		parser: null,
		parserSource: "none",
		include: ["**/*.figma.ts"],
		includeSource: "parserless-default",
		exclude: ["node_modules/**"],
		label: "React",
		labelSource: "config",
	},
	issues: [],
};

describe("commentText", () => {
	it("a Figma property named `Size\\nrequire(\"x\")` yields a comment on one line, and the emitted file re-parses with no extra statements", () => {
		const hostile = 'Size\nrequire("x")';
		const comment = commentText(hostile);
		expect(comment).not.toMatch(/[\r\n]/);
		// The real emitter writes the file: the hostile name lands in a comment and in string literals only.
		const plan: MappingPlan = {
			bindings: [
				{
					kind: "enum",
					figma: { name: hostile, base: hostile, type: "VARIANT", defaultValue: "Large\nrequire('y')", options: ["Large\nrequire('y')"] },
					codeProp: "size",
					values: [{ figma: "Large\nrequire('y')", code: "lg", how: "exact" }],
				},
			],
			unmatchedFigma: [],
			unmatchedCode: [],
			nested: [],
			warnings: [],
			status: "generated",
		};
		const file = emitTemplate(plan, {
			url: "https://www.figma.com/design/AbCdEfGhIjKlMnOpQrStUv/Acme?node-id=1-2",
			component: "Button",
			codeModel: null,
			templateId: "button",
			language: "ts",
			framework: "react",
			figmaName: hostile,
		});
		expect(file).toContain(`// Figma ${comment} (VARIANT) → size`);
		const refLine = file.split("\n").findIndex((l) => l.startsWith("const size = instance.getEnum(")) + 1;
		const { docs } = parseCodeConnectSource("src/Button.figma.ts", file, { cfg, root: "/r" });
		expect(docs).toHaveLength(1);
		expect(docs[0].issues).toEqual([]);
		expect(docs[0].refs).toEqual([
			{ method: "getEnum", prop: hostile, mapKeys: ["Large\nrequire('y')"], line: refLine },
		]);
		// The hostile text never becomes a require() call token.
		const { tokens } = tokenize(file);
		expect(tokens.filter((t) => t.value === "require")).toHaveLength(0);
	});

	it("U+2028/U+2029 and */ neutralized", () => {
		const out = commentText(`a${LS}b${PS}c */ d --> e\r\nf\u0007g${RLO}h`);
		expect(out).toBe("a b c * / d -- > e fgh");
		expect(commentText("**/")).toBe("** /");
		expect(commentText("*/*/")).toBe("* /* /");
		expect(commentText("x".repeat(300), 10)).toHaveLength(10);
		expect(commentText("x".repeat(300), 10).endsWith("…")).toBe(true);
	});
});

describe("directiveValue", () => {
	it("throws CC_UNSAFE_NAME on CR/LF", () => {
		expect(directiveValue("  https://www.figma.com/design/K/x?node-id=1-2  ")).toBe(
			"https://www.figma.com/design/K/x?node-id=1-2",
		);
		for (const bad of ["a\nb", "a\rb", `a${LS}b`, `a${PS}b`, "a\u0000b", "a\u001bb", `a${RLO}b`]) {
			expect(() => directiveValue(bad)).toThrow(expect.objectContaining({ code: "CC_UNSAFE_NAME" }));
		}
	});
});

describe("jsString", () => {
	it("escapes quotes, backslashes, newlines, U+2028", () => {
		expect(jsString("it's")).toBe("'it\\'s'");
		expect(jsString("a\\b")).toBe("'a\\\\b'");
		expect(jsString("a\nb\rc\td")).toBe("'a\\nb\\rc\\td'");
		expect(jsString(`a${LS}b${PS}c`)).toBe("'a\\u2028b\\u2029c'");
		expect(jsString("\u0001")).toBe("'\\u0001'");
		expect(jsString(`x${RLO}`)).toBe("'x\\u202e'");
		// Round trip through the JS parser.
		for (const s of ["it's", 'say "hi"', "a\\b", `l${LS}s`, "${x}", "`"]) {
			expect(new Function(`return ${jsString(s)}`)()).toBe(s);
		}
	});
});

describe("templateText", () => {
	it("escapes backslash, backtick and ${", () => {
		expect(templateText("a`b${c}\\d$e")).toBe("a\\`b\\${c}\\\\d$e");
		const s = "Use `x` and ${y} \\ here";
		expect(new Function(`return \`${templateText(s)}\``)()).toBe(s);
		expect(templateText(`a${LS}b`)).toBe("a\\u2028b");
	});
});
