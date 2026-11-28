import {
	parseDgmMeta,
	parseDgmTag,
	parseReadRecord,
	parseReadRecords,
	parseStoredOptions,
	PROVENANCE,
	storedSourceView,
} from "../../src/core/diagrams/board-data";
import { WarningSink } from "../../src/core/diagrams/errors";

const validMeta = {
	v: 2,
	diagramId: "dgm_k3j9x2ab7q",
	rootId: "812:4410",
	anchorId: null,
	kind: "flowchart",
	title: "Checkout flow",
	revision: 2,
	createdAt: "2026-11-27T18:04:11Z",
	updatedAt: "2026-11-27T18:09:00Z",
	tool: "figjam_generate_diagram",
	serverVersion: "2.2.0",
	source: { format: "mermaid", hash: "0123456789abcdef", text: "flowchart LR\nA-->B", stored: true },
	options: { title: "Checkout flow", direction: "LR", container: "section", style: { theme: "mono", fontSize: 18 }, gantt: { pixelsPerDay: 20 } },
	keys: ["root", "n:A", "n:B", "e:0"],
	keysStored: true,
};

describe("parseDgmMeta", () => {
	it("parses a valid meta string", () => {
		const w = new WarningSink();
		const m = parseDgmMeta(JSON.stringify(validMeta), w);
		expect(w.size).toBe(0);
		expect(m).toMatchObject({
			v: 2,
			diagramId: "dgm_k3j9x2ab7q",
			rootId: "812:4410",
			anchorId: null,
			kind: "flowchart",
			revision: 2,
			title: "Checkout flow",
			source: { format: "mermaid", hash: "0123456789abcdef", text: "flowchart LR\nA-->B", stored: true },
			options: { direction: "LR", container: "section", style: { theme: "mono", fontSize: 18 }, gantt: { pixelsPerDay: 20 } },
			keys: ["root", "n:A", "n:B", "e:0"],
			keysStored: true,
		});
	});

	it("drops out-of-range options (pixelsPerDay 9,999, fontSize 400) and wrong types with META_INVALID", () => {
		const w = new WarningSink();
		const m = parseDgmMeta(
			JSON.stringify({
				...validMeta,
				options: {
					direction: "SIDEWAYS",
					container: 3,
					style: { theme: "mono", fontSize: 400, colorMode: "exact" },
					gantt: { pixelsPerDay: 9999, showDependencies: true },
					sequence: "yes",
				},
			}),
			w,
		);
		expect(m?.options).toEqual({
			style: { theme: "mono", colorMode: "exact" },
			gantt: { showDependencies: true },
		});
		const ex = w.get("META_INVALID")?.examples ?? [];
		expect(ex).toEqual(
			expect.arrayContaining([
				"options.direction",
				"options.container",
				"options.style.fontSize",
				"options.gantt.pixelsPerDay",
				"options.sequence",
			]),
		);
		expect(w.get("META_INVALID")?.level).toBe("warn");
	});

	it.each<[string, unknown]>([
		["invalid JSON", "{not json"],
		["an array", "[]"],
		["a number", 5],
		["missing diagramId", JSON.stringify({ ...validMeta, diagramId: undefined })],
		["bad diagramId", JSON.stringify({ ...validMeta, diagramId: "dgm_UPPER" })],
		["wrong version", JSON.stringify({ ...validMeta, v: 1 })],
		["negative revision", JSON.stringify({ ...validMeta, revision: -1 })],
		["bad rootId", JSON.stringify({ ...validMeta, rootId: "javascript:1" })],
		["bad kind", JSON.stringify({ ...validMeta, kind: "pie" })],
	])("%s → META_INVALID, never a throw", (_name, raw) => {
		const w = new WarningSink();
		expect(() => parseDgmMeta(raw, w)).not.toThrow();
		expect(parseDgmMeta(raw, new WarningSink())).toBeNull();
		expect(w.has("META_INVALID")).toBe(true);
	});

	it("truncates strings over caps", () => {
		const m = parseDgmMeta(JSON.stringify({ ...validMeta, title: "t".repeat(500), tool: "x".repeat(300) }));
		expect(m?.title).toHaveLength(200);
		expect(m?.tool).toHaveLength(64);
	});

	it("drops an over-cap stored source (never truncates it) and marks it not stored", () => {
		const w = new WarningSink();
		const big = "中".repeat(30_000); // ~90 KB in UTF-8, over the 60,000-byte cap
		const m = parseDgmMeta(JSON.stringify({ ...validMeta, source: { format: "mermaid", hash: "h", text: big, stored: true } }), w);
		expect(m?.source.text).toBeUndefined();
		expect(m?.source.stored).toBe(false);
		expect(w.get("META_INVALID")?.examples).toContain("dgmMeta.source.text");
	});

	it("rejects raw meta over 100 kB", () => {
		const w = new WarningSink();
		expect(parseDgmMeta(JSON.stringify({ ...validMeta, pad: "x".repeat(110_000) }), w)).toBeNull();
		expect(w.has("META_INVALID")).toBe(true);
	});

	it("stored source is marked with provenance", () => {
		const m = parseDgmMeta(JSON.stringify(validMeta));
		expect(storedSourceView(m!)).toEqual({
			format: "mermaid",
			hash: "0123456789abcdef",
			source: "flowchart LR\nA-->B",
			sourceStored: true,
			provenance: PROVENANCE,
		});
		const unstored = parseDgmMeta(JSON.stringify({ ...validMeta, source: { format: "json", hash: "h", stored: false } }));
		expect(storedSourceView(unstored!)).toEqual({ format: "json", hash: "h", sourceStored: false, provenance: "board-plugin-data" });
	});

	it("prototype-named keys in stored options are ignored, not crashes", () => {
		const w = new WarningSink();
		const raw = JSON.parse('{"style":{"__proto__":{"x":1},"constructor":1,"toString":2,"theme":"mono"}}');
		expect(parseStoredOptions(raw, w)).toEqual({ style: { theme: "mono" } });
		const m = parseDgmMeta(JSON.stringify({ ...validMeta, options: raw }), w);
		expect(m?.options.style).toEqual({ theme: "mono" });
	});

	it("parseStoredOptions ignores unknown keys", () => {
		const w = new WarningSink();
		expect(parseStoredOptions({ future: 1, er: { entityStyle: "shape", other: 2 } }, w)).toEqual({ er: { entityStyle: "shape" } });
		expect(w.size).toBe(0);
	});
});

describe("parseDgmTag", () => {
	const tag = { k: "n:pay", i: "812:4413", r: 2, pk: "g:checkout", p: [10, 20, 140, 56], s: "f#C2E5FF|s#3DADFF|t#1E1E1E", sh: "rounded" };

	it("parses a valid tag", () => {
		expect(parseDgmTag(JSON.stringify(tag))).toEqual(tag);
		const e = { k: "e:0", i: "1:2", r: 1, e: { from: "a", to: "b", line: "dotted", minLength: 2 } };
		expect(parseDgmTag(JSON.stringify(e))).toEqual({ ...e, pk: "" });
	});

	it("parses the role and built-shapeType fields the reverse direction reads (ro, st)", () => {
		const w = new WarningSink();
		expect(parseDgmTag(JSON.stringify({ ...tag, ro: "note-left", st: "SQUARE" }), w)).toEqual({ ...tag, ro: "note-left", st: "SQUARE" });
		expect(parseDgmTag(JSON.stringify({ ...tag, ro: "x".repeat(41), st: 3 }), w)).toEqual(tag);
		expect(w.get("META_INVALID")?.examples).toEqual(["dgmTag.ro", "dgmTag.st"]);
	});

	it("drops invalid optional fields with META_INVALID but keeps the tag", () => {
		const w = new WarningSink();
		const t = parseDgmTag(JSON.stringify({ ...tag, p: [1, 2, 3], s: 5, e: { from: "a", to: "b", line: "wavy", minLength: 1 } }), w);
		expect(t).toEqual({ k: "n:pay", i: "812:4413", r: 2, pk: "g:checkout", sh: "rounded" });
		expect(w.get("META_INVALID")?.examples).toEqual(["dgmTag.p", "dgmTag.s", "dgmTag.e"]);
	});

	it.each<[string, unknown]>([
		["invalid JSON", "nope"],
		["missing k", JSON.stringify({ i: "1:2", r: 1 })],
		["bad id", JSON.stringify({ k: "n:a", i: "x", r: 1 })],
		["over 1 KB", JSON.stringify({ ...tag, s: "x".repeat(1100) })],
		["non-finite position", '{"k":"n:a","i":"1:2","r":1,"p":[1e400,0,1,1]}'],
	])("%s → null with META_INVALID", (_n, raw) => {
		const w = new WarningSink();
		const t = parseDgmTag(raw, w);
		if (_n === "non-finite position") {
			expect(t?.p).toBeUndefined();
		} else {
			expect(t).toBeNull();
		}
		expect(w.has("META_INVALID")).toBe(true);
	});
});

describe("read records", () => {
	const rec = {
		id: "9:12",
		type: "SHAPE_WITH_TEXT",
		parentId: "9:1",
		x: 10,
		y: 20,
		w: 120,
		h: 56,
		abs: [100, 200, 120, 56],
		text: "Pay",
		shapeType: "ROUNDED_RECTANGLE",
		fills: ["#C2E5FF"],
		strokes: ["#3DADFF"],
		dash: [],
		strokeWeight: 1,
		tags: { dgm: "dgm_k3j9x2ab7q", dgmTag: '{"k":"n:pay","i":"9:12","r":1}', dgmText: "Pay" },
		genuine: true,
	};

	it("parses a valid record", () => {
		expect(parseReadRecord(rec)).toEqual(rec);
	});

	it("truncates long text and table cells", () => {
		const r = parseReadRecord({
			...rec,
			text: "x".repeat(5000),
			table: { rows: 2, cols: 1, cells: [["a".repeat(900)], ["b"]] },
			tags: { dgmText: "y".repeat(3000), dgmLabel: "z".repeat(3000) },
		});
		expect(r?.text).toHaveLength(2000);
		expect(r?.table?.cells[0][0]).toHaveLength(500);
		expect(r?.tags?.dgmText).toHaveLength(2000);
		expect(r?.tags?.dgmLabel).toHaveLength(2000);
	});

	it("caps tables at 100 × 20", () => {
		const cells = Array.from({ length: 150 }, () => Array.from({ length: 30 }, () => "c"));
		const r = parseReadRecord({ ...rec, type: "TABLE", table: { rows: 150, cols: 30, cells } });
		expect(r?.table?.cells).toHaveLength(100);
		expect(r?.table?.cells[0]).toHaveLength(20);
	});

	it("drops an over-size dgmTag string", () => {
		const w = new WarningSink();
		const r = parseReadRecord({ ...rec, tags: { dgm: "dgm_k3j9x2ab7q", dgmTag: "x".repeat(2000) } }, w);
		expect(r?.tags).toEqual({ dgm: "dgm_k3j9x2ab7q" });
		expect(w.has("META_INVALID")).toBe(true);
	});

	it("invalid records are dropped with META_INVALID; maxNodes caps the list", () => {
		const w = new WarningSink();
		const list = parseReadRecords([rec, { id: "bad" }, { ...rec, id: "9:13", fills: ["red"] }, { ...rec, id: "9:14" }], w, 10);
		expect(list.map((r) => r.id)).toEqual(["9:12", "9:14"]);
		expect(w.get("META_INVALID")?.count).toBe(2);
		expect(parseReadRecords([rec, { ...rec, id: "9:13" }, { ...rec, id: "9:14" }], undefined, 2)).toHaveLength(2);
		expect(parseReadRecords("nope", w)).toEqual([]);
	});

	it("connector endpoints parse", () => {
		const r = parseReadRecord({
			...rec,
			type: "CONNECTOR",
			connector: {
				start: { nodeId: "9:12", magnet: "AUTO" },
				end: { nodeId: null, magnet: "NONE", position: { x: 5, y: 6 } },
				lineType: "ELBOWED",
				startCap: "NONE",
				endCap: "ARROW_LINES",
			},
		});
		expect(r?.connector?.end.position).toEqual({ x: 5, y: 6 });
	});
});
