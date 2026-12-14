---
title: Security & Privacy
description: Security architecture, data handling, and compliance information
---

Figma Console MCP is designed with security as a priority. The project is **fully open source** (MIT licensed), allowing complete code auditing by security teams.

## Architecture Security

### Deployment Modes

<CardGroup cols={2}>
  <Card title="Local Mode" icon="laptop">
    **Recommended for security-sensitive environments**
    - Runs entirely on localhost via stdio (optional loopback-only HTTP)
    - Zero external network calls
    - All communication stays local
  </Card>
  <Card title="Remote Mode" icon="cloud">
    **For browser-based MCP clients**
    - SSE transport via Cloudflare Workers
    - OAuth tokens handled server-side
    - All traffic encrypted (HTTPS)
  </Card>
</CardGroup>

### Data Handling

| Aspect | Details |
|--------|---------|
| **Data Storage** | None. The server doesn't persist or cache design data on its own. Tools that write files (token export, asset export) write only where you point them, or to a new temp folder. |
| **Telemetry** | None. No analytics, tracking, or usage data collection. |
| **Logging** | Local only. Logs stay on your machine. |
| **Credentials** | Stored in your local MCP config, never transmitted to third parties. |

## Authentication

Figma Console MCP uses **Figma's native authentication**:

<AccordionGroup>
  <Accordion title="Personal Access Tokens (PATs)" icon="key">
    - Generated in Figma account settings
    - Stored locally in your MCP client config
    - Never transmitted except to `api.figma.com`
    - Limited to the scopes you grant: Figma Console MCP needs only read scopes plus comment write ([list](/setup#step-1-get-your-figma-token-2-min)). Note that a PAT can reach every file your account can; Figma doesn't allow narrowing it to specific files.
  </Accordion>
  <Accordion title="OAuth (Remote Mode)" icon="right-to-bracket">
    - Uses Figma's official OAuth 2.0 flow
    - Tokens managed via Figma's authorization servers
    - No custom credential handling
  </Accordion>
</AccordionGroup>

## Code Execution (`figma_execute`)

The `figma_execute` tool runs JavaScript in Figma's plugin context:

<Warning>
Code runs in Figma's **plugin sandbox**, not your system. It cannot access your filesystem, network, or other applications.
</Warning>

**Sandbox limitations:**
- No filesystem access
- No network access outside Figma's plugin APIs
- Cannot access other browser tabs or system resources
- Can only modify the currently open Figma file

**Mitigations:**
- Desktop Bridge must be manually started
- All execution is user-initiated
- Changes covered by Figma's version history

## SVG and Image Import

`figma_import_svg` and `figma_import_image` treat every input as untrusted, whether the AI wrote it, it came from a file, or it was pasted from the web.

**SVG sanitizing.** Each SVG is parsed and rebuilt from an allowlist on the server before Figma sees it. The same code runs in Local Mode and Cloud Mode, with no third-party dependency.

- **Removed:** `<script>`, `<foreignObject>`, `<iframe>`, `<object>`, `<embed>`, animation and audio/video elements, editor metadata (Inkscape, Illustrator, Sketch and other foreign namespaces), every `on*` event attribute, `javascript:` and `data:text` values, and CSS that could load or run anything (`@import` and other at-rules, `expression()`, `-moz-binding`, backslash escapes).
- **No external references:** only `#id` references inside the same SVG are kept. Links to other files or URLs, `url(https://…)` in styles and external `<image>` or `<use>` targets are removed, so an imported SVG can't fetch anything or act as a tracking pixel. Embedded images are kept only as PNG, JPEG or GIF data.
- **Bounded:** entity declarations can't nest (no "billion laughs"), and caps on size (5 MB per SVG), elements, nesting depth, attributes and styles are enforced while parsing. Nested `<use>` references are counted with cycle detection before import, so one small SVG can't expand into millions of nodes and freeze Figma's plugin thread.
- **Reported, not hidden:** the response counts what was removed per SVG. A rejected SVG fails on its own with the reason; the rest of the batch still imports. Error messages quote only element and attribute names and simple ids, never other SVG content.

**Images.** The file type is read from the image bytes, never from the extension or a declared type. Only PNG, JPEG and GIF up to 8 MB and 4096 px per side are passed to Figma.

**How data reaches the plugin.** Imports run as scripts in the Desktop Bridge plugin. Your SVG, image data and names enter those scripts only as a JSON literal; the script text itself is fixed. No REST call is made and the Figma token isn't used. SVG markup, image data and file contents are never logged.

**Updating existing components.** A re-import updates a component in place only when it is plain vector artwork (no text, instances, auto layout or component properties besides variants), so an icon can't overwrite a real UI component that shares its name. When an icon to update has instances or its library is published, the person is asked first and a named version is saved to version history before anything changes; if the version can't be saved, existing components aren't changed. Clients that can't ask skip those updates unless `onExisting: "update"` was passed. Because it can replace artwork, `figma_import_svg` is marked destructive and `figma_call` won't run it.

**Reading files (Local Mode only).** `paths` and `directory` take absolute paths only. Only `.svg` (or `.png`, `.jpg`, `.jpeg`, `.gif`) regular files are read, with their size checked before reading. A symbolic link is followed only when you name it directly; folder walks skip symbolic links, hidden entries and nested `node_modules`, with depth and entry caps. File contents are never echoed in responses or errors. Cloud Mode has no filesystem and refuses these fields.

## Asset Export Files

`figma_export_assets` writes files only in Local Mode, and only where you point it:

- **Inside `outputDir` only.** Paths are built from cleaned name segments (no `..`, no separators, no reserved Windows names), and each folder on the way is checked so nothing resolves outside the real path of `outputDir`. Writes never go through a symbolic link. A filesystem root is refused as `outputDir`.
- **No overwrites unless asked.** An existing file is skipped unless you pass `overwrite: true`, and a file that appears while the export runs is left alone. Replacements are atomic (a temp file, then a rename).
- **Default folder.** Without `outputDir`, files go into a new folder in the OS temp directory with a random name.
- **Case-insensitive names.** Two assets whose names differ only in case get distinct file names, so one can't replace the other on macOS or Windows.
- **Tokens.** Renders come from the plugin and need no token. Only `output: "urls"` calls Figma's REST API, through the same client as every other REST tool, which never logs the token; the error for a missing token doesn't repeat any part of it.
- **Past versions.** With `versionId`, the nodes are also read through Figma's REST API (`api.figma.com`), and nothing is written to disk. In Local Mode, `fileKey` can then name any file your token can read, like `figma_get_file_at_version`, not only a file open in Figma. File keys are checked to be letters and digits before they go into a request.

`figma_export_assets` is marked as writing files, so `figma_call` won't run it.

## Code Connect CLI

`figma_preview_code_connect`, `figma_publish_code_connect` and `figma_unpublish_code_connect` (Local Mode only) run the `@figma/code-connect` CLI installed in your repository. `node_modules/@figma/code-connect` is whatever the repository contains, so every run is treated as running code from that repository. The other Code Connect tools (generate, map, audit) never run it: they parse the files themselves, and generate only runs read-only `git` commands, with hooks and `fsmonitor` turned off, to build `// source=` links. Cloud Mode runs no CLI and touches no filesystem.

**The trust question.** The first run of a particular CLI file in a server session asks the person, not the AI, whether to trust it. The question names the repository folder (home shown as `~`), the CLI's folder and version, and whether it runs with the Figma token. Values from the repo or Figma are cleaned before they're shown (no line breaks, bidi or invisible characters), so a folder or version name can't rewrite the question. Trust covers that exact file (real path, version, size, modification time); any change asks again. A trust given for a dry run (no token) doesn't cover runs with the token. Clients that can't show questions, and `FIGMA_CONSOLE_CONFIRM_DESTRUCTIVE=off`, skip it; there, the client's own permission prompt is the gate. The three tools are marked destructive, so clients prompt for them and `figma_call` won't run them.

**Where the CLI may come from.** Only a copy installed between the project folder and `repoRoot` is used, never one from a parent folder, and none is ever downloaded. `repoRoot` can't be the filesystem root, a drive root, or your home folder or one of its parents.

**Isolation.** Each run is boxed in as far as a child process can be:

- The working folder is a fresh temporary folder outside the repository, so the CLI never loads the repo's `.env` (which could switch off the CLI's parser restrictions, set a proxy or a token).
- The CLI never reads the repo's `figma.config.json`. It gets a sanitized copy: an explicit in-process parser, the literal list of files to publish, and none of `parserCommand`, native-parser paths or the legacy config shape. A config whose `apiUrl` isn't Figma's API is refused, because it would send the token elsewhere. Swift, Compose and custom-parser projects, which build and run native code, aren't run at all.
- The environment is an allowlist (`PATH`, home and temp folders, locale, CA certificates, proxies) with pinned values; `NODE_OPTIONS` and everything else are never passed. `DO_NOT_TRACK=1` is set unless you set it yourself.
- Input is closed, so the CLI can't wait on a prompt. Every run has a timeout and an output cap, both ending in SIGKILL of the CLI and its process group. One run per project at a time, and stopping the server kills any CLI still running.

**The token.** Only `FIGMA_ACCESS_TOKEN` from the server's environment is used; no tool takes a token argument. It is passed only in the child's environment, never on its command line, and only for preview and confirmed real publish or unpublish runs. Dry runs get an empty token. Every byte of CLI output is scrubbed before anything reads it: the exact token, anything shaped like a Figma token, `Authorization` / `X-Figma-Token` header values and credentials in URLs are replaced, and paths are shortened to `<repo>` and `~`. CLI output is never logged.

**Publishing only what was reviewed.** A publish or unpublish is a dry run first (the default), which returns a `planId` bound to the parsed docs, the sanitized config, the options and the CLI. The real run needs that `planId` from the same server session (30 minutes), parses the files again and refuses on any change, refuses on lint errors unless told otherwise, and asks the person to confirm. Its result counts a doc as published only when the CLI reports it published, even where the CLI itself exits successfully. A node-mode unpublish never uses the CLI's own `--dry-run` there, which removes mappings anyway.

**Writing files.** `figma_generate_code_connect` writes only with `write: true`, only inside `repoRoot` (real paths checked), never through a symbolic link, and never over an existing file unless `overwrite: true`. Names from Figma or the repo that contain line breaks or control characters are refused rather than written into a comment or directive.

**What this can't stop.** A CLI you trusted is still code running as your user. It can read any file you can, including MCP client configs that hold the token. The trust question is the control that matters: answer it only for repositories you trust.

## Web Page Capture

`figma_import_html` loads the page you name in a real browser, and that page's own JavaScript runs there. Every page is treated as untrusted, whoever wrote it.

**A throwaway browser (Local Mode).** Each import launches its own headless Chrome (or Chromium, Edge or Brave) with a new, empty temporary profile that only your user can read. It has none of your cookies, logins, extensions, sync or saved passwords, and it uses a basic password store, so there is no keychain prompt. Chrome's sandbox stays on; only when the server runs as root on Linux does Chrome start without it, with a warning. The server controls the browser over a pipe (`--remote-debugging-pipe`), not a debugging port, so no other process on your computer can connect to it. When the import ends (success, error, cancellation or server shutdown) the browser is closed and the profile deleted. If the server is killed, Chrome exits as soon as the pipe closes, and a leftover profile is swept by a later import. `FIGMA_HTML_IMPORT_BROWSER_ARGS` can't add switches that open a debugging port, change the profile or headless mode, turn off certificate checks, the sandbox, site isolation or web security, widen `file://` access, load extensions, or map host names to other addresses; those are ignored with a warning (`BROWSER_ARG_IGNORED`).

**Nothing leaves the throwaway profile.** Downloads are refused for the whole browser before the page opens; a Chrome that won't take that setting captures nothing (otherwise headless Chrome saves downloads to your Downloads folder). New windows and tabs the page opens are closed before they load, because they would load outside the checks below. Self-signed certificates are accepted only while the page's host is on your own computer.

**Isolated scripts, page content as data.** The tool's own scripts run in an isolated JavaScript world, so page scripts can't change what they read or return. Nothing from the page is executed on the server. Page text reaches Figma only as layer names and text inside a JSON literal in a fixed plugin script, and inline SVG is sanitized first. The result tells the AI that layer names and text came from the page and are data, not instructions. The page's Content Security Policy is turned off in the throwaway tab only (the capture needs to add a style sheet that stops animations); it is never turned off in attach mode.

**URL policy.** Only `http:` and `https:` pages load, plus `file:` inside your file roots in Local Mode. `javascript:`, `data:`, `blob:`, `chrome:`, `view-source:` and similar targets are refused, and so are URLs with a username or password. Every request the page makes, in the page and in its iframes, goes through the same check, and each redirect is checked again. A per-viewport request budget caps how much one page can load. Typing into password and payment-card fields is refused in every mode, so an agent never enters credentials into a site; capture signed-in pages with attach mode, where you sign in yourself.

**SSRF guard (Cloud Mode).** Cloud Mode runs the browser on Cloudflare's infrastructure for many people, so it refuses anything private before loading it: `localhost`, loopback, private networks, link-local and cloud metadata addresses (`169.254.169.254`), carrier-grade NAT, multicast, reserved and documentation ranges, in IPv4 and IPv6 (including IPv4-mapped forms and numeric tricks such as `0x7f000001`), plus names like `*.local`, `*.internal`, `*.home.arpa` and single-word hosts. Every host the page loads is looked up over DNS-over-HTTPS (`cloudflare-dns.com`), and the request is refused if any address it points to is private. A failed lookup fails closed. Service workers and shared workers are blocked.

**What request interception doesn't cover.** WebSocket and WebRTC traffic, and requests from service workers, don't pass through the browser's request interception. Cloud Mode blocks service and shared workers and relies on Browser Rendering's network, which can't reach private networks, as the backstop for WebSocket, WebRTC and DNS rebinding between the check and the browser's own lookup. Local Mode deliberately doesn't restrict hosts (importing a localhost dev server is the point), except for the bridge ports below.

**Bridge-port guard (Local Mode) and its residual risk.** The Desktop Bridge WebSocket server accepts connections whose `Origin` is missing, `null` or figma.com, because the Figma plugin's iframe sends `null`. Chrome stops public pages from connecting to your computer's loopback ports, but a page served from your own computer (a dev server or a `file://` page) can open a sandboxed iframe whose WebSocket also sends `Origin: null`. During a capture, the tool therefore refuses WebSocket and EventSource connections to every protected port on any host: this server's bridge port range (which follows `FIGMA_WS_PORT`), the port it actually bound, the default range where other server instances may run, and the MCP HTTP port when it is on. It also watches every WebSocket the page and its frames open: one aimed at a protected port stops the capture (`BRIDGE_ACCESS_BLOCKED`) and closes the page. The remaining risk: a worker started by a local page could open such a socket in the moment before the watcher closes the page. That is the same exposure the page already has when you open it in your everyday browser, so importing it adds no new one. A pairing secret between the server and the plugin would close it for every client; that needs a plugin update.

**`file://` roots (Local Mode).** Off unless `FIGMA_HTML_IMPORT_FILE_ROOTS` names absolute folders. A file must be inside one of them by its real path, so `..` segments and symbolic links can't reach outside; it must be a regular file up to 50 MB; and `file://host/…` network shares are refused before any filesystem call. Cloud Mode refuses `file://`.

**Attach mode (Local Mode, opt-in).** Only `FIGMA_HTML_IMPORT_CDP_URL` turns it on, and only addresses on your own computer are accepted. You are asked before each capture when your client can show the question; otherwise (or with `FIGMA_CONSOLE_CONFIRM_DESTRUCTIVE=off`) setting `FIGMA_HTML_IMPORT_CDP_URL` is your opt-in and captures run without asking. The tool uses only tabs it opened and closes them; it never sends the commands that would change your session's security (certificate overrides, CSP bypass, the guard script, replacing page content). `click`, `type` and `press` actions are off unless `FIGMA_HTML_IMPORT_CDP_ALLOW_ACTIONS=1`. Start that Chrome with a separate profile: while its debugging port is open, any program on your computer can control it.

**Caps and quotas.** Every input and resource is capped: HTML size, layers per frame and per call, frames per call, requests per viewport, image and SVG sizes and counts, and time per viewport and per call. Local Mode runs one import at a time. Cloud Mode needs a per-user sign-in (OAuth or a personal access token), charges a daily quota (`HTML_IMPORT_DAILY_LIMIT`, default 25) keyed by a hash of the sign-in token, never the token itself, runs one import per user at a time within a Worker instance, and can be turned off by the operator with `HTML_IMPORT_CLOUD=off`. Because the count follows the token, a new personal access token or a refreshed OAuth token starts a fresh daily count, and the store behind it is eventually consistent: the quota is best-effort cost control, not a hard per-person limit.

**Logs.** No log line contains the Figma token, URL query strings or page content; errors and logs name the page by origin only. The tool makes no Figma REST calls: everything it does in Figma goes through the Desktop Bridge plugin (Cloud Mode uses the token only to key the quota, as a hash).

## Data Access Scope

<Tabs>
  <Tab title="Can Access">
    | Data Type | Access |
    |-----------|--------|
    | Variables/Tokens | Read |
    | Components | Read |
    | Styles | Read |
    | File Structure | Read |
    | Console Logs | Read |
    | Design Modifications | Write (via Desktop Bridge) |
    | Files and folders you name (Local Mode) | Read the `.svg` and image files you pass to the import tools; write exports inside the folder you name, or a new temp folder |
    | The repository you name for Code Connect (Local Mode) | Read its Code Connect files, config and component sources inside `repoRoot`; write `.figma.ts` files there only with `write: true`; run its own Code Connect CLI after you confirm |
    | Web pages you ask to import | Loaded by `figma_import_html` in a throwaway headless browser (Local Mode) or Cloudflare Browser Rendering (Cloud Mode); `file://` pages only inside `FIGMA_HTML_IMPORT_FILE_ROOTS` |
  </Tab>
  <Tab title="Cannot Access">
    - Your filesystem beyond the files, folders and repository you name in a tool call (Cloud Mode has no filesystem access)
    - Other applications
    - Your browser's data: cookies, history and saved passwords (page import uses an empty profile; attach mode captures one page in a Chrome you start for it)
    - Network resources outside Figma, except the web pages you ask `figma_import_html` to load and what those pages load
    - Other Figma files (only current file)
  </Tab>
</Tabs>

## Network Security

All network communication is limited to:
- `api.figma.com` — Figma's official REST API (HTTPS)
- `localhost:9223–9232` — WebSocket Bridge (Desktop Bridge Plugin communication, port range for multi-instance support)
- `127.0.0.1:<FIGMA_MCP_HTTP_PORT>` — Optional local MCP over HTTP, only when you set that variable
- `api.figma.com` from your repo's Code Connect CLI — only for Code Connect preview, publish and unpublish runs you confirm (Local Mode)
- `*.workers.dev` — Remote mode only (HTTPS)
- The web pages you import with `figma_import_html`, and whatever those pages load: from a headless browser on your machine (Local Mode) or from Cloudflare Browser Rendering (Cloud Mode, public addresses only, with host lookups through `cloudflare-dns.com`). See [Web Page Capture](#web-page-capture)

### WebSocket Bridge Security
- **Localhost-only binding** — The WebSocket server binds to `localhost` only, not accessible from external networks
- **No authentication required** — Since it's localhost-only, the attack surface is limited to local processes
- **Request/response correlation** — Each command uses a unique correlation ID to prevent response confusion
- **Per-file isolation** — Multiple connected Figma files maintain independent state (selection, changes, console logs)

### Optional HTTP Endpoint (Local Mode)
- **Off by default** — Only `FIGMA_MCP_HTTP_PORT` turns on MCP over Streamable HTTP
- **Loopback only** — Binds `127.0.0.1`; requests must name a localhost `Host` (blocks DNS rebinding) and may not come from a non-localhost browser `Origin` (blocks web pages)
- **Optional bearer token** — `FIGMA_MCP_HTTP_TOKEN` requires `Authorization: Bearer <token>`, compared in constant time

<Check>
**No external dependencies at runtime** — No third-party analytics, CDNs, or external API calls beyond Figma (page import loads only the pages you name).
</Check>

## Vendor Trust & Compliance

### Vendor Identity

Figma Console MCP is built and maintained by **Southleft, LLC**. For security or legal inquiries that require a direct contact (vendor questionnaires, DPAs, procurement reviews), email **info@southleft.com**. For vulnerability reports, prefer the [private security advisory](https://github.com/southleft/figma-console-mcp/security/advisories/new) flow.

### Formal Attestations

Southleft does **not currently hold SOC 2, ISO 27001, or equivalent third-party attestations** for Figma Console MCP. The product is intentionally designed so that — particularly in Local mode — there is no vendor-side data processing that would require such attestations:

- No Southleft-hosted service in the data path
- No data persistence, telemetry, or analytics
- No accounts, no user database, no logs leaving your machine

The complete source is MIT-licensed and available for audit on [GitHub](https://github.com/southleft/figma-console-mcp). Releases are published to npm as [`figma-console-mcp`](https://www.npmjs.com/package/figma-console-mcp).

### Data Processing & DPA

| Mode | Southleft's Role | DPA Applicability |
|------|------------------|-------------------|
| **Local Mode** | Not a data processor. Southleft has no access to design data, credentials, or user information. All traffic is between your machine and Figma. | A DPA is not applicable — Southleft does not receive or process customer data. |
| **Remote Mode** | Operates the Cloudflare Worker that brokers OAuth and proxies requests to Figma. No design data is persisted. | A DPA can be provided on request. Email info@southleft.com. |

### Sub-processors

| Mode | Sub-processors |
|------|----------------|
| **Local Mode** | None. |
| **Remote Mode** | Cloudflare (Workers hosting, traffic transit), Figma (authentication and design API). |

Figma is always in scope as the upstream platform regardless of mode, since Figma Console MCP is a client to the Figma API.

### Compliance Posture

| Standard | Status |
|----------|--------|
| **SOC 2 / ISO 27001** | Not currently attested. Minimal surface in Local mode (no vendor-side data storage or processing). |
| **GDPR** | No personal data collected or processed by Southleft. Customers remain controllers of any data they choose to send to Figma via the tool. |
| **HIPAA** | Not applicable. The product is not designed for or marketed to handle PHI. |

## Enterprise Considerations

### Recommended Enterprise Setup

<Steps>
  <Step title="Use Local Mode">
    Deploy with stdio transport for zero external network calls
  </Step>
  <Step title="Self-Host (Optional)">
    Run your own Cloudflare Worker instance. See [Self-Hosting Guide](/self-hosting).
  </Step>
  <Step title="Allowlist Figma API">
    Only `api.figma.com` needs network access
  </Step>
  <Step title="Audit Source Code">
    Complete source available on [GitHub](https://github.com/southleft/figma-console-mcp)
  </Step>
</Steps>

## Vulnerability Reporting

To report a security vulnerability:

1. Open a [private security advisory](https://github.com/southleft/figma-console-mcp/security/advisories/new) on GitHub
2. Include steps to reproduce and potential impact
3. We aim to respond within 48 hours

<Note>
Please use GitHub's private security advisory feature rather than public issues.
</Note>

## Security Checklist

<CheckList>
- Open source and auditable (MIT license)
- No data persistence or storage
- No telemetry or analytics
- Platform-native authentication (Figma OAuth/PATs)
- Code execution sandboxed in Figma plugin environment
- Imported SVGs sanitized from an allowlist, with no external references, before they reach Figma
- Asset export writes only inside the folder you name, never through symbolic links, and never replaces a file unless asked
- Your repo's Code Connect CLI runs only after you trust it, isolated from the repo's `.env` and config, with the token only in confirmed runs and scrubbed from all output
- Code Connect publishes only what a dry run showed, after you confirm
- Web pages are captured in a throwaway browser profile with downloads refused, scripts in an isolated world, and every request checked against the URL policy
- Cloud page import refuses localhost, private and metadata addresses, checking every host over DNS-over-HTTPS
- A captured page that tries to connect to a Desktop Bridge port is refused and the capture stopped (the remaining risk is described under [Web Page Capture](#web-page-capture))
- Local-only deployment option available
- All network traffic encrypted (HTTPS)
- No third-party runtime dependencies
</CheckList>

## Questions?

For security inquiries, open a [GitHub Discussion](https://github.com/southleft/figma-console-mcp/discussions) or use the [private security advisory](https://github.com/southleft/figma-console-mcp/security/advisories/new) feature for sensitive matters.
