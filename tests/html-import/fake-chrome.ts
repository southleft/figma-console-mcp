/**
 * A fake Chrome child process speaking NUL-framed CDP on stdio[3]/[4], for launch/close tests
 * (not a test file: no .test.ts suffix).
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessLike, ChromeFs } from "../../src/core/html-import/local/chrome-process";

export interface FakeChromeBehavior {
	/** Answer Browser.getVersion (false = handshake timeout). */
	respond: boolean;
	/** Exit after replying to Browser.close. */
	exitOnBrowserClose: boolean;
	/** Signals the process ignores (to test escalation). */
	ignoreSignals: string[];
	/** Exit with this code right after spawn, before any reply. */
	exitImmediately: number | null;
	/** Emit a spawn 'error' with this code (ENOENT/EACCES). */
	spawnError: string | null;
	stderr: string;
}

export class FakeChild extends EventEmitter implements ChildProcessLike {
	pid: number | undefined = 4242;
	exitCode: number | null = null;
	signalCode: string | null = null;
	readonly toChrome = new PassThrough();
	readonly fromChrome = new PassThrough();
	readonly stderrStream = new PassThrough();
	readonly stdio: unknown[];
	readonly received: Array<{ id: number; method: string; params: unknown; sessionId?: string }> = [];
	readonly signals: string[] = [];
	private buffer = "";
	readonly behavior: FakeChromeBehavior;

	constructor(behavior: Partial<FakeChromeBehavior> = {}) {
		super();
		this.behavior = {
			respond: true,
			exitOnBrowserClose: true,
			ignoreSignals: [],
			exitImmediately: null,
			spawnError: null,
			stderr: "",
			...behavior,
		};
		this.stdio = [null, null, this.stderrStream, this.toChrome, this.fromChrome];
		// Like Node: a child that failed to spawn has no pid.
		if (this.behavior.spawnError) this.pid = undefined;
		this.toChrome.on("data", (chunk: Buffer) => this.onData(chunk));
		setImmediate(() => {
			if (this.behavior.stderr) this.stderrStream.write(this.behavior.stderr);
			if (this.behavior.spawnError) {
				const err = Object.assign(new Error(`spawn ${this.behavior.spawnError}`), { code: this.behavior.spawnError });
				this.emit("error", err);
				return;
			}
			if (this.behavior.exitImmediately !== null) setImmediate(() => this.exit(this.behavior.exitImmediately, null));
		});
	}

	private onData(chunk: Buffer): void {
		this.buffer += chunk.toString("utf8");
		let nul = this.buffer.indexOf("\0");
		while (nul !== -1) {
			const raw = this.buffer.slice(0, nul);
			this.buffer = this.buffer.slice(nul + 1);
			this.handle(JSON.parse(raw));
			nul = this.buffer.indexOf("\0");
		}
	}

	private reply(id: number, result: unknown, sessionId?: string): void {
		if (this.exitCode !== null || this.signalCode !== null) return;
		const msg = sessionId ? { id, result, sessionId } : { id, result };
		this.fromChrome.write(`${JSON.stringify(msg)}\0`);
	}

	private handle(m: { id: number; method: string; params: unknown; sessionId?: string }): void {
		this.received.push(m);
		switch (m.method) {
			case "Browser.getVersion":
				if (this.behavior.respond) {
					this.reply(m.id, {
						protocolVersion: "1.3",
						product: "HeadlessChrome/158.0.8127.88",
						revision: "@abc",
						userAgent: "Mozilla/5.0 HeadlessChrome/158.0.0.0 Safari/537.36",
						jsVersion: "15.8",
					});
				}
				return;
			case "Browser.close":
				this.reply(m.id, {});
				if (this.behavior.exitOnBrowserClose) setImmediate(() => this.exit(0, null));
				return;
			case "Target.createTarget":
				this.reply(m.id, { targetId: `T${m.id}` });
				return;
			case "Target.attachToTarget":
				this.reply(m.id, { sessionId: `S-${(m.params as { targetId: string }).targetId}` });
				return;
			default:
				this.reply(m.id, {}, m.sessionId);
		}
	}

	kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
		this.signals.push(signal);
		if (!this.behavior.ignoreSignals.includes(signal)) setImmediate(() => this.exit(null, signal));
		return true;
	}

	exit(code: number | null, signal: string | null): void {
		if (this.exitCode !== null || this.signalCode !== null) return;
		this.exitCode = code;
		this.signalCode = signal;
		this.emit("exit", code, signal);
		this.fromChrome.end();
	}

	methods(): string[] {
		return this.received.map((m) => m.method);
	}

	/** Sends a CDP event to the browser connection (no sessionId: browser level). */
	emitEvent(method: string, params: unknown, sessionId?: string): void {
		const msg = sessionId ? { method, params, sessionId } : { method, params };
		this.fromChrome.write(`${JSON.stringify(msg)}\0`);
	}
}

/** In-memory fs for launch/close/sweep. */
export class FakeFs implements ChromeFs {
	readonly created: string[] = [];
	readonly removed: Array<{ path: string; opts: unknown }> = [];
	rmError: Error | null = null;
	entries: Record<string, { isDir: boolean; mtimeMs: number; uid: number }> = {};
	private n = 0;

	async mkdir(): Promise<undefined> {
		return undefined;
	}

	async mkdtemp(prefix: string): Promise<string> {
		const dir = `${prefix}${String(++this.n).padStart(6, "0")}`;
		this.created.push(dir);
		return dir;
	}

	async rm(p: string, opts: unknown): Promise<void> {
		this.removed.push({ path: p, opts });
		if (this.rmError) throw this.rmError;
		delete this.entries[p.split("/").pop() as string];
	}

	async readdir(): Promise<string[]> {
		return Object.keys(this.entries);
	}

	async lstat(p: string): Promise<{ isDirectory(): boolean; mtimeMs: number; uid: number }> {
		const e = this.entries[p.split("/").pop() as string];
		if (!e) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		return { isDirectory: () => e.isDir, mtimeMs: e.mtimeMs, uid: e.uid };
	}
}
