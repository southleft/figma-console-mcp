/**
 * Where new nodes land.
 *
 * The Plugin API creates every node (figma.createFrame(),
 * component.createInstance(), node.clone()) on figma.currentPage: the page
 * open in Figma. In a side-by-side test that was another agent's page, and
 * with no target option every build script had to re-parent each node itself.
 *
 *  - figma_execute takes parentId: nodes the script leaves at the top of the
 *    open page are moved there when it ends, and the page isn't switched.
 *  - figma_clone_node places the copy next to the original (or in parentId);
 *    it used to leave it on whatever page was open.
 *
 * The scripts are run for real against a small scene graph that follows the
 * API's rule: created and cloned nodes start on the current page.
 */
import { SANDBOX_REJECTED_SOURCE } from "../src/core/html-import/sandbox-source";
import { CLONE_NODE_BODY, analyzeExecuteResult, registerWriteTools, wrapWithParent } from "../src/core/write-tools";

type N = any;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function scene() {
	let seq = 100;
	const byId = new Map<string, N>();
	const detach = (n: N) => {
		if (n.parent) n.parent.children = n.parent.children.filter((c: N) => c !== n);
		n.parent = null;
	};
	const make = (type: string, name: string, id = `${++seq}:1`): N => {
		const n: N = { id, type, name, parent: null, x: 0, y: 0, children: [] as N[] };
		byId.set(id, n);
		if (type === "TEXT" || type === "RECTANGLE") delete n.children;
		else {
			n.appendChild = (c: N) => {
				if (n.locked) throw new Error("Cannot move node. New parent is an instance or is inside of an instance");
				detach(c);
				n.children = [...n.children, c];
				c.parent = n;
			};
			n.insertChild = (i: number, c: N) => {
				if (n.locked) throw new Error("Cannot move node. New parent is an instance or is inside of an instance");
				detach(c);
				const kids = [...n.children];
				kids.splice(i, 0, c);
				n.children = kids;
				c.parent = n;
			};
		}
		n.remove = () => {
			detach(n);
			byId.delete(n.id);
		};
		// The API's rule: a copy starts on the current page, wherever the original is.
		n.clone = () => {
			const copy = make(n.type, n.name);
			copy.x = n.x;
			copy.y = n.y;
			figma.currentPage.appendChild(copy);
			return copy;
		};
		return n;
	};
	const page = (name: string, id: string) => {
		const p = make("PAGE", name, id);
		p.loadAsync = jest.fn(async () => {});
		return p;
	};
	const viewed = page("Someone else's page", "0:1");
	const target = page("My screens", "0:2");
	const figma: N = {
		currentPage: viewed,
		getNodeByIdAsync: async (id: string) => byId.get(id) ?? null,
		createFrame: () => {
			const f = make("FRAME", "Frame");
			figma.currentPage.appendChild(f);
			return f;
		},
		createText: () => {
			const t = make("TEXT", "Text");
			figma.currentPage.appendChild(t);
			return t;
		},
	};
	// What was already on the open page.
	const existing = make("FRAME", "Their work", "1:1");
	viewed.appendChild(existing);
	return { figma, viewed, target, existing, make, byId };
}
const run = (code: string, figma: N) => new AsyncFunction("figma", code)(figma);
const names = (n: N) => n.children.map((c: N) => c.name);

describe("figma_execute with parentId (wrapWithParent)", () => {
	it("without it, created nodes land on the page that happens to be open", async () => {
		const s = scene();
		await run(`const f = figma.createFrame(); f.name = "Header"; return f.id;`, s.figma);
		expect(names(s.viewed)).toEqual(["Their work", "Header"]);
		expect(names(s.target)).toEqual([]);
	});

	it("moves what the script creates into the target page, and leaves the open page as it was", async () => {
		const s = scene();
		const code = `const header = figma.createFrame(); header.name = "Header";
const title = figma.createText(); title.name = "Title"; header.appendChild(title);
const body = figma.createFrame(); body.name = "Body";
return { header: header.id, body: body.id };`;
		const out = await run(wrapWithParent(code, "0:2"), s.figma);
		expect(names(s.target)).toEqual(["Header", "Body"]);
		expect(names(s.target.children[0])).toEqual(["Title"]);
		expect(names(s.viewed)).toEqual(["Their work"]);
		expect(s.figma.currentPage).toBe(s.viewed); // never switched
		expect(out.result).toEqual({ header: s.target.children[0].id, body: s.target.children[1].id });
		expect(out.__figmaConsolePlacement).toEqual({
			parentId: "0:2",
			parentName: "My screens",
			parentType: "PAGE",
			fromPage: "Someone else's page",
			moved: [s.target.children[0].id, s.target.children[1].id],
			notMoved: [],
		});
		expect(s.target.loadAsync).toHaveBeenCalled();
	});

	it("takes a frame or section as the target too, and leaves alone what the script placed itself", async () => {
		const s = scene();
		const root = s.make("FRAME", "Screen", "5:1");
		s.target.appendChild(root);
		const elsewhere = s.make("FRAME", "Elsewhere", "5:2");
		s.target.appendChild(elsewhere);
		const code = `const a = figma.createFrame(); a.name = "A";
const b = figma.createFrame(); b.name = "B"; (await figma.getNodeByIdAsync("5:2")).appendChild(b);
return 1;`;
		const out = await run(wrapWithParent(code, "5:1"), s.figma);
		expect(names(root)).toEqual(["A"]);
		expect(names(elsewhere)).toEqual(["B"]);
		expect(out.__figmaConsolePlacement.moved).toHaveLength(1);
	});

	it("moves partial work when the script throws, and still throws", async () => {
		const s = scene();
		const code = `const a = figma.createFrame(); a.name = "Half built"; throw new Error("font not loaded");`;
		await expect(run(wrapWithParent(code, "0:2"), s.figma)).rejects.toThrow("font not loaded");
		expect(names(s.target)).toEqual(["Half built"]);
		expect(names(s.viewed)).toEqual(["Their work"]);
	});

	it("refuses a target that doesn't exist or can't hold nodes, before running anything", async () => {
		const s = scene();
		const label = s.make("TEXT", "Label", "6:1");
		s.target.appendChild(label);
		const code = `figma.createFrame(); return 1;`;
		await expect(run(wrapWithParent(code, "9:9"), s.figma)).rejects.toThrow("parentId 9:9 was not found in this file.");
		await expect(run(wrapWithParent(code, "6:1"), s.figma)).rejects.toThrow("parentId 6:1 is a TEXT, which cannot hold other nodes. Pass a page, section or frame.");
		expect(names(s.viewed)).toEqual(["Their work"]);
	});

	it("reports nodes it couldn't move instead of losing track of them", async () => {
		const s = scene();
		const inside = s.make("FRAME", "Inside an instance", "7:1");
		inside.locked = true;
		s.target.appendChild.call(s.target, inside);
		const out = await run(wrapWithParent(`const a = figma.createFrame(); a.name = "A"; return a.id;`, "7:1"), s.figma);
		expect(out.__figmaConsolePlacement.moved).toEqual([]);
		expect(out.__figmaConsolePlacement.notMoved).toEqual([{ id: out.result, name: "A", error: expect.stringMatching(/inside of an instance/) }]);
		expect(names(s.viewed)).toEqual(["Their work", "A"]);
	});

	it("does nothing extra when the target is the open page", async () => {
		const s = scene();
		const out = await run(wrapWithParent(`figma.createFrame(); return "ok";`, "0:1"), s.figma);
		expect(out.__figmaConsolePlacement.moved).toEqual([]);
		expect(names(s.viewed)).toEqual(["Their work", "Frame"]);
	});

	it("keeps code that ends in a comment, or returns nothing, working", async () => {
		const s = scene();
		const out = await run(wrapWithParent(`figma.createFrame(); // done`, "0:2"), s.figma);
		expect(out.result).toBeUndefined();
		expect(names(s.target)).toEqual(["Frame"]);
	});
});

describe("figma_clone_node (CLONE_NODE_BODY)", () => {
	const clone = (figma: N, P: { nodeId: string; parentId: string | null }) => run(`const P = ${JSON.stringify(P)};\n${CLONE_NODE_BODY}`, figma);

	it("puts the copy right after the original, in its parent — not on the open page", async () => {
		const s = scene();
		const row = s.make("FRAME", "Row", "8:1");
		s.target.appendChild(row);
		const first = s.make("FRAME", "Card", "8:2");
		const last = s.make("FRAME", "Last", "8:3");
		row.appendChild(first);
		row.appendChild(last);
		const out = await clone(s.figma, { nodeId: "8:2", parentId: null });
		expect(names(row)).toEqual(["Card", "Card", "Last"]);
		expect(row.children[1].id).toBe(out.id);
		expect(out).toMatchObject({ name: "Card", parent: { id: "8:1", name: "Row", type: "FRAME" }, page: "My screens" });
		expect(names(s.viewed)).toEqual(["Their work"]);
	});

	it("puts the copy in parentId when given", async () => {
		const s = scene();
		const card = s.make("FRAME", "Card", "8:2");
		s.viewed.appendChild(card);
		const out = await clone(s.figma, { nodeId: "8:2", parentId: "0:2" });
		expect(names(s.target)).toEqual(["Card"]);
		expect(out.page).toBe("My screens");
		expect(names(s.viewed)).toEqual(["Their work", "Card"]);
	});

	it("removes the copy and says why when it can't be placed", async () => {
		const s = scene();
		const locked = s.make("FRAME", "Button", "8:1");
		s.target.appendChild(locked);
		const inner = s.make("FRAME", "Form", "8:2");
		locked.appendChild(inner);
		locked.locked = true;
		await expect(clone(s.figma, { nodeId: "8:2", parentId: null })).rejects.toThrow(/Could not place the copy in FRAME "Button".*Pass parentId to put it somewhere else\./);
		expect(names(s.viewed)).toEqual(["Their work"]); // no stray copy left behind
		await expect(clone(s.figma, { nodeId: "1:404", parentId: null })).rejects.toThrow("Node not found: 1:404");
		await expect(clone(s.figma, { nodeId: "8:2", parentId: "1:404" })).rejects.toThrow("parentId 1:404 was not found in this file.");
	});
});

describe("tools", () => {
	function setup(executeResult: any) {
		const tools: Record<string, { description: string; schema: any; handler: (a: any) => Promise<any> }> = {};
		const server = {
			registerTool: (name: string, cfg: any, handler: any) => (tools[name] = { description: cfg.description, schema: cfg.inputSchema?.shape ?? cfg.inputSchema, handler }),
		};
		const connector = { executeCodeViaUI: jest.fn(async () => executeResult), cloneNode: jest.fn() };
		registerWriteTools(server as any, async () => connector as any);
		return { tools, connector };
	}
	const parse = (r: any) => JSON.parse(r.content[0].text);

	it("figma_execute wraps the code only when parentId is given, and unwraps the result", async () => {
		const envelope = { __figmaConsolePlacement: { parentId: "0:2", parentName: "My screens", parentType: "PAGE", fromPage: "Other", moved: ["9:1"], notMoved: [] }, result: [] };
		const { tools, connector } = setup({ success: true, result: envelope, resultAnalysis: { type: "object", warning: null }, fileContext: { fileName: "F", fileKey: "k" } });
		const out = parse(await tools.figma_execute.handler({ code: "return [];", timeout: 5000, parentId: "0:2" }));
		expect((connector.executeCodeViaUI.mock.calls[0] as any[])[0]).toBe(wrapWithParent("return [];", "0:2"));
		expect(out.result).toEqual([]);
		expect(out.placement).toEqual({ parentId: "0:2", parentName: "My screens", parentType: "PAGE", fromPage: "Other", moved: ["9:1"] });
		// The analysis is of the script's own result, not of the envelope.
		expect(out.resultAnalysis).toMatchObject({ isEmpty: true, warning: expect.stringMatching(/empty array/) });

		connector.executeCodeViaUI.mockClear();
		await tools.figma_execute.handler({ code: "return 1;", timeout: 5000 });
		expect((connector.executeCodeViaUI.mock.calls[0] as any[])[0]).toBe("return 1;");
	});

	it("figma_execute and figma_instantiate_component say where new nodes land", () => {
		const { tools } = setup({ success: true, result: 1 });
		expect(tools.figma_execute.description).toMatch(/land on the page open in Figma \(figma\.currentPage\)/);
		expect(tools.figma_execute.description).toMatch(/Pass parentId/);
		expect(Object.keys(tools.figma_execute.schema)).toContain("parentId");
		expect(tools.figma_instantiate_component.description).toMatch(/without it the instance lands on the page open in Figma/);
	});

	it("figma_clone_node places the copy with a script and returns where it went", async () => {
		const placed = { id: "9:2", name: "Card", x: 0, y: 0, parent: { id: "8:1", name: "Row", type: "FRAME" }, page: "My screens" };
		const { tools, connector } = setup({ success: true, result: placed });
		const out = parse(await tools.figma_clone_node.handler({ nodeId: "8:2", parentId: "8:1" }));
		expect(out).toMatchObject({ success: true, clonedNode: placed });
		expect(connector.cloneNode).not.toHaveBeenCalled();
		const code = (connector.executeCodeViaUI.mock.calls[0] as any[])[0] as string;
		expect(code.startsWith('const P = {"nodeId":"8:2","parentId":"8:1"};')).toBe(true);
		expect(code).toContain(CLONE_NODE_BODY);
		expect(Object.keys(tools.figma_clone_node.schema)).toEqual(["nodeId", "parentId"]);
	});

	it("analyzeExecuteResult matches the plugin's warnings", () => {
		expect(analyzeExecuteResult(undefined).warning).toMatch(/undefined/);
		expect(analyzeExecuteResult(null).warning).toMatch(/null/);
		expect(analyzeExecuteResult({ count: 0 }).warning).toMatch(/nothing was found/);
		expect(analyzeExecuteResult({ id: "1:1" })).toEqual({ type: "object", isNull: false, isUndefined: false, isEmpty: false, warning: null });
	});

	it("neither script contains text Figma's sandbox refuses, whatever id is passed", () => {
		// A script whose text looks like an import or eval call is refused whole, even inside a string.
		expect(SANDBOX_REJECTED_SOURCE.test(wrapWithParent("return 1;", "0:2"))).toBe(false);
		expect(SANDBOX_REJECTED_SOURCE.test(wrapWithParent("return 1;", "import (x) eval(y) <!-- -->"))).toBe(false);
		expect(SANDBOX_REJECTED_SOURCE.test(CLONE_NODE_BODY)).toBe(false);
	});

	it("figma_clone_node keeps a hostile id from breaking the script", async () => {
		const { tools, connector } = setup({ success: true, result: { id: "1:1" } });
		await tools.figma_clone_node.handler({ nodeId: "import (1)", parentId: "eval(2)" });
		const code = (connector.executeCodeViaUI.mock.calls[0] as any[])[0] as string;
		expect(SANDBOX_REJECTED_SOURCE.test(code)).toBe(false);
		// The value is unchanged once the script is parsed.
		expect(new Function(`${code.split("\n")[0]} return P;`)()).toEqual({ nodeId: "import (1)", parentId: "eval(2)" });
	});
});
