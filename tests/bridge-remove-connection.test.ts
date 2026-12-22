/**
 * ui.html tracked sockets by port. When the server replaced an old socket
 * with a newer one for the same file ("Replaced by same file reconnection"),
 * the old socket's onclose removed every entry for that port — including the
 * new, still-open socket. The plugin then showed "disconnected", stopped
 * broadcasting to that server, and the discovery loop dialed again, which
 * replaced the orphan and repeated the cycle, rejecting in-flight commands
 * each time.
 */
import { readFileSync } from "fs";
import { join } from "path";

const uiHtml = readFileSync(join(__dirname, "..", "figma-desktop-bridge", "ui.html"), "utf8");

/** Source of a function declaration in ui.html, by brace depth. */
function fnSource(name: string): string {
	const start = uiHtml.indexOf(`function ${name}(`);
	expect(start).toBeGreaterThan(-1);
	let depth = 0;
	for (let i = uiHtml.indexOf("{", start); i < uiHtml.length; i++) {
		if (uiHtml[i] === "{") depth++;
		else if (uiHtml[i] === "}" && --depth === 0) return uiHtml.slice(start, i + 1);
	}
	throw new Error(`unterminated ${name}`);
}

describe("Desktop Bridge removeConnection", () => {
	it("drops only the closed socket when two share a port", () => {
		const oldWs = { readyState: 3 };
		const newWs = { readyState: 1 };
		const harness = new Function(
			`var activeConnections = arguments[0];
			 function updateCompatState() {}
			 function scheduleDiscovery() {}
			 ${fnSource("removeConnection")}
			 removeConnection(arguments[1]);
			 return activeConnections;`,
		);
		const left = harness([{ port: 9223, ws: oldWs }, { port: 9223, ws: newWs }], oldWs);
		expect(left).toEqual([{ port: 9223, ws: newWs }]);
	});

	it("is called with the closing socket, not its port", () => {
		expect(fnSource("attachWsHandlers")).toMatch(/activeWs\.onclose = function\(event\) \{\s*removeConnection\(activeWs\);/);
	});
});
