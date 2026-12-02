/**
 * RESIZE_NODE sizing guard (issue #200).
 *
 * Runs the real resizeNodeSizingAware() from figma-desktop-bridge/code.js (sliced
 * out by its markers, not ported) against mock nodes. The mock reproduces what the
 * Plugin API was measured to do in a live file (Figma Desktop, 2026-12-02):
 * - resize(w, h) switches every axis whose size changes to FIXED, then applies it.
 * - resizeWithoutConstraints(w, h) keeps the sizing mode and ignores the new size
 *   on a HUG or FILL axis; on a FIXED axis it applies it.
 * - layoutSizingHorizontal/Vertical exist on every node; outside auto layout
 *   they read FIXED.
 */
import { readFileSync } from "fs";
import { join } from "path";

const src = readFileSync(join(__dirname, "..", "figma-desktop-bridge", "code.js"), "utf8");
const start = src.indexOf("function resizeNodeSizingAware(node, msg) {");
const end = src.indexOf("// RESIZE_NODE, sizing-aware: end");
const fnSrc = src.slice(start, end);
const resizeNodeSizingAware = new Function(`${fnSrc}\nreturn resizeNodeSizingAware;`)();

type Mode = "FIXED" | "HUG" | "FILL";

function mockNode(width: number, height: number, h: Mode = "FIXED", v: Mode = "FIXED") {
	const node: any = {
		id: "1:1",
		name: "Node",
		width,
		height,
		layoutSizingHorizontal: h,
		layoutSizingVertical: v,
		resize(w: number, hh: number) {
			if (w !== this.width && "layoutSizingHorizontal" in this) this.layoutSizingHorizontal = "FIXED";
			if (hh !== this.height && "layoutSizingVertical" in this) this.layoutSizingVertical = "FIXED";
			this.width = w;
			this.height = hh;
		},
		resizeWithoutConstraints(w: number, hh: number) {
			if ((this.layoutSizingHorizontal ?? "FIXED") === "FIXED") this.width = w;
			if ((this.layoutSizingVertical ?? "FIXED") === "FIXED") this.height = hh;
		},
	};
	jest.spyOn(node, "resize");
	jest.spyOn(node, "resizeWithoutConstraints");
	return node;
}

const run = (node: any, msg: Record<string, unknown>) =>
	resizeNodeSizingAware(node, { withConstraints: true, allowSizingChange: false, ...msg });

describe("RESIZE_NODE sizing guard", () => {
	it("found the function in code.js", () => {
		expect(start).toBeGreaterThan(0);
		expect(end).toBeGreaterThan(start);
	});

	it.each([
		["HUG", "Width is Hug (it follows its content)"],
		["FILL", "Width is Fill (it stretches with its parent)"],
	] as const)("refuses to resize a %s width and changes nothing", (mode, text) => {
		const node = mockNode(65, 38, mode, "FIXED");
		const r = run(node, { width: 240, height: 38 });
		expect(r.error).toContain(text);
		expect(r.error).toContain("Resizing it to 240px would switch it to Fixed (now 65px)");
		expect(r.error).toContain("allowSizingChange: true");
		expect(node.resize).not.toHaveBeenCalled();
		expect(node.resizeWithoutConstraints).not.toHaveBeenCalled();
		expect(node.layoutSizingHorizontal).toBe(mode);
		expect(node.width).toBe(65);
	});

	it("refuses with withConstraints:false too (the silent no-op case)", () => {
		const node = mockNode(65, 38, "HUG", "HUG");
		const r = run(node, { width: 240, height: 38, withConstraints: false });
		expect(r.error).toContain("Width is Hug");
		expect(node.resizeWithoutConstraints).not.toHaveBeenCalled();
	});

	it("names both axes when both would change", () => {
		const node = mockNode(65, 38, "HUG", "FILL");
		const r = run(node, { width: 240, height: 80 });
		expect(r.error).toContain("Width is Hug");
		expect(r.error).toContain("Height is Fill");
		expect(r.error).toContain("pass the current width and height unchanged");
	});

	it("resizes a FIXED axis next to a HUG axis whose size is unchanged", () => {
		const node = mockNode(200, 38, "FIXED", "HUG");
		const r = run(node, { width: 300, height: 38 });
		expect(r.error).toBeUndefined();
		expect(r.node).toMatchObject({ width: 300, height: 38, horizontalSizing: "FIXED", verticalSizing: "HUG" });
		expect(r.sizingChanged).toEqual([]);
	});

	it("ignores sub-pixel differences on a HUG axis", () => {
		const node = mockNode(65.004, 38, "HUG", "FIXED");
		const r = run(node, { width: 65, height: 50 });
		expect(r.error).toBeUndefined();
		expect(node.resize).toHaveBeenCalledWith(65.004, 50);
		expect(node.layoutSizingHorizontal).toBe("HUG");
	});

	it.each([true, false])(
		"with allowSizingChange, switches to FIXED and applies the size (withConstraints: %s)",
		(withConstraints) => {
			const node = mockNode(400, 36, "FILL", "FIXED");
			const r = run(node, { width: 120, height: 36, withConstraints, allowSizingChange: true });
			expect(r.error).toBeUndefined();
			expect(r.node).toMatchObject({ width: 120, horizontalSizing: "FIXED" });
			expect(r.sizingChanged).toEqual([{ axis: "width", from: "FILL", to: "FIXED" }]);
			expect(withConstraints ? node.resize : node.resizeWithoutConstraints).toHaveBeenCalledWith(120, 36);
		},
	);

	it("resizes nodes outside auto layout as before", () => {
		const node = mockNode(100, 100);
		const r = run(node, { width: 50, height: 20 });
		expect(r.node).toMatchObject({ width: 50, height: 20, horizontalSizing: "FIXED", verticalSizing: "FIXED" });
	});

	it("handles nodes without layoutSizing properties", () => {
		const node = mockNode(100, 100);
		delete node.layoutSizingHorizontal;
		delete node.layoutSizingVertical;
		const r = run(node, { width: 50, height: 20 });
		expect(r.node).toEqual({ id: "1:1", name: "Node", width: 50, height: 20 });
	});
});
