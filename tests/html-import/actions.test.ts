/**
 * Action runner (html.md §4.4.7): element resolution, input dispatch, field refusal, attach-mode
 * limits, waits, and navigation detection. Runs over a recording fake CaptureSession.
 */
import {
	isSensitiveField,
	PAYMENT_OR_PASSWORD_MESSAGE,
	runActions,
} from "../../src/core/html-import/cdp/actions";
import { HtmlImportError } from "../../src/core/html-import/errors";
import type { ActionSpec } from "../../src/core/html-import/types";
import { FakeSession } from "./fake-session";

const opts = (over: Partial<Parameters<typeof runActions>[2]> = {}) => ({
	signal: new AbortController().signal,
	settleMs: 0,
	width: 1440,
	timeoutMs: 2_000,
	allowStateChanging: true,
	...over,
});

function session(
	fields: Record<
		string,
		{
			type?: string;
			autocomplete?: string;
			frame?: boolean;
			tag?: string;
		} | null
	> = {},
): FakeSession {
	const s = new FakeSession();
	s.routes.elementRectMain = (args) => {
		if (args.selector === "[[") return { invalid: true };
		const f = fields[args.selector];
		if (f === undefined || f === null) return null;
		return {
			x: 110,
			y: 220,
			w: 20,
			h: 40,
			tag: f.tag ?? "input",
			type: f.type ?? "text",
			autocomplete: f.autocomplete ?? "",
			frame: f.frame ?? false,
		};
	};
	s.routes.focusMain = (args) => {
		const f = fields[args.selector];
		const tag = f?.tag ?? "input";
		return {
			ok: args.selector in fields,
			activeTag: tag,
			receiver: {
				tag,
				type: f?.type ?? "text",
				autocomplete: f?.autocomplete ?? "",
				within: true,
				editable: tag === "input" || tag === "textarea",
				custom: tag.includes("-"),
				body: false,
			},
		};
	};
	s.routes.selectorProbeMain = (args) =>
		args.selector in fields ? "found" : "missing";
	s.routes.readyStateMain = () => "complete";
	return s;
}

async function failure(p: Promise<unknown>): Promise<HtmlImportError> {
	const e = await p.then(
		() => null,
		(err: unknown) => err,
	);
	if (!(e instanceof HtmlImportError))
		throw new Error(`expected HtmlImportError, got ${String(e)}`);
	return e;
}

describe("runActions", () => {
	it("clicks at the element center and types with insertText after focusing", async () => {
		const s = session({ ".btn": { tag: "button" }, "#q": {} });
		const actions: ActionSpec[] = [
			{ type: "click", selector: ".btn" },
			{ type: "type", selector: "#q", text: "hello" },
			{ type: "press", key: "Enter" },
		];
		const r = await runActions(s, actions, opts());
		expect(s.dispatched).toEqual([
			{ type: "click", x: 110, y: 220 },
			{ type: "insertText", text: "hello" },
			{ type: "key", key: "Enter" },
		]);
		expect(s.log.indexOf("focusMain")).toBeLessThan(
			s.log.indexOf("dispatch:insertText"),
		);
		expect(r).toEqual({ hovered: false, navigated: false });
		// After the actions: network idle (and settle when asked).
		expect(s.idleCalls).toEqual([
			{ quietMs: 300, maxMs: 2000, maxInflight: 0 },
		]);
	});

	it("hover moves the mouse and is reported (the capture keeps the scroll)", async () => {
		const s = session({ ".menu": {} });
		const r = await runActions(
			s,
			[{ type: "hover", selector: ".menu" }],
			opts(),
		);
		expect(s.dispatched).toEqual([{ type: "mouseMove", x: 110, y: 220 }]);
		expect(r.hovered).toBe(true);
	});

	it.each([
		["a password input", { type: "password" }],
		["a current-password field", { autocomplete: "current-password" }],
		["a card number", { autocomplete: "cc-number" }],
		["a card code", { autocomplete: "billing cc-csc" }],
		["a card expiry", { autocomplete: "cc-exp-month" }],
		["an iframe", { tag: "iframe", frame: true }],
	])("refuses to type into %s", async (_label, field) => {
		const s = session({ "#f": field });
		const e = await failure(
			runActions(s, [{ type: "type", selector: "#f", text: "secret" }], opts()),
		);
		expect(e.code).toBe("ACTION_FAILED");
		expect(e.message).toBe(PAYMENT_OR_PASSWORD_MESSAGE);
		expect(s.dispatched).toEqual([]);
	});

	it("refuses when focus lands in a frame it can't inspect", async () => {
		const s = session({ "#f": {} });
		s.routes.focusMain = () => ({ ok: true, activeTag: "iframe" });
		const e = await failure(
			runActions(s, [{ type: "type", selector: "#f", text: "x" }], opts()),
		);
		expect(e.message).toBe(PAYMENT_OR_PASSWORD_MESSAGE);
	});

	// The text goes where focus really is, not to the selected element (review: a label forwards
	// focus to its control, a focus handler or an earlier click can leave a password field focused).
	it.each([
		["a password field that kept focus (target not focusable)", { tag: "input", type: "password", autocomplete: "", within: false, editable: false, custom: false, body: false }, PAYMENT_OR_PASSWORD_MESSAGE],
		["a card field the label forwarded focus to", { tag: "input", type: "text", autocomplete: "cc-number", within: true, editable: true, custom: false, body: false }, PAYMENT_OR_PASSWORD_MESSAGE],
		["a frame focus moved into", { tag: "iframe", type: "", autocomplete: "", within: true, editable: false, custom: false, body: false }, PAYMENT_OR_PASSWORD_MESSAGE],
		["another text field (focus moved away)", { tag: "input", type: "text", autocomplete: "", within: false, editable: true, custom: false, body: false }, /focus moved to another element/],
		["a custom element host (closed shadow root)", { tag: "x-secret", type: "", autocomplete: "", within: true, editable: false, custom: true, body: false }, /custom elements/],
		["a contenteditable-less div", { tag: "div", type: "", autocomplete: "", within: true, editable: false, custom: false, body: false }, /doesn't take typed text/],
		["nothing (focus stayed on the body)", { tag: "body", type: "", autocomplete: "", within: false, editable: true, custom: false, body: true }, /can't take focus/],
	])("refuses to type when the receiving element is %s", async (_label, receiver, message) => {
		const s = session({ h1: { tag: "h1" } });
		s.routes.focusMain = () => ({ ok: true, activeTag: receiver.tag, receiver });
		const e = await failure(runActions(s, [{ type: "type", selector: "h1", text: "hunter2" }], opts()));
		expect(e.code).toBe("ACTION_FAILED");
		if (typeof message === "string") expect(e.message).toBe(message);
		else expect(e.message).toMatch(message);
		expect(s.dispatched).toEqual([]);
	});

	it("refuses when the focus probe doesn't say where focus went (fails closed)", async () => {
		const s = session({ "#q": {} });
		s.routes.focusMain = () => ({ ok: true, activeTag: "input" });
		const e = await failure(runActions(s, [{ type: "type", selector: "#q", text: "x" }], opts()));
		expect(e.code).toBe("ACTION_FAILED");
		expect(s.dispatched).toEqual([]);
	});

	it("names the failing step for missing and invalid selectors", async () => {
		const s = session({});
		const missing = await failure(
			runActions(
				s,
				[
					{ type: "wait", ms: 0 },
					{ type: "click", selector: ".nope" },
				],
				opts(),
			),
		);
		expect(missing.message).toBe(
			"Action 2 (click `.nope`) failed: no element matches at 1440px.",
		);
		const invalid = await failure(
			runActions(s, [{ type: "hover", selector: "[[" }], opts()),
		);
		expect(invalid.message).toBe(
			"Action 1 (hover `[[`) failed: the selector isn't valid CSS.",
		);
	});

	it("attach mode refuses click, type and press but allows hover, focus, wait, waitFor and scrollTo", async () => {
		const s = session({ ".x": {} });
		for (const a of [
			{ type: "click", selector: ".x" },
			{ type: "type", selector: ".x", text: "t" },
			{ type: "press", key: "Tab" },
		] as ActionSpec[]) {
			const e = await failure(
				runActions(s, [a], opts({ allowStateChanging: false })),
			);
			expect(e.message).toContain("FIGMA_HTML_IMPORT_CDP_ALLOW_ACTIONS=1");
		}
		await runActions(
			s,
			[
				{ type: "hover", selector: ".x" },
				{ type: "focus", selector: ".x" },
				{ type: "wait", ms: 1 },
				{ type: "waitFor", selector: ".x" },
				{ type: "scrollTo", y: 400 },
				{ type: "scrollTo", selector: ".x" },
			],
			opts({ allowStateChanging: false }),
		);
		expect(s.dispatched).toEqual([{ type: "mouseMove", x: 110, y: 220 }]);
		expect(s.evaluations.find((e) => e.name === "scrollMain")?.args).toEqual({
			y: 400,
		});
	});

	it("waitFor polls until the element appears, else fails after its timeout", async () => {
		const s = session({});
		let polls = 0;
		s.routes.selectorProbeMain = () => (++polls >= 3 ? "found" : "missing");
		await runActions(s, [{ type: "waitFor", selector: ".late" }], opts());
		expect(polls).toBe(3);
		const never = session({});
		const e = await failure(
			runActions(
				never,
				[{ type: "waitFor", selector: ".x", timeoutMs: 250 }],
				opts(),
			),
		);
		expect(e.message).toBe(
			"Action 1 (waitFor `.x`) failed: no element matched within 0s.",
		);
	});

	it("waits for the new document when an action navigated", async () => {
		const s = session({ "a.next": { tag: "a" } });
		let states = ["loading", "complete"];
		s.routes.readyStateMain = () => states.shift() ?? "complete";
		s.routes.elementRectMain = () => {
			s.navigations++;
			return {
				x: 1,
				y: 1,
				w: 1,
				h: 1,
				tag: "a",
				type: "",
				autocomplete: "",
				frame: false,
			};
		};
		const r = await runActions(
			s,
			[{ type: "click", selector: "a.next" }],
			opts(),
		);
		expect(r.navigated).toBe(true);
		expect(
			s.evaluations.filter((e) => e.name === "readyStateMain").length,
		).toBe(2);
		states = [];
	});

	it("stops between steps when cancelled", async () => {
		const ac = new AbortController();
		ac.abort();
		const e = await failure(
			runActions(
				session({}),
				[{ type: "wait", ms: 5 }],
				opts({ signal: ac.signal }),
			),
		);
		expect(e.code).toBe("CANCELLED");
	});

	it("isSensitiveField", () => {
		expect(
			isSensitiveField({ type: "email", autocomplete: "email", frame: false }),
		).toBe(false);
		expect(
			isSensitiveField({
				type: "text",
				autocomplete: "new-password",
				frame: false,
			}),
		).toBe(true);
	});
});
