/**
 * Generated plugin scripts run in node:vm against a recording fake of `figma` (html.md §16
 * plugin-scripts.test.ts): probe, images, build chunks (structural vs optional setters, failed ops,
 * cancellation), finalize, cleanup by tag, export, payload encoding and ES2017 syntax.
 */
import {
	BUILD_CHUNK_SCRIPT,
	type BuildChunkPayload,
	CLEANUP_SCRIPT,
	EXPORT_SCRIPT,
	encodePayload,
	FINALIZE_SCRIPT,
	type FinalizePayload,
	IMAGES_SCRIPT,
	PROBE_SCRIPT,
} from "../../src/core/html-import/plugin-scripts";
import type {
	BuildOp,
	ContainerOp,
	FrameOp,
	PaintOp,
	TextOp,
	TextRunOp,
} from "../../src/core/html-import/types";
import { es2017Problems } from "./es2017";
import { MockFigma, type MockNode, PluginHost, sandboxSourceProblem } from "./mock-figma";

// biome-ignore lint/suspicious/noExplicitAny: script results are untyped JSON.
type Any = any;

const box = (x: number, y: number, w: number, h: number) => ({ x, y, w, h });
const solid = (
	r: number,
	g: number,
	b: number,
	opacity = 1,
): Extract<PaintOp, { type: "SOLID" }> => ({
	type: "SOLID",
	color: { r, g, b },
	opacity,
});
const INTER = { family: "Inter", style: "Regular" };

function pin(f: MockFigma, page?: MockNode) {
	return {
		fileKey: f.fileKey ?? null,
		fileName: f.root.name,
		pageId: (page ?? f.currentPage).id,
	};
}

function chunkPayload(
	f: MockFigma,
	ops: BuildOp[],
	over: Partial<BuildChunkPayload> = {},
): BuildChunkPayload {
	return {
		...pin(f),
		importId: "imp1",
		isFirst: true,
		chunk: { i: 1, n: 1 },
		parents: {},
		ops,
		svgs: {},
		fonts: [INTER],
		fallbackFont: INTER,
		vars: [],
		collections: [],
		svgColorBindings: {},
		...over,
	};
}

const section = (over: Partial<ContainerOp> = {}): ContainerOp => ({
	op: "container",
	id: "@c",
	parent: "@page",
	name: "HTML import · example.com",
	rel: box(100, 50, 1600, 1100),
	tag: true,
	keepId: true,
	...over,
});

function frame(
	id: string,
	parent: string,
	rel = box(0, 0, 400, 300),
	over: Partial<FrameOp> = {},
): FrameOp {
	return {
		op: "frame",
		id,
		parent,
		name: id,
		rel,
		fills: [],
		clips: false,
		keepId: true,
		...over,
	};
}

function run(s: number, e: number, over: Partial<TextRunOp> = {}): TextRunOp {
	return {
		s,
		e,
		font: INTER,
		size: 16,
		lh: { unit: "PIXELS", value: 24 },
		ls: 0,
		fill: solid(0.1, 0.1, 0.1),
		deco: "NONE",
		textCase: "ORIGINAL",
		...over,
	};
}

function text(
	id: string,
	parent: string,
	characters: string,
	runs: TextRunOp[],
	over: Partial<TextOp> = {},
): TextOp {
	return {
		op: "text",
		id,
		parent,
		name: id,
		rel: box(10, 10, 200, 24),
		characters,
		runs,
		align: "LEFT",
		autoResize: "WIDTH_AND_HEIGHT",
		...over,
	};
}

async function exec(host: PluginHost, code: string): Promise<Any> {
	const env = await host.run(code);
	if (!env.success) throw new Error(`script failed: ${env.error}`);
	return env.result;
}

function setup(opts: ConstructorParameters<typeof MockFigma>[0] = {}) {
	const figma = new MockFigma(opts);
	const host = new PluginHost(figma);
	return { figma, host };
}

describe("IMAGES_SCRIPT parts (an image larger than a batch)", () => {
	it("joins the parts of one image and creates it only when the last arrives", async () => {
		const { figma, host } = setup();
		const b64 = Buffer.from("PNG-BYTES-0123456789").toString("base64");
		const parts = [b64.slice(0, 8), b64.slice(8, 16), b64.slice(16)];
		const send = (i: number) =>
			exec(host, IMAGES_SCRIPT({ ...pin(figma), items: [{ id: "img1", b64: parts[i] as string, part: { i, n: 3 } }] }));
		expect(await send(0)).toMatchObject({ hashes: {}, pending: ["img1"] });
		expect(await send(2)).toMatchObject({ hashes: {}, pending: ["img1"] });
		const last = await send(1);
		expect(Object.keys(last.hashes)).toEqual(["img1"]);
		expect((await host.run("return Object.keys(globalThis.__fhImageParts)")).result).toEqual([]);
	});
});

describe("PROBE_SCRIPT", () => {
	it("reports a frame parent's clipping and text styles' paragraph settings", async () => {
		const { figma, host } = setup();
		const board = figma.addNode("FRAME", "Board", figma.currentPage);
		board.clipsContent = true;
		figma.textStyles.push({
			id: "S:1",
			name: "Body",
			fontName: INTER,
			fontSize: 16,
			lineHeight: { unit: "AUTO" },
			letterSpacing: { unit: "PIXELS", value: 0 },
			textCase: "ORIGINAL",
			textDecoration: "NONE",
			paragraphIndent: 0,
			paragraphSpacing: 12,
			listSpacing: 4,
			leadingTrim: "CAP_HEIGHT",
		});
		const r = await exec(
			host,
			PROBE_SCRIPT({
				fonts: true,
				parentId: board.id,
				ds: { textStyles: true, effectStyles: false, importLibrary: false, maxLibraryVariables: 0 },
			}),
		);
		expect(r.parent).toMatchObject({ type: "FRAME", clips: true });
		expect(r.ds.textStyles[0].paragraph).toEqual({
			paragraphIndent: 0,
			paragraphSpacing: 12,
			listSpacing: 4,
			leadingTrim: "CAP_HEIGHT",
		});
	});

	it("a team library that never answers times out instead of hanging the probe (live 2026-11-28)", async () => {
		const { figma, host } = setup();
		const never = () => new Promise(() => {});
		(figma as unknown as { teamLibrary: Record<string, unknown> }).teamLibrary = {
			getAvailableLibraryVariableCollectionsAsync: never,
			getVariablesInLibraryCollectionAsync: never,
		};
		const t0 = Date.now();
		const r = await exec(
			host,
			PROBE_SCRIPT({ fonts: false, ds: { textStyles: true, effectStyles: true, importLibrary: true, maxLibraryVariables: 10, libraryTimeoutMs: 40 } }),
		);
		expect(Date.now() - t0).toBeLessThan(2_000);
		expect(r.ds.notes).toContain("library-listing-failed");
		expect(r.ds.libraries).toEqual([]);
		expect(Array.isArray(r.ds.variables)).toBe(true);
	});

	it("many libraries that each time out stop at the probe's library budget, not one deadline each", async () => {
		const { figma, host } = setup();
		const never = () => new Promise(() => {});
		const libs = Array.from({ length: 50 }, (_, i) => ({ key: `L${i}`, name: `C${i}`, libraryName: "Big DS" }));
		const read = jest.fn(never);
		(figma as unknown as { teamLibrary: Record<string, unknown> }).teamLibrary = {
			getAvailableLibraryVariableCollectionsAsync: async () => libs,
			getVariablesInLibraryCollectionAsync: read,
		};
		const t0 = Date.now();
		const r = await exec(
			host,
			PROBE_SCRIPT({ fonts: false, ds: { textStyles: false, effectStyles: false, importLibrary: true, maxLibraryVariables: 10, libraryTimeoutMs: 60, libraryBudgetMs: 150 } }),
		);
		// 50 × 60 ms would be 3 s; the budget stops it after about 150 ms.
		expect(Date.now() - t0).toBeLessThan(1_000);
		expect(read.mock.calls.length).toBeLessThan(10);
		expect(r.ds.libraries).toHaveLength(50);
		expect(r.ds.notes).toContain("library-read-failed");
		expect(r.ds.libraryImported).toBe(0);
	});

	it("library imports that never answer stop at the budget and count as failed", async () => {
		const { figma, host } = setup();
		const never = () => new Promise(() => {});
		const vars = Array.from({ length: 60 }, (_, i) => ({ key: `V${i}`, resolvedType: "COLOR" }));
		(figma as unknown as { teamLibrary: Record<string, unknown> }).teamLibrary = {
			getAvailableLibraryVariableCollectionsAsync: async () => [{ key: "L0", name: "Colors", libraryName: "DS" }],
			getVariablesInLibraryCollectionAsync: async () => vars,
		};
		const imp = jest.fn(never);
		(figma as unknown as { variables: Record<string, unknown> }).variables.importVariableByKeyAsync = imp;
		const t0 = Date.now();
		const r = await exec(
			host,
			PROBE_SCRIPT({ fonts: false, ds: { textStyles: false, effectStyles: false, importLibrary: true, maxLibraryVariables: 60, libraryTimeoutMs: 40, libraryBudgetMs: 120 } }),
		);
		expect(Date.now() - t0).toBeLessThan(1_000);
		expect(r.ds.libraryImported).toBe(0);
		expect(r.ds.libraryFailed).toBe(60);
		expect(imp.mock.calls.length).toBeLessThan(60);
		expect(r.ds.notes).toContain("library-read-failed");
	});

	it("rejects a non-design editor", async () => {
		const { host } = setup({ editorType: "figjam" });
		const r = await exec(host, PROBE_SCRIPT({ fonts: true }));
		expect(r).toEqual({
			error: { code: "NOT_DESIGN_FILE", editorType: "figjam" },
		});
	});

	it("groups fonts by family and computes free space right of the page's content", async () => {
		const { figma, host } = setup({
			fonts: [
				{ family: "Inter", style: "Regular" },
				{ family: "Inter", style: "Bold" },
				{ family: "Roboto", style: "Regular" },
				{ family: "Inter", style: "Bold" },
			],
		});
		const a = figma.addNode("FRAME", "A", figma.currentPage);
		a.x = 0;
		a.y = 40;
		a.width = 500;
		const b = figma.addNode("FRAME", "B", figma.currentPage);
		b.x = 800;
		b.y = -20;
		b.width = 300;
		const r = await exec(host, PROBE_SCRIPT({ fonts: true }));
		expect(r.fonts).toEqual([
			["Inter", ["Regular", "Bold"]],
			["Roboto", ["Regular"]],
		]);
		expect(r.freeSpace).toEqual({ x: 1300, y: -20 });
		expect(r.fileKey).toBe("file-a");
		expect(r.page).toEqual({ id: figma.currentPage.id, name: "Page 1" });
		expect(r.colorProfile).toBe("SRGB");
	});

	it("omits fonts when the cached list is reused, and places at 0,0 on an empty page", async () => {
		const { host } = setup();
		const r = await exec(host, PROBE_SCRIPT({ fonts: false }));
		expect(r.fonts).toBeUndefined();
		expect(r.freeSpace).toEqual({ x: 0, y: 0 });
	});

	it("validates parentId: frames inside an instance are rejected, other types too", async () => {
		const { figma, host } = setup();
		const inst = figma.addNode("INSTANCE", "Card", figma.currentPage);
		const inner = figma.addNode("FRAME", "Inner", inst);
		const rect = figma.addNode("RECTANGLE", "Rect", figma.currentPage);
		expect(
			await exec(host, PROBE_SCRIPT({ fonts: false, parentId: inner.id })),
		).toEqual({
			error: { code: "PARENT_INVALID", reason: "instance" },
		});
		expect(
			(await exec(host, PROBE_SCRIPT({ fonts: false, parentId: rect.id })))
				.error.code,
		).toBe("PARENT_INVALID");
		expect(
			(await exec(host, PROBE_SCRIPT({ fonts: false, parentId: "9:999" })))
				.error,
		).toEqual({
			code: "PARENT_INVALID",
			reason: "not-found",
		});
		expect(
			(await exec(host, PROBE_SCRIPT({ fonts: false, parentId: inst.id })))
				.error.code,
		).toBe("PARENT_INVALID");
	});

	it("loads a target page that isn't loaded yet before reading its children", async () => {
		const { figma, host } = setup();
		const other = figma.addPage("Other", false);
		const sec = new (figma.currentPage.constructor as Any)(
			figma,
			"SECTION",
			figma.newId(),
		);
		sec.name = "Sec";
		figma.nodes.set(sec.id, sec);
		other._children.push(sec);
		sec.parent = other;
		sec.x = 10;
		sec.y = 20;
		sec.width = 300;
		sec.height = 200;
		const r = await exec(
			host,
			PROBE_SCRIPT({ fonts: false, parentId: sec.id }),
		);
		expect(figma.log).toContain(`loadAsync:${other.id}`);
		expect(r.page).toEqual({ id: other.id, name: "Other" });
		expect(r.parent).toMatchObject({
			id: sec.id,
			type: "SECTION",
			pageId: other.id,
			w: 300,
			h: 200,
			freeSpace: { x: 0, y: 0 },
		});
	});

	function withDs(figma: MockFigma) {
		figma.collections_.set("c1", {
			id: "c1",
			name: "Theme",
			modes: [
				{ modeId: "m1", name: "Light" },
				{ modeId: "m2", name: "Dark" },
			],
			defaultModeId: "m1",
		});
		figma.variables_.set("v1", {
			id: "v1",
			key: "k1",
			name: "color/black",
			variableCollectionId: "c1",
			resolvedType: "COLOR",
			scopes: ["ALL_SCOPES"],
			codeSyntax: { WEB: "var(--black)" },
			valuesByMode: {
				m1: { r: 0, g: 0, b: 0, a: 1 },
				m2: { r: 0, g: 0, b: 0, a: 1 },
			},
		});
		figma.variables_.set("v2", {
			id: "v2",
			key: "k2",
			name: "color/scrim",
			variableCollectionId: "c1",
			resolvedType: "COLOR",
			scopes: ["FRAME_FILL"],
			valuesByMode: {
				m1: { color: { type: "VARIABLE_ALIAS", id: "v1" }, opacity: 50 },
				m2: { type: "VARIABLE_ALIAS", id: "v1" },
			},
		});
		figma.libraries = [
			{ libraryName: "Brand", name: "Colors", key: "L1" },
			{ libraryName: "Brand", name: "Spacing", key: "L2" },
		];
		figma.libraryVariables = {
			L1: Array.from({ length: 40 }, (_, i) => ({
				key: `lk${i}`,
				resolvedType: "COLOR",
				name: `c${i}`,
			})),
			L2: [{ key: "lb0", resolvedType: "BOOLEAN", name: "flag" }],
		};
	}

	it("lists library collections read-only and imports nothing without importLibrary", async () => {
		const { figma, host } = setup();
		withDs(figma);
		const r = await exec(
			host,
			PROBE_SCRIPT({
				fonts: false,
				ds: {
					textStyles: true,
					effectStyles: true,
					importLibrary: false,
					maxLibraryVariables: 500,
				},
			}),
		);
		expect(r.ds.libraries).toEqual([
			{ libraryName: "Brand", collectionName: "Colors", key: "L1" },
			{ libraryName: "Brand", collectionName: "Spacing", key: "L2" },
		]);
		expect(figma.importedKeys).toEqual([]);
		expect(r.ds.libraryImported).toBe(0);
		const scrim = r.ds.variables.find((v: Any) => v.id === "v2");
		expect(scrim.values.m1).toEqual({
			composed: { color: { alias: "v1" }, opacity: 50 },
		});
		expect(scrim.values.m2).toEqual({ alias: "v1" });
		expect(r.ds.variables.find((v: Any) => v.id === "v1").web).toBe(
			"var(--black)",
		);
		expect(r.ds.collections).toEqual([
			{
				id: "c1",
				name: "Theme",
				modes: [
					{ modeId: "m1", name: "Light" },
					{ modeId: "m2", name: "Dark" },
				],
				defaultModeId: "m1",
				remote: false,
			},
		]);
	});

	it("imports library variables up to the cap, in batches of 25, COLOR/FLOAT/STRING only", async () => {
		const { figma, host } = setup();
		withDs(figma);
		const r = await exec(
			host,
			PROBE_SCRIPT({
				fonts: false,
				ds: {
					textStyles: false,
					effectStyles: false,
					importLibrary: true,
					maxLibraryVariables: 30,
				},
			}),
		);
		expect(figma.importedKeys).toHaveLength(30);
		expect(figma.importedKeys).not.toContain("lb0");
		expect(r.ds.libraryImported).toBe(30);
		expect(r.ds.variables.filter((v: Any) => v.remote)).toHaveLength(30);
		expect(r.ds.collections.some((c: Any) => c.id === "libcol")).toBe(false);
	});

	it("follows aliases to variables that aren't local", async () => {
		const { figma, host } = setup();
		figma.collections_.set("c1", {
			id: "c1",
			name: "T",
			modes: [{ modeId: "m1", name: "M" }],
			defaultModeId: "m1",
		});
		figma.collections_.set("rc", {
			id: "rc",
			name: "Remote",
			modes: [{ modeId: "rm", name: "M" }],
			defaultModeId: "rm",
			remote: true,
		});
		figma.variables_.set("remote1", {
			id: "remote1",
			key: "rk",
			name: "brand/blue",
			variableCollectionId: "rc",
			resolvedType: "COLOR",
			scopes: [],
			remote: true,
			valuesByMode: { rm: { r: 0, g: 0, b: 1, a: 1 } },
		});
		figma.variables_.set("v1", {
			id: "v1",
			key: "k1",
			name: "accent",
			variableCollectionId: "c1",
			resolvedType: "COLOR",
			scopes: ["ALL_SCOPES"],
			valuesByMode: { m1: { type: "VARIABLE_ALIAS", id: "remote1" } },
		});
		const r = await exec(
			host,
			PROBE_SCRIPT({
				fonts: false,
				ds: {
					textStyles: false,
					effectStyles: false,
					importLibrary: false,
					maxLibraryVariables: 0,
				},
			}),
		);
		expect(r.ds.variables.map((v: Any) => v.id).sort()).toEqual([
			"remote1",
			"v1",
		]);
		expect(r.ds.collections.map((c: Any) => c.id).sort()).toEqual(["c1", "rc"]);
	});
});

describe("IMAGES_SCRIPT", () => {
	it("returns hashes and reports bad images without throwing", async () => {
		const { figma, host } = setup();
		const good = Buffer.from([137, 80, 78, 71]).toString("base64");
		const bad = Buffer.from("BAD").toString("base64");
		const r = await exec(
			host,
			IMAGES_SCRIPT({
				...pin(figma),
				items: [
					{ id: "a", b64: good },
					{ id: "b", b64: bad },
				],
			}),
		);
		expect(r.hashes).toEqual({ a: "hash1" });
		expect(r.failed).toEqual([{ id: "b", error: "Image type is unsupported" }]);
	});

	it("refuses to run in another file", async () => {
		const { figma, host } = setup();
		const p = { ...pin(figma), fileKey: "other", items: [] };
		expect(await exec(host, IMAGES_SCRIPT(p))).toEqual({
			error: { code: "FILE_CHANGED", now: "Test file" },
		});
	});
});

describe("BUILD_CHUNK_SCRIPT", () => {
	it("builds the frame tree with layout props; FILL only after append; grid via appendChildAt + spans", async () => {
		const { figma, host } = setup();
		const ops: BuildOp[] = [
			section(),
			frame("root", "@c", box(80, 80, 1440, 900), {
				root: true,
				fills: [solid(1, 1, 1)],
				layout: {
					mode: "VERTICAL",
					wrap: false,
					itemSpacing: 24,
					primaryAlign: "MIN",
					counterAlign: "MIN",
					padding: { top: 10, right: 20, bottom: 30, left: 40 },
					strokesIncludedInLayout: true,
				},
				tag: undefined,
			}),
			frame("header", "root", box(40, 10, 1380, 64), {
				child: { positioning: "AUTO", sizingH: "FILL", sizingV: "FIXED" },
				layout: {
					mode: "HORIZONTAL",
					wrap: false,
					itemSpacing: 8,
					primaryAlign: "SPACE_BETWEEN",
					counterAlign: "CENTER",
					padding: { top: 0, right: 0, bottom: 0, left: 0 },
					strokesIncludedInLayout: false,
				},
			}),
			frame("grid", "root", box(40, 98, 1380, 400), {
				child: { positioning: "AUTO", sizingH: "FILL", sizingV: "FIXED" },
				layout: {
					mode: "GRID",
					columns: [
						{ type: "FLEX", value: 1 },
						{ type: "FLEX", value: 1 },
						{ type: "FLEX", value: 1 },
					],
					rows: [{ type: "HUG" }, { type: "HUG" }],
					columnGap: 24,
					rowGap: 16,
					padding: { top: 0, right: 0, bottom: 0, left: 0 },
					strokesIncludedInLayout: false,
				},
			}),
			frame("cardA", "grid", box(0, 0, 900, 180), {
				child: {
					positioning: "AUTO",
					sizingH: "FILL",
					sizingV: "FIXED",
					grid: {
						row: 0,
						column: 0,
						rowSpan: 1,
						columnSpan: 2,
						horizontalAlign: "AUTO",
						verticalAlign: "AUTO",
					},
				},
			}),
			frame("cardB", "grid", box(924, 0, 456, 180), {
				child: {
					positioning: "AUTO",
					sizingH: "FILL",
					sizingV: "FIXED",
					grid: {
						row: 0,
						column: 2,
						rowSpan: 1,
						columnSpan: 1,
						horizontalAlign: "AUTO",
						verticalAlign: "AUTO",
					},
				},
			}),
		];
		const r = await exec(host, BUILD_CHUNK_SCRIPT(chunkPayload(figma, ops)));
		expect(r.errors).toEqual([]);
		expect(r.warnings).toEqual([]);
		expect(Object.keys(r.ids).sort()).toEqual([
			"@c",
			"cardA",
			"cardB",
			"grid",
			"header",
			"root",
		]);
		const sec = figma.nodes.get(r.ids["@c"]) as MockNode;
		expect(sec.type).toBe("SECTION");
		expect(sec.parent).toBe(figma.currentPage);
		expect(sec.getPluginData("fhImport")).toBe("imp1");
		expect(sec.width).toBe(1600);
		const root = figma.nodes.get(r.ids.root) as MockNode;
		expect(root.parent).toBe(sec);
		expect([root.x, root.y, root.width, root.height]).toEqual([
			80, 80, 1440, 900,
		]);
		expect(root.layoutMode).toBe("VERTICAL");
		expect(root.itemSpacing).toBe(24);
		expect([
			root.paddingTop,
			root.paddingRight,
			root.paddingBottom,
			root.paddingLeft,
		]).toEqual([10, 20, 30, 40]);
		expect(root.strokesIncludedInLayout).toBe(true);
		expect(root.primaryAxisSizingMode).toBe("FIXED");
		const header = figma.nodes.get(r.ids.header) as MockNode;
		expect(header.primaryAxisAlignItems).toBe("SPACE_BETWEEN");
		expect(header.counterAxisAlignItems).toBe("CENTER");
		// FILL is only set once the node is inside its auto-layout parent.
		const appendHeader = figma.log.indexOf("append:header>root");
		const fillHeader = figma.log.indexOf("sizingH:header:FILL");
		expect(appendHeader).toBeGreaterThanOrEqual(0);
		expect(fillHeader).toBeGreaterThan(appendHeader);
		const grid = figma.nodes.get(r.ids.grid) as MockNode;
		expect(grid.layoutMode).toBe("GRID");
		expect([
			grid.gridColumnCount,
			grid.gridRowCount,
			grid.gridColumnGap,
			grid.gridRowGap,
		]).toEqual([3, 2, 24, 16]);
		expect(grid.gridColumnSizes).toEqual([
			{ type: "FLEX", value: 1 },
			{ type: "FLEX", value: 1 },
			{ type: "FLEX", value: 1 },
		]);
		expect(figma.log).toContain("appendAt:cardA@0,0");
		expect(figma.log).toContain("appendAt:cardB@0,2");
		const cardA = figma.nodes.get(r.ids.cardA) as MockNode;
		expect(cardA.gridColumnSpan).toBe(2);
		expect(cardA.gridRowSpan).toBeUndefined();
		expect(figma.commitUndoCount).toBe(1);
		// Nothing loose on the page besides the Section.
		expect(figma.currentPage.children.map((n) => n.name)).toEqual([
			"HTML import · example.com",
		]);
	});

	it("appends the Section to the probed page when the current page is another one", async () => {
		const { figma, host } = setup();
		const probed = figma.currentPage;
		figma.currentPage = figma.addPage("Elsewhere");
		const r = await exec(
			host,
			BUILD_CHUNK_SCRIPT(chunkPayload(figma, [section()], pin(figma, probed))),
		);
		const sec = figma.nodes.get(r.ids["@c"]) as MockNode;
		expect(sec.parent).toBe(probed);
		expect(figma.currentPage.children).toEqual([]);
	});

	it("text: fonts loaded once, ranges in order, hyperlink, list options, fallback when a font fails", async () => {
		const { figma, host } = setup({ failingFonts: ["Söhne|Bold"] });
		const chars = "Hello bold link\nSecond";
		const ops: BuildOp[] = [
			section(),
			frame("root", "@c", box(0, 0, 800, 600), { root: true }),
			text(
				"para",
				"root",
				chars,
				[
					run(0, 6),
					run(6, 10, { font: { family: "Söhne", style: "Bold" }, size: 18 }),
					run(10, 15, {
						href: "https://example.com/a",
						deco: "UNDERLINE",
						decoStyle: "DOTTED",
						decoThickness: 2,
						decoOffset: { unit: "PIXELS", value: 3 },
						skipInk: false,
					}),
					run(15, chars.length, { textCase: "UPPER" }),
				],
				{
					autoResize: "HEIGHT",
					list: {
						type: "UNORDERED",
						spacing: 8,
						ranges: [
							[0, 16],
							[16, chars.length],
						],
					},
				},
			),
		];
		const p = chunkPayload(figma, ops, {
			fonts: [INTER, { family: "Söhne", style: "Bold" }],
		});
		const r = await exec(host, BUILD_CHUNK_SCRIPT(p));
		expect(r.errors).toEqual([]);
		const node = figma.byName("para") as MockNode;
		expect(node.characters).toBe(chars);
		expect(
			figma.log.filter((l) => l === "loadFont:Inter|Regular"),
		).toHaveLength(1);
		const methods = node.ranges.map((x) => x.method);
		expect(methods.slice(0, 4)).toEqual([
			"fontName",
			"fontSize",
			"lineHeight",
			"letterSpacing",
		]);
		const fontRanges = node.ranges.filter((x) => x.method === "fontName");
		expect(fontRanges.map((x) => [x.s, x.e, x.v.family])).toEqual([
			[0, 6, "Inter"],
			[6, 10, "Inter"],
			[10, 15, "Inter"],
			[15, 22, "Inter"],
		]);
		expect(node.ranges.find((x) => x.method === "hyperlink")).toEqual({
			method: "hyperlink",
			s: 10,
			e: 15,
			v: { type: "URL", value: "https://example.com/a" },
		});
		expect(node.ranges.find((x) => x.method === "textDecorationStyle")?.v).toBe(
			"DOTTED",
		);
		expect(
			node.ranges.find((x) => x.method === "textDecorationThickness")?.v,
		).toEqual({ unit: "PIXELS", value: 2 });
		expect(node.ranges.find((x) => x.method === "textCase")).toMatchObject({
			s: 15,
			v: "UPPER",
		});
		expect(
			node.ranges
				.filter((x) => x.method === "listOptions")
				.map((x) => [x.s, x.e, x.v.type]),
		).toEqual([
			[0, 16, "UNORDERED"],
			[16, 22, "UNORDERED"],
		]);
		expect(node.ranges.filter((x) => x.method === "listSpacing")).toHaveLength(
			2,
		);
		expect(node.textAutoResize).toBe("HEIGHT");
		expect(r.warnings.map((w: Any) => w.code).sort()).toEqual([
			"FONT_FALLBACK",
			"FONT_LOAD_FAILED",
		]);
	});

	// Found live: "SF Pro" (what system-ui resolves to on macOS) never finished loading, so the chunk
	// hung until its timeout and the whole import failed.
	it("a font load that never settles is given up on: text falls back, and later chunks don't wait again", async () => {
		const { figma, host } = setup({ hangingFonts: ["SF Pro|Regular"] });
		const sf = { family: "SF Pro", style: "Regular" };
		const one = (id: string, first: boolean, i: number) =>
			chunkPayload(
				figma,
				[...(first ? [section(), frame("root", "@c", box(0, 0, 800, 600), { root: true })] : []), text(id, "root", "Hi", [run(0, 2, { font: sf })])],
				{ fonts: [INTER, sf], fontLoadTimeoutMs: 20, isFirst: first, chunk: { i, n: 2 } },
			);
		const r1 = await exec(host, BUILD_CHUNK_SCRIPT(one("a", true, 1)));
		expect(r1.errors).toEqual([]);
		const a = figma.byName("a") as MockNode;
		expect(a.characters).toBe("Hi");
		expect(a.ranges.filter((x) => x.method === "fontName").map((x) => x.v.family)).toEqual(["Inter"]);
		expect(r1.warnings.map((w: Any) => w.code)).toContain("FONT_LOAD_FAILED");
		expect(r1.fontsFailed).toHaveProperty(["SF Pro Regular"]);
		// The second chunk of the same import skips the font that timed out instead of waiting again.
		const before = figma.log.filter((l) => l === "loadFont:SF Pro|Regular").length;
		const p2 = one("b", false, 2);
		p2.parents = { root: r1.ids.root };
		const r2 = await exec(host, BUILD_CHUNK_SCRIPT(p2));
		expect(r2.errors).toEqual([]);
		expect(figma.log.filter((l) => l === "loadFont:SF Pro|Regular")).toHaveLength(before);
	});

	// Found live: with SF Pro timing out, every weight fell back to Inter Regular, so headings and
	// buttons lost their weight. The planned per-font fallback keeps it.
	it("a font that fails falls back in its own weight and italic when the plan gives one", async () => {
		const { figma, host } = setup({ hangingFonts: ["SF Pro|Bold"], failingFonts: ["SF Pro|Semibold Italic"] });
		const bold = { family: "SF Pro", style: "Bold" };
		const semi = { family: "SF Pro", style: "Semibold Italic" };
		const r = await exec(
			host,
			BUILD_CHUNK_SCRIPT(
				chunkPayload(
					figma,
					[
						section(),
						frame("root", "@c", box(0, 0, 800, 600), { root: true }),
						text("h", "root", "Title", [run(0, 5, { font: bold })]),
						text("s", "root", "Note", [run(0, 4, { font: semi })]),
					],
					{
						fonts: [INTER, bold, semi],
						fontLoadTimeoutMs: 20,
						fallbackFonts: {
							"SF Pro|Bold": { family: "Inter", style: "Bold" },
							"SF Pro|Semibold Italic": { family: "Inter", style: "Semi Bold Italic" },
						},
					},
				),
			),
		);
		expect(r.errors).toEqual([]);
		const fontsOf = (name: string) =>
			(figma.byName(name) as MockNode).ranges.filter((x) => x.method === "fontName").map((x) => `${x.v.family} ${x.v.style}`);
		expect(fontsOf("h")).toEqual(["Inter Bold"]);
		expect(fontsOf("s")).toEqual(["Inter Semi Bold Italic"]);
		expect(r.fontsFailed).toHaveProperty(["SF Pro Bold"]);
	});

	it("a planned fallback that also fails drops to the general fallback font", async () => {
		const { figma, host } = setup({ failingFonts: ["SF Pro|Bold", "Inter|Bold"] });
		const bold = { family: "SF Pro", style: "Bold" };
		const r = await exec(
			host,
			BUILD_CHUNK_SCRIPT(
				chunkPayload(
					figma,
					[section(), frame("root", "@c", box(0, 0, 800, 600), { root: true }), text("h", "root", "Title", [run(0, 5, { font: bold })])],
					{ fonts: [INTER, bold], fallbackFonts: { "SF Pro|Bold": { family: "Inter", style: "Bold" } } },
				),
			),
		);
		expect(r.errors).toEqual([]);
		const h = figma.byName("h") as MockNode;
		expect(h.ranges.filter((x) => x.method === "fontName").map((x) => x.v.style)).toEqual(["Regular"]);
	});

	it("never sends DASHED, and a throwing effect setter leaves the text node in place with PROP_FAILED:effects", async () => {
		const { figma, host } = setup({
			throwOnSet: [{ prop: "effects", name: "shadowed" }],
		});
		const ops: BuildOp[] = [
			section(),
			frame("root", "@c", box(0, 0, 800, 600), { root: true }),
			text(
				"shadowed",
				"root",
				"dashed underline",
				[run(0, 16, { deco: "UNDERLINE", decoStyle: "DOTTED" })],
				{
					effects: [
						{
							type: "DROP_SHADOW",
							color: { r: 0, g: 0, b: 0, a: 0.3 },
							offset: { x: 0, y: 1 },
							radius: 2,
							spread: 0,
							visible: true,
							blendMode: "NORMAL",
						},
					],
				},
			),
		];
		const r = await exec(host, BUILD_CHUNK_SCRIPT(chunkPayload(figma, ops)));
		const node = figma.byName("shadowed") as MockNode;
		expect(node).toBeDefined();
		expect(node.parent?.name).toBe("root");
		expect(r.errors).toEqual([]);
		expect(r.warnings.map((w: Any) => w.code)).toContain("PROP_FAILED:effects");
		expect(
			node.ranges
				.filter((x) => x.method === "textDecorationStyle")
				.map((x) => x.v),
		).toEqual(["DOTTED"]);
	});

	it("retries blur effects with blurType when the API requires it", async () => {
		const { figma, host } = setup({ requireBlurType: true });
		const ops: BuildOp[] = [
			section(),
			frame("glass", "@c", box(0, 0, 100, 100), {
				effects: [
					{ type: "BACKGROUND_BLUR", radius: 16, visible: true },
					{
						type: "DROP_SHADOW",
						color: { r: 0, g: 0, b: 0, a: 0.2 },
						offset: { x: 0, y: 2 },
						radius: 4,
						spread: 0,
						visible: true,
						blendMode: "NORMAL",
					},
				],
			}),
		];
		const r = await exec(host, BUILD_CHUNK_SCRIPT(chunkPayload(figma, ops)));
		expect(r.warnings).toEqual([]);
		const glass = figma.byName("glass") as MockNode;
		expect(glass.effects.map((e: Any) => [e.type, e.blurType])).toEqual([
			["BACKGROUND_BLUR", "NORMAL"],
			["DROP_SHADOW", undefined],
		]);
	});

	it("binds paint variables, effect bindings and field variables", async () => {
		const { figma, host } = setup();
		figma.variables_.set("vc", {
			id: "vc",
			key: "k",
			name: "bg",
			variableCollectionId: "c",
			resolvedType: "COLOR",
			scopes: [],
			valuesByMode: {},
		});
		figma.variables_.set("vf", {
			id: "vf",
			key: "k2",
			name: "space/4",
			variableCollectionId: "c",
			resolvedType: "FLOAT",
			scopes: [],
			valuesByMode: {},
		});
		figma.variables_.set("vs", {
			id: "vs",
			key: "k3",
			name: "shadow/color",
			variableCollectionId: "c",
			resolvedType: "COLOR",
			scopes: [],
			valuesByMode: {},
		});
		const ops: BuildOp[] = [
			section(),
			frame("card", "@c", box(0, 0, 300, 200), {
				fills: [solid(1, 1, 1)],
				effects: [
					{
						type: "DROP_SHADOW",
						color: { r: 0, g: 0, b: 0, a: 0.2 },
						offset: { x: 0, y: 2 },
						radius: 4,
						spread: 0,
						visible: true,
						blendMode: "NORMAL",
					},
				],
				bind: {
					fills: ["vc"],
					fields: { paddingLeft: "vf", itemSpacing: "vf" },
					effects: [{ color: "vs", radius: "vf" }],
				},
			}),
		];
		const r = await exec(
			host,
			BUILD_CHUNK_SCRIPT(
				chunkPayload(figma, ops, { vars: ["vc", "vf", "vs"] }),
			),
		);
		expect(r.warnings).toEqual([]);
		const card = figma.byName("card") as MockNode;
		expect(card.fills[0].boundVariables).toEqual({
			color: { type: "VARIABLE_ALIAS", id: "vc" },
		});
		expect(card.effects[0].boundVariables).toEqual({
			color: { type: "VARIABLE_ALIAS", id: "vs" },
			radius: { type: "VARIABLE_ALIAS", id: "vf" },
		});
		expect(card.bound).toEqual({ paddingLeft: "vf", itemSpacing: "vf" });
	});

	it("text-style ranges get no typography setters; a style that doesn't stick is TEXT_STYLE_DETACHED", async () => {
		for (const detach of [false, true]) {
			const { figma, host } = setup({ detachTextStyles: detach });
			figma.variables_.set("vfill", {
				id: "vfill",
				key: "k",
				name: "text/fg",
				variableCollectionId: "c",
				resolvedType: "COLOR",
				scopes: [],
				valuesByMode: {},
			});
			const ops: BuildOp[] = [
				section(),
				frame("root", "@c", box(0, 0, 400, 300)),
				text("styled", "root", "Title rest", [
					run(0, 5, {
						textStyleId: "S:1",
						bind: { fill: "vfill" },
						href: "https://x.test/",
					}),
					run(5, 10, { size: 14 }),
				]),
			];
			const r = await exec(
				host,
				BUILD_CHUNK_SCRIPT(chunkPayload(figma, ops, { vars: ["vfill"] })),
			);
			const node = figma.byName("styled") as MockNode;
			const styledRange = node.ranges
				.filter((x) => x.s === 0 && x.e === 5)
				.map((x) => x.method);
			expect(styledRange).toEqual(
				expect.arrayContaining(["fills", "hyperlink", "textStyleId"]),
			);
			for (const m of [
				"fontName",
				"fontSize",
				"lineHeight",
				"letterSpacing",
				"textDecoration",
				"textCase",
			])
				expect(styledRange).not.toContain(m);
			expect(
				node.ranges.find((x) => x.s === 0 && x.method === "fills")?.v[0]
					.boundVariables.color.id,
			).toBe("vfill");
			expect(
				node.ranges.filter((x) => x.s === 5).map((x) => x.method),
			).toContain("fontSize");
			const codes = r.warnings.map((w: Any) => w.code);
			if (detach) expect(codes).toContain("TEXT_STYLE_DETACHED");
			else {
				expect(codes).not.toContain("TEXT_STYLE_DETACHED");
				expect(r.textStyles).toBe(1);
			}
		}
	});

	it("a styled run whose style can't be applied keeps its own typography in the fallback font (review)", async () => {
		const BRAND = { family: "Brand", style: "Bold" };
		for (const cause of ["font-failed", "style-deleted"] as const) {
			const { figma, host } = setup(
				cause === "font-failed"
					? { failingFonts: ["Brand|Bold"] }
					: { missingTextStyles: ["S:h1"] },
			);
			figma.textStyles.push({ id: "S:h1", name: "Heading/H1", fontName: BRAND });
			const ops: BuildOp[] = [
				section(),
				frame("root", "@c", box(0, 0, 600, 300)),
				text("heading", "root", "Big title", [
					run(0, 9, {
						font: BRAND,
						size: 48,
						lh: { unit: "PIXELS", value: 56 },
						ls: -0.5,
						textStyleId: "S:h1",
					}),
				]),
			];
			const r = await exec(
				host,
				BUILD_CHUNK_SCRIPT(chunkPayload(figma, ops, { fonts: [BRAND, INTER] })),
			);
			const node = figma.byName("heading") as MockNode;
			const at = (m: string) => node.ranges.find((x) => x.method === m && x.s === 0)?.v;
			expect([cause, at("fontSize")]).toEqual([cause, 48]);
			expect(at("lineHeight")).toEqual({ unit: "PIXELS", value: 56 });
			expect(at("letterSpacing")).toEqual({ unit: "PIXELS", value: -0.5 });
			expect(at("fontName")).toEqual(cause === "font-failed" ? INTER : BRAND);
			expect(node.ranges.some((x) => x.method === "textStyleId")).toBe(false);
			expect(r.textStyles).toBe(0);
			expect(r.warnings.map((w: Any) => w.code)).toContain("TEXT_STYLE_DETACHED");
		}
	});

	it("a styled run with a custom underline gets the decoration details after the style", async () => {
		const { figma, host } = setup();
		figma.textStyles.push({ id: "S:link", name: "Link", fontName: INTER });
		const ops: BuildOp[] = [
			section(),
			frame("root", "@c", box(0, 0, 400, 300)),
			text("link", "root", "Read more", [
				run(0, 9, {
					textStyleId: "S:link",
					deco: "UNDERLINE",
					decoStyle: "DOTTED",
					decoColor: solid(1, 0, 0),
				}),
			]),
		];
		await exec(host, BUILD_CHUNK_SCRIPT(chunkPayload(figma, ops)));
		const node = figma.byName("link") as MockNode;
		const methods = node.ranges.map((x) => x.method);
		expect(methods.indexOf("textDecorationStyle")).toBeGreaterThan(methods.indexOf("textStyleId"));
		expect(methods).toContain("textDecorationColor");
	});

	it("reports every font that failed to load, with the runs drawn in the fallback", async () => {
		const A = { family: "A", style: "Bold" };
		const B = { family: "B", style: "Regular" };
		const { figma, host } = setup({ failingFonts: ["A|Bold", "B|Regular"] });
		const ops: BuildOp[] = [
			section(),
			frame("root", "@c", box(0, 0, 400, 300)),
			text("t1", "root", "aaa bbb", [run(0, 3, { font: A }), run(3, 7, { font: B })]),
			text("t2", "root", "bbb", [run(0, 3, { font: B })]),
		];
		const r = await exec(
			host,
			BUILD_CHUNK_SCRIPT(chunkPayload(figma, ops, { fonts: [A, B, INTER] })),
		);
		expect(r.fontsFailed).toEqual({ "A Bold": 1, "B Regular": 2 });
	});

	it("a placement parent deleted before the chunk → fatal 'parent', nothing built", async () => {
		const { figma, host } = setup();
		const board = figma.addNode("FRAME", "Board", figma.currentPage);
		const ops: BuildOp[] = [frame("root", "@parent", box(0, 0, 400, 300), { tag: true })];
		board.remove();
		const r = await exec(
			host,
			BUILD_CHUNK_SCRIPT(chunkPayload(figma, ops, { parentId: board.id })),
		);
		expect(r.fatal).toBe("parent");
		expect(r.created).toBe(0);
		expect(figma.tagged()).toEqual([]);
	});

	it("a chunk still loading fonts when both cleanup passes ran builds nothing (the flag outlives cleanup)", async () => {
		let release: () => void = () => undefined;
		const fontGate = new Promise<void>((res) => {
			release = res;
		});
		const { figma, host } = setup({ fontGate });
		const ops: BuildOp[] = [section(), frame("root", "@c", box(80, 80, 400, 300))];
		const pending = host.run(BUILD_CHUNK_SCRIPT(chunkPayload(figma, ops)));
		await new Promise((r) => setTimeout(r, 10));
		expect(await exec(host, CLEANUP_SCRIPT({ ...pin(figma), importId: "imp1", last: false }))).toEqual({ removed: 0 });
		expect(await exec(host, CLEANUP_SCRIPT({ ...pin(figma), importId: "imp1", last: true }))).toEqual({ removed: 0 });
		release();
		const env = await pending;
		expect(env.result.cancelled).toBe(true);
		expect(env.result.created).toBe(0);
		expect(figma.tagged()).toEqual([]);
		expect(figma.currentPage.children).toEqual([]);
	});

	it("applies explicit modes on a root created in chunk 2", async () => {
		const { figma, host } = setup();
		figma.collections_.set("col", {
			id: "col",
			name: "Theme",
			modes: [],
			defaultModeId: "light",
		});
		const first = await exec(
			host,
			BUILD_CHUNK_SCRIPT(
				chunkPayload(
					figma,
					[
						section(),
						frame("r0", "@c", box(80, 80, 400, 300), {
							root: true,
							explicitModes: [{ collectionId: "col", modeId: "dark" }],
						}),
					],
					{ collections: ["col"], chunk: { i: 1, n: 2 } },
				),
			),
		);
		const second = await exec(
			host,
			BUILD_CHUNK_SCRIPT(
				chunkPayload(
					figma,
					[
						frame("r1", "@c", box(600, 80, 390, 300), {
							root: true,
							explicitModes: [{ collectionId: "col", modeId: "dark" }],
						}),
					],
					{
						collections: ["col"],
						isFirst: false,
						chunk: { i: 2, n: 2 },
						parents: { "@c": first.ids["@c"] },
					},
				),
			),
		);
		const r0 = figma.nodes.get(first.ids.r0) as MockNode;
		const r1 = figma.nodes.get(second.ids.r1) as MockNode;
		expect(r0.explicitModes).toEqual({ col: "dark" });
		expect(r1.explicitModes).toEqual({ col: "dark" });
		expect(r1.parent?.id).toBe(first.ids["@c"]);
		expect(figma.commitUndoCount).toBe(1);
	});

	it("solid paints: css through figma.util.solidPaint, p3 with DISPLAY_P3, sRGB fallback when solidPaint throws", async () => {
		const css = { ...solid(1, 0, 0), css: "oklch(0.628 0.2577 29.23)" };
		const p3 = { ...solid(1, 0, 0), p3: { r: 1, g: 0, b: 0 } };
		for (const throws of [false, true]) {
			const { figma, host } = setup({ solidPaintThrows: throws });
			await exec(
				host,
				BUILD_CHUNK_SCRIPT(
					chunkPayload(figma, [
						section(),
						frame("a", "@c", box(0, 0, 10, 10), {
							fills: [css, p3, solid(0, 0.5, 1, 0.5)],
						}),
					]),
				),
			);
			const a = figma.byName("a") as MockNode;
			if (!throws) {
				expect(a.fills[0].via).toBe("css:oklch(0.628 0.2577 29.23)");
				expect(a.fills[1].via).toBe("space:DISPLAY_P3");
				expect(a.fills[2]).toEqual({
					type: "SOLID",
					color: { r: 0, g: 0.5, b: 1 },
					opacity: 0.5,
				});
			} else {
				expect(a.fills[0]).toEqual({
					type: "SOLID",
					color: { r: 1, g: 0, b: 0 },
					opacity: 1,
				});
				expect(a.fills[1]).toEqual({
					type: "SOLID",
					color: { r: 1, g: 0, b: 0 },
					opacity: 1,
				});
			}
		}
	});

	it("a failing op removes its half-built node; its children attach to the nearest ancestor, absolutely", async () => {
		const { figma, host } = setup();
		const ops: BuildOp[] = [
			section(),
			frame("root", "@c", box(0, 0, 800, 600), {
				layout: {
					mode: "VERTICAL",
					wrap: false,
					itemSpacing: 0,
					primaryAlign: "MIN",
					counterAlign: "MIN",
					padding: { top: 0, right: 0, bottom: 0, left: 0 },
					strokesIncludedInLayout: false,
				},
			}),
			{
				...frame("wrapper", "root", box(20, 30, 400, 200)),
				op: "text",
				characters: "x",
				runs: [],
				align: "LEFT",
				autoResize: "NONE",
			} as unknown as BuildOp,
			frame("child", "wrapper", box(5, 7, 100, 50), {
				child: { positioning: "AUTO", sizingH: "FIXED", sizingV: "FIXED" },
			}),
		];
		// The text op has no runs → no font → structural failure after createText().
		const p = chunkPayload(figma, ops, {
			fonts: [],
			fallbackFont: { family: "Missing", style: "Regular" },
		});
		figma.opts.failingFonts = ["Missing|Regular", "Inter|Regular"];
		const r = await exec(host, BUILD_CHUNK_SCRIPT(p));
		expect(r.errors.map((e: Any) => e.id)).toEqual(["wrapper"]);
		expect(r.failed).toEqual(["wrapper"]);
		expect(figma.currentPage.children.map((n) => n.name)).toEqual([
			"HTML import · example.com",
		]);
		const child = figma.byName("child") as MockNode;
		expect(child.parent?.name).toBe("root");
		expect(child.layoutPositioning).toBe("ABSOLUTE");
		expect([child.x, child.y]).toEqual([25, 37]);
		// The half-built text node was removed before it got its name.
		expect(figma.log).toContain("remove:");
	});

	it("an svg that fails becomes a placeholder rect with SVG_IMPORT_FAILED", async () => {
		const { figma, host } = setup({ svgFailMarker: "<broken" });
		const ops: BuildOp[] = [
			section(),
			frame("root", "@c", box(0, 0, 800, 600)),
			{
				op: "svg",
				id: "icon",
				parent: "root",
				name: "Logo",
				rel: box(10, 10, 24, 24),
				svg: "s1",
			},
			{
				op: "svg",
				id: "ok",
				parent: "root",
				name: "Ok",
				rel: box(40, 10, 48, 48),
				svg: "s2",
			},
		];
		const r = await exec(
			host,
			BUILD_CHUNK_SCRIPT(
				chunkPayload(figma, ops, {
					svgs: {
						s1: "<broken/>",
						s2: '<svg width="24" height="24"><path fill="rgb(255, 0, 0)"/></svg>',
					},
				}),
			),
		);
		expect(r.warnings.map((w: Any) => w.code)).toContain("SVG_IMPORT_FAILED");
		expect(figma.byName("⚠ Logo")?.parent?.name).toBe("root");
		const ok = figma.byName("Ok") as MockNode;
		expect([ok.width, ok.height]).toEqual([48, 48]);
	});

	it("binds svg vector colors from svgColorBindings", async () => {
		const { figma, host } = setup();
		figma.variables_.set("brand", {
			id: "brand",
			key: "k",
			name: "brand",
			variableCollectionId: "c",
			resolvedType: "COLOR",
			scopes: [],
			valuesByMode: {},
		});
		const ops: BuildOp[] = [
			section(),
			{
				op: "svg",
				id: "icon",
				parent: "@c",
				name: "Icon",
				rel: box(0, 0, 24, 24),
				svg: "s1",
			},
		];
		await exec(
			host,
			BUILD_CHUNK_SCRIPT(
				chunkPayload(figma, ops, {
					svgs: {
						s1: '<svg width="24" height="24"><path fill="rgb(255, 0, 0)"/></svg>',
					},
					vars: ["brand"],
					svgColorBindings: { "#ff0000ff": "brand" },
				}),
			),
		);
		const vec = (figma.byName("Icon") as MockNode).findAll()[0] as MockNode;
		expect(vec.fills[0].boundVariables.color.id).toBe("brand");
	});

	it("clears the white fill createNodeFromSvg gives its wrapping frame (live-results.md item 3)", async () => {
		const { figma, host } = setup();
		const ops: BuildOp[] = [
			section(),
			frame("dark", "@c", box(0, 0, 400, 80), { fills: [solid(0.05, 0.05, 0.1)] }),
			{ op: "svg", id: "icon", parent: "dark", name: "Menu", rel: box(10, 10, 24, 24), svg: "s1" },
		];
		const r = await exec(
			host,
			BUILD_CHUNK_SCRIPT(
				chunkPayload(figma, ops, {
					svgs: { s1: '<svg width="24" height="24"><path fill="rgb(255, 255, 255)"/></svg>' },
				}),
			),
		);
		expect(r.errors).toEqual([]);
		const icon = figma.byName("Menu") as MockNode;
		expect(icon.type).toBe("FRAME");
		// The frame itself is transparent; the icon's own shape keeps its color.
		expect(icon.fills).toEqual([]);
		expect((icon.findAll()[0] as MockNode).fills[0].color).toEqual({ r: 1, g: 1, b: 1 });
		expect(r.warnings.map((w: Any) => w.code)).not.toContain("PROP_FAILED:fills");
	});

	it("stops when cancelled, including a flag set during parentOf's await (no node created after it)", async () => {
		const figma = new MockFigma();
		const host = new PluginHost(figma);
		const first = await exec(
			host,
			BUILD_CHUNK_SCRIPT(
				chunkPayload(figma, [
					section(),
					frame("root", "@c", box(0, 0, 400, 300)),
				]),
			),
		);
		let cleanup: Promise<Any> | null = null;
		figma.opts.onGetNode = (id) => {
			if (id === first.ids.root && !cleanup)
				cleanup = host.run(
					CLEANUP_SCRIPT({ ...pin(figma), importId: "imp1", last: false }),
				);
		};
		const p = chunkPayload(
			figma,
			[
				frame("a", "root", box(0, 0, 10, 10)),
				frame("b", "root", box(0, 20, 10, 10)),
			],
			{
				isFirst: false,
				parents: { "@c": first.ids["@c"], root: first.ids.root },
			},
		);
		const before = figma.nodes.size;
		const r = await exec(host, BUILD_CHUNK_SCRIPT(p));
		await cleanup;
		expect(r.cancelled).toBe(true);
		expect(figma.byName("a")).toBeUndefined();
		expect(figma.nodes.size).toBe(before);
		// The first pass removed the Section; the cancel flag is still set.
		expect(figma.tagged()).toEqual([]);
		const again = await exec(host, BUILD_CHUNK_SCRIPT(p));
		expect(again.cancelled).toBe(true);
	});

	it("a removed container stops the chunk instead of building on the page", async () => {
		const { figma, host } = setup();
		const first = await exec(
			host,
			BUILD_CHUNK_SCRIPT(
				chunkPayload(figma, [
					section(),
					frame("root", "@c", box(0, 0, 400, 300)),
				]),
			),
		);
		(figma.nodes.get(first.ids["@c"]) as MockNode).remove();
		const r = await exec(
			host,
			BUILD_CHUNK_SCRIPT(
				chunkPayload(figma, [frame("late", "root", box(0, 0, 10, 10))], {
					isFirst: false,
					parents: { "@c": first.ids["@c"], root: first.ids.root },
				}),
			),
		);
		expect(r.cancelled).toBe(true);
		expect(figma.byName("late")).toBeUndefined();
		expect(figma.currentPage.children).toEqual([]);
	});

	it("children of a failed root never land loose on the page (section: false)", async () => {
		const { figma, host } = setup({ failingFonts: ["Inter|Regular"] });
		const ops: BuildOp[] = [
			{ ...text("root", "@page", "x", []), tag: true } as BuildOp,
			frame("kid", "root", box(0, 0, 10, 10)),
		];
		const r = await exec(
			host,
			BUILD_CHUNK_SCRIPT(
				chunkPayload(figma, ops, { fonts: [], fallbackFont: INTER }),
			),
		);
		expect(r.failed.sort()).toEqual(["kid", "root"]);
		expect(r.skipped).toBe(1);
		expect(figma.currentPage.children).toEqual([]);
	});

	it("FILE_CHANGED when figma.fileKey differs from P.fileKey or the page is gone", async () => {
		const { figma, host } = setup();
		expect(
			await exec(
				host,
				BUILD_CHUNK_SCRIPT({
					...chunkPayload(figma, [section()]),
					fileKey: "file-b",
				}),
			),
		).toEqual({
			error: { code: "FILE_CHANGED", now: "Test file" },
		});
		expect(
			await exec(
				host,
				BUILD_CHUNK_SCRIPT({
					...chunkPayload(figma, [section()]),
					pageId: "9:9",
				}),
			),
		).toEqual({
			error: { code: "FILE_CHANGED", reason: "page-deleted" },
		});
		// Without a fileKey the file name is compared.
		const noKey = new MockFigma({ fileKey: null, fileName: "Mine" });
		const h2 = new PluginHost(noKey);
		const p = chunkPayload(noKey, [section()]);
		expect((await exec(h2, BUILD_CHUNK_SCRIPT(p))).ids["@c"]).toBeDefined();
		noKey.root.name = "Renamed";
		expect((await exec(h2, BUILD_CHUNK_SCRIPT(p))).error.code).toBe(
			"FILE_CHANGED",
		);
	});

	it("rotated nodes get a relativeTransform about their origin", async () => {
		const { figma, host } = setup();
		await exec(
			host,
			BUILD_CHUNK_SCRIPT(
				chunkPayload(figma, [
					section(),
					frame("rot", "@c", box(100, 50, 40, 20), {
						rot: { angle: 90, ox: 20, oy: 10 },
					}),
				]),
			),
		);
		const n = figma.byName("rot") as MockNode;
		const m = n._relativeTransform as number[][];
		expect(m[0]?.[0]).toBeCloseTo(0);
		expect(m[1]?.[0]).toBeCloseTo(1);
		// The origin (20,10) maps to (120, 60) in the parent.
		const ox =
			(m[0] as number[])[0] * 20 +
			(m[0] as number[])[1] * 10 +
			(m[0] as number[])[2];
		const oy =
			(m[1] as number[])[0] * 20 +
			(m[1] as number[])[1] * 10 +
			(m[1] as number[])[2];
		expect(ox).toBeCloseTo(120);
		expect(oy).toBeCloseTo(60);
	});
});

describe("FINALIZE_SCRIPT", () => {
	it("sets HUG post-order, itemReverseZIndex, moves fixed children last, fits the section, clears the registry, commits undo", async () => {
		const { figma, host } = setup();
		const stack = (mode: "HORIZONTAL" | "VERTICAL") => ({
			mode,
			wrap: false,
			itemSpacing: 0,
			primaryAlign: "MIN" as const,
			counterAlign: "MIN" as const,
			padding: { top: 0, right: 0, bottom: 0, left: 0 },
			strokesIncludedInLayout: false,
		});
		const ops: BuildOp[] = [
			section(),
			frame("root", "@c", box(80, 80, 1000, 800), {
				root: true,
				layout: stack("VERTICAL"),
			}),
			frame("fixedBtn", "root", box(900, 700, 50, 50), {
				child: {
					positioning: "ABSOLUTE",
					sizingH: "FIXED",
					sizingV: "FIXED",
					constraints: { horizontal: "MAX", vertical: "MAX" },
				},
			}),
			frame("outer", "root", box(0, 0, 500, 100), {
				layout: stack("HORIZONTAL"),
				child: { positioning: "AUTO", sizingH: "FIXED", sizingV: "FIXED" },
			}),
			frame("inner", "outer", box(0, 0, 200, 100), {
				layout: stack("VERTICAL"),
				child: { positioning: "AUTO", sizingH: "FIXED", sizingV: "FIXED" },
			}),
		];
		const b = await exec(host, BUILD_CHUNK_SCRIPT(chunkPayload(figma, ops)));
		const root = figma.nodes.get(b.ids.root) as MockNode;
		expect(root.children.map((c) => c.name)).toEqual(["fixedBtn", "outer"]);
		const fin: FinalizePayload = {
			...pin(figma),
			importId: "imp1",
			entries: [
				{ fid: b.ids.inner, childH: "HUG", ownV: true },
				{ fid: b.ids.outer, ownH: true, itemReverseZIndex: true },
			],
			fixed: [{ root: b.ids.root, ids: [b.ids.fixedBtn] }],
			reference: [
				{
					root: b.ids.root,
					tiles: [{ imageHash: "h1", rel: box(0, 0, 1000, 800) }],
				},
			],
			section: b.ids["@c"],
			sectionPadding: 80,
			roots: [b.ids.root],
		};
		const r = await exec(host, FINALIZE_SCRIPT(fin));
		const inner = figma.nodes.get(b.ids.inner) as MockNode;
		const outer = figma.nodes.get(b.ids.outer) as MockNode;
		expect(figma.log.indexOf(`sizingH:inner:HUG`)).toBeLessThan(
			figma.log.indexOf(`sizingH:outer:HUG`),
		);
		expect(inner.layoutSizingVertical).toBe("HUG");
		expect(outer.itemReverseZIndex).toBe(true);
		expect(root.children.map((c) => c.name)).toEqual([
			"Reference (browser screenshot)",
			"outer",
			"fixedBtn",
		]);
		expect(root.numberOfFixedChildren).toBe(1);
		const ref = root.children[0] as MockNode;
		expect([ref.visible, ref.locked, ref.layoutPositioning]).toEqual([
			false,
			true,
			"ABSOLUTE",
		]);
		expect(ref.children[0]?.fills[0]).toEqual({
			type: "IMAGE",
			imageHash: "h1",
			scaleMode: "FILL",
		});
		const sec = figma.nodes.get(b.ids["@c"]) as MockNode;
		expect([sec.width, sec.height]).toEqual([1160, 960]);
		expect(r.frames[b.ids.root]).toEqual({ w: 1000, h: 800 });
		expect(r.zoomed).toBe(true);
		expect(figma.zoomed[0]?.[0]).toBe(sec);
		expect(figma.commitUndoCount).toBe(2);
		expect(
			await host.run(
				"return globalThis.__fhImport && Object.keys(globalThis.__fhImport)",
			),
		).toMatchObject({ result: [] });
	});

	it("doesn't zoom when the import landed on another page", async () => {
		const { figma, host } = setup();
		const probed = figma.currentPage;
		const b = await exec(
			host,
			BUILD_CHUNK_SCRIPT(chunkPayload(figma, [section()])),
		);
		figma.currentPage = figma.addPage("Other");
		const r = await exec(
			host,
			FINALIZE_SCRIPT({
				...pin(figma, probed),
				importId: "imp1",
				entries: [],
				fixed: [],
				reference: [],
				section: b.ids["@c"],
				sectionPadding: 80,
				roots: [],
			}),
		);
		expect(r.zoomed).toBe(false);
	});
});

describe("CLEANUP_SCRIPT", () => {
	it("removes tagged nodes by plugin data even without returned ids, skips nested tagged nodes, sets the flag", async () => {
		const { figma, host } = setup();
		await exec(
			host,
			BUILD_CHUNK_SCRIPT(
				chunkPayload(figma, [
					section(),
					frame("root", "@c", box(80, 80, 100, 100), { tag: true }),
				]),
			),
		);
		const mine = figma.addNode("FRAME", "Person's work", figma.currentPage);
		const other = figma.addNode("FRAME", "Other import", figma.currentPage);
		other.setPluginData("fhImport", "someone-else");
		const r = await exec(
			host,
			CLEANUP_SCRIPT({ ...pin(figma), importId: "imp1", last: false }),
		);
		expect(r).toEqual({ removed: 1 });
		expect(figma.currentPage.children.map((n) => n.name)).toEqual([
			mine.name,
			other.name,
		]);
		expect((await host.run("return globalThis.__fhImport.imp1")).result).toBe(
			"cancelled",
		);
		await exec(
			host,
			CLEANUP_SCRIPT({ ...pin(figma), importId: "imp1", last: true }),
		);
		// The last pass keeps the flag too: a chunk still awaiting fonts must find it (review).
		expect((await host.run("return globalThis.__fhImport.imp1")).result).toBe(
			"cancelled",
		);
	});

	it("removes section:false roots placed in a parent frame", async () => {
		const { figma, host } = setup();
		const parent = figma.addNode("FRAME", "Board", figma.currentPage);
		const ops: BuildOp[] = [
			frame("r0", "@parent", box(0, 0, 100, 100), { tag: true }),
			frame("r1", "@parent", box(200, 0, 100, 100), { tag: true }),
			frame("kid", "r0", box(0, 0, 10, 10)),
		];
		const b = await exec(
			host,
			BUILD_CHUNK_SCRIPT(chunkPayload(figma, ops, { parentId: parent.id })),
		);
		expect(parent.children.map((n) => n.name)).toEqual(["r0", "r1"]);
		expect(b.ids.r0).toBeDefined();
		const r = await exec(
			host,
			CLEANUP_SCRIPT({ ...pin(figma), importId: "imp1", last: true }),
		);
		expect(r.removed).toBe(2);
		expect(parent.children).toEqual([]);
	});

	it("checks tagged top-level nodes on the current page when it isn't the target page", async () => {
		const { figma, host } = setup();
		const target = figma.currentPage;
		figma.currentPage = figma.addPage("Other");
		const stray = figma.addNode("FRAME", "stray", figma.currentPage);
		stray.setPluginData("fhImport", "imp1");
		const r = await exec(
			host,
			CLEANUP_SCRIPT({ ...pin(figma, target), importId: "imp1", last: true }),
		);
		expect(r.removed).toBe(1);
	});
});

describe("EXPORT_SCRIPT", () => {
	it("exports a frame at the comparison width", async () => {
		const { figma, host } = setup();
		const f = figma.addNode("FRAME", "Desk", figma.currentPage);
		f.width = 1024;
		f.height = 20000;
		const r = await exec(
			host,
			EXPORT_SCRIPT({ ...pin(figma), nodeId: f.id, width: 512 }),
		);
		expect(r).toMatchObject({ width: 512, height: 10000, tall: true });
		expect(Buffer.from(r.b64, "base64")[1]).toBe(80);
		expect(figma.log).toContain("export:Desk:512");
		expect(
			(
				await exec(
					host,
					EXPORT_SCRIPT({ ...pin(figma), nodeId: "9:9", width: 512 }),
				)
			).error.reason,
		).toBe("node-deleted");
	});

	it("narrows a tall frame's export to keep it under maxHeight, never below minWidth", async () => {
		const { figma, host } = setup();
		const f = figma.addNode("FRAME", "Tall", figma.currentPage);
		f.width = 1024;
		f.height = 20000;
		const r = await exec(
			host,
			EXPORT_SCRIPT({
				...pin(figma),
				nodeId: f.id,
				width: 512,
				maxHeight: 8192,
				minWidth: 256,
			}),
		);
		// 20000 px at 512 wide is 10000 tall; 419 wide keeps it at ≤ 8192.
		expect(r).toMatchObject({ width: 419, tall: false });
		expect(r.height).toBeLessThanOrEqual(8192);
		expect(figma.log).toContain("export:Tall:419");
		const g = figma.addNode("FRAME", "Very tall", figma.currentPage);
		g.width = 240;
		g.height = 40000;
		const s = await exec(
			host,
			EXPORT_SCRIPT({
				...pin(figma),
				nodeId: g.id,
				width: 512,
				maxHeight: 8192,
				minWidth: 256,
			}),
		);
		expect(s).toMatchObject({ width: 256, tall: true });
		const short = figma.addNode("FRAME", "Short", figma.currentPage);
		short.width = 1440;
		short.height = 900;
		const t = await exec(
			host,
			EXPORT_SCRIPT({
				...pin(figma),
				nodeId: short.id,
				width: 512,
				maxHeight: 8192,
				minWidth: 256,
			}),
		);
		expect(t).toMatchObject({ width: 512, height: 320, tall: false });
	});
});

describe("payload encoding and syntax", () => {
	it("adversarial strings round-trip exactly", async () => {
		const nasty =
			// biome-ignore lint/suspicious/noTemplateCurlyInString: the literal `${` is the point of the case.
			"a */ b `c` ${d} </script> \u2028 \u2029 \"q\" 'q' \\ \n\t end";
		const payload = {
			name: nasty,
			list: [nasty],
			obj: JSON.parse('{"__proto__": {"x": 1}, "k": "v"}'),
		};
		const code = `${encodePayload("probe", payload)}return P;`;
		expect(code.startsWith("// HTML import: probe\n")).toBe(true);
		expect(/[\u2028\u2029]/.test(code)).toBe(false);
		const { host } = setup();
		const r = await exec(host, code);
		expect(r.name).toBe(nasty);
		expect(r.list[0]).toBe(nasty);
		expect(Object.keys(r.obj)).toEqual(["__proto__", "k"]);
		expect(r.obj.__proto__).toEqual({ x: 1 });
		expect(({} as Any).x).toBeUndefined();
	});

	it("labels can't break out of the comment line", () => {
		const code = encodePayload("x\nreturn 1;//", {});
		expect(code.split("\n")[0]).toBe("// HTML import: x return 1;//");
	});

	it("a label that would trip the sandbox's source check loses the characters that make it", () => {
		for (const label of ["x import(y)", "eval (z)", "a <!-- b", "c --> d", "import // e", "import/* f"]) {
			const code = encodePayload(label, {});
			expect(sandboxSourceProblem(code)).toBeNull();
			expect(code.startsWith("// HTML import: ")).toBe(true);
		}
		// Ordinary labels are left as they are.
		expect(encodePayload("cleanup (first pass)", {}).split("\n")[0]).toBe("// HTML import: cleanup (first pass)");
		expect(encodePayload("build chunk 3/12", {}).split("\n")[0]).toBe("// HTML import: build chunk 3/12");
	});

	it("every script starts with its label and parses as ES2017 inside the code.js wrapper", () => {
		const f = new MockFigma();
		const p = pin(f);
		const scripts = [
			PROBE_SCRIPT({
				fonts: true,
				parentId: "1:2",
				ds: {
					textStyles: true,
					effectStyles: true,
					importLibrary: true,
					maxLibraryVariables: 10,
				},
			}),
			IMAGES_SCRIPT({ ...p, items: [] }),
			BUILD_CHUNK_SCRIPT(
				chunkPayload(f, [section()], { chunk: { i: 3, n: 12 } }),
			),
			FINALIZE_SCRIPT({
				...p,
				importId: "x",
				entries: [],
				fixed: [],
				reference: [],
				section: null,
				sectionPadding: 80,
				roots: [],
			}),
			CLEANUP_SCRIPT({ ...p, importId: "x", last: true }),
			EXPORT_SCRIPT({ ...p, nodeId: "1:1", width: 512 }),
		];
		expect(scripts.map((s) => s.split("\n")[0])).toEqual([
			"// HTML import: probe",
			"// HTML import: images",
			"// HTML import: build chunk 3/12",
			"// HTML import: finalize",
			"// HTML import: cleanup",
			"// HTML import: export",
		]);
		for (const s of scripts) expect(es2017Problems(s)).toEqual([]);
	});
});

describe("Figma's sandbox source check (live-results.md item 1: `import(` is refused even inside a string)", () => {
	// Everything the scanner refuses (realms-shim: import/eval followed by `(`, `//` or `/*`, and
	// `<!--` / `-->`), in the spellings real pages use.
	const NASTY = [
		"const m = await import('./mod.js');",
		'React.lazy(() => import ("./Page"))',
		"click import (beta)",
		"eval(code); eval /* x */; import// c; import /* d */",
		"<!--! Font Awesome Free --> then an arrow -->",
		"IMPORT( Eval(",
	].join(" | ");
	const FILE = "Site import (v2) <!-- draft -->";

	it("the mock refuses what Figma refuses, so every script test exercises the rule", async () => {
		const host = new PluginHost(new MockFigma());
		const env = await host.run('const s = "await import(x)";\nreturn s;');
		expect(env).toEqual({ success: false, error: "Syntax error: possible import expression rejected around line 2" });
		expect((await host.run('return "a --> b";')).error).toMatch(/^Syntax error: possible html comment syntax rejected/);
		// And the strings below really would trip it if sent the old way (double JSON only).
		expect(sandboxSourceProblem(JSON.stringify(JSON.stringify({ t: NASTY })))).not.toBeNull();
		expect(sandboxSourceProblem(JSON.stringify(JSON.stringify(FILE)))).not.toBeNull();
	});

	it("page text, layer names, SVG markup, image ids and the file name never trip it, and arrive exactly", async () => {
		// No fileKey: every later script compares the file NAME, so a name that arrived changed
		// would show up as FILE_CHANGED.
		const figma = new MockFigma({ fileName: FILE, fileKey: null });
		const host = new PluginHost(figma);
		const p = pin(figma);
		expect(p.fileName).toBe(FILE);
		const svg = `<svg width="24" height="24"><!-- ${NASTY} --><path fill="rgb(1, 2, 3)" d="M0 0"/></svg>`;
		const ops: BuildOp[] = [
			section({ name: `HTML import · ${NASTY}` }),
			frame("root", "@c", box(0, 0, 800, 600), { name: `frame ${NASTY}` }),
			text("t", "root", NASTY, [run(0, NASTY.length)], { name: `text ${NASTY}` }),
			{ op: "svg", id: "i", parent: "root", name: `svg ${NASTY}`, rel: box(10, 10, 24, 24), svg: "s1" },
		];
		const wrapped = (code: string) => `(async function() {\n${code}\n})()`;
		const runChecked = async (name: string, code: string): Promise<Any> => {
			expect([name, sandboxSourceProblem(wrapped(code))]).toEqual([name, null]);
			const env = await host.run(code);
			expect([name, env.success, env.error]).toEqual([name, true, undefined]);
			expect([name, env.result?.error]).toEqual([name, undefined]);
			return env.result;
		};

		await runChecked("probe", PROBE_SCRIPT({ fonts: true }));
		const images = await runChecked(
			"images",
			IMAGES_SCRIPT({ ...p, items: [{ id: NASTY, b64: "import//AAAAeval//AA" }] }),
		);
		expect(Object.keys(images.hashes)).toEqual([NASTY]);
		const build = await runChecked(
			"build",
			BUILD_CHUNK_SCRIPT(chunkPayload(figma, ops, { importId: NASTY, svgs: { s1: svg } })),
		);
		expect(build.errors).toEqual([]);
		expect(figma.byName(`HTML import · ${NASTY}`)?.type).toBe("SECTION");
		expect(figma.byName(`frame ${NASTY}`)?.type).toBe("FRAME");
		expect(figma.byName(`svg ${NASTY}`)?.type).toBe("FRAME");
		const t = figma.byName(`text ${NASTY}`) as MockNode;
		expect(t.characters).toBe(NASTY);
		const rootId = build.ids.root as string;
		const fin = await runChecked(
			"finalize",
			FINALIZE_SCRIPT({ ...p, importId: NASTY, entries: [], fixed: [], reference: [], section: null, sectionPadding: 80, roots: [rootId] }),
		);
		expect(fin.frames[rootId]).toEqual({ w: 800, h: 600 });
		const exp = await runChecked("export", EXPORT_SCRIPT({ ...p, nodeId: rootId, width: 400 }));
		expect(exp.width).toBe(400);
		const clean = await runChecked("cleanup", CLEANUP_SCRIPT({ ...p, importId: NASTY, last: true }));
		expect(clean.removed).toBe(1);
		expect(figma.byName(`HTML import · ${NASTY}`)).toBeUndefined();
	});

	it("adversarial payloads still round-trip byte for byte through the rewrite", async () => {
		const values = [NASTY, FILE, "((()))", "<<!---->>", "a/b//c/*d*/", "import\u00a0(x)", "eval\u2028/x", "\\u0028 literal"];
		const code = `${encodePayload("probe", { values })}return P;`;
		expect(sandboxSourceProblem(code)).toBeNull();
		const r = await exec(new PluginHost(new MockFigma()), code);
		expect(r.values).toEqual(values);
	});
});
