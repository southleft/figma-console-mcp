/**
 * Auto-attached child targets (spec §4.4.1 step 4).
 *
 * Out-of-process iframes are separate targets: without our own Fetch session on them, their
 * subresources escape the URL policy and the request budget (verified exp 3). Chrome pauses each new
 * child until we say go (waitForDebuggerOnStart), so interception is in place before its first
 * request:
 * - iframe: Fetch (same policy, same budget), Network (idle tracking and the bridge-port watcher),
 *   the guard script (not in attach mode), the same auto-attach recursively, then resume;
 * - worker: no Fetch (it doesn't exist on worker sessions, and a dedicated worker's requests
 *   already pause on the owning page's Fetch session, verified exp 2), but Network, so the
 *   bridge-port watcher also sees WebSockets a worker opens (the guard script doesn't run there);
 * - service/shared workers: Cloud closes them (their traffic is invisible to a page's Fetch domain);
 *   Local resumes them;
 * - anything else: resume.
 */

import type { BackendKind, ImportMode, PageCdp } from "../types.js";
import type { WarningCollector } from "../warnings.js";
import type { NetworkTracker } from "./network-tracker.js";
import { FETCH_ENABLE_PARAMS, type RequestGate } from "./request-policy.js";

export const AUTO_ATTACH_PARAMS = {
	autoAttach: true,
	waitForDebuggerOnStart: true,
	flatten: true,
};

const CHILD_CALL_TIMEOUT_MS = 10_000;

interface AttachedParams {
	sessionId?: string;
	targetInfo?: { type?: string; targetId?: string };
	waitingForDebugger?: boolean;
}

interface ChildEntry {
	cdp: PageCdp;
	type: string;
	offs: Array<() => void>;
}

export interface ChildTargetsOptions {
	mode: ImportMode;
	backendKind: BackendKind;
	openChild(sessionId: string): PageCdp;
	gate: RequestGate;
	tracker: NetworkTracker;
	networkEnableParams: object;
	/** Guard script for iframe children; null in attach mode. */
	guardSource: string | null;
	/** Extra per-session subscriptions (response bookkeeping), returning unsubscribers. */
	onSession?(cdp: PageCdp, sessionId: string): Array<() => void>;
	/** CHILD_TARGET_BLOCKED when an iframe can't be intercepted (it's then left paused). */
	warnings?: WarningCollector;
}

export class ChildTargets {
	/** Attachments seen (stats().childTargets). */
	count = 0;
	private readonly sessions = new Map<string, ChildEntry>();
	private closed = false;

	constructor(private readonly o: ChildTargetsOptions) {}

	/** Subscribes to a session's child attach/detach events. */
	watch(parent: PageCdp): Array<() => void> {
		return [
			parent.on("Target.attachedToTarget", (p: AttachedParams) => {
				// A child we can't set up must not become an unhandled rejection.
				this.onAttached(parent, p).catch(() => undefined);
			}),
			parent.on("Target.detachedFromTarget", (p: { sessionId?: string }) => {
				if (!p?.sessionId) return;
				const entry = this.sessions.get(p.sessionId);
				if (!entry) return;
				for (const off of entry.offs) off();
				this.sessions.delete(p.sessionId);
			}),
		];
	}

	/** Live child sessions (tests). */
	get liveCount(): number {
		return this.sessions.size;
	}

	async closeAll(): Promise<void> {
		this.closed = true;
		const entries = [...this.sessions.values()];
		this.sessions.clear();
		await Promise.allSettled(
			entries.map(async (e) => {
				for (const off of e.offs) off();
				await e.cdp.detach();
			}),
		);
	}

	private async onAttached(parent: PageCdp, p: AttachedParams): Promise<void> {
		const sessionId = p?.sessionId;
		if (!sessionId || this.closed) return;
		const type = String(p.targetInfo?.type ?? "other");
		this.count++;
		const child = this.o.openChild(sessionId);
		const entry: ChildEntry = { cdp: child, type, offs: [] };
		this.sessions.set(sessionId, entry);
		const quiet = (pr: Promise<unknown>): Promise<unknown> =>
			pr.catch(() => undefined);
		let blocked = false;
		try {
			if (type === "iframe") {
				entry.offs.push(this.o.gate.attach(child, false));
				entry.offs.push(...this.o.tracker.attach(child, sessionId));
				if (this.o.onSession)
					entry.offs.push(...this.o.onSession(child, sessionId));
				entry.offs.push(...this.watch(child));
				// Interception must be on before the child runs (fail closed): if it can't be turned
				// on, the frame stays paused, still attached (detaching would release it), and is
				// never loaded; the rest below is best effort.
				try {
					await child.send(
						"Fetch.enable",
						FETCH_ENABLE_PARAMS,
						CHILD_CALL_TIMEOUT_MS,
					);
				} catch {
					blocked = true;
					this.o.warnings?.add(
						"CHILD_TARGET_BLOCKED",
						"An embedded frame couldn't be intercepted, so it was left unloaded.",
					);
					return;
				}
				await quiet(
					child.send(
						"Network.enable",
						this.o.networkEnableParams,
						CHILD_CALL_TIMEOUT_MS,
					),
				);
				if (this.o.guardSource && this.o.backendKind !== "local-attach") {
					await quiet(child.send("Page.enable", {}, CHILD_CALL_TIMEOUT_MS));
					await quiet(
						child.send(
							"Page.addScriptToEvaluateOnNewDocument",
							{ source: this.o.guardSource, runImmediately: true },
							CHILD_CALL_TIMEOUT_MS,
						),
					);
				}
				await quiet(
					child.send(
						"Target.setAutoAttach",
						AUTO_ATTACH_PARAMS,
						CHILD_CALL_TIMEOUT_MS,
					),
				);
			} else if (type === "worker") {
				entry.offs.push(...this.o.tracker.attach(child, sessionId));
				await quiet(
					child.send(
						"Network.enable",
						this.o.networkEnableParams,
						CHILD_CALL_TIMEOUT_MS,
					),
				);
				// The page's guard script doesn't run in workers; while the worker is still paused,
				// its global scope can be guarded the same way (best effort, not in attach mode).
				if (this.o.guardSource && this.o.backendKind !== "local-attach") {
					await quiet(
						child.send(
							"Runtime.evaluate",
							{ expression: this.o.guardSource, returnByValue: true },
							CHILD_CALL_TIMEOUT_MS,
						),
					);
				}
			} else if (
				(type === "service_worker" || type === "shared_worker") &&
				this.o.mode === "cloud"
			) {
				const targetId = p.targetInfo?.targetId;
				if (targetId)
					await quiet(
						parent.send(
							"Target.closeTarget",
							{ targetId },
							CHILD_CALL_TIMEOUT_MS,
						),
					);
				return;
			}
		} finally {
			if (
				!blocked &&
				(!(type === "service_worker" || type === "shared_worker") ||
					this.o.mode !== "cloud")
			) {
				await quiet(
					child.send(
						"Runtime.runIfWaitingForDebugger",
						{},
						CHILD_CALL_TIMEOUT_MS,
					),
				);
			}
		}
	}
}
