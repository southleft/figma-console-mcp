/**
 * #211: figma_move_node on a child of an auto layout frame did nothing (auto
 * layout owns x/y) yet reported "Node moved to (x, y)" from the request.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { registerWriteTools } from "../src/core/write-tools";

const codeJs = readFileSync(join(__dirname, "..", "figma-desktop-bridge", "code.js"), "utf8");

/** The plugin's MOVE_NODE branch, runnable against a fake figma. */
function moveHandler() {
	const start = codeJs.indexOf("else if (msg.type === 'MOVE_NODE') {");
	expect(start).toBeGreaterThan(-1);
	let depth = 0;
	let end = -1;
	for (let i = codeJs.indexOf("{", start); i < codeJs.length; i++) {
		if (codeJs[i] === "{") depth++;
		else if (codeJs[i] === "}" && --depth === 0) { end = i + 1; break; }
	}
	const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
	return new AsyncFunction("msg", "figma", `if (false) {} ${codeJs.slice(start, end)}`);
}

function fakeFigma(parent: any, positioning: string) {
	const node: any = { id: "2:2", name: "Item", type: "RECTANGLE", x: 88, y: 16, parent, layoutPositioning: positioning };
	const posted: any[] = [];
	return { node, posted, figma: { getNodeByIdAsync: async () => node, ui: { postMessage: (m: any) => posted.push(m) } } };
}

describe("figma_move_node and auto layout (#211)", () => {
	const run = moveHandler();
	const msg = { type: "MOVE_NODE", requestId: "r", nodeId: "2:2", x: 0, y: 200 };

	it("refuses to move an auto-layout child, leaving it in place", async () => {
		const { node, posted, figma } = fakeFigma({ name: "F · row", layoutMode: "HORIZONTAL" }, "AUTO");
		await run(msg, figma);
		expect(posted[0]).toMatchObject({ success: false });
		expect(posted[0].error).toMatch(/"F · row" uses auto layout/);
		expect([node.x, node.y]).toEqual([88, 16]);
	});

	it("moves an absolute child of an auto-layout frame, and any child of a plain frame", async () => {
		for (const [parent, positioning] of [[{ name: "Row", layoutMode: "HORIZONTAL" }, "ABSOLUTE"], [{ name: "Frame", layoutMode: "NONE" }, "AUTO"]] as const) {
			const { node, posted, figma } = fakeFigma(parent, positioning);
			await run(msg, figma);
			expect(posted[0]).toMatchObject({ success: true, node: { x: 0, y: 200 } });
			expect([node.x, node.y]).toEqual([0, 200]);
		}
	});

	it("reports the read-back position when an older plugin ignores the move", async () => {
		const tools: Record<string, any> = {};
		registerWriteTools({ registerTool: (n: string, _c: any, h: any) => { tools[n] = h; } } as any, async () => ({
			moveNode: async () => ({ success: true, node: { id: "2:2", name: "Item", x: 88, y: 16 } }),
		}));
		const r = await tools.figma_move_node({ nodeId: "2:2", x: 0, y: 200 });
		const body = JSON.parse(r.content[0].text);
		expect(r.isError).toBe(true);
		expect(body.success).toBe(false);
		expect(body.message).toMatch(/^Node is at \(88, 16\), not \(0, 200\)/);
	});
});
