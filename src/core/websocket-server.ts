/**
 * WebSocket Bridge Server (Multi-Client)
 *
 * Creates a WebSocket server that multiple Desktop Bridge plugin instances connect to.
 * Each instance represents a different Figma file and is identified by its fileKey
 * (sent via FILE_INFO on connection). Per-file state (selection, document changes,
 * console logs) is maintained independently.
 *
 * Active file tracking: The "active" file is automatically switched when the user
 * interacts with a file (selection/page changes) or can be set explicitly via
 * setActiveFile(). All backward-compatible getters return data from the active file.
 *
 * Data flow: MCP Server ←WebSocket→ ui.html ←postMessage→ code.js ←figma.*→ Figma
 */

import { WebSocketServer as WSServer, WebSocket } from 'ws';
import { EventEmitter } from 'events';
import { createServer as createHttpServer, IncomingMessage, ServerResponse } from 'http';
import type { Server as HttpServer } from 'http';
import { readFileSync } from 'fs';
import { connect as netConnect } from 'net';
import type { AddressInfo } from 'net';
import { join } from 'path';
import { createChildLogger } from './logger.js';
import { PACKAGE_ROOT } from './resolve-package-root.js';
import type { ConsoleLogEntry } from './types/index.js';
import { bridgeCommandFailure } from './bridge-result.js';

// Read version from package.json using the resolved package root.
// PACKAGE_ROOT uses import.meta.url in ESM (production) and __dirname in CJS (Jest).
let SERVER_VERSION = '0.0.0';
try {
  SERVER_VERSION = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf-8')).version;
} catch {
  // Non-critical — version will show as 0.0.0
}

/** This package's version, as published — what MCP clients are told in `initialize`. */
export function getServerVersion(): string {
  return SERVER_VERSION;
}

/**
 * Extract the PLUGIN_VERSION constant from figma-desktop-bridge/code.js source.
 * Returns null when the constant is absent or malformed.
 */
export function parseBundledPluginVersion(codeJsSource: string): string | null {
  const match = codeJsSource.match(/var PLUGIN_VERSION\s*=\s*'(\d+\.\d+\.\d+)'/);
  return match ? match[1] : null;
}

// The version of the plugin files THIS package ships — i.e. what a manifest
// re-import would install. This is deliberately NOT the package version:
// server-only releases (deps, docs, server code) bump package.json without
// touching figma-desktop-bridge/, and comparing the plugin against
// SERVER_VERSION would falsely nag users to re-import an already-current
// plugin (seen live: plugin 1.33.0 + server 1.33.1 → spurious update banner).
let BUNDLED_PLUGIN_VERSION = SERVER_VERSION;
try {
  const parsed = parseBundledPluginVersion(
    readFileSync(join(PACKAGE_ROOT, 'figma-desktop-bridge', 'code.js'), 'utf-8')
  );
  if (parsed) BUNDLED_PLUGIN_VERSION = parsed;
} catch {
  // Non-critical — fall back to SERVER_VERSION (pre-v1.33.2 behavior)
}

/** Version of the plugin files bundled with this server (what a re-import installs). */
export function getBundledPluginVersion(): string {
  return BUNDLED_PLUGIN_VERSION;
}

/**
 * Compare two `major.minor.patch` strings. Returns <0 when a precedes b, 0 when
 * equal, >0 when a follows b, and null when either side isn't parseable.
 */
export function compareSemver(a: string, b: string): number | null {
  const parse = (v: string): number[] | null => {
    const parts = v.trim().split('.');
    if (parts.length !== 3) return null;
    const nums = parts.map((p) => Number(p));
    return nums.every((n) => Number.isInteger(n) && n >= 0) ? nums : null;
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/**
 * A plugin needs re-importing when it reports no version (predates version
 * reporting) or an OLDER version than the plugin files this server ships.
 * The server's own package version is irrelevant here.
 *
 * The direction matters. This used to be a bare `!==`, which also fired when
 * the connected plugin was NEWER than the server's bundled copy — telling the
 * user to re-import, which can only ever install the same or a newer plugin,
 * so the banner could never be cleared. That is not a rare state: the port
 * range means several server instances run at once, and during an upgrade the
 * older ones keep an outdated BUNDLED_PLUGIN_VERSION in memory (it is parsed
 * once at module load) while the freshly re-imported plugin is already current.
 * Every stale server then nags a correctly-updated plugin. Observed live on
 * v1.39.0 with four leftover v1.38.2 servers.
 *
 * An older server has nothing to offer a newer plugin, so it stays quiet.
 */
export function computePluginUpdateAvailable(
  pluginVersion: string | null,
  bundledPluginVersion: string
): boolean {
  if (!pluginVersion) return true;
  const cmp = compareSemver(pluginVersion, bundledPluginVersion);
  // Unparseable on either side — fall back to the conservative inequality so a
  // genuinely odd plugin build still prompts rather than passing silently.
  if (cmp === null) return pluginVersion !== bundledPluginVersion;
  return cmp < 0;
}

const logger = createChildLogger({ component: 'websocket-server' });

export interface WebSocketServerOptions {
  port: number;
  host?: string;
  /**
   * Version of the plugin files shipped with this server, used for the
   * FILE_INFO version handshake. Defaults to the PLUGIN_VERSION parsed from
   * the packaged figma-desktop-bridge/code.js. Overridable for tests.
   */
  bundledPluginVersion?: string;
}

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (reason: any) => void;
  method: string;
  timeoutId: ReturnType<typeof setTimeout>;
  createdAt: number;
  targetFileKey: string;
}

/**
 * A request that timed out before the plugin answered. Figma can't interrupt a
 * running plugin script, so the plugin may still be working on it, and
 * commands sent after it wait in line behind it.
 */
interface AbandonedRequest {
  method: string;
  sentAt: number;
  timedOutAt: number;
  targetFileKey: string;
  /** Socket the request went out on; a reconnect means the plugin restarted. */
  ws: WebSocket;
}

/** A file whose plugin stopped answering: two requests in a row timed out. */
interface StalledFile {
  method: string;
  sentAt: number;
  since: number;
  ws: WebSocket;
}

/** Forget timed-out requests after this long; a reply that late is just logged as unsolicited. */
const ABANDONED_REQUEST_TTL_MS = 15 * 60 * 1000;
/** Stop failing fast after this long, so a plugin that recovered without replying gets traffic again. */
const STALL_MAX_MS = 10 * 60 * 1000;

export interface ConnectedFileInfo {
  fileName: string;
  fileKey: string | null;
  currentPage?: string;
  currentPageId?: string;
  editorType?: 'figma' | 'figjam' | 'dev' | 'slides';
  connectedAt: number;
  /** Version reported by the imported plugin's code.js (FILE_INFO). Null when the plugin predates version reporting. */
  pluginVersion?: string | null;
  /** True when the imported plugin's version differs from the plugin files bundled with this server — the user should re-import manifest.json. */
  pluginUpdateAvailable?: boolean;
}

export interface SelectionInfo {
  nodes: Array<{
    id: string;
    name: string;
    type: string;
    width?: number;
    height?: number;
  }>;
  count: number;
  page: string;
  timestamp: number;
}

export interface DocumentChangeEntry {
  hasStyleChanges: boolean;
  hasNodeChanges: boolean;
  changedNodeIds: string[];
  changeCount: number;
  timestamp: number;
}

/**
 * v1.25.0: A single metadata-only change captured by the plugin and forwarded
 * over the WebSocket. Tracks the two fields Figma REST never exposes in version
 * snapshots — `description` and `annotations` — so `figma_diff_versions` can
 * surface them by correlating buffer entries to the diff time window.
 *
 * The plugin captures these on `figma.on('documentchange')` when a PROPERTY_CHANGE
 * touches one of those fields. Only the NEW value is captured (Figma's event
 * doesn't include before/after). The diff engine treats the from-version's
 * value as "whatever it was at the start of the window" — buffer entries
 * within the window are interpreted as "during this version range, the field
 * was edited; final value at end of window is shown."
 */
export interface MetadataChangeEntry {
  node_id: string;
  node_name: string | null;
  node_type: string | null;
  field: 'description' | 'annotations';
  new_value: any;
  timestamp: number;
}

/**
 * Per-file client connection state.
 * Each Figma file with the Desktop Bridge plugin open gets its own ClientConnection.
 */
export interface ClientConnection {
  ws: WebSocket;
  fileInfo: ConnectedFileInfo;
  selection: SelectionInfo | null;
  documentChanges: DocumentChangeEntry[];
  /** v1.25.0: per-file ring buffer of description/annotation change events */
  metadataChanges: MetadataChangeEntry[];
  consoleLogs: ConsoleLogEntry[];
  lastActivity: number;
  lastPongAt: number;
  gracePeriodTimer: ReturnType<typeof setTimeout> | null;
}

export class FigmaWebSocketServer extends EventEmitter {
  private wss: WSServer | null = null;
  /** One per address the server listens on (see listen). They share the request handler and `wss`. */
  private httpServers: HttpServer[] = [];
  /** False until every address is bound: a server that is about to give the port up accepts no plugin. */
  private _acceptingUpgrades = false;
  /** Named clients indexed by fileKey — each represents a connected Figma file */
  private clients: Map<string, ClientConnection> = new Map();
  /** Clients awaiting FILE_INFO identification, mapped to their pending timeout */
  private _pendingClients: Map<WebSocket, ReturnType<typeof setTimeout>> = new Map();
  /** The fileKey of the currently active (targeted) file */
  private _activeFileKey: string | null = null;
  /**
   * When true, the active file is pinned: new connections, reconnects, and
   * user interaction (selection/page changes) will NOT move the active target.
   * Lets the agent work in one file while the user works in another without
   * commands silently routing to the wrong file. If the locked file
   * disconnects, the pin is held (see _heldPin) rather than moved.
   */
  private _targetLocked = false;
  /**
   * A pin whose file isn't connected: the pinned file disconnected, or the agent
   * pinned a file that wasn't open yet. While set, commands without an explicit
   * file are refused instead of going to whichever file is connected, and no other
   * file becomes active on its own. Cleared when that file connects (it is pinned
   * again), on an explicit switch, or on unlock.
   */
  private _heldPin: { fileKey: string; fileName: string | null } | null = null;
  private pendingRequests: Map<string, PendingRequest> = new Map();
  private abandonedRequests: Map<string, AbandonedRequest> = new Map();
  private stalledFiles: Map<string, StalledFile> = new Map();
  private requestIdCounter = 0;
  private options: WebSocketServerOptions;
  private _isStarted = false;
  private _startedAt = Date.now();
  /** Set when ::1 was bound but refused connections at startup: the address clients reach us on. */
  private _loopbackFallback: string | null = null;
  /** Reachability check for the bound IPv6 loopback. Replaceable in tests. */
  static loopbackProbe: (host: string, port: number) => Promise<boolean> = (host, port) => canConnect(host, port, 1000);
  /**
   * The addresses the default host claims, in bind order. The order is the same
   * for every server, so of two that start together one wins the first address
   * and the other moves on without touching the second. Replaceable in tests.
   */
  static loopbackAddresses: string[] = ['127.0.0.1', '::1'];
  private consoleBufferSize = 1000;
  private documentChangeBufferSize = 200;
  /** Heartbeat interval for detecting dead connections via ping/pong */
  private _heartbeatInterval: ReturnType<typeof setInterval> | null = null;

  constructor(options: WebSocketServerOptions) {
    super();
    this.options = options;
    this._startedAt = Date.now();
  }

  /**
   * Handle HTTP requests on the same port as WebSocket.
   * Serves a JSON `/health` (also at `/`) endpoint with version and connected-file
   * info. No plugin-UI route exists — the plugin loads its own `ui.html` from disk
   * via the Figma plugin runtime; the legacy `/plugin/ui` bootloader endpoint was
   * removed in the Phase 3 cleanup.
   */
  private handleHttpRequest(req: IncomingMessage, res: ServerResponse): void {
    // CORS headers for Figma plugin iframe (sandboxed, origin: null)
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = req.url || '/';

    // Health/version endpoint
    if (url === '/health' || url === '/') {
      const now = Date.now();
      const connectedClients = Array.from(this.clients.values()).filter(
        c => c.ws.readyState === WebSocket.OPEN && (now - c.lastPongAt) < 90000
      ).length;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        version: SERVER_VERSION,
        clients: this.clients.size,
        connectedClients,
        uptime: Math.floor((now - this._startedAt) / 1000),
      }));
      return;
    }

    // 404 for anything else
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not Found');
  }

  /**
   * Start the HTTP + WebSocket server.
   * HTTP serves `/health`; WebSocket handles plugin communication.
   */
  async start(): Promise<void> {
    if (this._isStarted) return;

    // One WebSocket server for every address we listen on. It has no HTTP
    // server of its own: each one passes its upgrades here (see listenOn).
    const wss = new WSServer({
      noServer: true,
      maxPayload: 100 * 1024 * 1024, // 100MB — screenshots and large component data can be big
      verifyClient: (info, callback) => {
        // Mitigate Cross-Site WebSocket Hijacking (CSWSH):
        // Reject connections from unexpected browser origins.
        const origin = info.origin;
        // Exact match only — startsWith would let e.g.
        // https://www.figma.com.attacker.example through.
        const allowed =
          !origin ||                           // No origin — local process (e.g. Node.js client)
          origin === 'null' ||                  // Sandboxed iframe / Figma Desktop plugin UI
          origin === 'https://www.figma.com' ||
          origin === 'https://figma.com';
        if (allowed) {
          callback(true);
        } else {
          logger.warn({ origin }, 'Rejected WebSocket connection from unauthorized origin');
          callback(false, 403, 'Unauthorized Origin');
        }
      },
    });
    wss.on('error', (error) => logger.error({ error }, 'HTTP/WebSocket server error'));

    wss.on('connection', (ws: WebSocket) => {
      // Add to pending until FILE_INFO identifies the file
      const pendingTimeout = setTimeout(() => {
        if (this._pendingClients.has(ws)) {
          this._pendingClients.delete(ws);
          logger.warn('Pending WebSocket client timed out without sending FILE_INFO');
          ws.close(1000, 'File identification timeout');
        }
      }, 30000);
      this._pendingClients.set(ws, pendingTimeout);

      // Send server identity to the client for debugging and logging
      try {
        ws.send(JSON.stringify({
          type: 'SERVER_HELLO',
          data: {
            port: this.address()?.port,
            pid: process.pid,
            serverVersion: SERVER_VERSION,
            startedAt: this._startedAt,
          },
        }));
      } catch {
        // Non-critical — client will still work without SERVER_HELLO
      }

      logger.info(
        { totalClients: this.clients.size, pendingClients: this._pendingClients.size },
        'New WebSocket connection (pending file identification)'
      );

      ws.on('message', (data: import('ws').RawData) => {
        try {
          let text: string;
          if (typeof data === 'string') {
            text = data;
          } else if (Buffer.isBuffer(data)) {
            text = data.toString();
          } else if (Array.isArray(data)) {
            text = Buffer.concat(data).toString();
          } else {
            text = Buffer.from(data as ArrayBuffer).toString();
          }
          const message = JSON.parse(text);
          this.handleMessage(message, ws);
        } catch (error) {
          logger.error({ error }, 'Failed to parse WebSocket message');
        }
      });

      ws.on('close', (code: number, reason: Buffer) => {
        this.handleClientDisconnect(ws, code, reason.toString());
      });

      ws.on('error', (error: any) => {
        logger.error({ error }, 'WebSocket client error');
      });

      // Track pong responses for heartbeat-based liveness detection.
      // Browser WebSocket clients auto-respond to pings per RFC 6455 —
      // no plugin-side code changes needed.
      (ws as any).isAlive = true;
      ws.on('pong', () => {
        (ws as any).isAlive = true;
        // Update lastPongAt on the named client if identified
        const found = this.findClientByWs(ws);
        if (found) {
          found.client.lastPongAt = Date.now();
        }
      });
    });

    this.wss = wss;
    try {
      await this.listen();
    } catch (error) {
      // Startup failures (EADDRINUSE, etc.): nothing is left listening, so the
      // caller can try the next port.
      this._acceptingUpgrades = false;
      this.wss = null;
      for (const ws of wss.clients) ws.terminate();
      try { wss.close(); } catch { /* ignore */ }
      await Promise.all(this.httpServers.splice(0).map(closeHttpServer));
      throw error;
    }

    this._isStarted = true;
    this.startHeartbeat();
    logger.info(
      { port: this.address()?.port ?? this.options.port, addresses: this.addresses().map((a) => a.address), loopbackFallback: this._loopbackFallback },
      'WebSocket bridge server started (with HTTP plugin UI endpoint)'
    );
  }

  /**
   * Bind the port.
   *
   * With the default host the port is claimed on BOTH loopback addresses.
   * `listen(port, 'localhost')` binds only the one `localhost` resolves to
   * first, which left the same port number free on the other: a second server
   * could take it there, and the plugin, which connects to `localhost`, reached
   * only one of the two. Seen with FIGMA_WS_HOST=127.0.0.1 beside a default
   * server on ::1, and when a server left an unreachable ::1 for 127.0.0.1.
   *
   * EADDRINUSE on either address releases both, so the caller tries the next
   * port. A machine without one of the two addresses (no IPv6 loopback, say)
   * serves on the other. An explicit host is the user's choice and is bound
   * as given.
   */
  private async listen(): Promise<void> {
    this._loopbackFallback = null;
    const host = this.options.host;
    if (host && host !== 'localhost') {
      // A loopback address given by name claims only that address. If another
      // server already answers on the other loopback address with this number
      // (a server from before 2.5.2 holds ::1 only), the plugin, which dials
      // `localhost`, would reach that one and never this one: treat the number
      // as taken so the caller moves to the next port.
      const sibling = host === '127.0.0.1' ? '::1' : host === '::1' ? '127.0.0.1' : null;
      if (sibling && this.options.port !== 0 && (await canConnect(sibling, this.options.port, 500))) {
        throw Object.assign(new Error(`Port ${this.options.port} is in use on ${sibling} by another server`), { code: 'EADDRINUSE' });
      }
      this.httpServers = [await this.listenOn(host, this.options.port)];
      this._acceptingUpgrades = true;
      return;
    }

    // Port 0 (tests) lets the system pick the number on the first address. If
    // that number is taken on the second, pick again instead of failing.
    const attempts = this.options.port === 0 ? 5 : 1;
    for (let attempt = 1; ; attempt++) {
      try {
        this.httpServers = await this.listenOnLoopback(this.options.port);
        break;
      } catch (error: any) {
        if (error?.code !== 'EADDRINUSE' || attempt >= attempts) throw error;
      }
    }
    this._acceptingUpgrades = true;

    // ::1 can be bound and still refuse every connection (a Mac out of local
    // ports after a long uptime). Clients then reach us on 127.0.0.1, and
    // figma_get_status says so. The port stays claimed on ::1: giving it up
    // (the re-bind this replaces) is how a second server got the same number.
    const v6 = this.httpServers.find((server) => (server.address() as AddressInfo).address === '::1');
    if (v6 && this.httpServers.length > 1) {
      const port = (v6.address() as AddressInfo).port;
      if (!(await FigmaWebSocketServer.loopbackProbe('::1', port))) {
        logger.warn({ port }, 'IPv6 loopback (::1) is not accepting connections (often a Mac out of local ports after a long uptime); the bridge is reachable on 127.0.0.1');
        this._loopbackFallback = '127.0.0.1';
      }
    }
  }

  /** The port on every loopback address this machine has, or on none of them. */
  private async listenOnLoopback(requestedPort: number): Promise<HttpServer[]> {
    const bound: HttpServer[] = [];
    let port = requestedPort;
    let unavailable: unknown = null;
    try {
      for (const address of FigmaWebSocketServer.loopbackAddresses) {
        try {
          const server = await this.listenOn(address, port);
          bound.push(server);
          port = (server.address() as AddressInfo).port; // the number the first address got, for port 0
        } catch (error: any) {
          if (!isAddressFamilyUnavailable(error)) throw error;
          unavailable = error; // this machine has no such address: the other one serves
        }
      }
      if (bound.length === 0) throw unavailable ?? new Error('No loopback address to listen on');
      return bound;
    } catch (error) {
      await Promise.all(bound.map(closeHttpServer));
      throw error;
    }
  }

  /** One HTTP server on host:port, with the shared request handler and its upgrades passed to `wss`. */
  private listenOn(host: string, port: number): Promise<HttpServer> {
    return new Promise((resolve, reject) => {
      const server = createHttpServer((req, res) => this.handleHttpRequest(req, res));
      server.on('upgrade', (req, socket, head) => {
        const wss = this.wss;
        if (!wss || !this._acceptingUpgrades) {
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
      });
      const onStartupError = (error: unknown) => reject(error);
      server.once('error', onStartupError);
      server.listen(port, host, () => {
        server.removeListener('error', onStartupError);
        server.on('error', (error) => logger.error({ error }, 'HTTP/WebSocket server error'));
        resolve(server);
      });
    });
  }

  /**
   * Find a named client connection by its WebSocket reference
   */
  private findClientByWs(ws: WebSocket): { fileKey: string; client: ClientConnection } | null {
    for (const [fileKey, client] of this.clients) {
      if (client.ws === ws) return { fileKey, client };
    }
    return null;
  }

  /**
   * Handle incoming message from a plugin UI WebSocket connection
   */
  private handleMessage(message: any, ws: WebSocket): void {
    // Response to a command we sent
    if (message.id && this.pendingRequests.has(message.id)) {
      const pending = this.pendingRequests.get(message.id)!;

      // Verify the response arrived on the socket belonging to the file the
      // command targeted — a matching id alone must not let a different
      // client resolve (or spoof) another file's request.
      const sender = this.findClientByWs(ws);
      const socketVerified = sender
        ? sender.fileKey === pending.targetFileKey
        // Pre-identification socket (no FILE_INFO yet): only safe when it is
        // unambiguous — exactly one socket connected to the server at all.
        : (this.wss?.clients.size ?? 0) === 1;

      if (!socketVerified) {
        logger.warn(
          {
            id: message.id,
            method: pending.method,
            senderFileKey: sender?.fileKey ?? null,
            targetFileKey: pending.targetFileKey,
          },
          'Ignoring response from unexpected socket (id matched, sender did not) — treating as unsolicited'
        );
        // Leave the pending request in place; fall through to unsolicited handling.
      } else {
        clearTimeout(pending.timeoutId);
        this.pendingRequests.delete(message.id);
        this.clearStall(pending.targetFileKey);

        const refused = message.error ? null : bridgeCommandFailure(pending.method, message.result);
        if (message.error) {
          pending.reject(new Error(message.error));
        } else if (refused) {
          pending.reject(new Error(refused));
        } else {
          pending.resolve(message.result);
        }
        return;
      }
    }

    // Reply to a request we already gave up on: the plugin finished it late.
    if (message.id && this.abandonedRequests.has(message.id)) {
      const abandoned = this.abandonedRequests.get(message.id)!;
      if (abandoned.ws === ws) {
        this.abandonedRequests.delete(message.id);
        this.clearStall(abandoned.targetFileKey);
        logger.info(
          {
            id: message.id,
            method: abandoned.method,
            fileKey: abandoned.targetFileKey,
            secondsAfterTimeout: Math.round((Date.now() - abandoned.timedOutAt) / 1000),
            failed: !!message.error,
          },
          'Plugin answered a request after it timed out; the result was discarded'
        );
        return;
      }
    }

    // Unsolicited data from plugin (FILE_INFO, events, forwarded data)
    if (message.type) {
      // FILE_INFO promotes pending clients to named clients
      if (message.type === 'FILE_INFO' && message.data) {
        this.handleFileInfo(message.data, ws);
      }

      // Buffer document changes for the specific file
      if (message.type === 'DOCUMENT_CHANGE' && message.data) {
        const found = this.findClientByWs(ws);
        if (found) {
          const entry: DocumentChangeEntry = {
            hasStyleChanges: message.data.hasStyleChanges,
            hasNodeChanges: message.data.hasNodeChanges,
            changedNodeIds: message.data.changedNodeIds || [],
            changeCount: message.data.changeCount || 0,
            timestamp: message.data.timestamp || Date.now(),
          };
          found.client.documentChanges.push(entry);
          if (found.client.documentChanges.length > this.documentChangeBufferSize) {
            found.client.documentChanges.shift();
          }
          found.client.lastActivity = Date.now();
        }
        this.emit('documentChange', { fileKey: found?.fileKey ?? null, ...message.data });
      }

      // v1.25.0: buffer description/annotation changes for the specific file.
      // These are the diff-engine blind spots that Figma REST doesn't expose;
      // the diff engine consults this buffer when correlating to a version
      // range, so changes made while the plugin was connected become visible.
      if (message.type === 'METADATA_CHANGE' && message.data) {
        const found = this.findClientByWs(ws);
        if (found) {
          const changes: any[] = Array.isArray(message.data.changes) ? message.data.changes : [];
          for (const c of changes) {
            if (!c || typeof c.node_id !== 'string' || !c.field) continue;
            const entry: MetadataChangeEntry = {
              node_id: c.node_id,
              node_name: c.node_name ?? null,
              node_type: c.node_type ?? null,
              field: c.field === 'annotations' ? 'annotations' : 'description',
              new_value: c.new_value,
              timestamp: typeof c.timestamp === 'number' ? c.timestamp : Date.now(),
            };
            found.client.metadataChanges.push(entry);
            if (found.client.metadataChanges.length > this.documentChangeBufferSize) {
              found.client.metadataChanges.shift();
            }
          }
          found.client.lastActivity = Date.now();
        }
        this.emit('metadataChange', { fileKey: found?.fileKey ?? null, changes: message.data.changes });
      }

      // Track selection changes — user interaction makes this the active file
      if (message.type === 'SELECTION_CHANGE' && message.data) {
        const found = this.findClientByWs(ws);
        if (found) {
          found.client.selection = message.data as SelectionInfo;
          found.client.lastActivity = Date.now();
          if (!this._targetLocked && !this._heldPin) this._activeFileKey = found.fileKey;
        }
        this.emit('selectionChange', { fileKey: found?.fileKey ?? null, ...message.data });
      }

      // Track page changes — user interaction makes this the active file
      if (message.type === 'PAGE_CHANGE' && message.data) {
        const found = this.findClientByWs(ws);
        if (found) {
          found.client.fileInfo.currentPage = message.data.pageName;
          found.client.fileInfo.currentPageId = message.data.pageId || null;
          found.client.lastActivity = Date.now();
          if (!this._targetLocked && !this._heldPin) this._activeFileKey = found.fileKey;
        }
        this.emit('pageChange', { fileKey: found?.fileKey ?? null, ...message.data });
      }

      // Capture console logs for the specific file
      if (message.type === 'CONSOLE_CAPTURE' && message.data) {
        const found = this.findClientByWs(ws);
        const data = message.data;
        const entry: ConsoleLogEntry = {
          timestamp: data.timestamp || Date.now(),
          level: data.level || 'log',
          message: typeof data.message === 'string' ? data.message.substring(0, 1000) : String(data.message),
          args: Array.isArray(data.args) ? data.args.slice(0, 10) : [],
          source: 'plugin',
        };
        if (found) {
          found.client.consoleLogs.push(entry);
          if (found.client.consoleLogs.length > this.consoleBufferSize) {
            found.client.consoleLogs.shift();
          }
          found.client.lastActivity = Date.now();
        }
        this.emit('consoleLog', entry);
      }

      this.emit('pluginMessage', message);
      return;
    }

    logger.debug({ message }, 'Unhandled WebSocket message');
  }

  /**
   * Handle FILE_INFO message — promotes pending clients to named clients.
   * This is the critical multi-client identification step: each plugin reports
   * its fileKey on connect, allowing the server to track multiple files.
   */
  private handleFileInfo(data: any, ws: WebSocket): void {
    const fileKey = data.fileKey || null;

    if (!fileKey) {
      logger.warn('FILE_INFO received without fileKey — client remains pending');
      return;
    }

    // Remove from pending clients (cancel identification timeout)
    const pendingTimeout = this._pendingClients.get(ws);
    if (pendingTimeout) {
      clearTimeout(pendingTimeout);
      this._pendingClients.delete(ws);
    }

    // Check if this ws was already registered under a different fileKey
    // (shouldn't happen in practice — each plugin instance is per-file)
    const previousEntry = this.findClientByWs(ws);
    if (previousEntry && previousEntry.fileKey !== fileKey) {
      this.clients.delete(previousEntry.fileKey);
      if (this._activeFileKey === previousEntry.fileKey) {
        // The plugin moved to a different file. A pin on the old file is held,
        // not moved to the new one: commands meant for it must not land elsewhere.
        if (this._targetLocked) this.holdPin(previousEntry.fileKey, previousEntry.client.fileInfo.fileName);
        this._activeFileKey = null;
        this._targetLocked = false;
      }
      // In-flight commands to the old file can never receive a response now —
      // reject them immediately instead of leaving them to hang until timeout
      // (mirrors the same-file replacement path below).
      this.rejectPendingRequestsForFile(previousEntry.fileKey, 'Plugin switched files');
      logger.info(
        { oldFileKey: previousEntry.fileKey, newFileKey: fileKey },
        'WebSocket client switched files'
      );
      this.emit('fileDisconnected', {
        fileKey: previousEntry.fileKey,
        fileName: previousEntry.client.fileInfo.fileName,
      });
    }

    // If same fileKey already connected with a DIFFERENT ws, clean up old connection
    const existing = this.clients.get(fileKey);
    if (existing && existing.ws !== ws) {
      logger.info({ fileKey }, 'Replacing existing connection for same file');
      if (existing.gracePeriodTimer) {
        clearTimeout(existing.gracePeriodTimer);
      }
      // Reject any in-flight commands before replacing — the old ws close event
      // won't find this fileKey in the map after overwrite, so pending requests
      // would hang until timeout otherwise.
      this.rejectPendingRequestsForFile(fileKey, 'Connection replaced by same file reconnection');
      if (existing.ws.readyState === WebSocket.OPEN || existing.ws.readyState === WebSocket.CONNECTING) {
        existing.ws.close(1000, 'Replaced by same file reconnection');
      }
    }

    // Version handshake: the plugin reports its code.js version in FILE_INFO.
    // Figma caches plugin files at the app level, so a version mismatch means
    // the user is running stale plugin code and must re-import manifest.json.
    // A missing version means the plugin predates version reporting — also stale.
    // Compared against the BUNDLED plugin version (what a re-import would
    // install), NOT the server's package version — server-only releases don't
    // change the plugin files, so they must not trigger the re-import banner.
    const bundledPluginVersion =
      this.options.bundledPluginVersion ?? BUNDLED_PLUGIN_VERSION;
    const pluginVersion: string | null = data.pluginVersion || null;
    const pluginUpdateAvailable = computePluginUpdateAvailable(
      pluginVersion,
      bundledPluginVersion
    );
    if (pluginUpdateAvailable) {
      logger.warn(
        { fileKey, pluginVersion, bundledPluginVersion, serverVersion: SERVER_VERSION },
        'Imported plugin version differs from the plugin files bundled with this server — re-import manifest.json to update'
      );
      try {
        ws.send(
          JSON.stringify({
            type: 'PLUGIN_UPDATE_AVAILABLE',
            serverVersion: SERVER_VERSION,
            bundledPluginVersion,
            pluginVersion,
          })
        );
      } catch {
        // Non-critical notification — never let it disrupt registration
      }
    }

    // Create client connection (preserve per-file state from previous connection of same file)
    this.clients.set(fileKey, {
      ws,
      fileInfo: {
        fileName: data.fileName,
        fileKey,
        currentPage: data.currentPage,
        currentPageId: data.currentPageId || null,
        editorType: data.editorType || 'figma',
        connectedAt: Date.now(),
        pluginVersion,
        pluginUpdateAvailable,
      },
      // Plugins that include a selection snapshot in FILE_INFO make the selection
      // known on connect, not only after the next SELECTION_CHANGE (issue #156).
      // Older plugins send no snapshot — keep the previous connection's value.
      selection: (data.selection as SelectionInfo | undefined) || existing?.selection || null,
      documentChanges: existing?.documentChanges || [],
      metadataChanges: existing?.metadataChanges || [],
      consoleLogs: existing?.consoleLogs || [],
      lastActivity: Date.now(),
      lastPongAt: Date.now(),
      gracePeriodTimer: null,
    });

    // Most recently connected file becomes active (user just opened the plugin there).
    // On bulk reconnect the order is non-deterministic, but the first user interaction
    // (SELECTION_CHANGE or PAGE_CHANGE) will correct the active file immediately.
    // Skip when the target is pinned so a new or reconnecting plugin can't steal it.
    // Invariant: a locked target always has an active file — every path that nulls
    // _activeFileKey also releases the lock — so there is no "locked but nothing
    // active" case to re-adopt here, and a crash-reconnect within the grace window
    // keeps its active key (the grace timer is cleared before it can fire).
    // A pin whose file is gone is held in _heldPin (with nothing active), not
    // dropped, so a different file can't quietly take its place.
    // A held pin (its file disconnected or wasn't open yet) is re-applied when that
    // file connects; until then no other file is adopted.
    if (this._heldPin) {
      if (this._heldPin.fileKey === fileKey) {
        this._activeFileKey = fileKey;
        this._targetLocked = true;
        this._heldPin = null;
        logger.info({ fileKey }, 'Pinned file connected — pin restored');
      }
    } else if (!this._targetLocked) {
      this._activeFileKey = fileKey;
    }

    logger.info(
      {
        fileName: data.fileName,
        fileKey,
        totalClients: this.clients.size,
        isActive: this._activeFileKey === fileKey,
      },
      'File connected via WebSocket'
    );

    // Emit both events for backward compat and new features
    this.emit('connected');
    this.emit('fileConnected', { fileKey, fileName: data.fileName });
  }

  /**
   * Handle a client WebSocket disconnecting.
   * Starts a grace period before removing the client to allow reconnection.
   */
  private handleClientDisconnect(ws: WebSocket, code: number, reason: string): void {
    // Check if it was a pending client (never identified itself)
    const pendingTimeout = this._pendingClients.get(ws);
    if (pendingTimeout) {
      clearTimeout(pendingTimeout);
      this._pendingClients.delete(ws);
      logger.info('Pending WebSocket client disconnected before file identification');
      this.emit('disconnected');
      return;
    }

    // Find which named client this belongs to
    const found = this.findClientByWs(ws);
    if (!found) {
      logger.debug('Unknown WebSocket client disconnected');
      this.emit('disconnected');
      return;
    }

    const { fileKey, client } = found;
    logger.info(
      { fileKey, fileName: client.fileInfo.fileName, code, reason },
      'File disconnected from WebSocket'
    );

    // Start grace period — keep state but clean up if not reconnected
    client.gracePeriodTimer = setTimeout(() => {
      client.gracePeriodTimer = null;
      // Only remove if the client in the map is still the disconnected one
      const current = this.clients.get(fileKey);
      if (current && current.ws === ws) {
        this.clients.delete(fileKey);
        this.rejectPendingRequestsForFile(fileKey, 'WebSocket client disconnected');

        // If active file disconnected, switch to another connected file.
        // Release any lock — the pinned file is gone, so honoring the lock
        // would strand every command against a dead connection.
        if (this._activeFileKey === fileKey) {
          this._activeFileKey = null;
          if (this._targetLocked) {
            // Hold the pin rather than moving commands to another file: the agent
            // pinned this file so its edits couldn't land anywhere else.
            this._targetLocked = false;
            this.holdPin(fileKey, client.fileInfo.fileName);
          } else {
            for (const [fk, c] of this.clients) {
              if (c.ws.readyState === WebSocket.OPEN) {
                this._activeFileKey = fk;
                break;
              }
            }
          }
        }

        this.emit('fileDisconnected', { fileKey, fileName: client.fileInfo.fileName });
      }
    }, 5000);

    this.emit('disconnected');
  }

  /**
   * Send a command to a plugin UI and wait for the response.
   * By default targets the active file. Pass targetFileKey to target a specific file.
   */
  sendCommand(method: string, params: Record<string, any> = {}, timeoutMs = 15000, targetFileKey?: string): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!targetFileKey && this._heldPin) {
        reject(new Error(heldPinMessage(this._heldPin)));
        return;
      }
      const fileKey = targetFileKey || this._activeFileKey;

      if (!fileKey) {
        reject(new Error('No active file connected. Make sure the Desktop Bridge plugin is open in Figma.'));
        return;
      }

      const client = this.clients.get(fileKey);
      if (!client || client.ws.readyState !== WebSocket.OPEN) {
        reject(new Error('No WebSocket client connected. Make sure the Desktop Bridge plugin is open in Figma.'));
        return;
      }

      const stall = this.getStall(fileKey, client.ws);
      if (stall) {
        const busyFor = Math.round((Date.now() - stall.sentAt) / 1000);
        reject(new Error(
          `The Desktop Bridge plugin is still busy with ${stall.method}, sent ${busyFor}s ago, ` +
          `so ${method} was not sent. Figma can't interrupt a running plugin script, and commands ` +
          `sent now would wait behind it (and could run long after you gave up on them). ` +
          `Wait for it to finish, or close and reopen the Desktop Bridge plugin to stop it.`
        ));
        return;
      }

      const id = `ws_${++this.requestIdCounter}_${Date.now()}`;
      const sentAt = Date.now();
      // An earlier request to this file that timed out and is still unanswered:
      // if this one times out too, the plugin is stuck rather than slow.
      const queuedBehind = this.oldestAbandonedFor(fileKey, client.ws);

      const timeoutId = setTimeout(() => {
        if (this.pendingRequests.has(id)) {
          this.pendingRequests.delete(id);
          this.pruneAbandoned();
          this.abandonedRequests.set(id, {
            method,
            sentAt,
            timedOutAt: Date.now(),
            targetFileKey: fileKey,
            ws: client.ws,
          });
          let detail = '';
          if (queuedBehind && this.abandonedRequests.has(queuedBehind.id)) {
            const earlier = queuedBehind.request;
            this.stalledFiles.set(fileKey, {
              method: earlier.method,
              sentAt: earlier.sentAt,
              since: Date.now(),
              ws: client.ws,
            });
            detail =
              ` The plugin is still busy with an earlier ${earlier.method} sent ` +
              `${Math.round((Date.now() - earlier.sentAt) / 1000)}s ago that also timed out. ` +
              `Figma can't interrupt a running plugin script, so commands wait behind it. ` +
              `Commands to this file will now fail immediately until it finishes, or until ` +
              `the Desktop Bridge plugin is closed and reopened.`;
            logger.warn(
              { fileKey, method, blockedBy: earlier.method, blockedForSeconds: Math.round((Date.now() - earlier.sentAt) / 1000) },
              'Plugin is not answering: a second request timed out behind an earlier one'
            );
          } else if (method === 'EXECUTE_CODE') {
            detail =
              ' The script may still be running in Figma; commands sent before it finishes will wait behind it.';
          }
          reject(new Error(`WebSocket command ${method} timed out after ${timeoutMs}ms.${detail}`));
        }
      }, timeoutMs);

      this.pendingRequests.set(id, {
        resolve,
        reject,
        method,
        timeoutId,
        createdAt: Date.now(),
        targetFileKey: fileKey,
      });

      const message = JSON.stringify({ id, method, params });
      try {
        client.ws.send(message);
      } catch (sendError) {
        this.pendingRequests.delete(id);
        clearTimeout(timeoutId);
        reject(new Error(`Failed to send WebSocket command ${method}: ${sendError instanceof Error ? sendError.message : String(sendError)}`));
        return;
      }
      client.lastActivity = Date.now();

      logger.debug({ id, method, fileKey }, 'Sent WebSocket command');
    });
  }

  /**
   * Start the heartbeat interval that pings all connected clients every 30s.
   * Detects silently dropped connections (e.g., macOS sleep, network change)
   * that the OS TCP keepalive would take 30-120s to catch.
   * Browser WebSocket clients auto-respond to pings per RFC 6455.
   */
  private startHeartbeat(): void {
    this._heartbeatInterval = setInterval(() => {
      if (!this.wss) return;
      for (const ws of this.wss.clients) {
        if ((ws as any).isAlive === false) {
          logger.info('Terminating unresponsive WebSocket client (missed heartbeat pong)');
          ws.terminate();
          continue;
        }
        (ws as any).isAlive = false;
        ws.ping();
      }
    }, 30000);
  }

  /**
   * Check if any named client is connected (transport availability check).
   * Checks both socket readyState and heartbeat pong freshness to avoid
   * reporting phantom-connected state on silently dropped connections.
   */
  isClientConnected(): boolean {
    const now = Date.now();
    for (const [, client] of this.clients) {
      if (client.ws.readyState === WebSocket.OPEN && (now - client.lastPongAt) < 90000) {
        return true;
      }
    }
    return false;
  }

  /**
   * Whether the server has been started
   */
  isStarted(): boolean {
    return this._isStarted;
  }

  /**
   * Get the bound address info (port, host, family).
   * Only available after the server has started listening.
   * Returns the actual port — critical when using port 0 for OS-assigned ports.
   */
  /** The address the server is reached on when ::1 refused connections at startup, or null. */
  get loopbackFallback(): string | null {
    return this._loopbackFallback;
  }

  address(): AddressInfo | null {
    return this.addresses()[0] ?? null;
  }

  /** Every address the server listens on: 127.0.0.1 and ::1 with the default host. */
  addresses(): AddressInfo[] {
    return this.httpServers
      .map((server) => server.address())
      .filter((addr): addr is AddressInfo => !!addr && typeof addr !== 'string');
  }

  // ============================================================================
  // Active file getters (backward compatible — return active file's state)
  // ============================================================================

  /**
   * Get info about the currently active Figma file.
   * Returns null if no file is active or connected.
   */
  getConnectedFileInfo(): ConnectedFileInfo | null {
    if (!this._activeFileKey) return null;
    const client = this.clients.get(this._activeFileKey);
    return client?.fileInfo || null;
  }

  /**
   * Get the current user selection in the active Figma file
   */
  getCurrentSelection(): SelectionInfo | null {
    if (!this._activeFileKey) return null;
    const client = this.clients.get(this._activeFileKey);
    return client?.selection || null;
  }

  /**
   * Get buffered document change events from the active file
   */
  getDocumentChanges(options?: {
    count?: number;
    since?: number;
  }): DocumentChangeEntry[] {
    if (!this._activeFileKey) return [];
    const client = this.clients.get(this._activeFileKey);
    if (!client) return [];

    let filtered = [...client.documentChanges];

    if (options?.since !== undefined) {
      filtered = filtered.filter((e) => e.timestamp >= options.since!);
    }

    if (options?.count !== undefined && options.count > 0) {
      filtered = filtered.slice(-options.count);
    }

    return filtered;
  }

  /**
   * Clear document change buffer for the active file
   */
  clearDocumentChanges(): number {
    if (!this._activeFileKey) return 0;
    const client = this.clients.get(this._activeFileKey);
    if (!client) return 0;
    const count = client.documentChanges.length;
    client.documentChanges = [];
    return count;
  }

  /**
   * v1.25.0: Get buffered description/annotation change events for a file.
   *
   * Used by `figma_diff_versions` to surface changes that Figma REST doesn't
   * expose. The diff engine passes a time window (from-version → to-version
   * `last_modified` timestamps converted to Unix ms) and optional scoping by
   * node IDs.
   *
   * Defaults to the active file if `fileKey` is omitted.
   */
  getMetadataChanges(options?: {
    fileKey?: string;
    since?: number;
    until?: number;
    nodeIds?: string[];
  }): MetadataChangeEntry[] {
    const fileKey = options?.fileKey ?? this._activeFileKey;
    if (!fileKey) return [];
    const client = this.clients.get(fileKey);
    if (!client) return [];

    let filtered = [...client.metadataChanges];

    if (options?.since !== undefined) {
      filtered = filtered.filter((e) => e.timestamp >= options.since!);
    }
    if (options?.until !== undefined) {
      filtered = filtered.filter((e) => e.timestamp <= options.until!);
    }
    if (options?.nodeIds && options.nodeIds.length > 0) {
      const set = new Set(options.nodeIds);
      filtered = filtered.filter((e) => set.has(e.node_id));
    }

    return filtered;
  }

  /**
   * v1.25.0: Clear metadata-change buffer for the active file.
   */
  clearMetadataChanges(): number {
    if (!this._activeFileKey) return 0;
    const client = this.clients.get(this._activeFileKey);
    if (!client) return 0;
    const count = client.metadataChanges.length;
    client.metadataChanges = [];
    return count;
  }

  /**
   * Get console logs from the active file with optional filtering
   */
  getConsoleLogs(options?: {
    count?: number;
    level?: ConsoleLogEntry['level'] | 'all';
    since?: number;
  }): ConsoleLogEntry[] {
    if (!this._activeFileKey) return [];
    const client = this.clients.get(this._activeFileKey);
    if (!client) return [];

    let filtered = [...client.consoleLogs];

    if (options?.since !== undefined) {
      filtered = filtered.filter((log) => log.timestamp >= options.since!);
    }

    if (options?.level && options.level !== 'all') {
      filtered = filtered.filter((log) => log.level === options.level);
    }

    if (options?.count !== undefined && options.count > 0) {
      filtered = filtered.slice(-options.count);
    }

    return filtered;
  }

  /**
   * Clear console log buffer for the active file
   */
  clearConsoleLogs(): number {
    if (!this._activeFileKey) return 0;
    const client = this.clients.get(this._activeFileKey);
    if (!client) return 0;
    const count = client.consoleLogs.length;
    client.consoleLogs = [];
    return count;
  }

  /**
   * Get console monitoring status for the active file
   */
  getConsoleStatus() {
    const client = this._activeFileKey ? this.clients.get(this._activeFileKey) : null;
    const logs = client?.consoleLogs || [];

    return {
      isMonitoring: !!(client && client.ws.readyState === WebSocket.OPEN),
      anyClientConnected: this.isClientConnected(),
      logCount: logs.length,
      bufferSize: this.consoleBufferSize,
      workerCount: 0,
      oldestTimestamp: logs[0]?.timestamp,
      newestTimestamp: logs[logs.length - 1]?.timestamp,
    };
  }

  // ============================================================================
  // Multi-client methods
  // ============================================================================

  /**
   * Get info about all connected Figma files.
   * Returns an array of ConnectedFileInfo for each file with an active WebSocket.
   */
  getConnectedFiles(): (ConnectedFileInfo & { isActive: boolean })[] {
    const files: (ConnectedFileInfo & { isActive: boolean })[] = [];
    for (const [fileKey, client] of this.clients) {
      if (client.ws.readyState === WebSocket.OPEN) {
        files.push({
          ...client.fileInfo,
          isActive: fileKey === this._activeFileKey,
        });
      }
    }
    return files;
  }

  /**
   * Get the last pong timestamp for the active client.
   * Returns null if no active client or no pong received yet.
   */
  getActiveClientLastPongAt(): number | null {
    if (!this._activeFileKey) return null;
    const client = this.clients.get(this._activeFileKey);
    return client?.lastPongAt ?? null;
  }

  /**
   * Set the active file by fileKey. Returns true if the file is connected.
   *
   * Pass `lock: true` to pin the target so subsequent connections, reconnects,
   * and user interaction won't move it. Any explicit switch resets the lock to
   * the value passed here (default: unlocked), so switching without `lock`
   * releases a prior lock.
   */
  setActiveFile(fileKey: string, lock = false): boolean {
    const client = this.clients.get(fileKey);
    if (client && client.ws.readyState === WebSocket.OPEN) {
      this._activeFileKey = fileKey;
      this._targetLocked = lock;
      this._heldPin = null;
      logger.info({ fileKey, fileName: client.fileInfo.fileName, locked: lock }, 'Active file switched');
      this.emit('activeFileChanged', { fileKey, fileName: client.fileInfo.fileName, locked: lock });
      return true;
    }
    return false;
  }

  /**
   * Get the currently active file's key
   */
  getActiveFileKey(): string | null {
    return this._activeFileKey;
  }

  /**
   * Pin the current active file so connections, reconnects, and user
   * interaction won't move the target. Returns false if no file is active.
   */
  lockTarget(): boolean {
    if (!this._activeFileKey) return false;
    this._targetLocked = true;
    logger.info({ fileKey: this._activeFileKey }, 'Target locked');
    return true;
  }

  /**
   * Pin a file that isn't connected: commands are refused until it connects (then it
   * is pinned) or the agent switches files. Used when the agent asks to pin a file
   * whose plugin isn't open, so its commands can't fall through to another file.
   */
  holdPin(fileKey: string, fileName: string | null = null): void {
    this._heldPin = { fileKey, fileName };
    this._activeFileKey = null;
    this._targetLocked = false;
    logger.info({ fileKey, fileName }, 'Pinned file not connected — commands held until it connects or the target changes');
  }

  /** The pinned file that isn't connected, if commands are being held for it. */
  getHeldPin(): { fileKey: string; fileName: string | null } | null {
    return this._heldPin ? { ...this._heldPin } : null;
  }

  /** Release the target lock; the active file resumes following user activity. */
  unlockTarget(): void {
    if (this._heldPin) {
      this._heldPin = null;
      for (const [fk, c] of this.clients) {
        if (c.ws.readyState === WebSocket.OPEN) { this._activeFileKey = fk; break; }
      }
    }
    this._targetLocked = false;
    logger.info({ fileKey: this._activeFileKey }, 'Target unlocked');
  }

  /** Whether the active file is currently pinned. */
  isTargetLocked(): boolean {
    return this._targetLocked;
  }

  /**
   * Get the editor type of the currently active file.
   * Returns 'figma' if no file is connected or editorType wasn't reported.
   */
  getEditorType(): 'figma' | 'figjam' | 'dev' | 'slides' {
    if (!this._activeFileKey) return 'figma';
    const client = this.clients.get(this._activeFileKey);
    return client?.fileInfo?.editorType || 'figma';
  }

  // ============================================================================
  // Cleanup
  // ============================================================================

  /**
   * Reject pending requests that were sent to a specific file
   */
  /** The file's stall, if it still applies to this socket and hasn't expired. */
  private getStall(fileKey: string, ws: WebSocket): StalledFile | null {
    const stall = this.stalledFiles.get(fileKey);
    if (!stall) return null;
    if (stall.ws !== ws || Date.now() - stall.since > STALL_MAX_MS) {
      this.stalledFiles.delete(fileKey);
      return null;
    }
    return stall;
  }

  private clearStall(fileKey: string): void {
    if (this.stalledFiles.delete(fileKey)) {
      logger.info({ fileKey }, 'Plugin is answering again');
    }
  }

  private oldestAbandonedFor(fileKey: string, ws: WebSocket): { id: string; request: AbandonedRequest } | null {
    let oldest: { id: string; request: AbandonedRequest } | null = null;
    for (const [id, request] of this.abandonedRequests) {
      if (request.targetFileKey !== fileKey || request.ws !== ws) continue;
      if (Date.now() - request.timedOutAt > ABANDONED_REQUEST_TTL_MS) continue;
      if (!oldest || request.sentAt < oldest.request.sentAt) oldest = { id, request };
    }
    return oldest;
  }

  private pruneAbandoned(): void {
    const now = Date.now();
    for (const [id, request] of this.abandonedRequests) {
      if (now - request.timedOutAt > ABANDONED_REQUEST_TTL_MS || request.ws.readyState !== WebSocket.OPEN) {
        this.abandonedRequests.delete(id);
      }
    }
  }

  private rejectPendingRequestsForFile(fileKey: string, reason: string): void {
    for (const [id, pending] of this.pendingRequests) {
      if (pending.targetFileKey === fileKey) {
        clearTimeout(pending.timeoutId);
        pending.reject(new Error(reason));
        this.pendingRequests.delete(id);
      }
    }
  }

  /**
   * Reject all pending requests (used during shutdown)
   */
  private rejectPendingRequests(reason: string): void {
    for (const [, pending] of this.pendingRequests) {
      clearTimeout(pending.timeoutId);
      pending.reject(new Error(reason));
    }
    this.pendingRequests.clear();
  }

  /**
   * Stop the server and clean up all connections
   */
  async stop(): Promise<void> {
    // Clear heartbeat interval
    if (this._heartbeatInterval) {
      clearInterval(this._heartbeatInterval);
      this._heartbeatInterval = null;
    }

    // Clear all per-client grace period timers
    for (const [, client] of this.clients) {
      if (client.gracePeriodTimer) {
        clearTimeout(client.gracePeriodTimer);
        client.gracePeriodTimer = null;
      }
    }

    // Clear pending client identification timeouts
    for (const [, timeout] of this._pendingClients) {
      clearTimeout(timeout);
    }
    this._pendingClients.clear();

    this.rejectPendingRequests('WebSocket server shutting down');
    this.abandonedRequests.clear();
    this.stalledFiles.clear();

    // Terminate all connected clients so wss.close() resolves promptly
    if (this.wss) {
      for (const ws of this.wss.clients) {
        ws.terminate();
      }
    }
    this.clients.clear();
    this._activeFileKey = null;
    this._targetLocked = false;
    this._heldPin = null;

    // Close WS server first (handles WebSocket connections)
    if (this.wss) {
      await new Promise<void>((resolve) => {
        this.wss!.close(() => resolve());
      });
    }

    // Then close the HTTP servers (releases the port on every address)
    this._acceptingUpgrades = false;
    await Promise.all(this.httpServers.splice(0).map(closeHttpServer));

    this._isStarted = false;
    logger.info('WebSocket bridge server stopped');
  }
}

/** Why a command without an explicit file was refused while a pin is held. */
export function heldPinMessage(pin: { fileKey: string; fileName: string | null }): string {
  const name = pin.fileName ? `"${pin.fileName}" (${pin.fileKey})` : pin.fileKey;
  return (
    `The pinned file ${name} isn't connected, so this wasn't sent to another file. ` +
    `Open the Desktop Bridge plugin in that file (it is pinned again when it connects), ` +
    `or call figma_navigate to choose a connected file (figma_list_open_files lists them).`
  );
}

/** A bind error that means this machine does not have the address at all (no IPv6 loopback, say). */
export function isAddressFamilyUnavailable(error: any): boolean {
  return error?.code === 'EADDRNOTAVAIL' || error?.code === 'EAFNOSUPPORT';
}

/** Stop listening and drop what is still connected, so the address is free when this resolves. */
function closeHttpServer(server: HttpServer): Promise<void> {
  return new Promise((resolve) => {
    try {
      server.close(() => resolve());
      server.closeAllConnections?.();
    } catch {
      resolve();
    }
  });
}

/** True if a TCP connection to host:port succeeds within timeoutMs. */
export function canConnect(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect({ host, port });
    const done = (ok: boolean) => {
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}
