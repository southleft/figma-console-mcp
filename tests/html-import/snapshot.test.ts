/**
 * DOMSnapshot parsing (html.md §4.4.9). The fixtures follow the shapes headless Chrome 158 returned
 * for a page with counters, quotes, list markers and a same-origin iframe (recorded with a scratch
 * script during H2): pseudo-elements have no DOM children; their generated text is extra layout
 * objects with the same nodeIndex.
 */
import {
	parseSnapshot,
	type RawDomSnapshot,
	snapshotAllowed,
} from "../../src/core/html-import/cdp/snapshot";
import { LIMITS } from "../../src/core/html-import/limits";

/** Main document: html(0) > body(1) > li(2, data-fh-i=5) > ::before(3), ::marker(4), text(5); span(6, data-fh-i=6) > ::after(7). */
function chromeLikeSnapshot(): RawDomSnapshot {
	const strings = [
		"data-fh-i", // 0
		"5", // 1
		"6", // 2
		"before", // 3
		"marker", // 4
		"after", // 5
		"1", // 6
		". ", // 7
		"1. ", // 8
		"NEW", // 9
		"class", // 10
		"x", // 11
		"7", // 12
		"inner", // 13
		"8", // 14
	];
	return {
		strings,
		documents: [
			{
				nodes: {
					parentIndex: [-1, 0, 1, 2, 2, 2, 1, 6, 1],
					nodeType: [1, 1, 1, 1, 1, 3, 1, 1, 1],
					backendNodeId: [10, 11, 12, 13, 14, 15, 16, 17, 18],
					attributes: [[], [], [10, 11, 0, 1], [], [], [], [0, 2], [], [0, 12]],
					pseudoType: { index: [3, 4, 7], value: [3, 4, 5] },
					contentDocumentIndex: { index: [8], value: [1] },
				},
				layout: {
					// li box, before box, before text "1", before text ". ", marker box, marker text,
					// li text, span box, after box, after text, iframe box.
					nodeIndex: [2, 3, 3, 3, 4, 4, 5, 6, 7, 7, 8],
					bounds: [
						[40, 16, 360, 18],
						[40, 16, 16, 18],
						[40, 16, 8, 18],
						[48, 16, 8, 18],
						[24, 16, 16, 18],
						[24, 16, 16, 18],
						[56, 16, 30, 18],
						[8, 118, 40, 22],
						[48, 118, 40, 22],
						[50, 120, 36, 18],
						[100, 200, 216, 66],
					],
					text: [-1, -1, 6, 7, -1, 8, -1, -1, -1, 9, -1],
					paintOrders: [1, 1, 1, 1, 1, 1, 1, 3, 3, 3, 2],
				},
				textBoxes: {
					layoutIndex: [2, 3, 5, 9],
					bounds: [
						[40, 16, 8, 18],
						[48, 16, 8, 18],
						[24, 16, 16, 18],
						[50, 120, 36, 18],
					],
				},
			},
			{
				// iframe document: html(0, data-fh-i="inner": not an index) > p(1, data-fh-i=8) > ::before(2)
				nodes: {
					parentIndex: [-1, 0, 1],
					nodeType: [1, 1, 1],
					backendNodeId: [30, 31, 32],
					attributes: [[0, 13], [0, 14], []],
					pseudoType: { index: [2], value: [3] },
				},
				layout: {
					nodeIndex: [0, 1, 2, 2],
					bounds: [
						[0, 0, 200, 50],
						[8, 8, 184, 18],
						[8, 8, 10, 18],
						[8, 8, 10, 18],
					],
					text: [-1, -1, -1, 9],
					paintOrders: [1, 1, 1, 1],
				},
			},
		],
	};
}

describe("parseSnapshot", () => {
	it("decodes string-table attributes and maps data-fh-i to paint order and backend node ids", () => {
		const s = parseSnapshot(chromeLikeSnapshot());
		expect(s.documents).toBe(2);
		expect(s.paintOrder.get(5)).toBe(1);
		expect(s.paintOrder.get(6)).toBe(3);
		expect(s.backendNodeIds.get(5)).toBe(12);
		expect(s.backendNodeIds.get(6)).toBe(16);
		// Raw 7 is the iframe element, 8 a node of the iframe's document; "inner" isn't an index.
		expect([...s.paintOrder.keys()].sort()).toEqual([5, 6, 7, 8]);
		expect(s.paintOrder.get(7)).toBe(2);
	});

	it("joins a pseudo-element's generated text fragments and merges their line boxes", () => {
		const s = parseSnapshot(chromeLikeSnapshot());
		const before = s.pseudo.find((p) => p.kind === "before" && p.doc === 0);
		expect(before).toEqual({
			host: 5,
			kind: "before",
			box: [40, 16, 16, 18],
			text: "1. ",
			lines: [[40, 16, 16, 18]],
			hostBox: [40, 16, 360, 18],
			doc: 0,
		});
		expect(s.pseudo.find((p) => p.kind === "marker")).toMatchObject({
			host: 5,
			text: "1. ",
			box: [24, 16, 16, 18],
		});
		expect(s.pseudo.find((p) => p.kind === "after")).toMatchObject({
			host: 6,
			text: "NEW",
			box: [48, 118, 40, 22],
			lines: [[50, 120, 36, 18]],
		});
	});

	it("skips pseudo-elements whose host wasn't collected, and nodes without layout objects", () => {
		const snap = chromeLikeSnapshot();
		const doc = snap.documents[0] as RawDomSnapshot["documents"][number];
		// Drop the span's data-fh-i: its ::after has no collected host any more.
		(doc.nodes.attributes as number[][])[6] = [];
		// The li loses its layout: no paint order, but the backend id stays.
		doc.layout.nodeIndex[0] = 99;
		const s = parseSnapshot(snap);
		expect(s.pseudo.some((p) => p.kind === "after")).toBe(false);
		expect(s.paintOrder.has(5)).toBe(false);
		expect(s.backendNodeIds.get(5)).toBe(12);
	});

	it("offsets iframe documents by the iframe's box (border/padding split evenly) and keeps hostBox", () => {
		const s = parseSnapshot(chromeLikeSnapshot());
		const inner = s.pseudo.find((p) => p.doc === 1);
		// iframe border box 216×66 at (100,200), child viewport 200×50 → inset (8, 8).
		expect(inner?.box).toEqual([116, 216, 10, 18]);
		expect(inner?.hostBox).toEqual([116, 216, 184, 18]);
		expect(inner?.host).toBe(8);
		expect(inner?.text).toBe("NEW");
		expect(s.backendNodeIds.get(8)).toBe(31);
	});

	it("survives empty or malformed replies", () => {
		expect(parseSnapshot({ documents: [], strings: [] })).toMatchObject({
			documents: 0,
			pseudo: [],
		});
		const s = parseSnapshot({
			documents: [{ nodes: {}, layout: { nodeIndex: [], bounds: [] } }],
			strings: [],
		});
		expect(s.paintOrder.size).toBe(0);
	});
});

describe("snapshotAllowed (Cloud gating)", () => {
	it("Local always takes the snapshot", () => {
		expect(snapshotAllowed(LIMITS.local, undefined)).toBe(true);
	});

	it("Cloud takes it only under both caps, and never on unknown sizes", () => {
		expect(
			snapshotAllowed(LIMITS.cloud, {
				elementsVisited: 8000,
				htmlChars: 4_000_000,
			}),
		).toBe(true);
		expect(
			snapshotAllowed(LIMITS.cloud, { elementsVisited: 8001, htmlChars: 10 }),
		).toBe(false);
		expect(
			snapshotAllowed(LIMITS.cloud, {
				elementsVisited: 10,
				htmlChars: 4_000_001,
			}),
		).toBe(false);
		expect(snapshotAllowed(LIMITS.cloud, { elementsVisited: 10 })).toBe(false);
		expect(
			snapshotAllowed(LIMITS.cloud, { elementsVisited: 10, htmlChars: -1 }),
		).toBe(false);
		expect(snapshotAllowed(LIMITS.cloud, undefined)).toBe(false);
	});
});
