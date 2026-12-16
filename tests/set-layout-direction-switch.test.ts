/**
 * figma_set_layout: switching HORIZONTAL <-> VERTICAL keeps width/height sizing (issue #212).
 *
 * Runs the real SET_LAYOUT_BODY against mock nodes. The mock reproduces what the
 * Plugin API was measured to do in a live file (Figma Desktop, 2026-12-16): sizing is
 * stored per primary/counter axis, so changing layoutMode between the two stack
 * directions swaps Hug/Fixed/Fill between width and height, on the frame and on
 * each in-flow child (a FILL-width child of a column became FILL-height in a row).
 */
import { SET_LAYOUT_BODY } from "../src/core/layout-tools";

type Mode = "FIXED" | "HUG" | "FILL";
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

/** A node whose sizing lives on the primary/counter axes of `axisOf()`'s direction. */
function sized(name: string, width: number, height: number, axisOf: () => string, h: Mode, v: Mode, extra: Record<string, unknown> = {}) {
	const s: { primary: Mode; counter: Mode } = { primary: "FIXED", counter: "FIXED" };
	const node: any = {
		id: name, name, width, height, ...extra,
		get layoutSizingHorizontal() { return axisOf() === "HORIZONTAL" ? s.primary : s.counter; },
		set layoutSizingHorizontal(m: Mode) { if (axisOf() === "HORIZONTAL") s.primary = m; else s.counter = m; },
		get layoutSizingVertical() { return axisOf() === "HORIZONTAL" ? s.counter : s.primary; },
		set layoutSizingVertical(m: Mode) { if (axisOf() === "HORIZONTAL") s.counter = m; else s.primary = m; },
		resize(w: number, hh: number) {
			if (w !== this.width) this.layoutSizingHorizontal = "FIXED";
			if (hh !== this.height) this.layoutSizingVertical = "FIXED";
			this.width = w; this.height = hh;
		},
	};
	node.layoutSizingHorizontal = h;
	node.layoutSizingVertical = v;
	return node;
}

function column() {
	let mode = "VERTICAL";
	const frame = sized("frame", 320, 168, () => mode, "FIXED", "HUG", { type: "FRAME", children: [] as any[] });
	Object.defineProperty(frame, "layoutMode", { get: () => mode, set: (m: string) => { mode = m; }, enumerable: true });
	const fillChild = sized("fill", 288, 40, () => mode, "FILL", "FIXED", { parent: frame });
	const fixedChild = sized("fixed", 80, 40, () => mode, "FIXED", "FIXED", { parent: frame });
	const absolute = sized("badge", 12, 12, () => mode, "FIXED", "FIXED", { parent: frame, layoutPositioning: "ABSOLUTE" });
	frame.children.push(fillChild, fixedChild, absolute);
	return { frame, fillChild, fixedChild, absolute };
}

const run = (frame: any, P: Record<string, unknown>) =>
	new AsyncFunction("figma", "P", SET_LAYOUT_BODY)({ getNodeByIdAsync: async () => frame }, { nodeId: frame.id, ...P });

describe("figma_set_layout direction switch (#212)", () => {
	it("the mock swaps sizing like Figma does when nothing restores it", () => {
		const { frame, fillChild } = column();
		frame.layoutMode = "HORIZONTAL";
		expect([frame.layoutSizingHorizontal, frame.layoutSizingVertical]).toEqual(["HUG", "FIXED"]);
		expect(fillChild.layoutSizingVertical).toBe("FILL");
	});

	it("keeps the frame's Fixed width / Hug height and the child's Fill width, VERTICAL -> HORIZONTAL", async () => {
		const { frame, fillChild, fixedChild } = column();
		const out = await run(frame, { mode: "HORIZONTAL" });
		expect(out.mode).toBe("HORIZONTAL");
		expect([out.horizontalSizing, out.verticalSizing]).toEqual(["FIXED", "HUG"]);
		expect(frame.width).toBe(320);
		expect([fillChild.layoutSizingHorizontal, fillChild.layoutSizingVertical]).toEqual(["FILL", "FIXED"]);
		expect(fillChild.height).toBe(40);
		expect([fixedChild.layoutSizingHorizontal, fixedChild.layoutSizingVertical]).toEqual(["FIXED", "FIXED"]);
		expect(out.notes.join(" ")).toMatch(/Kept width and height sizing/);
	});

	it("round-trips back to VERTICAL unchanged", async () => {
		const { frame, fillChild } = column();
		await run(frame, { mode: "HORIZONTAL" });
		await run(frame, { mode: "VERTICAL" });
		expect([frame.layoutSizingHorizontal, frame.layoutSizingVertical, frame.width]).toEqual(["FIXED", "HUG", 320]);
		expect([fillChild.layoutSizingHorizontal, fillChild.layoutSizingVertical]).toEqual(["FILL", "FIXED"]);
	});

	it("lets sizing passed in the same call win", async () => {
		const { frame } = column();
		const out = await run(frame, { mode: "HORIZONTAL", horizontalSizing: "HUG" });
		expect([out.horizontalSizing, out.verticalSizing]).toEqual(["HUG", "HUG"]);
	});

	it("leaves absolutely positioned children alone", async () => {
		const { frame, absolute } = column();
		const spy = jest.spyOn(absolute, "resize");
		await run(frame, { mode: "HORIZONTAL" });
		expect(spy).not.toHaveBeenCalled();
	});

	it("does nothing extra when the direction doesn't change", async () => {
		const { frame } = column();
		const out = await run(frame, { mode: "VERTICAL" });
		expect(out.notes).toBeUndefined();
	});
});
