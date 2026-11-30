---
title: "MCP Apps"
description: "Interactive pages that render inside the chat: browse and download design tokens, and audit design system health with one-click fixes."
---

MCP Apps are interactive pages that render inside your AI assistant's chat. Instead of a text response, you get a page you can search, filter and act on, and it doesn't use AI context to show you the data.

<Note>
MCP Apps is an [official MCP extension](https://modelcontextprotocol.io/extensions/apps/overview) (launched January 2026). The apps render only in MCP clients that support it, such as Claude, ChatGPT, VS Code and Goose; see the [client matrix](https://modelcontextprotocol.io/extensions/client-matrix) for current support. Clients that can't render apps don't see their tools, and the same audit is available to every client as [`figma_audit_design_system_report`](/tools#figma_audit_design_system_report).
</Note>

---

## How MCP Apps Work

When the AI calls an app's tool, the tool returns a short summary for the AI, and the client renders the app's page next to it. The page then fetches the full data itself, through tools only the app can call, so a file with hundreds of tokens never lands in the AI's context.

```mermaid
sequenceDiagram
    participant U as User
    participant A as AI Assistant
    participant M as MCP Server
    participant App as MCP App UI

    U->>A: Browse my design tokens
    A->>M: figma_browse_tokens()
    M-->>A: Summary text
    A-->>App: Render the Token Browser
    App->>M: token_browser_refresh() (app-only)
    M-->>App: Full token data
    U->>App: Check two tokens
    App-->>A: Shared as context for the next message
```

**Key concepts:**

- **Launcher tools** (`figma_browse_tokens`, `figma_audit_design_system`) are what the AI calls. They name the page to render (`_meta.ui.resourceUri`).
- **App-only tools** (`token_browser_refresh`, `token_browser_export`, `ds_dashboard_refresh`) are hidden from the AI and called by the page.
- **`ui://` resources** serve each app's page as a single self-contained HTML file.
- **Host features** are used only when the client offers them: sending a message, sharing context, opening links, downloading files, full screen. A client without them still shows a working viewer.
- **Theming**: the apps take on the client's light or dark theme and its style variables (colors, fonts, radii), with built-in light and dark fallbacks.

---

## Available Apps

### Token Browser

Browse all design tokens from your Figma file.

**Features:**
- Organized by variable collection, with a column per mode (Light, Dark, Custom) as in Figma's Variables panel
- Filter by type (Colors, Numbers, Strings) and search by name or description
- Color swatches with hex/rgba values and alias reference resolution
- Click any token name or value to copy it
- **Download** the tokens as DTCG JSON, CSS custom properties, Tailwind v4, SCSS, a TypeScript module or flat JSON. The files come from the same exporter as `figma_export_tokens`. With the Desktop Bridge connected, references to variables in other libraries resolve: DTCG includes the library tokens as flagged sets, and other formats get the value for each mode. In Cloud Mode that works when the paired plugin has the browsed file open. The download always tries this read (there's no option to skip it); if it fails, the file is written without library values and the message says so. A library read is reused for downloads within 5 minutes (30 seconds in Cloud Mode); refreshing the browser reads the library again, so refresh after accepting a library update. The message counts the library variables read, any left unresolved, and the values skipped (a comment marks each in CSS, Tailwind v4 and SCSS; JSON and TypeScript write null; the other formats leave them out). Without the Desktop Bridge, Figma's REST API (Enterprise) lists the library variables a file uses alongside its own; downloads mark them as library tokens too.
- **Share with the chat**: check tokens, and the AI sees their names, collections and per-mode values on your next message. Clear removes them.
- **Full screen** in clients that support it

**Usage:**

```
Browse the design tokens in the current file
```

The AI calls `figma_browse_tokens`, which returns a brief summary to the conversation and renders the Token Browser. It reads the file open in the Desktop Bridge plugin (in Cloud Mode, the paired plugin's file) unless you give it a file URL, and keeps showing that file even if another becomes active.

### Design System Dashboard

Audit your design system with a Lighthouse-style health scorecard.

**Features:**
- Overall weighted score (0–100) with six category gauges: Naming, Tokens, Components, Accessibility, Consistency, Coverage
- Expandable categories with each finding's severity, details and examples
- **How to fix** for every warning and failure: whether this MCP can fix it in Figma, after a design decision, in code, or whether it needs design work
- **Ask to fix**: sends the finding, its examples and the suggested approach to the chat as your message. For findings that need a decision, the message asks the AI to lay out options before changing anything.
- **Open in Figma** for the components and other nodes a finding names
- **Share with the chat**: check findings, and the AI sees them on your next message
- Refresh re-runs the audit without using AI context; full screen in clients that support it

**Usage:**

```
Audit the design system in the current file
```

The AI calls `figma_audit_design_system`, which returns a brief text summary and renders the dashboard. The same scoring engine is available without MCP Apps as `figma_audit_design_system_report`, which returns the report as data to any MCP client. The dashboard scores six categories:

| Category | Weight | What it checks |
|----------|--------|---------------|
| Naming & Semantics | 20% | Semantic variable naming, component naming conventions |
| Token Architecture | 20% | Alias usage, depth layering, mode support, descriptions |
| Component Metadata | 20% | Descriptions, variant structure, standalone vs. set ratio |
| Accessibility | 15% | Contrast-ready tokens, focus state components, readable naming |
| Consistency | 15% | Delimiter usage, casing patterns, scale adherence, mode naming |
| Coverage | 10% | Token type coverage, core component presence, variable count |

The naming and layering checks judge only tokens outside the primitive tier (your palette and scales); see [how primitives are recognized](/tools#figma_audit_design_system_report).

---

## Enabling MCP Apps

MCP Apps are **on by default** in Local Mode and Cloud Mode. Their tools are listed only to clients that declare the MCP Apps extension, so clients that can't render apps (and the AI using them) don't pay for tool definitions they can't use. When a client's capabilities aren't known, as on a stateless HTTP request, the tools are listed.

| `ENABLE_MCP_APPS` | Behavior |
|---|---|
| unset or `true` | On; listed to clients that can render apps |
| `always` | On; listed to every client (for a host that renders apps without declaring the extension) |
| `false` | Off; the app tools aren't registered |

```json
{
  "mcpServers": {
    "figma-console": {
      "command": "npx",
      "args": ["-y", "figma-console-mcp@latest"],
      "env": {
        "FIGMA_ACCESS_TOKEN": "figd_YOUR_TOKEN_HERE",
        "ENABLE_MCP_APPS": "false"
      }
    }
  }
}
```

The launchers are core tools, so they're available without `figma_enable_toolsets`.

### Cloud Mode

The apps work in Cloud Mode with the same tools and pages. Pair the Desktop Bridge plugin (`figma_pair_plugin`) so the apps can read the open file; without pairing, pass a file URL and they read it over the REST API (published components only, and variables need an Enterprise plan). Self-hosted deployments read `ENABLE_MCP_APPS` from the Worker's environment.

---

## Architecture

Each MCP App follows a modular structure:

```
src/apps/<app-name>/
  server.ts              # Tool + resource registration (Local and Cloud Mode)
  ui/
    mcp-app.html         # HTML shell with app-specific styles (bundled by Vite)
    mcp-app.ts           # App logic using the ext-apps SDK (inlined into HTML)
src/apps/shared/
  data.ts                # Data fetchers shared by Local and Cloud Mode
  register-cloud.ts      # Cloud Mode registration
  ui/host.ts             # Theming, host capabilities, full screen, toast
  ui/theme.css           # Theme tokens mapped to the host's style variables
```

**Build pipeline:**

1. **TypeScript** compiles `server.ts` to `dist/apps/<app-name>/server.js`
2. **Vite** bundles the UI into a single self-contained `dist/apps/<app-name>/mcp-app.html`
3. Local Mode reads that file from disk; Cloud Mode bundles it into the Worker as text (`wrangler.jsonc` runs `build:apps` before every bundle)
4. The client renders the HTML when the launcher tool is called

Apps use the official [`@modelcontextprotocol/ext-apps`](https://www.npmjs.com/package/@modelcontextprotocol/ext-apps) SDK for lifecycle, host theming and communication with the server and the client.

---

## Building Apps

The build system supports multiple apps via the `APP_NAME` environment variable:

```bash
# Build a specific app
cross-env APP_NAME=token-browser vite build

# Build all apps (runs as part of npm run build)
npm run build:apps
```

Adding a new app requires:

1. Create `src/apps/<name>/server.ts` with tool and resource registration (take an HTML loader parameter so Cloud Mode can pass its bundled copy)
2. Create `src/apps/<name>/ui/mcp-app.html` and `mcp-app.ts`, using `createApp`, `applyHostContext` and `hostSupport` from `src/apps/shared/ui/host.ts`
3. Add a `cross-env APP_NAME=<name> vite build` entry to the `build:apps` script
4. Register the app in `src/local.ts` (inside the `appsMode() !== "off"` block) and in `src/apps/shared/register-cloud.ts`
5. Add its tools to `APP_LAUNCHER_TOOLS` or `APP_TOOLS` in `src/core/toolsets.ts`, and to `src/core/tool-annotations.ts`

---

## Roadmap

Planned MCP Apps, each a visual layer on a tool that already exists:

- **Code Connect Coverage** — the `figma_audit_code_connect` report as a browsable table: which components are mapped, which have drifted, and the likely code counterpart for each gap, with Ask to fix
- **Parity Diff** — `figma_check_design_parity` results side by side, Figma and code, with each discrepancy linked to its node
- **Import Drift Report** — after `figma_import_html`, the values that didn't match a token, grouped so they can be added to the system or fixed in code

---

## Learn More

- [MCP Apps overview](https://modelcontextprotocol.io/extensions/apps/overview) and [specification (SEP-1865)](https://modelcontextprotocol.io/seps/1865-mcp-apps-interactive-user-interfaces-for-mcp)
- [`modelcontextprotocol/ext-apps`](https://github.com/modelcontextprotocol/ext-apps) — SDK source and examples
- [Architecture](/architecture) — How Figma Console MCP works under the hood
