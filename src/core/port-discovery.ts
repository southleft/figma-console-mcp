/**
 * Port Discovery Module
 *
 * Handles dynamic WebSocket port assignment with range-based fallback.
 * When the preferred port (default 9223) is taken by another MCP server instance
 * (e.g., Claude Desktop Chat tab vs Code tab), the server automatically tries
 * the next port in a fixed range (9223-9232).
 *
 * Each instance writes a port advertisement file with its PID, so the other
 * instances on the machine can tell a live server from a stale one. The files
 * live in one folder under the user's home (see resolvePortDirs), with a copy
 * in the temp folders that servers up to 2.5.1 use.
 *
 * Zombie process detection:
 *   Active servers refresh their port file every 30s (heartbeat).
 *   On startup, cleanupStalePortFiles() detects zombies via:
 *     1. Dead PID — process no longer exists (existing behavior)
 *     2. Stale heartbeat — lastSeen older than 5 minutes (process frozen/hung)
 *     3. Age ceiling — startedAt older than 4 hours with no heartbeat (pre-v1.12 compat)
 *   Zombie processes are terminated with SIGTERM to free their ports.
 *
 *   Cleanup exists in two flavors: synchronous (startup path, before the stdio
 *   transport serves requests — blocking is acceptable there) and async
 *   (periodic reaper — must never block the event loop, or in-flight MCP tool
 *   calls freeze while lsof/ps/curl run).
 *
 * Data flow:
 *   Server binds port → writes ~/.figma-console-mcp/ports/figma-console-mcp-{port}.json
 *   Server heartbeat → refreshes lastSeen every 30s
 *   Plugin scans ports 9223-9232 → connects to first responding server
 *   External tools read port files for discovery
 */

import { writeFileSync, readFileSync, unlinkSync, existsSync, readdirSync, renameSync, mkdirSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir, homedir, devNull } from 'os';
import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import { createChildLogger } from './logger.js';

const execFileAsync = promisify(execFile);

const logger = createChildLogger({ component: 'port-discovery' });

/** Default preferred WebSocket port */
export const DEFAULT_WS_PORT = 9223;

/** Number of ports in the fallback range (9223-9232 = 10 ports) */
export const PORT_RANGE_SIZE = 10;

/** Prefix for port advertisement files */
const PORT_FILE_PREFIX = 'figma-console-mcp-';

/**
 * Where servers advertise.
 *
 * `primary` is ONE folder for every server of this user. It used to be
 * os.tmpdir(), which follows each process's TMPDIR, and MCP clients start
 * servers both with and without it: on one machine two servers wrote to /tmp
 * and five to the per-user temp folder, and neither group saw the other. To
 * the orphan reaper the other group's servers were port holders with no
 * advertisement, and `otherInstances` listed half the machine.
 *
 * `legacy` are those temp folders. Servers up to 2.5.1 write and look only
 * there, so for one more release every server also keeps a copy of its file
 * in them (an older server must still find us, or its reaper takes us for an
 * orphan) and reads the files it finds there.
 */
let portDirs: { primary: string; legacy: string[] } | null = null;

function resolvePortDirs(): { primary: string; legacy: string[] } {
  if (portDirs) return portDirs;
  let primary: string;
  try {
    primary = join(homedir(), '.figma-console-mcp', 'ports');
  } catch {
    primary = tmpdir(); // no home folder (some containers): the temp folder, as before
  }
  const legacy = new Set<string>([tmpdir()]);
  if (process.platform !== 'win32') legacy.add('/tmp');
  if (process.platform === 'darwin') {
    // The per-user temp folder, which a server started without TMPDIR cannot
    // learn from its environment. Once per process, on the startup path.
    try {
      const dir = execFileSync('getconf', ['DARWIN_USER_TEMP_DIR'], {
        encoding: 'utf-8',
        timeout: 1000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim().replace(/\/+$/, '');
      if (dir) legacy.add(dir);
    } catch { /* best-effort: the folders above still apply */ }
  }
  legacy.delete(primary);
  portDirs = { primary, legacy: [...legacy] };
  return portDirs;
}

/**
 * For tests: advertise in private folders instead of this user's real ones,
 * where the servers running on the machine keep theirs. `null` goes back to
 * the real folders.
 */
export function setPortFileDirs(dirs: { primary: string; legacy?: string[] } | null): void {
  portDirs = dirs ? { primary: dirs.primary, legacy: dirs.legacy ?? [] } : null;
}

/** The folders port files are written to and read from. */
export function getPortFileDirs(): { primary: string; legacy: string[] } {
  const { primary, legacy } = resolvePortDirs();
  return { primary, legacy: [...legacy] };
}

const portFileName = (port: number): string => `${PORT_FILE_PREFIX}${port}.json`;

/** The copies of a port file that older servers read. */
function legacyPortFilePaths(port: number): string[] {
  return resolvePortDirs().legacy.map((dir) => join(dir, portFileName(port)));
}

/** A port number's file and its copies, the shared folder first. */
function portFilePaths(port: number): string[] {
  return [getPortFilePath(port), ...legacyPortFilePaths(port)];
}

/**
 * Whether a port file is this user's. A port file names a pid, and the
 * cleanup passes may terminate that pid. /tmp is shared with the other users
 * of the machine, so a file there that someone else wrote is never read.
 */
function isOwnPortFile(filePath: string): boolean {
  if (typeof process.getuid !== 'function') return true; // Windows: the temp folder is per user
  try {
    return statSync(filePath).uid === process.getuid();
  } catch {
    return false;
  }
}

/** Every port file of this user on the machine, the shared folder first. */
function listPortFiles(): string[] {
  const { primary, legacy } = resolvePortDirs();
  const paths: string[] = [];
  for (const dir of [primary, ...legacy]) {
    try {
      for (const file of readdirSync(dir)) {
        if (!file.startsWith(PORT_FILE_PREFIX) || !file.endsWith('.json')) continue;
        const filePath = join(dir, file);
        if (isOwnPortFile(filePath)) paths.push(filePath);
      }
    } catch { /* a folder that does not exist or cannot be read holds no files */ }
  }
  return paths;
}

/** Maximum age before a port file without heartbeat is considered stale (4 hours) */
export const MAX_PORT_FILE_AGE_MS = 4 * 60 * 60 * 1000;

/** Maximum time since last heartbeat before a process is considered stale (5 minutes) */
export const HEARTBEAT_STALE_MS = 5 * 60 * 1000;

/** Grace period after SIGTERM before escalating to SIGKILL (ms) */
export const TERMINATE_GRACE_MS = 400;

/**
 * Minimum process age before an orphan may be reaped (ms). Protects a sibling
 * server that is mid-startup — it has bound a port but not yet written its
 * advertisement file, so it would otherwise look like an orphan. By the time a
 * real server is this old it has advertised and is in the known-PID set.
 */
export const ORPHAN_MIN_AGE_MS = 60 * 1000;

/** Interval for the periodic background reaper (ms) */
export const REAP_INTERVAL_MS = 5 * 60 * 1000;

/** Minimum age before an instance can be evicted as last resort (2 minutes) */
export const EVICTION_MIN_AGE_MS = 2 * 60 * 1000;

/** Interval between heartbeat refreshes (30 seconds) */
export const HEARTBEAT_INTERVAL_MS = 30 * 1000;

export interface PortFileData {
  port: number;
  pid: number;
  host: string;
  startedAt: string;
  /** Updated by heartbeat every 30s. Missing in port files from pre-v1.12 instances. */
  lastSeen?: string;
  /** Last time this server handled a tool call. Missing until the first call, and in pre-v1.42.1 files. */
  lastToolCall?: string;
  /** Streamable HTTP MCP endpoint, when FIGMA_MCP_HTTP_PORT is set (v1.44.0+). */
  mcpHttpUrl?: string;
}

/** When this process last handled a tool call; written to its port file by the heartbeat. */
let lastToolCallAt: string | undefined;

/** This process's HTTP MCP endpoint, advertised in its port file. */
let mcpHttpUrl: string | undefined;

/** Record (or clear) this server's HTTP MCP endpoint and write it to its port file now. */
export function setAdvertisedMcpHttpUrl(url: string | undefined): void {
  mcpHttpUrl = url;
  for (const port of advertised.keys()) refreshPortAdvertisement(port);
}

let lastToolCallWrite = 0;
/** Write-through at most this often; the 30s heartbeat covers the rest. */
const TOOL_CALL_WRITE_INTERVAL_MS = 10_000;

/**
 * Record that this server just handled a tool call (see evictOldestInstance).
 * Written to the port file right away (throttled), so a server in use never
 * looks idle to a sibling deciding whom to evict.
 */
export function noteToolCall(): void {
  lastToolCallAt = new Date().toISOString();
  const now = Date.now();
  if (now - lastToolCallWrite < TOOL_CALL_WRITE_INTERVAL_MS) return;
  lastToolCallWrite = now;
  for (const port of advertised.keys()) refreshPortAdvertisement(port);
}

/**
 * Try to bind a WebSocket server to ports in a range, starting from the preferred port.
 * Returns the first port that binds successfully.
 *
 * @param preferredPort - The port to try first (default 9223)
 * @param host - The host to bind to (default 'localhost')
 * @returns The actual port that was bound
 * @throws If all ports in the range are exhausted
 */
export function getPortRange(preferredPort: number = DEFAULT_WS_PORT): number[] {
  const ports: number[] = [];
  for (let i = 0; i < PORT_RANGE_SIZE; i++) {
    ports.push(preferredPort + i);
  }
  return ports;
}

/**
 * Get the file path for a port advertisement file.
 */
export function getPortFilePath(port: number): string {
  return join(resolvePortDirs().primary, portFileName(port));
}

/**
 * Write a port advertisement file so clients can discover this server instance.
 * Includes PID for stale-file detection and lastSeen for heartbeat tracking.
 * Call it when the port is bound: it sets the start time.
 */
export function advertisePort(port: number, host: string = 'localhost'): void {
  advertised.set(port, { host, startedAt: new Date().toISOString() });
  writeAdvertisement(port);
}

/**
 * Write this process's file for a port it advertised, with the start time and
 * host of the first advertisement. The self-healing heartbeat goes through
 * here: it used to call advertisePort, which stamped the current time as
 * startedAt and 'localhost' as host, so a server whose file had been removed
 * looked freshly started to `otherInstances` and to the eviction age check.
 */
function writeAdvertisement(port: number): void {
  const own = advertised.get(port);
  if (!own) return;
  const data: PortFileData = {
    port,
    pid: process.pid,
    host: own.host,
    startedAt: own.startedAt,
    lastSeen: new Date().toISOString(),
    ...(lastToolCallAt ? { lastToolCall: lastToolCallAt } : {}),
    ...(mcpHttpUrl ? { mcpHttpUrl } : {}),
  };

  const filePath = getPortFilePath(port);
  try {
    writePortFileAtomic(filePath, data);
    logger.info({ port, filePath }, 'Port advertised');
  } catch (error) {
    // Once: the heartbeat comes back here every 30s while the file is missing
    if (!warnedAdvertiseFailure) {
      warnedAdvertiseFailure = true;
      logger.warn({ port, filePath, error }, 'Failed to write port advertisement file');
    }
  }
  writeLegacyCopies(port, data);
}

let warnedAdvertiseFailure = false;

/**
 * Keep the copies older servers read in step with our file. Never over a file
 * that belongs to another live process: on a port number two servers hold on
 * different addresses, that file is the other server's only advertisement.
 */
function writeLegacyCopies(port: number, data: PortFileData): void {
  for (const filePath of legacyPortFilePaths(port)) {
    try {
      if (existsSync(filePath)) {
        const current: PortFileData = JSON.parse(readFileSync(filePath, 'utf-8'));
        if (current.pid !== process.pid && isProcessAlive(current.pid)) continue;
      }
      writePortFileAtomic(filePath, data);
    } catch { /* best-effort: the copy is for older servers only */ }
  }
}

/**
 * Write a port file atomically: full write to a PID-unique temp file, then
 * `renameSync` onto the target. `rename(2)` is atomic on POSIX, so a reader
 * only ever sees the complete old file or the complete new one.
 *
 * A plain `writeFileSync` truncates first, leaving a window where readers see
 * an empty or partial file. That window is re-opened every 30s per instance
 * by the heartbeat, while every sibling scans all ten files — and a reader
 * that hits it gets a JSON parse error, which the cleanup paths used to treat
 * as "corrupt, delete it" and the orphan reaper treats as "no port file =
 * orphan, kill it". A transient read blip must never be able to strand or
 * kill a healthy server.
 */
function writePortFileAtomic(filePath: string, data: PortFileData): void {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tmpPath, JSON.stringify(data, null, 2));
    renameSync(tmpPath, filePath);
  } catch (error) {
    try { unlinkSync(tmpPath); } catch { /* best-effort */ }
    throw error;
  }
}

/**
 * Refresh the lastSeen timestamp in a port advertisement file.
 * Called periodically as a heartbeat to prove this server is still active.
 * Non-fatal — heartbeat failures are silently ignored.
 */
export function refreshPortAdvertisement(port: number): void {
  const filePath = getPortFilePath(port);
  try {
    if (!existsSync(filePath)) {
      // Our file is gone but we are still running and still hold the port.
      // Returning here (the old behaviour) left the process permanently
      // unadvertised — and an unadvertised process holding a port is exactly
      // what the orphan reaper terminates. Re-advertise instead so the state
      // is self-healing rather than terminal. Guarded by ownsPort so we never
      // resurrect a file for a port that has since been taken by someone else.
      if (ownsPort(port)) writeAdvertisement(port);
      return;
    }
    const raw = readFileSync(filePath, 'utf-8');
    const data: PortFileData = JSON.parse(raw);
    // Only refresh our own port file
    if (data.pid !== process.pid) return;
    data.lastSeen = new Date().toISOString();
    if (lastToolCallAt) data.lastToolCall = lastToolCallAt;
    if (mcpHttpUrl) data.mcpHttpUrl = mcpHttpUrl;
    else delete data.mcpHttpUrl;
    writePortFileAtomic(filePath, data);
    writeLegacyCopies(port, data);
  } catch {
    // Best-effort — heartbeat failures are non-fatal
  }
}

/**
 * Whether THIS process is the one that advertised `port` in this run.
 * Tracked in-process rather than re-derived from the filesystem, because the
 * filesystem is precisely the state we may be repairing.
 */
const advertised = new Map<number, { host: string; startedAt: string }>();

function ownsPort(port: number): boolean {
  return advertised.has(port);
}

/**
 * Remove the port advertisement file for this instance.
 * Call on clean shutdown.
 */
export function unadvertisePort(port: number): void {
  // Drop ownership first so a heartbeat racing this shutdown can't re-advertise
  // the file we are deliberately removing.
  advertised.delete(port);
  for (const filePath of portFilePaths(port)) {
    try {
      if (!existsSync(filePath)) continue;
      // Only our own file. Files are named by port number, and a server that
      // exited on a number another server also advertised used to delete that
      // server's advertisement with it.
      const data: PortFileData = JSON.parse(readFileSync(filePath, 'utf-8'));
      if (data.pid !== process.pid) continue;
      unlinkSync(filePath);
      logger.debug({ port, filePath }, 'Port advertisement removed');
    } catch {
      // Best-effort cleanup — file may already be gone
    }
  }
}

/**
 * Check if a PID is still alive.
 */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0); // Signal 0 = existence check, doesn't actually kill
    return true;
  } catch {
    return false;
  }
}

/**
 * Determine if a port file represents a zombie/stale MCP instance.
 *
 * Detection layers:
 *   1. If lastSeen exists (v1.12+): stale if older than HEARTBEAT_STALE_MS (5 min)
 *   2. If lastSeen is missing (pre-v1.12): stale if startedAt older than MAX_PORT_FILE_AGE_MS (4h)
 *
 * Assumes the owning process IS alive (PID check should happen before calling this).
 */
export function isStaleInstance(data: PortFileData): boolean {
  const now = Date.now();

  // If heartbeat exists, use it — active servers refresh every 30s
  if (data.lastSeen) {
    const lastSeenAge = now - new Date(data.lastSeen).getTime();
    return lastSeenAge > HEARTBEAT_STALE_MS;
  }

  // No heartbeat (pre-v1.12 instance) — fall back to startup age
  const startedAge = now - new Date(data.startedAt).getTime();
  return startedAge > MAX_PORT_FILE_AGE_MS;
}

/**
 * Extra staleness margin required before a live-but-stale instance becomes
 * kill-eligible: it must have missed at least 2 further heartbeats PAST the
 * stale threshold. After a laptop sleeps, every instance's lastSeen is old
 * simultaneously — this margin gives freshly-woken siblings time to refresh
 * their advertisement files before any reaper considers killing them.
 */
export const KILL_ELIGIBLE_EXTRA_STALE_MS = 2 * HEARTBEAT_INTERVAL_MS;

/**
 * Whether a stale instance has been stale long enough to be kill-eligible.
 * Pre-v1.12 files (no lastSeen) already use the conservative 4-hour age
 * ceiling, so plain staleness is sufficient there.
 */
function isKillEligible(data: PortFileData): boolean {
  if (!data.lastSeen) return isStaleInstance(data);
  const lastSeenAge = Date.now() - new Date(data.lastSeen).getTime();
  return lastSeenAge > HEARTBEAT_STALE_MS + KILL_ELIGIBLE_EXTRA_STALE_MS;
}

/**
 * Ports reaching the probes come from JSON port files in a world-writable
 * temp dir, so treat them as untrusted input. A garbage port means a garbage
 * file — verdict is inconclusive (do NOT kill), same as any other ambiguity.
 */
function isValidProbePort(port: unknown): port is number {
  return Number.isInteger(port) && (port as number) >= 1 && (port as number) <= 65535;
}

/** curl arguments for the /health liveness probe against a sibling's port.
 * `devNull` (not a literal /dev/null) — Windows ships curl.exe, and a bad
 * output path there makes curl exit non-zero, which reads as "nothing
 * responding" and would let the reaper kill a healthy sibling.
 *
 * The host MUST be `localhost`, not `127.0.0.1`. A server up to 2.5.1 binds
 * `options.host || 'localhost'`, and on a dual-stack macOS box Node resolves
 * that to the IPv6 loopback — `lsof` shows `[::1]:9223`, with nothing
 * listening on IPv4. (Later servers listen on both loopback addresses, but
 * the older ones are still out there.) Probing `127.0.0.1` therefore returned connection-refused
 * for every *healthy* server, which `probeServerHealth` maps to `false` =
 * "confirmed dead". That inverted every kill-safety gate below: the probe that
 * exists to spare live-but-stale siblings was instead rubber-stamping their
 * termination. Verified live: on a working server, `127.0.0.1` gave curl exit
 * 7 while `localhost` gave exit 0. `localhost` lets curl try every resolved
 * address (both families), so it works regardless of which stack Node picked. */
function healthProbeArgs(port: number): string[] {
  return ['-s', '-o', devNull, '-m', '1', `http://localhost:${port}/health`];
}

/**
 * Liveness probe against a sibling server's HTTP `/health` endpoint (the
 * WebSocket server serves it on the same port). Synchronous via curl —
 * startup-path only; the periodic reaper uses probeServerHealthAsync.
 * execFileSync (no shell) so the untrusted port can never be interpreted
 * as shell syntax.
 *
 * @returns true  — server responded (alive, do NOT kill)
 *          false — probe ran and failed (nothing responding on the port)
 *          null  — inconclusive (curl missing / probe ambiguous — do NOT kill)
 */
function probeServerHealth(port: number): boolean | null {
  if (!isValidProbePort(port)) return null;
  try {
    execFileSync('curl', healthProbeArgs(port), {
      timeout: 3000,
      stdio: 'ignore',
    });
    return true;
  } catch (error: any) {
    // curl binary not found (no shell, so ENOENT instead of exit 127/9009) — inconclusive
    if (error?.code === 'ENOENT') return null;
    // execFileSync-level timeout (killed by signal, no exit status) — inconclusive
    if (error?.signal) return null;
    // curl ran and exited non-zero (connection refused, curl -m timeout, …)
    if (typeof error?.status === 'number') return false;
    return null; // unknown failure — err on the side of NOT killing
  }
}

/**
 * Async variant of probeServerHealth for the periodic reaper — identical
 * verdict semantics, but never blocks the event loop (execFile, no shell).
 */
async function probeServerHealthAsync(port: number): Promise<boolean | null> {
  if (!isValidProbePort(port)) return null;
  try {
    await execFileAsync('curl', healthProbeArgs(port), { timeout: 3000 });
    return true;
  } catch (error: any) {
    // curl binary not found (no shell, so ENOENT instead of exit 127) — inconclusive
    if (error?.code === 'ENOENT') return null;
    // execFile-level timeout (process killed by signal) — inconclusive
    if (error?.killed || error?.signal) return null;
    // curl ran and exited non-zero (connection refused, curl -m timeout, …)
    if (typeof error?.code === 'number') return false;
    return null; // unknown failure — err on the side of NOT killing
  }
}

/**
 * Block the current thread for `ms` milliseconds (synchronous).
 * Used between SIGTERM and SIGKILL so terminateProcess can stay synchronous
 * (its callers — the startup-path cleanup functions — are synchronous).
 */
function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  try {
    // Cross-platform, no child process. SharedArrayBuffer/Atomics are standard in Node 18+.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* best-effort spin fallback */ }
  }
}

/**
 * Non-blocking sleep for the async reaper path. The timer is unref'd so an
 * in-flight reaper wait never keeps the process alive on its own.
 */
function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
}

/**
 * Parse `ps -o etime=` output into milliseconds.
 * `etime` (formatted elapsed time) is portable across macOS and Linux;
 * `etimes` (seconds) is Linux-only — macOS ps rejects it. Format is
 * [[DD-]HH:]MM:SS, e.g. "05:51", "55:27", "01:13:31", "09-14:15:41".
 */
function parseEtimeMs(out: string): number | null {
  const m = out.trim().match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!m) return null;
  const days = parseInt(m[1] || '0', 10);
  const hours = parseInt(m[2] || '0', 10);
  const mins = parseInt(m[3], 10);
  const secs = parseInt(m[4], 10);
  return ((((days * 24 + hours) * 60 + mins) * 60) + secs) * 1000;
}

/**
 * Elapsed time since a process started, in milliseconds. Returns null if it
 * cannot be determined (process gone, or `ps` unavailable/unparseable).
 */
function getProcessAgeMs(pid: number): number | null {
  if (process.platform === 'win32') return null;
  try {
    const { execSync } = require('child_process');
    const out = execSync(`ps -p ${pid} -o etime= 2>/dev/null`, {
      encoding: 'utf-8',
      timeout: 2000,
    });
    return parseEtimeMs(out);
  } catch {
    return null;
  }
}

/** Async variant of getProcessAgeMs for the periodic reaper. */
async function getProcessAgeMsAsync(pid: number): Promise<number | null> {
  if (process.platform === 'win32') return null;
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'etime='], {
      timeout: 2000,
    });
    return parseEtimeMs(stdout);
  } catch {
    return null;
  }
}

/**
 * Terminate a process by PID, escalating to SIGKILL if it ignores SIGTERM.
 *
 * A hung MCP server can catch SIGTERM (its shutdown handler runs) yet never
 * reach process.exit() — e.g. when graceful WebSocket/HTTP close blocks on a
 * lingering connection. SIGTERM alone then leaves a zombie holding its port
 * (often with its advertisement file already removed by the handler). We send
 * SIGTERM, wait briefly, and force-kill with SIGKILL if it is still alive.
 *
 * @returns true if the process is confirmed gone afterwards, false if it survived.
 */
function terminateProcess(pid: number, graceMs: number = TERMINATE_GRACE_MS): boolean {
  // SIGTERM first — give the process a chance to shut down gracefully.
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return true; // already gone — nothing to terminate
  }

  // Windows: SIGTERM maps to TerminateProcess (immediate, uncatchable).
  if (process.platform === 'win32') return !isProcessAlive(pid);

  // POSIX: let the graceful handler run, then force-kill if it ignored SIGTERM.
  sleepSyncMs(graceMs);
  if (!isProcessAlive(pid)) return true;

  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    return true; // exited between the check and the kill
  }
  sleepSyncMs(Math.min(graceMs, 200));
  return !isProcessAlive(pid);
}

/**
 * Async variant of terminateProcess for the periodic reaper — identical
 * SIGTERM→SIGKILL escalation, but the grace waits yield the event loop
 * instead of blocking it.
 *
 * @returns true if the process is confirmed gone afterwards, false if it survived.
 */
async function terminateProcessAsync(pid: number, graceMs: number = TERMINATE_GRACE_MS): Promise<boolean> {
  // SIGTERM first — give the process a chance to shut down gracefully.
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return true; // already gone — nothing to terminate
  }

  // Windows: SIGTERM maps to TerminateProcess (immediate, uncatchable).
  if (process.platform === 'win32') return !isProcessAlive(pid);

  // POSIX: let the graceful handler run, then force-kill if it ignored SIGTERM.
  await sleepMs(graceMs);
  if (!isProcessAlive(pid)) return true;

  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    return true; // exited between the check and the kill
  }
  await sleepMs(Math.min(graceMs, 200));
  return !isProcessAlive(pid);
}

/**
 * Read and validate a port advertisement file.
 * Returns null if the file doesn't exist, is invalid, or the owning process is dead.
 */
export function readPortFile(port: number): PortFileData | null {
  return readPortFiles(port)[0] ?? null;
}

/**
 * Every live server advertised on a port number, the shared folder first.
 * Normally one. Two when servers hold the same number on different loopback
 * addresses, which servers up to 2.5.1 can.
 */
function readPortFiles(port: number): PortFileData[] {
  const found: PortFileData[] = [];
  for (const filePath of portFilePaths(port)) {
    const data = readPortFileAt(filePath, port);
    if (data && !found.some((f) => f.pid === data.pid)) found.push(data);
  }
  return found;
}

function readPortFileAt(filePath: string, port: number): PortFileData | null {
  if (!existsSync(filePath) || !isOwnPortFile(filePath)) return null;

  try {
    const raw = readFileSync(filePath, 'utf-8');
    const data: PortFileData = JSON.parse(raw);

    // Validate the owning process is still alive
    if (!isProcessAlive(data.pid)) {
      logger.debug({ port, pid: data.pid }, 'Stale port file detected (process dead), cleaning up');
      try { unlinkSync(filePath); } catch { /* best-effort */ }
      return null;
    }

    return data;
  } catch {
    return null;
  }
}

/**
 * Discover all active Figma Console MCP server instances by scanning port files.
 * Validates each file's PID to filter out stale entries.
 */
export function discoverActiveInstances(preferredPort: number = DEFAULT_WS_PORT): PortFileData[] {
  const instances: PortFileData[] = [];

  for (const port of getPortRange(preferredPort)) {
    instances.push(...readPortFiles(port));
  }

  return instances;
}

/**
 * Clean up stale port files and terminate zombie MCP processes.
 *
 * Runs at startup before port binding. Detects stale instances via:
 *   1. Dead PID — process no longer exists → delete file
 *   2. Zombie process — alive but stale (no heartbeat or expired heartbeat)
 *      → send SIGTERM to free the port, then delete file
 *   3. Corrupt file — invalid JSON → delete file
 */
export function cleanupStalePortFiles(): number {
  let cleaned = 0;

  try {
    for (const filePath of listPortFiles()) {
      try {
        const raw = readFileSync(filePath, 'utf-8');
        const data: PortFileData = JSON.parse(raw);

        if (!isProcessAlive(data.pid)) {
          // Dead PID — just clean up the file
          unlinkSync(filePath);
          cleaned++;
          logger.debug({ port: data.port, pid: data.pid }, 'Cleaned up stale port file (dead process)');
        } else if (data.pid !== process.pid && isStaleInstance(data)) {
          // Live PID but stale heartbeat. Staleness alone is NOT proof of
          // death — after the machine sleeps longer than HEARTBEAT_STALE_MS,
          // ALL instances look stale at once and whichever reaper ticks first
          // would kill healthy siblings. Verify actual deadness before
          // terminating: extra staleness margin + failed liveness probe.
          if (!isKillEligible(data)) {
            logger.debug(
              { port: data.port, pid: data.pid, lastSeen: data.lastSeen },
              'Stale instance within kill-eligibility margin — skipping',
            );
          } else {
            const health = probeServerHealth(data.port);
            if (health !== false) {
              logger.debug(
                { port: data.port, pid: data.pid, probe: health === true ? 'responding' : 'inconclusive' },
                'Stale-looking instance not confirmed dead by liveness probe — skipping kill',
              );
            } else {
              logger.info(
                { port: data.port, pid: data.pid, startedAt: data.startedAt, lastSeen: data.lastSeen },
                'Detected zombie MCP process (stale heartbeat, health probe failed) — sending SIGTERM to free port',
              );
              terminateProcess(data.pid);
              try { unlinkSync(filePath); } catch { /* best-effort */ }
              cleaned++;
            }
          }
        }
      } catch {
        // Unreadable/unparseable — do NOT delete. A partial read of a file
        // mid-rewrite is indistinguishable from genuine corruption, and
        // deleting it strands a healthy server: it becomes a port-holder
        // with no port file, which the orphan reaper terminates on sight.
        // Writes are atomic now (writePortFileAtomic), so this should be
        // unreachable in practice; leaving the file alone means the worst
        // case is a stale file that the dead-PID branch reclaims later.
        logger.debug({ filePath }, 'Unreadable port file — leaving in place');
      }
    }
  } catch {
    // Can't list the port folders — unusual but not fatal
  }

  return cleaned;
}

/**
 * Async variant of cleanupStalePortFiles for the periodic reaper.
 *
 * Same detection layers and kill-safety gates as the sync version (dead PID →
 * delete file; live-but-stale → kill-eligibility margin + failed liveness
 * probe before terminating; corrupt → delete file), but the probe and the
 * SIGTERM→SIGKILL grace waits are non-blocking so a slow pass never stalls
 * the stdio MCP transport.
 */
export async function cleanupStalePortFilesAsync(): Promise<number> {
  let cleaned = 0;

  try {
    for (const filePath of listPortFiles()) {
      try {
        const raw = readFileSync(filePath, 'utf-8');
        const data: PortFileData = JSON.parse(raw);

        if (!isProcessAlive(data.pid)) {
          // Dead PID — just clean up the file
          unlinkSync(filePath);
          cleaned++;
          logger.debug({ port: data.port, pid: data.pid }, 'Cleaned up stale port file (dead process)');
        } else if (data.pid !== process.pid && isStaleInstance(data)) {
          // Live PID but stale heartbeat. Staleness alone is NOT proof of
          // death — after the machine sleeps longer than HEARTBEAT_STALE_MS,
          // ALL instances look stale at once and whichever reaper ticks first
          // would kill healthy siblings. Verify actual deadness before
          // terminating: extra staleness margin + failed liveness probe.
          if (!isKillEligible(data)) {
            logger.debug(
              { port: data.port, pid: data.pid, lastSeen: data.lastSeen },
              'Stale instance within kill-eligibility margin — skipping',
            );
          } else {
            const health = await probeServerHealthAsync(data.port);
            if (health !== false) {
              logger.debug(
                { port: data.port, pid: data.pid, probe: health === true ? 'responding' : 'inconclusive' },
                'Stale-looking instance not confirmed dead by liveness probe — skipping kill',
              );
            } else {
              logger.info(
                { port: data.port, pid: data.pid, startedAt: data.startedAt, lastSeen: data.lastSeen },
                'Detected zombie MCP process (stale heartbeat, health probe failed) — sending SIGTERM to free port',
              );
              await terminateProcessAsync(data.pid);
              try { unlinkSync(filePath); } catch { /* best-effort */ }
              cleaned++;
            }
          }
        }
      } catch {
        // Unreadable/unparseable — do NOT delete. A partial read of a file
        // mid-rewrite is indistinguishable from genuine corruption, and
        // deleting it strands a healthy server: it becomes a port-holder
        // with no port file, which the orphan reaper terminates on sight.
        // Writes are atomic now (writePortFileAtomic), so this should be
        // unreachable in practice; leaving the file alone means the worst
        // case is a stale file that the dead-PID branch reclaims later.
        logger.debug({ filePath }, 'Unreadable port file — leaving in place');
      }
    }
  } catch {
    // Can't list the port folders — unusual but not fatal
  }

  return cleaned;
}

/**
 * Deep scan for orphaned MCP server processes that hold ports but have no port files.
 * These are processes left behind by Claude Desktop when tabs close without proper cleanup.
 *
 * Uses lsof (macOS/Linux) to find PIDs listening on each port in the range,
 * then verifies they're figma-console-mcp before terminating.
 *
 * Call AFTER cleanupStalePortFiles() — that handles the port-file-based cleanup first,
 * then this catches any remaining ghosts.
 */
export function cleanupOrphanedProcesses(
  preferredPort: number = DEFAULT_WS_PORT,
  options: { minAgeMs?: number } = {},
): number {
  // Only supported on macOS/Linux (lsof)
  if (process.platform === 'win32') return 0;

  const minAgeMs = options.minAgeMs ?? ORPHAN_MIN_AGE_MS;
  let cleaned = 0;
  const myPid = process.pid;
  const ports = getPortRange(preferredPort);

  // Collect PIDs that have valid port files (known-good servers)
  const knownPids = new Set<number>();
  for (const port of ports) {
    for (const data of readPortFiles(port)) knownPids.add(data.pid);
  }
  knownPids.add(myPid); // Never kill ourselves

  for (const port of ports) {
    try {
      // Find PIDs listening on this port via lsof
      const { execSync } = require('child_process');
      const output = execSync(`lsof -i :${port} -sTCP:LISTEN -t 2>/dev/null`, {
        encoding: 'utf-8',
        timeout: 3000,
      }).trim();

      if (!output) continue;

      const pids = output.split('\n').map(Number).filter(Boolean);

      for (const pid of pids) {
        if (knownPids.has(pid)) continue; // Skip known-good servers

        // Verify this is actually a figma-console-mcp process before killing
        try {
          const cmdline = execSync(`ps -p ${pid} -o command= 2>/dev/null`, {
            encoding: 'utf-8',
            timeout: 2000,
          }).trim();

          if (isMcpServerCommand(cmdline)) {
            // Don't reap a sibling that is still starting up (bound a port but
            // hasn't advertised yet). Real orphans are far older than this.
            const ageMs = getProcessAgeMs(pid);
            if (minAgeMs > 0 && ageMs !== null && ageMs < minAgeMs) {
              continue;
            }

            // See the async path: a missing port file is not proof of death.
            // Only a definitive probe failure authorises termination.
            const health = probeServerHealth(port);
            if (health !== false) {
              logger.debug(
                { port, pid, probe: health === true ? 'responding' : 'inconclusive' },
                'Port-holder without a port file is still serving /health — skipping kill',
              );
              continue;
            }

            logger.info(
              { port, pid, command: cmdline.substring(0, 120) },
              'Terminating orphaned MCP server (no port file, holding port, health probe failed)',
            );
            // terminateProcess escalates SIGTERM -> SIGKILL. Only count it as
            // cleaned when the process is confirmed gone, so the log reflects
            // reality (the old code counted attempts and reported success even
            // when a SIGTERM-ignoring zombie survived).
            if (terminateProcess(pid)) {
              cleaned++;
            } else {
              logger.warn({ port, pid }, 'Failed to terminate orphaned MCP server (survived SIGKILL)');
            }
          }
        } catch {
          // Can't read process info — skip to be safe
        }
      }
    } catch {
      // lsof failed for this port — skip
    }
  }

  if (cleaned > 0) {
    // Give terminated processes a moment to release their ports
    try {
      const { execSync } = require('child_process');
      execSync('sleep 0.5', { timeout: 2000 });
    } catch { /* non-critical */ }
    logger.info({ cleaned }, `Cleaned up ${cleaned} orphaned MCP server process(es)`);
  }

  return cleaned;
}

/** Whether a process command line identifies a figma-console-mcp server. */
function isMcpServerCommand(cmdline: string): boolean {
  return cmdline.includes('figma-console-mcp') || cmdline.includes('figma_console_mcp') || cmdline.includes('local.js');
}

/**
 * List PIDs listening on ports in the range via a single batched lsof call.
 * Returns a map of pid → first listening port seen (for logging). The sync
 * startup path runs lsof once per port; batching matters here because the
 * periodic reaper must not hold the event loop across 10 sequential calls.
 */
async function listListeningPidsAsync(ports: number[]): Promise<Map<number, number>> {
  const pidToPort = new Map<number, number>();
  const low = ports[0];
  const high = ports[ports.length - 1];

  let stdout = '';
  try {
    ({ stdout } = await execFileAsync(
      'lsof',
      ['-nP', `-iTCP:${low}-${high}`, '-sTCP:LISTEN', '-Fpn'],
      { timeout: 5000 },
    ));
  } catch (error: any) {
    // lsof exits 1 when nothing matches; any partial output is still usable
    stdout = typeof error?.stdout === 'string' ? error.stdout : '';
  }

  // -F output: `p<pid>` starts a process group, `n<host:port>` lines follow
  let currentPid: number | null = null;
  for (const line of stdout.split('\n')) {
    if (line.startsWith('p')) {
      const pid = parseInt(line.slice(1), 10);
      currentPid = Number.isFinite(pid) ? pid : null;
    } else if (line.startsWith('n') && currentPid !== null) {
      const m = line.match(/:(\d+)(?:\s|$)/);
      if (!m) continue;
      const port = parseInt(m[1], 10);
      if (ports.includes(port) && !pidToPort.has(currentPid)) {
        pidToPort.set(currentPid, port);
      }
    }
  }

  return pidToPort;
}

/**
 * Async variant of cleanupOrphanedProcesses for the periodic reaper.
 *
 * Same safety guards as the sync version (known-PID skip, MCP command-line
 * check, ORPHAN_MIN_AGE_MS age guard, confirmed-kill counting), but all child
 * processes run via async execFile and the lsof scan is a single batched call
 * over the port range — a slow tick no longer freezes in-flight tool calls on
 * the stdio transport.
 */
export async function cleanupOrphanedProcessesAsync(
  preferredPort: number = DEFAULT_WS_PORT,
  options: { minAgeMs?: number } = {},
): Promise<number> {
  // Only supported on macOS/Linux (lsof)
  if (process.platform === 'win32') return 0;

  const minAgeMs = options.minAgeMs ?? ORPHAN_MIN_AGE_MS;
  let cleaned = 0;
  const myPid = process.pid;
  const ports = getPortRange(preferredPort);

  // Collect PIDs that have valid port files (known-good servers)
  const knownPids = new Set<number>();
  for (const port of ports) {
    for (const data of readPortFiles(port)) knownPids.add(data.pid);
  }
  knownPids.add(myPid); // Never kill ourselves

  const pidToPort = await listListeningPidsAsync(ports);

  for (const [pid, port] of pidToPort) {
    if (knownPids.has(pid)) continue; // Skip known-good servers

    // Verify this is actually a figma-console-mcp process before killing
    try {
      const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'command='], {
        timeout: 2000,
      });
      const cmdline = stdout.trim();

      if (isMcpServerCommand(cmdline)) {
        // Don't reap a sibling that is still starting up (bound a port but
        // hasn't advertised yet). Real orphans are far older than this.
        const ageMs = await getProcessAgeMsAsync(pid);
        if (minAgeMs > 0 && ageMs !== null && ageMs < minAgeMs) {
          continue;
        }

        // A missing port file is not proof of death — it can also mean a
        // transient read failure, or a file removed out from under a healthy
        // server. Ask the server itself before killing it. Same verdict
        // semantics as the stale-file path: only a definitive `false`
        // (probe ran, nothing answered) authorises termination.
        const health = await probeServerHealthAsync(port);
        if (health !== false) {
          logger.debug(
            { port, pid, probe: health === true ? 'responding' : 'inconclusive' },
            'Port-holder without a port file is still serving /health — re-advertising is its job, not ours; skipping kill',
          );
          continue;
        }

        logger.info(
          { port, pid, command: cmdline.substring(0, 120) },
          'Terminating orphaned MCP server (no port file, holding port, health probe failed)',
        );
        // Only count confirmed kills, matching the sync path.
        if (await terminateProcessAsync(pid)) {
          cleaned++;
        } else {
          logger.warn({ port, pid }, 'Failed to terminate orphaned MCP server (survived SIGKILL)');
        }
      }
    } catch {
      // Can't read process info — skip to be safe
    }
  }

  if (cleaned > 0) {
    // Give terminated processes a moment to release their ports
    await sleepMs(500);
    logger.info({ cleaned }, `Cleaned up ${cleaned} orphaned MCP server process(es)`);
  }

  return cleaned;
}

/**
 * Last-resort eviction: terminate the least recently used MCP server instance to free a port.
 *
 * "Least recently used" is the last tool call, falling back to start time for
 * a server that has never handled one. So a server started for a thread that
 * never touched Figma goes before an older one a thread is still working with.
 *
 * Called ONLY when all ports in the range are exhausted after both cleanup phases
 * (cleanupStalePortFiles + cleanupOrphanedProcesses) have already run. This handles
 * the case where old instances are still alive and heartbeating but no longer needed
 * (e.g., from yesterday's Claude Desktop session that was closed without terminating
 * the MCP server process).
 *
 * Safety guards:
 *   - Only evicts instances older than EVICTION_MIN_AGE_MS (2 min) to prevent cascade
 *   - Never evicts our own PID
 *   - Re-reads port file before kill to avoid TOCTOU race
 *   - Uses SIGTERM for graceful shutdown
 *   - Waits briefly for port release before returning
 *
 * @returns true if an instance was evicted (caller should retry port binding), false otherwise
 */
export function evictOldestInstance(preferredPort: number = DEFAULT_WS_PORT): boolean {
  const myPid = process.pid;
  const ports = getPortRange(preferredPort);
  const candidates: (PortFileData & { filePath: string })[] = [];

  // Collect all valid port file entries that aren't us
  for (const port of ports) {
    for (const filePath of portFilePaths(port)) {
      try {
        if (!existsSync(filePath) || !isOwnPortFile(filePath)) continue;
        const raw = readFileSync(filePath, 'utf-8');
        const data: PortFileData = JSON.parse(raw);
        if (data.pid === myPid) continue; // Never evict ourselves
        if (!isProcessAlive(data.pid)) {
          // Dead process — just clean up the file (port should already be free)
          try { unlinkSync(filePath); } catch { /* best-effort */ }
          continue;
        }
        // One entry per process: a server's copies say the same thing
        if (candidates.some((c) => c.pid === data.pid)) continue;
        candidates.push({ ...data, filePath });
      } catch {
        // Corrupt or unreadable — skip
      }
    }
  }

  if (candidates.length === 0) {
    logger.debug('No eviction candidates — ports may be held by non-MCP processes');
    return false;
  }

  // Least recently used first: last tool call, else start time. A server that
  // has never handled a tool call sorts by when it started, ahead of any
  // server used since then. Servers started or used in the last
  // EVICTION_MIN_AGE_MS are never evicted (prevents cascades, and never cuts
  // off a thread mid-task).
  const lastUsed = (c: PortFileData) => new Date(c.lastToolCall ?? c.startedAt).getTime();
  const now = Date.now();
  const eligible = candidates
    .filter((c) => now - new Date(c.startedAt).getTime() >= EVICTION_MIN_AGE_MS && now - lastUsed(c) >= EVICTION_MIN_AGE_MS)
    .sort((a, b) => lastUsed(a) - lastUsed(b));

  if (eligible.length === 0) {
    logger.info(
      { candidates: candidates.length },
      'Every other instance started or handled a tool call recently — skipping eviction',
    );
    return false;
  }

  const oldest = eligible[0];
  const ageMs = now - new Date(oldest.startedAt).getTime();

  // Re-read the port file to avoid TOCTOU race
  try {
    const raw = readFileSync(oldest.filePath, 'utf-8');
    const freshData: PortFileData = JSON.parse(raw);
    if (freshData.pid !== oldest.pid) {
      // PID changed between reads — another process took over, skip
      return false;
    }
    if (Date.now() - lastUsed(freshData) < EVICTION_MIN_AGE_MS) {
      // It handled a tool call since we first read it — it's in use, skip
      return false;
    }
  } catch {
    // File disappeared — port may already be free
    return true;
  }

  logger.info(
    { port: oldest.port, pid: oldest.pid, startedAt: oldest.startedAt, lastToolCall: oldest.lastToolCall ?? null, ageHours: Math.round(ageMs / 3600000 * 10) / 10 },
    'Evicting least recently used MCP server instance to free port (all ports exhausted)',
  );

  terminateProcess(oldest.pid);
  // Its file and the copies of it: a file left behind names a pid the system will reuse
  for (const filePath of portFilePaths(oldest.port)) {
    try {
      if (!existsSync(filePath) || !isOwnPortFile(filePath)) continue;
      const left: PortFileData = JSON.parse(readFileSync(filePath, 'utf-8'));
      if (left.pid === oldest.pid) unlinkSync(filePath);
    } catch { /* best-effort */ }
  }

  // Brief wait for the port to be released by the OS
  try {
    const { execSync } = require('child_process');
    execSync('sleep 0.5', { timeout: 2000 });
  } catch { /* non-critical */ }

  return true;
}

/**
 * Message for a bridge tool call when this server could not bind any port in
 * the range (all EADDRINUSE, nothing evictable at startup). Lists the
 * instances holding the ports so the user can tell which sessions to close.
 * Pure: pass the result of discoverActiveInstances().
 */
export function formatPortsBusyMessage(
  instances: PortFileData[],
  preferredPort: number = DEFAULT_WS_PORT,
  rangeSize: number = PORT_RANGE_SIZE,
): string {
  const rangeEnd = preferredPort + rangeSize - 1;
  const lines: string[] = [
    `This figma-console-mcp server has no bridge port: all ${rangeSize} ports (${preferredPort}-${rangeEnd}) were already taken when it started, so the Desktop Bridge plugin cannot reach it.`,
    '',
  ];

  const sorted = [...instances].sort((a, b) => a.port - b.port);
  if (sorted.length > 0) {
    lines.push('Ports are held by these other figma-console-mcp sessions:');
    for (const i of sorted) {
      const lastUsed = i.lastToolCall ? `, last tool call ${i.lastToolCall}` : ', no tool calls yet';
      lines.push(`  - port ${i.port}: pid ${i.pid}, started ${i.startedAt}${lastUsed}`);
    }
  } else {
    lines.push('No figma-console-mcp sessions are advertised on these ports, so other programs may be holding them.');
  }

  lines.push(
    '',
    'To fix: close Claude tabs or terminal sessions you no longer need (or kill the pids above), then restart this MCP server.',
    `On restart, a session that has been idle for more than ${EVICTION_MIN_AGE_MS / 60000} minutes is shut down automatically to free a port.`,
  );
  return lines.join('\n');
}

/**
 * Register process exit handlers to clean up port advertisement file.
 * Should be called once after the port is successfully bound.
 */
export function registerPortCleanup(port: number): void {
  const cleanup = () => unadvertisePort(port);

  process.on('exit', cleanup);

  // Prepend our cleanup — it runs first before the existing SIGINT/SIGTERM
  // handlers in local.ts main() call process.exit()
  process.prependListener('SIGINT', cleanup);
  process.prependListener('SIGTERM', cleanup);
}

/**
 * Start a periodic background reaper that re-runs the cleanup passes while this
 * server is alive. Startup-only reaping leaves orphans to accumulate between
 * launches (a sibling client that closes without its server exiting cleanly
 * keeps holding a port until the *next* server starts). Periodic reaping keeps
 * the range clean continuously.
 *
 * Safe against live siblings: they hold fresh advertisement files (heartbeat
 * every 30s) so they are in the known-PID set and skipped, and the age guard in
 * cleanupOrphanedProcesses protects mid-startup siblings.
 *
 * The tick runs the fully-async cleanup variants — the sync ones issue
 * blocking lsof/ps/curl calls (seconds each under load), which would stall
 * the stdio MCP transport and freeze in-flight tool calls. Only the startup
 * path (before the transport is serving requests) uses the sync variants.
 *
 * The interval is unref'd so it never keeps the process alive on its own.
 *
 * @returns a stop function that clears the interval.
 */
export function startPeriodicReaper(preferredPort: number = DEFAULT_WS_PORT): () => void {
  let running = false;
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (running) return; // previous tick still in flight — skip this one
    running = true;
    try {
      // Refresh our OWN advertisement first so sibling reapers see us fresh.
      // Post-sleep, every instance's lastSeen is stale simultaneously — the
      // first reaper to tick must not look like a zombie to the others.
      // refreshPortAdvertisement is a no-op for files owned by other PIDs,
      // so scanning the whole range only touches our own file.
      for (const port of getPortRange(preferredPort)) {
        refreshPortAdvertisement(port);
      }
      await cleanupStalePortFilesAsync();
      if (stopped) return;
      await cleanupOrphanedProcessesAsync(preferredPort);
    } catch (error) {
      logger.warn({ error }, 'Periodic reaper tick failed');
    } finally {
      running = false;
    }
  };

  const interval = setInterval(() => { void tick(); }, REAP_INTERVAL_MS);
  if (typeof interval.unref === 'function') interval.unref();
  return () => {
    stopped = true;
    clearInterval(interval);
  };
}
