/**
 * Runs the REAL CAPTURE_SCREENSHOT handler from figma-desktop-bridge/code.js
 * against mock nodes.
 *
 * The plugin lowers the export scale so the longest side is at most 1568 px.
 * Whether 1568 is the right number is not judged here, and it is unchanged.
 * Three things around it were wrong whatever the number:
 *  - the way to more detail (capture a child) was said only for a page below
 *    0.5x, so a capped frame got no hint: one builder took four extra
 *    captures to find it out
 *  - the advice could read "Scale capped from 0.5x to 0.50x"
 *  - a page capture returned bounds null, although the box had been computed
 */
import { readFileSync } from "fs";
import { join } from "path";

const src = readFileSync(join(__dirname, "..", "figma-desktop-bridge", "code.js"), "utf8");
const start = src.indexOf("      console.log('🌉 [Desktop Bridge] Capturing screenshot for node:', msg.nodeId);");
const end = src.indexOf("    } catch (error) {\n      var errorMsg = error && error.message ? error.message : String(error);\n      console.error('🌉 [Desktop Bridge] Screenshot capture error:'");
if (start < 0 || end < 0 || end < start) throw new Error("CAPTURE_SCREENSHOT handler markers not found in code.js");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const runCapture = new AsyncFunction("figma", "msg", "console", src.slice(start, end));

const CAP = 1568;
const HINT = /pass a child's nodeId/i;

function frame(name: string, w: number, h: number, o: any = {}): any {
	return {
		id: o.id ?? name,
		name,
		type: o.type ?? "FRAME",
		visible: o.visible ?? true,
		width: w,
		height: h,
		absoluteBoundingBox: { x: o.x ?? 0, y: o.y ?? 0, width: w, height: h },
		fills: [],
		...(o.children ? { children: o.children } : {}),
		exportAsync: async () => new Uint8Array(8),
	};
}
function page(children: any[]): any {
	return { id: "0:1", name: "Page 1", type: "PAGE", children, exportAsync: async () => new Uint8Array(8) };
}

async function capture(node: any, scale?: number) {
	let exported: any = null;
	const real = node.exportAsync;
	node.exportAsync = async (settings: any) => {
		exported = settings;
		return real(settings);
	};
	let result: any;
	const figma = {
		currentPage: node,
		getNodeByIdAsync: async () => node,
		base64Encode: () => "AAAA",
		ui: { postMessage: (m: any) => (result = m) },
	};
	await runCapture(figma, { type: "CAPTURE_SCREENSHOT", nodeId: node.type === "PAGE" ? undefined : node.id, scale, requestId: "t" }, { log() {}, error() {} });
	if (!result?.success) throw new Error(result?.error ?? "capture failed");
	// The scale reported is the scale exported
	expect(exported.constraint).toEqual({ type: "SCALE", value: result.image.scale });
	return result.image as { scale: number; bounds: any; formatAdvice: string };
}

const child = () => frame("Section", 400, 300);

describe("CAPTURE_SCREENSHOT: the cap stays", () => {
	it("lowers the scale so the longest side is 1568 px", async () => {
		const image = await capture(frame("Root", 1440, 1795, { children: [child()] }), 1);
		expect(image.scale).toBeCloseTo(CAP / 1795, 10);
		expect(image.formatAdvice).toContain("Scale capped from 1x to 0.87x (AI vision max: 1568px).");
	});

	it("leaves a node that fits alone, with nothing to say", async () => {
		const image = await capture(frame("Card", 800, 600, { children: [child()] }), 1);
		expect(image.scale).toBe(1);
		expect(image.formatAdvice).toBe("");
	});
});

describe("CAPTURE_SCREENSHOT: a capped node says how to get detail", () => {
	it("a frame taller than the cap is told to capture a child (was: pages only)", async () => {
		const image = await capture(frame("Root", 1440, 1795, { children: [child()] }), 1);
		expect(image.formatAdvice).toMatch(HINT);
	});

	it("also when more than 1x was asked for", async () => {
		const image = await capture(frame("Panel", 1306, 900, { children: [child()] }), 2);
		expect(image.scale).toBeCloseTo(CAP / 1306, 10);
		expect(image.formatAdvice).toContain("Scale capped from 2x to 1.20x");
		expect(image.formatAdvice).toMatch(HINT);
	});

	it("not for a node with nothing inside to capture", async () => {
		const leaf = await capture(frame("Wide vector", 3000, 200, { type: "VECTOR" }), 1);
		expect(leaf.formatAdvice).toContain("Scale capped from 1x to 0.52x");
		expect(leaf.formatAdvice).not.toMatch(/nodeId/);
		const empty = await capture(frame("Empty frame", 3000, 200, { children: [] }), 1);
		expect(empty.formatAdvice).not.toMatch(/nodeId/);
	});

	it("a capped page at 0.5x or more gets the hint too", async () => {
		const image = await capture(page([frame("A", 1200, 800), frame("B", 600, 800, { x: 1400 })]), 1);
		expect(image.scale).toBeCloseTo(CAP / 2000, 10);
		expect(image.formatAdvice).toContain("Scale capped from 1x to 0.78x");
		expect(image.formatAdvice).toMatch(HINT);
	});

	it("a page below 0.5x keeps its own sentence, and the hint is not said twice", async () => {
		const image = await capture(page([frame("A", 6960, 3000)]), 0.5);
		expect(image.formatAdvice).toBe(
			"Scale capped from 0.5x to 0.23x (AI vision max: 1568px). Full-page capture at 0.23x — text may be unreadable. Pass a nodeId to target a specific frame or component.",
		);
	});
});

describe("CAPTURE_SCREENSHOT: no sentence when the cap changed nothing to speak of", () => {
	it('1440 x 3137 at 0.5x: no "Scale capped from 0.5x to 0.50x", and no hint', async () => {
		const image = await capture(frame("Root", 1440, 3137, { children: [child()] }), 0.5);
		expect(image.scale).toBeCloseTo(CAP / 3137, 10); // 0.49984: still capped, by 0.03%
		expect(image.formatAdvice).toBe("");
	});

	it("says it from 1% down", async () => {
		const justUnder = await capture(frame("Root", 100, CAP / 0.992, { children: [child()] }), 1);
		expect(justUnder.formatAdvice).toBe("");
		const over = await capture(frame("Root", 100, CAP / 0.985, { children: [child()] }), 1);
		expect(over.formatAdvice).toContain("Scale capped from 1x to 0.98x");
	});
});

describe("CAPTURE_SCREENSHOT: bounds", () => {
	it("a page returns the box of its visible children (was null)", async () => {
		const image = await capture(
			page([
				frame("A", 800, 600, { x: 100, y: 200 }),
				frame("B", 400, 300, { x: 1000, y: -50 }),
				frame("Hidden", 9000, 9000, { x: -5000, y: -5000, visible: false }),
			]),
			1,
		);
		expect(image.bounds).toEqual({ x: 100, y: -50, width: 1300, height: 850 });
		// and it is the box the scale was worked out from
		expect(image.scale).toBe(1);
	});

	it("an empty page still has none", async () => {
		expect((await capture(page([]), 1)).bounds).toBeNull();
	});

	it("a frame returns its own box, as before", async () => {
		const image = await capture(frame("Card", 800, 600, { x: 40, y: 60 }), 1);
		expect(image.bounds).toEqual({ x: 40, y: 60, width: 800, height: 600 });
	});
});

describe("figma_take_screenshot uses the same handler", () => {
	it("passes the plugin's advice on (it asks for 2x, so anything over 784 px is capped)", () => {
		const local = readFileSync(join(__dirname, "..", "src", "local.ts"), "utf8");
		const from = local.indexOf('"figma_take_screenshot"');
		const bridge = local.slice(from, local.indexOf("Desktop Bridge screenshot failed, falling back to REST API", from));
		expect(bridge).toMatch(/result\.image\.formatAdvice\s*\?\s*\{\s*formatAdvice: result\.image\.formatAdvice\s*\}/);
	});
});
