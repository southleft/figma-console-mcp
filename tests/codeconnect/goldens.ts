/**
 * The golden templates of spec §10.2: Button (React, native flags), Card (slot
 * children), Input (exposed props), ButtonGroup (multiple nested),
 * acme-button (web components) and a skeleton. Each case carries its Figma
 * context, code model, plan and emit context, so the emitter, renderer and
 * self-check tests all start from the same inputs.
 *
 * Goldens live in tests/fixtures/codeconnect/golden/; run the emit tests with
 * UPDATE_GOLDEN=1 to rewrite them after an intentional emitter change.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { cemCodeModel, reactCodeModel } from "../../src/core/codeconnect/code-model";
import type { EmitTemplateContext } from "../../src/core/codeconnect/emit-template";
import { type MappingOptions, type MappingPlan, planMapping } from "../../src/core/codeconnect/mapping";
import type { CodeModel, FigmaComponentContext } from "../../src/core/codeconnect/types";
import { FIXTURES, figmaUrl } from "./helpers";

export const GOLDEN_DIR = path.join(FIXTURES, "golden");
export const TYPES_REF = "@figma/code-connect/figma-types-no-require";

const read = (rel: string) => fs.readFileSync(path.join(FIXTURES, rel), "utf8");
export const fixtureContext = (name: string): FigmaComponentContext => JSON.parse(read(`figma-contexts/${name}.json`));

export interface GoldenCase {
	name: string;
	file: string;
	figma: FigmaComponentContext;
	model: CodeModel | null;
	plan: MappingPlan;
	ctx: EmitTemplateContext;
	/** Snippet language for rendering (jsx for React, html for web components). */
	language: string;
}

const base: MappingOptions = { omitDefaultValues: true, nestedInstances: "connected", overrides: [] };
const repoUrl = (p: string) => `https://github.com/acme/ui/blob/main/${p}`;

export function goldenCases(): GoldenCase[] {
	const button = fixtureContext("button");
	const card = fixtureContext("card");
	const input = fixtureContext("input");
	const group = fixtureContext("button-group");
	const acme = fixtureContext("acme-button");
	const buttonModel = reactCodeModel(read("repo-react/src/components/Button.tsx"), { figmaName: "Button", path: "src/components/Button.tsx" });
	const cardModel = reactCodeModel(read("repo-react/src/components/Card.tsx"), { figmaName: "Card", path: "src/components/Card.tsx" });
	const inputModel = reactCodeModel(read("repo-react/src/components/Input.tsx"), { figmaName: "Input", path: "src/components/Input.tsx" });
	const groupModel = reactCodeModel(read("code/ButtonGroup.tsx"), { figmaName: "ButtonGroup", path: "src/components/ButtonGroup.tsx" });
	const acmeModel = cemCodeModel(JSON.parse(read("repo-wc/custom-elements.json")), { figmaName: "Acme Button" });
	const react = (name: string, figma: FigmaComponentContext, model: CodeModel, opts: MappingOptions = base): GoldenCase => ({
		name,
		file: `${model.componentName}.figma.ts`,
		figma,
		model,
		plan: planMapping(figma, model, opts),
		language: "jsx",
		ctx: {
			url: figmaUrl(figma.nodeId),
			source: repoUrl(model.sourcePath ?? ""),
			component: model.componentName,
			codeModel: model,
			importLine: `import { ${model.componentName} } from "@acme/ui"`,
			templateId: model.componentName.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase(),
			language: "ts",
			framework: "react",
			typesReference: TYPES_REF,
			figmaName: figma.name,
		},
	});
	if (!acmeModel) throw new Error("acme-button CEM model missing");
	return [
		react("button", button, buttonModel),
		react("card", card, cardModel),
		react("input", input, inputModel),
		react("button-group", group, groupModel, { ...base, connectedNested: (m) => (m.setKey === "btnset" ? { templateId: "button" } : null) }),
		{
			name: "acme-button",
			file: "acme-button.figma.ts",
			figma: acme,
			model: acmeModel,
			plan: planMapping(acme, acmeModel, base),
			language: "html",
			ctx: {
				url: figmaUrl(acme.nodeId),
				source: repoUrl("src/acme-button.ts"),
				component: "acme-button",
				codeModel: acmeModel,
				templateId: "acme-button",
				language: "ts",
				framework: "web-components",
				typesReference: TYPES_REF,
				figmaName: acme.name,
			},
		},
		{
			name: "skeleton",
			file: "Button.skeleton.figma.ts",
			figma: button,
			model: null,
			plan: planMapping(button, null, base),
			language: "jsx",
			ctx: {
				url: figmaUrl(button.nodeId),
				component: "Button",
				codeModel: null,
				templateId: "button",
				language: "ts",
				framework: "react",
				figmaName: button.name,
				figma: button,
			},
		},
	];
}
