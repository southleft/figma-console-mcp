/**
 * figma_set_fills / figma_set_strokes honour per-paint opacity (issue #208).
 *
 * Two causes, both covered:
 * 1. Hex path (figma-desktop-bridge/code.js): hexToFigmaRGB always returns an alpha
 *    (1 for #RRGGBB), so `fill.opacity` was never read. paintOpacity() multiplies them.
 * 2. Variable path (both code.js and CSS_PAINT_BODY): Figma stores opacity 1 for a paint
 *    with a bound color variable, whatever the assigned paint carried (measured in
 *    Figma Desktop, 2026-12-16: setBoundVariableForPaint returns opacity 0.5,
 *    node.fills = [paint] reads back 1; re-assigning a copy with 0.5 reads back 0.5 and
 *    keeps the binding). The mock node below reproduces that.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { CSS_PAINT_BODY } from "../src/core/write-tools";

const src = readFileSync(join(__dirname, "..", "figma-desktop-bridge", "code.js"), "utf8");
const slice = (from: string, to: string) => src.slice(src.indexOf(from), src.indexOf(to));
const helpers = slice("function paintOpacity(", "// Build the ordered list of font-style names");
const hexSrc = slice("function hexToFigmaRGB(", "// Build the ordered list of font-style names");
const { paintOpacity, reapplyPaintOpacity, hexToFigmaRGB } = new Function(
	`${hexSrc}\n${helpers}\nreturn { paintOpacity, reapplyPaintOpacity, hexToFigmaRGB };`,
)();

/** A node whose paint setter drops opacity to 1 on the first assignment of a bound paint. */
function figmaLikeNode(prop: "fills" | "strokes") {
	let stored: any[] = [];
	const node: any = { id: "1:1", name: "Box", type: "RECTANGLE", strokeWeight: 1 };
	Object.defineProperty(node, prop, {
		get: () => stored,
		set: (paints: any[]) => {
			stored = paints.map((p) => {
				const copy = { ...p };
				// Figma resets opacity when the paint's bound color is newly attached.
				if (p.boundVariables?.color && !p.__stored) copy.opacity = 1;
				copy.__stored = true;
				return copy;
			});
		},
		enumerable: true,
	});
	return node;
}

describe("paint opacity (#208), hex path in code.js", () => {
	it("honours opacity for a 6-digit hex (was always 1)", () => {
		expect(paintOpacity(hexToFigmaRGB("#FF0000").a, 0.5)).toBe(0.5);
	});
	it("keeps a hex alpha when no opacity is given", () => {
		expect(paintOpacity(hexToFigmaRGB("#FF000080").a, undefined)).toBeCloseTo(128 / 255);
	});
	it("multiplies hex alpha and opacity", () => {
		expect(paintOpacity(hexToFigmaRGB("#FF000080").a, 0.5)).toBeCloseTo((128 / 255) * 0.5);
	});
	it("defaults to 1 and clamps out-of-range opacity", () => {
		expect(paintOpacity(1, undefined)).toBe(1);
		expect(paintOpacity(1, 2)).toBe(1);
		expect(paintOpacity(1, -1)).toBe(0);
	});
	it("re-applies opacity that Figma dropped on a bound paint, keeping the binding", () => {
		const node = figmaLikeNode("fills");
		const requested = [{ type: "SOLID", color: { r: 1, g: 0, b: 0 }, opacity: 0.5, boundVariables: { color: { type: "VARIABLE_ALIAS", id: "V:1" } } }];
		node.fills = requested;
		expect(node.fills[0].opacity).toBe(1); // what Figma does
		reapplyPaintOpacity(node, "fills", requested);
		expect(node.fills[0].opacity).toBe(0.5);
		expect(node.fills[0].boundVariables.color.id).toBe("V:1");
	});
	it("leaves paints alone when the read-back already matches", () => {
		const node = figmaLikeNode("strokes");
		const requested = [{ type: "SOLID", color: { r: 0, g: 0, b: 0 }, opacity: 0.3 }];
		node.strokes = requested;
		const before = node.strokes;
		reapplyPaintOpacity(node, "strokes", requested);
		expect(node.strokes).toBe(before);
	});
});

describe("paint opacity (#208), CSS colour path (CSS_PAINT_BODY)", () => {
	const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
	function figma(node: any) {
		return {
			getNodeByIdAsync: async () => node,
			root: { documentColorProfile: "SRGB" },
			util: {
				// figma.util.solidPaint: color alpha becomes the paint opacity.
				solidPaint: (css: string) => ({ type: "SOLID", color: { r: 1, g: 0, b: 0 }, opacity: /\/\s*50%/.test(css) ? 0.5 : 1 }),
			},
			variables: {
				getVariableByIdAsync: async (id: string) => ({ id }),
				setBoundVariableForPaint: (p: any, _f: string, v: any) => ({ ...p, boundVariables: { color: { type: "VARIABLE_ALIAS", id: v.id } } }),
			},
		};
	}
	const run = (node: any, P: unknown) => new AsyncFunction("figma", "P", CSS_PAINT_BODY)(figma(node), P);

	it("keeps opacity on a variable-bound fill", async () => {
		const node = figmaLikeNode("fills");
		await run(node, { nodeId: "1:1", target: "fills", paints: [{ type: "SOLID", color: "oklch(60% 0.2 30)", opacity: 0.5, variableId: "V:1" }] });
		expect(node.fills[0].opacity).toBe(0.5);
		expect(node.fills[0].boundVariables.color.id).toBe("V:1");
	});
	it("multiplies a CSS colour's alpha with opacity (was: opacity ignored)", async () => {
		const node = figmaLikeNode("fills");
		await run(node, { nodeId: "1:1", target: "fills", paints: [{ type: "SOLID", color: "oklch(60% 0.2 30 / 50%)", opacity: 0.5 }] });
		expect(node.fills[0].opacity).toBe(0.25);
	});
	it("defaults to the colour's own alpha", async () => {
		const node = figmaLikeNode("strokes");
		await run(node, { nodeId: "1:1", target: "strokes", paints: [{ type: "SOLID", color: "oklch(60% 0.2 30)" }] });
		expect(node.strokes[0].opacity).toBe(1);
	});
});
