/**
 * figma_audit_adherence: style-override must mean "someone restyled a layer".
 *
 * The audit used to report any instance whose `overrides` list mentioned a
 * style field. Figma lists those fields for differences the SYSTEM made too:
 *   (a) a wrapper component whose nested instance is set to another variant
 *       (a Chip whose nested .Chip is Selected=true), and
 *   (b) a swapped nested icon that keeps the colour its parent component gives
 *       its icon.
 * In a side-by-side test an agent removed a correct plus icon and a pressed
 * state to clear two such notes.
 *
 * These run the real plugin-side audit script (buildAuditCode) against an
 * in-memory document whose instance ids behave like Figma's.
 */
import { buildAuditCode } from "../src/core/adherence/audit-code";
import { type N, alias, bound, byName, fakeFigma, instantiate, mk, raw, runPluginScript, swap } from "./helpers/figma-doc";

const V = {
	text: "VariableID:1:1",
	textOnSelected: "VariableID:1:2",
	surface: "VariableID:1:3",
	surfaceSelected: "VariableID:1:4",
	icon: "VariableID:1:5",
	danger: "VariableID:1:6",
	spaceMd: "VariableID:2:1",
	spaceLg: "VariableID:2:2",
	radius: "VariableID:2:3",
};
const variables: Record<string, string> = {
	[V.text]: "semantic/color/text/default",
	[V.textOnSelected]: "semantic/color/text/on-selected",
	[V.surface]: "semantic/color/background/default",
	[V.surfaceSelected]: "semantic/color/background/selected",
	[V.icon]: "semantic/color/icon/default",
	[V.danger]: "semantic/color/text/danger",
	[V.spaceMd]: "semantic/space/md",
	[V.spaceLg]: "semantic/space/lg",
	[V.radius]: "semantic/border/radius/control",
};
const styles: Record<string, string> = { "S:body": "typography/body/md", "S:heading": "typography/heading/sm" };

/** The library: icons, a private .Button set and its public wrapper, a private .Chip set and its wrapper. */
function library() {
	const iconMessage = mk("COMPONENT", "Icon/Message", { id: "20:1" }, [mk("VECTOR", "glyph", { id: "20:2", fills: [bound(V.icon)] })]);
	const iconPlus = mk("COMPONENT", "Icon/Plus", { id: "21:1" }, [mk("VECTOR", "glyph", { id: "21:2", fills: [bound(V.icon)] })]);

	// .Button variant: gives its icon the button's text colour (an override of the icon's own colour).
	const buttonIcon = instantiate(iconMessage, "30:3", "icon");
	byName(buttonIcon, "glyph").fills = [bound(V.text)];
	const outlined = mk(
		"COMPONENT",
		"Variant=outlined, State=default",
		{
			id: "30:1",
			fills: [bound(V.surface)],
			layoutMode: "HORIZONTAL",
			paddingLeft: 16,
			paddingRight: 16,
			paddingTop: 8,
			paddingBottom: 8,
			itemSpacing: 8,
			topLeftRadius: 8,
			topRightRadius: 8,
			bottomLeftRadius: 8,
			bottomRightRadius: 8,
			cornerRadius: 8,
			boundVariables: { paddingLeft: alias(V.spaceMd), paddingRight: alias(V.spaceMd), topLeftRadius: alias(V.radius), topRightRadius: alias(V.radius), bottomLeftRadius: alias(V.radius), bottomRightRadius: alias(V.radius) },
		},
		[buttonIcon, mk("TEXT", "label", { id: "30:4", fills: [bound(V.text)], textStyleId: "S:body", characters: "Button" })],
	);
	mk("COMPONENT_SET", ".Button", { id: "30:0" }, [outlined]);
	const buttonMain = mk("COMPONENT", "Button", { id: "40:1" }, [instantiate(outlined, "40:2", "Form")]);

	// .Chip: Selected=false / Selected=true differ in surface and label colour.
	const chipVariant = (id: string, name: string, surface: string, text: string) =>
		mk("COMPONENT", name, { id: `${id}:1`, fills: [bound(surface)], strokes: [bound(V.text)], strokeWeight: 1 }, [
			mk("TEXT", "label", { id: `${id}:2`, fills: [bound(text)], textStyleId: "S:body", characters: "Chip" }),
		]);
	const chipOff = chipVariant("60", "Tone=neutral, Selected=false, State=default", V.surface, V.text);
	const chipOn = chipVariant("61", "Tone=neutral, Selected=true, State=default", V.surfaceSelected, V.textOnSelected);
	mk("COMPONENT_SET", ".Chip", { id: "62:0" }, [chipOff, chipOn]);
	const chipMain = mk("COMPONENT", "Chip", { id: "50:1" }, [instantiate(chipOff, "50:2", "Form")]);

	const page = mk("PAGE", "Components", { id: "0:9", loadAsync: jest.fn(async () => {}) }, [iconMessage, iconPlus, outlined.parent, buttonMain, chipOff.parent, chipMain]);
	return { page, iconMessage, iconPlus, outlined, buttonMain, chipOff, chipOn, chipMain };
}

async function audit(root: N, lib: ReturnType<typeof library>) {
	const code = buildAuditCode({ nodeId: root.id, maxNodes: 5000, componentNames: [] });
	const out = await runPluginScript(code, fakeFigma({ roots: [root, lib.page], variables, styles }));
	if (!out || out.error) throw new Error(out?.error ?? "audit returned nothing");
	return out;
}
const overrideFindings = (out: any) => out.findings.filter((f: any) => f.rule === "style-override");
const screenOf = (...children: N[]) => mk("FRAME", "Screen", { id: "1:1" }, children);

describe("style-override: differences the system made are not overrides", () => {
	it("(a) a wrapper whose nested instance is set to another variant — the variant's own styling", async () => {
		const lib = library();
		const chip = instantiate(lib.chipMain, "100:1");
		const form = byName(chip, "Form");
		swap(form, lib.chipOn);
		// Figma lists the new variant's layers (and the swapped instance) as overridden.
		chip.overrides = [
			{ id: form.id, overriddenFields: ["fills", "strokes"] },
			{ id: byName(form, "label").id, overriddenFields: ["fills"] },
		];
		const out = await audit(screenOf(chip), lib);
		expect(overrideFindings(out)).toEqual([]);
		expect(out.stats.instancesWithStyleOverrides).toBe(0);
		expect(out.stats.instances).toBe(1);
	});

	it("(a) …also when the layer carries the wrapper component's version of that layer", async () => {
		const lib = library();
		// The wrapper itself gives the nested chip's label the danger colour.
		byName(lib.chipMain, "label").fills = [bound(V.danger)];
		const chip = instantiate(lib.chipMain, "100:1");
		const form = byName(chip, "Form");
		swap(form, lib.chipOn);
		byName(form, "label").fills = [bound(V.danger)]; // carried over by Figma on the swap
		chip.overrides = [{ id: byName(form, "label").id, overriddenFields: ["fills"] }];
		expect(overrideFindings(await audit(screenOf(chip), lib))).toEqual([]);
	});

	it("(b) a swapped icon that keeps the colour its parent component gives its icon", async () => {
		const lib = library();
		const button = instantiate(lib.buttonMain, "100:1");
		const icon = byName(button, "icon");
		swap(icon, lib.iconPlus);
		const glyph = byName(icon, "glyph");
		expect(glyph.id).toBe("I100:1;40:2;30:3;21:2"); // a layer the Button main never had
		glyph.fills = [bound(V.text)]; // the .Button variant's icon colour, carried onto the new icon
		button.overrides = [
			{ id: icon.id, overriddenFields: ["name"] },
			{ id: glyph.id, overriddenFields: ["fills"] },
		];
		const out = await audit(screenOf(button), lib);
		expect(overrideFindings(out)).toEqual([]);
		expect(out.stats.instancesWithStyleOverrides).toBe(0);
	});

	it("the same variable in another theme mode (different resolved colour and opacity)", async () => {
		const lib = library();
		const button = instantiate(lib.buttonMain, "100:1");
		const label = byName(button, "label");
		label.fills = [bound(V.text, "#FFFFFF", 0.6)]; // dark mode resolves it differently
		button.overrides = [{ id: label.id, overriddenFields: ["fills"] }];
		expect(overrideFindings(await audit(screenOf(button), lib))).toEqual([]);
	});

	it("content-only overrides (text, visibility)", async () => {
		const lib = library();
		const button = instantiate(lib.buttonMain, "100:1");
		button.overrides = [{ id: byName(button, "label").id, overriddenFields: ["characters", "visible"] }];
		expect(overrideFindings(await audit(screenOf(button), lib))).toEqual([]);
	});
});

describe("style-override: real restyles are reported, and the layer is named", () => {
	it("a label re-bound to another variable", async () => {
		const lib = library();
		const button = instantiate(lib.buttonMain, "100:1");
		const label = byName(button, "label");
		label.fills = [bound(V.danger)];
		button.overrides = [{ id: label.id, overriddenFields: ["fills"] }];
		const out = await audit(screenOf(button), lib);
		const [f] = overrideFindings(out);
		expect(f).toMatchObject({ nodeId: "100:1", severity: "info", overriddenLayers: 1 });
		expect(f.layers).toEqual([
			{ nodeId: label.id, name: "label", type: "TEXT", path: "Form > label", changes: ["fill: semantic/color/text/default → semantic/color/text/danger"] },
		]);
		expect(f.message).toBe(
			'"label" inside this Button has styling that differs from the component (fill: semantic/color/text/default → semantic/color/text/danger). Check it uses tokens, or use a variant instead.',
		);
		expect(out.stats.instancesWithStyleOverrides).toBe(1);
	});

	it("a raw colour shows as a raw colour", async () => {
		const lib = library();
		const button = instantiate(lib.buttonMain, "100:1");
		const label = byName(button, "label");
		label.fills = [raw("#FF0000")];
		button.overrides = [{ id: label.id, overriddenFields: ["fills"] }];
		expect(overrideFindings(await audit(screenOf(button), lib))[0].layers[0].changes).toEqual(["fill: semantic/color/text/default → #FF0000"]);
	});

	it("a swapped icon that was ALSO recoloured (matches neither its own component nor the parent's version)", async () => {
		const lib = library();
		const button = instantiate(lib.buttonMain, "100:1");
		const icon = byName(button, "icon");
		swap(icon, lib.iconPlus);
		const glyph = byName(icon, "glyph");
		glyph.fills = [bound(V.danger)];
		button.overrides = [{ id: glyph.id, overriddenFields: ["fills"] }];
		const [f] = overrideFindings(await audit(screenOf(button), lib));
		expect(f.layers).toEqual([
			{ nodeId: glyph.id, name: "glyph", type: "VECTOR", path: "Form > icon > glyph", changes: ["fill: semantic/color/icon/default → semantic/color/text/danger"] },
		]);
	});

	it("a swapped variant whose surface was then restyled", async () => {
		const lib = library();
		const chip = instantiate(lib.chipMain, "100:1");
		const form = byName(chip, "Form");
		swap(form, lib.chipOn);
		form.fills = [bound(V.danger)];
		chip.overrides = [{ id: form.id, overriddenFields: ["fills", "strokes"] }];
		const [f] = overrideFindings(await audit(screenOf(chip), lib));
		expect(f.layers[0]).toMatchObject({ name: "Form", type: "INSTANCE", changes: ["fill: semantic/color/background/selected → semantic/color/text/danger"] });
	});

	it("a text style change", async () => {
		const lib = library();
		const button = instantiate(lib.buttonMain, "100:1");
		const label = byName(button, "label");
		label.textStyleId = "S:heading";
		button.overrides = [{ id: label.id, overriddenFields: ["textStyleId", "fontSize", "fontName"] }];
		expect(overrideFindings(await audit(screenOf(button), lib))[0].layers[0].changes).toEqual(["text style: typography/body/md → typography/heading/sm"]);
	});

	it("a detached text style (raw font size) and a spacing change on a nested instance", async () => {
		const lib = library();
		const button = instantiate(lib.buttonMain, "100:1");
		const label = byName(button, "label");
		label.textStyleId = "";
		label.fontName = { family: "Inter", style: "Bold" };
		label.fontSize = 18;
		const form = byName(button, "Form");
		form.paddingLeft = 24;
		form.boundVariables = { ...form.boundVariables, paddingLeft: alias(V.spaceLg) };
		button.overrides = [
			{ id: label.id, overriddenFields: ["fontSize"] },
			{ id: form.id, overriddenFields: ["paddingLeft"] },
		];
		const [f] = overrideFindings(await audit(screenOf(button), lib));
		expect(f.overriddenLayers).toBe(2);
		expect(f.layers.map((l: any) => `${l.name}: ${l.changes.join("; ")}`)).toEqual([
			"label: text style: typography/body/md → Inter, Bold, 18px",
			"Form: spacing: semantic/space/md, semantic/space/md, 8, 8, 8 → semantic/space/lg, semantic/space/md, 8, 8, 8",
		]);
		expect(f.message).toBe(
			'2 layers inside this Button have styling that differs from the component: "label" (text style), "Form" (spacing). Check they use tokens, or use a variant instead.',
		);
	});

	it("the instance's own fill", async () => {
		const lib = library();
		const chip = instantiate(lib.chipOff, "100:1");
		chip.fills = [bound(V.danger)];
		chip.overrides = [{ id: chip.id, overriddenFields: ["fills"] }];
		const [f] = overrideFindings(await audit(screenOf(chip), lib));
		expect(f.layers[0]).toMatchObject({ nodeId: "100:1", name: "(the instance itself)", path: "" });
		expect(f.message).toMatch(/^This \.Chip's own styling differs from the component \(fill: semantic\/color\/background\/default → semantic\/color\/text\/danger\)\./);
	});

	it("counts an override it can't compare instead of reporting or hiding it", async () => {
		const lib = library();
		const button = instantiate(lib.buttonMain, "100:1");
		button.overrides = [{ id: "I100:1;40:2;77:7", overriddenFields: ["fills"] }]; // a layer that isn't there
		const out = await audit(screenOf(button), lib);
		expect(overrideFindings(out)).toEqual([]);
		expect(out.stats.styleOverridesUnverified).toBe(1);
	});

	it("loads the page a main component lives on before reading its layers", async () => {
		const lib = library();
		const button = instantiate(lib.buttonMain, "100:1");
		const label = byName(button, "label");
		label.fills = [bound(V.danger)];
		button.overrides = [{ id: label.id, overriddenFields: ["fills"] }];
		await audit(screenOf(button), lib);
		expect(lib.page.loadAsync).toHaveBeenCalledTimes(1);
	});
});
