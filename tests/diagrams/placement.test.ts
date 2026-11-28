import { DiagramError, WarningSink } from "../../src/core/diagrams/errors";
import { place, type BoardSurvey } from "../../src/core/diagrams/layout/placement";

function err(fn: () => unknown): DiagramError {
	try {
		fn();
	} catch (e) {
		if (e instanceof DiagramError) return e;
		throw e;
	}
	throw new Error("expected a DiagramError");
}

const size = { w: 400, h: 300 };
const viewport = { x: 0, y: 0, w: 1600, h: 1000 };
const survey = (extra: Partial<BoardSurvey> = {}): BoardSurvey => ({ viewport, items: [], truncated: false, ...extra });

describe("placement (§13.8)", () => {
	it("empty page: centered in the viewport (auto-viewport)", () => {
		expect(place(size, survey())).toEqual({ mode: "auto-viewport", origin: { x: 600, y: 350 }, movedToAvoidOverlap: false });
	});

	it("viewport area free (margin included): centered too", () => {
		const items = [{ x: 5000, y: 5000, w: 100, h: 100 }];
		expect(place(size, survey({ items }))).toMatchObject({ mode: "auto-viewport", origin: { x: 600, y: 350 } });
		// An item within the 80 px margin of the centered rect makes the spot taken.
		const near = [{ x: 1060, y: 400, w: 50, h: 50 }];
		expect(place(size, survey({ items: near })).mode).toBe("auto-right-of-content");
	});

	it("otherwise right of content, 200 px past the right edge at the content top", () => {
		const items = [
			{ x: 500, y: 300, w: 400, h: 400 },
			{ x: -200, y: 100, w: 100, h: 50 },
		];
		expect(place(size, survey({ items }))).toEqual({ mode: "auto-right-of-content", origin: { x: 1100, y: 100 }, movedToAvoidOverlap: true });
	});

	it("a truncated survey always goes right of content", () => {
		const items = [{ x: 5000, y: 5000, w: 100, h: 100 }];
		expect(place(size, survey({ items, truncated: true }))).toMatchObject({ mode: "auto-right-of-content", origin: { x: 5300, y: 5000 } });
	});

	it("explicit x/y: exact, never moved; OVERLAPS_EXISTING with the count", () => {
		const items = [
			{ x: 0, y: 0, w: 100, h: 100 },
			{ x: 150, y: 150, w: 100, h: 100 },
			{ x: 5000, y: 0, w: 10, h: 10 },
		];
		const warnings = new WarningSink();
		const p = place(size, survey({ items }), { x: 50, y: 50 }, undefined, warnings);
		expect(p).toEqual({ mode: "explicit", origin: { x: 50, y: 50 }, movedToAvoidOverlap: false, overlapsExisting: 2 });
		expect(warnings.get("OVERLAPS_EXISTING")).toMatchObject({ level: "warn", count: 2 });
		const clear = place(size, survey({ items }), { x: 2000, y: 2000 });
		expect(clear.overlapsExisting).toBeUndefined();
	});

	it("nearNodeId: right of the node, stepping down by 80 until free", () => {
		const target = { id: "1:2", found: true, onPage: true, type: "SHAPE_WITH_TEXT", rect: { x: 0, y: 0, w: 200, h: 100 } };
		const free = place(size, survey({ items: [target.rect], near: target }), { nearNodeId: "1:2" });
		expect(free).toEqual({ mode: "near-node", origin: { x: 320, y: 0 }, movedToAvoidOverlap: false });
		const blocker = { x: 300, y: -50, w: 500, h: 400 };
		const stepped = place(size, survey({ items: [target.rect, blocker], near: target }), { nearNodeId: "1:2" });
		// The spot must clear the blocker's bottom (350) by the 80 px margin: y ≥ 430, first step that fits is 480.
		expect(stepped).toEqual({ mode: "near-node", origin: { x: 320, y: 480 }, movedToAvoidOverlap: true });
	});

	it("nearNodeId falls back to right of content after 50 steps", () => {
		const target = { id: "1:2", found: true, onPage: true, rect: { x: 0, y: 0, w: 200, h: 100 } };
		const wall = { x: 250, y: -500, w: 600, h: 10_000 };
		const p = place(size, survey({ items: [target.rect, wall], near: target }), { nearNodeId: "1:2" });
		expect(p).toMatchObject({ mode: "auto-right-of-content", origin: { x: 1050, y: -500 }, movedToAvoidOverlap: true });
	});

	it("nearNodeId: missing or off-page node is INVALID_INPUT", () => {
		expect(err(() => place(size, survey(), { nearNodeId: "9:9" })).message).toBe("node 9:9 not found.");
		const off = { id: "1:2", found: true, onPage: false, pageName: "Archive", rect: { x: 0, y: 0, w: 1, h: 1 } };
		const e = err(() => place(size, survey({ near: off }), { nearNodeId: "1:2" }));
		expect(e.code).toBe("INVALID_INPUT");
		expect(e.message).toBe('node 1:2 isn\'t on the current page (it\'s on "Archive"). Switch to that page or pick a node on this one.');
	});

	it("insideSectionId: appended below the last child, and the section grows to fit", () => {
		const section = { id: "5:1", found: true, onPage: true, type: "SECTION", rect: { x: 1000, y: 1000, w: 500, h: 400 }, children: [{ x: 1064, y: 1064, w: 200, h: 100 }] };
		const p = place(size, survey({ inside: section }), { insideSectionId: "5:1" });
		expect(p).toEqual({
			mode: "inside-section",
			origin: { x: 1064, y: 1228 },
			movedToAvoidOverlap: false,
			parentId: "5:1",
			local: { x: 64, y: 228 },
			parentResize: { id: "5:1", w: 528, h: 592 },
		});
		const empty = place(size, survey({ inside: { ...section, children: [] } }), { insideSectionId: "5:1" });
		expect(empty.local).toEqual({ x: 64, y: 64 });
		expect(empty.parentResize).toEqual({ id: "5:1", w: 528, h: 428 });
	});

	it("insideSectionId: missing, not a section, or off-page is INVALID_INPUT", () => {
		expect(err(() => place(size, survey(), { insideSectionId: "5:1" })).code).toBe("INVALID_INPUT");
		const frame = { id: "5:1", found: true, onPage: true, type: "FRAME", rect: { x: 0, y: 0, w: 10, h: 10 } };
		expect(err(() => place(size, survey({ inside: frame }), { insideSectionId: "5:1" })).message).toContain("is not a section");
		const off = { ...frame, type: "SECTION", onPage: false, pageName: "Old" };
		expect(err(() => place(size, survey({ inside: off }), { insideSectionId: "5:1" })).message).toContain('it\'s on "Old"');
	});

	it("replace: the old root's top-left and child index (union bbox for container none)", () => {
		expect(place(size, survey(), undefined, { rootAbs: { x: 10.4, y: -20.6 }, parentId: "0:1", index: 3 })).toEqual({
			mode: "replace",
			origin: { x: 10, y: -21 },
			movedToAvoidOverlap: false,
			parentId: "0:1",
			insertIndex: 3,
		});
		expect(place(size, survey(), undefined, { union: { x: 300, y: 400, w: 10, h: 10 } }).origin).toEqual({ x: 300, y: 400 });
	});

	it("rounds every coordinate to whole pixels", () => {
		const p = place({ w: 401, h: 301 }, survey({ viewport: { x: 0.3, y: 0.7, w: 1000.5, h: 999.1 } }));
		expect(Number.isInteger(p.origin.x) && Number.isInteger(p.origin.y)).toBe(true);
		const e = place(size, survey(), { x: 1.5, y: 2.49 });
		expect(e.origin).toEqual({ x: 2, y: 2 });
	});
});
