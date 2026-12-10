---
title: "Technical Architecture"
description: "Deep dive into Figma Console MCP's architecture, deployment modes, component details, and data flows."
---

# Figma Console MCP - Technical Architecture

## Overview

Figma Console MCP provides AI assistants with real-time access to Figma for debugging, design system extraction, and design creation. The server supports two deployment modes with different capabilities.

## Deployment Modes

### Remote Mode (SSE/OAuth)

**Best for:** Design system extraction, API-based operations, zero-setup experience

Remote Mode has two sub-modes depending on whether the Desktop Bridge plugin is paired:

#### Read-Only (REST API via OAuth/PAT)

```mermaid
flowchart TB
    AI[AI Assistant]
    AI -->|SSE| WORKER
    WORKER[Cloudflare Worker]
    WORKER --> MCP[MCP Protocol]
    MCP --> CLIENT[REST Client]
    CLIENT -->|HTTPS| API[Figma API]
```

**Capabilities:**
- Design system extraction (variables, styles, components)
- File structure queries
- Component images

#### Read + Write (REST API + Cloud Write Relay)

When a user pairs the Desktop Bridge plugin via Cloud Mode, Remote Mode gains full write access through the cloud relay:

```mermaid
flowchart TB
    AI[AI Assistant]
    AI -->|SSE| WORKER[Cloudflare Worker]
    WORKER --> REST[REST Client]
    WORKER --> RELAY[Plugin Relay DO]
    REST -->|HTTPS| API[Figma API]
    RELAY -->|WebSocket| PLUGIN[Desktop Bridge Plugin]
    PLUGIN --> FILE[Design File]
```

**Additional Capabilities (with Cloud Relay):**
- Design creation via Plugin API
- Variable CRUD operations
- Component arrangement and organization
- Console log capture

---

### Local Mode (Desktop Bridge)

**Best for:** Plugin debugging, design creation, variable management, full capabilities

```mermaid
flowchart TB
    AI[AI Assistant]
    AI -->|stdio| SERVER[Local MCP Server]
    OTHER[Other local MCP clients] -.->|"HTTP /mcp (opt-in)"| SERVER

    SERVER --> REST[REST Client]
    SERVER --> WS[WebSocket Server]

    REST -->|HTTPS| API[Figma API]
    WS -->|"WebSocket :9223–9232"| PLUGIN[Desktop Bridge Plugin]

    PLUGIN --> FILE[Design File]
```

**Transport:**
- **WebSocket + HTTP** — via Desktop Bridge Plugin on ports 9223–9232. No debug flags needed. Supports real-time selection tracking, document change monitoring, and console capture.
- The server tries port 9223 first, then automatically falls back through ports 9224–9232 if another instance is already running. Orphaned processes are automatically detected and terminated on startup.
- The HTTP server on the same port exposes `/health` for liveness checks.
- All 158 tools work through the WebSocket transport.
- **Optional MCP over HTTP** — with `FIGMA_MCP_HTTP_PORT` set, the server also serves MCP (Streamable HTTP) at `http://127.0.0.1:<port>/mcp`, so other local clients can share its plugin connection. Off by default; see [Sharing one server over HTTP](#sharing-one-server-over-http).

**Plugin distribution:**
- The Desktop Bridge plugin ships as `manifest.json`, `code.js`, and `ui.html` — the full UI (~60 KB) is loaded directly by Figma at plugin-open time (no bootloader fetch).
- Plugin files are copied to `~/.figma-console-mcp/plugin/` on server startup so users have a stable import path; the MCP server keeps the copy in sync with the running build, writing only the files that differ. With servers of different builds on one machine, the folder holds the files of the one that started last, and the others say so in `figma_get_status` (`pluginPathWarning`).
- Updating the plugin code requires re-importing `manifest.json` in Figma (Plugins → Manage plugins → re-import) because Figma caches plugin files at the application level. Closing and reopening the plugin window is enough for most edits; a full Figma restart is rarely needed.

**Capabilities:**
- Everything in Remote Mode, plus:
- Console log capture (real-time)
- Design creation via Plugin API
- Variable CRUD operations
- Component arrangement and organization
- Real-time selection and document change tracking (WebSocket)
- Zero-latency local execution

---

## Component Details

### MCP Server Core (`src/local.ts`)

The main server implements the Model Context Protocol with stdio transport for local mode, plus an optional Streamable HTTP endpoint (`src/core/http-transport.ts`).

**Key Responsibilities:**
- Tool registration (158 tools in Local Mode, 102 in Cloud Mode)
- Request routing and validation
- Figma API client management
- Desktop Bridge communication via WebSocket

**Tool Categories:**

| Category | Tools | Transport |
|----------|-------|-----------|
| Status & Diagnostics | `figma_get_status`, `figma_diagnose`, `figma_reconnect` | WebSocket |
| Console | `figma_get_console_logs`, `figma_watch_console`, `figma_clear_console` | WebSocket |
| Screenshots | `figma_take_screenshot`, `figma_capture_screenshot` | WebSocket |
| Design System | `figma_get_variables`, `figma_get_styles`, `figma_get_component` | REST API |
| Design Creation | `figma_execute`, `figma_create_component_set`, `figma_arrange_component_set` | WebSocket (Plugin) |
| Variables | `figma_create_variable`, `figma_update_variable`, etc. | WebSocket (Plugin) |
| Token Sync | `figma_export_tokens`, `figma_import_tokens` | Plugin read + Plugin write |
| Real-Time | `figma_get_selection`, `figma_get_design_changes` | WebSocket |
| Multi-File | `figma_list_open_files`, `figma_execute_across_files` | WebSocket (one plugin connection per file) |
| Parity & Docs | `figma_check_design_parity`, `figma_generate_component_doc` | REST API + WebSocket (Plugin) |
| Audits | `figma_lint_design`, `figma_audit_component_accessibility`, `figma_audit_design_system_report` | WebSocket (Plugin) + REST API |
| Codebase Extraction | `figma_ds_analyze` … `figma_ds_verify` (seven tools) | Local filesystem |

---

### Desktop Bridge Plugin

The Desktop Bridge is a Figma plugin that runs inside Figma Desktop and provides access to the full Figma Plugin API.

**Architecture:**

```mermaid
flowchart TB
    MSG[Message Handler]
    MSG --> EXEC[Execute]
    MSG --> VARS[Variables]
    MSG --> COMP[Components]
    EXEC --> API[Figma Plugin API]
    VARS --> API
    COMP --> API
```

**Communication Protocol:**

The MCP server communicates with the Desktop Bridge via WebSocket:

1. **MCP Server** sends JSON command via WebSocket (ports 9223–9232)
2. **Plugin UI** receives and forwards via `postMessage` to plugin code
3. **Plugin Code** executes Figma Plugin API calls
4. **Plugin Code** returns result via `figma.ui.postMessage`
5. **Plugin UI** sends response back via WebSocket
6. **MCP Server** receives correlated response

---

### Transport Layer

The MCP server uses a transport abstraction (`IFigmaConnector` interface) with two connector implementations:

| Connector | Class | Mode | Transport |
|-----------|-------|------|-----------|
| Local WebSocket | `WebSocketConnector` | Local | `ws://localhost:9223–9232` |
| Cloud Relay | `CloudWebSocketConnector` | Remote | Fetch RPC to Durable Object |

(The local `FigmaDesktopConnector` / Puppeteer-CDP path that lived alongside `WebSocketConnector` for a transitional period was removed in Phase 3 of the cleanup branch — Local Mode now routes every tool through the WebSocket plugin bridge. Cloud Mode still uses Cloudflare's Browser Rendering API for `figma_navigate`, `figma_get_console_logs`, and `figma_take_screenshot`; write/plugin tools route through the Cloud Plugin Relay Durable Object instead.)

#### WebSocket Transport (Local)

The Desktop Bridge Plugin connects via WebSocket on ports 9223–9232. No special Figma launch flags needed.

**Features:**
- Real-time selection tracking (`figma_get_selection`)
- Document change monitoring (`figma_get_design_changes`)
- File identity tracking (file key, name, current page)
- Plugin-context console capture
- Instant availability check (no network timeout)

**Communication flow:**
```
MCP Server ←WebSocket (ports 9223–9232)→ Plugin UI (ui.html) ←postMessage→ Plugin Code (code.js) ←figma.*→ Figma
```

#### Cloud Relay Transport (Remote)

The `CloudWebSocketConnector` implements the same `IFigmaConnector` interface but routes commands via fetch RPC to the `PluginRelayDO` Durable Object. The DO maintains a persistent WebSocket connection to the Desktop Bridge plugin.

**Communication flow:**
```
Cloud MCP Server →fetch RPC→ PluginRelayDO ←WebSocket (wss://)→ Plugin UI (ui.html) ←postMessage→ Plugin Code (code.js) ←figma.*→ Figma
```

See [Cloud Write Relay](#cloud-write-relay) for full details.

#### Multi-Instance Support (v1.10.0+)

Multiple MCP server processes can run simultaneously (e.g., Claude Desktop Chat tab, Code tab, Cursor, etc.). Each server binds to the first available port in the range 9223–9232. The Desktop Bridge Plugin scans all ports in the range and connects to every active server.

Each server writes a port file (`~/.figma-console-mcp/ports/figma-console-mcp-<port>.json`, plus a copy in the OS temp dirs, where servers up to 2.5.1 keep theirs) with its PID, a 30-second heartbeat, the time of its last tool call (`lastToolCall`) and, when enabled, its HTTP endpoint (`mcpHttpUrl`). When all ten ports are taken, a new server ends the **least recently used** server, never one started or used in the last two minutes (v1.42.1).

#### Sharing one server over HTTP

With `FIGMA_MCP_HTTP_PORT` set (v1.44.0), the server also accepts MCP over Streamable HTTP at `http://127.0.0.1:<port>/mcp`. Clients on 2025-era protocols get a session with its own `McpServer`, as each stdio client gets its own process; sessions end when the client ends them, after 30 minutes idle, or (least recently used first) past 32 open. Clients on protocol 2026-07-28 are sessionless: each request is served by a fresh `McpServer`. Every server lists the core tools plus the toolsets switched on in this process (`figma_enable_toolsets` or `FIGMA_TOOLSETS`), so on a shared HTTP server one client enabling a toolset enables it for all of them. All of them share the one WebSocket bridge and its caches.

Only loopback is served: the endpoint binds `127.0.0.1`, rejects any `Host` that isn't localhost (DNS rebinding), and rejects browser `Origin`s other than localhost pages. `FIGMA_MCP_HTTP_TOKEN` adds a bearer token. If the port is taken, the endpoint stays off and `figma_get_status` reports why; stdio is unaffected.

#### Timed-out commands

Figma can't stop a running plugin script, so a timed-out request may still be running. The server remembers timed-out requests for 15 minutes. If a second request times out behind one that's still unanswered, it marks that file as busy, and later commands to the file fail immediately with a "still busy" message instead of queuing (v1.42.1). The busy state clears when the late reply arrives, when the plugin reconnects, or after 10 minutes.

#### Transport Detection

The MCP server checks if a WebSocket client is connected (instant, under 1ms). If connected, commands route through WebSocket. If no client is connected, setup instructions are returned.

All 158 tools work through the WebSocket transport.

---

### Figma REST API Client

Used for design system extraction and file queries.

**Endpoints Used:**

| Endpoint | Purpose |
|----------|---------|
| `GET /v1/files/:key` | File structure and metadata |
| `GET /v1/files/:key/nodes` | Specific node data |
| `GET /v1/files/:key/styles` | Style definitions |
| `GET /v1/files/:key/variables/local` | Variable collections (Enterprise) |
| `GET /v1/images/:key` | Rendered images |

**Authentication:**
- **Remote Mode:** OAuth 2.0 with automatic token refresh
- **Local Mode:** Personal Access Token via environment variable

---

## Data Flow Examples

### Design Creation Flow

```mermaid
sequenceDiagram
    participant U as User
    participant A as AI
    participant M as MCP
    participant B as Bridge
    participant F as Figma

    U->>A: Create button
    A->>M: figma_execute()
    M->>B: Send code
    B->>F: createComponent()
    F-->>B: Node created
    B-->>M: {nodeId}
    A->>M: capture_screenshot()
    M-->>A: Image
    A-->>U: Done
```

### Variable Management Flow

```mermaid
sequenceDiagram
    participant U as User
    participant A as AI
    participant M as MCP
    participant B as Bridge
    participant F as Figma

    U->>A: Create variable
    A->>M: create_variable()
    M->>B: Send command
    B->>F: createVariable()
    F-->>B: Created
    B-->>M: Variable ID
    M-->>A: Success
    A-->>U: Done
```

### Console Debugging Flow

```mermaid
sequenceDiagram
    participant U as User
    participant P as Plugin
    participant B as Bridge
    participant M as MCP
    participant A as AI

    U->>P: Run plugin
    P->>B: console.log()
    B->>M: Log via WebSocket
    M->>M: Buffer entry
    U->>A: Show logs
    A->>M: get_console_logs()
    M-->>A: Logs
    A-->>U: Display
```

### Web Page Import Flow

`figma_import_html` renders the page in a real browser on the server side and builds the result through the same Desktop Bridge plugin as every other write tool. The plugin needs no new code or message types: the server sends generated scripts through the existing `EXECUTE_CODE` path.

```mermaid
sequenceDiagram
    participant A as AI
    participant M as MCP
    participant C as Chrome
    participant B as Bridge
    participant F as Figma

    A->>M: figma_import_html()
    M->>B: Probe script (file, page, tokens)
    B-->>M: Design file, variables, styles
    M->>C: Launch, load page (CDP)
    C-->>M: DOM snapshot, styles, images
    M->>M: Layout check, token match, layer plan
    M->>B: Build scripts (chunked)
    B->>F: Create frames
    F-->>B: Node ids
    B-->>M: Built
    M-->>A: Frames, tokens, warnings
```

1. **Probe.** A plugin script checks that the active file is a Design file and reads its local variables, text styles and effect styles. It changes nothing in the file unless the call opts in to library variables, which Figma can only read by importing them. A probe failure stops the import before any browser starts.
2. **Capture.** Local Mode launches the installed Chrome, Chromium, Edge or Brave headless, with a new temporary profile, and drives it over the Chrome DevTools Protocol on a pipe (`--remote-debugging-pipe`), never a debugging port. Attach mode connects to your own Chrome instead. Cloud Mode opens a page in Cloudflare Browser Rendering through `@cloudflare/puppeteer` and drives it with the same CDP code. Every request goes through request interception (`Fetch`) for the URL policy and, in Cloud Mode, the private-address check.
3. **Read the page.** The collector runs in an isolated JavaScript world, so page scripts can't change what it reads. Boxes and computed styles come from Chrome (`DOMSnapshot.captureSnapshot`), and the CSS custom properties behind values from Chrome's cascade (`CSS.getMatchedStylesForNode`).
4. **Plan.** On the server: each container's auto layout is simulated and kept only if it reproduces the rendered positions, values are matched to the file's tokens, and the result becomes a list of build operations.
5. **Build.** The operations go to the plugin in chunks, each a fixed script whose page-derived text travels only inside a JSON string literal. A failed build is removed unless `onError: "keep"`.

The browser is closed and its profile deleted on every exit path. See [Security](/security#web-page-capture) for the isolation and URL rules.

---

## Cloud Write Relay

The Cloud Write Relay enables web-based AI clients (Claude.ai, v0, Replit, Lovable) to send write commands to Figma through a Cloudflare Durable Object relay. This gives Remote Mode full write capabilities — design creation, variable management, and component arrangement — without requiring a local Node.js process.

### Architecture

```
AI Client (Claude.ai)
    │
    ▼
Cloud MCP Server (/mcp endpoint on Cloudflare Worker)
    │
    ├──► REST Client ──► Figma REST API (read operations)
    │
    └──► fetch RPC
            │
            ▼
      PluginRelayDO (Durable Object)
            │
            ▼ WebSocket (wss://)
      Desktop Bridge Plugin (ui.html)
            │
            ▼ postMessage
      Plugin Worker (code.js)
            │
            ▼ figma.*
      Figma Plugin API
```

### Key Components

| Component | File | Purpose |
|-----------|------|---------|
| `PluginRelayDO` | `src/core/cloud-websocket-relay.ts` | Durable Object that brokers WebSocket between cloud server and plugin |
| `CloudWebSocketConnector` | `src/core/cloud-websocket-connector.ts` | `IFigmaConnector` implementation that routes commands via fetch RPC to the relay DO |
| `registerWriteTools()` | `src/core/write-tools.ts` | Shared tool registration function used by both local and cloud entry points |

### Pairing Flow

```
AI Client                    Cloud Server              Relay DO                  Desktop Bridge Plugin
    │                             │                        │                            │
    │  figma_pair_plugin          │                        │                            │
    │ ──────────────────────────► │                        │                            │
    │                             │  Create relay DO       │                            │
    │                             │ ─────────────────────► │                            │
    │                             │  Store code in KV      │                            │
    │  ◄─── 6-char code ──────── │  (5-min TTL)           │                            │
    │       (shown to user)       │                        │                            │
    │                             │                        │                            │
    │                             │                        │   WebSocket connect        │
    │                             │                        │   wss://.../ws/pair?code=  │
    │                             │                        │ ◄──────────────────────────│
    │                             │                        │   Code validated, paired   │
    │                             │                        │ ──────────────────────────►│
    │                             │                        │                            │
    │  figma_execute(...)         │                        │                            │
    │ ──────────────────────────► │  fetch RPC             │                            │
    │                             │ ─────────────────────► │  forward via WebSocket     │
    │                             │                        │ ──────────────────────────►│
    │                             │                        │                            │ ──► figma.*
    │                             │                        │  ◄─── result ─────────────│
    │                             │  ◄─── result ──────── │                            │
    │  ◄─── result ────────────── │                        │                            │
```

### Hibernation-Safe Design

The `PluginRelayDO` uses Cloudflare Durable Object hibernation-safe patterns to minimize costs during idle periods between AI turns:

- **WebSocket retrieval:** Uses `this.ctx.getWebSockets('plugin')` to retrieve active connections after hibernation wake-up, rather than storing WebSocket references in memory.
- **File info storage:** Connected file information is persisted to DO storage (`this.ctx.storage`), not held in instance variables that would be lost during hibernation.
- **Wake on message:** The DO wakes from hibernation when either the cloud server sends a fetch RPC or the plugin sends a WebSocket message.

### Tool Registration

`registerWriteTools()` is a shared function that registers all Plugin API write tools (design creation, variable CRUD, component arrangement). It is called from both entry points:

- **`src/local.ts`** — Local mode, tools route through the local `WebSocketConnector`
- **`src/index.ts`** — Remote/cloud mode, tools route through `CloudWebSocketConnector` to the relay DO

This ensures tool parity between local and cloud modes. The same set of write tools is available regardless of deployment path.

---

## Security Considerations

### Authentication

- **Personal Access Tokens:** Stored in environment variables, never logged
- **OAuth Tokens:** Encrypted at rest, automatic refresh
- **No credential storage:** Tokens passed per-request

### Sandboxing

- **Plugin Execution:** Runs in Figma's sandboxed plugin environment
- **Code Validation:** Basic validation before execution
- **No filesystem access:** Plugin code cannot access local files

### Cloud Relay Security

- **Pairing codes:** Single-use, 6-character codes with a 5-minute TTL stored in Cloudflare KV. Codes are consumed on first use and cannot be replayed.
- **Session scoping:** Each pairing creates a dedicated Durable Object instance. One plugin connects per relay — no cross-session leakage.
- **Transport encryption:** All cloud relay traffic uses TLS (`wss://` for the plugin WebSocket, HTTPS for fetch RPC).
- **Bearer token binding:** After pairing, the relay DO ID is stored in KV keyed by the bearer token (`relay:{bearerToken}`, 24h TTL). Only the authenticated AI client session can route commands to its paired relay.
- **No persistent data storage:** The relay passes commands through to the plugin and returns results. Design data is not stored in the Durable Object beyond the active session.

### Data Privacy

- **Console Logs:** Stored in memory only, cleared on restart
- **Screenshots:** Temporary files with automatic cleanup
- **No telemetry:** No data sent to external services

---

## Performance Considerations

### Latency Targets

| Operation | Target | Actual |
|-----------|--------|--------|
| Console log retrieval | under 100ms | ~50ms |
| Screenshot capture | under 2s | ~1s |
| Design creation | under 5s | 1-3s |
| Variable operations | under 500ms | ~200ms |

### Memory Management

- **Log Buffer:** Circular buffer, configurable size (default: 1000 entries)
- **Screenshots:** Disk-based with 1-hour TTL cleanup
- **Connection Pooling:** WebSocket connections reused

### Optimization Strategies

- Batch operations where possible
- Lazy loading of component data
- Efficient JSON serialization
- Connection keepalive for WebSocket

---

## Development

### Local Development

```bash
# Install dependencies
npm install

# Run in development mode
npm run dev:local

# Build for production
npm run build:local
```

### Testing

```bash
# Run all tests
npm test

# Run with coverage
npm run test:coverage
```

### Project Structure

```
figma-console-mcp/
├── src/
│   ├── local.ts                          # Main MCP server (local mode)
│   ├── index.ts                          # Cloudflare Workers entry (remote mode)
│   ├── cloud-html-capture.ts             # Web page capture in Browser Rendering (Cloud)
│   ├── core/
│   │   ├── html-import-tools.ts          # figma_import_html registration
│   │   ├── html-import/                  # Capture pipeline (cdp/, local/ Node-only)
│   │   ├── cloud-websocket-relay.ts      # PluginRelayDO Durable Object
│   │   ├── cloud-websocket-connector.ts  # CloudWebSocketConnector (IFigmaConnector)
│   │   ├── write-tools.ts               # Shared write tool registration
│   │   ├── websocket-connector.ts        # Local WebSocketConnector (IFigmaConnector)
│   │   ├── websocket-server.ts           # Local WebSocket server
│   │   └── figma-connector.ts            # IFigmaConnector interface
│   └── types/                            # TypeScript definitions
├── figma-desktop-bridge/
│   ├── code.js                           # Plugin worker (Figma API access)
│   ├── ui.html                           # Plugin UI (local + cloud mode)
│   └── manifest.json                     # Plugin manifest
├── docs/                                 # Documentation
└── tests/                                # Test suites
```
