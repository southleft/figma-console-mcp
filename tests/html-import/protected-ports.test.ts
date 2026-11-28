/**
 * protectedBridgePorts (html.md §13.7, live-results integration note): the ports a captured page
 * may never open a socket to come from the server's real port range and its bound port, never a
 * hardcoded 9223–9232.
 */
import { protectedBridgePorts } from "../../src/core/html-import/local/protected-ports";
import { getPortRange } from "../../src/core/port-discovery";

describe("protectedBridgePorts", () => {
	it("is the preferred port's range (getPortRange), so FIGMA_WS_PORT moves it", () => {
		expect(protectedBridgePorts({ preferredPort: 9223 })).toEqual(getPortRange(9223));
		expect(protectedBridgePorts({ preferredPort: 19000 })).toEqual(getPortRange(19000));
		expect(protectedBridgePorts({ preferredPort: 19000 })).not.toContain(9223);
	});

	it("adds the port actually bound and the MCP HTTP port, once each", () => {
		const ports = protectedBridgePorts({ preferredPort: 9223, boundPort: 45678, httpPort: 3845 });
		expect(ports).toEqual([...getPortRange(9223), 3845, 45678].sort((a, b) => a - b));
		expect(protectedBridgePorts({ preferredPort: 9223, boundPort: 9225 })).toEqual(getPortRange(9223));
	});

	it("ignores ports that aren't real TCP ports", () => {
		expect(protectedBridgePorts({ preferredPort: 9223, boundPort: 0, httpPort: null })).toEqual(getPortRange(9223));
		expect(protectedBridgePorts({ preferredPort: Number.NaN, boundPort: 70000 })).toEqual([]);
	});
});
