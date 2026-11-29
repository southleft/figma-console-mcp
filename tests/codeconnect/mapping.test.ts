/**
 * Figma × code → mapping plan (spec §4.11).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { cemCodeModel, reactCodeModel } from "../../src/core/codeconnect/code-model";
import { type Binding, type MappingOptions, mappingReport, planMapping } from "../../src/core/codeconnect/mapping";
import type { CodeModel, CodePropModel, FigmaComponentContext, FigmaDescendant, FigmaProp } from "../../src/core/codeconnect/types";
import { FIXTURES } from "./helpers";

const read = (rel: string) => fs.readFileSync(path.join(FIXTURES, rel), "utf8");
const fixtureContext = (name: string): FigmaComponentContext => JSON.parse(read(`figma-contexts/${name}.json`));

const OPTS: MappingOptions = { omitDefaultValues: true, nestedInstances: "connected", overrides: [] };

function ctx(properties: FigmaProp[], descendants: FigmaDescendant[] = []): FigmaComponentContext {
	return {
		fileKey: "AbCdEfGhIjKlMnOpQrStUv",
		nodeId: "1:1",
		type: "COMPONENT_SET",
		name: "Thing",
		key: "k",
		remote: false,
		publishStatus: "CURRENT",
		properties,
		variantCount: 2,
		descendants,
		descendantsTruncated: false,
		layerNames: [],
		resolvedFrom: "set",
		source: "bridge",
	};
}
const variant = (base: string, options: string[], defaultValue = options[0]): FigmaProp => ({ name: base, base, type: "VARIANT", options, defaultValue });
const boolean = (base: string, extra: Partial<FigmaProp> = {}): FigmaProp => ({ name: `${base}#1:1`, base, type: "BOOLEAN", defaultValue: false, ...extra });
const text = (base: string): FigmaProp => ({ name: `${base}#1:2`, base, type: "TEXT", defaultValue: "x" });
const swap = (base: string, extra: Partial<FigmaProp> = {}): FigmaProp => ({ name: `${base}#1:3`, base, type: "INSTANCE_SWAP", defaultValue: "9:9", ...extra });
const slot = (base: string, extra: Partial<FigmaProp> = {}): FigmaProp => ({ name: `${base}#1:4`, base, type: "SLOT", defaultValue: "", ...extra });

function code(props: CodePropModel[], extra: Partial<CodeModel> = {}): CodeModel {
	return {
		framework: "react",
		componentName: "Thing",
		exportKind: "named",
		acceptsChildren: false,
		props,
		slots: [],
		nativeProps: [],
		confidence: "high",
		...extra,
	};
}
const enumProp = (name: string, values: string[], def?: string): CodePropModel => ({ name, kind: "enum", values, typeText: values.map((v) => `'${v}'`).join(" | "), ...(def !== undefined ? { default: def } : {}) });
const boolProp = (name: string): CodePropModel => ({ name, kind: "boolean", typeText: "boolean" });
const strProp = (name: string): CodePropModel => ({ name, kind: "string", typeText: "string" });
const nodeProp = (name: string): CodePropModel => ({ name, kind: "node", typeText: "ReactNode" });

const find = <K extends Binding["kind"]>(bindings: Binding[], kind: K, base?: string) =>
	bindings.find((b) => b.kind === kind && (base === undefined || ("figma" in b && b.figma.base === base))) as Extract<Binding, { kind: K }> | undefined;

const buttonModel = () => reactCodeModel(read("repo-react/src/components/Button.tsx"), { figmaName: "Button", path: "src/components/Button.tsx" });

describe("VARIANT", () => {
	it("a value the code declares under the option's own name wins over a synonym (live: Altitude Badge Info → info, not neutral)", () => {
		const f = ctx([variant("Variant", ["Neutral", "Info", "Danger"], "Neutral")]);
		const c = code([enumProp("variant", ["neutral", "info", "success", "warning", "danger"])]);
		const b = find(planMapping(f, c, OPTS).bindings, "enum", "Variant");
		expect(b?.values).toEqual([
			{ figma: "Neutral", code: "neutral", how: "exact" },
			{ figma: "Info", code: "info", how: "exact" },
			{ figma: "Danger", code: "danger", how: "exact" },
		]);
		// With no 'info' in the code, the synonym group still applies.
		const noInfo = find(planMapping(f, code([enumProp("variant", ["neutral", "danger"])]), OPTS).bindings, "enum", "Variant");
		expect(noInfo?.values[1]).toEqual({ figma: "Info", code: "neutral", how: "synonym" });
	});

	it("Size Small/Medium/Large ↔ sm/md/lg; Medium omitted as default; omitDefaultValues:false keeps it; exhaustive map with unmatched → undefined + warning", () => {
		const f = ctx([variant("Size", ["Small", "Medium", "Large", "Huge"], "Medium")]);
		const c = code([enumProp("size", ["sm", "md", "lg"], "md")]);
		const plan = planMapping(f, c, OPTS);
		const b = find(plan.bindings, "enum", "Size");
		expect(b?.codeProp).toBe("size");
		expect(b?.how).toBe("same-name");
		expect(b?.values).toEqual([
			{ figma: "Small", code: "sm", how: "synonym" },
			{ figma: "Medium", code: undefined, how: "default-omitted" },
			{ figma: "Large", code: "lg", how: "synonym" },
			{ figma: "Huge", code: undefined, how: "unmatched" },
		]);
		expect(plan.warnings).toContain("Size=Huge has no code value; the prop is left out for it");
		const keep = planMapping(f, c, { ...OPTS, omitDefaultValues: false });
		expect(find(keep.bindings, "enum", "Size")?.values[1]).toEqual({ figma: "Medium", code: "md", how: "synonym" });
	});

	it("same-values different name; Yes/No → boolean", () => {
		const f = ctx([variant("Orientation", ["Row", "Column"]), variant("Selected", ["No", "Yes"])]);
		const c = code([enumProp("direction", ["row", "column"]), boolProp("isSelected")]);
		const plan = planMapping(f, c, OPTS);
		expect(find(plan.bindings, "enum", "Orientation")).toMatchObject({ codeProp: "direction", how: "same-values" });
		expect(find(plan.bindings, "boolean", "Selected")).toMatchObject({ codeProp: "isSelected", how: "boolean-flag" });
	});

	it("State axis on a <button>-based Button: Hover/Pressed ignored, Disabled → disabled (native), Error → aria-invalid (native), Loading → loading (declared)", () => {
		const plan = planMapping(fixtureContext("button"), buttonModel(), OPTS);
		const flags = find(plan.bindings, "flags", "State");
		expect(flags?.how).toBe("state");
		expect(flags?.flags).toEqual([
			{ figmaValue: "Disabled", codeProp: "disabled", native: true },
			{ figmaValue: "Error", codeProp: "aria-invalid", native: true },
			{ figmaValue: "Loading", codeProp: "loading" },
		]);
		expect(plan.unmatchedFigma.find((u) => u.name === "State")).toBeUndefined();
	});

	it("State axis on a component with no native element and no invalid prop: Error listed as an unmatched value, nothing emitted", () => {
		const f = ctx([variant("State", ["Default", "Hover", "Error"])]);
		const plan = planMapping(f, code([enumProp("tone", ["a", "b"])]), OPTS);
		expect(plan.bindings.filter((b) => b.kind !== "omitted")).toEqual([]);
		expect(plan.unmatchedFigma).toEqual([{ name: "State", type: "VARIANT", reason: "no code prop for State=Error" }]);
		expect(plan.warnings).toContain("State=Error has no code prop; nothing is emitted for it");
		const interactionOnly = planMapping(ctx([variant("State", ["Default", "Hover", "Pressed"])]), code([]), OPTS);
		expect(interactionOnly.bindings).toEqual([expect.objectContaining({ kind: "omitted", reason: "interaction states only" })]);
	});

	it("state-like axes that are really enums bind to the enum: Status ↔ status, Validation State ↔ validationState, same values ↔ variant", () => {
		const status = planMapping(ctx([variant("Status", ["Success", "Warning", "Error"])]), code([enumProp("status", ["success", "warning", "error"])]), OPTS);
		expect(find(status.bindings, "enum", "Status")).toMatchObject({ codeProp: "status", how: "same-name" });
		expect(find(status.bindings, "enum", "Status")?.values.map((v) => v.code)).toEqual(["success", "warning", "error"]);
		expect(status.unmatchedFigma).toEqual([]);
		expect(status.unmatchedCode).toEqual([]);
		expect(status.warnings).toEqual([]);

		const validation = planMapping(ctx([variant("Validation State", ["None", "Valid", "Invalid"])]), code([enumProp("validationState", ["none", "valid", "invalid"])]), OPTS);
		expect(find(validation.bindings, "enum", "Validation State")).toMatchObject({ codeProp: "validationState" });

		const byValues = planMapping(ctx([variant("Status", ["Info", "Success", "Danger"])]), code([enumProp("variant", ["info", "success", "danger"])]), OPTS);
		expect(find(byValues.bindings, "enum", "Status")).toMatchObject({ codeProp: "variant", how: "same-values" });

		// A stray boolean covering one value doesn't hide the enum that covers all of them.
		const mixed = planMapping(ctx([variant("Status", ["Success", "Warning", "Error"])]), code([enumProp("status", ["success", "warning", "error"]), boolProp("error")]), OPTS);
		expect(find(mixed.bindings, "enum", "Status")).toMatchObject({ codeProp: "status" });
		expect(find(mixed.bindings, "flags", "Status")).toBeUndefined();

		// Interaction states on such an axis keep the default, quietly.
		const withHover = planMapping(ctx([variant("Status", ["Default", "Hover", "Error"])]), code([enumProp("status", ["default", "error"], "default")]), OPTS);
		const vals = find(withHover.bindings, "enum", "Status")?.values;
		expect(vals?.find((v) => v.figma === "Hover")).toEqual({ figma: "Hover", code: undefined, how: "default-omitted" });
		expect(withHover.warnings.filter((w) => w.includes("Hover"))).toEqual([]);

		// Boolean state flags still win when no enum fits (the button fixture above), and an enum named
		// like the axis that covers none of its values isn't bound.
		const none = planMapping(ctx([variant("State", ["Default", "Error"])]), code([enumProp("state", ["a", "b"])]), OPTS);
		expect(find(none.bindings, "enum", "State")).toBeUndefined();
	});

	it('base+flags; single-option / "Property 1" / breakpoint axes omitted', () => {
		const f = ctx([
			variant("Shape", ["Label", "Dot"]),
			variant("Only", ["One"]),
			variant("Property 1", ["A", "B"]),
			variant("Breakpoint", ["Mobile", "Desktop"]),
			variant("Value", ["0", "50", "100"]),
		]);
		const plan = planMapping(f, code([boolProp("isDot")]), OPTS);
		expect(find(plan.bindings, "flags", "Shape")).toMatchObject({ how: "boolean-flag", flags: [{ figmaValue: "Dot", codeProp: "isDot" }] });
		const omitted = plan.bindings.filter((b) => b.kind === "omitted").map((b) => [("figma" in b ? b.figma.base : ""), (b as { reason: string }).reason]);
		expect(omitted).toEqual([
			["Only", "no design decision (one value)"],
			["Property 1", "unnamed axis 'Property 1' — rename it in Figma"],
			["Breakpoint", "viewport/sample-data axis"],
			["Value", "viewport/sample-data axis"],
		]);
	});
});

describe("BOOLEAN", () => {
	it("Disabled → disabled; Show Label ↔ hideLabel inverted; Show Icon gates the Icon swap", () => {
		const f = ctx([boolean("Disabled"), boolean("Show Label"), boolean("Is Loading")]);
		const plan = planMapping(f, code([boolProp("disabled"), boolProp("hideLabel"), boolProp("isLoading")]), OPTS);
		expect(find(plan.bindings, "boolean", "Disabled")?.codeProp).toBe("disabled");
		expect(find(plan.bindings, "boolean", "Show Label")).toMatchObject({ codeProp: "hideLabel", invert: true });
		expect(find(plan.bindings, "boolean", "Is Loading")?.codeProp).toBe("isLoading");

		const button = planMapping(fixtureContext("button"), buttonModel(), OPTS);
		const icon = find(button.bindings, "instance", "Icon");
		expect(icon?.target).toEqual({ prop: "icon" });
		expect(icon?.gate?.base).toBe("Show Icon");
		expect(find(button.bindings, "omitted", "Show Icon")).toMatchObject({ how: "gate" });
		expect(button.unmatchedFigma.find((u) => u.name === "Show Icon")).toBeUndefined();
	});

	it("a content toggle with no code prop is unmatched (info)", () => {
		const plan = planMapping(fixtureContext("input"), reactCodeModel(read("repo-react/src/components/Input.tsx"), { figmaName: "Input" }), OPTS);
		expect(plan.unmatchedFigma).toContainEqual({ name: "Show Helper", type: "BOOLEAN", reason: "content toggle with no code prop" });
	});
});

describe("TEXT", () => {
	it('Label → string; → children when no label prop; Helper Text ↔ helperText; when TEXT "Label" can\'t map, `label` appears in unmatchedCode', () => {
		const withLabel = planMapping(ctx([text("Label"), text("Helper Text")]), code([strProp("label"), strProp("helperText")]), OPTS);
		expect(find(withLabel.bindings, "string", "Label")?.codeProp).toBe("label");
		expect(find(withLabel.bindings, "string", "Helper Text")?.codeProp).toBe("helperText");

		const children = planMapping(ctx([text("Label")]), code([], { acceptsChildren: true }), OPTS);
		expect(find(children.bindings, "children-text", "Label")).toBeDefined();

		const synonym = planMapping(ctx([text("Title")]), code([strProp("heading")]), OPTS);
		expect(find(synonym.bindings, "string", "Title")).toMatchObject({ codeProp: "heading", how: "synonym" });

		// "titleText" names the text of `title`; it claims title before a nested link's "text" can take it
		// through the label/text/title synonyms (found live on an Alert component).
		const suffixed = planMapping(
			ctx([text("titleText"), text("Body Text")], [
				{
					path: [],
					name: "Text Link",
					depth: 1,
					type: "INSTANCE",
					isExposedInstance: true,
					exposedProps: [{ name: "text#9:1", base: "text", type: "TEXT", defaultValue: "Learn more" }],
				} as FigmaDescendant,
			]),
			code([strProp("title"), strProp("body")]),
			OPTS,
		);
		expect(find(suffixed.bindings, "string", "titleText")).toMatchObject({ codeProp: "title", how: "string" });
		expect(find(suffixed.bindings, "string", "Body Text")).toMatchObject({ codeProp: "body", how: "string" });
		expect(suffixed.bindings.some((b) => b.kind === "string" && b.codeProp === "title" && b.figma.via)).toBe(false);

		const unmapped = planMapping(ctx([text("Caption Text")]), code([strProp("label"), strProp("placeholder")]), OPTS);
		expect(unmapped.unmatchedFigma).toContainEqual({ name: "Caption Text", type: "TEXT", reason: "no string prop for this text" });
		expect(unmapped.unmatchedCode).toEqual([
			{ name: "label", type: "string" },
			{ name: "placeholder", type: "string" },
		]);
	});
});

describe("INSTANCE_SWAP", () => {
	it('"Icon Start" ↔ startIcon; never auto-routed to children; CEM slot target', () => {
		const plan = planMapping(ctx([swap("Icon Start"), swap("Trailing Icon"), swap("Avatar")]), code([nodeProp("startIcon"), nodeProp("iconRight")], { acceptsChildren: true }), OPTS);
		expect(find(plan.bindings, "instance", "Icon Start")?.target).toEqual({ prop: "startIcon" });
		expect(find(plan.bindings, "instance", "Trailing Icon")?.target).toEqual({ prop: "iconRight" });
		expect(find(plan.bindings, "instance", "Avatar")).toBeUndefined();
		expect(plan.unmatchedFigma).toContainEqual(expect.objectContaining({ name: "Avatar", type: "INSTANCE_SWAP" }));

		const wc = cemCodeModel(JSON.parse(read("repo-wc/custom-elements.json")), { figmaName: "Acme Button" });
		const wcPlan = planMapping(fixtureContext("acme-button"), wc, OPTS);
		expect(find(wcPlan.bindings, "instance", "Icon")?.target).toEqual({ slot: "icon" });
		expect(find(wcPlan.bindings, "children-text", "Label")).toBeDefined();
		expect(find(wcPlan.bindings, "boolean", "Disabled")?.codeProp).toBe("disabled");
	});
});

describe("SLOT", () => {
	it("Content → children (found via slotContentId); named Footer → footer; two SLOTs, only one gets children", () => {
		const card = reactCodeModel(read("repo-react/src/components/Card.tsx"), { figmaName: "Card" });
		const plan = planMapping(fixtureContext("card"), card, OPTS);
		expect(find(plan.bindings, "slot", "Content")?.target).toBe("children");
		expect(find(plan.bindings, "slot", "Footer")?.target).toEqual({ prop: "footer" });
		expect(find(plan.bindings, "string", "Title")?.codeProp).toBe("title");
		expect(find(plan.bindings, "omitted", "Show Footer")).toMatchObject({ how: "gate" });

		const two = planMapping(ctx([slot("Body"), slot("Content")]), code([], { acceptsChildren: true }), OPTS);
		expect(two.bindings.filter((b) => b.kind === "slot" && b.target === "children")).toHaveLength(1);
		expect(two.unmatchedFigma).toEqual([{ name: "Content", type: "SLOT", reason: "no node prop or slot for this slot" }]);
	});
});

describe("children, exposed and nested instances", () => {
	const nestedCtx = () =>
		ctx(
			[text("Label")],
			[
				{ path: [], name: "Badge", depth: 1, type: "INSTANCE", mainComponent: { id: "2:1", name: "Badge", key: "badge", remote: false } },
				{ path: [], name: "Star", depth: 1, type: "INSTANCE", mainComponent: { id: "3:1", name: "Icon/Star", key: "star", remote: false } },
			],
		);
	const connectedNested = (main: { key: string }) => (main.key === "badge" ? { templateId: "badge" } : null);

	it("children arbitration: SLOT → nested → children-text", () => {
		const plan = planMapping(nestedCtx(), code([], { acceptsChildren: true }), { ...OPTS, connectedNested });
		expect(find(plan.bindings, "nested")).toMatchObject({ layer: "Badge", target: "children", templateId: "badge", multiple: false });
		expect(find(plan.bindings, "children-text")).toBeUndefined();
		expect(plan.unmatchedFigma).toContainEqual({ name: "Label", type: "TEXT", reason: "no string prop for this text (children are taken)" });
		expect(plan.nested).toEqual([
			{ layer: "Badge", component: "Badge", included: true, reason: "has Code Connect with the same label" },
			{ layer: "Star", component: "Icon/Star", included: false, reason: "no Code Connect for Icon/Star; connect it first so it renders here" },
		]);
	});

	it("exposed instance props bind through the layer", () => {
		const plan = planMapping(fixtureContext("input"), reactCodeModel(read("repo-react/src/components/Input.tsx"), { figmaName: "Input" }), OPTS);
		const label = plan.bindings.find((b) => b.kind === "string" && b.codeProp === "label") as Extract<Binding, { kind: "string" }>;
		expect(label.figma.via).toEqual({ layer: "Label", path: [] });
		expect(label.figma.base).toBe("Text");
		expect(find(plan.bindings, "string", "Helper Text")?.codeProp).toBe("helperText");
		// All of the Label instance's props were consumed, so it isn't also nested.
		expect(plan.bindings.find((b) => b.kind === "nested")).toBeUndefined();
		expect(find(plan.bindings, "flags", "State")?.flags).toEqual([
			{ figmaValue: "Error", codeProp: "aria-invalid", native: true },
			{ figmaValue: "Disabled", codeProp: "disabled", native: true },
		]);
	});

	it("nested connected (multiple, same label only); none / exposed modes", () => {
		const groupCode = reactCodeModel(read("code/ButtonGroup.tsx"), { figmaName: "ButtonGroup" });
		const plan = planMapping(fixtureContext("button-group"), groupCode, { ...OPTS, connectedNested: (m) => (m.setKey === "btnset" ? { templateId: "button" } : null) });
		expect(find(plan.bindings, "nested")).toMatchObject({ layer: "Button", multiple: true, templateId: "button", target: "children" });
		expect(find(plan.bindings, "enum", "Orientation")?.values[0]).toEqual({ figma: "Horizontal", code: undefined, how: "default-omitted" });
		// A different label's doc doesn't count: the callback returns null.
		const other = planMapping(fixtureContext("button-group"), groupCode, { ...OPTS, connectedNested: () => null });
		expect(find(other.bindings, "nested")).toBeUndefined();
		expect(other.nested[0]).toMatchObject({ included: false, reason: "no Code Connect for Button; connect it first so it renders here" });

		const none = planMapping(nestedCtx(), code([], { acceptsChildren: true }), { ...OPTS, nestedInstances: "none", connectedNested });
		expect(none.nested.every((n) => !n.included && n.reason === "nestedInstances: none")).toBe(true);
		const exposedOnly = planMapping(nestedCtx(), code([], { acceptsChildren: true }), { ...OPTS, nestedInstances: "exposed", connectedNested });
		expect(find(exposedOnly.bindings, "nested")).toBeUndefined();
		expect(find(exposedOnly.bindings, "children-text", "Label")).toBeDefined();
	});
});

describe("overrides and decisions", () => {
	it("omit, undeclared codeProp warning, values with omit: true; decisions", () => {
		const f = ctx([variant("Size", ["Small", "Large"]), variant("Tone", ["Info", "Danger"]), boolean("Elevated"), text("Ghost Prop")]);
		const c = code([enumProp("size", ["sm", "lg"]), enumProp("tone", ["info", "danger"]), boolProp("raised")]);
		const plan = planMapping(f, c, {
			...OPTS,
			overrides: [
				{ figmaProperty: "Tone", omit: true },
				{ figmaProperty: "Size", values: [{ figma: "Large", omit: true }] },
				{ figmaProperty: "Ghost Prop", codeProp: "phantom" },
				{ figmaProperty: "Nope", codeProp: "x" },
			],
			decisions: { pairWith: { raised: "Elevated" } },
		});
		expect(find(plan.bindings, "omitted", "Tone")).toMatchObject({ reason: "omitted by propMap", how: "override" });
		expect(find(plan.bindings, "enum", "Size")?.values).toEqual([
			{ figma: "Small", code: "sm", how: "synonym" },
			{ figma: "Large", code: undefined, how: "override" },
		]);
		expect(find(plan.bindings, "string", "Ghost Prop")).toMatchObject({ codeProp: "phantom", how: "override" });
		expect(plan.warnings).toContain("override maps to `phantom`, which Thing's props don't declare");
		expect(plan.warnings).toContain("propMap names a Figma property that doesn't exist: Nope");
		expect(find(plan.bindings, "boolean", "Elevated")).toMatchObject({ codeProp: "raised", how: "decision" });

		const omitDecision = planMapping(ctx([variant("Size", ["Small", "Large"])]), code([enumProp("size", ["sm", "lg"])]), { ...OPTS, decisions: { omit: ["size"] } });
		expect(find(omitDecision.bindings, "enum")).toBeUndefined();
		expect(omitDecision.unmatchedCode).toEqual([]);

		const valueOverride = planMapping(ctx([variant("Size", ["Small", "Large"])]), code([enumProp("size", ["sm", "lg"])]), {
			...OPTS,
			overrides: [{ figmaProperty: "Size", codeProp: "size", values: [{ figma: "Small", code: "xs" }] }],
		});
		expect(find(valueOverride.bindings, "enum")?.values).toEqual([
			{ figma: "Small", code: "xs", how: "override" },
			{ figma: "Large", code: "lg", how: "synonym" },
		]);
	});
});

describe("warnings, exclusions, skeleton", () => {
	it("duplicate base names warning; exclusion set drops className/onClick/aria-label but keeps label/helperText/placeholder", () => {
		const f = ctx([text("Label"), { name: "Label#9:9", base: "Label", type: "BOOLEAN", defaultValue: false }]);
		const c = code([
			strProp("className"),
			{ name: "onClick", kind: "other", typeText: "() => void" },
			strProp("aria-label"),
			strProp("helperText"),
			strProp("placeholder"),
			strProp("id"),
			boolProp("open"),
			strProp("title"),
		]);
		const plan = planMapping(f, c, OPTS);
		expect(plan.warnings).toContain("two Figma properties share the base name 'Label'; templates can't tell them apart — rename one");
		expect(plan.unmatchedCode.map((u) => u.name)).toEqual(["helperText", "placeholder"]);
	});

	it("code === null → skeleton", () => {
		const plan = planMapping(fixtureContext("button"), null, OPTS);
		expect(plan.status).toBe("skeleton");
		expect(plan.bindings).toEqual([]);
		expect(plan.unmatchedFigma.map((u) => u.name)).toEqual(["Variant", "Size", "State", "Show Icon", "Icon", "Label"]);
	});

	it("a binding only ever targets a declared or native prop", () => {
		const button = buttonModel();
		const plan = planMapping(fixtureContext("button"), button, OPTS);
		const bindable = new Set([...button.props.map((p) => p.name), ...button.nativeProps]);
		for (const b of plan.bindings) {
			if (b.kind === "enum" || b.kind === "boolean" || b.kind === "string") expect(bindable.has(b.codeProp)).toBe(true);
			if (b.kind === "flags") for (const x of b.flags) expect(bindable.has(x.codeProp)).toBe(true);
			if ((b.kind === "instance" || b.kind === "slot") && typeof b.target === "object" && "prop" in b.target) expect(bindable.has(b.target.prop)).toBe(true);
		}
		expect(mappingReport(plan).map((m) => [m.figmaProperty, m.how, m.codeProp ?? null])).toEqual([
			["Variant", "same-name", "variant"],
			["Size", "same-name", "size"],
			["State", "native", "disabled, aria-invalid, loading"],
			["Icon", "instance-prop", "icon"],
			["Label", "children", "children"],
			["Show Icon", "gate", null],
		]);
	});
});
