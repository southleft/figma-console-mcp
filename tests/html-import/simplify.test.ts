/**
 * simplify.ts (html.md §8.1, §16 simplify.test.ts), alone and inside the frame chain.
 */
import { finishFrame } from "../../src/core/html-import/frame-spec";
import { normalizeCapture } from "../../src/core/html-import/normalize";
import { simplifyTree } from "../../src/core/html-import/simplify";
import type {
	AutoLayoutSpec,
	FrameSpecRoot,
} from "../../src/core/html-import/types";
import { all, BLOCK, ctxFor, find, mustFind, RawBuilder } from "./raw-builder";

const idOf = (i: number) => `f0:n${i}`;

function run(b: RawBuilder, simplify: "none" | "safe" | "aggressive") {
	const frame = normalizeCapture(b.build(), ctxFor(b))
		.frames[0] as FrameSpecRoot;
	return finishFrame(frame, {
		autoLayout: "exact",
		simplify,
		maxLayers: 4000,
		rasterMaxCount: 30,
	});
}

describe("safe", () => {
	it("a single-child wrapper with the same box collapses; the better name is kept", () => {
		const b = new RawBuilder();
		const section = b.add(b.body, {
			tag: "section",
			r: [0, 0, 400, 200],
			style: BLOCK,
		});
		const inner = b.box(
			section,
			[0, 0, 400, 200],
			{},
			{ a: { cls: "container" } },
		);
		b.box(inner, [0, 0, 100, 100]);
		const done = run(b, "safe");
		expect(find(done.root, idOf(section))).toBeUndefined();
		const kept = mustFind(done.root, idOf(inner), "FRAME");
		expect(kept.name).toBe("Section");
	});

	it("a painted wrapper is kept", () => {
		const b = new RawBuilder();
		const w = b.box(b.body, [0, 0, 400, 200], { bg: "rgb(0, 0, 0)" });
		b.box(w, [0, 0, 400, 200]);
		expect(find(run(b, "safe").root, idOf(w))).toBeDefined();
	});

	it("empty frames are dropped, but a spacer holding room in a stack is kept as 'Spacer'", () => {
		const b = new RawBuilder();
		const col = b.add(b.body, { r: [0, 0, 400, 160], style: BLOCK });
		b.box(col, [0, 0, 400, 40]);
		const spacer = b.add(col, { r: [0, 40, 400, 40], style: BLOCK });
		b.box(col, [0, 80, 400, 40]);
		b.box(col, [0, 120, 400, 40]);
		const loose = b.add(b.body, {
			r: [0, 200, 10, 10],
			style: { d: "block", po: "absolute" },
		});
		const done = run(b, "safe");
		const s = mustFind(done.root, idOf(spacer), "FRAME");
		expect(s.name).toBe("Spacer");
		expect(
			(mustFind(done.root, idOf(col), "FRAME").layout as AutoLayoutSpec)
				.itemSpacing,
		).toBe(0);
		expect(find(done.root, idOf(loose))).toBeUndefined();
	});

	it("an empty frame the stack doesn't need is dropped", () => {
		const b = new RawBuilder();
		const col = b.add(b.body, { r: [0, 0, 400, 90], style: BLOCK });
		b.box(col, [0, 0, 400, 40]);
		const empty = b.add(col, { r: [0, 50, 400, 0], style: BLOCK });
		b.box(col, [0, 50, 400, 40]);
		const done = run(b, "safe");
		expect(find(done.root, idOf(empty))).toBeUndefined();
		expect(
			(mustFind(done.root, idOf(col), "FRAME").layout as AutoLayoutSpec)
				.itemSpacing,
		).toBe(10);
	});
});

describe("aggressive", () => {
	it("a non-painting wrapper absorbs a non-painting child frame; the offset becomes padding", () => {
		const b = new RawBuilder();
		const outer = b.add(b.body, { r: [0, 0, 400, 200], style: BLOCK });
		b.box(b.body, [0, 200, 400, 100]);
		const inner = b.add(outer, {
			r: [20, 20, 360, 160],
			style: { d: "flex", ai: "flex-start" },
		});
		b.box(inner, [20, 20, 100, 100]);
		b.box(inner, [130, 20, 100, 100]);
		const safe = run(b, "safe");
		expect(find(safe.root, idOf(inner))).toBeDefined();
		const aggressive = run(b, "aggressive");
		expect(find(aggressive.root, idOf(inner))).toBeUndefined();
		const f = mustFind(aggressive.root, idOf(outer), "FRAME");
		expect(f.padding).toEqual({ top: 20, right: 20, bottom: 20, left: 20 });
		expect(f.layout).toMatchObject({
			mode: "HORIZONTAL",
			itemSpacing: 10,
			padding: { top: 20, left: 20 },
		});
	});

	it("non-painting absolute containers are flattened into an absolute parent", () => {
		const b = new RawBuilder();
		const parent = b.box(b.body, [0, 0, 400, 400], {});
		b.box(parent, [0, 0, 100, 100], { po: "absolute" });
		const group = b.add(parent, {
			r: [200, 200, 100, 100],
			style: { d: "block", po: "absolute" },
		});
		const g1 = b.box(group, [200, 200, 20, 20], { po: "absolute" });
		const g2 = b.box(group, [250, 250, 20, 20], { po: "absolute" });
		const done = run(b, "aggressive");
		expect(find(done.root, idOf(group))).toBeUndefined();
		const p = mustFind(done.root, idOf(parent), "FRAME");
		expect(p.children.map((c) => c.id)).toEqual(
			expect.arrayContaining([idOf(g1), idOf(g2)]),
		);
		expect(mustFind(done.root, idOf(g2)).box).toEqual({
			x: 250,
			y: 250,
			w: 20,
			h: 20,
		});
	});
});

describe("none", () => {
	it("is 1:1 with the captured DOM", () => {
		const b = new RawBuilder();
		const w = b.add(b.body, { r: [0, 0, 400, 200], style: BLOCK });
		const x = b.add(w, { r: [0, 0, 400, 200], style: BLOCK });
		const empty = b.add(x, { r: [0, 0, 10, 10], style: BLOCK });
		const done = run(b, "none");
		for (const i of [w, x, empty])
			expect(find(done.root, idOf(i))).toBeDefined();
		expect(all(done.root)).toHaveLength(b.nodes.length);
	});
});

describe("simplifyTree (standalone)", () => {
	it("collapses wrappers and drops empties bottom-up", () => {
		const b = new RawBuilder();
		const w = b.add(b.body, { r: [0, 0, 100, 100], style: BLOCK });
		const leaf = b.box(w, [0, 0, 100, 100]);
		const empty = b.add(b.body, { r: [0, 100, 10, 10], style: BLOCK });
		const frame = normalizeCapture(b.build(), ctxFor(b))
			.frames[0] as FrameSpecRoot;
		const removed = simplifyTree(frame.root, "safe", frame.meta as never);
		expect(removed).toBeGreaterThanOrEqual(2);
		expect(find(frame.root, idOf(w))).toBeUndefined();
		expect(find(frame.root, idOf(empty))).toBeUndefined();
		expect(find(frame.root, idOf(leaf))).toBeDefined();
		expect(simplifyTree(frame.root, "none", frame.meta as never)).toBe(0);
	});
});
