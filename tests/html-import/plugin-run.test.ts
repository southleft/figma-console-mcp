/**
 * runPluginScript (html.md §11.0, §16 plugin-run.test.ts): one unwrapping rule for every plugin call.
 */
import { HtmlImportError } from "../../src/core/html-import/errors";
import {
	type PluginConnector,
	runPluginScript,
} from "../../src/core/html-import/plugin-scripts";

function connector(
	reply: unknown | (() => Promise<unknown>),
): PluginConnector & { executeCodeViaUI: jest.Mock } {
	return {
		executeCodeViaUI: jest.fn(async () =>
			typeof reply === "function" ? (reply as () => Promise<unknown>)() : reply,
		),
	};
}

async function code(
	p: Promise<unknown>,
): Promise<{ code: string; message: string; hint?: string }> {
	try {
		await p;
	} catch (e) {
		expect(e).toBeInstanceOf(HtmlImportError);
		const err = e as HtmlImportError;
		return {
			code: err.code,
			message: err.message,
			...(err.hint ? { hint: err.hint } : {}),
		};
	}
	throw new Error("expected a rejection");
}

describe("runPluginScript", () => {
	it("a connector rejection mentioning a timeout → <STAGE>_TIMEOUT", async () => {
		const c = connector(() =>
			Promise.reject(
				new Error("WebSocket command EXECUTE_CODE timed out after 92000ms."),
			),
		);
		const e = await code(
			runPluginScript(c, "x", {
				stage: "BUILD",
				timeoutMs: 90000,
				chunk: { i: 2, n: 5 },
			}),
		);
		expect(e).toEqual({
			code: "BUILD_TIMEOUT",
			message: "Building layers timed out at chunk 2/5.",
			hint: "Lower maxLayers or capture fewer viewports. Check the canvas before retrying.",
		});
	});

	it("any other rejection → BRIDGE_UNAVAILABLE with the connector's message", async () => {
		const c = connector(() =>
			Promise.reject(
				new Error(
					"No WebSocket client connected. Make sure the Desktop Bridge plugin is open in Figma.",
				),
			),
		);
		const e = await code(
			runPluginScript(c, "x", { stage: "PROBE", timeoutMs: 1000 }),
		);
		expect(e.code).toBe("BRIDGE_UNAVAILABLE");
		expect(e.message).toContain("No WebSocket client connected");
		expect(e.hint).toBe("Run figma_diagnose.");
	});

	it("{success:false, error:'…Execution timed out…'} → BUILD_TIMEOUT", async () => {
		const c = connector({
			success: false,
			error: "Error: Execution timed out after 90000ms",
		});
		expect(
			(
				await code(
					runPluginScript(c, "x", {
						stage: "BUILD",
						timeoutMs: 90000,
						chunk: { i: 1, n: 1 },
					}),
				)
			).code,
		).toBe("BUILD_TIMEOUT");
	});

	it("{success:false, error:'Syntax error: …'} → BUILD_FAILED with the plugin's message", async () => {
		const c = connector({
			success: false,
			error: "Syntax error: Unexpected token )",
		});
		const e = await code(
			runPluginScript(c, "x", {
				stage: "BUILD",
				timeoutMs: 1000,
				chunk: { i: 3, n: 4 },
			}),
		);
		expect(e).toEqual({
			code: "BUILD_FAILED",
			message:
				"Building layers failed at chunk 3/4: Syntax error: Unexpected token ).",
		});
		const f = await code(
			runPluginScript(
				connector({ success: false, error: "TypeError: x is undefined" }),
				"x",
				{ stage: "FINALIZE", timeoutMs: 1 },
			),
		);
		expect(f).toEqual({
			code: "FINALIZE_FAILED",
			message:
				"Finalize step failed in the Figma plugin: TypeError: x is undefined.",
		});
	});

	it("a script-reported error code becomes that error", async () => {
		const c = connector({
			success: true,
			result: { error: { code: "PARENT_INVALID", reason: "instance" } },
		});
		const e = await code(
			runPluginScript(c, "x", {
				stage: "PROBE",
				timeoutMs: 1,
				parentId: "12:34",
			}),
		);
		expect(e).toEqual({
			code: "PARENT_INVALID",
			message:
				"Node 12:34 is inside a component instance, which can't take new layers.",
		});
		const nd = await code(
			runPluginScript(
				connector({
					success: true,
					result: { error: { code: "NOT_DESIGN_FILE", editorType: "figjam" } },
				}),
				"x",
				{ stage: "PROBE", timeoutMs: 1 },
			),
		);
		expect(nd.message).toBe(
			"HTML import builds Figma Design layers, but the active file is a FigJam board. Open a Design file and try again.",
		);
		const fc = await code(
			runPluginScript(
				connector({
					success: true,
					result: { error: { code: "FILE_CHANGED", now: "Other" } },
				}),
				"x",
				{ stage: "BUILD", timeoutMs: 1, probedFileName: "Mine" },
			),
		);
		expect(fc).toMatchObject({
			code: "FILE_CHANGED",
			message: "The Figma file changed during the import (Mine → Other).",
		});
	});

	it("returns result, never the envelope", async () => {
		const c = connector({
			success: true,
			result: { ids: { a: "1:2" } },
			fileContext: { fileKey: "k", fileName: "F" },
		});
		await expect(
			runPluginScript(c, "x", { stage: "BUILD", timeoutMs: 1, fileKey: "k" }),
		).resolves.toEqual({ ids: { a: "1:2" } });
	});

	it("fileContext.fileKey different from the pinned key → FILE_CHANGED", async () => {
		const c = connector({
			success: true,
			result: {},
			fileContext: { fileKey: "other", fileName: "Other file" },
		});
		const e = await code(
			runPluginScript(c, "x", {
				stage: "BUILD",
				timeoutMs: 1,
				fileKey: "mine",
				probedFileName: "My file",
			}),
		);
		expect(e.code).toBe("FILE_CHANGED");
		expect(e.message).toContain("My file → Other file");
		// Without a pinned key (Cloud) the envelope's file isn't compared.
		await expect(
			runPluginScript(c, "x", { stage: "BUILD", timeoutMs: 1 }),
		).resolves.toEqual({});
	});

	it("forwards the pinned fileKey and timeout to the connector", async () => {
		const c = connector({ success: true, result: 1 });
		await runPluginScript(c, "code", {
			stage: "IMAGES",
			timeoutMs: 60000,
			fileKey: "abc",
		});
		expect(c.executeCodeViaUI).toHaveBeenCalledWith("code", 60000, "abc");
		await runPluginScript(c, "code", { stage: "IMAGES", timeoutMs: 60000 });
		expect(c.executeCodeViaUI).toHaveBeenLastCalledWith(
			"code",
			60000,
			undefined,
		);
	});

	it("an abort while waiting rejects with the signal's error", async () => {
		const ctl = new AbortController();
		const c = connector(() => new Promise(() => undefined));
		const p = runPluginScript(c, "x", {
			stage: "BUILD",
			timeoutMs: 1000,
			signal: ctl.signal,
		});
		ctl.abort();
		expect((await code(p)).code).toBe("CANCELLED");
	});

	it("a non-object reply is a stage failure", async () => {
		expect(
			(
				await code(
					runPluginScript(connector(undefined), "x", {
						stage: "EXPORT",
						timeoutMs: 1,
					}),
				)
			).code,
		).toBe("EXPORT_FAILED");
	});
});
