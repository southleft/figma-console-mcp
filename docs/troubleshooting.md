---
title: "Troubleshooting"
description: "Solutions to common issues including browser connection, console logs, screenshots, and configuration problems."
---

# Troubleshooting Guide

## Connection Drops or "Not Connected"? Start Here

> **This is the most common issue, and as of v1.31.0 it is fixed at the source.** If the bridge keeps dropping and only comes back when you close the plugin, restart your MCP client, or kill ports by hand, you were hitting **zombie MCP server processes** squatting the WebSocket port range (9223–9232) after a bad shutdown. Each fresh server got bumped to a port with no plugin attached, so status read "not connected." v1.31.0 makes those zombies impossible to create and reaps any that already exist — and the plugin now reconnects itself.

### Step 1 — Update and re-import the plugin (required, one time)

The fix lives in **both** the server and the redesigned Desktop Bridge plugin, so you need both halves:

1. **Update the package** so your MCP client launches v1.31.0+ (NPX users get it automatically on next launch; pinned versions should bump to `figma-console-mcp@1.31.0` or later).
2. **Re-import the plugin** — Figma caches plugin files at the application level, so restarting your MCP client alone will *not* pick up the new plugin UI:
   - Figma Desktop → **Plugins → Development → Import plugin from manifest…**
   - Select `~/.figma-console-mcp/plugin/manifest.json` (the stable path the server maintains automatically)
3. Run the Desktop Bridge plugin in your file. It auto-connects.

> **You only have to do this once per plugin change.** After you're on v1.31.0+, updates don't need a re-import unless a release explicitly says so. The plugin files last changed in v1.41.5, so if your imported plugin is older than that, re-import it once. The plugin shows an update banner when the server bundles a newer plugin than the one running.

### Step 2 — Let it reconnect itself (no more restart ritual)

Once you're on v1.31.0+, you should rarely touch the connection again. Three things now keep it alive automatically:

- **Server-side self-healing.** Stale/zombie MCP servers are force-killed (`SIGTERM` → `SIGKILL`) on startup *and* swept every 5 minutes, so the port range stays clean. A hung shutdown can no longer leave an orphan behind.
- **Auto-reconnect watchdog.** If the plugin ever shows disconnected, it re-probes every ~12 seconds and reattaches the instant a server is available — **no restart needed**, even if you opened the plugin before your MCP client started.
- **One-click Reconnect.** The plugin's main button becomes **Reconnect** when a connection drops unexpectedly (and **Pause/Resume** when connected). Click it for an instant retry instead of reopening the plugin.

To confirm state at any time, ask your AI to run `figma_get_status` (or `figma_diagnose`). The plugin's log header also shows a live **`N server(s)`** badge — if that number is higher than the number of MCP clients you're running, you have stale processes (and the reaper will clear them).

### Last resort — manually clear leftover zombies (rarely needed)

You should only need this **once, right after upgrading**, to clear pre-v1.31.0 zombies that were already running before the new reaper existed (it cleans up on the *next* server start, but old processes from before the upgrade may still be holding ports). After that, the automatic reaper handles it.

```bash
# Kill any stale Figma Console MCP servers, then clear their port-advertisement files
pkill -f figma-console-mcp
rm -f ~/.figma-console-mcp/ports/*.json "${TMPDIR:-/tmp}"/figma-console-mcp-*.json /tmp/figma-console-mcp-*.json
```

Then reload the Desktop Bridge plugin in Figma — the watchdog reconnects to the clean server. (Port files live in `~/.figma-console-mcp/ports/`. Servers up to 2.5.1 kept them in the OS temp dir, which on macOS is `$TMPDIR` → `/var/folders/…` for some clients and `/tmp` for others, and newer servers still keep a copy there for them, so all three paths are listed.) To inspect what's holding the range without killing anything: `lsof -i :9223-9232 | grep LISTEN`.

---

## Common Issues and Solutions

### Issue: Claude Code OAuth Completes But Connection Fails

**Symptoms:**
- Using Claude Code with `claude mcp add --transport sse`
- OAuth opens in browser and you authorize successfully
- Connection never establishes after OAuth
- Server shows "figma-console: not connected" in `/mcp`

**Cause:**
This is a [known bug in Claude Code's HTTP/SSE transport](https://github.com/anthropics/claude-code/issues/2466). The native SSE transport doesn't properly reconnect after completing the OAuth flow.

**Solution:**
Use the `mcp-remote` package instead of Claude Code's native SSE transport:

```bash
claude mcp add figma-console -s user -- npx -y mcp-remote@latest https://figma-console-mcp.southleft.com/sse
```

Or add to `~/.claude.json` manually:

```json
{
  "mcpServers": {
    "figma-console": {
      "command": "npx",
      "args": ["-y", "mcp-remote@latest", "https://figma-console-mcp.southleft.com/sse"]
    }
  }
}
```

Restart Claude Code (`/mcp` to reconnect) — mcp-remote will open a browser for OAuth, and the connection will work correctly.

**Alternative:** If you're using Claude Code, consider using [Local Mode](/setup#-npx-setup-recommended) instead. It provides the full feature set including the Desktop Bridge plugin, and doesn't require OAuth (uses a Personal Access Token).

---

### Plugin Debugging: Simple Workflow ✅

**For Plugin Developers in Local Mode:**

> **FIRST-TIME SETUP:**
>
> 1. Open Figma Desktop normally (no special flags needed)
> 2. Go to **Plugins → Development → Import plugin from manifest...**
> 3. Select `~/.figma-console-mcp/plugin/manifest.json` (stable path created automatically by the MCP server)
> 4. Run the plugin in your Figma file — it auto-connects via WebSocket
>
> ✅ Re-importing the manifest after a package update is **optional**. Most upgrades stay wire-compatible with the previous plugin — you'll still get all functional changes. Re-import only when release notes specifically call for it (typical for plugin-side method additions), or when you want the latest cosmetic touches (status-pill copy, `pluginVersion` reporting).

### How to Verify Setup is Working

Before trying to get console logs, verify your setup:

```
"Check Figma status"
```

You should see something like:
```json
{
  "setup": {
    "valid": true,
    "message": "✅ Figma Desktop connected via WebSocket (Desktop Bridge Plugin)"
  }
}
```

If you see `"valid": false`, the AI will provide step-by-step setup instructions.

---

### WebSocket Bridge Troubleshooting

#### Plugin Shows "Disconnected"
**Cause:** MCP server is not running (it hosts the WebSocket server on ports 9223–9232).
**Fix:** Start or restart your MCP client (Claude Code, Cursor, etc.) so the MCP server process starts.

#### Plugin Not Appearing in Development Plugins
**Cause:** Plugin manifest not imported.
**Fix:** Go to Figma → Plugins → Development → Import plugin from manifest... → select `figma-desktop-bridge/manifest.json`.

#### Port 9223 Already in Use
**Cause:** Another MCP server instance or orphaned process is running on port 9223.
**Fix:** The server automatically cleans up orphaned MCP processes on startup and falls back to the next available port in the range 9223–9232. It takes a port on both loopback addresses (`127.0.0.1` and `::1`), so a number counts as in use when either one is taken and two servers never share a number. The plugin scans the whole range on launch and picks up whichever port the server bound to. If all ten ports are in use, a new server ends the least recently used one — never one started or used in the last two minutes (v1.42.1). If every session was used recently, the new server starts without a bridge, and its tools say that all ten ports are taken and list the sessions holding them, with pid, start time and last tool call (v2.1.2). Close the sessions you don't need and restart. If you regularly run more than ten clients, consider [sharing one server over HTTP](#http-endpoint-issues).

#### Plugin keeps "Looking for connections" while the server is running
**Cause:** On a Mac that has been up for a long time (past about 50 days), closed network connections can get stuck and never clear, until the Mac runs out of local ports. IPv6 loopback (`::1`) usually runs out first. The server is running, but nothing can connect to it. To check, run `netstat -an -p tcp | grep -c TIME_WAIT`: tens of thousands means you're out of ports.
**Fix:** Restart the Mac. Since v2.5.1 the server notices when `::1` isn't reachable and is reached on `127.0.0.1` instead (it listens on both loopback addresses), and `figma_get_status` shows a `loopbackFallback` note. That keeps the bridge working for a while, but other apps on the Mac will start failing too until you restart. On earlier versions, set `FIGMA_WS_HOST=127.0.0.1` in the MCP server's `env`.

#### Plugin Shows "MCP scanning" or "Retry"
**Cause:** The MCP server is not running yet, or all ports 9223–9232 are occupied.
**Fix:** Start your MCP client (Claude Code, Cursor, etc.) so the MCP server process starts. On v1.31.0+ the plugin's watchdog keeps probing and connects on its own the moment a server appears — you don't need to restart anything. If ports are jammed by stale processes from *before* you upgraded, see [Start Here → Last resort](#last-resort--manually-clear-leftover-zombies-rarely-needed); going forward the server's reaper clears orphans on startup and every 5 minutes automatically.

#### Plugin Shows "No MCP server found"
**Cause:** The plugin scanned every port in 9223–9232 and got no response.
**Fix:** Make sure an MCP client is running with figma-console-mcp configured. Check `figma_get_status` from your AI client.

#### Orphaned MCP Processes Filling Port Range
**Cause:** MCP clients can leave orphaned MCP server processes running after tabs/windows close (a known Claude Desktop issue, and the original root cause of the recurring "not connected until restart" reports).
**Fix (v1.31.0+):** The server now force-kills orphans it finds — escalating `SIGTERM` → `SIGKILL` so even a hung process that ignores a graceful shutdown is cleared — on startup *and* on a 5-minute background sweep. A shutdown backstop also prevents a server from zombifying in the first place. In normal use you should never need to intervene. To inspect (not kill) what's holding ports: `lsof -i :9223-9232 | grep LISTEN`. To force-clear leftovers from before you upgraded, see [Start Here → Last resort](#last-resort--manually-clear-leftover-zombies-rarely-needed).

> **Stable plugin path:** The MCP server automatically copies plugin files to `~/.figma-console-mcp/plugin/` on startup. Import from this path instead of the volatile npx cache path. Re-importing after a package update is optional — only required when the release notes call for it.

#### Shaders: "Invalid shader id" or a shader that disappeared
- **"Invalid shader id … Expected an id from figma.listAvailableShaders()"** on `effects`: fill shaders and effect shaders are separate kinds. Put a fill shader on `fills` or `strokes`.
- **The same error on `fills`**: the shader isn't in the file anymore. Figma drops a shader once nothing uses it and the file reloads. Keep one layer using each shader you want to reuse, and get ids from `figma_list_shaders`.
- **"Unknown shader property"**: the error lists the shader's real property names. Nothing was changed.

#### Colors: an OKLCH or Display P3 color came back as sRGB
Figma keeps the source color space only on fully opaque paints. A paint below 100% opacity is stored as sRGB, and `figma_set_fills` / `figma_set_strokes` say so in a `note`. In a file using the sRGB color profile, wide-gamut colors also display clamped to sRGB.

#### Motion tools: "Motion API is not available" or "main component"
- **"The Figma Motion API is not available"**: update Figma Desktop. Motion shipped in Plugin API Update 130 (June 2026), custom animation styles in Update 140 (September 2026).
- **"Figma does not allow writing animations to a main component"**: Figma blocks this through the Plugin API. Animate an instance or a frame instead.
- **The animation doesn't show in a screenshot**: expected. Motion plays in Figma's preview and in `figma_export_animation`; screenshots show the first frame.
- **Video export fails**: export the frame that holds the Motion timeline, and check that it actually has animations (`figma_get_animations`).

#### 403 Forbidden from the Figma API
**Cause:** Your personal access token is missing a scope that the tool's REST call needs. Figma answers **401** for a token it doesn't recognize, and **403** for a valid token without the right scope.
**Fix:** Create a new token with the scopes in [Setup → Get your Figma token](/setup#step-1-get-your-figma-token-2-min), then update `FIGMA_ACCESS_TOKEN` and restart your MCP client. Which scope a 403 points to:
- Component search, the design system kit, component docs, styles → **Library content** (`library_content:read`)
- Looking up a published component by key → **Library assets** (`library_assets:read`)
- Version history, changelogs, version diffs → **File versions** (`file_versions:read`)
- Comments → **Comments** (`file_comments:read` / `file_comments:write`)
- Variables over REST → **Variables** (`file_variables:read`, Enterprise only). On other plans, open the Desktop Bridge plugin; variables are then read through it and no scope is needed.

Before v1.44.1, Cloud Mode rejected a token without **Current user** (`current_user:read`) as `invalid_token`. It now accepts it.

#### HTTP endpoint issues
These apply only when you've set `FIGMA_MCP_HTTP_PORT` to share one server over HTTP (v1.44.0). Run `figma_get_status` and look at `transport.mcpHttp`.
- **`mcpHttp.error` says the port is in use:** another process, often another figma-console-mcp started with the same variable, already holds it. That server's URL is listed under `otherInstances[].mcpHttpUrl`; point your clients there, or choose another port. Avoid 3845 (Figma's Dev Mode MCP) and 9223–9232 (the bridge).
- **403 "Host … is not allowed":** connect with `127.0.0.1` or `localhost` and the exact port. Other hostnames are refused to block DNS rebinding.
- **403 "Origin … is not allowed":** the request came from a web page. Only pages served from localhost (such as MCP Inspector) are accepted.
- **401:** `FIGMA_MCP_HTTP_TOKEN` is set; send `Authorization: Bearer <token>`.
- **404 "Session not found":** the session closed (30 minutes idle, the server restarted, or more than 32 sessions). MCP clients re-initialize on their own.
- **The endpoint disappears when an MCP client closes:** that client spawned the server, and the endpoint lives as long as the server does. Start the shared server in a terminal instead.

#### Running in Docker
**Cause:** The WebSocket server binds to `localhost` by default, which is unreachable from the Docker host.
**Fix:** Set `FIGMA_WS_HOST=0.0.0.0` in your container environment and expose the port with `-p 9223:9223`.

#### Plugin Connected but Commands Timeout
**Cause:** Plugin may be running in a different Figma file than expected.
**Fix:** The MCP server routes commands to the active file. Make sure the Desktop Bridge Plugin is running in the file you want to work with. Use `figma_get_status` to see which file is connected.

### Web Page Import (`figma_import_html`)

Errors stop the import and name a code; warnings come back in the result's `warnings`. See [Web pages and HTML](/import-export#web-pages-and-html) for the full guide.

#### `BROWSER_NOT_FOUND`: no Chrome was found
**Cause:** Local Mode renders pages in a Chrome-based browser already on your computer, and none was found in the usual install locations. The error lists the paths it checked.
**Fix:** Install Google Chrome, or set `FIGMA_HTML_IMPORT_BROWSER` to the executable of Chrome, Chromium, Edge or Brave and restart the MCP server. If that variable (or `CHROME_PATH` / `PUPPETEER_EXECUTABLE_PATH`) points to a file that doesn't exist, the error names the variable instead of falling back to another browser.

#### `BROWSER_LAUNCH_FAILED` in Docker or CI
**Cause:** Chrome's sandbox needs unprivileged user namespaces, which many containers don't allow.
**Fix:** Allow user namespaces for the container, or run the MCP server as root there: on Linux as root, Chrome starts without its sandbox and the result says so (`NO_SANDBOX_ROOT`). Adding `--no-sandbox` through `FIGMA_HTML_IMPORT_BROWSER_ARGS` is ignored, with a `BROWSER_ARG_IGNORED` warning, like other switches that would weaken the capture browser's isolation.

#### `BOT_CHALLENGE_DETECTED`: the frame shows a "checking your browser" page
**Cause:** The site showed a bot check or CAPTCHA to the headless browser. The tool never tries to get around it, so the capture shows the check page.
**Fix:** Import a page you control (a localhost dev server or a staging build), or capture it in your own signed-in Chrome with attach mode (`FIGMA_HTML_IMPORT_CDP_URL`, Local Mode). A 401 or 403 in an `HTTP_STATUS` warning means the page needs sign-in, which attach mode also covers.

#### Fonts look different (`FONT_FALLBACK`, `FONT_LOAD_FAILED`)
**Cause:** A font the page uses isn't available in your Figma, so the next font in the page's stack, or `fontFallback` (Inter by default), was used. `fonts.substitutions` in the result lists each one. In Cloud Mode the page also renders with the cloud browser's fonts (no Apple or Microsoft system fonts), so line breaks can differ from your machine.
**Fix:** Install the font where Figma can use it and import again, or set the substitute yourself with `fontMap: [{ from: "Söhne", to: "Inter" }]`.

#### Many frames lost auto layout
**Cause:** Auto layout is kept only where a simulation of Figma's layout puts every child where the browser drew it (within 1 px by default). A container that doesn't pass keeps its children at their exact positions. `frames[].layoutFallbacks` counts the reasons, and `absoluteFrames` shows how many containers fell back.
**Fix:** Try `autoLayout: "relaxed"` (within 4 px). Containers that still fall back usually use CSS that Figma's auto layout can't reproduce, such as floats, overlapping grid items or transforms.

#### `FILE_URLS_DISABLED` or `FILE_OUTSIDE_ROOTS`
**Cause:** `file://` pages are off until you name the folders they may come from, and a file must be inside one of those folders by its real path (symbolic links and `..` can't reach outside).
**Fix:** Set `FIGMA_HTML_IMPORT_FILE_ROOTS` to the folder (absolute paths, separated by `:`, or `;` on Windows) and restart the MCP server. Or serve the folder (`npx serve ./site`) and import `http://localhost:3000/…`. Cloud Mode never loads `file://`.

#### Only the first screenful of an app was captured (`INNER_SCROLL_CONTAINER`)
**Cause:** The app scrolls an inner panel instead of the page, so the page itself is only one window tall.
**Fix:** Pass `expandScrollContainers: true` to grow that panel to its full content before the capture.

#### `PRIVATE_ADDRESS_BLOCKED` in Cloud Mode
**Cause:** Cloud Mode renders on shared infrastructure and refuses `localhost`, private network, link-local and metadata addresses, including hosts whose DNS answer points at one.
**Fix:** Import local and LAN dev servers from Local Mode.

#### `FILE_CHANGED`: the Figma file changed during the import
**Cause:** Another file became active, the target page was deleted, or an imported frame was deleted while the import was building.
**Fix:** Keep the file open and in front until the import finishes, or pass `fileKey` (Local Mode) so the import stays on that file. The error says whether anything was left in the file; by default (`onError: "cleanup"`) the partial import is removed.

#### Two copies of the same page after a retry
**Cause:** Every call adds a new import; none replaces an earlier one. When a call times out on the client side (or with `TIMEOUT` / `TOTAL_TIMEOUT`), the first import may still have finished building.
**Fix:** Before retrying, take a screenshot (`figma_capture_screenshot`) or look at the page. To remove the extra copy, delete its Section (named "HTML import · …" by default); if you imported into your own frame with `placement.parentId`, delete only the imported frames, not your container. A second call while an import is still running answers `BUSY` instead of starting another.

---

### The Simplest Workflow - No Navigation Needed!

Once setup is complete, just ask your AI to check console logs:

```
"Check the last 20 console logs"
```

Then run your plugin in Figma Desktop, and ask again:

```
"Check the last 20 console logs"
```

You'll see all your `[Main]`, `[Swapper]`, `[Serializer]`, etc. plugin logs immediately:

```json
{
  "logs": [
    {
      "timestamp": 1759747593482,
      "level": "log",
      "message": "[Main] ✓ Instance Swapping: 0 swapped, 20 unmatched",
      "source": "figma"
    },
    {
      "timestamp": 1759747593880,
      "level": "log",
      "message": "[Serializer] Collected 280 variables, 144 paint styles",
      "source": "figma"
    }
  ]
}
```

**That's it!** No navigation, no browser setup, no complex configuration.

---

### Issue: "The Desktop Bridge plugin is still busy"

**Symptom:** a call times out, the next one times out too, and later calls fail at once with *"The Desktop Bridge plugin is still busy with EXECUTE_CODE, sent 40s ago, so … was not sent."*

**Cause:** Figma can't interrupt a plugin script once it's running. A long or stuck `figma_execute` script (a big synchronous loop, a walk over every node in a large file) keeps running after the server stops waiting for it, and every command sent after it waits in line behind it. Once two requests in a row time out, the server stops sending to that file instead of piling more work into the queue, work that could otherwise run long after you gave up on it.

**Solutions:**
1. Wait. When the script finishes, the plugin's late reply clears the busy state and commands go through again. The server also retries on its own after 10 minutes.
2. To stop the script now, close and reopen the Desktop Bridge plugin in that file.
3. For scripts that are meant to run long, pass a larger `timeout` to `figma_execute` (up to 300000 ms), or split the work into smaller calls.

### Issue: A FigJam diagram is "too dense for automatic layout"

**Symptom:** `figjam_generate_diagram` or `figjam_replace_diagram` returns `LIMIT_EXCEEDED` with *"This graph is too dense for automatic layout (layered size …; the limit is …)"*, or with *"… edges for … nodes"* in the brackets.

**Cause:** layout time depends on how tangled a graph is more than on its size. A tree of 500 nodes lays out in under a second, but a graph with many long cross-links can take seconds. The tool estimates the work before laying anything out and refuses graphs over the limit (10,000 in Local Mode, 5,000 in Cloud Mode), or with far more connections than nodes, so the server never stalls.

**Solutions:**
1. Split the diagram into smaller ones, for example one per subgraph or area of the system.
2. Remove cross-links that skip several ranks, or show them in a separate diagram.
3. Check before drawing with `dryRun: true`: it reports the estimate (`layout.layeredSize`) and whether it fits in each mode.

### Issue: A FigJam diagram call timed out or lost its connection

**Symptom:** a diagram call returns `TIMEOUT` with `rolledBack: "unknown"`, or a `BRIDGE_ERROR` saying the connection dropped while the diagram was being drawn.

**Cause:** the server stopped waiting, but the plugin script may still be finishing in Figma. Diagram scripts stop at their own deadline and remove what they created, unless they had started replacing an old version.

**Solutions:**
1. Wait a few seconds, then call `figjam_read_diagram()` to see what's on the board before calling again, so the diagram isn't drawn twice.
2. If a replace left part of the old version behind, the next `figjam_replace_diagram` for that diagram removes it.
3. For very large diagrams, split them into smaller ones.

### Issue: No Console Logs Captured

**Symptoms:**
- `figma_get_console_logs()` returns empty array
- Log count is 0

**Possible Causes:**
1. The Desktop Bridge plugin isn't running in the file you expect
2. The plugin hasn't produced output yet
3. Logs are being filtered out by level

**Solutions:**

#### Verify the plugin is connected
```
figma_get_status()
```

`bridge.connected` should be `true`, and `bridge.file.name` should match the file you're working in.

#### Re-run the plugin in Figma
The Desktop Bridge plugin captures `console.log/warn/error/info/debug` from its own QuickJS sandbox. Open the file, run **Plugins → Development → Figma Desktop Bridge**, then trigger your work.

#### Check log levels
```
figma_get_console_logs({ level: 'all' })     // Everything
figma_get_console_logs({ level: 'error' })   // Only errors
figma_get_console_logs({ level: 'log' })     // Only console.log
figma_get_console_logs({ level: 'warn' })    // Only warnings
```

> **Cloud Mode note:** In Local Mode `figma_get_console_logs` reads from the Desktop Bridge plugin's QuickJS sandbox. In Cloud Mode the Cloudflare-hosted server launches a headless browser via the Browser Rendering API and captures logs from there. Plugin-sandbox logs from a paired Desktop Bridge plugin are **not** currently captured in Cloud Mode — use Local Mode for that.

---

### Issue: Screenshot Returns Empty Data

**Symptoms:**
- `figma_take_screenshot` succeeds but image is blank
- Base64 data is present but doesn't render

**Possible Causes:**
1. The target node ID is stale (node IDs are session-specific)
2. The node is off-canvas or hidden
3. The Desktop Bridge plugin isn't connected to the right file

**Solutions:**

Re-search for the node before screenshotting:
```javascript
figma_search_components({ query: 'YourComponent' })
figma_take_screenshot({ nodeId: '<fresh-id>' })
```

Verify the connected file with `figma_get_status` and make sure the node belongs to it.

---

### Issue: Claude Desktop Not Seeing Tools

**Symptoms:**
- MCP server connected but no tools visible
- Tools list is empty

**Solutions:**

#### Check Configuration

**macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
**Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "figma-console": {
      "command": "npx",
      "args": [
        "mcp-remote",
        "https://figma-console-mcp.southleft.com/sse"
      ]
    }
  }
}
```

**Important:** URL must be exactly `https://figma-console-mcp.southleft.com/sse` (note the `/sse` endpoint).

#### Restart Claude Desktop
After changing configuration:
1. Quit Claude Desktop completely
2. Restart it
3. Check the tools menu

#### Verify mcp-remote
Make sure `mcp-remote` is installed:
```bash
npm list -g mcp-remote
```

If not installed:
```bash
npm install -g mcp-remote
```

---

## Workflow Best Practices

### Recommended Workflow

```
# 1. Verify the Desktop Bridge plugin is connected
figma_get_status()

# 2. Pull the latest plugin console output
figma_get_console_logs({ level: 'error' })

# 3. Screenshot a specific node (re-search node IDs each session)
figma_search_components({ query: 'YourComponent' })
figma_take_screenshot({ nodeId: '<id-from-search>' })

# 4. After plugin code changes, reload the plugin UI
figma_reload_plugin({ clearConsole: true })

# 5. Clear the server-side buffer between tests
figma_clear_console()
```

### Tips

**1. Always Verify the Bridge First**
- `figma_get_status` shows whether the Desktop Bridge plugin is connected and to which file
- If `bridge.connected` is `false`, open the plugin in Figma Desktop

**2. Re-search Node IDs Per Session**
- Node IDs are session-specific and become stale across conversations
- Run `figma_search_components` before screenshotting or instantiating

**3. Clear Console Between Tests**
- Prevents old logs from mixing with new ones
- `figma_clear_console()` or `figma_reload_plugin({ clearConsole: true })`

**4. Re-import the Manifest Only When Needed**
- Figma Desktop caches plugin files at the application level
- Re-importing is **optional for most updates** (wire-compatible upgrades) and only required when the release notes specifically say so (e.g. when the plugin adds new methods)
- When required: re-import `~/.figma-console-mcp/plugin/manifest.json` (Plugins → Manage plugins → re-import)

**5. Check Error Messages**
- Errors are prefixed `[figma-console-mcp]` so you can tell them apart from other MCPs
- Most include the next step to try

---

## Getting Help

If you're still experiencing issues:

1. **Check Error Message Details**
   - Error messages include specific troubleshooting steps
   - Follow the hints provided

2. **Run `figma_diagnose`**
   - Returns a structured report of mode, bridge state, OAuth status, and likely causes for common failures

3. **Verify Cloud Deployment**
   ```bash
   curl https://figma-console-mcp.southleft.com/health
   ```

4. **Report Issues**
   - GitHub Issues: https://github.com/southleft/figma-console-mcp/issues
   - Include error messages
   - Include `figma_get_status` and `figma_diagnose` output

---

## Technical Details

### Console Log Buffer

- **Size:** 1000 logs (circular buffer)
- **Capture:** Real-time via WebSocket from the Desktop Bridge plugin's QuickJS sandbox
- **Source Detection:** Plugin `console.log/warn/error/info/debug` calls are tagged with source: `figma`

### Screenshot Format

- **Formats:** PNG (lossless), JPEG (with quality control)
- **Encoding:** Base64 for easy transmission
- **Targets:** Specific node IDs via the Plugin API (`figma.getNodeByIdAsync`)

---

## Environment Variables

For local development or custom deployments:

```bash
# Log level (trace, debug, info, warn, error, fatal)
LOG_LEVEL=info

# WebSocket bridge port range (defaults to 9223)
FIGMA_WS_PORT=9223

# WebSocket bind host (set to 0.0.0.0 when running in Docker)
FIGMA_WS_HOST=localhost

# Also serve MCP over Streamable HTTP at http://127.0.0.1:<port>/mcp (off when unset)
FIGMA_MCP_HTTP_PORT=9300

# Require "Authorization: Bearer <token>" on that HTTP endpoint (optional)
FIGMA_MCP_HTTP_TOKEN=change-me

# Personal Access Token for the Figma REST API (local mode only)
FIGMA_ACCESS_TOKEN=figd_xxx

# Web page import (figma_import_html, Local Mode)
# Browser executable (default: found in the usual install locations)
FIGMA_HTML_IMPORT_BROWSER="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
# Extra Chrome switches, space-separated (isolation-changing switches are ignored)
FIGMA_HTML_IMPORT_BROWSER_ARGS=--lang=de-DE
# Folders whose files may be imported as file:// URLs (off when unset; ";" on Windows)
FIGMA_HTML_IMPORT_FILE_ROOTS=/Users/me/sites:/Users/me/prototypes
# Attach mode (opt-in): capture in your own Chrome, started with --remote-debugging-port=9222 on a separate profile
# FIGMA_HTML_IMPORT_CDP_URL=http://127.0.0.1:9222
# With attach mode, allow click/type/press actions in that signed-in session (off by default)
# FIGMA_HTML_IMPORT_CDP_ALLOW_ACTIONS=1

# Node environment
NODE_ENV=production
```
