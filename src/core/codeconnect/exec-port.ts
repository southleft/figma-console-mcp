/**
 * Process port (spec §4.2).
 *
 * The only place in the feature that can start a process. It never uses a
 * shell, always closes stdin (the CLI's legacy-config prompt would otherwise
 * hang on an open pipe), passes exactly the env it's given, and SIGKILLs on
 * timeout, abort or runaway output: the whole process group on POSIX
 * (taskkill /T on Windows), and the run settles within a bounded time even
 * when a descendant keeps the output pipes open. Output comes back raw;
 * callers scrub it before anything else sees it.
 *
 * `node:child_process` and `node:os` are imported dynamically so this module is
 * inert in the Worker bundle.
 */

export interface ExecHost {
	execPath: string;
	platform: string;
	homedir: string;
	tmpdir: string;
	isElectron: boolean;
}

export interface SpawnOptions {
	cwd: string;
	env: Record<string, string>;
	timeoutMs: number;
	signal?: AbortSignal;
	/** Per stream; past it the child is killed and `overflow` is set. */
	maxOutputBytes: number;
}

export interface SpawnResult {
	exitCode: number | null;
	signal: string | null;
	timedOut: boolean;
	cancelled: boolean;
	overflow: boolean;
	stdout: string;
	stderr: string;
	durationMs: number;
	/** Set when the process couldn't start (e.g. "ENOENT" for a missing command). */
	spawnError?: string;
}

export interface ExecPort {
	spawn(cmd: string, args: string[], opts: SpawnOptions): Promise<SpawnResult>;
	host: ExecHost;
}

/**
 * After the child exits, how long to wait (without new output) for its pipes
 * to close. A descendant that inherited stdout/stderr keeps them open after the
 * child is gone; past this the streams are destroyed and the run settles.
 */
const DRAIN_IDLE_MS = 2_000;
/** After a kill, the run settles at most this much later, whatever holds the pipes. */
const KILL_GRACE_MS = 5_000;

/** Kill functions of every child this port started that hasn't settled yet. */
const LIVE = new Set<() => void>();

/**
 * SIGKILL every child process (and, on POSIX, its process group) started
 * through a node exec port that hasn't finished. For server shutdown: safe to
 * call when nothing runs, never throws. Returns how many were signalled.
 */
export function killAllCliChildren(): number {
	let n = 0;
	for (const k of [...LIVE]) {
		try {
			k();
		} catch {
			// Shutdown must not throw.
		}
		n++;
	}
	return n;
}

export async function createNodeExecPort(): Promise<ExecPort> {
	const cp = await import(/* webpackIgnore: true */ "node:child_process");
	const os = await import(/* webpackIgnore: true */ "node:os");

	const host: ExecHost = {
		execPath: process.execPath,
		platform: process.platform,
		homedir: os.homedir(),
		tmpdir: os.tmpdir(),
		isElectron: typeof process.versions.electron === "string",
	};
	const windows = host.platform === "win32";

	function spawn(
		cmd: string,
		args: string[],
		opts: SpawnOptions,
	): Promise<SpawnResult> {
		const started = Date.now();
		return new Promise((resolve) => {
			let timedOut = false;
			let cancelled = false;
			let overflow = false;
			let settled = false;
			let killed = false;
			const out: Uint8Array[] = [];
			const err: Uint8Array[] = [];
			let outBytes = 0;
			let errBytes = 0;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let drainTimer: ReturnType<typeof setTimeout> | undefined;
			let graceTimer: ReturnType<typeof setTimeout> | undefined;
			let exited: { code: number | null; sig: string | null } | null = null;
			let kill: () => void = () => undefined;
			let forceFinish: () => void = () => undefined;
			const onAbort = () => {
				cancelled = true;
				kill();
			};

			const finish = (
				r: Omit<
					SpawnResult,
					| "durationMs"
					| "stdout"
					| "stderr"
					| "timedOut"
					| "cancelled"
					| "overflow"
				>,
			) => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				if (drainTimer) clearTimeout(drainTimer);
				if (graceTimer) clearTimeout(graceTimer);
				LIVE.delete(kill);
				opts.signal?.removeEventListener("abort", onAbort);
				resolve({
					...r,
					timedOut,
					cancelled,
					overflow,
					stdout: new TextDecoder("utf-8").decode(concat(out)),
					stderr: new TextDecoder("utf-8").decode(concat(err)),
					durationMs: Date.now() - started,
				});
			};

			if (opts.signal?.aborted) {
				cancelled = true;
				finish({ exitCode: null, signal: null });
				return;
			}

			let child: ReturnType<typeof cp.spawn>;
			try {
				child = cp.spawn(cmd, args, {
					cwd: opts.cwd,
					env: opts.env,
					stdio: ["ignore", "pipe", "pipe"],
					shell: false,
					windowsHide: true,
					// POSIX: its own process group, so a kill reaches whatever it
					// started too (those inherit the env, token included).
					detached: !windows,
				});
			} catch (e) {
				const code =
					e && typeof e === "object" && "code" in e
						? String((e as { code: unknown }).code)
						: "SPAWN_FAILED";
				finish({ exitCode: null, signal: null, spawnError: code });
				return;
			}

			const killTree = () => {
				const pid = child.pid;
				if (pid !== undefined) {
					if (windows) {
						try {
							const tk = cp.spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
								stdio: "ignore",
								shell: false,
								windowsHide: true,
							});
							tk.on("error", () => undefined);
						} catch {
							// Fall back to the direct child below.
						}
					} else {
						try {
							process.kill(-pid, "SIGKILL");
						} catch {
							// No such group any more; the direct kill below covers the child.
						}
					}
				}
				try {
					child.kill("SIGKILL");
				} catch {
					// Already gone.
				}
			};
			forceFinish = () => {
				// Something outlived the child and still holds its pipes: stop it
				// (it carries the child's env) before giving up on the streams.
				killTree();
				try {
					child.stdout?.destroy();
					child.stderr?.destroy();
				} catch {
					// Streams already closed.
				}
				finish({
					exitCode: exited ? exited.code : null,
					signal: exited ? exited.sig : killed ? "SIGKILL" : null,
				});
			};
			kill = () => {
				killed = true;
				killTree();
				// Settle even if a descendant that escaped the group holds the pipes.
				if (!graceTimer && !settled) graceTimer = setTimeout(forceFinish, KILL_GRACE_MS);
			};
			const armDrain = () => {
				if (!exited || settled) return;
				if (drainTimer) clearTimeout(drainTimer);
				drainTimer = setTimeout(forceFinish, DRAIN_IDLE_MS);
			};
			LIVE.add(kill);
			opts.signal?.addEventListener("abort", onAbort, { once: true });
			timer = setTimeout(
				() => {
					timedOut = true;
					kill();
				},
				Math.max(1, opts.timeoutMs),
			);

			const collect =
				(chunks: Uint8Array[], which: "out" | "err") => (chunk: Uint8Array) => {
					armDrain();
					const size = chunk.byteLength;
					const used = which === "out" ? outBytes : errBytes;
					if (used + size > opts.maxOutputBytes) {
						const room = Math.max(0, opts.maxOutputBytes - used);
						if (room > 0) chunks.push(chunk.subarray(0, room));
						if (which === "out") outBytes = opts.maxOutputBytes;
						else errBytes = opts.maxOutputBytes;
						overflow = true;
						kill();
						return;
					}
					chunks.push(chunk);
					if (which === "out") outBytes += size;
					else errBytes += size;
				};
			child.stdout?.on("data", collect(out, "out"));
			child.stderr?.on("data", collect(err, "err"));
			// Destroying a stream can surface an error event; it's not a run failure.
			child.stdout?.on("error", () => undefined);
			child.stderr?.on("error", () => undefined);
			child.on("error", (e: unknown) => {
				const code =
					e && typeof e === "object" && "code" in e
						? String((e as { code: unknown }).code)
						: "SPAWN_FAILED";
				finish({ exitCode: null, signal: null, spawnError: code });
			});
			child.on("exit", (code: number | null, sig: string | null) => {
				exited = { code, sig };
				if (killed) {
					// Tear down anything left in its group before the pipes drain.
					killTree();
				}
				armDrain();
			});
			child.on("close", (code: number | null, sig: string | null) => {
				finish({ exitCode: code, signal: sig });
			});
		});
	}

	return { spawn, host };
}

function concat(chunks: Uint8Array[]): Uint8Array {
	let len = 0;
	for (const c of chunks) len += c.byteLength;
	const out = new Uint8Array(len);
	let off = 0;
	for (const c of chunks) {
		out.set(c, off);
		off += c.byteLength;
	}
	return out;
}
