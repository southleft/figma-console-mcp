import { BRIDGE_MESSAGE_MAX, bridgeError, classifyBridgeError } from "../../src/core/diagrams/bridge-errors";
import { hintForMode, NOT_CONNECTED_HINT } from "../../src/core/diagrams/errors";

describe("classifyBridgeError", () => {
	it.each<[string, unknown, string]>([
		["getDesktopConnector threw", new Error("Desktop connection failed: something"), "NOT_CONNECTED"],
		["no active file", new Error("No active file connected. Make sure the Desktop Bridge plugin is open in Figma."), "NOT_CONNECTED"],
		["no ws client", new Error("No WebSocket client connected. Make sure the Desktop Bridge plugin is open in Figma."), "NOT_CONNECTED"],
		[
			"cloud not paired",
			new Error("No plugin connected to cloud relay. User must pair the Desktop Bridge plugin first (use figma_pair_plugin tool)."),
			"NOT_CONNECTED",
		],
		["relay not paired", { error: "No plugin connected. User must pair the Desktop Bridge plugin first." }, "NOT_CONNECTED"],
		[
			"stall guard",
			new Error(
				"The Desktop Bridge plugin is still busy with EXECUTE_CODE, sent 40s ago, so EXECUTE_CODE was not sent. Wait for it to finish, or close and reopen the Desktop Bridge plugin to stop it.",
			),
			"BRIDGE_BUSY",
		],
		[
			"ws timeout",
			new Error("WebSocket command EXECUTE_CODE timed out after 18000ms. The script may still be running in Figma; commands sent before it finishes will wait behind it."),
			"TIMEOUT",
		],
		["cloud relay timeout", new Error("Command EXECUTE_CODE timed out after 18000ms"), "TIMEOUT"],
		["code.js race timeout", { success: false, error: "Execution timed out after 15000ms" }, "TIMEOUT"],
		["syntax error", { success: false, error: "Syntax error: Unexpected token '?'" }, "SCRIPT_ERROR"],
		[
			"cloud fileKey",
			new Error("Per-file targeting (fileKey) is Local Mode only. Cloud Mode pairs with a single file."),
			"INVALID_INPUT",
		],
		["anything else", { success: false, error: "TypeError: cannot read property 'x' of null" }, "BRIDGE_ERROR"],
		["no envelope", undefined, "BRIDGE_ERROR"],
	])("%s", (_name, input, code) => {
		const opts = _name === "getDesktopConnector threw" ? { connecting: true } : {};
		const info = classifyBridgeError(input, opts);
		expect(info.code).toBe(code);
		expect(typeof info.details.bridgeMessage).toBe("string");
		expect(info.details.bridgeMessage.length).toBeGreaterThan(0);
	});

	it("keeps the original message in details.bridgeMessage, capped", () => {
		const raw = `Some bridge failure ${"x".repeat(2000)}`;
		const info = classifyBridgeError(new Error(raw));
		expect(info.details.bridgeMessage.startsWith("Some bridge failure")).toBe(true);
		expect(info.details.bridgeMessage.length).toBe(BRIDGE_MESSAGE_MAX);
		expect(classifyBridgeError(new Error("short")).details.bridgeMessage).toBe("short");
	});

	it("bridge timeouts set rolledBack: unknown and never claim nothing was left", () => {
		for (const input of [
			new Error("WebSocket command EXECUTE_CODE timed out after 1ms."),
			new Error("Command EXECUTE_CODE timed out after 1ms"),
			{ success: false, error: "Execution timed out after 1ms" },
		]) {
			const info = classifyBridgeError(input);
			expect(info.rolledBack).toBe("unknown");
			expect(info.hint).not.toContain("Nothing was left");
			expect(info.hint).toContain("figjam_read_diagram()");
		}
	});

	it("a timeout queued behind a busy command is still a TIMEOUT with unknown rollback", () => {
		const info = classifyBridgeError(
			new Error(
				"WebSocket command EXECUTE_CODE timed out after 5000ms. The plugin is still busy with an earlier EXECUTE_CODE sent 30s ago that also timed out.",
			),
		);
		expect(info.code).toBe("TIMEOUT");
		expect(info.rolledBack).toBe("unknown");
	});

	it("BRIDGE_BUSY hints with the bridge's own message", () => {
		const msg = "The Desktop Bridge plugin is still busy with EXECUTE_CODE, sent 3s ago.";
		expect(classifyBridgeError(new Error(msg)).hint).toBe(msg);
	});

	it("bridgeError builds a DiagramError payload", () => {
		const e = bridgeError({ success: false, error: "Syntax error: x" });
		expect(e.code).toBe("SCRIPT_ERROR");
		expect(e.toPayload()).toMatchObject({ code: "SCRIPT_ERROR", details: { bridgeMessage: "Syntax error: x" } });
		const t = bridgeError(new Error("Command EXECUTE_CODE timed out after 1ms"));
		expect(t.toPayload().rolledBack).toBe("unknown");
	});

	describe("a connection lost while a build script runs", () => {
		const lost = ["Connection replaced by same file reconnection", "WebSocket client disconnected", "Plugin switched files", "Plugin disconnected"];
		it.each(lost)("'%s' on a build is an unknown outcome that says to read the board first", (msg) => {
			for (const input of [new Error(msg), { success: false, error: msg }]) {
				const info = classifyBridgeError(input, { mutating: true });
				expect(info.code).toBe("BRIDGE_ERROR");
				expect(info.rolledBack).toBe("unknown");
				expect(info.hint).toContain("figjam_read_diagram()");
				// Not the timeout hint: a closed plugin removes nothing.
				expect(info.hint).not.toContain("removes what it created");
			}
		});

		it.each(lost)("'%s' anywhere else (a read, a measure) stays a plain bridge error", (msg) => {
			const info = classifyBridgeError(new Error(msg));
			expect(info.code).toBe("BRIDGE_ERROR");
			expect(info.rolledBack).toBeUndefined();
		});

		it("failures before the command was sent still mean nothing ran", () => {
			expect(classifyBridgeError(new Error("No WebSocket client connected. Make sure the Desktop Bridge plugin is open in Figma."), { mutating: true }).code).toBe("NOT_CONNECTED");
			expect(classifyBridgeError(new Error("The Desktop Bridge plugin is still busy with EXECUTE_CODE, sent 3s ago."), { mutating: true }).code).toBe("BRIDGE_BUSY");
			expect(classifyBridgeError({ success: false, error: "Syntax error: Unexpected token" }, { mutating: true }).code).toBe("SCRIPT_ERROR");
		});

		it("ui.html's own timeout text is a TIMEOUT too", () => {
			const info = classifyBridgeError({ success: false, error: "EXECUTE_CODE request timed out after 183000ms" });
			expect(info.code).toBe("TIMEOUT");
			expect(info.rolledBack).toBe("unknown");
		});
	});
});

describe("hintForMode", () => {
	// Cloud Mode serves no skills and its stateless /mcp endpoint has no figma_get_status.
	const connectionHints = [
		classifyBridgeError(new Error("No WebSocket client connected.")).hint,
		classifyBridgeError(new Error("something else broke")).hint,
		bridgeError(new Error("x"), { connecting: true }).hint as string,
	];

	it("keeps the Local Mode connection help in Local Mode", () => {
		expect(hintForMode(NOT_CONNECTED_HINT, false)).toBe(NOT_CONNECTED_HINT);
		expect(NOT_CONNECTED_HINT).toContain("troubleshoot-connection skill");
		for (const h of connectionHints) expect(hintForMode(h, false)).toBe(h);
	});

	it("points Cloud Mode at pairing instead of figma_get_status or a skill", () => {
		for (const h of connectionHints) {
			const cloud = hintForMode(h, true);
			expect(cloud).not.toMatch(/figma_get_status|skill/);
			expect(cloud).toMatch(/pair(ed)? (it )?with this session/);
		}
		expect(hintForMode(NOT_CONNECTED_HINT, true)).toContain("figma_pair_plugin");
	});

	it("leaves every other hint alone in both modes", () => {
		const other = classifyBridgeError(new Error("Command EXECUTE_CODE timed out")).hint;
		expect(hintForMode(other, true)).toBe(other);
	});
});
