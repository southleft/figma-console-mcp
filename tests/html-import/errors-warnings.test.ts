/**
 * Error results and the warning collector (html.md §2.4, §2.5).
 */
import {
	HtmlImportError,
	abortError,
	browserClosedError,
	invalidInputError,
	protocolFrameTooLargeError,
	toErrorPayload,
	toToolError,
} from "../../src/core/html-import/errors";
import { WarningCollector } from "../../src/core/html-import/warnings";

describe("toToolError", () => {
	it("shapes an HtmlImportError as the MCP error result", () => {
		const result = toToolError(new HtmlImportError("TIMEOUT", "The page didn't load within 45s.", "Raise timeoutMs."));
		expect(result.isError).toBe(true);
		expect(result.content).toHaveLength(1);
		expect(result.content[0]?.type).toBe("text");
		expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({
			error: "The page didn't load within 45s.",
			code: "TIMEOUT",
			hint: "Raise timeoutMs.",
		});
	});

	it("omits an absent hint", () => {
		expect(toErrorPayload(browserClosedError())).toEqual({ error: "The browser closed unexpectedly.", code: "BROWSER_CLOSED" });
	});

	it("redacts URLs in messages and hints, and maps unknown errors to INTERNAL_ERROR", () => {
		const payload = toErrorPayload(
			new HtmlImportError("NAVIGATION_FAILED", "Couldn't load https://a.com/x?token=SECRET", "see http://b.com/y?k=SECRET"),
		);
		expect(JSON.stringify(payload)).not.toMatch(/SECRET/);
		const unknown = toErrorPayload(new Error("boom at https://c.com/p?api_key=SECRET"));
		expect(unknown.code).toBe("INTERNAL_ERROR");
		expect(unknown.error).toBe("HTML import failed: boom at https://c.com");
		expect(toErrorPayload("plain").error).toBe("HTML import failed: plain");
	});

	it("caps message size", () => {
		const payload = toErrorPayload(new HtmlImportError("INVALID_INPUT", "x".repeat(5000)));
		expect(payload.error.length).toBeLessThanOrEqual(1001);
	});
});

describe("error constructors", () => {
	it("formats the frame cap in MB with the spec hint", () => {
		const err = protocolFrameTooLargeError(64 * 1024 * 1024);
		expect(err.code).toBe("PROTOCOL_ERROR");
		expect(err.message).toBe("The browser sent a message larger than 64 MB; the capture was stopped.");
		expect(err.hint).toBe("Lower maxLayers or capture a smaller area with selectors.");
	});

	it("keeps an HtmlImportError abort reason, else CANCELLED", () => {
		const budget = new AbortController();
		budget.abort(new HtmlImportError("TOTAL_TIMEOUT", "The import didn't finish within 300s."));
		expect(abortError(budget.signal).code).toBe("TOTAL_TIMEOUT");
		const cancel = new AbortController();
		cancel.abort();
		expect(abortError(cancel.signal).code).toBe("CANCELLED");
	});

	it("lists at most 20 problems", () => {
		const err = invalidInputError(Array.from({ length: 25 }, (_, i) => `p${i}.`));
		expect(err.message).toContain("p19.");
		expect(err.message).not.toContain("p20.");
		expect(err.message).toContain("(+5 more)");
	});
});

describe("WarningCollector", () => {
	it("dedupes by code, counts, keeps the first message and up to 3 unique examples", () => {
		const w = new WarningCollector();
		w.add("IMAGE_SKIPPED", "Some images were skipped.", { example: "hero.png" });
		w.add("IMAGE_SKIPPED", "different message", { example: "hero.png" });
		w.add("IMAGE_SKIPPED", "x", { example: "a.png", count: 3 });
		w.add("IMAGE_SKIPPED", "x", { example: "b.png" });
		w.add("IMAGE_SKIPPED", "x", { example: "c.png" });
		w.add("FONTS_NOT_READY", "Fonts didn't finish loading.");
		expect(w.list()).toEqual([
			{ code: "IMAGE_SKIPPED", message: "Some images were skipped.", count: 7, examples: ["hero.png", "a.png", "b.png"] },
			{ code: "FONTS_NOT_READY", message: "Fonts didn't finish loading.", count: 1 },
		]);
		expect(w.count("IMAGE_SKIPPED")).toBe(7);
		expect(w.has("NOPE")).toBe(false);
	});

	it("truncates examples and caps the result list", () => {
		const w = new WarningCollector();
		w.add("LONG", "m", { example: "y".repeat(500) });
		expect(w.list()[0]?.examples?.[0]?.length).toBeLessThanOrEqual(80);
		for (let i = 0; i < 60; i++) w.add(`C${i}`, "m");
		expect(w.list()).toHaveLength(40);
		expect(w.size).toBe(61);
	});

	it("returns copies", () => {
		const w = new WarningCollector();
		w.add("A", "m", { example: "e" });
		const listed = w.list();
		listed[0]?.examples?.push("mutated");
		expect(w.list()[0]?.examples).toEqual(["e"]);
	});
});
