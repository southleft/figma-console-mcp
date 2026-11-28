/**
 * Round trip (spec §21.2 roundtrip.test.ts): for every flowchart, state, ER,
 * architecture and JSON fixture, parse → layout (estimated sizes) → plan →
 * FakeFigJam build → READ script → to-mermaid → parse again, and require an
 * isomorphic graph: the same labels, shapes (modulo approximations), edges
 * with caps and line kinds, and group membership.
 */

import { parseDgmMeta, parseReadRecords } from "../../src/core/diagrams/board-data";
import { WarningSink } from "../../src/core/diagrams/errors";
import { graphFromJson } from "../../src/core/diagrams/json-graph";
import { LOCAL_LIMITS } from "../../src/core/diagrams/limits";
import { parseMermaid } from "../../src/core/diagrams/mermaid/index";
import type { Cap, DEdge, GraphModel } from "../../src/core/diagrams/model";
import { readScript } from "../../src/core/diagrams/plugin-scripts";
import { graphSchema } from "../../src/core/diagrams/schemas";
import { shapeInfo } from "../../src/core/diagrams/shapes";
import { generatedGraph, graphIsValid, serialize, type ReverseOutput } from "../../src/core/diagrams/to-mermaid";
import { FakeFigJam } from "./fake-figjam";
import { buildOn, fixtureModel, planFor, TEST_DIAGRAM_ID } from "./script-helpers";

const FIXTURES = [
	"flowchart-shapes.mmd",
	"flowchart-edges.mmd",
	"flowchart-subgraphs.mmd",
	"flowchart-styles.mmd",
	"flowchart-long-labels.mmd",
	"flowchart-proto-ids.mmd",
	"state-full.mmd",
	"er-full.mmd",
	"architecture.mmd",
	"graph-basic.json",
	"graph-groups.json",
];

async function readBack(fake: FakeFigJam, diagramId: string): Promise<{ out: ReverseOutput; warnings: WarningSink }> {
	const raw = (await fake.run(readScript({ mode: "diagram", diagramId, maxNodes: 2_000, scanMax: 20_000, maxList: 200 }))) as Record<string, any>;
	expect(raw.ok).toBe(true);
	expect(raw.diagram.ok).toBe(true);
	const warnings = new WarningSink();
	const records = parseReadRecords(raw.diagram.records, warnings, 4_000);
	const meta = parseDgmMeta(raw.diagram.meta, warnings);
	const { rev, ids } = generatedGraph({ records, meta, rootId: raw.diagram.rootId }, warnings);
	return { out: serialize(rev, ids), warnings };
}

const capFamily = (c: Cap): string => (["ARROW_LINES", "ARROW_EQUILATERAL", "TRIANGLE_FILLED", "DIAMOND_FILLED"].includes(c) ? "arrow" : c);
const PSEUDO = new Set(["start", "end"]);

/** A canonical, id-independent-where-needed description of a graph. */
function describe_(g: GraphModel, rename: (id: string) => string) {
	const pseudo = new Map<string, string>();
	for (const n of g.nodes) if (PSEUDO.has(n.role)) pseudo.set(n.id, `[*${n.role}]@${n.group ?? "root"}`);
	const notes = new Map<string, string>();
	for (const n of g.nodes) if (n.role === "note") notes.set(n.id, `note:${n.label.text}`);
	const ref = (id: string) => pseudo.get(id) ?? notes.get(id) ?? rename(id);
	const nodes = g.nodes
		.filter((n) => !PSEUDO.has(n.role) && n.role !== "note")
		.map((n) => `${rename(n.id)}|${n.label.text}|${shapeInfo(n.shape).figjam}|${n.group === undefined ? "" : rename(n.group)}`)
		.sort();
	const noteList = g.nodes.filter((n) => n.role === "note").map((n) => `${n.label.text}|${n.noteFor ? rename(n.noteFor.target) : ""}`).sort();
	const pseudoList = [...pseudo.values()].map((p) => p.replace(/@.*$/, (m) => m.replace(/@(.*)/, (_x, gid: string) => `@${gid === "root" ? "root" : rename(gid)}`))).sort();
	const edges = g.edges
		.filter((e: DEdge) => e.line !== "invisible" && !e.isNoteLink)
		.map((e) => `${ref(e.from)}>${ref(e.to)}|${capFamily(e.startCap)}|${capFamily(e.endCap)}|${e.line}|${e.label?.text ?? ""}`)
		.sort();
	const groups = g.groups.map((gr) => `${rename(gr.id)}|${gr.label.text}|${gr.parent === undefined ? "" : rename(gr.parent)}`).sort();
	const attrs = g.nodes
		.filter((n) => n.entity)
		.map((n) => `${rename(n.id)}:${(n.entity?.attributes ?? []).map((a) => `${a.type}${a.nullable ? "?" : ""} ${a.name} ${[...a.keys].sort().join("")} ${a.comment ?? ""}`).join(";")}`)
		.sort();
	return { nodes, notes: noteList, pseudo: pseudoList, edges, groups, attrs };
}

describe("round trip through FigJam and back", () => {
	const CASES = [...FIXTURES.map((f) => [f, "section"] as const), ...FIXTURES.map((f) => [f, "none"] as const)];
	it.each(CASES)("%s (container %s) comes back as an isomorphic graph", async (name, container) => {
		const model = fixtureModel(name);
		const fake = new FakeFigJam();
		const { plan } = planFor(model, { container });
		const built = await buildOn(fake, plan);
		expect(built.ok).toBe(true);
		const { out } = await readBack(fake, TEST_DIAGRAM_ID);
		const idMap = new Map(Object.entries(out.idMap ?? {}));
		const rename = (id: string) => idMap.get(id) ?? id;

		// Invisible links never reach the board (describe_ leaves them out).
		const want = describe_(model.graph, rename);

		const reparsed = parseMermaid(out.mermaid, LOCAL_LIMITS);
		expect(reparsed.kind === "sequence" || reparsed.kind === "gantt").toBe(false);
		const fromMermaid = (reparsed as { graph: GraphModel }).graph;
		const got = describe_(fromMermaid, (id) => id);
		if (model.kind !== "graph") {
			expect(got.nodes).toEqual(want.nodes);
			expect(got.edges).toEqual(want.edges);
			expect(got.groups).toEqual(want.groups);
			expect(got.notes).toEqual(want.notes);
			expect(got.pseudo).toEqual(want.pseudo);
			expect(got.attrs).toEqual(want.attrs);
		}

		// The JSON graph is valid generate input and, for JSON sources, the faithful one.
		expect(out.graphTooLarge).toBe(false);
		const graph = out.graph as NonNullable<ReverseOutput["graph"]>;
		expect(graphSchema.safeParse(graph).success).toBe(true);
		expect(graphIsValid(graph)).toBe(true);
		if (model.kind === "graph") {
			const fromJson = graphFromJson(graph, LOCAL_LIMITS);
			if (fromJson.kind === "sequence" || fromJson.kind === "gantt") throw new Error("unexpected kind");
			const j = describe_(fromJson.graph, (id) => id);
			expect(j.nodes).toEqual(want.nodes);
			expect(j.edges).toEqual(want.edges);
			expect(j.groups).toEqual(want.groups);
			expect(fromJson.graph.nodes.map((n) => n.role).sort()).toEqual(model.graph.nodes.map((n) => n.role).sort());
			// The Mermaid view of a JSON graph still parses.
			expect(fromMermaid.nodes.length).toBe(model.graph.nodes.length);
		}
		expect(out.direction).toBe(model.graph.direction);
	});

	it("a JSON graph read back can be generated again (graph output passes the generate schema)", async () => {
		const model = fixtureModel("graph-groups.json");
		const fake = new FakeFigJam();
		await buildOn(fake, planFor(model).plan);
		const { out } = await readBack(fake, TEST_DIAGRAM_ID);
		const again = planFor(graphFromJson(out.graph as NonNullable<ReverseOutput["graph"]>, LOCAL_LIMITS) as ReturnType<typeof fixtureModel>);
		const fake2 = new FakeFigJam();
		expect((await buildOn(fake2, again.plan)).ok).toBe(true);
	});

	it("edited diagrams (hostile text, changed shapes, deletions, added nodes) still read back as valid Mermaid and graphs", async () => {
		let seed = 7;
		const rnd = () => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed / 0x100000000;
		};
		const HOSTILE = ["__proto__", 'say "hi"', "#35; x", "<b>no</b>", "end", "a;b", "[x]{y}", "line\nbreak", "100%%", "`t`", "", "fa:fa-x", "subgraph"];
		const SHAPES = ["DIAMOND", "ELLIPSE", "SHIELD", "STAR", "ENG_DATABASE", "CHEVRON"];
		for (const name of FIXTURES) {
			for (let round = 0; round < 3; round++) {
				const fake = new FakeFigJam();
				const { plan } = planFor(fixtureModel(name));
				const built = await buildOn(fake, plan);
				expect(built.ok).toBe(true);
				await fake.run("await figma.loadFontAsync({ family: 'Inter', style: 'Medium' });");
				const nodes = fake.pageNodes();
				for (const n of nodes) {
					if (n.removed) continue;
					const r = rnd();
					if (r < 0.15 && n.text && n.type !== "TABLE") {
						// Some texts use fonts this test didn't load; people can only edit what loads.
						try {
							n.text.characters = HOSTILE[Math.floor(rnd() * HOSTILE.length)];
						} catch {}
					}
					else if (r < 0.25 && n.type === "SHAPE_WITH_TEXT") n.shapeType = SHAPES[Math.floor(rnd() * SHAPES.length)];
					else if (r < 0.32 && n.type !== "SECTION") n.remove();
					else if (r < 0.36 && n.type === "SECTION") {
						const sticky = fake.make("STICKY", { parent: n, x: 10, y: 10 });
						sticky.text!.characters = HOSTILE[Math.floor(rnd() * HOSTILE.length)];
					}
				}
				const { out } = await readBack(fake, TEST_DIAGRAM_ID);
				try {
					parseMermaid(out.mermaid, LOCAL_LIMITS);
				} catch (e) {
					throw new Error(`${name} round ${round}: ${(e as Error).message}\n${out.mermaid}`);
				}
				if (out.graph) expect(graphIsValid(out.graph)).toBe(true);
			}
		}
	});
});
