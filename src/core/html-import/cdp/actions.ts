/**
 * Action runner (spec §4.4.7): steps that bring the page into a state before capture (open a menu,
 * hover a button, fill a field). Built only on the CaptureSession interface, so every backend
 * shares it.
 *
 * Typing into password or payment-card fields is refused in every mode (§13.5), and so is typing
 * into anything we can't inspect (an iframe target). In attach mode the actions that change state
 * in the person's real signed-in session (click, type, press) are off unless the env opt-in is set.
 */

import { anySignal, sleep } from "../async-util.js";
import {
	ELEMENT_RECT_SOURCE,
	FOCUS_SOURCE,
	READY_STATE_SOURCE,
	SCROLL_SOURCE,
	SELECTOR_PROBE_SOURCE,
} from "../collector.js";
import { abortError, HtmlImportError } from "../errors.js";
import { DEFAULTS } from "../limits.js";
import type { ActionSpec, CaptureSession } from "../types.js";

const PROBE_TIMEOUT_MS = 5_000;
const POLL_MS = 100;

export const PAYMENT_OR_PASSWORD_MESSAGE =
	"Typing into password or payment fields isn't supported; capture signed-in pages with attach mode.";

const FRAME_TAGS = new Set(["iframe", "frame", "object", "embed"]);

/** FOCUS_SOURCE's reply: `receiver` is the deep active element that typed text would reach. */
interface FocusResult {
	ok: boolean;
	activeTag?: string;
	receiver?: {
		tag: string;
		type: string;
		autocomplete: string;
		within: boolean;
		editable: boolean;
		custom: boolean;
		body: boolean;
	};
}

interface ElementRect {
	x: number;
	y: number;
	w: number;
	h: number;
	tag: string;
	type: string;
	autocomplete: string;
	frame: boolean;
}

/** password inputs, and fields whose autocomplete names a password or card number/code/expiry. */
export function isSensitiveField(r: {
	type: string;
	autocomplete: string;
	frame: boolean;
	tag?: string;
}): boolean {
	if (r.frame) return true;
	if (r.type === "password") return true;
	return /password|cc-number|cc-csc|cc-exp/.test(r.autocomplete);
}

export interface RunActionsOptions {
	signal: AbortSignal;
	settleMs: number;
	/** Viewport width, for messages. */
	width: number;
	/** Page load timeout, used when an action navigated. */
	timeoutMs: number;
	/** false in attach mode without FIGMA_HTML_IMPORT_CDP_ALLOW_ACTIONS=1. */
	allowStateChanging: boolean;
}

export interface RunActionsResult {
	/** A hover ran: the scroll position is kept so :hover stays (ACTION_SCROLLED). */
	hovered: boolean;
	navigated: boolean;
}

export async function runActions(
	session: CaptureSession,
	actions: readonly ActionSpec[],
	o: RunActionsOptions,
): Promise<RunActionsResult> {
	let hovered = false;
	const navigationsBefore = session.stats().navigations ?? 0;
	const evalOpts = { timeoutMs: PROBE_TIMEOUT_MS, signal: o.signal };

	for (let i = 0; i < actions.length; i++) {
		if (o.signal.aborted) throw abortError(o.signal);
		const a = actions[i] as ActionSpec;
		const label = `Action ${i + 1} (${a.type}${a.selector ? ` \`${a.selector}\`` : ""})`;
		const fail = (why: string): HtmlImportError =>
			new HtmlImportError("ACTION_FAILED", `${label} failed: ${why}.`);
		const resolve = async (): Promise<ElementRect> => {
			const r = await session.evaluate<ElementRect | { invalid: true } | null>(
				ELEMENT_RECT_SOURCE(a.selector ?? ""),
				evalOpts,
			);
			if (!r) throw fail(`no element matches at ${o.width}px`);
			if ("invalid" in r) throw fail("the selector isn't valid CSS");
			return r;
		};
		if (
			!o.allowStateChanging &&
			(a.type === "click" || a.type === "type" || a.type === "press")
		) {
			throw fail(
				"click, type and press are off in attach mode because they act in your signed-in session; set FIGMA_HTML_IMPORT_CDP_ALLOW_ACTIONS=1 to allow them",
			);
		}
		switch (a.type) {
			case "click": {
				const r = await resolve();
				await session.dispatch({ type: "click", x: r.x, y: r.y });
				break;
			}
			case "hover": {
				const r = await resolve();
				await session.dispatch({ type: "mouseMove", x: r.x, y: r.y });
				hovered = true;
				break;
			}
			case "focus": {
				await resolve();
				const f = await session.evaluate<{ ok: boolean }>(
					FOCUS_SOURCE(a.selector ?? ""),
					evalOpts,
				);
				if (!f?.ok) throw fail("the element can't take focus");
				break;
			}
			case "type": {
				const r = await resolve();
				const refused = () =>
					new HtmlImportError("ACTION_FAILED", PAYMENT_OR_PASSWORD_MESSAGE);
				if (isSensitiveField(r)) throw refused();
				const f = await session.evaluate<FocusResult>(
					FOCUS_SOURCE(a.selector ?? ""),
					evalOpts,
				);
				if (!f?.ok) throw fail("the element can't take focus");
				// The text goes wherever focus really is, so that element is checked too (an allow
				// list, not just the selected element): never a frame we can't inspect, never a
				// password or payment field, only the target itself (or inside it), and only a plain
				// text control or contenteditable, not a custom element whose fields can't be seen.
				const rc = f.receiver;
				if (f.activeTag && FRAME_TAGS.has(f.activeTag)) throw refused();
				if (!rc || rc.body) throw fail("the element can't take focus");
				if (FRAME_TAGS.has(rc.tag)) throw refused();
				if (
					isSensitiveField({
						type: rc.type,
						autocomplete: rc.autocomplete,
						frame: false,
					})
				)
					throw refused();
				if (!rc.within) throw fail("focus moved to another element");
				if (rc.custom || !rc.editable)
					throw fail(
						"it doesn't take typed text here (only text inputs, textareas and contenteditable elements, not custom elements whose inner fields can't be inspected)",
					);
				await session.dispatch({ type: "insertText", text: a.text ?? "" });
				break;
			}
			case "press":
				if (!a.key) throw fail("no key given");
				await session.dispatch({ type: "key", key: a.key });
				break;
			case "wait":
				await sleep(a.ms ?? 0, o.signal);
				break;
			case "waitFor": {
				const limit = a.timeoutMs ?? DEFAULTS.waitForTimeoutMs;
				const until = Date.now() + limit;
				for (;;) {
					const state = await session.evaluate<string>(
						SELECTOR_PROBE_SOURCE(a.selector ?? ""),
						evalOpts,
					);
					if (state === "found") break;
					if (state === "invalid") throw fail("the selector isn't valid CSS");
					if (Date.now() >= until)
						throw fail(
							`no element matched within ${Math.round(limit / 1000)}s`,
						);
					await sleep(POLL_MS, o.signal);
				}
				break;
			}
			case "scrollTo":
				if (a.selector) await resolve();
				else await session.evaluate(SCROLL_SOURCE(a.y ?? 0), evalOpts);
				break;
		}
	}

	if (actions.length > 0) {
		if (o.settleMs > 0) await sleep(o.settleMs, o.signal);
		await session.waitForNetworkIdle({
			quietMs: 300,
			maxMs: 2000,
			maxInflight: 0,
		});
	}
	const navigated = (session.stats().navigations ?? 0) !== navigationsBefore;
	if (navigated) {
		// An action navigated: wait for the new document (driver-side polling, as in §4.4.4).
		const until = Date.now() + o.timeoutMs;
		const signal = anySignal([o.signal]);
		for (;;) {
			let state = "";
			try {
				state = await session.evaluate<string>(READY_STATE_SOURCE(), {
					timeoutMs: PROBE_TIMEOUT_MS,
					signal,
				});
			} catch (err) {
				if (o.signal.aborted) throw abortError(o.signal);
				// The new document may not have a context yet; try again.
				if (err instanceof HtmlImportError && err.code !== "TIMEOUT") throw err;
			}
			if (state === "complete") break;
			if (Date.now() >= until) break;
			await sleep(POLL_MS, o.signal);
		}
		await session.waitForNetworkIdle({
			quietMs: 300,
			maxMs: 2000,
			maxInflight: 0,
		});
	}
	return { hovered, navigated };
}
