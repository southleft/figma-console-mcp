/**
 * The loopback ports a captured page must never open a socket to (spec §13.7), for the Local
 * wiring's `protectedLocalPorts` option: the Desktop Bridge port range of the server's preferred
 * port (FIGMA_WS_PORT moves it; getPortRange is the one place the range size lives), the port this
 * server actually bound (the fallback can land anywhere in the range, and a test or custom setup
 * outside it), and the MCP HTTP port when it is on. Never a hardcoded 9223–9232.
 *
 * Node-only folder; imports nothing from Node itself.
 */

import { getPortRange } from "../../port-discovery.js";

function validPort(p: unknown): p is number {
	return typeof p === "number" && Number.isInteger(p) && p > 0 && p < 65536;
}

export function protectedBridgePorts(o: {
	preferredPort: number;
	boundPort?: number | null;
	httpPort?: number | null;
}): number[] {
	const out = new Set<number>();
	if (validPort(o.preferredPort))
		for (const p of getPortRange(o.preferredPort)) if (validPort(p)) out.add(p);
	if (validPort(o.boundPort)) out.add(o.boundPort);
	if (validPort(o.httpPort)) out.add(o.httpPort);
	return [...out].sort((a, b) => a - b);
}
