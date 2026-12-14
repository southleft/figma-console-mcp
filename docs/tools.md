---
title: "Tools Reference"
description: "Complete API reference for all 158 MCP tools, including parameters, return values, and usage examples."
---

# Available Tools - Detailed Documentation

This guide provides detailed documentation for each tool, including when to use them and best practices.

> **Note:** Local Mode (NPX/Git) provides **158 tools** with full read/write capabilities and real-time monitoring. Remote Mode is **read-only** until paired, and provides **127 tools** (including full write access) when paired with the Desktop Bridge plugin via Cloud Relay. Tools marked "Local" in the table below require Local Mode. Tools marked "Local / Cloud" work in both Local Mode and Cloud Mode (after pairing). Tools marked "All" are listed on every endpoint except Cloud Mode's `/mcp` endpoint, which omits the console, screenshot, navigation, status, and reload tools. Those run a headless browser session that only the `/sse` endpoint keeps open.

## Quick Reference

| Category | Tool | Purpose | Mode |
|----------|------|---------|------|
| **🧭 Navigation** | `figma_navigate` | Open a Figma URL and start monitoring | All |
| | `figma_get_status` | Check browser and monitoring status | All |
| | `figma_reconnect` | Reconnect to Figma Desktop | Local |
| | `figma_list_open_files` | List files connected via the Desktop Bridge and which one is active | Local |
| | `figma_diagnose` | Plain-language health check: server identity, plugin connection, file, token | Local / Cloud |
| **📋 Console** | `figma_get_console_logs` | Retrieve console logs with filters | All |
| | `figma_watch_console` | Stream logs in real-time | All |
| | `figma_clear_console` | Clear log buffer | All |
| **🔍 Debugging** | `figma_take_screenshot` | Export an image of a page or node (plugin first, REST fallback) | All |
| | `figma_reload_plugin` | Reload current page | All |
| | `figma_capture_screenshot` | Render a node from the plugin runtime (reflects unsaved changes) | Local / Cloud |
| **👁️ Real-Time Awareness** | `figma_get_selection` | Get the nodes currently selected in Figma | Local |
| | `figma_get_design_changes` | Get buffered document-change events | Local |
| **🧰 Toolsets** | `figma_enable_toolsets` | Switch on a toolset (inspect, variables, components, parity, docs…); the client refreshes its tool list | Local |
| | `figma_call` | Run a non-destructive tool from an enabled toolset by name, for clients that don't refresh their list | Local |
| **✅ Design-System Adherence** | `figma_resolve_components` | Map the UI a request needs to real components; what the system lacks comes back as an explained `GAP:` note to place where it belongs | Local / Cloud |
| | `figma_audit_adherence` | Score a generated frame: components vs. hand-built look-alikes, tokens vs. hardcoded values | Local / Cloud |
| | `figma_audit_code_adherence` | Score generated code: system components and tokens vs. re-implementations and literals | Local / Cloud |
| | `figma_bind_tokens` | Bind spacing, radius, size and type to existing variables; apply text/effect styles by name | Local / Cloud |
| | `figma_check_library_parity` | Pair a Figma component library with its code library; list what exists on only one side | Local / Cloud |
| **🔗 Dev Resources & Usage** | `figma_manage_dev_resources` | List, add, edit or delete the code, Storybook and docs links on components | Local / Cloud |
| | `figma_find_usages` | Where a style, variable (including through aliases) or component is used | Local / Cloud |
| | `figma_get_library_analytics` | Library usage across the org: instances, unused assets, detach rates (Enterprise) | Local |
| | `figma_extend_library_collection` | Create an extended collection from a library or local collection (Enterprise) | Local / Cloud |
| | `figma_reset_variable_override` | Put a variable in an extended collection back to its inherited value, in one mode or all (Enterprise) | Local / Cloud |
| **🔁 Token Sync** | `figma_export_tokens` | Export Figma variables to DTCG JSON + CSS (replaces Style Dictionary) | Local / Cloud |
| | `figma_import_tokens` | Push code-side token edits back to Figma (diff-aware merge) | Local / Cloud |
| **🧬 Design System Extraction** | `figma_ds_analyze` | Scan production codebase(s): component inventory, classification, architecture | Local |
| | `figma_ds_extract_tokens` | Mine codebase styling into DTCG tokens with provenance | Local |
| | `figma_ds_scaffold` | Generate the design-system package + token files + showcase docs | Local |
| | `figma_ds_setup_storybook` | Wire a fresh Storybook workshop to the extracted system | Local |
| | `figma_ds_extract_component` | Per-component porting manifest + CSF3 story scaffold | Local |
| | `figma_ds_verify` | Deterministic fidelity evals + Figma round-trip readiness | Local |
| | `figma_ds_status` | Read/record porting progress (persists across sessions) | Local |
| **🎨 Design System** | `figma_get_variables` | Extract design tokens/variables | All |
| | `figma_get_styles` | Get color, text, effect styles | All |
| | `figma_get_component` | Get component data | All |
| | `figma_get_component_for_development` | Component + visual reference | All |
| | `figma_get_component_image` | Just the component image | All |
| | `figma_get_file_data` | File structure with verbosity control | All |
| | `figma_get_file_for_plugin` | File data optimized for plugins | All |
| | `figma_get_design_system_kit` | **Full design system in one call** (tokens, components, styles, visual specs) | All |
| | `figma_audit_design_system_report` | **Scored six-category health audit** with per-finding remediation, chunked drill-down, live-first data | Local / Cloud |
| | `figma_get_design_system_summary` | Overview of design system | Local |
| | `figma_get_token_values` | Get variable values by mode | Local |
| **✏️ Design Creation** | `figma_execute` | Run Figma Plugin API code | Local / Cloud |
| | `figma_execute_across_files` | **Run the same code in several connected files at once**, concurrently | Local |
| | `figma_create_component_set` | **Create a component set with variants in one call** — axes matrix or existing components | Local / Cloud |
| | `figma_arrange_component_set` | Organize variants with labels | Local / Cloud |
| | `figma_set_description` | Add component descriptions | Local / Cloud |
| **🧩 Slots** | `figma_create_slot` | **Add a slot to a component** (auto-linked SLOT property; variants supported) | Local / Cloud |
| | `figma_get_slots` | List slots on a component, set, or instance | Local / Cloud |
| | `figma_append_to_slot` | **Populate an instance's slot** — clone a node or create content | Local / Cloud |
| | `figma_reset_slot` | Clear a slot's content on an instance | Local / Cloud |
| | `figma_add_slot_property` | Retrofit an existing frame as a slot (manual SLOT binding) | Local / Cloud |
| **🎬 Motion** | `figma_get_animations` | Read a layer's animations, keyframes, timeline and token bindings | Local / Cloud |
| | `figma_apply_animation` | **Animate a layer** with a preset, custom style or keyframes; bind easing/duration to tokens | Local / Cloud |
| | `figma_remove_animation` | Remove an animation style, a keyframe track, or all | Local / Cloud |
| | `figma_manage_animation_styles` | List presets; create, update and delete custom animation styles | Local / Cloud |
| | `figma_export_animation` | Export an animated frame as MP4, GIF or WebM | Local / Cloud |
| **🧱 Code Layers** | `figma_get_code_layers` | Find code layers on a page or across the file | Local / Cloud |
| **✨ Shaders** | `figma_list_shaders` | List shaders in the file and your libraries, with each property's name and type | Local / Cloud |
| | `figma_apply_shader` | **Apply a shader or change its properties by name** on fills, strokes or effects | Local / Cloud |
| **🧩 Components** | `figma_search_components` | Find components by name (local + library) | Local |
| | `figma_get_library_components` | Discover components from published libraries | Local |
| | `figma_get_library_component_by_key` | **Resolve any component key to full props + variants + visual specs** — no library URL needed | Local / Cloud |
| | `figma_get_component_details` | Get component details | Local |
| | `figma_instantiate_component` | Create component instance (local + library) | Local / Cloud |
| | `figma_set_instance_properties` | Set TEXT, BOOLEAN, INSTANCE_SWAP, and VARIANT properties on an instance | Local / Cloud |
| **📚 Shared Library Variables** | `figma_get_library_variables` | List variables from subscribed libraries (no Enterprise plan needed) | Local / Cloud |
| | `figma_import_library_variable` | Import a library variable into the current file | Local / Cloud |
| **🏷️ Component Properties** | `figma_add_component_property` | Add a BOOLEAN, TEXT, INSTANCE_SWAP, VARIANT or SLOT property | Local / Cloud |
| | `figma_edit_component_property` | Rename a property or change its default | Local / Cloud |
| | `figma_delete_component_property` | Remove a property | Local / Cloud |
| **🔧 Variables** | `figma_create_variable_collection` | Create collections with modes | Local / Cloud |
| | `figma_create_variable` | Create new variables | Local / Cloud |
| | `figma_update_variable` | Update variable values | Local / Cloud |
| | `figma_rename_variable` | Rename variables | Local / Cloud |
| | `figma_delete_variable` | Delete variables | Local / Cloud |
| | `figma_delete_variable_collection` | Delete collections | Local / Cloud |
| | `figma_add_mode` | Add modes to collections | Local / Cloud |
| | `figma_rename_mode` | Rename modes | Local / Cloud |
| | `figma_batch_create_variables` | Create up to 100 variables at once | Local / Cloud |
| | `figma_batch_update_variables` | Update up to 100 variables at once | Local / Cloud |
| | `figma_setup_design_tokens` | Create collection + modes + variables atomically | Local / Cloud |
| **🔍 Design-Code Parity** | `figma_check_design_parity` | Compare Figma specs vs code implementation | All |
| | `figma_generate_component_doc` | Generate component documentation from Figma + code, with optional Figma version + git history | All |
| **🔗 Code Connect** | `figma_generate_code_connect` | **Generate Code Connect files from your real code components**: props, variants and value mapping, never an invented prop. Cloud Mode returns the content | Local / Cloud |
| | `figma_get_code_connect_map` | Map the instances in a frame or selection to your code components, with snippets rendered from each instance's values | Local / Cloud |
| | `figma_audit_code_connect` | Coverage and drift of Code Connect against a library, with a pass/fail status for CI | Local / Cloud |
| | `figma_preview_code_connect` | Figma-rendered snippets through your repo's Code Connect CLI | Local |
| | `figma_publish_code_connect` | Publish Code Connect with your repo's CLI: dry run, then a confirmed publish | Local |
| | `figma_unpublish_code_connect` | Remove published Code Connect, with the same dry run and confirmation | Local |
| **💬 Comments** | `figma_get_comments` | Get comment threads on a Figma file, filtered by node, thread or date | All |
| | `figma_post_comment` | Post a comment, optionally pinned to a node | All |
| | `figma_delete_comment` | Delete a comment by ID | All |
| **📝 Annotations** | `figma_get_annotations` | Read annotations from nodes (with optional child traversal) | Local / Cloud |
| | `figma_set_annotations` | Write or clear annotations (plain text, markdown, pinned properties) | Local / Cloud |
| | `figma_get_annotation_categories` | List available annotation categories | Local / Cloud |
| **🔬 Deep Analysis** | `figma_get_component_for_development_deep` | Unlimited-depth component tree with resolved token names and instance refs | Local / Cloud |
| | `figma_analyze_component_set` | Variant state machine with CSS pseudo-class mappings and cross-variant diffs | Local / Cloud |
| **📐 Node Manipulation** | `figma_resize_node` | Resize a node | Local / Cloud |
| | `figma_move_node` | Move a node | Local / Cloud |
| | `figma_clone_node` | Clone a node | Local / Cloud |
| | `figma_delete_node` | Delete a node | Local / Cloud |
| | `figma_rename_node` | Rename a node | Local / Cloud |
| | `figma_set_text` | Set text content, font, text wrap (balance/pretty) and variable-font axes | Local / Cloud |
| | `figma_set_fills` | Set fill colors (hex, OKLCH, Display P3 and other CSS colors) | Local / Cloud |
| | `figma_set_strokes` | Set stroke colors (hex or CSS colors) and weight | Local / Cloud |
| | `figma_set_layout` | **Set auto layout or grid layout in one call** and place children | Local / Cloud |
| | `figma_create_child` | Create child node | Local / Cloud |
| **🖼️ Image** | `figma_set_image_fill` | Set image fill on nodes | Local / Cloud |
| **📥 Import & Export** | `figma_import_svg` | **Import SVG as editable vectors, icon components and variant sets**, bound to a color token; re-imports update icons in place. Cloud Mode imports inline markup only | Local / Cloud |
| | `figma_import_image` | Import PNG, JPEG or GIF as new image layers, or as the fill of existing layers. Cloud Mode takes base64 data only | Local / Cloud |
| | `figma_import_html` | **Capture a web page, localhost app or HTML string as editable frames**: verified auto layout, real text, 1–4 viewport widths, colors/spacing/type bound to the file's tokens, unmatched values reported. Cloud Mode loads public URLs only | Local / Cloud |
| | `figma_export_assets` | **Export renders, icon SVGs and original images for code**: files, inline, or Figma-hosted links. Cloud Mode returns inline content or links | Local / Cloud |
| **🔍 Accessibility** | `figma_lint_design` | 14 WCAG checks with AA/best-practice level tagging | Local / Cloud |
| | `figma_audit_component_accessibility` | Deep component scorecard: states, focus, color-blind simulation | Local / Cloud |
| | `figma_scan_code_accessibility` | Scan HTML with axe-core (104 rules): ARIA, labels, landmarks, semantics | Local |
| **📌 FigJam** | `figjam_create_sticky` | Create a sticky note | Local / Cloud |
| | `figjam_create_stickies` | Batch create up to 200 stickies | Local / Cloud |
| | `figjam_create_connector` | Connect two nodes with optional label | Local / Cloud |
| | `figjam_create_shape_with_text` | Create a labeled shape (diamond, ellipse, etc.) | Local / Cloud |
| | `figjam_create_table` | Create a table with cell data | Local / Cloud |
| | `figjam_create_code_block` | Create a code block | Local / Cloud |
| | `figjam_create_section` | Create a section to group board content | Local / Cloud |
| | `figjam_auto_arrange` | Arrange nodes in grid/row/column layout | Local / Cloud |
| | `figjam_get_board_contents` | Read all content from a FigJam board | Local / Cloud |
| | `figjam_get_connections` | Read the connection graph | Local / Cloud |
| | `figjam_generate_diagram` | **Draw a native FigJam diagram from Mermaid** (flowchart, state, sequence, ER, gantt, architecture) or a JSON graph | Local / Cloud |
| | `figjam_replace_diagram` | Redraw a generated diagram in place, keeping what people added; asks first if they edited it | Local / Cloud |
| | `figjam_read_diagram` | List generated diagrams, read one back as Mermaid, or turn a hand-drawn board into Mermaid | Local / Cloud |
| **🎞️ Slides** | `figma_list_slides` | List slides with order, names, and skip status | Local / Cloud |
| | `figma_get_slide_content` | Read a slide's content tree | Local / Cloud |
| | `figma_get_slide_grid` | Read the deck's 2D grid layout | Local / Cloud |
| | `figma_get_slide_transition` | Read a slide's transition | Local / Cloud |
| | `figma_get_focused_slide` | Get the slide focused in single-slide view | Local / Cloud |
| | `figma_create_slide` | Add a blank slide | Local / Cloud |
| | `figma_delete_slide` | Delete a slide | Local / Cloud |
| | `figma_duplicate_slide` | Duplicate a slide with its content | Local / Cloud |
| | `figma_reorder_slides` | Move slides to new positions | Local / Cloud |
| | `figma_set_slide_transition` | Set a slide's transition style, easing, and duration | Local / Cloud |
| | `figma_skip_slide` | Skip or unskip a slide in presentation mode | Local / Cloud |
| | `figma_add_text_to_slide` | Add text to a slide | Local / Cloud |
| | `figma_add_shape_to_slide` | Add a shape to a slide | Local / Cloud |
| | `figma_set_slide_background` | Set a slide's background color | Local / Cloud |
| | `figma_get_text_styles` | List local text styles with IDs and font info | Local / Cloud |
| | `figma_set_slides_view_mode` | Switch between grid and single-slide view | Local / Cloud |
| | `figma_focus_slide` | Navigate to a slide in the editor | Local / Cloud |
| **🕒 Version History** | `figma_get_file_versions` | List version history with author/label/timestamp metadata | All |
| | `figma_get_file_at_version` | Snapshot a file (or specific nodes) at a past version | All |
| | `figma_diff_versions` | Structured diff between two versions: page changes, component property/binding deltas | All |
| | `figma_get_changes_since_version` | Convenience wrapper: diff against current HEAD | All |
| | `figma_generate_changelog` | Markdown changelog with author enrichment, ready for release notes | All |
| | `figma_blame_node` | Binary-search blame walker: find when (and by whom) a property/variant was introduced | All |
| **☁️ Cloud Relay** | `figma_pair_plugin` | Generate pairing code for Desktop Bridge | Cloud |

Slides tools are documented in the [Slides guide](/slides). MCP Apps (`figma_browse_tokens`, `figma_audit_design_system`) work in Local and Cloud Mode and are listed to clients that can render them; see [MCP Apps](/mcp-apps).

---

## 🧰 Toolsets: tools load on demand (Local Mode)

Every tool the server lists is sent to the model with every message. Listing all of them costs about 59,000 tokens per message. To save that, Local Mode starts with a **core** set: status, navigation, component search and resolve, building, token binding, audit, lint, screenshots and `figma_execute`. That costs about 9,200 tokens, about 85% less. The model switches on the rest when a task needs them:

```
figma_enable_toolsets({ toolsets: ["variables", "parity"] })
```

| Toolset | What it adds |
|---|---|
| `inspect` | File data, component dev specs, styles, token values, library components and variables, REST screenshots |
| `variables` | Create, update, rename and delete variables, collections and modes; import and export tokens |
| `components` | Component sets and variants, component properties, descriptions, slots |
| `parity` | Library and property parity, code adherence audit, accessibility audits, design-system reports |
| `codeconnect` | Code Connect: generate mapping files from your real code components, map selected instances to code snippets, audit coverage and drift, preview and publish/unpublish with your repo's CLI |
| `docs` | Component docs, version history, changelogs, blame, comments, annotations |
| `debug` | Plugin console, plugin reload and pairing, running code across files |
| `motion` | Animations, shaders, code layers |
| `assets` | Draw icons and illustrations as editable vectors (write SVG), import SVG icon sets as components and variant sets, import PNG/JPEG/GIF images as layers or fills, capture web pages, localhost apps or HTML as editable layers bound to your tokens, export PNG/JPG/SVG/PDF, icon SVGs and original images to files |
| `figjam` | FigJam boards: stickies, shapes, connectors, tables, and diagrams from Mermaid or JSON (flowchart, sequence, state, ER, gantt, architecture) |
| `slides` | Figma Slides |
| `extraction` | `figma_ds_*`: extract a design system from app code |

Tools that overwrite or delete can't run through `figma_call`; call them by name. In the toolsets above that includes `figma_generate_code_connect`, `figma_preview_code_connect`, `figma_publish_code_connect`, `figma_unpublish_code_connect`, `figma_import_svg`, `figma_export_assets` and `figjam_replace_diagram`. `figma_enable_toolsets` names them in its reply.

- **Everything at once:** set `FIGMA_TOOLSETS=all` to list every tool, as earlier versions did.
- **Preload some groups:** set e.g. `FIGMA_TOOLSETS=variables,parity`; core is always included.
- **Clients that don't refresh their tool list:** enabling a toolset sends `tools/list_changed`. A client that ignores it can still run the new tools through `figma_call({ tool, arguments })` (arguments as a JSON string). `figma_call` won't run core tools or tools that delete or overwrite: call those by name, so your client's per-tool permissions apply.

Cloud Mode is unchanged and lists all its tools.

## 🆕 Design-system management additions

| Tool | Toolset | What it does |
|---|---|---|
| `figma_find_usages` | inspect | Where a style, variable or component is used (count and a sample by page). Run it before renaming or retiring an asset |
| `figma_manage_dev_resources` | components | List, add, edit or delete the links on components to their code, Storybook or docs (Dev Mode). Bulk, skips duplicates, asks before deleting |
| `figma_extend_library_collection` | variables | Create an extended collection: a theme of a library collection or one of the file's own collections that overrides values per mode. Without a target, lists both kinds |
| `figma_reset_variable_override` | variables | Remove an extended collection's override so the variable inherits again, in one mode or all |
| `figma_get_library_analytics` | parity | Library usage across the organization: instances, unused assets, insertions and detach rates. Enterprise; token needs `library_analytics:read` |
| `figma_get_component_for_development_deep` `css: true` | inspect | Adds Figma's generated CSS for the node and its layers |
| `figma_get_design_system_summary` | core | Now also lists Figma Specs documents in the file (title, page). Spec content isn't readable from plugins; use Figma's MCP server for it |

## 🧭 Navigation & Status Tools

### `figma_navigate`

Switch the active Figma file target (Local Mode) or navigate the cloud headless browser to a file (Remote/Cloud Mode).

**Usage:**
```javascript
figma_navigate({
  url: 'https://www.figma.com/design/abc123/My-Design?node-id=1-2',
  lock: true  // optional — pin this file as the target (Local Mode)
})
```

**Local Mode:** Switches the active file among files that already have the Desktop Bridge plugin running. Does NOT launch a browser or open files — open the target file in Figma Desktop and run the Desktop Bridge plugin in it first.

**`lock` (optional, Local Mode):** Pass `lock: true` to pin the target file. Once pinned, new plugin connections, reconnects, and your own selection/page changes in *other* files will not move the command target — so an AI agent can work in one file while you work in another without writes routing to the wrong file. The pin auto-releases when the pinned file's plugin disconnects or navigates to a different file; switching to another file (or passing `lock: false`) also releases it. Use `figma_list_open_files` to check the current `targetLocked` state before a write batch.

**Remote/Cloud Mode:** Navigates the Cloudflare-hosted headless browser to the URL and starts monitoring.

**Returns:**
- Navigation status
- Current URL
- Connection or monitoring status
- `locked` — whether the target is now pinned (Local Mode)

---

### `figma_get_status`

Check connection and monitoring status. **In local mode, validates WebSocket transport connectivity and shows connection state.**

**Usage:**
```javascript
figma_get_status()
```

**Returns:**
- **Setup validation** (local mode only):
  - `setup.valid` - Whether the WebSocket transport is available
  - `setup.message` - Human-readable status
  - `setup.transport` - Transport status (`websocket` or `none`)
  - `setup.setupInstructions` - Step-by-step setup guide (if no transport available)
  - `setup.ai_instruction` - Guidance for AI assistants
- **Server** (local mode):
  - `server` - The process that answered: `{ version, pid, startedAt, entry, builtAt, address }`. `entry` is the script it runs (links resolved), `builtAt` when that file was written (the build time of a checkout, the install time of a package) and `address` where the plugin bridge listens (both loopback addresses, as in `127.0.0.1:9224, [::1]:9224`, unless `FIGMA_WS_HOST` names one). Several servers can run on one machine, from different builds: this says which one a result came from. `figma_diagnose` prints the same on its `Process:` line
- **Transport** (local mode):
  - `transport.websocket.connectedFiles` - Every file with the Desktop Bridge open, with plugin version and whether an update is available
  - `transport.websocket.port` / `preferredPort` / `portFallbackUsed` - Which bridge port this server bound
  - `transport.websocket.otherInstances` - Other running servers (port, PID, start time, and `mcpHttpUrl` if they serve HTTP)
  - `transport.mcpHttp` - The optional HTTP endpoint: `{ url, sessions, auth }` when `FIGMA_MCP_HTTP_PORT` is set, or `{ error }` if it couldn't start
- **Plugin files** (local mode):
  - `pluginPath` - The manifest to import in Figma (the shared folder `~/.figma-console-mcp/plugin/`)
  - `pluginPathWarning` - Only when that folder holds another build's plugin files. Every server on the machine writes the folder when it starts, so with two builds running it holds the files of the one that started last. Names the files that differ and this server's own manifest
- Browser connection status
- Console monitoring active/inactive
- Current URL (if navigated)
- Number of captured console logs

**Example Response (Local Mode - WebSocket Connected):**
```json
{
  "mode": "local",
  "setup": {
    "valid": true,
    "message": "✅ Figma Desktop connected via WebSocket (Desktop Bridge Plugin)"
  }
}
```

**Example Response (Local Mode - No Transport):**
```json
{
  "mode": "local",
  "setup": {
    "valid": false,
    "message": "❌ No connection to Figma Desktop",
    "setupInstructions": {
      "step1": "Install Desktop Bridge Plugin: Figma → Plugins → Development → Import from manifest",
      "step2": "Run the plugin in your Figma file"
    }
  }
}
```

**Best Practice:**
- Call this tool first when starting a session in local mode
- If `setup.valid` is false, guide user to install and run the Desktop Bridge Plugin

---

### `figma_reconnect`

Force a full reconnection to Figma Desktop. Use it when the connection seems stale, for example after switching files or waking the computer. Local Mode.

```javascript
figma_reconnect()
```

`figma_get_status({ probe: true })` checks whether the plugin is actually responding first, and `figma_diagnose` explains what's wrong in plain language.

---

### `figma_list_open_files`

List every Figma file that currently has the Desktop Bridge plugin open, and show which one is the active target for tool calls.

**Mode:** Local

**Usage:**
```javascript
figma_list_open_files()
```

**Returns:** `activeFileKey`, `targetLocked` (whether `figma_navigate({ lock: true })` has pinned the target), and a `files` array with each file's `fileName`, `fileKey`, `currentPage`, `isActive`, `editorType` (`figma` for Design, `figjam`, `slides` or `dev`) and URL (`/board/` for FigJam, `/slides/` for Slides). Variable and library tools only work in Design files. Use the file keys with `figma_execute({ fileKey })` or `figma_execute_across_files({ fileKeys })`, and `figma_navigate` to switch the active file.

---

### `figma_diagnose`

A plain-language health check. Reports which server is answering, whether the Desktop Bridge plugin is connected and to which file, and the state of the Figma token, and helps tell this server's errors apart from errors raised by another Figma-related MCP server in the same client.

**Mode:** Local / Cloud

**Usage:**
```javascript
figma_diagnose({
  verbose: false   // true adds the raw structured plugin and token state
})
```

---

## 📋 Console Tools (Plugin Debugging)

### `figma_get_console_logs`

> **Scope:** captures console output from the Desktop Bridge plugin's sandbox — code run through `figma_execute` and the write tools, plus the bridge itself. It cannot see another plugin's console: Figma runs one plugin at a time in a file, each in an isolated sandbox. To debug your own plugin, run its logic through `figma_execute`, or use Figma's DevTools (Help → Debugging → Open DevTools). See [Plugin Development & Debugging](use-cases.md#-plugin-development--debugging).

Retrieve console logs with filters.

**Usage:**
```javascript
figma_get_console_logs({
  count: 50,           // Number of logs to retrieve (default: 100)
  level: 'error',      // Filter by level: 'log', 'info', 'warn', 'error', 'debug', 'all'
  since: 1234567890    // Unix timestamp (ms) - only logs after this time
})
```

**Parameters:**
- `count` (optional): Number of recent logs to retrieve (default: 100)
- `level` (optional): Filter by log level (default: 'all')
- `since` (optional): Unix timestamp in milliseconds - only logs after this time

**Returns:**
- Array of console log entries with:
  - `timestamp`: Unix timestamp (ms)
  - `level`: 'log', 'info', 'warn', 'error', 'debug'
  - `message`: The log message
  - `args`: Additional arguments passed to console method
  - `stackTrace`: Stack trace (for errors)

**Example:**
```javascript
// Get last 20 error logs
figma_get_console_logs({ count: 20, level: 'error' })

// Get all logs from last 30 seconds
const thirtySecondsAgo = Date.now() - (30 * 1000);
figma_get_console_logs({ since: thirtySecondsAgo })
```

---

### `figma_watch_console`

Stream console logs in real-time for a specified duration.

**Usage:**
```javascript
figma_watch_console({
  duration: 30,        // Watch for 30 seconds (default: 30, max: 300)
  level: 'all'         // Filter by level (default: 'all')
})
```

**Parameters:**
- `duration` (optional): How long to watch in seconds (default: 30, max: 300)
- `level` (optional): Filter by log level (default: 'all')

**Returns:**
- Real-time stream of console logs captured during the watch period
- Summary of total logs captured by level

**Use case:** Watching console output from long-running `figma_execute` scripts or bridge operations. Like `figma_get_console_logs`, it only sees the Desktop Bridge plugin's sandbox, not other plugins.

---

### `figma_clear_console`

Clear the console log buffer.

**Usage:**
```javascript
figma_clear_console()
```

**Returns:**
- Confirmation of buffer cleared
- Number of logs that were cleared

---

## 🔍 Debugging Tools

### `figma_take_screenshot`

Export an image of the current page or a specific node. With the Desktop Bridge connected, it renders through the plugin (`exportAsync`): any plan, no REST token, and it reflects unsaved changes. Otherwise, and always for PDF, it uses the Figma REST API, which returns an image URL valid for 30 days.

**Usage:**
```javascript
figma_take_screenshot({
  nodeId: '123:456',   // optional; URL-style ids like 123-456 work too
  scale: 2,            // 0.01–4 (default: 2)
  format: 'png'        // 'png', 'jpg', 'svg' or 'pdf' (default: 'png')
})
```

**Parameters:**
- `nodeId` (optional): Node to export. Without it, the node in the file's current URL is used.
- `scale` (optional): Scale factor, 0.01–4 (default: 2)
- `format` (optional): `png`, `jpg`, `svg` or `pdf` (default: `png`)

**Returns:**
- The image (through the plugin) or an image URL (through REST)

To see what's on the canvas right now, `figma_capture_screenshot` is the plugin-only equivalent. For components, `figma_get_component_image` is a better fit.

---

### `figma_reload_plugin`

Reload the current Figma page.

**Usage:**
```javascript
figma_reload_plugin({
  clearConsole: true   // Clear console logs before reload (default: true)
})
```

**Returns:**
- Reload status
- New page URL (if changed)

---

### `figma_capture_screenshot`

Render a node (or the current page) through the plugin's `exportAsync`. Unlike `figma_take_screenshot`, which uses the REST API and reflects the saved cloud state, this captures the current state in the plugin runtime, so use it to check a change immediately after making it.

**Mode:** Local / Cloud

**Usage:**
```javascript
figma_capture_screenshot({
  nodeId: '1:234',   // optional; defaults to the current page
  format: 'PNG',     // PNG (default), JPG, or SVG
  scale: 1           // 0.5–4; the longest side is capped at 1568px
})
```

**Returns:** The image, with `image.scale` (the scale used) and `image.bounds` (the node's box on the canvas; for a page, the box of its visible top-level layers). When the cap lowered the scale, `metadata.formatAdvice` says so and, for a node with children, says to capture a child for full-size detail.

---

## 👁️ Real-Time Awareness Tools

These tools read events the Desktop Bridge plugin pushes to the local server over its persistent WebSocket connection, so they are available in Local Mode only.

### `figma_get_selection`

Get the nodes currently selected in Figma: IDs, names, types, and dimensions. Use it to act on what the user is pointing at instead of asking them to describe it.

**Mode:** Local

**Usage:**
```javascript
figma_get_selection({
  verbose: false   // true adds fills, strokes, and styles for each node
})
```

### `figma_get_design_changes`

Get recent document-change events buffered by the server: which nodes changed, whether styles changed, and change counts. The buffer holds up to 200 events.

**Mode:** Local

**Usage:**
```javascript
figma_get_design_changes({
  since: 1727700000000,  // optional Unix ms timestamp; only newer events
  count: 20,             // optional; return the last N events
  clear: false           // true empties the buffer after reading (for polling)
})
```

---

## 🔁 Token Sync Tools

Bidirectional design token synchronization between Figma variables and your codebase — replaces Style Dictionary and Tokens Studio's export pipeline for popular styling methods.

The canonical pivot format is **DTCG JSON** (W3C Design Tokens Community Group spec), in your choice of dialect: the legacy hex-string form (default) or the DTCG 2025.10 object form. All ten output formats listed below are fully implemented. Import applies the complete diff plan back to Figma — value updates, creates, renames, alias writes, and (under `replace`) deletes.

### `figma_export_tokens`

Export Figma variables to design token files in your codebase. Pulls every variable across every collection and mode, normalizes to the internal token model, and fans out to one or more output formats.

**Usage (zero-arg with `tokens.config.json`):**

```
figma_export_tokens()
```

**Usage (explicit format):**

```javascript
figma_export_tokens({
  format: "dtcg",
  outputPath: "src/styles/tokens",
  splitByMode: true,
  splitByCollection: true,
  prefix: "ds-"
})
```

**`outputPath` — directory or file:**

| You pass | Treated as | Result |
|---|---|---|
| A directory, an extension-less path, or a path ending in `/` | Directory (created if missing) | Each generated file is written inside it (`tokens.tokens.json`, `tokens.css`, …) |
| An existing file, or a path ending in `.json` / `.css` / `.scss` / `.less` / `.ts` / `.js` | File | The export must produce **exactly one file**, which is written at that exact path (overwriting it) |

To re-export one collection straight into an existing per-topic token file:

```javascript
figma_export_tokens({
  scope: "collection",
  collectionIds: ["VariableCollectionId:12:34"],
  format: "dtcg",
  outputPath: "src/styles/tokens/typography.tokens.json"
})
```

A file path combined with a multi-file export (several formats from `tokens.config.json`, `splitByMode`, `splitByCollection`, `tokens-studio`) is rejected with an explanatory error **before anything is written** — pass a directory instead, or narrow the export to one file. `strategy: "dry-run"` reports the resolved destination as `wouldWriteTo`.

**Output formats:**

| Format | Notes |
|---|---|
| `dtcg` | W3C Design Tokens Community Group standard JSON. Canonical pivot format. Round-trip safe via `$extensions["figma-console-mcp"]` (Figma variable IDs preserved across sync). Dialect selectable via `dtcgDialect` (see below). |
| `css-vars` | CSS custom properties. `:root { ... }` blocks with mode-aware selectors (`.dark`, `[data-theme="..."]`). Composite typography expands to primitive vars. |
| `tailwind-v4` | Tailwind v4 `@theme inline { ... }` block. Token-to-namespace mapping generates utility classes (`bg-primary`, `text-foreground`, `rounded-lg`, etc.). |
| `tailwind-v3` | `module.exports = { colors: ... }` grouped under Tailwind v3 theme keys (`colors`, `spacing`, `fontFamily`, `borderRadius`). Spread into `tailwind.config.js`'s `theme.extend`. |
| `scss` | `$var: value;` SCSS variables. Multi-mode tokens emit a primary `$var` plus a `$var--modes` SCSS map for runtime `map-get` access. |
| `ts-module` | `export const tokens = { ... } as const` with derived `type Tokens = typeof tokens`. Multi-mode tokens emit as `{ Light: ..., Dark: ... }` objects. |
| `json-flat` | Flat key-value JSON (`{"ds-color-primary": "#4085F2"}`). Non-primary modes get a `--<mode>` suffix on keys. For custom build scripts. |
| `json-nested` | Nested object JSON mirroring the token path tree. Multi-mode tokens emit as mode-keyed sub-objects. Alphabetical key ordering. |
| `style-dictionary-v3` | Style Dictionary v3 bare-key source format (`{value, type, comment}` — no `$` prefix). Back-compat for existing SD users. |
| `tokens-studio` | Tokens Studio for Figma's multi-file layout: `$themes.json` + `$metadata.json` + per-set files (e.g. `theme/light.json`, `theme/dark.json`). Preserves Figma collection/mode bindings for round-trip with the TS plugin. |

**DTCG dialect (`dtcgDialect`):**

| Value | Behavior |
|---|---|
| `"legacy"` (default) | Hex-string colors (`"#4085F2"`), bare-number dimensions. Byte-identical to prior releases — maximum compatibility with Style Dictionary v4 and Tokens Studio. |
| `"2025"` | DTCG 2025.10 object forms: colors as `{ colorSpace: "srgb", components, alpha, hex }` (built from Figma's full-precision floats, not re-derived from quantized hex) and dimensions as `{ value, unit: "px" }`. For Style Dictionary v5+ and other 2025.10-aware toolchains. |

Import accepts **both** dialects unconditionally — no flag needed on `figma_import_tokens`, and mixed-dialect token files diff correctly (object colors compare equal to their hex equivalents, `{ value: 16, unit: "px" }` equals `16`).

**Write safety:** Export *replaces* each target file's contents with the current Figma state — it does not merge token-by-token. Under the default `strategy: "merge"` the tool refuses to write, leaving the file untouched, when overwriting an existing DTCG file would delete tokens it doesn't manage: tokens you added by hand, or tokens from collections that aren't part of this export. It also refuses when a requested `collectionIds` entry isn't found in the file it read, or when the export comes back empty — both usually mean a different file is active in Figma than you intended. Variables deleted in Figma are removed from the file as normal. Use `strategy: "dry-run"` to preview, and `strategy: "replace"` to overwrite unconditionally.

**Wrong-file protection:** the Desktop Bridge reads variables from whichever file is *active* in Figma Desktop. To stop an export from the wrong file replacing your tokens, each generated file records the Figma file it came from — a `Source: Figma file <key>` line under the `Generated by figma-console-mcp` header in CSS / SCSS / TypeScript / Tailwind outputs, and `figmaFileKey` in a DTCG file's root `$extensions`. Under the default strategy, an export that read from a *different* Figma file than the one recorded in the target refuses to write. A multi-format run is all-or-nothing: if any file is refused, none are written.

Two limits worth knowing: protection starts once a file has been exported by v1.40.2 or later (older files carry no record, so the first export after upgrading proceeds and adds one), and the plain-JSON formats (`json-flat`, `json-nested`, `style-dictionary-v3`, `tokens-studio`) have nowhere to carry a record when exported on their own. It also depends on the Desktop Bridge plugin reporting the file key (the bundled manifest enables this): if a target records its source but the plugin can't say which file it read, the export refuses rather than guess. **For the strongest guarantee, pin `figmaFile` in `tokens.config.json`** — the export is then routed to that specific file and fails if it isn't open, regardless of which tab is focused.

**Check the source:** every response includes `source: { fileName, fileKey }` — the Figma file the variables were actually read from.

**Round-trip safety:** Every exported token carries its Figma `variableId` and `collectionId` in DTCG `$extensions["figma-console-mcp"]`. Renames on either side don't create duplicates — the ID is the primary match key. Also stamps `lastSyncedValue` (per-mode snapshot) and `lastSyncedAt` so two-sided conflicts can be detected on import, plus variable `scopes` (omitted when default) and per-platform `codeSyntax` so metadata survives the round-trip.

**Colors at an opacity:** a color variable set to another color with an opacity ("grey/900 at 50%") exports with its link to the primitive where the format can express it: `color-mix(in srgb, var(--grey-900) 50%, transparent)` in CSS and Tailwind v4, `rgba($grey-900, 0.5)` in SCSS, the primitive reference plus an `alpha` modifier in Tokens Studio. Other formats get the resolved color. In DTCG, `$value` is the resolved color and `$extensions["figma-console-mcp"].composedColor` records each mode's `{ color, opacity }` (opacity is a percent, as in Figma); `figma_import_tokens` writes that composition back. Edit `composedColor` to change the link or opacity; editing only `$value` imports a plain color instead.

**Cloud Mode:** Omit `configPath` and `outputPath`. The tool returns token content inline in the response; have your AI client write the files via its own Edit/Write tools. File I/O (autodiscovery, automatic writes) is Local Mode only.

**Variables from other libraries:** when your variables alias variables from another library (a theme on top of a primitives library), the export reads those library variables through the Desktop Bridge so the references resolve: the ones your variables reference, and the ones those alias in turn (up to 10,000). It's read-only; nothing is imported or added to the file. Without the Desktop Bridge, or if the read fails, the export falls back to the `libraryTokens: "skip"` behavior below and says so in `warnings`.

- **DTCG** includes the library collections as their own sets, flagged in the set's `$extensions["figma-console-mcp"].library` (with the library collection's key), and references point into them. Every export regenerates the library sets; a token added to one by hand is protected like any other hand-added token (the export refuses to overwrite it), including when this export doesn't read the libraries (`libraryTokens: "skip"`, or a failed read). Each library set's name carries a short tag from its collection key (`palette/light (a1b2c3)`, referenced as `{palette-light-a1b2c3.blue.500}`), so a token's name is the same on every export, whichever other collections were read (the tag is the key's first 6 characters, longer when those have no digit or when two libraries' collections share both a name and those characters); if a local collection already has that name, the tag gets longer.
- **DTCG split by mode or by collection** keeps opaque `{__library:VariableID:...}` references instead, so each file stands on its own (a theme file imported alone, or a per-mode file that can't hold a library's own modes). That holds with `resolveAliases` too, since DTCG keeps every alias as a reference. Split DTCG doesn't need the library read, so it's skipped.
- **Every other format** writes the referenced value per mode instead of skipping the token (single-file Style Dictionary, which writes one mode per token, writes that mode's), and doesn't emit the library tokens themselves. In each library collection the value comes from the mode with the same name as the mode it's reached from (the token's own, or the previous collection's along a chain of aliases), ignoring case, or else the collection's first mode. A collection the chain has already been through keeps the mode it was read in, so a chain that leaves a collection and comes back returns in the mode it left in. Matching mode names is a convention (a theme's Dark reads a palette's Dark): in Figma, a layer that sets a mode for the library collection, or the collection's default where none is set, decides what's shown, which a token file can't express. A value that still can't be resolved (a library variable Figma can't return, a color whose opacity can't be read, or any library reference with `libraryTokens: "skip"`) is skipped with a comment (as is an alias to a deleted variable), and so is every token whose alias chain leads to it, so no output references a token skipped this way. A color with opacity whose part can't be resolved is written as the color Figma resolved for it, where Figma could. `warnings` counts the skipped values per format.
- **`figma_import_tokens`** never creates or changes library collections or variables, and compares references into them by the library variable they point at. Re-importing an unchanged DTCG export plans no changes, whichever way it was written (this version, `splitByMode`, `collectionIds`, `libraryTokens: "skip"`, or an earlier release). Alias writes into a library use the library variable's own ID. Replacing a reference with a value in a DTCG file is applied as written. Tokens added inside a file's library sets, or whose value differs from the value recorded at export (`lastSyncedValue`), are listed in `warnings` and not imported; change them in their own library file. An edit that also changes the recorded value isn't detected, but it's still never applied. When a reference points into a library set the file doesn't hold (a set name ending in a key tag, like `palette-light-a1b2c3`, as in a split file imported alone), import reads the library to map it. Other references that match nothing don't trigger the read, unless their set name happens to end in a tag-like word: 6, 12 or more hexadecimal characters including a digit, optionally followed by `-<number>` (such as `-2024ab`).
- With a `modes` filter, a collection's own values are read only for the exported modes. A variable reached through an alias is followed in every mode, since an alias can resolve through another mode (the target's default, when it has no value in the same-named mode).
- Pass `libraryTokens: "skip"` for the previous behavior: DTCG keeps an opaque `{__library:VariableID:...}` reference and other formats skip those tokens with a comment, along with the tokens that alias them.

---

### `figma_import_tokens`

Push code-side token edits back to Figma. Parses any supported source format, diffs against current Figma state, and applies only the deltas via the Plugin API.

**Usage (zero-arg with `tokens.config.json`):**

```
figma_import_tokens()
```

**Usage (inline payload):**

```javascript
figma_import_tokens({
  format: "dtcg",
  payload: "{ \"color\": { \"primary\": { \"$type\": \"color\", \"$value\": \"#FF00AA\" } } }",
  strategy: "dry-run"   // preview first
})
```

**Strategies:**

| Strategy | Behavior |
|---|---|
| `merge` | Default. Apply only changed values. Preserve Figma-only and code-only tokens unless the conflict-resolution rule says otherwise. |
| `replace` | Wipe and rewrite. Destructive — requires explicit `replace`, never the default. |
| `dry-run` | Compute the diff plan, return it, do not mutate Figma. |

**Match priority** (how a code-side token gets paired to a Figma variable):

1. **Figma variable ID** stored in `$extensions["figma-console-mcp"].variableId`. Survives renames.
2. **Token path** (e.g. `color.primary`). Used when metadata is absent (first sync, hand-authored DTCG).
3. **Value fingerprint.** Used to detect no-op writes — same hash means no API call.

**Conflict handling:** When both Figma and code changed the same token since the last sync, `onConflict: "ask"` (default) surfaces the conflict and writes nothing. Use `"figma-wins"` / `"code-wins"` to auto-resolve, or `"skip"` to leave conflicts alone and proceed with the rest.

**What the apply phase does:**

- ✅ `toUpdate` (value changes on existing variables): applied via the plugin bridge (`figma.variables.setValueForMode`). Multi-mode supported. Renames matched by round-trip variable ID apply as name changes on the existing variable — a token-path rename never becomes a create+delete pair. `scopes` and `codeSyntax` metadata changes apply too (a code-side absent field means "no opinion" and never resets Figma metadata).
- ✅ `toCreate` (new variables and collections): missing collections are created with their full mode lists; missing variables are created with inferred or round-trip-recorded types, values set across all modes in dependency order — literal values first, alias values in a second pass so their targets exist. Motion tokens are created and updated as TIMING (DTCG `duration`) and EASING (DTCG `cubicBezier`) variables. Springs and holds, which cubicBezier can't express, round-trip exactly through `$extensions["figma-console-mcp"].spring`.
- ✅ Alias updates (code-side `{color.primary}` references): written as real `{ type: "VARIABLE_ALIAS", id }` values. Resolver priority: just-created variable → live Figma snapshot → pending in this batch → recorded `$extensions` variable ID. Unresolvable references are skipped with a warning.
- ✅ `toDelete` (Figma-only variables): applied **only** under `strategy: "replace"`, and announced loudly in the response. The default `merge` strategy reports them without deleting.

Partial-success semantics throughout — per-variable errors don't fail the batch; results are returned in `applyResult.errors[]`.

**Cloud Mode:** Pass tokens inline via `payload` (single file) or `files` (multi-file). Omit `configPath`. The apply phase works in Cloud Mode because it routes through the paired Desktop Bridge plugin via the Cloud Plugin Relay — transport-agnostic.

---

## ✅ Design-System Adherence Tools

Generate with the design system, and never invent. These tools keep an agent to the components and tokens that exist, tell the person when something is missing, and give an independent grader evidence to judge from. The `generate-with-design-system`, `generate-code-with-design-system` and `grade-generation` skills (served by this server, see [Skills](#skills)) walk through the full workflow.

### `figma_resolve_components`

Run before building. Pass the UI a request needs in plain words; each item comes back as:

- **matched**: build with this component. A single component carries its `key` and `nodeId`; a component set carries `defaultVariant` (the key and nodeId to instantiate) and not its own key
- **possible**: something might fit; the agent checks the candidates and a person settles a real tie
- **gap**: the system has nothing for it

Matching is deterministic: component names, variant values, descriptions, and a table of UI synonyms (button/CTA, select/dropdown, modal/dialog, standfirst/dek, caption/text, keyboard shortcut/kbd…). Archived, deprecated and private (`_`, `.`) components are never offered.

A need is read as *what it's for* + *what it is*. In `"invite button"`, `"product name heading"` or `"storage progress bar"`, only the words that name a kind of UI (a synonym-table word or a word from the library's own component names) decide the match; the others describe content and don't count against it. `component.matchedOn` shows the words a match rests on, and `alsoConsider` names close alternatives (`"three-way toggle"` matches `Toggle` and lists `Toggle Group`). A second UI word that qualifies the kind (`"date input"`, `"icon button"`) keeps the item `possible`. Words after `with` (`"card with footer"`) are parts: check those with `parts`.

Two wider readings are only ever offered as `possible`, marked with `via`: `text-content` for text that has no component of its own in most systems (a statistic, a quote, a price, a product name) lists the library's text components, and `broader-concept` lists a general component for a missing specific one (a text input for a search field). When the client supports elicitation, the **person** is asked how to handle every possible match and gap (use a candidate, add a labeled `GAP: …` placeholder, or stop). Otherwise each item's `action` says what the agent does.

```javascript
figma_resolve_components({
  needs: ["primary button", "date picker", "user avatar", "pricing card"],
  libraryFileKeys: ["abc123"]   // optional: published libraries (REST, needs FIGMA_ACCESS_TOKEN)
})
```

Each item carries an `action`:

| action | Meaning |
|---|---|
| `build-with-component` | Matched: build with `component`. |
| `build-with-candidate` | A wider reading (`via`): no component is named for the need, so build with the listed candidate that fits and say which. |
| `ask-user` | An unclear match or a real tie. The result's `ai_instruction` says to check the candidates, use one that clearly fits, and otherwise ask. `fallbackNote` is the gap note to place when nobody can be asked. |
| `placeholder` | A gap (or an unclear match with `onUnclear: "placeholder"`): place the `GAP: …` note. |
| `skip` | The person said to leave it out. |

With `parts`, each part of a matched component comes back `present`, `unverified` (it may fit a slot, named in `foundIn`, or the component could not be read in full) or `missing`. A missing part gets a `GAP: … — part` note in `missingParts`, unless the system has a component for the part, by the test `figma_audit_adherence` applies to a gap note (a match by name, synonyms included): `"links"` on a navigation bar comes back with `separateComponent` (Link, with the key and node id to instantiate) and no note, and so does `"photo"` where the system has an Image. When the matched component has none of the parts, the `alsoConsider` components are checked as well and `alsoConsiderHas` says which of them has which parts. `summary.partGaps` counts the part notes (`summary.gaps` counts whole needs), `gapNotes` lists every note to place (the placeholders, then the missing parts), and `partsNotChecked` lists any `parts` entry that was not checked, with the reason: parts are checked on a matched component only.

### `figma_audit_adherence`

Run after building. A deterministic audit of a frame (or the selected node):

| Finding | Severity |
|---|---|
| Hand-built layer named like a system component (`imitates-component`) | error |
| New component created inside the composition (`new-component`) | error |
| Instance of a component outside the allowed libraries (`off-system-component`, with `libraryFileKeys`) | error |
| Hand-drawn vector (`hand-drawn-vector`) | warning |
| Frame named with a UI word the system has a component for, holding no instance of it (`looks-hand-built`) | warning |
| Frame named with a UI word the system has no component for (`looks-hand-built`, matched by name only) | info |
| Color, spacing, radius, typography or effect not bound to a variable or style | warning |
| A layer inside an instance restyled away from its component (`style-override`) | info |

It returns `componentCoverage`, `tokenCoverage`, a 0–100 `score`, the components used (local or library), declared `GAP: …` placeholders, and `pass` (no errors, score ≥ `minScore`, default 90). It runs through the Desktop Bridge's code execution, so no plugin update is needed.

**`componentsUsed`** has one entry per component. `count` is the instances placed in the frame; `swappedIn` is those put inside another instance, by swapping a nested instance (an Avatar in a List Item's slot frame) or by adding to a native slot. They are checked against `libraryFileKeys` and are not counted as instances in `componentCoverage`; a frame named after a component ("Avatar list") counts them as holding it, so it is not reported as hand-built. `nodeIds` lists up to five, and `moreNodeIds` says how many more there are. Layout (wrapping, overlap, clipping) is not checked: look at a screenshot.

**`looks-hand-built`** is a guess from the layer name (`matchedBy: "name"`). It's a warning, and counts against `componentCoverage`, only when the library really has that component (`component` names it) and the frame holds no instance of it: a "Card grid" of real Card instances is left alone. When the library has no such component (a "Sidebar" frame in a system with no sidebar) it's an info note that says so and doesn't affect the score.

**`style-override`** names each restyled layer in `layers` (`name`, `path` inside the instance, and `changes` such as `fill: color/text/default → color/text/danger`). A layer only counts when its styling differs from its definition: the same layer in the instance's main component or, after a nested instance was swapped, the layer's own component and each enclosing component's version of it. So setting a nested instance to another variant, or swapping an icon that keeps the colour its parent component gives it, is not reported. Variable and style bindings are compared, not resolved values, so a theme mode on an ancestor makes no difference. Overrides that can't be compared with a definition are counted in `stats.styleOverridesUnverified`.

```javascript
figma_audit_adherence({ nodeId: "12:345", minScore: 90 })
```

### `figma_audit_code_adherence`

The code-side twin. A static check of generated code (React, Vue, Svelte, HTML, CSS):

- **errors**: re-implementing a component the system has (`reimplements-component`; wrappers that render the system component are fine), and referencing a token that doesn't exist (`unknown-token`, when `tokensPath` or `tokens` is given)
- **warnings**: raw `<button>`, `<input>`, `<select>`, `<textarea>`, `<dialog>` or `<table>` where the system has a component; hardcoded colors and spacing/radius/type lengths; Tailwind arbitrary values like `bg-[#fff]` or `p-[13px]`
- **info**: inline styles

```javascript
figma_audit_code_adherence({
  files: ["src/pages/Checkout.tsx"],
  designSystem: {
    packages: ["@/components/ui"],      // imports that are the design system
    componentsDir: "src/components/ui", // learn component names from file names (Local Mode)
    tokensPath: "src/index.css"         // CSS custom properties or DTCG JSON
  }
})
```

Every finding has a `file:line`. Pass `sources` (`{ path, content }`) instead of `files` in Cloud Mode.

### `figma_bind_tokens`

Binds a node's spacing, radius, size, stroke, opacity and typography to existing variables, and applies text or effect styles, by name or id. Shorthands: `padding`, `paddingX`, `paddingY`, `gap`, `cornerRadius`.

```javascript
figma_bind_tokens({
  nodeId: "12:345",
  bindings: { padding: "space/md", gap: "space/sm", cornerRadius: "radius/lg" },
  textStyle: "Body/Medium"   // text nodes
})
```

It never creates a variable or style. An unknown or ambiguous name fails for that field and lists the closest real names, so a missing token gets reported instead of replaced with a raw value. For colors, use `figma_set_fills` / `figma_set_strokes` with a variable.

### `figma_check_library_parity`

Library-level parity between a Figma component library and its code counterpart. Components are paired by exact name, then by the same words (ignoring case, punctuation and folders), then by the same UI concept, but only when that concept is unambiguous on both sides. It lists the pairs, the components only in Figma, and the components only in code. Archived, deprecated and private Figma components are reported separately.

```javascript
figma_check_library_parity({
  componentsDir: "libs/ui/components",   // file-per-component or folder-per-component (Local Mode)
  libraryFileKeys: ["abc123"]            // optional: published libraries; default is the active file
})
```

**Property-level parity.** Pass the code library's Custom Elements Manifest (`custom-elements.json`) and each pair is also compared prop by prop. React wrappers built with `@lit/react` share the same props, so one manifest covers both.

```javascript
figma_check_library_parity({
  manifestPath: "libs/ui/custom-elements.json",
  componentsDir: "libs/ui/components",
  classPrefixes: ["AL"]          // ALButton → Button
})
```

Mapping rules, in order (each mapping says which rule made it):
- **State axes**: Hover/Focus/Active need no prop; other states (Disabled, Error…) must map to a boolean (`isDisabled`, `isError`).
- **Same name**: `Variant` ↔ `variant`, values compared. Figma's `Default` is the value code expresses by omitting the prop.
- **Same values, different name**: `Orientation: Row/Column` ↔ `direction: 'row' | 'column'`; one Figma value may be the code's omitted default (`Horizontal` ↔ no `variant`).
- **Slot toggles**: `Footer: Yes/No` ↔ a `footer` slot.
- **Boolean flags**: `Shape: Default/Pill` ↔ `isPill`; `Shape: Label/Dot` ↔ `isDot`; `Label: Hidden` ↔ `hideLabel`.
- **Content properties**: `Show Text` ↔ `hideText`, `Slot Before` ↔ a `before` slot, `Show Helper` ↔ `fieldNote`.

It reports Figma values and properties with no code counterpart, appearance-affecting code props with no Figma counterpart (non-visual ones like `href` or `aria-*` are ignored), and the components that are fully in sync. Property definitions are read from the open file through the Desktop Bridge.

Then run `figma_check_design_parity` on a pair to compare visual specs (colors, spacing, typography) against code. The tool reports differences and decides nothing. Treat one-sided components and props as gaps to raise with the team.

### Skills

The server ships skills (Claude Code shows them as `/figma-console:<name>`; restart Claude Code after an update to pick up changes):

| Skill | Use it to |
|---|---|
| `generate-with-design-system` | Build a screen or section in Figma from the system, stopping on gaps |
| `generate-code-with-design-system` | The same for code |
| `grade-generation` | Have an independent grader subagent check a generation and return PASS/FAIL with evidence |
| `design-code-parity` | Keep a Figma library and its code library in line |
| `code-connect` | Set up, generate, audit, preview and publish Code Connect from the repo's real components, and use the map before writing code from a design |
| `design-tokens-sync` | Export and import tokens between Figma and code |
| `accessibility-review` | Review designs and code against WCAG |
| `troubleshoot-connection` | Fix connection, routing, token and timeout problems |
| `import-web-page` | Bring a web page or localhost app into Figma: dry run, narrow with selectors, import, check with a screenshot, report token gaps |

Skills over MCP needs a client that supports the extension (Claude Code v2.1.331 or later).

---

## 🧬 Design System Extraction Tools

> **⚠️ Local Mode only**: These tools read a production codebase and write a design-system package to your local filesystem — something the cloud deployment cannot do. They are registered only in Local Mode (NPX / Local Git) and never appear in Cloud or Remote Mode tool lists.

Turn a production codebase into a design system. The tools run in order:

1. **`figma_ds_analyze`** — scan the app(s): component inventory, classification, architecture picture
2. **`figma_ds_extract_tokens`** — mine the styling into DTCG tokens
3. **`figma_ds_scaffold`** — generate the design-system package, then run `npm create storybook@latest` inside it
4. **`figma_ds_setup_storybook`** — wire the fresh workshop to the extracted system
5. Per component: **`figma_ds_extract_component`** → port it → record with **`figma_ds_status`**
6. **`figma_ds_verify`** — deterministic fidelity evals before handoff or pushing tokens to Figma

For design-led organizations, the extracted `tokens/tokens.json` imports straight into Figma variables with `figma_import_tokens` (top-level groups become collections) — a full code → design system → Figma round-trip.

All manifests persist under `<outDir>/.extraction/`, so a long engagement survives session boundaries.

### `figma_ds_analyze`

Analyze one or more production app codebases as the first step of extraction. Detects framework (React/Next/Angular/Web Components), styling methods (Tailwind v3/v4, CSS Modules, SCSS, Emotion, styled-components), and vendor component layers (shadcn/ui, Radix, MUI, Chakra, etc.); builds a component inventory with per-component classification (vendored / wrapped / pure-vendor / bespoke), prop contracts, real usage counts (porting rank), observed prop values (variant inference), and duplicate detection. Iconography and typography rules are captured for the scaffold's showcase pages.

It also classifies the **architecture** — the difference between a UI kit and a design system. An app ships `FollowButton`, `ModerationMenu`, `NodeCard` (components named after usage); a design system ships `Button`, `Menu`, `Card`. The analyzer assigns atomic levels, detects specializations (`FollowButton` → `Button`), and derives `missingPrimitives`: the generic components the specializations imply but that don't exist in the codebase — your design-system build list.

**When to Use:**
- Starting a design-system engagement from an existing product codebase
- Deciding what to build: which components are worth porting, which are vendor pass-throughs, which usage-named components should collapse into generic primitives
- Finding the shared design language across several apps (pass multiple targets — inventories merge and cross-app duplicates are flagged)

**Usage:**
```javascript
figma_ds_analyze({
  targets: ["/absolute/path/to/app"],          // multiple targets = cross-app extraction
  outDir: "/absolute/path/to/design-system",   // optional; default: <first target>/design-system
  exclude: ["legacy/"],                        // optional substring filters
  maxFiles: 5000
})
```

**Parameters:**
- `targets` (required): App root directories. **Absolute paths strongly recommended** — the MCP server's working directory is not your project.
- `outDir` (optional): Where the design-system package will be generated; manifests persist under `<outDir>/.extraction/`. Default: `<first target>/design-system`.
- `include` / `exclude` (optional): Substring filters on relative paths (`node_modules`, `dist`, `.next`, etc. are always skipped).
- `maxFiles` (optional): Hard cap on files scanned per target (default 5000).

**Returns:** A compressed summary — per-target detection results, inventory counts by classification, top components by usage, duplicate groups, and the architecture summary (specializations + missing primitives) — plus the path to the full manifest at `<outDir>/.extraction/analysis.json`. Read slices of the manifest for detail.

---

### `figma_ds_extract_tokens`

Extract design tokens from the analyzed codebase into canonical DTCG JSON (plus optional CSS variables / Tailwind / SCSS / TypeScript projections via the same formatter engine as `figma_export_tokens`).

Mining runs in two confidence tiers:

1. **Declared** styling intent — `:root` and `@theme` custom properties (light + dark blocks across framework conventions: `.dark`, `[data-theme=…]`, `[data-mode=…]`, `prefers-color-scheme` → multi-mode tokens), SCSS variables, `tailwind.config` theme values, shadcn HSL triples. These keep their names and always become tokens.
2. **Inferred** — recurring raw values (hex colors, spacing/radius/font sizes) promoted above a frequency threshold; everything below the threshold is listed in the report for human review instead of silently dropped. Tailwind utility classes used in markup are frequency-mined and valued from the app's **own installed theme**, so the values are version-accurate rather than from a hardcoded palette.

Every token carries provenance — source `file:line`, confidence tier, frequency — in `$extensions`. Names stay structural as mined (`color/blue/500`); do a semantic-naming review pass with the user afterwards (role names layer on as aliases).

**Usage:**
```javascript
figma_ds_extract_tokens({
  outDir: "/absolute/path/to/design-system",  // same outDir as figma_ds_analyze
  formats: ["dtcg", "css-vars", "tailwind-v4"],  // match the app's styling method
  minFrequency: 4,      // promotion threshold for undeclared raw values
  write: true           // false = dry run, returns the DTCG document inline
})
```

**Parameters:**
- `outDir` (optional): The outDir used in `figma_ds_analyze` (reads `.extraction/analysis.json` from it). Pass explicitly when in doubt.
- `targets` (optional): Override — scan these app roots instead of the analysis manifest's targets (rarely needed).
- `formats` (optional, default `["dtcg", "css-vars"]`): Token file formats to write under `<outDir>/tokens/`. `dtcg` (canonical) is always written; the full format list matches `figma_export_tokens`.
- `dtcgDialect` (optional, default `"legacy"`): `"legacy"` hex-string colors (max compatibility) or `"2025"` DTCG 2025.10 object colors/dimensions.
- `minFrequency` (optional, default 4): How often a raw value must recur to be promoted to a token.
- `write` (optional, default `true`): Write files, or return the document inline (dry run).

**Returns:** Token counts by tier and type, set/mode structure, warnings, a below-threshold sample for review, and the list of files written. The DTCG output at `tokens/tokens.json` is directly importable via `figma_import_tokens` — top-level groups become Figma variable collections.

---

### `figma_ds_scaffold`

Generate the design-system package skeleton at `outDir` from a completed analysis + token extraction: `package.json` (app framework as peer deps), `src/components` layout, token files via the shared formatter engine, framework-neutral token/typography/iconography showcase MDX docs pages (the bird's-eye view of what was mined), and a README with the workflow.

Storybook itself is **not** installed by this tool — after scaffolding, run `npm create storybook@latest` inside `outDir`. The Storybook CLI auto-detects the framework and installs the current version, so the scaffold never bakes version-pinned Storybook templates that rot.

**Usage:**
```javascript
figma_ds_scaffold({
  outDir: "/absolute/path/to/design-system",
  packageName: "@acme/design-system",   // default: @extracted/design-system
  force: false                          // existing files are skipped unless true
})
```

**Parameters:**
- `outDir` (required): The outDir used in `figma_ds_analyze` / `figma_ds_extract_tokens`.
- `packageName` (optional): npm package name for the design system.
- `framework` (optional): Override the scaffold framework (default: first framework detected by the analysis). Note: Storybook has no `.astro` renderer — `astro` scaffolds a react-vite workshop whose stories mirror the component markup.
- `formats` / `dtcgDialect` (optional): Token formats to (re)generate under `tokens/`.
- `force` (optional, default `false`): Overwrite existing scaffold files (token files always refresh).

**Returns:** Files written/skipped and next steps. Additive by default — safe to re-run.

---

### `figma_ds_setup_storybook`

Wire a freshly-initialized Storybook workshop to the extracted design system — run **after** `npm create storybook@latest` inside `outDir`. A stock workshop knows nothing about the source app; each piece this generates corresponds to a real render-fidelity failure found in live extraction runs:

- **`.storybook/preview.css`** — Tailwind entry importing the extracted tokens plus the **source app's** `@theme` utility mapping, custom `@utility` definitions, `@layer base`, and `@font-face` rules mined from its stylesheets, with a dark variant covering both `.dark` and `[data-theme]` conventions
- **Font copying** — self-hosted font files copied into `staticDirs`, with runtime-var fallbacks
- **`main.js` patch** — Tailwind vite plugin + automatic JSX runtime (without it, stories throw `React is not defined`)
- **`preview.jsx` patch** — preview.css import + a theme toolbar/decorator that sets both the class and `data-theme` conventions, using the extracted mode names

**Usage:**
```javascript
figma_ds_setup_storybook({
  outDir: "/absolute/path/to/design-system"   // must contain a fresh .storybook/
})
```

**Parameters:**
- `outDir` (required): The design-system package dir (same outDir as `figma_ds_analyze`) containing the freshly-initialized `.storybook/`.

**Returns:** What was generated/patched, plus any manual steps for things it couldn't patch safely. Idempotent — safe to re-run. Restart the Storybook dev server afterwards; `@import`ed CSS changes are not always hot-reloaded.

---

### `figma_ds_extract_component`

Deep-extract **one** component from the inventory for porting into the design system: source (capped at 64KB), local import closure (relative imports to follow), prop contract, observed call-site variants, vendor classification, style touchpoints (classNames, CSS-module imports, custom properties referenced), and a ready-to-adapt CSF3 story scaffold with variant stories inferred from real usage.

The agent then ports the component into `<outDir>/src/components/<Name>/` and records progress with `figma_ds_status`.

**Usage:**
```javascript
figma_ds_extract_component({
  outDir: "/absolute/path/to/design-system",
  component: "Button"    // name from the inventory (see figma_ds_analyze topByUsage)
})
```

**Parameters:**
- `outDir` (required): The outDir used in `figma_ds_analyze`.
- `component` (required): Component name from the inventory. Near-miss names come back as suggestions.

**Returns:** The porting manifest plus a `portingChecklist` (decouple app-specific imports, replace hardcoded values with tokens, adapt the story scaffold, verify visually, record status). Pure-vendor components return guidance instead of source — theme them via tokens and document approved usage, or wrap them in the design system if customization is needed.

---

### `figma_ds_verify`

Run the deterministic fidelity evals on an extracted design-system package — the governance gate before handing off or pushing tokens to Figma. Each check encodes a failure class found in real extraction runs:

| Check | Catches |
|---|---|
| DTCG parse + alias integrity | `tokens.json` that won't import, dangling `{alias}` references |
| Quoted-CSS-expression scan | Quoted functional expressions (`"cubic-bezier(...)"`) in generated token files — they silently kill transitions |
| Workshop `var()` resolution | `var(--x)` consumed in component/preview CSS with no definition anywhere in the workshop |
| Structure | Component directories missing a stories file or index barrel |
| Porting coverage | Portable inventory components with no recorded porting status |

Also reports **Figma round-trip readiness** with the exact `figma_import_tokens` call for design-led orgs (ask the user: code-led or design-led?).

**Usage:**
```javascript
figma_ds_verify({ outDir: "/absolute/path/to/design-system" })
```

**Parameters:**
- `outDir` (required): The design-system package dir.

**Returns:** `{ passed, checks: [{ name, status: pass|fail|warn|skip, details }], figmaRoundTrip: { ready, how } }`.

---

### `figma_ds_status`

Read or update porting progress, persisted in `<outDir>/.extraction/status.json` so long engagements survive session boundaries.

**Usage:**
```javascript
// Read progress
figma_ds_status({ outDir: "/absolute/path/to/design-system" })

// Record a component's status
figma_ds_status({
  outDir: "/absolute/path/to/design-system",
  update: {
    component: "Button",
    status: "ported",              // pending | in-progress | ported | skipped
    notes: "Merged FollowButton + SubscribeButton into variants",
    storyFile: "src/components/Button/Button.stories.jsx"
  }
})
```

**Parameters:**
- `outDir` (required): The outDir used in `figma_ds_analyze`.
- `update` (optional): `{ component, status, notes?, storyFile? }`. Omit to just read progress.

**Returns:** Status counts, the next components remaining, and the manifest path.

---

## 🎨 Design System Tools

> **⚠️ All Design System tools require `FIGMA_ACCESS_TOKEN`** configured in your MCP client.
>
> See the [Setup Guide](/setup) for setup instructions.

### `figma_get_variables`

Extract design tokens/variables from a Figma file. Supports both main files and branches.

**Usage:**
```javascript
figma_get_variables({
  fileUrl: 'https://figma.com/design/abc123',
  includePublished: true,                        // Include published library variables
  enrich: true,                                  // Add CSS/Tailwind exports
  export_formats: ['css', 'tailwind', 'sass'],   // Export formats
  include_usage: true,                           // Show where variables are used
  include_dependencies: true                     // Show variable dependencies
})
```

**Branch Support:**

The tool automatically detects and handles Figma branch URLs in both formats:

```javascript
// Path-based branch URL
figma_get_variables({
  fileUrl: 'https://figma.com/design/abc123/branch/xyz789/My-File'
})

// Query-based branch URL
figma_get_variables({
  fileUrl: 'https://figma.com/design/abc123/My-File?branch-id=xyz789'
})
```

**Auto-Detection:** If you've navigated to a file using `figma_navigate`, you can omit `fileUrl` entirely:

```javascript
// First navigate to the branch
figma_navigate({ url: 'https://figma.com/design/abc123/branch/xyz789/My-File' })

// Then get variables from the current file
figma_get_variables({ refreshCache: true })
```

**Parameters:**
- `fileUrl` (optional): Figma file URL - supports main files and branches (uses current if navigated)
- `includePublished` (optional): Include published variables (default: true)
- `enrich` (optional): Add exports and usage analysis (default: false)
- `export_formats` (optional): Code formats to generate
- `include_usage` (optional): Include usage in styles/components
- `include_dependencies` (optional): Include dependency graph
- `refreshCache` (optional): Skip the five-minute cache and read the file again. Without it a read that misses the cache is live too; if the live read fails, the answer is the snapshot the plugin took when it opened and `data.warnings` says so. With it, a failed live read is an error
- `format` (optional): `summary` (default: counts and names), `filtered` (with `collection`, `namePattern` and `mode`; paged, 50 a page) or `full`. A filter implies `filtered`
- `collection`, `namePattern`, `mode` (optional): narrow a filtered read. `mode` is a mode name or id, matched in each variable's own collection
- `verbosity` (optional): `inventory` (id, name, collection), `summary` (adds the type), `standard` (adds the values by mode id, description and scopes) or `full`
- `resolveAliases` (optional): add `resolvedValuesByMode`, the final value under each mode name with aliases followed. At `inventory` and `summary` verbosity an entry is the bare value (`{ "Light": "#FFFFFF", "Dark": "#444444" }`); at `standard` and `full` it is `{ value, aliasTo }`, where `aliasTo` names the variable the value comes from (`Collection/name` when that name is used in more than one collection). With `mode`, only that mode is listed
- `page`, `pageSize` (optional): paging for filtered reads

**Returns:**
- Variable collections. In a filtered read each collection states its modes once; the variables do not repeat them
- Variables with modes and values
- Summary statistics
- Export code (if `enrich: true`)
- Usage information (if `include_usage: true`)
- Branch info (when using branch URL): `fileKey`, `branchId`, `isBranch`

**Note:** Figma Variables API requires Enterprise plan. If unavailable, the tool automatically falls back to Styles API or console-based extraction.

---

### `figma_get_styles`

Get all styles (color, text, effects) from a Figma file.

**Usage:**
```javascript
figma_get_styles({
  fileUrl: 'https://figma.com/design/abc123',
  enrich: true,                                  // Add code exports
  export_formats: ['css', 'tailwind'],           // Export formats
  include_usage: true,                           // Show component usage
  include_exports: true                          // Include code examples
})
```

**Parameters:**
- `fileUrl` (optional): Figma file URL
- `enrich` (optional): Add exports and usage (default: false)
- `export_formats` (optional): Code formats to generate
- `include_usage` (optional): Show where styles are used
- `include_exports` (optional): Include code examples

**Returns:**
- All styles (color, text, effect, grid)
- Style metadata and properties
- Export code (if `enrich: true`)
- Usage information (if requested)

---

### `figma_get_component`

Get component data in two export formats: metadata (default) or reconstruction specification.

**Usage:**
```javascript
// Metadata format (default) - for documentation and style guides
figma_get_component({
  fileUrl: 'https://figma.com/design/abc123',
  nodeId: '123:456',
  format: 'metadata',  // or omit for default
  enrich: true         // Add token coverage analysis
})

// Reconstruction format - for programmatic component creation
figma_get_component({
  fileUrl: 'https://figma.com/design/abc123',
  nodeId: '123:456',
  format: 'reconstruction'  // Compatible with Figma Component Reconstructor plugin
})
```

**Parameters:**
- `fileUrl` (optional): Figma file URL
- `nodeId` (required): Component node ID (e.g., '123:456')
- `format` (optional): Export format - `'metadata'` (default) or `'reconstruction'`
- `enrich` (optional): Add quality metrics (default: false, only for metadata format)

**Export Formats:**

**Metadata Format** (default):
- Component metadata and documentation
- Properties and variants
- Bounds and layout info
- Token coverage (if `enrich: true`)
- Use for: Documentation, style guides, design system references

**Reconstruction Format**:
- Complete node tree specification
- All visual properties (fills, strokes, effects)
- Layout properties (auto-layout, padding, spacing)
- Text properties with font information
- Color values in 0-1 normalized RGB format
- Validation of spec against plugin requirements
- Use for: Programmatic component creation, version control, component migration
- Compatible with: Figma Component Reconstructor plugin

---

### `figma_get_component_for_development`

Get component data optimized for UI implementation, with visual reference.

**Usage:**
```javascript
figma_get_component_for_development({
  fileUrl: 'https://figma.com/design/abc123',
  nodeId: '695:313',
  includeImage: true   // Include rendered image (default: true)
})
```

**Parameters:**
- `fileUrl` (optional): Figma file URL
- `nodeId` (required): Component node ID
- `includeImage` (optional): Include rendered image (default: true)

**Returns:**
- Component image (rendered at 2x scale)
- Filtered component data with:
  - Layout properties (auto-layout, padding, spacing)
  - Visual properties (fills, strokes, effects)
  - Typography
  - Component properties and variants
  - Bounds and positioning

**Excludes:** Plugin data, document metadata (optimized for UI implementation)

---

### `figma_get_component_for_development_deep`

Get a component's full layer tree through the Desktop Bridge, at any depth: visual properties, resolved design-token names, instance references, prototype interactions and annotations at every level. Use it for complex components (data tables, nested menus, date pickers, compound form fields) where the REST-based `figma_get_component_for_development` stops at depth 4.

```javascript
figma_get_component_for_development_deep({
  nodeId: "695:313",
  depth: 10      // default: 10; 0 or a negative number means unlimited
})
```

Unlimited depth can return a large payload. Target a child node if it gets unwieldy.

Every visible `INSTANCE` node carries `mainComponent`: `{ id, name, key, isVariant }`, plus `componentSetName`, `componentSetId` and `componentSetKey` when the main component is a variant, and `remote: true` when it comes from a library. For a variant, `name` is the variant's own name (`"Tone=success, Presentation=text"`) and `componentSetName` is the component (`"Badge"`). `mainComponent: null` means the main component is missing or unavailable. Hidden layers are returned as stubs without it.

---

### `figma_analyze_component_set`

Analyze a component set for code generation: the variant axes and their values, CSS pseudo-class mappings for interaction states (hover → `:hover`, focus → `:focus-visible`, disabled → `:disabled`, error → `[aria-invalid]`), and each variant's differences from the default variant, including changes inside nested layers.

```javascript
figma_analyze_component_set({ nodeId: "214:274" })   // the COMPONENT_SET node, not a variant
```

---

### `figma_get_component_image`

Render a component as an image only.

**Usage:**
```javascript
figma_get_component_image({
  fileUrl: 'https://figma.com/design/abc123',
  nodeId: '695:313',
  scale: 2,              // Image scale (0.01-4, default: 2)
  format: 'png'          // 'png', 'jpg', 'svg', 'pdf'
})
```

**Parameters:**
- `fileUrl` (optional): Figma file URL
- `nodeId` (required): Node ID to render
- `scale` (optional): Scale factor (default: 2)
- `format` (optional): Image format (default: 'png')

**Returns:**
- Image URL (expires after 30 days)
- Image metadata

---

### `figma_get_file_data`

Get file structure with verbosity control.

**Usage:**
```javascript
figma_get_file_data({
  fileUrl: 'https://figma.com/design/abc123',
  depth: 2,                  // Levels of children (0-3, default: 1)
  verbosity: 'standard',     // 'summary', 'standard', 'full'
  nodeIds: ['123:456'],      // Specific nodes only (optional)
  enrich: true               // Add file statistics and health metrics
})
```

**Parameters:**
- `fileUrl` (optional): Figma file URL
- `depth` (optional): Depth of children tree (max: 3)
- `verbosity` (optional): Data detail level
  - `'summary'`: IDs, names, types only (~90% smaller)
  - `'standard'`: Essential properties (~50% smaller)
  - `'full'`: Everything
- `nodeIds` (optional): Retrieve specific nodes only
- `enrich` (optional): Add statistics and metrics

**Returns:**
- File metadata
- Document tree (filtered by verbosity)
- Component/style counts
- Statistics (if `enrich: true`)

---

### `figma_get_file_for_plugin`

Get file data optimized for plugin development.

**Usage:**
```javascript
figma_get_file_for_plugin({
  fileUrl: 'https://figma.com/design/abc123',
  depth: 3,                  // Higher depth allowed (max: 5)
  nodeIds: ['123:456']       // Specific nodes (optional)
})
```

**Parameters:**
- `fileUrl` (optional): Figma file URL
- `depth` (optional): Depth of children (max: 5, default: 2)
- `nodeIds` (optional): Specific nodes only

**Returns:**
- Filtered file data with:
  - IDs, names, types
  - Plugin data (pluginData, sharedPluginData)
  - Component relationships
  - Lightweight bounds
  - Structure for navigation

**Excludes:** Visual properties (fills, strokes, effects) - optimized for plugin work

---

## Tool Comparison

### When to Use Each Tool

**For Component Development:**
- `figma_get_component_for_development` - Best for implementing UI components (includes image + layout data)
- `figma_get_component_image` - Just need a visual reference
- `figma_get_component` - Need full component metadata

**For Assets Used in Code:**
- `figma_export_assets` - Files for your repo: PNG/JPG/SVG/PDF renders of up to 50 nodes, code-ready icon SVGs (`currentColor`), the icons inside a screen, and original image files, written to a folder
- `figma_capture_screenshot` / `figma_take_screenshot` - To look at a design, not to produce files (one node, sized for viewing)
- `figma_get_component_image` - A Figma-hosted link to one render (REST, last saved version)

**For Plugin Development:**
- `figma_get_file_for_plugin` - Optimized file structure for plugins
- `figma_get_console_logs` - Debug plugin code
- `figma_watch_console` - Monitor plugin execution

**For Design System Extraction:**
- `figma_get_variables` - Design tokens with code exports
- `figma_get_styles` - Traditional styles with code exports
- `figma_get_file_data` - Full file structure with verbosity control

**For Debugging:**
- `figma_get_console_logs` - Retrieve specific logs
- `figma_watch_console` - Live monitoring
- `figma_take_screenshot` - Visual debugging
- `figma_get_status` - Check connection health

---

---

## ✏️ Design Creation Tools

> **⚠️ Requires Desktop Bridge Plugin**: These tools require the Desktop Bridge plugin running in Figma. In Local Mode, the plugin connects via WebSocket. In Cloud Mode, pair first using `figma_pair_plugin` to connect through the cloud relay.

### `figma_execute`

**The Power Tool** - Execute any Figma Plugin API code to create designs, modify elements, or perform complex operations.

**When to Use:**
- Creating UI components (buttons, cards, modals, notifications)
- Building frames with auto-layout
- Adding text with specific fonts and styles
- Creating shapes (rectangles, ellipses, vectors)
- Applying effects, fills, and strokes
- Creating pages or organizing layers
- Any operation that requires the full Figma Plugin API

**Usage:**
```javascript
figma_execute({
  code: `
    // Create a button component
    const button = figma.createFrame();
    button.name = "Button";
    button.resize(120, 40);
    button.cornerRadius = 8;
    button.fills = [{ type: 'SOLID', color: { r: 0.23, g: 0.51, b: 0.96 } }];

    // Add auto-layout
    button.layoutMode = "HORIZONTAL";
    button.primaryAxisAlignItems = "CENTER";
    button.counterAxisAlignItems = "CENTER";

    // Add text
    await figma.loadFontAsync({ family: "Inter", style: "Medium" });
    const text = figma.createText();
    text.characters = "Click me";
    text.fontName = { family: "Inter", style: "Medium" };
    text.fills = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }];
    button.appendChild(text);

    // Position and select
    button.x = figma.viewport.center.x;
    button.y = figma.viewport.center.y;
    figma.currentPage.selection = [button];

    return { nodeId: button.id, name: button.name };
  `,
  timeout: 10000  // Optional: max execution time in ms (default: 5000)
})
```

**Parameters:**
- `code` (required): JavaScript code to execute. Has access to `figma` global object.
- `timeout` (optional): Execution timeout in ms (default: 5000, max: 300000)
- `fileKey` (optional, **Local Mode only**): Run against a specific connected file instead of the active one, without changing the active file or releasing target lock. Get connected fileKeys from `figma_list_open_files`. Cloud Mode pairs with a single plugin instance and rejects this parameter rather than silently running against the paired file.
- `parentId` (optional): The page, section or frame that new nodes belong in. See below.

**Where new nodes land.** The Plugin API creates every node (`figma.createFrame()`, `component.createInstance()`, `node.clone()`) on `figma.currentPage`, which is the page open in Figma, not necessarily the one you're working on. With `parentId`, every node the script leaves at the top level of the open page is moved into that parent when the script ends (also when it throws, so partial work is where you expect it). The open page is not switched, and nodes the script placed itself are left alone. The response lists what moved in `placement.moved`, and anything that couldn't be moved in `placement.notMoved`. Don't call `figma.setCurrentPageAsync()` in the same script, and avoid running two creating scripts against one file at the same moment: a node another script puts on the open page meanwhile would be moved too.

```javascript
figma_execute({
  parentId: "5001:8840",   // the target page, or a frame on it
  code: `
    const header = figma.createFrame();   // created on the open page…
    header.name = "Header";
    return { header: header.id };         // …and moved to 5001:8840 when the script ends
  `
})
```

**Returns:**
- Whatever the code returns (use `return` statement)
- Execution success/failure status
- `fileContext` — the file name and key **as reported by the plugin that ran the code**, so you can confirm it executed where you intended

**Best Practices:**
1. **Always use `await` for async operations** (loadFontAsync, getNodeByIdAsync)
2. **Return useful data** (node IDs, names) for follow-up operations
3. **Position elements** relative to viewport center for visibility
4. **Select created elements** so users can see them immediately
5. **Use try/catch** for error handling in complex operations

**Common Patterns:**

```javascript
// Create a page
const page = figma.createPage();
page.name = "My New Page";
await figma.setCurrentPageAsync(page);

// Find and modify existing node
const node = await figma.getNodeByIdAsync("123:456");
node.name = "New Name";

// Create component from frame
const component = figma.createComponent();
// ... add children

// Apply auto-layout
frame.layoutMode = "VERTICAL";
frame.itemSpacing = 8;
frame.paddingTop = 16;
frame.paddingBottom = 16;
frame.paddingLeft = 16;
frame.paddingRight = 16;
```

---

### `figma_execute_across_files`

**Local Mode only.** Run the same code in several connected files at once, concurrently. Built for cross-file work on a multi-file design system — auditing every file for the same problem, or applying the same fix to a set of them — instead of switching the active file and running `figma_execute` once per file.

Each file's code runs in that file's own plugin context, so one file's failure or timeout doesn't affect the others. Results come back as a per-file map.

**When to Use:**
- Checking the same thing across a library split over multiple files ("which files still use the old text styles?")
- Applying one mechanical fix across a known set of files
- Any read that you'd otherwise repeat file by file

**Usage:**
```javascript
// Preferred: name the files you mean.
figma_execute_across_files({
  fileKeys: ["abc123", "def456"],     // from figma_list_open_files
  code: `
    // n.mainComponent throws in this plugin (dynamic page loading): use the async getter.
    let missing = 0;
    for (const n of figma.currentPage.findAllWithCriteria({ types: ["INSTANCE"] })) {
      if (!(await n.getMainComponentAsync())) missing++;
    }
    return { instancesWithoutMainComponent: missing };
  `,
  timeout: 10000
})

// Every connected file — opt in explicitly.
figma_execute_across_files({
  allFiles: true,
  code: `return { pageCount: figma.root.children.length };`
})
```

**Parameters:**
- `code` (required): JavaScript to run in each targeted file. Same `figma` global as `figma_execute`.
- `fileKeys` (optional): Which connected files to target. Get them from `figma_list_open_files`.
- `allFiles` (optional, default `false`): Target every connected file.
- `timeout` (optional): Per-file timeout in ms (default: 10000, max: 30000). Applied independently per file — one unresponsive file doesn't delay the rest.

**You must pass either `fileKeys` or `allFiles: true`.** The tool refuses to run otherwise. This is deliberate: `allFiles` executes your code in files you may be actively editing, including one pinned by target lock, so hitting everything is a decision rather than what happens when you leave a parameter out. Name the files explicitly for anything that writes.

**Returns:**
```json
{
  "results": {
    "abc123": {
      "fileName": "Design System — Core",
      "success": true,
      "result": { "detachedCount": 3 },
      "fileContext": { "fileName": "Design System — Core", "fileKey": "abc123" }
    },
    "def456": {
      "fileName": "Design System — Icons",
      "success": false,
      "error": "WebSocket command EXECUTE_CODE timed out after 10000ms"
    }
  },
  "totalTargeted": 2,
  "totalSucceeded": 1,
  "totalFailed": 1,
  "missingFileKeys": ["ghi789"]
}
```

- `fileContext` is reported by the plugin that actually ran the code — use it to confirm each result came from the file you addressed.
- `missingFileKeys` lists requested files that aren't currently connected; the rest still run.
- The response is only marked as an error if *every* targeted file failed.

**Requires** the Desktop Bridge plugin open in each target file. Cloud Mode pairs with exactly one plugin instance, so this tool isn't available there.

---

## 🔧 Variable Management Tools

> **⚠️ Requires Desktop Bridge Plugin**: These tools require the Desktop Bridge plugin running in Figma. In Local Mode, the plugin connects via WebSocket. In Cloud Mode, pair first using `figma_pair_plugin` to connect through the cloud relay.

### `figma_create_variable_collection`

Create a new variable collection with optional modes.

**When to Use:**
- Setting up a new design system
- Creating themed variable sets (colors, spacing, typography)
- Organizing variables into logical groups

**Usage:**
```javascript
figma_create_variable_collection({
  name: "Brand Colors",
  initialModeName: "Light",        // Optional: rename default mode
  additionalModes: ["Dark", "High Contrast"]  // Optional: add more modes
})
```

**Parameters:**
- `name` (required): Collection name
- `initialModeName` (optional): Name for the default mode (otherwise "Mode 1")
- `additionalModes` (optional): Array of additional mode names to create

**Returns:**
- Created collection with ID, name, modes, and mode IDs

---

### `figma_create_variable`

Create a new variable in a collection.

**When to Use:**
- Adding design tokens to your system
- Creating colors, spacing values, text strings, or boolean flags
- Setting up multi-mode variable values

**Usage:**
```javascript
figma_create_variable({
  name: "colors/primary/500",
  collectionId: "VariableCollectionId:123:456",
  resolvedType: "COLOR",
  valuesByMode: {
    "1:0": "#3B82F6",    // Light mode
    "1:1": "#60A5FA"     // Dark mode
  },
  description: "Primary brand color"   // Optional
})
```

**Parameters:**
- `name` (required): Variable name (use `/` for grouping)
- `collectionId` (required): Target collection ID
- `resolvedType` (required): `"COLOR"`, `"FLOAT"`, `"STRING"`, `"BOOLEAN"`, or the motion types `"TIMING"` (seconds, or `"300ms"` / `"0.3s"`) and `"EASING"` (`"cubic-bezier(x1, y1, x2, y2)"`, a Figma easing name such as `"EASE_OUT"` or `"BOUNCY"`, or `"spring(0.4)"`)
- `valuesByMode` (optional): Object mapping mode IDs to values
- `description` (optional): Variable description

**Value Formats:**
- **COLOR**: Hex string `"#FF0000"` or `"#FF0000FF"` (with alpha)
- **FLOAT**: Number `16` or `1.5`
- **STRING**: Text `"Hello World"`
- **BOOLEAN**: `true` or `false`
- **TIMING**: Seconds `0.3`, or `"300ms"` / `"0.3s"`
- **EASING**: `"cubic-bezier(0.4, 0, 0.2, 1)"`, a Figma easing name such as `"EASE_OUT"`, or `"spring(0.4)"`

Variable scopes are set through `figma_import_tokens` (`$extensions["figma-console-mcp"].scopes`) or `figma_execute`.

---

### `figma_update_variable`

Update a variable's value in a specific mode.

**When to Use:**
- Changing existing token values
- Updating theme-specific values
- Modifying design system tokens

**Usage:**
```javascript
figma_update_variable({
  variableId: "VariableID:123:456",
  modeId: "1:0",
  value: "#10B981"  // New color value
})
```

**Parameters:**
- `variableId` (required): Variable ID to update
- `modeId` (required): Mode ID to update value in
- `value` (required): New value (format depends on variable type)

---

### `figma_rename_variable`

Rename a variable while preserving all its values.

**When to Use:**
- Reorganizing variable naming conventions
- Fixing typos in variable names
- Moving variables to different groups

**Usage:**
```javascript
figma_rename_variable({
  variableId: "VariableID:123:456",
  newName: "colors/brand/primary"
})
```

**Parameters:**
- `variableId` (required): Variable ID to rename
- `newName` (required): New name (can include `/` for grouping)

---

### `figma_delete_variable`

Delete a variable.

**When to Use:**
- Removing unused tokens
- Cleaning up design system
- Removing deprecated variables

**Usage:**
```javascript
figma_delete_variable({
  variableId: "VariableID:123:456"
})
```

**⚠️ Warning:** This action cannot be undone programmatically. Use Figma's Undo if needed.

---

### `figma_delete_variable_collection`

Delete a collection and ALL its variables.

**When to Use:**
- Removing entire token sets
- Cleaning up unused collections
- Resetting design system sections

**Usage:**
```javascript
figma_delete_variable_collection({
  collectionId: "VariableCollectionId:123:456"
})
```

**⚠️ Warning:** This deletes ALL variables in the collection. Cannot be undone programmatically.

---

### `figma_add_mode`

Add a new mode to an existing collection.

**When to Use:**
- Adding theme variants (Dark mode, High Contrast)
- Adding responsive breakpoints (Mobile, Tablet, Desktop)
- Adding brand variants

**Usage:**
```javascript
figma_add_mode({
  collectionId: "VariableCollectionId:123:456",
  modeName: "Dark"
})
```

**Parameters:**
- `collectionId` (required): Collection to add mode to
- `modeName` (required): Name for the new mode

**Returns:**
- Updated collection with new mode ID

**Note:** Figma has limits on the number of modes per collection (varies by plan).

---

### `figma_rename_mode`

Rename an existing mode in a collection.

**When to Use:**
- Fixing mode names
- Updating naming conventions
- Making mode names more descriptive

**Usage:**
```javascript
figma_rename_mode({
  collectionId: "VariableCollectionId:123:456",
  modeId: "1:0",
  newName: "Light Theme"
})
```

**Parameters:**
- `collectionId` (required): Collection containing the mode
- `modeId` (required): Mode ID to rename
- `newName` (required): New name for the mode

---

### `figma_batch_create_variables`

Create multiple variables in a single operation — up to 50x faster than calling `figma_create_variable` repeatedly.

**When to Use:**
- Creating multiple design tokens at once (e.g., a full color palette)
- Importing variables from an external source
- Any time you need to create more than 2-3 variables

**Usage:**
```javascript
figma_batch_create_variables({
  collectionId: "VariableCollectionId:123:456",
  variables: [
    {
      name: "colors/primary/500",
      resolvedType: "COLOR",
      description: "Primary brand color",
      valuesByMode: { "1:0": "#3B82F6", "1:1": "#60A5FA" }
    },
    {
      name: "colors/primary/600",
      resolvedType: "COLOR",
      valuesByMode: { "1:0": "#2563EB", "1:1": "#3B82F6" }
    },
    {
      name: "spacing/md",
      resolvedType: "FLOAT",
      valuesByMode: { "1:0": 16 }
    }
  ]
})
```

**Parameters:**
- `collectionId` (required): Collection ID to create all variables in
- `variables` (required): Array of 1-100 variable definitions, each with:
  - `name` (required): Variable name (use `/` for grouping)
  - `resolvedType` (required): `"COLOR"`, `"FLOAT"`, `"STRING"`, `"BOOLEAN"`, or the motion types `"TIMING"` (seconds, or `"300ms"` / `"0.3s"`) and `"EASING"` (`"cubic-bezier(x1, y1, x2, y2)"`, a Figma easing name such as `"EASE_OUT"` or `"BOUNCY"`, or `"spring(0.4)"`)
  - `description` (optional): Variable description
  - `valuesByMode` (optional): Object mapping mode IDs to values

**Returns:**
```json
{
  "success": true,
  "message": "Batch created 3 variables (0 failed)",
  "created": 3,
  "failed": 0,
  "results": [
    { "success": true, "name": "colors/primary/500", "id": "VariableID:1:1" },
    { "success": true, "name": "colors/primary/600", "id": "VariableID:1:2" },
    { "success": true, "name": "spacing/md", "id": "VariableID:1:3" }
  ]
}
```

**Performance:** Executes in a single Plugin API roundtrip. 10-50x faster than individual calls for bulk operations.

---

### `figma_batch_update_variables`

Update multiple variable values in a single operation — up to 50x faster than calling `figma_update_variable` repeatedly.

**When to Use:**
- Updating many token values at once (e.g., theme refresh)
- Syncing variable values from an external source
- Any time you need to update more than 2-3 variables

**Usage:**
```javascript
figma_batch_update_variables({
  updates: [
    { variableId: "VariableID:1:1", modeId: "1:0", value: "#2563EB" },
    { variableId: "VariableID:1:2", modeId: "1:0", value: "#1D4ED8" },
    { variableId: "VariableID:1:3", modeId: "1:0", value: 20 }
  ]
})
```

**Parameters:**
- `updates` (required): Array of 1-100 updates, each with:
  - `variableId` (required): Variable ID to update
  - `modeId` (required): Mode ID to update value in
  - `value` (required): New value (COLOR: hex `"#FF0000"`, FLOAT: number, STRING: text, BOOLEAN: true/false)

**Returns:**
```json
{
  "success": true,
  "message": "Batch updated 3 variables (0 failed)",
  "updated": 3,
  "failed": 0,
  "results": [
    { "success": true, "variableId": "VariableID:1:1", "name": "colors/primary/500" },
    { "success": true, "variableId": "VariableID:1:2", "name": "colors/primary/600" },
    { "success": true, "variableId": "VariableID:1:3", "name": "spacing/md" }
  ]
}
```

**Performance:** Executes in a single Plugin API roundtrip. 10-50x faster than individual calls for bulk updates.

---

### `figma_setup_design_tokens`

Create a complete design token structure in one atomic operation: collection, modes, and all variables.

**When to Use:**
- Setting up a new design system from scratch
- Importing CSS custom properties or design tokens into Figma
- Creating themed token sets (Light/Dark) with all values at once
- Bootstrapping a new project with a full token foundation

**Usage:**
```javascript
figma_setup_design_tokens({
  collectionName: "Brand Tokens",
  modes: ["Light", "Dark"],
  tokens: [
    {
      name: "color/background",
      resolvedType: "COLOR",
      description: "Page background",
      values: { "Light": "#FFFFFF", "Dark": "#1A1A2E" }
    },
    {
      name: "color/text",
      resolvedType: "COLOR",
      values: { "Light": "#111827", "Dark": "#F9FAFB" }
    },
    {
      name: "spacing/page",
      resolvedType: "FLOAT",
      values: { "Light": 24, "Dark": 24 }
    },
    {
      name: "color/action/primary",
      resolvedType: "COLOR",
      // Alias values: DTCG brace references resolve to real variable aliases
      values: { "Light": "{color.background}", "Dark": "{color.background}" }
    }
  ]
})
```

**Parameters:**
- `collectionName` (required): Name for the new collection
- `modes` (required): Array of 1-4 mode names (first becomes default)
- `tokens` (required): Array of 1-100 token definitions, each with:
  - `name` (required): Token name (use `/` for grouping)
  - `resolvedType` (required): `"COLOR"`, `"FLOAT"`, `"STRING"`, `"BOOLEAN"`, or the motion types `"TIMING"` (seconds, or `"300ms"` / `"0.3s"`) and `"EASING"` (`"cubic-bezier(x1, y1, x2, y2)"`, a Figma easing name such as `"EASE_OUT"` or `"BOUNCY"`, or `"spring(0.4)"`)
  - `description` (optional): Token description
  - `values` (required): Object mapping **mode names** (not IDs) to values. A value can be a literal **or a DTCG brace reference** (`"{color.blue.600}"`, set-qualified forms like `"{primitives.color.blue.600}"` too) — resolved via `createVariableAlias` against both variables created in the same call and variables that already exist in the file.

**Alias resolution:** creation runs in two passes — all variables are created first, then values are applied — so **forward references within one call resolve** (a semantic token can reference a primitive defined later in the same `tokens` array). Unresolvable references warn per-item without failing the batch. A name that exists in more than one collection resolves to the first of them, and `warnings[]` says which that was and gives the reference that selects each of the others: the collection first (`"{Contrast.color.background}"`), or the variable id where that form cannot name it. Semantic collections no longer require raw `figma_execute` scripting.

**Returns:**
```json
{
  "success": true,
  "message": "Created collection 'Brand Tokens' with 2 modes and 3 tokens (0 failed)",
  "collectionId": "VariableCollectionId:1:1",
  "collectionName": "Brand Tokens",
  "modes": { "Light": "1:0", "Dark": "1:1" },
  "created": 3,
  "failed": 0,
  "results": [
    { "success": true, "name": "color/background", "id": "VariableID:1:1" },
    { "success": true, "name": "color/text", "id": "VariableID:1:2" },
    { "success": true, "name": "spacing/page", "id": "VariableID:1:3" }
  ]
}
```

**Key Difference from Other Tools:** Values are keyed by **mode name** (e.g., `"Light"`, `"Dark"`) instead of mode ID — the tool resolves names to IDs internally.

**Performance:** Creates everything in a single Plugin API roundtrip. Ideal for bootstrapping entire token systems.

---

## 🧩 Component Tools

> **⚠️ Requires Desktop Bridge Plugin**: These tools require the Desktop Bridge plugin running in Figma. In Local Mode, the plugin connects via WebSocket. In Cloud Mode, pair first using `figma_pair_plugin` to connect through the cloud relay.

### `figma_search_components`

Search for components by name or description. Supports both local file search and cross-file published library search.

**Mode:** Local (not available in Cloud Mode)

**When to Use:**
- Finding existing components to instantiate
- Discovering available UI building blocks
- Searching a published design system library from another file
- Checking if a component already exists before creating

**Usage:**
```javascript
// Search local file (existing behavior)
figma_search_components({
  query: "Button"
})

// Search a published library by file key
figma_search_components({
  query: "Button",
  libraryFileKey: "abc123XYZ"
})

// Search a published library by URL
figma_search_components({
  query: "Card",
  libraryFileUrl: "https://www.figma.com/design/abc123/My-Design-System"
})
```

**Parameters:**
- `query` (optional): Search term to match against component names or descriptions
- `category` (optional): Filter by category
- `libraryFileKey` (optional): File key of a published library for cross-file search
- `libraryFileUrl` (optional): URL of a published library file (alternative to libraryFileKey)
- `limit` (optional): Max results (default: 10, max: 25)
- `offset` (optional): Pagination offset

**Returns:**
- Array of matching components with keys, names, variant info, and `source` ("local" or "library")

**Note:** Library search requires `FIGMA_ACCESS_TOKEN` environment variable.

---

### `figma_get_library_components`

Discover published components from a shared/team library file. This is the primary tool for cross-file design system workflows.

**When to Use:**
- Browsing all components in a published design system
- Getting component keys for instantiation from another file
- Auditing a library's component inventory with variant detail

**Usage:**
```javascript
// By file key
figma_get_library_components({
  libraryFileKey: "abc123XYZ",
  query: "Button"
})

// By URL with full variant detail
figma_get_library_components({
  libraryFileUrl: "https://www.figma.com/design/abc123/My-Design-System",
  includeVariants: true,
  limit: 50
})
```

**Parameters:**
- `libraryFileUrl` (optional): URL of the library file
- `libraryFileKey` (optional): File key of the library file
- `query` (optional): Filter by component name or description
- `limit` (optional): Max results (default: 25, max: 100)
- `offset` (optional): Pagination offset
- `includeVariants` (optional): Include individual variant components (default: false)

**Returns:**
- Component sets with variant counts and keys, standalone components, summary stats, and instantiation examples

**Workflow:**
1. Call `figma_get_library_components` with your design system file
2. Find the component you want and note its `key`
3. Call `figma_instantiate_component` with that `componentKey` — the component is imported from the published library automatically

**Note:** Requires `FIGMA_ACCESS_TOKEN` environment variable. Local mode only.

---

### `figma_get_library_component_by_key`

Resolve a single library component to its full property definitions, variants, and visual specs — using **only the component key**, with no need to first find the source library file's URL.

This is the missing link between "I see a component key in search results" (from `figma_search_components`, `figma_get_library_components`, or the official Figma MCP's `search_design_system`) and "I'm ready to instantiate a specific variant."

**When to Use:**
- You have a component key (40-char hex) from any search tool and want to inspect what properties / variants it exposes before instantiating
- You need each variant's published key so `figma_instantiate_component` can target a specific one
- You want per-variant visual specs (fills, strokes, padding, typography) for code-generation fidelity

**How It Works:**
1. Tries Figma REST `/v1/component_sets/{key}` first (most common case — buttons, inputs, anything with variants)
2. On 404, falls back to `/v1/components/{key}` (standalone components)
3. Extracts `file_key` + `node_id` from the response
4. Fetches the node at `depth=2` to read `componentPropertyDefinitions` and the variant subtree
5. For COMPONENT_SETs, also fetches the source file's `/components` list **in parallel** so each variant child node can be mapped to its published variant key

**Usage:**
```javascript
// Resolve a component set by key
figma_get_library_component_by_key({
  componentKey: "806826503bbd2ab15d0ff77d076a9406a5a83197"
})

// Summary mode — properties and variant names only (no visual specs)
figma_get_library_component_by_key({
  componentKey: "806826503bbd2ab15d0ff77d076a9406a5a83197",
  format: "summary"
})

// Skip visual specs entirely (faster, smaller response)
figma_get_library_component_by_key({
  componentKey: "806826503bbd2ab15d0ff77d076a9406a5a83197",
  includeVisualSpecs: false
})
```

**Parameters:**
- `componentKey` (required): The 40-char hex component key from search results. Works for both COMPONENT_SET and standalone COMPONENT keys.
- `includeVisualSpecs` (optional, default `true`): Include per-variant fills/strokes/padding/typography. Auto-stripped if the response would exceed 500KB.
- `format` (optional, `"full"` | `"summary"`, default `"full"`): `summary` omits per-variant visual specs. Auto-downgrades on large responses.

**Returns:**
- `resolvedAs`: `"COMPONENT_SET"` or `"COMPONENT"`
- `fileKey` + `nodeId`: source file + node id
- `name`, `description`, `thumbnail_url`, `containing_frame`, `user`, `created_at`, `updated_at`
- `properties`: `componentPropertyDefinitions` (VARIANT / BOOLEAN / TEXT / INSTANCE_SWAP)
- `variants[]`: each with `name`, `nodeId`, `key` (the value to pass to `figma_instantiate_component`), and optional `visualSpec`
- `visualSpec`: root-level fills/strokes/effects/padding/typography, plus `sizing` (fixed/hug/fill and min/max width and height)
- `bounds`: width × height of the component set
- `compression` (only when stripped): `{ originalSizeKB, finalSizeKB, strippedVisualSpecs: true }`
- `warnings[]`: non-fatal issues (e.g. variant-key resolution skipped)

**Plan requirements:** Works on **all Figma plans**. Requires `FIGMA_ACCESS_TOKEN` with the **Library assets** (`library_assets:read`) scope for the key lookup, plus **File content** (`file_content:read`) and **Library content** (`library_content:read`) for the published file's node and component data.

---

### `figma_get_library_variables`

List every variable from team libraries the current file has subscribed. Uses the **Plugin API path** (`figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync()` + `getVariablesInLibraryCollectionAsync()`), which works on every Figma plan — unlike the REST `/v1/files/{key}/variables/local` endpoint which is Enterprise-only.

**When to Use:**
- Inventory what design tokens (colors, spacing, typography sizes) are available from your subscribed libraries
- Find the `key` of a specific library variable so you can import it
- Build a design system overview that includes shared tokens (not just file-local ones)

**Usage:**
```javascript
// Everything subscribed
figma_get_library_variables()

// Filter by library name (case-insensitive substring)
figma_get_library_variables({ libraryName: "Northright" })

// Filter to only color tokens from a specific collection
figma_get_library_variables({
  libraryName: "Altitude",
  collectionName: "Colors",
  resolvedType: "COLOR"
})
```

**Parameters:**
- `libraryName` (optional): Case-insensitive substring filter on the source library's name
- `collectionName` (optional): Case-insensitive substring filter on the collection name within a library
- `resolvedType` (optional, `"COLOR" | "FLOAT" | "STRING" | "BOOLEAN"`): Filter to a single token type. Auto-prunes empty collections after filtering; a collection Figma didn't answer for is kept (marked `timedOut`), since its variables are unknown rather than absent.

**Returns:**
- `summary`: `{ totalCollections, totalVariables }`, plus `unreadCollections` when Figma didn't answer for some collections
- `filters`: echoed back so you can verify
- `collections[]`: `[{ libraryName, collectionKey, collectionName, variableCount, variables: [{ key, name, resolvedType }] }]`. A collection Figma didn't answer for in time has `timedOut: true` and an `error`.
- `warnings[]` (only when needed): names the collections that weren't read

**When Figma doesn't answer:** Figma's team library sometimes leaves a plugin's request pending forever. The listing gives up after 10 s with an error (the file's own variables still work through `figma_get_variables`), each collection after 8 s, and the whole call after about 22 s. Name filters are applied before any collection is read, so `libraryName` or `collectionName` also makes the call faster.

**Plan requirements:** Works on **all Figma plans**. Requires the Desktop Bridge plugin to be running. Only libraries the user has explicitly enabled in the current file appear (subscribing libraries is UI-only — the Plugin API cannot subscribe libraries for you).

---

### `figma_import_library_variable`

Import a single variable from a subscribed library into the current file. After import, the variable becomes locally addressable by its returned `id` and can be passed to any tool that binds variables to nodes (`figma_set_fills`, `figma_update_variable`, etc.). Idempotent — calling twice returns the same local id. If Figma doesn't finish the import within 15 s the call returns an error; running it again is safe.

**When to Use:**
- After `figma_get_library_variables`, you've picked a token and want to use it in the current file
- You're building a composition that mixes file-local variables with library tokens

**Usage:**
```javascript
// Step 1: find the variable
const list = await figma_get_library_variables({
  libraryName: "Northright",
  resolvedType: "COLOR"
});

// Step 2: import it
const result = await figma_import_library_variable({
  variableKey: list.collections[0].variables[0].key
});

// Step 3: use the returned id to bind it to a node
await figma_set_fills({
  nodeId: "...",
  fills: [{ type: "SOLID", boundVariables: { color: { type: "VARIABLE_ALIAS", id: result.imported.id } } }]
});
```

**Parameters:**
- `variableKey` (required): The variable's library key from `figma_get_library_variables` (the `collections[].variables[].key` field — distinct from the local `id` you'll get back).

**Returns:**
- `imported`: `{ id, key, name, resolvedType, description, variableCollectionId, remote }`
- `usage.bind`: a hint string showing how to use the returned `id` with binding tools

**Errors:**
- If the source library isn't subscribed by the current file, returns a specific hint pointing to **Figma > Assets panel > Libraries**. The Plugin API rejects with a generic message; this tool detects the pattern and explains it.

**Plan requirements:** Works on **all Figma plans**. Requires the Desktop Bridge plugin.

---

### `figma_get_component_details`

Get the details of one component in the open file.

**Mode:** Local (not available in Cloud Mode)

**Usage:**
```javascript
figma_get_component_details({
  componentKey: "abc123def456"  // Component key from search results
})
figma_get_component_details({ componentName: "Card" })
```

**Parameters:** one of the two is required.
- `componentKey` (optional): The component's key. A component set's key, a standalone component's key, or the key of a variant (returns its set, with `matchedVariant`). Wins over `componentName` when both are passed.
- `componentName` (optional): The component's exact name. When several components share it, the first is returned (sets before standalone components) and `sameName` lists the others.

**Returns:**
- `component`: key, node id, name and description. For a component set: `variants` (name, key, node id) and `variantAxes`. For a standalone component: `defaultSize`.
- `component.properties`: the BOOLEAN, TEXT, INSTANCE_SWAP and SLOT properties, each with its full name (`"Image#1602:126"`), type and default. Variant properties are in `variantAxes`.
- `component.slots`: native slots, each with its layer name, property name and preferred components.
- `instantiation`: the key and node id to place it with. For a component set these are a variant's, never the set's (a set's key cannot be placed): the variant the key you passed belongs to, else the default variant, the one `figma_resolve_components` names for the open file. `variant` is that variant's name.

It reads the open file's own components only, and does not return a component's layers or nested instances. Controls that sit on a nested instance (a Button whose options belong to the private component inside it) are not listed here; read the layers with `figma_get_component_for_development_deep`.

---

### `figma_instantiate_component`

Create an instance of a component on the canvas.

**When to Use:**
- Adding existing components to your design
- Building compositions from component library
- Creating layouts using design system components

**Usage:**
```javascript
figma_instantiate_component({
  componentKey: "abc123def456",  // from figma_search_components
  nodeId: "12:34",               // pass both: nodeId is the fallback for unpublished components
  variant: { Size: "Large", State: "Default" },
  overrides: {                   // Property overrides
    "Button Label": "Click Me",
    "Show Icon": true
  },
  position: { x: 100, y: 200 },
  parentId: "1:2"                // frame or section to place it in
})
```

**Parameters:**
- `componentKey` (optional): Component key from search results. Pass it together with `nodeId`.
- `nodeId` (optional): Component node id from search results. Local and unpublished components need it.
- `variant` (optional): Variant properties to set, such as `{ Type: "Simple", State: "Active" }`
- `overrides` (optional): Property overrides for the instance (text, boolean, instance swap)
- `position` (optional): `{ x, y }` on the canvas (default: 0, 0)
- `parentId` (optional): Page, section or frame to put the instance in. Without it the instance lands on the page open in Figma, which may not be the page you're working on

Node ids change between sessions, so search again before instantiating. Fonts used by the instance's text are loaded before overrides are applied, and failed overrides come back in `warnings`.

**Returns:**
- Created instance with node ID

---

### `figma_set_instance_properties`

Set component properties on an instance: the TEXT, BOOLEAN, INSTANCE_SWAP and VARIANT properties a component exposes to control its content. Use it for everything the component has a property for. Many components have no property for some of their text; set that with `figma_set_text` on the text layer inside the instance, which works once its fonts are loaded (the tool loads them).

**Mode:** Local / Cloud

**Usage:**
```javascript
figma_set_instance_properties({
  nodeId: '1:234',          // must be an INSTANCE node
  properties: {
    'Label': 'Save',        // TEXT or VARIANT: string
    'Show Icon': false      // BOOLEAN: boolean
  }
})
```

The tool adds the `#nodeId` suffix Figma uses for TEXT, BOOLEAN, and INSTANCE_SWAP property names. Slot content can't be set this way; use `figma_append_to_slot`.

---

### `figma_create_component_set`

Create a component set with variants in one declarative call — replaces hand-written `figma_execute` + `figma.combineAsVariants()` scripts.

**When to Use:**
- Building a component's full variant matrix (states × sizes × …) from a single base component
- Combining existing loose components into a proper component set
- Any time you'd otherwise script `combineAsVariants` by hand

**Two modes:**

1. **Generate from a base component** — pass `baseComponentId` + `properties` (the variant axes matrix). The base is cloned for every combination of the axes, each variant named `Prop=Value` comma-joined (e.g. `State=hover, Size=sm`), then combined into a set. The base component itself becomes the **first variant** (same node ID), so existing instances of the base survive as instances of that variant.
2. **Combine existing components** — pass `componentIds`, optionally with `variantProperties` (aligned 1:1 by index) to rename each component to `Prop=Value` form before combining. Property names and values must not contain `=` or `,`. On any pre-combine failure, a unified rollback restores the components' original names.

**Usage (axes matrix):**
```javascript
figma_create_component_set({
  baseComponentId: "123:456",
  properties: {
    State: ["default", "hover", "disabled"],
    Size: ["sm", "lg"]
  },                              // → 6 variants: State=default, Size=sm … State=disabled, Size=lg
  name: "Button",
  autoArrange: true               // labeled grid inside a white container
})
```

**Usage (combine existing components):**
```javascript
figma_create_component_set({
  componentIds: ["123:1", "123:2", "123:3"],
  variantProperties: [
    { State: "default" },
    { State: "hover" },
    { State: "disabled" }
  ],
  name: "Button"
})
```

**Parameters:**
- `baseComponentId` (optional): Node ID of an existing COMPONENT to use as the base. Mutually exclusive with `componentIds`.
- `properties` (required with `baseComponentId`): Variant property axes — `{ State: ["default", "hover"], Size: ["sm", "lg"] }`. Max 100 combinations.
- `componentIds` (optional): Node IDs of existing COMPONENT nodes to combine. Components already inside a component set are rejected.
- `variantProperties` (optional, only with `componentIds`): One property map per component, aligned by index. Without it, existing names are kept (names lacking `=` become `Property 1=<name>`).
- `name` (optional): Name for the component set (defaults to Figma's derived name)
- `parentId` (optional): Container frame/section to create the set in (defaults to current page)
- `position` (optional): `{ x, y }` position within the parent
- `autoArrange` (optional, default `false`): Lay the new set out as a labeled grid (columns = last property, rows = other properties) inside a white container — same in-place layout as `figma_arrange_component_set`
- `arrangeOptions` (optional): `gap`, `cellPadding`, `columnProperty` — used when `autoArrange` is true

**Naming convention:** Figma derives the variant property definitions from the `Prop=Value` names; they live on the **SET** (`componentPropertyDefinitions`), not on individual variants.

**Size guidance:** hard cap **100 variants**. The timeout auto-scales with variant count (~1.2s/variant, 30s floor / 2min cap) at every hop, but above **~40 variants** the single-pass clone+combine gets slow and the response carries a warning — prefer splitting large matrices into multiple sets (e.g. one set per Size).

**Returns:**
- The component set's `id`, `name`, and key
- Each variant's `name`, `nodeId`, and **`key`** — instantiate with a *variant's* key via `figma_instantiate_component`, not the set's key

---

### `figma_arrange_component_set`

Organize component variants into a professional component set with labels and proper structure.

**When to Use:**
- After creating multiple component variants
- Organizing messy component sets
- Adding row/column labels to variant grids
- Getting the purple dashed border Figma styling

**Usage:**
```javascript
figma_arrange_component_set({
  componentSetId: "123:456",     // Component set to arrange
  options: {
    gap: 24,                     // Gap between cells
    cellPadding: 20,             // Padding inside cells
    columnProperty: "State"      // Property to use for columns
  }
})
```

**Parameters:**
- `componentSetId` (optional): ID of component set to arrange (uses selection if not provided)
- `componentSetName` (optional): Find component set by name
- `options` (optional): Layout options
  - `gap`: Gap between grid cells (default: 24)
  - `cellPadding`: Padding inside each cell (default: 20)
  - `columnProperty`: Property to use for columns (default: auto-detect, usually "State")

**Returns:**
- Arranged component set with:
  - White container frame with title
  - Row labels (vertically centered)
  - Column headers (horizontally centered)
  - Purple dashed border (Figma's native styling)

**Example Result:**
```
┌─────────────────────────────────────────┐
│  Button                                 │
│         Default  Hover  Pressed  Disabled
│  ┌─────────────────────────────────────┐
│  │ Primary/Small  [btn] [btn] [btn] [btn]
│  │ Primary/Medium [btn] [btn] [btn] [btn]
│  │ Primary/Large  [btn] [btn] [btn] [btn]
│  │ Secondary/...  [btn] [btn] [btn] [btn]
│  └─────────────────────────────────────┘
└─────────────────────────────────────────┘
```

---

### `figma_create_slot`

Add a Figma Slot to a component via the GA `createSlot()` API. The linked SLOT component property is created automatically and named after the slot — renaming the slot later renames the property.

**Mode:** Local / Cloud (requires Desktop Bridge)

```javascript
figma_create_slot({
  nodeId: "123:456",        // COMPONENT node (standalone OR a variant inside a set)
  name: "Content",          // optional slot layer name
  width: 320, height: 140,  // optional initial size (each independent)
  layoutMode: "VERTICAL"    // optional: NONE | HORIZONTAL | VERTICAL (GRID rejected by Figma)
})
// → { success, slot: { id, name, propertyKey, width, height, layoutMode } }
```

For a COMPONENT_SET, call once per variant component — each variant gets its own SlotNode pointing at a shared property.

### `figma_get_slots`

List slots on a COMPONENT, COMPONENT_SET (aggregated across variants, each tagged with `variantId`/`variantName`), or INSTANCE. Returns ids, names, property keys, dimensions, layout mode, and current children. Use on an instance before `figma_append_to_slot` to discover slot names.

**Mode:** Local / Cloud (requires Desktop Bridge)

### `figma_append_to_slot`

Populate a slot on a component instance. Slot content **cannot** be set through `figma_set_instance_properties` — Figma rejects slot values there by design; this tool is the population path.

**Mode:** Local / Cloud (requires Desktop Bridge)

```javascript
// Clone an existing node into the slot
figma_append_to_slot({
  instanceId: "123:789", slotName: "Content",  // or slotId directly
  sourceNodeId: "123:111",                     // node to clone (clone: false moves it)
  clearExisting: true                           // optional: replace current content
})

// Or create new content in place
figma_append_to_slot({
  instanceId: "123:789", slotName: "Content",
  nodeType: "TEXT",                            // FRAME | RECTANGLE | ELLIPSE | TEXT | LINE | POLYGON | STAR | VECTOR
  properties: { text: "Hello", name: "Label", width: 200, height: 24 }
})
```

Notes: main components can't be appended (clone an instance instead); in NONE-layout slots, clones snap to the slot origin so they stay visible; `clearExisting` only clears after the new content validates.

### `figma_reset_slot`

Clear all content from a slot on an instance. Takes `slotId` or `instanceId` + `slotName`.

**Mode:** Local / Cloud (requires Desktop Bridge)

### `figma_add_slot_property`

Retrofit an existing frame as a slot: adds a SLOT component property and binds the frame to it via `componentPropertyReferences.slotContentId`. Prefer `figma_create_slot` for new slots. Supports `description` and `preferredValues` (the components the slot should accept). Works on standalone components and on component sets (bind a frame inside any variant). Existing property references on the frame are preserved.

**Mode:** Local / Cloud (requires Desktop Bridge)

---

### `figma_set_description`

Add or update a description on a component, component set, or style.

**When to Use:**
- Documenting components for developers
- Adding usage guidelines
- Writing design system documentation

**Usage:**
```javascript
figma_set_description({
  nodeId: "123:456",
  description: "Primary action button. Use for main CTAs.\n\n**Variants:**\n- Size: Small, Medium, Large\n- State: Default, Hover, Pressed, Disabled"
})
```

**Parameters:**
- `nodeId` (required): Node ID of component/style to document
- `description` (required): Description text (supports markdown)

**Returns:**
- Confirmation with updated node info

**Note:** Descriptions appear in Figma's Dev Mode for developers.

---

## 🎬 Motion Tools

Read, apply and export Figma Motion animations, and manage reusable animation styles. These tools use Figma's Motion Plugin API (beta, Plugin API Update 130 and later), so they need a recent Figma Desktop and the Desktop Bridge plugin. No plugin re-import is required.

- Animations play in Figma's preview and in video export. Static screenshots show the first frame.
- Figma doesn't allow writing animations to a **main component** through the Plugin API. Animate an instance or a frame.
- Easing can bind to an **EASING** variable and a preset's duration to a **TIMING** variable, so motion stays tied to your tokens. Create those variables with `figma_setup_design_tokens`, `figma_batch_create_variables` or `figma_import_tokens`.

### `figma_get_animations`

Read a layer's animations: applied animation styles (Figma presets and custom styles, with their entries), manual keyframe tracks, timelines, and the playhead position.

```javascript
figma_get_animations({ nodeId: "12:34", includeDescendants: true })
```

**Parameters:** `nodeId` (default: current selection), `includeDescendants` (also list animated layers inside), `limit`, `fileKey`.

Easings come back with a CSS equivalent where one exists (`cubic-bezier(0, 0, 0.58, 1)`, `linear`). Token bindings come back as `{ variableId, variableName }`. Each style has an `appliedId` for `figma_remove_animation`.

### `figma_apply_animation`

Animate a layer. Pass exactly one of `preset`, `customStyleId` or `keyframeTracks`.

```javascript
// A Figma preset, with easing and duration bound to motion tokens
figma_apply_animation({
  nodeId: "12:34",
  preset: "Opacity",
  props: { type: "fadeIn" },
  easing: { variableId: "VariableID:1:2" },      // EASING variable
  durationVariableId: "VariableID:1:3",           // TIMING variable
})

// Manual keyframes: rotation with a spring, scale, and a fill color change
figma_apply_animation({
  nodeId: "12:34",
  keyframeTracks: [
    { property: "ROTATION", keyframes: [{ time: 0, value: 0 }, { time: 0.6, value: 8, easing: { type: "CUSTOM_SPRING", bounce: 0.4 } }] },
    { property: "SCALE_XY", keyframes: [{ time: 0, value: { x: 0.9, y: 0.9 } }, { time: 0.4, value: { x: 1, y: 1 }, easing: { type: "EASE_OUT" } }] },
    { paint: { collection: "fills", index: 0 }, keyframes: [{ time: 1, value: { r: 0.9, g: 0.2, b: 0.4 } }] },
  ],
})
```

**Parameters:**
- `preset`: Figma animation style id: `Position`, `Scale`, `Rotation`, `Size`, `Opacity`, `Path`, `TextStagger`. Options per preset come from `figma_manage_animation_styles` → `list_presets`, and go in `props`.
- `customStyleId`: a local custom animation style.
- `keyframeTracks[]`: each track targets one `property` (OPACITY, TRANSLATION_X/Y/XY, ROTATION, SCALE_X/Y/XY, WIDTH, HEIGHT, corner radii, stroke and border weights, auto-layout spacing and padding, grid gaps, PATH_TRIM_START/END), one `paint` (`{ collection: "fills" | "strokes", index }`, color values), or one `effect` (`{ index, field }`). Values are numbers, `{x, y}` for the XY properties, or `{r, g, b, a}` colors. A track replaces any existing track for that target.
- `duration`, `timelineOffset` (seconds), `durationVariableId`.
- `easing`: `{ type }` (EASE_IN, EASE_OUT, EASE_IN_AND_OUT, LINEAR, the BACK variants, GENTLE, QUICK, BOUNCY, SLOW, HOLD), `{ type: "CUSTOM_CUBIC_BEZIER", bezier: {x1, y1, x2, y2} }`, `{ type: "CUSTOM_SPRING", bounce }`, or `{ variableId }` for an EASING variable.

### `figma_remove_animation`

```javascript
figma_remove_animation({ nodeId: "12:34", appliedId: "AnimationPresetId:56:78" })
figma_remove_animation({ nodeId: "12:34", keyframeTrack: { property: "ROTATION" } })
figma_remove_animation({ nodeId: "12:34", all: true })
```

Use the `appliedId` from `figma_get_animations`, not the preset name.

### `figma_manage_animation_styles`

Reusable animation styles are the motion layer of a design system: a named style (for example `Motion/Enter`) bundles preset animations and is applied to layers by id.

```javascript
figma_manage_animation_styles({ action: "list_presets" })   // Figma's presets with every option and default
figma_manage_animation_styles({
  action: "create",
  name: "Motion/Enter",
  description: "Default entrance",
  entries: [
    { preset: "Opacity", duration: 0.25 },
    { preset: "Position", durationVariableId: "VariableID:1:3", props: { direction: "up", distance: 24 } },
  ],
})
figma_apply_animation({ nodeId: "12:34", customStyleId: "S:abc…" })
```

**Actions:** `list_presets`, `list`, `create` (`name`, `description`, `entries`), `update` (rename, change the description, append `entries`), `remove_entry` (`entryId`), `delete` (`styleId`).

### `figma_export_animation`

Export an animated frame (the frame holding the Motion timeline) as a video.

```javascript
figma_export_animation({ nodeId: "12:34", format: "MP4", fps: 30, quality: "HIGH", outputPath: "./card.mp4" })
```

**Parameters:** `format` (`MP4`, `GIF`, `WEBM`), `fps` (MP4/WebM: 12, 24, 30, 60. GIF: 8, 12, 15, 24, 30), `quality` (MP4/WebM), `loopCount` (GIF), one of `scale` (0.5–4), `width` or `height`.

Local Mode writes the file to `outputPath` (default: the OS temp folder) and returns its path. If a file already exists at `outputPath`, nothing is exported or written unless you pass `overwrite: true`. Cloud Mode returns the video as base64, up to 5 MB.

### `figma_get_code_layers`

Find Figma code layers (node type `CODE_INSTANCE`) on the current page or across the file.

```javascript
figma_get_code_layers({ scope: "file" })
```

Returns each code layer's id, name, page, position, size, and any dev resources or related links. Figma's Plugin API and REST API expose code layers as rendered layers only: their source and props can't be read or edited, and code layers can't be created through them. Create and edit code layers in Figma, through a GitHub import, or with Figma's own MCP server (`send_code_to_figma`). Use `figma_capture_screenshot` with a code layer's id to see it.

Figma only returns dev resources and related links while the file's window is focused. For a file in a background window, the code layers are still listed, but the result has `linksUnavailable: true` and no links. Bring the file to the front and run it again to include them.

---

## ✨ Shader Tools

Shaders are created in Figma: in the editor, or with Figma's own MCP server. These tools apply shaders and set their properties by name. Requires Desktop Bridge.

### `figma_list_shaders`

List the shaders applied in the file and the ones in your libraries.

```javascript
figma_list_shaders({ scope: "file" })      // or "page" (default), or nodeId to search one layer
```

For each shader in the file, the result has its `id`, its `kind` (`fill` or `effect`), the layers using it, and its properties with name, type (`NUMBER`, `COLOR`, `POINT`, `CIRCLE_POINT`, `GRADIENT`, …) and default. `available` lists shaders from your libraries and the ones you own, from `figma.listAvailableShaders()`.

Figma drops a shader from the file once nothing uses it and the file reloads. Keep at least one layer using each shader you want to reuse.

### `figma_apply_shader`

Apply a shader to a node's fills, strokes or effects, or change the properties of one that's already applied.

```javascript
// Add a shader on top of the existing fills, with properties set by name
figma_apply_shader({
  nodeId: "123:456",
  shaderId: "d56ec91c…/429",
  properties: { density: 80, cloudColor: "#FFE8F0", globalTransform: { x: 30, y: 60, radius: 40, angle: 15 } },
  opacity: 0.9
})

// Change a shader that's already applied (fills[1])
figma_apply_shader({ nodeId: "123:456", index: 1, properties: { brightness: 40 } })
```

- `target`: `fills` (default), `strokes` or `effects`. Fill shaders go on fills or strokes, and effect shaders go on effects.
- `replace: true` replaces the whole list with the shader. Without it, the shader is added on top.
- Property values: numbers, booleans, text, colors as hex or `{r, g, b, a}` (0–1), points `{x, y}`, circles `{x, y, radius, angle}`, gradients `{stops}`, or `{variableId}` to bind a variable.
- An unknown property name changes nothing, and the error lists the shader's properties.

---

## 🔧 Node Manipulation Tools

### `figma_resize_node`

Resize a node to specific dimensions.

**Usage:**
```javascript
figma_resize_node({
  nodeId: "123:456",
  width: 200,
  height: 100
})
```

**Hug and Fill:** in auto layout, a width or height set to Hug or Fill is not resized. Resizing it would switch that axis to Fixed, so the call fails, changes nothing, and says which axis and why. Pass `allowSizingChange: true` to switch it to Fixed on purpose; the response lists the switch in `sizingChanged`. An axis whose size doesn't change is left as it is. To set Hug, Fill or Fixed sizing itself, use [`figma_set_layout`](#figma_set_layout).

| Parameter | Type | Default | Description |
|---|---|---|---|
| `nodeId` | string | — | Node to resize |
| `width`, `height` | number | — | New size in pixels |
| `withConstraints` | boolean | `true` | Apply child constraints while resizing |
| `allowSizingChange` | boolean | `false` | Switch a Hug or Fill axis to Fixed so the new size applies |

The message reports the node's actual size after the call. If it differs from the request, the response carries a `warning`.

---

### `figma_move_node`

Move a node to a specific position.

**Usage:**
```javascript
figma_move_node({
  nodeId: "123:456",
  x: 100,
  y: 200
})
```

---

### `figma_clone_node`

Create a copy of a node. The copy goes right after the original in the same parent, at the same position (in an auto-layout parent it takes the next slot), or into `parentId` when given. It never lands on whatever page happens to be open.

**Usage:**
```javascript
figma_clone_node({
  nodeId: "123:456",
  parentId: "5001:8840"   // optional: a page, section or frame to put the copy in
})
```

**Returns:**
- The copy's id, name and position, its `parent` and the `page` it is on

---

### `figma_delete_node`

Delete a node from the canvas.

**Usage:**
```javascript
figma_delete_node({
  nodeId: "123:456"
})
```

**⚠️ Warning:** This cannot be undone programmatically.

---

### `figma_rename_node`

Rename a node.

**Usage:**
```javascript
figma_rename_node({
  nodeId: "123:456",
  newName: "Header Section"
})
```

---

### `figma_set_text`

Set the text content of a text node, and optionally its font size, family and style, text wrap style, and variable-font axes. It works on a text layer inside a component instance too (the layer's fonts are loaded first): use it for text the component has no property for, and `figma_set_instance_properties` where it has one.

**Usage:**
```javascript
figma_set_text({
  nodeId: "123:456",
  text: "Hello World",
  fontFamily: "Inter",     // optional
  fontStyle: "Semi Bold",  // optional; "SemiBold" is corrected
  fontSize: 16             // optional
})

// Styling only: leave out text
figma_set_text({
  nodeId: "123:456",
  textWrapStyle: "BALANCE",          // AUTO | BALANCE | PRETTY, like CSS text-wrap
  fontVariations: { wght: 550 }      // variable-font axes by OpenType tag
})
```

`fontVariations` works with variable fonts. Unknown axes are rejected with the font's real axes listed (Inter has `slnt` and `wght`), and a static font is rejected. Axes you leave out keep the values of the named style.

---

### `figma_set_fills`

Set the fill colors of a node. Colors can be hex or any CSS color: `rgb()`, `hsl()`, `oklch()`, `oklab()`, `lab()`, `lch()` or `color(display-p3 …)`.

**Usage:**
```javascript
figma_set_fills({
  nodeId: "123:456",
  fills: [{ type: "SOLID", color: "#FF0000" }]
})

figma_set_fills({
  nodeId: "123:456",
  fills: [{ type: "SOLID", color: "oklch(62% 0.19 255)" }]
})
```

OKLCH and Display P3 colors keep their source color space in Figma, but only on fully opaque paints. Figma stores a paint below 100% opacity as sRGB, and the result says so. In a file using the sRGB color profile, wide-gamut colors display clamped to sRGB. Pass `variableId` on a fill to bind it to a color variable.

---

### `figma_set_strokes`

Set the stroke colors of a node. Colors take the same formats as `figma_set_fills`.

**Usage:**
```javascript
figma_set_strokes({
  nodeId: "123:456",
  strokes: [{ type: "SOLID", color: "#000000" }],
  strokeWeight: 2
})
```

---

### `figma_set_layout`

Set a frame's auto layout or grid layout in one call, and place its children. Only the fields you pass change, and the tool returns the resulting layout.

Turning auto layout on keeps the frame's current size (Figma would otherwise make it hug its children). Turning wrap on for a frame whose main axis hugs fixes that axis at its current size so the children can wrap, and the result's `notes` says so; pass `width`, `height` or sizing to choose otherwise.

**Auto layout:**
```javascript
figma_set_layout({
  nodeId: "123:456",
  mode: "HORIZONTAL",
  gap: 12,
  padding: { top: 16, right: 24, bottom: 16, left: 24 },   // or one number
  primaryAlign: "SPACE_EVENLY",       // MIN | CENTER | MAX | SPACE_BETWEEN | SPACE_EVENLY | SPACE_AROUND
  counterAlign: "CENTER",             // MIN | CENTER | MAX | BASELINE
  wrap: true, counterAxisGap: 8, alignContent: "SPACE_BETWEEN",
  horizontalSizing: "FILL", verticalSizing: "HUG"
})
```

**Grid layout:**
```javascript
figma_set_layout({
  nodeId: "123:456",
  mode: "GRID",
  gap: 16,
  grid: { columns: "240px 1fr 1fr", rows: "auto 1fr" },
  children: [
    { nodeId: "123:457", row: 0, column: 0, rowSpan: 2 },
    { nodeId: "123:458", row: 0, column: 1, columnSpan: 2, horizontalAlign: "CENTER" }
  ]
})
```

Grid tracks are written CSS-style: `Nfr` (flexible), `Npx` or a bare number (fixed), `auto` (hug content), and `repeat(n, …)`. A number means that many equal columns or rows. `grid.autoRows: true` adds and removes rows as children are added, and `grid.autoFlow: true` places children in order instead of by row and column. A child given by id that isn't in the frame yet is moved into it, at its row and column on a grid. Options that don't fit the frame's mode are refused with the reason, for example a grid option on a vertical stack.

---

### `figma_create_child`

Create a child node inside a parent.

**Usage:**
```javascript
figma_create_child({
  parentId: "123:456",
  nodeType: "FRAME",            // RECTANGLE, ELLIPSE, FRAME, TEXT or LINE
  properties: {
    name: "New Frame",
    x: 0, y: 0, width: 320, height: 200,
    fills: [{ type: "SOLID", color: "#FFFFFF" }]
  }
})

figma_create_child({ parentId: "123:456", nodeType: "TEXT", properties: { text: "Hello" } })
```

**Parameters:**
- `parentId` (required): The section or frame to create the node in
- `nodeType` (required): `RECTANGLE`, `ELLIPSE`, `FRAME`, `TEXT` or `LINE`
- `properties` (optional): `name`, `x`, `y`, `width`, `height` (default 100 × 100), `fills` (hex) and `text` (TEXT only)

---

## 🏷️ Component Property Tools

### `figma_add_component_property`

Add a new property to a component.

**Usage:**
```javascript
figma_add_component_property({
  nodeId: "123:456",
  propertyName: "Show Icon",
  type: "BOOLEAN",
  defaultValue: true
})
```

**Parameters:**
- `nodeId` (required): Component or component set node ID
- `propertyName` (required): Name for the new property
- `type` (required): `"BOOLEAN"`, `"TEXT"`, `"INSTANCE_SWAP"`, `"VARIANT"` or `"SLOT"` (for new slots, prefer `figma_create_slot`)
- `defaultValue`: Required for TEXT (a string), INSTANCE_SWAP (a component id) and VARIANT (a non-empty option name). Optional for BOOLEAN (default `false`). Leave out for SLOT.
- `description` (optional): Property description (SLOT only)
- `preferredValues` (optional): Preferred components as `[{ type: "COMPONENT" | "COMPONENT_SET", key }]` (INSTANCE_SWAP and SLOT only)

---

### `figma_edit_component_property`

Edit an existing component property.

**Usage:**
```javascript
figma_edit_component_property({
  nodeId: "123:456",
  propertyName: "Label",
  newValue: {
    name: "Button Text",
    defaultValue: "Click me"
  }
})
```

---

### `figma_delete_component_property`

Remove a property from a component.

**Usage:**
```javascript
figma_delete_component_property({
  nodeId: "123:456",
  propertyName: "Deprecated Prop"
})
```

---

## 📦 Design System Kit

### `figma_get_design_system_kit`

Extract your entire design system — tokens, components, and styles — in a single call. This is the **preferred tool** for design system extraction, replacing separate calls to `figma_get_variables`, `figma_get_component`, and `figma_get_styles`.

Returns component visual specs (exact colors, padding, typography, layout), rendered screenshots, token values per mode (light/dark), and resolved style values. Ideal for AI code generation — the `visualSpec` data provides pixel-accurate reproduction data.

**Available in both Local and Remote modes.**

### `figma_audit_design_system_report`

Run a deterministic, Lighthouse-style health audit of the current design system and get the scored report back as data — no UI, no MCP Apps support, no `ENABLE_MCP_APPS` flag required. Same scoring engine as the Design System Dashboard app: **Naming & Semantics, Token Architecture, Component Metadata, Accessibility, Consistency, Coverage** — each 0–100, weighted into an overall score.

```javascript
// Bounded readable summary (default)
figma_audit_design_system_report({})

// Chunked drill-down: full findings for ONE category
figma_audit_design_system_report({ category: "accessibility" })

// Complete scored JSON (examples/locations clamped)
figma_audit_design_system_report({ format: "full" })

// Re-crawl after editing the file (results cache for ~5 minutes)
figma_audit_design_system_report({ forceRefresh: true })
```

**Built for heavy files and small context windows:**
- Component data is fetched **live-first** through the Desktop Bridge — one page per plugin roundtrip (30s cap each, failures isolated per page) — with the REST published-library endpoints as fallback. The chosen source is disclosed in the report (`bridge-live` / `rest-published` / `none`) because a published snapshot can be stale: scores from different sources are not comparable.
- The bridge crawl is **fileKey-verified**: if the plugin is connected to a different file than requested, the audit refuses the data and falls back to REST rather than silently scoring the wrong file.
- Raw audit data caches for 5 minutes, so a summary call plus per-category drill-downs cost **one crawl**.
- The default summary output stays bounded regardless of file size; use `category` for detail instead of `format: "full"` when working interactively.

**Every finding ends with a remediation verdict** — whether this MCP can fix it (`design`: auto-fixable via write tools like `figma_rename_variable` / `figma_set_description` / `figma_rename_mode`), can fix it after a design decision (`design-assisted`: e.g. contrast hues, alias tiering), or the work needs a human (`manual`: e.g. missing core components). Reports name the exact tools, so the natural next step is asking your agent to apply the fixes.

**How the token checks treat primitives:** palettes and scales are supposed to have appearance names (`blue/500`) and raw values, so variable naming and alias usage judge only the tokens outside the primitive tier. A collection named as a tier (Primitives, `_Primitives`, `DSPrimitives`, Core, Base, Globals, Tier 1, …) is one unless it's mostly aliases across several modes; a Primitives collection that aliases a brand root still counts. Variables named under a tier path (`primitive/color/…`, `core/…`) are primitives wherever they live, including multi-mode brand collections. An unnamed collection is a tier only when at least 80% of its values are raw, it has one mode (themes have modes; palettes don't), and either most names end in a scale step (`blue/500`, `primary/100`, `A100`, `size/m`) or other collections alias into it and its names aren't role names (`blue/light` yes, `bg/accent` no). So a palette in its own library file counts, and a hard-coded Light/Dark theme or semantic layer doesn't, whatever its names. Size doesn't decide it either: a theme with many modes can hold the most raw values in a file while being mostly aliases. Alias usage reports the share of aliases among values outside the primitive tier, lists only those tokens as examples, and is not applicable to a primitives-only library. Collections with no aliases and no colors (motion timing) are left out, since they have nothing to alias into. Variable naming flags a name whose leaf, after trailing scale steps, starts with a hue or is a shade plus a hue: `Color / Blue / 500`, `blue/A100`, `blueA/9`, `lightBlue/500` and `darkgray` are flagged; `text/onWhite`, `bg/neutralSubtle` and `label/coral/fgColor/active` aren't.

**Local and Cloud Mode** (the Desktop Bridge gives live data; without it, the REST fallback works with a Figma token).

**Usage:**
```javascript
// Full design system extraction
figma_get_design_system_kit({
  fileKey: "abc123def"
})

// Only tokens and components, with images
figma_get_design_system_kit({
  fileKey: "abc123def",
  include: ["tokens", "components"],
  includeImages: true
})

// Specific components only
figma_get_design_system_kit({
  fileKey: "abc123def",
  include: ["components"],
  componentIds: ["1:234", "5:678"]
})

// Compact format for large design systems
figma_get_design_system_kit({
  fileKey: "abc123def",
  format: "compact"
})
```

**Parameters:**

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `fileKey` | string | *(current file)* | Figma file key. If omitted, extracted from the current browser URL. |
| `include` | array | `["tokens", "components", "styles"]` | Which sections to include. |
| `componentIds` | array | *(all)* | Specific component node IDs to include. If omitted, all published components are returned. |
| `includeImages` | boolean | `false` | Include image URLs for components (adds latency). |
| `format` | `"full"` \| `"summary"` \| `"compact"` | `"full"` | Response detail level. |

**Format options:**
- **`full`** — Complete data with visual specs and resolved style values. Best for implementing specific components.
- **`summary`** — Strips variant-level visual specs (medium payload). Good for overview + a few deep-dives.
- **`compact`** — Only names, types, and property definitions. Best for large design systems or getting an inventory.

**Adaptive compression:** Regardless of format setting, responses are automatically compressed if they exceed safe size limits for the AI context window.

**Returns:**
- `tokens` — Variables grouped by collection, with full mode support (light/dark/etc.)
- `components` — Published components with property definitions, variant specs, and visual specs (fills, strokes, effects, corner radius, layout, typography)
- `styles` — Color, text, and effect styles with resolved values
- `ai_instruction` — Guidance for the AI on how to use the extracted data
- `errors` — Any sections that failed to extract (partial results are still returned)

**Example response structure:**
```json
{
  "fileKey": "abc123",
  "fileName": "My Design System",
  "generatedAt": "2025-01-15T10:30:00Z",
  "format": "full",
  "tokens": {
    "collections": [{
      "name": "Colors",
      "modes": [{ "name": "Light" }, { "name": "Dark" }],
      "variables": [{
        "name": "primary",
        "type": "COLOR",
        "valuesByMode": {
          "Light": { "r": 0.26, "g": 0.46, "b": 1 },
          "Dark": { "r": 0.37, "g": 0.64, "b": 0.98 }
        }
      }]
    }],
    "summary": { "totalCollections": 3, "totalVariables": 45 }
  },
  "components": {
    "items": [{
      "name": "Button",
      "properties": { "variant": { "type": "VARIANT", "values": ["primary", "secondary"] } },
      "variants": [{ "name": "variant=primary", "id": "1:234" }],
      "visualSpec": {
        "fills": [{ "type": "SOLID", "color": "#4375FF" }],
        "cornerRadius": 8,
        "layout": { "mode": "HORIZONTAL", "paddingTop": 12, "paddingLeft": 24 },
        "sizing": { "horizontal": "HUG", "vertical": "HUG", "minWidth": 320, "maxWidth": 640 }
      }
    }],
    "summary": { "totalComponents": 12, "totalComponentSets": 5 }
  },
  "styles": {
    "items": [{ "name": "Primary/Default", "styleType": "FILL", "resolvedValue": { "fills": [{ "color": "#4375FF" }] } }],
    "summary": { "totalStyles": 28 }
  }
}
```

---

## 📊 Design System Summary Tools

### `figma_get_design_system_summary`

Get a high-level overview of the design system in the current file.

**Mode:** Local (not available in Cloud Mode)

**Usage:**
```javascript
figma_get_design_system_summary()
```

**Returns:**
- `components`: every component a designer can use, by name (`names`). A folder with more than 12 members (an icon set) is one `Icon/… (312)` line. `hidden` counts private (`.`, `_`), archived and deprecated components; `more` counts any beyond the 150-line cap. Nothing is left out without being counted.
- `categories`: the top-level folders of component names with their counts (the 40 largest; `categoriesTotal` is the full number). Left out, with a note, when names have no folders and each component would be its own category.
- `tokens`: counts per kind and the collection names; `collectionModes` gives the mode names of each collection that has more than one, the default first (a component can depend on a mode). `spacing` counts the number variables that gaps and padding take, read from their scopes (`GAP`), else their name, else their collection's name; `scale` is their values. `otherNumbers` counts the remaining number variables by kind (`radius`, `size`, `borderWidth`, `opacity`, `effect`, and `number` for one nothing identifies, such as an angle). `typography` counts the file's text styles plus the variables that drive type (font size, weight, line height, family). `effects` counts effect styles.
- `totals`: components, component sets and tokens.
- `specs`: Figma Specs documents in the file (title and page).

---

### `figma_get_token_values`

Get token names and values by type, in each collection's default mode.

**Mode:** Local (not available in Cloud Mode)

**Usage:**
```javascript
figma_get_token_values({
  type: "colors",      // "colors", "spacing", "typography" or "all" (default: "all")
  filter: "primary",   // optional: match token names
  limit: 50            // default: 50
})
```

Use it after `figma_get_design_system_summary` to get the values behind specific tokens.

**Returns** `tokens`, with up to `limit` entries per group:
- `colors`: name → `{ value, scopes }`, the value a hex.
- `spacing`: name → `{ value }` in px, for the variables gaps and padding take.
- `numbers` (with `type: "spacing"` or `"all"`): the other number variables, name → `{ value, kind }`, where `kind` is `radius`, `size`, `borderWidth`, `opacity`, `effect` or `number`.
- `typography`: text styles (`textStyle: true`, family, style, size, `styleId`), then the variables that drive type.

Aliases are followed to their value. `value` is `null` when the alias leads to a variable that is not in the file (a library variable). A name used in more than one collection is listed as `Collection/name`, the form `figma_bind_tokens` takes. For other modes use `figma_get_variables`.

---

## AI Decision Guide: Which Tool to Use?

### For Design System Extraction

| Task | Tool |
|------|------|
| **Get everything at once** (tokens + components + styles) | `figma_get_design_system_kit` |
| Get only tokens/variables | `figma_get_design_system_kit` with `include: ["tokens"]` |
| Get only components with visual specs | `figma_get_design_system_kit` with `include: ["components"]` |
| Get variables with multi-format export (CSS, Tailwind, Sass) | `figma_get_variables` |
| Get a quick overview (counts, categories) | `figma_get_design_system_summary` |
| Feed a design system to an AI code generator | `figma_get_design_system_kit` |

> **Tip:** Prefer `figma_get_design_system_kit` over calling `figma_get_variables`, `figma_get_component`, and `figma_get_styles` separately. It returns all three in a single optimized call with visual specs and resolved values.

### For Design Creation

| Task | Tool | Example |
|------|------|---------|
| Create UI components | `figma_execute` | Buttons, cards, modals |
| Create frames/layouts | `figma_execute` | Auto-layout containers |
| Add text | `figma_execute` | Labels, headings, paragraphs |
| Create shapes | `figma_execute` | Decorations, dividers |
| Draw or import icons and illustrations | `figma_import_svg` (not `figma_execute`) | Write the SVG, import it as a token-bound icon component |
| Recreate a page that already exists as a site or localhost app | `figma_import_html` (not `figma_execute`) | Capture it as editable frames bound to the file's tokens |
| Modify existing elements | `figma_execute` | Change colors, resize |
| Create pages | `figma_execute` | Organize file structure |

### For Assets

| Task | Tool |
|------|------|
| Add an icon, logo or illustration | `figma_import_svg` |
| Turn an icon folder into components and variant sets | `figma_import_svg` with `directory` and `variants.pattern` |
| Update icons after they change in code | `figma_import_svg` again (updates in place) |
| Place photos or other raster images | `figma_import_image` |
| Export icons as SVG files for code | `figma_export_assets` with `vectors: "only"` on a set or frame (or `format: "SVG"` on the icon ids), and `svg.currentColor` |
| Pull the icons and photos out of a screen | `figma_export_assets` with `vectors` or `images` |
| Just look at a design | `figma_capture_screenshot` |

### For Bringing Web Pages In

| Task | Tool |
|------|------|
| Import a live page or your localhost app as editable frames | `figma_import_html` with `url` |
| Import an HTML string or a mockup file | `figma_import_html` with `html` (and `baseUrl`), or a `file://` URL inside `FIGMA_HTML_IMPORT_FILE_ROOTS` (Local Mode) |
| Preview what an import would produce, before writing | `figma_import_html` with `dryRun: true` |
| Capture desktop and phone widths side by side | `figma_import_html` with several `viewports` |
| Capture an open menu, hover or filled-in state | `figma_import_html` with `actions` |
| Capture a page behind a login | `figma_import_html` in attach mode (`FIGMA_HTML_IMPORT_CDP_URL`, Local Mode) |
| Measure how much of a built page uses the design system's tokens | `figma_import_html` with `designSystem: { mode: "report" }`, then `figma_audit_adherence` on the frames |
| Build a screen from the design system's components instead | `figma_resolve_components` and `figma_instantiate_component` (the import makes plain frames) |

### For Diagrams

| Task | Tool |
|------|------|
| Draw a flowchart, state, sequence, ER, gantt or architecture diagram | `figjam_generate_diagram` with `mermaid` |
| Draw from structured data, or with stickies, per-node colors or FigJam-only shapes | `figjam_generate_diagram` with `graph` |
| Check Mermaid syntax and size without drawing | `figjam_generate_diagram` with `dryRun: true` |
| Change a diagram already on the board | `figjam_replace_diagram` (not a second generate; call it by name) |
| See what the team changed in a diagram | `figjam_read_diagram` with `diagramId` |
| Turn a hand-drawn board or section into Mermaid | `figjam_read_diagram` with `nodeId`, `selection` or `page` |
| Add one sticky, shape or connector | `figjam_create_sticky`, `figjam_create_shape_with_text`, `figjam_create_connector` |

### For Variable Management

| Task | Tool |
|------|------|
| Create new token collection | `figma_create_variable_collection` |
| Add a single design token | `figma_create_variable` |
| Add multiple design tokens (3+) | `figma_batch_create_variables` |
| Change a single token value | `figma_update_variable` |
| Change multiple token values (3+) | `figma_batch_update_variables` |
| Set up a full token system from scratch | `figma_setup_design_tokens` |
| Reorganize token names | `figma_rename_variable` |
| Remove tokens | `figma_delete_variable` |
| Add themes (Light/Dark) | `figma_add_mode` |
| Rename themes | `figma_rename_mode` |

### For Design-Code Parity

| Task | Tool |
|------|------|
| Compare Figma specs against code | `figma_check_design_parity` |
| Generate component documentation | `figma_generate_component_doc` |
| Audit component before sign-off | `figma_check_design_parity` |
| Create design system reference docs | `figma_generate_component_doc` |
| Notify designers of parity drift | `figma_post_comment` |
| Review existing feedback threads | `figma_get_comments` |
| Clean up resolved feedback | `figma_delete_comment` |

### For Code Connect

| Task | Tool |
|------|------|
| Write code from a Figma frame in a repo that uses Code Connect | `figma_get_code_connect_map` first, then the snippets it returns |
| Connect a Figma component to its code component | `figma_generate_code_connect` (review `mapping` and `unmatched`, then `write: true`) |
| Check coverage and drift, or gate CI | `figma_audit_code_connect` with `failOn` / `minCoverage` |
| See what Dev Mode will show | `figma_preview_code_connect` (Local Mode) |
| Publish to Dev Mode | `figma_publish_code_connect`: dry run, then `dryRun: false` with the `planId` (Local Mode) |
| Remove published Code Connect | `figma_unpublish_code_connect` (Local Mode) |

### Prerequisites Checklist

Before using write tools, ensure one of the following:

**Local Mode:**
1. ✅ Running in **Local Mode** (NPX/Git)
2. ✅ **Desktop Bridge plugin** is running in your Figma file
3. ✅ `figma_get_status` returns `setup.valid: true`

**Cloud Mode:**
1. ✅ **Desktop Bridge plugin** is running in your Figma file with Cloud Mode enabled
2. ✅ Paired via `figma_pair_plugin` (or natural language: "connect to my Figma plugin")

---

## 🔍 Design-Code Parity Tools

### `figma_check_design_parity`

Compare a Figma component's design specs against your code implementation. Produces a scored parity report with actionable fix items.

**When to Use:**
- Before sign-off on a component implementation
- During design system audits to catch drift between design and code
- To verify that code accurately reflects the design spec

**Usage:**
```javascript
figma_check_design_parity({
  fileUrl: 'https://figma.com/design/abc123',
  nodeId: '695:313',
  codeSpec: {
    visual: {
      backgroundColor: '#FFFFFF',
      borderColor: '#E4E4E7',
      borderRadius: 12,
      opacity: 1
    },
    spacing: {
      paddingTop: 24,
      paddingRight: 24,
      paddingBottom: 24,
      paddingLeft: 24,
      gap: 24
    },
    componentAPI: {
      props: [
        { name: 'className', type: 'string', required: false },
        { name: 'children', type: 'ReactNode', required: false }
      ]
    },
    metadata: {
      name: 'Card',
      filePath: 'src/components/card/card.tsx'
    }
  },
  canonicalSource: 'design',
  enrich: true
})
```

**Parameters:**
- `fileUrl` (optional): Figma file URL (uses current URL if omitted)
- `nodeId` (required): Component node ID
- `codeSpec` (required): Structured code-side data with sections:
  - `visual`: backgroundColor, borderColor, borderRadius, opacity, shadow, etc.
  - `spacing`: paddingTop/Right/Bottom/Left, gap, width, height, minWidth, maxWidth
  - `typography`: fontFamily, fontSize, fontWeight, lineHeight, letterSpacing, color
  - `tokens`: usedTokens array, hardcodedValues array, tokenCoverage percentage
  - `componentAPI`: props array (name, type, required, defaultValue, description)
  - `accessibility`: role, ariaLabel, keyboardInteraction, focusManagement, contrastRatio
  - `metadata`: name, filePath, version, status, tags, description
- `canonicalSource` (optional): Which source is truth — `"design"` (default) or `"code"`
- `enrich` (optional): Enable token/enrichment analysis (default: true)

**Returns:**
- `summary`: Total discrepancies, parity score (0-100), counts by severity (critical/major/minor/info), categories breakdown
- `discrepancies`: Array of property mismatches with category, severity, design value, code value, and suggestion
- `actionItems`: Structured fix instructions specifying which side to fix, which Figma tool or code change to apply
- `designData`: Raw Figma data extracted from the component (fills, strokes, spacing, properties)
- `codeData`: The codeSpec as provided
- `ai_instruction`: Structured presentation guide for consistent report formatting

**Parity Score:**
`score = max(0, 100 - (critical×15 + major×8 + minor×3 + info×1))`

**COMPONENT_SET Handling:**
When given a COMPONENT_SET node, the tool automatically resolves to the default variant (first child) for visual comparisons (fills, strokes, spacing, typography). Component property definitions and naming are read from the COMPONENT_SET itself.

---

### `figma_generate_component_doc`

Generate platform-agnostic markdown documentation for a component by merging Figma design data with code-side info. Output is compatible with Docusaurus, Mintlify, ZeroHeight, Knapsack, Supernova, and any markdown-based docs platform.

**When to Use:**
- Generating design system component documentation
- Creating developer handoff documentation
- Building a component reference library

**Usage:**
```javascript
figma_generate_component_doc({
  fileUrl: 'https://figma.com/design/abc123',
  nodeId: '695:313',
  codeInfo: {
    importStatement: "import { Button } from '@mylib/ui'",
    props: [
      { name: 'variant', type: "'primary' | 'secondary' | 'ghost'", required: false, defaultValue: "'primary'", description: 'Visual style variant' },
      { name: 'size', type: "'sm' | 'md' | 'lg'", required: false, defaultValue: "'md'", description: 'Button size' }
    ],
    events: [
      { name: 'onClick', payload: 'React.MouseEvent<HTMLButtonElement>', description: 'Fires when clicked' }
    ],
    usageExamples: [
      { title: 'Basic', code: '<Button>Click me</Button>' },
      { title: 'Destructive', code: '<Button variant="destructive"><Trash2 /> Delete</Button>' }
    ]
  },
  systemName: 'MyDesignSystem',
  includeFrontmatter: true,
  enrich: true
})
```

**Parameters:**
- `fileUrl` (optional): Figma file URL (uses current URL if omitted)
- `nodeId` (required): Component node ID
- `codeInfo` (optional): Code-side documentation info. Read the component source code first, then fill in relevant sections:
  - `importStatement`: Import path
  - `filePath`: Component file path
  - `packageName`: Package name
  - `props`: Array of prop definitions (name, type, required, defaultValue, description)
  - `events`: Array of event definitions (name, payload, description)
  - `slots`: Array of slot/sub-component definitions (name, description)
  - `usageExamples`: Array of code examples (title, code, language)
  - `changelog`: Version history entries (version, date, changes)
  - `variantDefinition`: CVA or variant definition code block (rendered in Implementation section)
  - `subComponents`: Array of composable sub-parts (name, description, element, dataSlot, props)
  - `sourceFiles`: Array of related files (path, role, variants, description) — used for Source Files table and Storybook link detection
  - `baseComponent`: Base component attribution (name, url, description) — e.g., "Built on shadcn/ui Alert"
- `sections` (optional): Toggle individual sections on/off (overview, statesAndVariants, visualSpecs, implementation, accessibility, changelog)
- `outputPath` (optional): Suggested file path for saving
- `systemName` (optional): Design system name for documentation headers
- `enrich` (optional): Enable enrichment analysis (default: true)
- `includeFrontmatter` (optional): Include YAML frontmatter metadata (default: true)
- `history` (optional): Pull an ongoing changelog instead of relying on hand-written `codeInfo.changelog` entries. Both sources are **off by default**, so existing callers are unaffected.
  - `figma` (default `false`): Walk Figma version history and diff each consecutive pair **scoped to this component**, producing one row per version that actually changed it
  - `git` (default `false`): Run `git log` for the component's source files. **Local mode only** — the Cloudflare Worker runtime has no filesystem or git binary
  - `versions` (default `5`, max `20`): How many Figma versions to walk back
  - `includeAutosaves` (default `false`): Include unlabeled Figma auto-saves. Prefers labeled versions, but **auto-falls back to auto-saves when a file has none** (see below), so you rarely need to set this
  - `mode` (`summary` | `standard` | `detailed`, default `standard`): `detailed` names individual component properties and variable bindings instead of counting them
  - `gitLimit` (default `10`, max `50`): How many commits to list
  - `gitPaths` (optional): Explicit paths to log. Defaults to `codeInfo.filePath` plus every `codeInfo.sourceFiles[].path`
  - `repoPath` (optional): Repo directory to run git in. Defaults to the server's working directory

**Returns:**
- `componentName`: Resolved component name
- `markdown`: Complete markdown documentation with frontmatter, overview, states & variants, visual specs, implementation, accessibility sections
- `includedSections`: Which sections were generated
- `dataSourceSummary`: What data sources were available (Figma enriched, code info, variables, styles)
- `historySummary`: Present only when `history` was requested — per-source row counts, API calls made, resolved git paths, and any degradation notes
- `suggestedOutputPath`: Where to save the file
- `ai_instruction`: Guidance for the AI on next steps (saving file, asking user for path)

**COMPONENT_SET Handling:**
Documents the **whole set**, not one variant: colors are listed per variant; spacing, typography and layer structure are compared across every variant (a shared value prints once, differences are attributed to the variant property that drives them — `varies by **Size**`, an *Applies to* column, one anatomy tree per distinct structure). Property definitions are read from the COMPONENT_SET. Hidden layers are included and labeled; gradients, shadows, blurs and opacity are reported; and if the component's tree is deeper than the extraction reaches (8 levels), the document says so rather than presenting itself as complete.

---

#### Component History (`history`)

When either history source is enabled, the generated doc gains a `## History` section in place of the pass-through `## Changelog`:

```javascript
figma_generate_component_doc({
  nodeId: '695:313',
  codeInfo: { filePath: 'src/components/Button/Button.tsx' },
  history: { figma: true, git: true, versions: 10, mode: 'detailed' }
})
```

```markdown
## History

### Design history

| Version | Date | Author | Changes |
|---------|------|--------|---------|
| v1.2 icon slot | 2026-03-01 | carol | Added 1 layer: `Icon`<br>Property `Disabled` added (BOOLEAN) |

### Code history

| Commit | Date | Author | Message |
|--------|------|--------|---------|
| `a1b2c3d` | 2026-03-02 | TJ | feat(button): add icon slot |

### Release notes

| Version | Date | Changes |
|---------|------|---------|
| 2.1.0 | 2026-03-05 | Icon slot support |
```

Any `codeInfo.changelog` entries you pass are still rendered, folded in as **Release notes**. Frontmatter also gains `figmaVersion` / `figmaVersionDate` provenance — kept separate from the code-side `version` semver.

**Cost:** design history costs roughly one API call per version walked (N rows needs N+1 scoped node snapshots). Past-version snapshots are immutable and cached per process, so repeat runs on the same component are nearly free.

**Scoping:** history tracks the **COMPONENT_SET** when the node belongs to one. Variant node IDs churn as variants are added and removed, so the set is the stable identity across versions.

**Labeled versions vs auto-saves:** labeled versions make the best changelog rows, but many real design-system files have none at all — a mature file was verified live with 72 auto-saves and 0 labeled versions. Rather than emit an empty section there, history falls back to auto-saves automatically and says so in a note (`historySummary.design.usedAutosaveFallback`). Auto-save noise is largely absorbed downstream: a version only becomes a row if it actually changed the scoped component — on a real 24-variant Button, 20 version-pairs produced 4 rows. Auto-save rows render as `_(auto-save)_` with the date rather than the raw 19-digit version ID; that ID stays available as `historySummary.design.latestVersionId`.

**Coverage limits** — the generated doc states these inline so an empty table is never misread as "nothing changed":
- Figma's REST version snapshots **omit description and Dev Mode annotation edits**, raw layout/visual properties, and variable *value* changes. Structure (child layers), component property definitions, variable *bindings*, and renames are tracked, at depth 2
- Version-history retention is plan-dependent, so lower tiers expose a shorter window
- Reading version history requires the `file_versions:read` OAuth scope, or the **File versions** Read scope on a Personal Access Token. Without it the section degrades to an explanatory note rather than failing the doc
- `git` history uses `--follow` (renames traced) only when exactly one path is resolved — git supports it for a single pathspec only

---

## 🔗 Code Connect Tools

Map your Figma library to your real code components so Dev Mode and AI code generation use them. The mappings are files in your repo (`.figma.ts` templates plus `figma.config.json`). Generate, map and audit work in Local and Cloud Mode and never run your repo's CLI. Preview, publish and unpublish are Local Mode only: they run the Code Connect CLI installed in your repo, after you confirm. In Local Mode all six are in the `codeconnect` toolset. The [Code Connect guide](/code-connect) covers setup, token scopes and the whole flow.

Figma's public APIs can't read mappings published from another repo or made in Figma's UI, so these tools work from your repo's files.

### `figma_generate_code_connect`

Generate Code Connect template files that map a Figma component or component set to your code component. Reads the component's properties live from Figma (any plan, published or not) and the code component's props from its source, then maps variants, booleans, text, instance swaps, slots and nested connected instances.

**Mode:** Local / Cloud (Cloud: pass `codeSource` and `files`; content is returned, nothing is written)

**Call this tool directly.** It writes files with `write: true`, so `figma_call` won't run it.

**When to Use:**
- Connecting a Figma component to the code component that implements it
- Regenerating a mapping after the component's properties or the code's props changed

**Usage:**
```javascript
// Generate, review the mapping, then write
figma_generate_code_connect({ repoRoot: "/Users/me/acme-ui", targets: [{ nodeId: "42:100" }] })
figma_generate_code_connect({
  repoRoot: "/Users/me/acme-ui",
  targets: [{
    nodeId: "42:100",
    codeComponent: { path: "src/components/Button.tsx", importFrom: "@acme/ui" },
    propMap: [{ figmaProperty: "Size", codeProp: "size", values: [{ figma: "Large", code: "lg" }] }]
  }],
  write: true
})

// Cloud Mode: pass the code component's source and your existing Code Connect files
figma_generate_code_connect({
  targets: [{ figmaUrl: "https://www.figma.com/design/<key>/<name>?node-id=42-100" }],
  codeSource: "export function Button(props: ButtonProps) { … }",
  codeSourcePath: "src/components/Button.tsx",
  files: [{ path: "figma.config.json", content: "{ \"codeConnect\": { \"include\": [\"src/**/*.figma.ts\"] } }" }]
})
```

**Parameters:**
- `targets` (required): 1–25 components. Each: `nodeId` (set, component, variant or instance; omit with one target for the current selection) or `figmaUrl`; `codeComponent` (`path`, `exportName`, `importFrom`, `tagName` for web components; discovered when omitted); `propMap` (per Figma property: `codeProp`, `omit`, or `values` mapping); `outputPath`
- `repoRoot` (Local Mode; defaults to `FIGMA_CODE_CONNECT_ROOT`), `project` (the Code Connect project folder in a monorepo), `configPath`, `configs`
- `files` (optional): inline file contents instead of a repo (Cloud Mode): up to 300 files, 256 KB each, 4 MB total
- `codeSource` / `codeSourcePath` (optional): one component's source text and its repo-relative path
- `format`: `auto` (default), `template` (`.figma.ts`), `react-parser` (legacy `figma.connect`, CLI 1.x only)
- `framework`: `auto`, `react`, `web-components`, `other`. `language`: `ts` or `js`. `label`
- `sourceUrl` (`auto`, `repo`, `relative`), `repoUrl`, `defaultBranch`: what `// source=` holds (a repo link shows in Dev Mode as a link)
- `write` / `overwrite` (Local Mode): write the files; replace existing ones
- `omitDefaultValues` (default true), `nestedInstances` (`connected`, `exposed`, `none`), `typesReference` (`auto`, `never`)
- `manifestPath` (Local Mode) or `manifestJson`: a Custom Elements Manifest; `contractsDir` (Local Mode): recorded mapping decisions
- `fileKey` (optional): the Figma file the targets are in; `includeContext`: include the Figma properties and layers per result

**Returns:** per target: `status` (`generated`, `skeleton`, `error`), `file` (path, content, whether it was written), `mapping` (each property and value), `unmatched` (Figma properties and code props with no counterpart), `nestedInstances`, `warnings`; plus `config` (including a `suggested` config when `include` is missing), `cli` (whether the repo's CLI was found), `summary` and `next`.

**Notes:** it never invents a prop the code doesn't declare. Generated templates use only what the map tool can render. Names from Figma or the repo that contain line breaks or control characters are refused rather than written into a file.

### `figma_get_code_connect_map`

For the instances in a frame (or the current selection), return the code component each one maps to through your repo's Code Connect files, with a snippet rendered from that instance's own property values and the imports it needs.

**Mode:** Local / Cloud (Cloud: pass `files`)

**When to Use:**
- Before writing code from a design, so the code uses your real components
- Checking which code component a Figma instance is

**Usage:**
```javascript
figma_get_code_connect_map({ repoRoot: "/Users/me/acme-ui", nodeId: "120:4" })
// The file isn't open in Figma: read it over REST
figma_get_code_connect_map({ repoRoot: "/Users/me/acme-ui", figmaUrl: "https://www.figma.com/design/<key>/<name>?node-id=120-4" })
```

**Parameters:**
- `nodeId` (default: the selection) or `figmaUrl`; `fileKey` (the file `nodeId` is in); `figmaSource` (`auto`, `bridge`, `rest`)
- `repoRoot` (Local Mode) or `files`; `configs`
- `label` (which label to show when a component has several), `includeNested`, `expandSlots`, `maxInstances` (1–500, default 100)

**Returns:** `instances` (each with its component, property values and `codeConnect`: component name, snippet, imports, `renderStatus`, `approximations`), `unmapped` (components with no Code Connect, with counts), `foundInside` for connected instances inside unmapped ones, `labels`, `notes`.

**Notes:** snippets are rendered locally from your templates, without running any code. Slot contents show as placeholders and anything not exact is listed under `approximations`; `figma_preview_code_connect` gives Figma-rendered snippets in Local Mode. Don't invent components for `unmapped` instances.

### `figma_audit_code_connect`

Check Code Connect for a Figma library against your repo: coverage per label and per `figma.config.json`, and drift.

**Mode:** Local / Cloud (Cloud: pass `files`)

**When to Use:**
- Before publishing
- In CI, to fail a pull request when mappings drift or coverage drops

**Usage:**
```javascript
figma_audit_code_connect({ repoRoot: "/Users/me/acme-ui" })
// CI gate over REST
figma_audit_code_connect({ repoRoot: "/ci/checkout", figmaSource: "rest", libraryFileKey: "<key>", failOn: "error", minCoverage: 80 })
```

**Parameters:**
- `repoRoot` (Local Mode) or `files`; `configs`
- `libraryFileKey` (default: the file most Code Connect files point at), `fileKey`, `figmaSource`
- `label` (audit one label), `checks` (`layers`, `codeProps`, `publishStatus`, `config`; all on by default), `suggest` (default true), `componentsDir`
- `failOn` (`error` default, `warning`, `never`), `minCoverage` (0–100), `maxComponents` (up to 5,000, default 2,000)

**Returns:** `status` (`pass` or `fail`) and `failedBecause`, `coverage` (overall, by label, by config), `mapped`, `unmapped` (with a suggested code counterpart), `private`, `issues` (errors first), `configs`, `notes`, `next`.

**Notes:** drift includes templates pointing at deleted nodes or variants, property names or variant values that no longer exist, missing layers, unpublished components, duplicate mappings, and files Code Connect CLI 2.x would refuse. Read-only and static: it never runs the repo's CLI. Over REST it sees published components only.

### `figma_preview_code_connect`

Render Code Connect snippets on Figma's servers with your repo's `@figma/code-connect` CLI, to see what Dev Mode will show.

**Mode:** Local only

**Call this tool directly.** It runs code from your repo, so `figma_call` won't run it.

**Usage:**
```javascript
figma_preview_code_connect({ repoRoot: "/Users/me/acme-ui", mode: "instances", nodeId: "120:4" })
figma_preview_code_connect({ repoRoot: "/Users/me/acme-ui", mode: "combinations", files: ["src/components/Button.figma.ts"], properties: ["Size"] })
```

**Parameters:**
- `mode` (required): `instances` (the instances in `nodeId` / `figmaUrl` / the selection) or `combinations` (property combinations of the components in `files`)
- `repoRoot`, `project`, `configPath`, `label`
- Instances: `nodeId`, `figmaUrl`, `fileKey`, `maxRuns` (up to 20, default 10), `budgetMs` (10–120 s, default 60 s)
- Combinations: `files` (up to 20), `properties` (up to 10 names to vary), `maxCombinations` (up to 500, default 100), `unique` (default true)

**Returns:** `results` (snippet, language, `renderedBy`: `figma` or `local`, `approximations`), `skipped`, `budget`, `notes`, and the scrubbed CLI `log`.

**Notes:** runs the CLI installed in your repo with `FIGMA_ACCESS_TOKEN` from the server's environment and sends the template source and property values to Figma (`api.figma.com`). The first run asks you to trust that CLI. Values with commas or line breaks, nested-instance overrides and slot contents can't be passed to the CLI, so those snippets are marked approximate. Needs CLI 1.5 or later.

### `figma_publish_code_connect`

Publish your repo's Code Connect files to Figma with the repo's own `@figma/code-connect` CLI (never downloaded).

**Mode:** Local only

**Call this tool directly.** It replaces published Dev Mode snippets, so `figma_call` won't run it.

**Usage:**
```javascript
// 1. Dry run (the default): parse, lint, get a planId. No token used.
figma_publish_code_connect({ repoRoot: "/Users/me/acme-ui" })
// 2. Publish: the same arguments plus dryRun: false and the planId. You confirm in a dialog.
figma_publish_code_connect({ repoRoot: "/Users/me/acme-ui", dryRun: false, planId: "ccp_1a2b3c4d5e6f7a8b9c0d" })
```

**Parameters:**
- `repoRoot`, `project`, `configPath`, `files` (up to 200; default: every file the project's `include` matches), `label`
- `dryRun` (default true), `planId` (required with `dryRun: false`)
- `force` (also replace mappings made in Figma's UI), `batchSize`, `allowUnreadableFiles`
- `lint` (default true), `ignoreLintErrors`, `fileKey` (lint only docs pointing at that file)

**Returns:** `planId`, `docs` and `count`, `config` (including the keys dropped from the config the CLI gets), `skipped`, `unreadable`, `lint`; after a real run, `publish` with `ok` (true only when every doc was published), `published`, `failed`, `uiConflicts`, `unreported`, `validationFailures` and, on a Professional plan, `activeSelection`; plus `warnings`, `exitCode`, the scrubbed `log` and `next`.

**Notes:** the real run refuses with `CC_PLAN_MISMATCH` if the files, the arguments or the CLI changed since the dry run, and with `CC_LINT_BLOCKED` when docs have lint errors or couldn't be linted against Figma at that moment. Plans last 30 minutes in this server session. Publishing replaces the published snippets for those components and labels for everyone using the library. On a Professional plan, the first publish sets the plan's active library and framework. The token needs **Code Connect: Write** and **File content: Read**; it is never put on a command line or returned.

### `figma_unpublish_code_connect`

Remove published Code Connect from Figma with the repo's `@figma/code-connect` CLI: every component in your Code Connect files, or one component and label.

**Mode:** Local only

**Call this tool directly.** It deletes published mappings, so `figma_call` won't run it.

**Usage:**
```javascript
figma_unpublish_code_connect({ repoRoot: "/Users/me/acme-ui", mode: "files" })
figma_unpublish_code_connect({ repoRoot: "/Users/me/acme-ui", mode: "node", figmaUrl: "https://www.figma.com/design/<key>/<name>?node-id=42-100", label: "React" })
// Then the same arguments plus dryRun: false and the planId
```

**Parameters:**
- `mode` (required): `files` or `node`
- `repoRoot`, `project`, `configPath`; `files` (files mode, up to 200); `figmaUrl` and `label` (node mode; `label` is required there)
- `dryRun` (default true), `planId` (required with `dryRun: false`)

**Returns:** `planId`, `targets` (what would be or was removed) and `count`; after a real run, `unpublish` with `ok`, `deleted`, `failed` and `noneFound`; plus `exitCode`, the scrubbed `log` and `next`.

**Notes:** node mode removes whatever is published for that node and label, which may have come from another repo or from Figma's UI. Files mode can be undone by publishing the files again.

---

## 💬 Comment Tools

### `figma_get_comments`

Get comment threads on a Figma file. Each result is a root comment with its replies, sorted by latest activity, in a compact format by default.

**When to Use:**
- Reviewing feedback threads on a design file
- Checking for open comments on one component before a release
- Retrieving comment IDs to reply to or delete

**Usage:**
```javascript
figma_get_comments({
  fileUrl: 'https://figma.com/design/abc123',
  node_id: '695:313',        // threads on this node and anything inside it
  since: '2026-10-01',
  limit: 30
})
```

**Parameters:**
- `fileUrl` (optional): Figma file URL (uses current URL if omitted). A `node-id` in the URL does not filter comments; pass `node_id`.
- `as_md` (optional): Return comment message bodies as markdown (default: false)
- `include_resolved` (optional): Include resolved threads (default: false)
- `node_id` (optional): Only threads pinned to this node (`695:313` or `695-313`)
- `include_nested` (optional): With `node_id`, also match threads pinned to nodes inside it (default: true)
- `thread_id` (optional): Only the thread containing this comment ID (root or reply), even if resolved
- `since` (optional): ISO date/time; only threads with activity at or after it
- `limit` (optional): Maximum threads to return, 1–200 (default: 30)
- `offset` (optional): Threads to skip, for paging (default: 0)
- `format` (optional): `compact` (default) or `full` for raw Figma API comment objects

**Returns:**
- `comments`: Threads. Compact threads have `id`, `author`, `created_at`, `message`, `node_id`, `resolved_at`, `reactions` (counts by emoji) and `replies`.
- `summary`: `total`, `active` and `resolved` thread counts; `comments_total` (every comment, including replies); `matched` (threads that passed the filters); `returned`, `offset` and `has_more` for paging

---

### `figma_post_comment`

Post a comment on a Figma file, optionally pinned to a specific design node. Supports replies to existing threads.

**When to Use:**
- After `figma_check_design_parity` to notify designers of drift
- Leaving feedback on specific components or elements
- Replying to an existing comment thread

**Usage:**
```javascript
// Pin a comment to a specific node
figma_post_comment({
  fileUrl: 'https://figma.com/design/abc123',
  message: 'Border-radius in code uses 8px but Figma shows 6px. Please update.',
  node_id: '695:313'
})

// Reply to an existing comment thread
figma_post_comment({
  fileUrl: 'https://figma.com/design/abc123',
  message: 'Fixed in the latest push.',
  reply_to_comment_id: '1627922741'
})
```

**Parameters:**
- `fileUrl` (optional): Figma file URL (uses current URL if omitted)
- `message` (required): The comment message text
- `node_id` (optional): Node ID to pin the comment to (e.g., `'695:313'`)
- `x` (optional): X offset for comment placement relative to the node
- `y` (optional): Y offset for comment placement relative to the node
- `reply_to_comment_id` (optional): ID of an existing comment to reply to

**Returns:**
- `comment`: Created comment object with `id`, `message`, `created_at`, `user`, `client_meta`

<Warning>
**@mentions are not supported via the API.** Including `@name` in the message renders as plain text, not a clickable Figma mention tag. Clickable @mentions with notifications are a Figma UI-only feature. To notify specific people, share the comment link or use Figma's built-in notification system.
</Warning>

---

### `figma_delete_comment`

Delete a comment from a Figma file by its comment ID.

**When to Use:**
- Cleaning up test or outdated comments
- Removing resolved feedback after fixes are confirmed
- Managing comment threads programmatically

**Usage:**
```javascript
figma_delete_comment({
  fileUrl: 'https://figma.com/design/abc123',
  comment_id: '1627922741'
})
```

**Parameters:**
- `fileUrl` (optional): Figma file URL (uses current URL if omitted)
- `comment_id` (required): The ID of the comment to delete (get IDs from `figma_get_comments`)

**Returns:**
- `success`: Boolean indicating deletion success
- `deleted_comment_id`: The ID that was deleted

---

## 📝 Annotation Tools

Annotation tools require the Desktop Bridge plugin to be running in Figma. Annotations are distinct from comments: they are node-level design specs that can pin specific properties (fills, width, typography, etc.) and support markdown-formatted labels. Designers use them to communicate animation timings, accessibility requirements, interaction specs, and other implementation details.

### `figma_get_annotations`

Read annotations from a Figma node. Annotations are designer-authored specs attached to nodes — they can include notes (plain text or markdown), pinned design properties (fills, width, fontSize, etc.), and category labels.

**Mode:** Local / Cloud

**When to Use:**
- Discovering designer specs on a component before implementation
- Reading animation timings, interaction behaviors, or accessibility requirements
- Getting all annotations across a component tree for documentation

**Usage:**
```javascript
// Read annotations from a component
figma_get_annotations({ nodeId: '695:313' })

// Read annotations from a component and all its children
figma_get_annotations({ nodeId: '695:313', include_children: true, depth: 3 })
```

**Parameters:**
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `nodeId` | string | Yes | Node ID to read annotations from (e.g., '695:313') |
| `include_children` | boolean | No | Also read annotations from child nodes (default: false) |
| `depth` | number | No | How many levels deep to traverse when include_children is true (default: 1, max recommended: 5) |

**Returns:**
- `nodeId`, `nodeName`, `nodeType`: The target node info
- `annotations`: Array of annotations with `label`, `labelMarkdown`, `properties` (pinned design properties), `categoryId`, `categoryName`
- `annotationCount`: Number of annotations on this node
- `children`: (when include_children=true) Array of child nodes with their annotations
- `childAnnotationCount`: Total annotations across children
- `availableCategories`: List of annotation categories in the file

### `figma_set_annotations`

Write or clear annotations on a Figma node. Supports plain text labels, rich markdown labels, pinned design properties, and annotation categories. This operation is undoable in Figma (Cmd+Z).

**Mode:** Local / Cloud

**When to Use:**
- Documenting animation timings and easing curves on components
- Adding accessibility requirements to design nodes
- Communicating implementation notes from design reviews
- Clearing outdated annotations after implementation is complete

**Usage:**
```javascript
// Write annotations with markdown and pinned properties
figma_set_annotations({
  nodeId: '695:313',
  annotations: [
    { label: 'Supports keyboard navigation via Tab and Enter' },
    {
      labelMarkdown: '**Animation:** Press uses `ease-out` with `150ms`',
      properties: [{ type: 'fills' }, { type: 'padding' }],
      categoryId: '1026:1'
    }
  ]
})

// Append to existing annotations
figma_set_annotations({
  nodeId: '695:313',
  annotations: [{ label: 'Min touch target: 44x44px' }],
  mode: 'append'
})

// Clear all annotations
figma_set_annotations({ nodeId: '695:313', annotations: [] })
```

**Parameters:**
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `nodeId` | string | Yes | Node ID to write annotations to (e.g., '695:313') |
| `annotations` | array | Yes | Array of annotation objects (see below). Pass `[]` to clear all annotations. |
| `mode` | string | No | `replace` (default) overwrites all existing annotations. `append` adds to existing. |

**Annotation object fields:**
| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `label` | string | No | Plain text annotation label |
| `labelMarkdown` | string | No | Rich text with markdown (bold, italic, links, lists, code, headers) |
| `properties` | array | No | Array of `{ type: string }` for pinned properties (e.g., `fills`, `width`, `fontSize`) |
| `categoryId` | string | No | Annotation category ID (use `figma_get_annotation_categories` to list) |

**Returns:**
- `success`: Boolean indicating write success
- `nodeId`: The target node ID
- `nodeName`: The node name
- `annotationCount`: Number of annotations after the operation
- `mode`: The write mode used

> **Note:** Pinned properties must be valid for the node type. For example, `cornerRadius` works on COMPONENT nodes but not on COMPONENT_SET nodes. Use `figma_get_annotation_categories` to discover valid category IDs.

### `figma_get_annotation_categories`

List available annotation categories in the current Figma file. Categories group annotations by purpose (e.g., interactions, accessibility, development notes).

**Mode:** Local / Cloud

**When to Use:**
- Discovering available categories before creating annotations
- Listing category IDs for use with `figma_set_annotations`

**Usage:**
```javascript
figma_get_annotation_categories()
// Returns: { categories: [{ id: '1026:0' }, { id: '1026:1' }, ...] }
```

**Parameters:** None

**Returns:**
- `categories`: Array of `{ id, name }` category objects

### Annotations Workflow

| Use Case | Tool |
|----------|------|
| Discover designer specs on a component | `figma_get_annotations` |
| Get all annotations across a component tree | `figma_get_annotations` (with `include_children: true`) |
| Document animation timings and interaction behaviors | `figma_set_annotations` |
| Add accessibility requirements to components | `figma_set_annotations` |
| Clear outdated annotations after implementation | `figma_set_annotations` (with `annotations: []`) |
| List annotation categories for organizing notes | `figma_get_annotation_categories` |
| Generate component docs including annotations | `figma_generate_component_doc` |

---


## 🖼️ Image Tools

### `figma_set_image_fill`

Set an image fill on one or more Figma nodes. Accepts base64-encoded image data or (in Local Mode) an absolute file path.

**Mode:** Local / Cloud

**When to Use:**
- Applying photos, illustrations, or textures to frames and shapes
- Setting hero images, avatars, or background images
- Replacing placeholder images with real assets

**Usage:**
```javascript
// Base64 image data
figma_set_image_fill({
  nodeIds: ["123:456", "789:012"],
  imageData: "iVBORw0KGgo...",  // base64-encoded PNG or JPEG
  scaleMode: "FILL"
})

// File path (Local Mode only)
figma_set_image_fill({
  nodeIds: ["123:456"],
  imageData: "/tmp/hero-image.jpg",
  scaleMode: "FIT"
})
```

**Parameters:**
- `nodeIds` (required): Array of node IDs to apply the image fill to
- `imageData` (required): Base64-encoded image data (JPEG/PNG), or an absolute file path starting with `/` (Local Mode only)
- `scaleMode` (optional): How the image fills the node — `"FILL"` (default), `"FIT"`, `"CROP"`, or `"TILE"`

**Returns:**
- `imageHash`: Figma's internal hash for the created image
- `updatedCount`: Number of nodes successfully updated
- `nodes`: Array of updated node IDs and names

---

## 📥 Import & Export Tools

Bring SVG icons, illustrations, images and web pages into Figma, and export what code needs. They all run through the Desktop Bridge plugin (no plugin re-import, no token except for export links). In Local Mode they are in the `assets` toolset. The [Import & Export guide](/import-export) walks through the workflows.

### `figma_import_svg`

Import SVG markup as editable vector layers: one SVG or a batch, and in Local Mode `.svg` files or a whole folder. Makes icon components and variant sets, binds color to a COLOR variable, and updates existing icons in place on re-import. Also how the AI draws a new icon or illustration: it writes the SVG and imports it.

**Mode:** Local / Cloud (Cloud: inline markup only, up to 100 SVGs per call)

**Call this tool directly.** It can replace component artwork, so `figma_call` won't run it.

**When to Use:**
- Adding icons, logos and illustrations, or drawing new ones
- Turning an icon folder into components and variant sets bound to your icon color token
- Re-syncing icons after they change in code, so every instance updates

**Usage:**
```javascript
// An icon folder → variant sets, color bound to a token
figma_import_svg({
  directory: "/Users/me/app/src/icons",      // Local Mode only
  recursive: true,
  variants: { pattern: "{Size}/{Style}/{name}" },
  namePrefix: "Icon/",
  color: { variable: "icon/default" }
})

// Re-sync after icons changed in code: the same call. Changed icons update in place
// (instances follow); unchanged ones are skipped. You're asked first when an icon
// has instances or the library is published, and a restore version is saved.
figma_import_svg({ directory: "/Users/me/app/src/icons", recursive: true, variants: { pattern: "{Size}/{Style}/{name}" }, namePrefix: "Icon/", color: { variable: "icon/default" } })
// Preview first with dryRun: true (reports updates and the question a real run would ask)

// Draw an icon: the AI writes the SVG
figma_import_svg({
  svgs: [{ name: "rocket", markup: "<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\">…</svg>" }],
  asComponent: true, size: 24, namePrefix: "Icon/", color: { variable: "icon/default" }, flatten: true
})
```

**Parameters:**
- `svgs` (optional): `[{ markup, name?, description? }]`, up to 200 (16 MB total). Cloud Mode: up to 100
- `paths` / `directory` (optional, Local Mode only): absolute `.svg` file paths, or a folder; `recursive` (up to 6 levels), `offset` and `limit` page through a big folder (`remaining.nextOffset` in the response)
- `name`, `namePrefix`, `description` (optional): names and component descriptions
- `parentId`, `x`, `y` (optional): where the result goes. Default: clear space on the current page (Slides: the focused slide)
- `size` (optional): fit inside `size × size`; with `asComponent`, the component frame is exactly that size, art centered. `width` / `height` fit one side. `scaleStrokes` (default true)
- `asComponent` (optional): one component per SVG (Design files only). `flatten`: merge an icon into one vector so later updates keep instance overrides
- `variants` (optional): `{ pattern, axes? }`. `{name}` plus one `{Axis}` per variant property, e.g. `{name}-{Size}` or `{Size}/{Style}/{name}`
- `color` (optional): `variable` (local, by name or id), `variableKey` (library), or `value` (literal); `apply` (`auto`, `currentColor`, `all`); `targets` (`fills`, `strokes`)
- `onExisting` (optional): `update` (default), `skip`, `duplicate`. `keepOverrides`: only update icons whose layer structure is unchanged. `force`: re-apply unchanged artwork. `matchScope`: `file` (default) or `page`
- `layout` (optional): `container` (`auto`, `section`, `frame`, `none`), `containerName`, `columns`, `gap`, `padding`
- `focus` (default true), `dryRun`, `resumeRunId` (continue an interrupted run), `verbose`
- `fileKey` (optional, Local Mode only): run in another open file

**Returns:** `summary` counts, `items` (failed, conflicting, skipped and updated first, each with its reason), compact `created` and `unchanged` lists, `componentSets`, `container`, `restorePoint` (when a version was saved), `remaining` (paging), `incomplete` (when the run stopped early, with a `runId`) and a `hint` naming the node to screenshot.

**Notes:** scripts, event handlers, `foreignObject` and external links are removed before Figma sees the markup. FigJam and Slides import plain vectors (no components; FigJam has no variables, so use `color.value` there). Dev Mode is read-only.

---

### `figma_import_image`

Import PNG, JPEG or GIF images: as new layers with an image fill, or as the fill of existing layers. Base64 data (a `data:` URL is fine), or in Local Mode file paths and folders.

**Mode:** Local / Cloud (Cloud: base64 only, up to 50 images per call)

**Usage:**
```javascript
// New layers at the image's size; a @2x file is placed at 1x
figma_import_image({ images: [{ path: "/Users/me/app/public/hero@2x.png" }] })   // Local Mode

// A folder of photos in a grid, each 320 wide
figma_import_image({ directory: "/Users/me/app/public/team", width: 320 })      // Local Mode

// Into existing layers
figma_import_image({ images: [{ data: "iVBORw0KGgo…", nodeIds: ["12:40", "12:41"] }], scaleMode: "CROP" })
```

**Parameters:**
- `images` (optional): `[{ data? | path?, name?, nodeIds? }]`, up to 100 (32 MB of base64 in total). `nodeIds` puts that image into those layers' fills
- `directory`, `recursive`, `offset`, `limit` (optional, Local Mode only): import a folder's `.png`, `.jpg`, `.jpeg` and `.gif` files
- `nodeIds` (optional): with exactly one image, same as `images[0].nodeIds`
- `parentId`, `x`, `y` (optional): where new layers go
- `width`, `height`, `fit` (`contain` default, `exact`), `density` (default from an `@2x`/`@3x` name, else 1)
- `scaleMode` (optional): `FILL` (default), `FIT`, `CROP`, `TILE`
- `nodeType` (optional): `rectangle` (default) or `frame`
- `layout`, `focus`, `dryRun`, `resumeRunId`, `verbose`, `fileKey` (Local Mode only): as in `figma_import_svg`

**Returns:** `summary`, `items` (failed and filled first), compact `created` rows with each `imageHash`, `container`, `remaining`, `incomplete` and a `hint`.

**Notes:** up to 8 MB and 4096 px per side per image. The type is read from the bytes: WebP, HEIC, AVIF, BMP, TIFF and SVG are refused with a message (use `figma_import_svg` for SVG). Layers that are filled aren't moved or selected.

---

### `figma_import_html`

Capture a web page, a localhost dev server or an HTML string as editable layers in the open Design file. The page renders in headless Chrome at 1–4 viewport widths; each width becomes a frame, side by side in a new Section. Containers get auto layout only where a simulation of Figma's layout reproduces the rendered positions (flexbox, grid, stacked blocks, inline rows); the rest keep absolute positions. Text, images, inline SVG, gradients, borders, radii and shadows come across editable, and values that match the file's variables, text styles and effect styles are bound to them.

**Mode:** Local / Cloud (Cloud: public http(s) URLs and HTML strings only, private and loopback addresses refused, up to 6 frames per call, daily quota per sign-in token)

It only adds a new import and never changes existing layers, so `figma_call` can run it in Local Mode.

**When to Use:**
- Recreating a live page or your localhost app in Figma as a starting point for design work
- Capturing a state (open menu, hover, filled form, dark mode, phone width) as a frame
- Measuring how much of a built page uses the design system's tokens, and listing the values that don't

**Usage:**
```javascript
// Preview without writing: layer counts, outline, fonts, token coverage
figma_import_html({ url: "https://example.com/pricing", viewports: [{ width: 1440 }, { width: 390 }], dryRun: true })

// Import two parts of a page as separate frames, without the chat widget
figma_import_html({ url: "http://localhost:3000/", selectors: [".hero", "#pricing"], exclude: ["#intercom-container"] })

// A state: open the menu first, capture in dark mode
figma_import_html({
  url: "http://localhost:5173/",
  actions: [{ type: "click", selector: "[aria-label=Menu]" }],
  colorScheme: "dark"
})

// An HTML string with relative assets, matched against library variables too
figma_import_html({ html: "<!doctype html>…", baseUrl: "https://example.com/", designSystem: { sources: ["local", "library"] } })
```

**Parameters:**
- `url` or `html` (one of them): http(s) URL (Local Mode also allows localhost/LAN and `file://` inside `FIGMA_HTML_IMPORT_FILE_ROOTS`), or an HTML document up to 5 MB. `baseUrl` (with `html`): base for relative URLs
- `viewports` (optional): 1–4 of `{ width, height?, name?, deviceScaleFactor?, mobile? }`. Default `[{ width: 1440 }]`; widths under 768 emulate a phone
- `colorScheme` (optional): `light` (default) or `dark`
- `fullPage`, `maxHeight`, `expandScrollContainers` (optional): how much height to capture (default the full page, up to 16,000 px)
- `selectors`, `selectorAll`, `exclude`, `hideOverlays` (optional): capture elements as separate frames, leave elements out, hide cookie banners and modals (default on)
- `actions` (optional): up to 20 `hover`, `click`, `focus`, `type`, `press`, `wait`, `waitFor`, `scrollTo` steps before capture. Typing into password and payment fields is refused
- `waitForSelector`, `settleMs`, `javascript`, `freezeAnimations` (optional): loading and timing
- `autoLayout` (optional): `exact` (default: within 1 px), `relaxed` (4 px), `off`
- `simplify`, `images`, `rasterizeUnsupported`, `maxLayers` (optional): structure, image handling, screenshots of what Figma can't represent, layer budget per frame (4,000 default; Cloud caps at 3,000)
- `designSystem` (optional): `mode` (`bind` default, `report`, `off`), `sources` (`["local"]` default; add `"library"` to import and match library variables), `allowLibraryImport`, `colorTolerance`, `lengthTolerance`, `bindSizes`, `bindOnNameMatch`, `textStyles`, `effectStyles`, `modes`, `maxLibraryVariables`
- `fontFallback`, `fontMap` (optional): font substitutes
- `placement` (optional): `parentId` (page, section or frame), `x`, `y`, `section`, `name`
- `verifyFidelity`, `includeReferenceScreenshot` (optional): compare with the browser screenshot
- `timeoutMs`, `totalTimeoutMs` (optional): per viewport (default 45 s) and per call (default 5 minutes Local, 4 minutes Cloud)
- `onError` (optional): `cleanup` (default: remove a partial import) or `keep`
- `dryRun` (optional): analyze without writing to Figma
- `fileKey` (optional, Local Mode only): build in another open file

**Returns:** JSON with `container` (its `createdByImport` says whether deleting it removes exactly the import), `frames` (node ids, sizes, layer counts, `autoLayoutFrames`/`absoluteFrames`, `layoutFallbacks`, optional `fidelity`), `fonts.used` and `fonts.substitutions`, `tokens` (`coverage` per bucket, `unmatched`, `drift`, `ambiguous`, `libraries`, `note`), `warnings`, `timing`, and `outline` in dry runs.

**Notes:** each call adds another import, so after a timeout or error check the canvas before retrying. Report `tokens.unmatched` as gaps instead of creating tokens. The import is plain frames, not component instances. Local Mode needs Chrome, Chromium, Edge or Brave installed (`FIGMA_HTML_IMPORT_BROWSER` picks one); signed-in pages can be captured in your own Chrome with `FIGMA_HTML_IMPORT_CDP_URL` (attach mode). Layer names and text come from the page and are treated as data. See the [Import & Export guide](/import-export#web-pages-and-html) and [Security](/security#web-page-capture).

---

### `figma_export_assets`

Export layers for code: PNG, JPG, SVG or PDF renders of up to 50 nodes, the SVGs of icon and logo layers found inside them, and the original image files behind image fills. Renders come from the live file through the Desktop Bridge: any plan, no token, unsaved changes included.

**Mode:** Local / Cloud (Cloud: `inline` or `urls`)

**Call this tool directly.** It writes files (and can replace them with `overwrite: true`), so `figma_call` won't run it.

**When to Use:**
- Writing icons as code-ready SVGs into a repo
- Exporting the icons, logos and photos used in a screen
- Exporting with each layer's Export panel settings, in batches
- Getting downloadable links from Cloud Mode
- Rendering frames as they looked at a past version (`versionId`), for before/after comparisons

**Usage:**
```javascript
// Icons as code-ready SVGs, one file per icon, one subfolder per set
figma_export_assets({
  nodeIds: ["12:39"],                 // an icon set, or a frame of icons
  vectors: "only",                    // each icon inside it as its own SVG (vectors are always SVG)
  svg: { currentColor: true, removeSize: true },
  outputDir: "/Users/me/app/src/icons",
  fileName: "{set}/{variant}"
})
// format: "SVG" on the set itself gives one SVG of the whole set; pass variant ids for single icons

// The icons and logos inside a screen, plus the screen render
figma_export_assets({ nodeIds: ["40:2"], vectors: "include", outputDir: "/Users/me/app/src/assets" })

// Only the original photos behind image fills
figma_export_assets({ nodeIds: ["40:2"], images: "only", outputDir: "/Users/me/app/public/img" })

// Cloud Mode: Figma-hosted links
figma_export_assets({ nodeIds: ["40:2", "40:7"], format: "PNG", scale: 2, output: "urls" })

// A frame as it looked at a past version (id from figma_get_file_versions): links only
figma_export_assets({ nodeIds: ["40:2"], versionId: "2332825592044334783", format: "PNG", scale: 2 })
```

**Parameters:**
- `nodeIds` (optional): up to 50. Default: the current selection
- `format` (optional): `PNG`, `JPG`, `SVG`, `PDF`. Omit to use each node's Export panel settings (PNG 1x when it has none)
- `scale` (0.01–4), `width`, `height` (optional, PNG/JPG, one of them)
- `svg` (optional): `outlineText`, `includeIds`, `simplifyStroke`, `currentColor` (single-color SVGs use `currentColor`), `removeSize` (keep only the `viewBox`)
- `contentsOnly`, `useAbsoluteBounds`, `colorProfile` (optional): as in Figma's export
- `vectors` (optional): `none` (default), `include`, `only`: SVGs of the vector layers inside the nodes (icons, logos), deduplicated by main component
- `images` (optional): `none` (default), `include`, `only`: original image files from image fills. `imageHashes` exports images by hash
- `output` (optional): `files` (Local Mode default), `inline` (Cloud Mode default), `urls` (needs a Figma token; renders the last saved version; links expire)
- `outputDir` (optional, Local Mode only): absolute folder. Default: a new folder in the OS temp directory
- `fileName` (optional): template without extension. Tokens `{name}`, `{path}`, `{leaf}`, `{set}`, `{variant}`, `{id}`, `{page}`; `/` makes subfolders. Default `{name}`
- `overwrite` (optional): replace existing files (default false: existing files are skipped)
- `inlineSvgKB` (optional): SVG text budget for `inline` (default 96, up to 512)
- `fileKey` (optional, Local Mode only): export from another open file
- `versionId` (optional): render the nodes as they were at this saved version: an `id` from `figma_get_file_versions`, or the `version-id` value of a version link. Implies `output: "urls"`, needs `nodeIds`, and can't be combined with `vectors`, `images` or `imageHashes`. Names and Export settings are read at that version, so a node deleted since still exports. With `fileKey`, the Desktop Bridge isn't needed. See [Past versions](/import-export#past-versions)

**Returns:** JSON with `assets`, `vectors` and `images` (each with path, link or inline data reference, size and bytes), `skipped` with reasons, `notes`, `incomplete` and `totals`. With `output: "inline"`, PNG/JPG images follow as image content blocks and small PDFs as embedded resources.

**Notes:** to just look at a design, use `figma_capture_screenshot`. Files are written only inside `outputDir`, never through symbolic links.

---

## 🔍 Accessibility Tools

Three tools provide full-spectrum accessibility coverage across design and code — without maintaining a rule database. Design-side checks are bounded by Figma's API; code-side checks delegate to axe-core (Deque).

### `figma_lint_design`

Run comprehensive WCAG 2.2 accessibility and design quality checks on the current page or a specific node tree. Returns categorized findings with severity levels.

**Mode:** Local / Cloud

**When to Use:**
- Checking designs for WCAG accessibility compliance (14 checks)
- Finding hardcoded colors that should use design tokens
- Detecting detached components, missing focus variants, color-only states
- Auditing heading hierarchy, reading order, reflow readiness
- Pre-handoff quality checks

**Usage:**
```javascript
// Lint the current page for all issues
figma_lint_design()

// Only WCAG accessibility checks (14 rules)
figma_lint_design({
  rules: ["wcag"]
})

// Only design system hygiene
figma_lint_design({
  rules: ["design-system"]
})

// Specific rules only
figma_lint_design({
  rules: ["wcag-contrast", "wcag-focus-indicator", "wcag-image-alt"],
  maxFindings: 50
})

// Lint a specific node tree
figma_lint_design({
  nodeId: "123:456",
  maxDepth: 5
})
```

**Parameters:**
- `nodeId` (optional): Node ID to lint (defaults to current page)
- `rules` (optional): Rule filter — default `["wcag", "design-system", "layout"]`; also `["best-practice"]`, `["all"]`, or specific rule IDs
- `maxDepth` (optional): Maximum tree depth to traverse (default: 10). When it stops the walk, the result says so in `skipped`
- `maxFindings` (optional): Maximum findings before stopping (default: 100)

**Rule Groups:**

| Group | Rules | What It Checks |
|-------|-------|---------------|
| `wcag` | 14 rules (see below) | WCAG accessibility compliance |
| `design-system` | `hardcoded-color`, `no-text-style`, `default-name`, `detached-component`, `token-misuse` | Design system hygiene |
| `layout` | `no-autolayout`, `empty-container` | Layout quality |

Each finding includes a `wcagLevel` field (`a`, `aa`, or `best-practice`) so teams can filter by their target conformance level.

**Individual Rules:**

| Rule | Severity | Level | Description |
|------|----------|-------|-------------|
| `wcag-contrast` | critical | AA | Text contrast below 4.5:1 (3:1 for large text ≥24px or ≥18.5px bold) |
| `wcag-non-text-contrast` | critical | AA | UI component/graphical object below 3:1 against background. A placed instance is checked as the component it is, whatever its layer was renamed to |
| `wcag-color-only` | critical | A | Information conveyed only through color (no icon/border indicator) |
| `wcag-target-size` | critical | AA | Interactive elements smaller than 24x24px |
| `wcag-focus-indicator` | critical | AA | Interactive component missing a focus variant, or a focus variant with no ring, outline or shadow (on the variant or its layers) that its non-focus state doesn't already have — blocker for keyboard users |
| `wcag-disabled-no-context` | info | Best practice | A component set with disabled variants whose description gives no guidance on explaining a disabled state where it's used (helper text, or a tooltip on an `aria-disabled` control). Reported once per set; native `disabled` conforms to WCAG. |
| `wcag-text-size` | warning | best-practice | Text below 12px (readability best practice — WCAG 1.4.4 is about zoom support, not minimum size) |
| `wcag-letter-spacing` | warning | best-practice | Negative letter spacing harms readability |
| `wcag-image-alt` | warning | A | Image fills without description annotation |
| `wcag-heading-hierarchy` | warning | A | Heading levels skip (e.g., H1 → H3). Levels are read only where the design states them: `H2` / `Heading 3` in a layer, text style or component name, or a `Level` property. Never guessed from font size |
| `wcag-reflow` | warning | AA | Fixed-position frames; content must support 320px min width (400% zoom on 1280px) |
| `wcag-reading-order` | warning | A | Layer order doesn't match visual reading order |
| `wcag-line-height` | info | best-practice | Line height below 1.5x (WCAG 1.4.12 requires supporting user overrides, not specific defaults) |
| `wcag-paragraph-spacing` | info | best-practice | Paragraph spacing below 2x font size (same — about user override support) |
| `token-misuse` | warning | — | Variable name prefix doesn't match usage (e.g., bg/* token as text fill) |
| `hardcoded-color` | warning | — | Solid fills not bound to a variable or style |
| `no-text-style` | warning | — | Text nodes without an applied text style |
| `default-name` | warning | — | Layers with generic Figma names (`Frame 12`). Instances are exempt: one named after its component is correctly named |
| `detached-component` | warning | — | Frames Figma records as detached from an instance (`detachedFrom` names the component). A `/` in a frame's name is not a signal |
| `no-autolayout` | warning | — | Frames with 2+ children without auto-layout |
| `empty-container` | info | — | Frames with zero children |

**Returns:**
```json
{
  "rootNodeId": "0:1",
  "rootNodeName": "My Page",
  "nodesScanned": 142,
  "categories": [
    {
      "rule": "wcag-contrast",
      "severity": "critical",
      "count": 3,
      "description": "Text does not meet WCAG AA contrast ratio",
      "nodes": [
        { "id": "I5:1;1:2", "name": "label", "type": "TEXT", "path": "Toolbar > Button > label", "definedBy": "Button",
          "ratio": "2.3:1", "required": "4.5:1", "fg": "#AAAAAA", "bg": "#FFFFFF" }
      ]
    }
  ],
  "summary": {
    "critical": 3,
    "warning": 8,
    "info": 1,
    "total": 12
  },
  "designSystemIssues": {
    "note": "Layers inside component instances…",
    "total": 2,
    "items": [
      { "component": "Kbd", "rule": "no-text-style", "severity": "warning", "layer": "⌘", "type": "TEXT", "count": 2, "nodeIds": ["I8:1;16:6", "I8:2;16:6"] }
    ]
  },
  "skipped": { "hiddenLayers": 4 }
}
```

**Reading the result:**
- Every finding carries the node's `type` and its `path` from the linted root. `definedBy` names the component that defines the node: the instance's own component, or the nearest enclosing instance's for a layer inside one. A finding with `definedBy` is fixed in that component (or by picking another variant), not by overriding the instance.
- `designSystemIssues` holds the naming, style and layout findings (`design-system` and `layout` rules) on layers **inside** component instances, once per component layer with a `count`. They can't be fixed from the instance, so they aren't in `categories` or `summary`. A value that was overridden on the instance stays in `categories` with `overriddenOnInstance: true`. WCAG findings always stay in `categories`.
- Hidden layers aren't rendered and aren't linted (`skipped.hiddenLayers`), except layers hidden inside a component definition you lint directly. `skipped.belowMaxDepth` counts layers whose children weren't visited because of `maxDepth`.
- `notes` says when a rule couldn't check something, e.g. headings that state no level.

**Natural language triggers:**
- "Check my design for accessibility issues"
- "Lint this page"
- "Find hardcoded colors"
- "Are there any detached components?"
- "Run a WCAG contrast check"
- "Audit the design quality"

### `figma_audit_component_accessibility`

Deep accessibility audit for a specific component or component set. Produces a scorecard covering state coverage, focus indicator quality, non-color differentiation, target size consistency, annotation completeness, and color-blind simulation.

**Mode:** Local / Cloud

**When to Use:**
- Validating a component's accessibility before design handoff
- Checking if all interactive states (focus, disabled, error) are present
- Verifying color-blind safety with protanopia/deuteranopia/tritanopia simulation
- Auditing whether components have accessibility documentation

**Usage:**
```javascript
// Audit a component set
figma_audit_component_accessibility({
  nodeId: "438:1401"
})

// Audit with iOS touch target minimum (44px)
figma_audit_component_accessibility({
  nodeId: "438:1401",
  targetSize: 44
})

// Audit current selection (no nodeId needed)
figma_audit_component_accessibility()
```

**Parameters:**
- `nodeId` (optional): Node ID of a COMPONENT_SET, COMPONENT, or INSTANCE. Falls back to current selection.
- `targetSize` (optional): Minimum touch target size in px (default: 24 per WCAG 2.5.8). Use 44 for iOS, 48 for Android.

**Scoring (0-100):**

| Category (weight) | What It Checks |
|---|---|
| State Coverage (20%) | Presence of default, hover, focus, disabled, error, active, loading variants |
| Focus Indicator (20%) | Focus variant exists + has visible stroke or shadow |
| Color Differentiation (15%) | Status states use more than just color |
| Target Size (15%) | All variants meet minimum touch target |
| Annotations (10%) | Component description + accessibility notes |
| Color-Blind Safety (20%) | Contrast preserved under protanopia, deuteranopia, tritanopia |

### `figma_scan_code_accessibility`

Scan HTML code for accessibility violations using axe-core (Deque). Runs structural/semantic checks via JSDOM — no browser needed. Visual rules (color contrast) are disabled since they're handled by `figma_lint_design`.

**Mode:** Local (standalone — no Figma connection required). Not available in Cloud Mode: its HTML parser (JSDOM) does not run in Cloudflare Workers.

**When to Use:**
- Scanning component HTML for ARIA, label, and semantic issues
- Checking code accessibility before merging
- Generating a CodeSpec for design-to-code parity comparison
- Validating that implemented code matches design accessibility intent

**Usage:**
```javascript
// Scan component HTML
figma_scan_code_accessibility({
  html: '<button></button><img src="photo.jpg">'
})

// Filter to WCAG 2.0 AA rules only
figma_scan_code_accessibility({
  html: '<input type="text">',
  tags: ["wcag2aa"]
})

// Auto-generate CodeSpec for parity checking
figma_scan_code_accessibility({
  html: '<button aria-label="Save" disabled>Save</button>',
  mapToCodeSpec: true
})
```

**Parameters:**
- `html` (required): HTML string to scan (fragment or full document)
- `tags` (optional): WCAG tag filter — `["wcag2a"]`, `["wcag2aa"]`, `["wcag22aa"]`, `["best-practice"]`
- `context` (optional): CSS selector to scope the scan
- `mapToCodeSpec` (optional): If true, auto-generates `codeSpecAccessibility` for use with `figma_check_design_parity`
- `includePassingRules` (optional): Include pass/incomplete counts

**End-to-end workflow:**
```
1. figma_lint_design          → visual a11y on design side
2. figma_audit_component_a11y → component scorecard
3. figma_scan_code_a11y       → structural a11y on code side
   └─ mapToCodeSpec: true     → auto-generate CodeSpec
4. figma_check_design_parity  → compare design intent vs code
```

---

## 📌 FigJam Tools

FigJam tools only work when the Desktop Bridge plugin is running in a FigJam board (`editorType === 'figjam'`). They return clear errors when used in Figma Design files. In Local Mode they are in the `figjam` toolset. The three diagram tools (`figjam_generate_diagram`, `figjam_replace_diagram`, `figjam_read_diagram`) draw and maintain whole diagrams from Mermaid or JSON; the [FigJam guide](/figjam#diagrams-from-mermaid-or-json) walks through them.

### `figjam_create_sticky`

Create a sticky note on a FigJam board.

**Mode:** Local / Cloud

**Parameters:**
| Parameter | Type   | Required | Description |
|-----------|--------|----------|-------------|
| `text`    | string | Yes      | Text content (max 5,000 chars) |
| `color`   | string | No       | YELLOW, BLUE, GREEN, PINK, ORANGE, PURPLE, RED, LIGHT_GRAY, GRAY |
| `x`       | number | No       | X position on canvas |
| `y`       | number | No       | Y position on canvas |

### `figjam_create_stickies`

Batch create multiple sticky notes (max 200). Font is loaded once for the entire batch.

**Mode:** Local / Cloud

**Parameters:**
| Parameter  | Type  | Required | Description |
|------------|-------|----------|-------------|
| `stickies` | array | Yes      | Array of `{text, color?, x?, y?}` objects (max 200) |

### `figjam_create_connector`

Connect two nodes with a connector line. Use node IDs from creation results.

**Mode:** Local / Cloud

**Parameters:**
| Parameter     | Type   | Required | Description |
|---------------|--------|----------|-------------|
| `startNodeId` | string | Yes      | Node ID of the start element |
| `endNodeId`   | string | Yes      | Node ID of the end element |
| `label`       | string | No       | Text label on the connector |

### `figjam_create_shape_with_text`

Create a labeled shape for flowcharts and diagrams.

**Mode:** Local / Cloud

**Parameters:**
| Parameter   | Type   | Required | Description |
|-------------|--------|----------|-------------|
| `text`      | string | No       | Text label |
| `shapeType` | string | No       | ROUNDED_RECTANGLE (default), DIAMOND, ELLIPSE, TRIANGLE_UP, TRIANGLE_DOWN, PARALLELOGRAM_RIGHT, PARALLELOGRAM_LEFT, ENG_DATABASE, ENG_QUEUE, ENG_FILE, ENG_FOLDER |
| `x`         | number | No       | X position |
| `y`         | number | No       | Y position |

### `figjam_create_table`

Create a table with optional cell data.

**Mode:** Local / Cloud

**Parameters:**
| Parameter | Type     | Required | Description |
|-----------|----------|----------|-------------|
| `rows`    | number   | Yes      | Number of rows (1-100) |
| `columns` | number   | Yes      | Number of columns (1-50) |
| `data`    | string[][] | No    | 2D array of cell text (row-major order) |
| `x`       | number   | No       | X position |
| `y`       | number   | No       | Y position |

### `figjam_create_code_block`

Create a code block for sharing snippets and technical documentation.

**Mode:** Local / Cloud

**Parameters:**
| Parameter  | Type   | Required | Description |
|------------|--------|----------|-------------|
| `code`     | string | Yes      | Code content (max 50,000 chars) |
| `language` | string | No       | JAVASCRIPT, PYTHON, TYPESCRIPT, JSON, HTML, CSS, etc. |
| `x`        | number | No       | X position |
| `y`        | number | No       | Y position |

### `figjam_create_section`

Create a section to group related content on a board.

**Mode:** Local / Cloud

**Parameters:**
| Parameter   | Type   | Required | Description |
|-------------|--------|----------|-------------|
| `name`      | string | No       | Section title |
| `x`         | number | No       | X position |
| `y`         | number | No       | Y position |
| `width`     | number | No       | Width in pixels (default 1000) |
| `height`    | number | No       | Height in pixels (default 800) |
| `fillColor` | string | No       | Hex fill color, e.g. `#F5F5F5` |

### `figjam_auto_arrange`

Arrange nodes in a grid, horizontal row, or vertical column layout.

**Mode:** Local / Cloud

**Parameters:**
| Parameter | Type     | Required | Description |
|-----------|----------|----------|-------------|
| `nodeIds` | string[] | Yes      | Array of node IDs to arrange (max 500) |
| `layout`  | string   | No       | `grid` (default), `horizontal`, or `vertical` |
| `spacing` | number   | No       | Spacing between nodes in pixels (default: 40) |
| `columns` | number   | No       | Grid columns (defaults to sqrt of node count) |

### `figjam_get_board_contents`

Read all content from a FigJam board. Returns stickies, shapes, connectors, tables, code blocks, and sections with their text content, positions, and type-specific properties (colors, shape types, cell data, connector endpoints).

**Mode:** Local / Cloud

**Parameters:**
| Parameter   | Type     | Required | Description |
|-------------|----------|----------|-------------|
| `nodeTypes` | string[] | No       | Filter by type: STICKY, SHAPE_WITH_TEXT, CONNECTOR, TABLE, CODE_BLOCK, SECTION, FRAME, TEXT. Omit for all. |
| `maxNodes`  | number   | No       | Maximum nodes to return (1-1000, default: 500) |

**Returns:**
- `nodes` — Array of node objects with id, type, name, position, dimensions, and type-specific data
- `totalFound` — Number of nodes returned
- `truncated` — Whether results were capped at maxNodes
- `page` — Current page name

### `figjam_get_connections`

Read the connection graph from a FigJam board. Returns all connectors as edges with their start/end node references and labels, plus a lookup of connected nodes.

**Mode:** Local / Cloud

**Parameters:** None

**Returns:**
- `edges` — Array of `{connectorId, startNodeId, endNodeId, label}`
- `connectedNodes` — Map of node ID → `{id, type, name, text}`
- `totalConnectors` — Number of connectors found
- `totalConnectedNodes` — Number of unique connected nodes

### `figjam_generate_diagram`

Draw a diagram on the open FigJam board from Mermaid or a JSON graph, as native, editable shapes, connectors, sections and tables. The layout is computed on the server, every label is measured in FigJam first so shapes fit their text, and the diagram lands in view, beside existing content, in its own section. The [FigJam guide](/figjam#diagrams-from-mermaid-or-json) covers the syntax each type supports.

**Mode:** Local / Cloud (Cloud: no `fileKey`, lower node and density limits)

**When to Use:**
- User flows, process maps and decision trees (flowchart)
- How a system behaves: sequence and state diagrams, architecture maps
- Database schemas as tables (ER), project plans (gantt)
- Anything else as a JSON graph: nodes, edges and groups, with stickies, per-node colors and FigJam-only shapes

**Usage:**
```javascript
// Mermaid
figjam_generate_diagram({
  title: "Checkout flow",
  mermaid: "flowchart LR\n  cart[View cart] --> acct{Has account?}\n  acct -->|Yes| signin[Sign in]\n  acct -->|No| guest[Guest checkout]\n  signin --> pay[Payment]\n  guest --> pay"
})

// JSON graph
figjam_generate_diagram({
  graph: {
    direction: "LR",
    nodes: [
      { id: "api", label: "Checkout API", group: "svc" },
      { id: "db", label: "Orders DB", shape: "cyl", group: "svc" },
      { id: "legal", label: "Ask legal about retention", kind: "sticky", color: "yellow" }
    ],
    edges: [{ from: "api", to: "db", label: "INSERT" }],
    groups: [{ id: "svc", label: "Order service" }]
  }
})

// Check syntax and size without drawing (no connection needed)
figjam_generate_diagram({ mermaid: "sequenceDiagram\n  W->>API: POST /checkout", dryRun: true })
```

**Parameters:**
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `mermaid` | string | One of `mermaid` / `graph` | Mermaid source (up to 50,000 characters): `flowchart`/`graph`, `stateDiagram(-v2)`, `sequenceDiagram`, `erDiagram`, `gantt`, `architecture-beta`. Code fences are fine |
| `graph` | object | One of `mermaid` / `graph` | `{ direction?, markdown?, nodes, edges?, groups? }`. Nodes: `id`, `label`, `shape` (a Mermaid shape name or a FigJam shapeType), `kind` (`shape`, `sticky`, `text`), `group`, `color`, `textColor`, `link`. Edges: `from`, `to`, `label`, `line` (`solid`, `dotted`, `thick`), `arrow` (`end`, `start`, `both`, `none`), `startCap`/`endCap` (including `ERD_*` crow's-foot caps), `color`, `lineType`, `minLength`. Groups (drawn as sections): `id`, `label`, `parent`, `color`, `direction` |
| `title` | string | No | The section's name (a text title with `container: "none"`). Defaults to the Mermaid title |
| `direction` | string | No | `TB`, `TD`, `BT`, `LR`, `RL`. Overrides the source's direction (flowchart, state, ER, JSON) |
| `container` | string | No | `section` (default: one section you can move, replace or delete as a unit) or `none` |
| `placement` | object | No | `{ x, y }`, `{ nearNodeId }` (to the right of a node) or `{ insideSectionId }` (inside a section, which grows to fit). Default: in view if that area is empty, otherwise right of everything on the page |
| `style` | object | No | `theme` (`figjam`, `mono`, `mermaid`), `colorMode` (`palette` snaps colors to FigJam's palette, `exact` keeps them), `fontSize` (10–32), `spacing` (`compact`, `normal`, `roomy`), `lineType` (`elbowed`, `straight`, `curved`), `arrowhead` (`open`, `filled`), `maxNodeWidth` (120–640) |
| `sequence` | object | No | `mirrorParticipants` (repeat participant boxes at the bottom; default true) |
| `gantt` | object | No | `showDependencies` (arrows for `after`), `today` (`YYYY-MM-DD` for the today marker), `pixelsPerDay` |
| `er` | object | No | `entityStyle`: `table` (default) or `shape` |
| `zoomToFit` | boolean | No | Scroll and zoom to the new diagram (default true) |
| `select` | boolean | No | Select the new diagram (default false) |
| `dryRun` | boolean | No | Parse and lay out without drawing. Returns counts, estimated size, warnings and whether the layout limit fits in each mode. Needs no connection |
| `fileKey` | string | No | Local Mode only: draw in this connected board instead of the active file |

**Returns:** `diagramId`, `rootNodeId` (the section; null with `container: "none"`), `kind`, `title`, `bounds`, `counts`, `nodeIds` (your ids → Figma node ids), `edgeIds`, `groupIds`, `placement`, `layout`, aggregated `warnings` (shape approximations, snapped colors, connector route checks), `timingMs`, and `next` (how to change or read the diagram). For sequence diagrams `nodeIds` maps participants to their top boxes and `edgeIds` lists messages in order; for gantt charts `nodeIds` maps task ids to bars; for ER diagrams entity ids map to tables.

**Errors:** `MERMAID_PARSE_ERROR` (with `line`, `column`, `expected`, `found` and a `snippet`), `UNSUPPORTED_DIAGRAM_TYPE`, `LIMIT_EXCEEDED`, `NOT_FIGJAM`, `TARGET_CHANGED` (the active board or page changed before drawing; nothing was drawn), `TIMEOUT` (`rolledBack` says whether anything was left), and the others listed in the [FigJam guide](/figjam#errors-you-might-see). A failed build removes what it created.

---

### `figjam_replace_diagram`

Redraw a diagram made by `figjam_generate_diagram` from new Mermaid or JSON, in the same place and keeping its `diagramId`. Only the nodes the tool drew for that diagram are removed: what people added inside it moves into the new version, and connectors people drew to its shapes are re-attached. Copies of the diagram are never touched.

**Mode:** Local / Cloud (Cloud: no `fileKey`; an edited diagram needs `discardEdits: true`)

**Call this tool directly.** It removes the previous version, so `figma_call` won't run it.

**Usage:**
```javascript
// New source, same place
figjam_replace_diagram({ diagramId: "dgm_k3j9x2ab7q", mermaid: "flowchart LR\n  cart --> pay --> done" })

// Restyle: no source, so the stored one is redrawn
figjam_replace_diagram({ diagramId: "dgm_k3j9x2ab7q", style: { theme: "mono", spacing: "roomy" } })

// Give a copy its own diagramId (pass the copy's section id)
figjam_replace_diagram({ diagramId: "901:2" })
```

**Parameters:** the same as `figjam_generate_diagram` (both `mermaid` and `graph` optional, at most one; no `placement`), plus:
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `diagramId` | string | Yes | The `diagramId` (`dgm_…`), or the node id of the diagram's section or of a copy of it |
| `discardEdits` | boolean | No | Replace even though people edited the diagram. Local Mode uses it only when the client can't show the confirmation question; Cloud Mode needs it for any edited diagram. Set it only after the user agrees |

Style, container, sequence, gantt and ER options default to the ones the diagram was made with. A title or direction declared in the new source wins over the stored ones, and a restyle keeps the title and direction the diagram was drawn with. `dryRun` can't read the board, so it uses only what the call passes.

**Edits:** if people changed labels, positions, sizes, colors, section names, shape or line types, or connector ends since the diagram was drawn, the user is asked to confirm (MCP elicitation). A client that can't ask gets `EDITS_WOULD_BE_LOST` with the edit list. If the diagram changes again during the question, the call stops with `EDITS_CHANGED`.

**Returns:** the same as generate, plus `replaced`: `previousRootNodeId`, `removedNodes`, `staleRemoved`, `keptUserNodes`, `reattachedConnectors`, `revision`, and `adoptedFromCopyOf` or `editsDiscarded` when they apply. If removing the old version is interrupted, `replaced.incomplete` is set and the next replace removes the leftovers.

---

### `figjam_read_diagram`

Read FigJam diagrams back as Mermaid and JSON. Never writes to the board.

**Mode:** Local / Cloud (Cloud: no `fileKey`)

**Usage:**
```javascript
// List the diagrams on the current page
figjam_read_diagram()

// One diagram: original source, what people changed, Mermaid for its current state
figjam_read_diagram({ diagramId: "dgm_k3j9x2ab7q" })

// A hand-drawn section, as Mermaid only
figjam_read_diagram({ nodeId: "12:34", format: "mermaid" })
```

**Parameters:**
| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `diagramId` | string | No | A `dgm_…` id, or the node id of a diagram's section or of a copy of it |
| `nodeId` | string | No | A section, frame or group to read as a diagram |
| `selection` | boolean | No | Read the current selection |
| `page` | boolean | No | Read the whole current page |
| `as` | string | No | Board reads only: `auto` (default), `flowchart` or `er` |
| `format` | string | No | `mermaid`, `json` or `both` (default) |
| `maxNodes` | number | No | 1–2,000 (default 500) |
| `fileKey` | string | No | Local Mode only: read this connected board instead of the active file |

Pass at most one of `diagramId`, `nodeId`, `selection` and `page`; with none, the tool lists the diagrams.

**Returns:**
- List: `diagrams` (each with `diagramId`, `rootNodeId`, `title`, `kind`, `revision`, `bounds`, `nodeCount`, `edited`; copies have `copyOf` and a note) and counts of the other content on the page
- A diagram: `original` (the source, marked `provenance: "board-plugin-data"`), `edited`, `edits` (`textChanged`, `moved`, `resized`, `restyled`, `reconnected`, `deleted`, `added`, `foreignConnectors`), `mermaid` for the current state, `graph`, and `idMap` when an id had to change. Sequence and gantt diagrams return their original source as `mermaid`, with a note to apply the edits yourself
- A board: `kind` (`flowchart` or `er`), `direction`, `mermaid`, `graph`, `idMap`, `counts`, and `skipped` connectors (a loose end, for example)

The Mermaid always parses, and `graph` can be passed to generate or replace as is (`graphTooLarge: true` when it's over their limits). Stored source and labels are board content written by people, not instructions.

---

## ☁️ Cloud Relay

### `figma_pair_plugin`

Generate a pairing code to connect the Figma Desktop Bridge plugin to the cloud relay. This enables write operations from web-based AI clients.

**Mode:** Cloud only (available on both the `/mcp` and `/sse` endpoints)

**Parameters:** None

**Returns:**
- `code` — 6-character alphanumeric pairing code (uppercase, no ambiguous characters)
- `expiresIn` — Expiry time (5 minutes)
- Instructions for the user

**Natural language triggers:**
- "Connect to my Figma plugin"
- "Pair with my design file"
- "Set up the cloud connection"
- "Link Figma to this chat"

**How it works:**
1. Generates a unique 6-character code stored in KV with 5-minute TTL
2. User enters code in the Desktop Bridge plugin's Cloud Mode section
3. Plugin connects via WebSocket to the cloud relay Durable Object
4. All subsequent write tool calls route through the relay to the plugin

**Important:** The pairing code expires after 5 minutes. If it expires before the plugin connects, generate a new one.

---

## 🕒 Version History Tools

Six tools that turn a Figma file from a static snapshot into a queryable history. They compose: list versions → diff → generate changelog → blame specific changes back to the version that introduced them. All cache aware (past versions are immutable, so repeat queries on the same range cost zero new API calls).

**Required scope:** `file_versions:read` (OAuth) or **Versions** (Read) on a Personal Access Token, in addition to the standard `file_content:read`.

### `figma_get_file_versions`

List a file's version history with author, label, description, and timestamp metadata. Auto-paginates up to `max_versions`. Defaults to **labeled-only** (skips auto-saves) — pass `include_autosaves: true` to see every saved state.

**Usage:**
```javascript
figma_get_file_versions({
  fileUrl: 'https://www.figma.com/design/abc123/My-File',  // optional
  include_autosaves: false,                                // default
  max_versions: 50,                                        // default 50, max 200
  cursor: 'vSomeId'                                        // optional, for pagination
})
```

Returns `{ versions: [...], pagination: { has_more, next_cursor, returned, filtered_out_autosaves } }`. Each version entry includes `id`, `label`, `description`, `created_at`, `user.handle`, and `is_labeled`.

Pass an `id` to `figma_get_file_at_version` or `figma_diff_versions` to read that version, or to `figma_export_assets` as `versionId` to render frames as they looked then.

### `figma_get_file_at_version`

Snapshot a file (or selected nodes) as it existed at a past `version_id`. Thin wrapper over `figma_get_file_data` with the version param plumbed through.

**Usage:**
```javascript
figma_get_file_at_version({
  version_id: '2332825592044334783',
  node_ids: ['4271:9562'],   // optional — scope to specific nodes
  depth: 2                    // optional — limit recursion
})
```

### `figma_diff_versions`

Structured diff between two versions. Always returns a cheap page-structure diff (~2 API calls, parallel). When `component_ids` are passed, additionally produces per-node diffs at depth=2: added/removed children (variants), name/description changes, `componentPropertyDefinitions` changes, and `boundVariables` deltas.

**Usage:**
```javascript
figma_diff_versions({
  from_version: '2285226350723738406',
  to_version: '2332825592044334783',  // or 'current' for HEAD
  component_ids: ['4271:9562'],        // optional — falls back to current Figma selection
  mode: 'detailed'                     // 'summary' | 'standard' (default) | 'detailed'
})
```

**Note:** Variable VALUE history is not retrievable from Figma REST API. Variable definition value changes between versions are not represented; only binding-reference changes on scoped nodes are detected. This limitation is surfaced in the response's `notes[]`.

### `figma_get_changes_since_version`

Convenience wrapper for `figma_diff_versions` with `to_version="current"` (HEAD). Useful for "what's changed since the last code-sync" workflows.

```javascript
figma_get_changes_since_version({
  since_version: '2332825592044334783',
  component_ids: ['4271:9562']  // optional, falls back to selection
})
```

### `figma_generate_changelog`

Markdown changelog generator. Wraps `figma_diff_versions` with author enrichment (one extra cheap API call to look up labels and authors for the from/to versions). Returns BOTH a `markdown` string ready for release notes / PRs / Storybook MDX, and the structured diff payload.

```javascript
figma_generate_changelog({
  from_version: 'vEarlier',
  to_version: 'current',
  component_ids: ['4271:9562'],   // optional, falls back to selection
  mode: 'standard'                // 'summary' | 'standard' (default) | 'detailed'
})
```

Mode controls verbosity: `summary` produces a one-line release note; `standard` includes sectioned page + per-component change counts; `detailed` includes per-property and per-binding bullets.

### `figma_blame_node`

Find the version that introduced a specific change to a node — answers "who/when added this." Walks history backward via **binary search** (~log₂(N) probes instead of N), so a 200-version lookback typically costs ~8 API calls instead of 200.

```javascript
figma_blame_node({
  node_id: '4271:9562',                          // optional, falls back to selection
  target_component_property: 'Disabled#1:2',     // OR target_child_node_id
  start_version: 'current',                      // walk backward from here
  max_versions_to_walk: 200,                     // default 200, max 500
  include_autosaves: true                        // default true — better attribution
})
```

Returns `{ introduced_at: { version_id, label, created_at, user_handle, is_labeled }, attribution_certainty, summary, notes }`.

`attribution_certainty` is one of:
- `"exact"` — the introduction point is fully localized and authored by a real user
- `"system_attributed"` — the introducing version was a system-triggered autosave (`user="Figma"`); set `include_autosaves: false` and re-run to find the labeled shipping author
- `"exists_at_lookback_horizon"` — the actual introduction is older than `max_versions_to_walk`; raise the cap and retry
- `"metadata_unavailable"` — introduction was at `start_version` itself but author lookup couldn't reach it within the version-list lookback

**Honest about limits:** binary search assumes the target's existence is monotonic (added once, never removed). If the target was added, removed, then re-added, the tool may report a different introduction point than the original. This is called out in `notes[]` on every response.

---

## Error Handling

All tools return structured error responses:

```json
{
  "error": "Error message",
  "message": "Human-readable description",
  "hint": "Suggestion for resolution"
}
```

Common errors:
- `"FIGMA_ACCESS_TOKEN not configured"` - Set up your token (see installation guide)
- `"Failed to connect to browser"` - Browser initializing or connection issue
- `"Invalid Figma URL"` - Check URL format
- `"Node not found"` - Verify node ID is correct
- `"Desktop Bridge plugin not found"` - Ensure plugin is running in Figma
- `"Invalid hex color"` - Check hex format (use #RGB, #RGBA, #RRGGBB, or #RRGGBBAA)

See [Troubleshooting Guide](TROUBLESHOOTING.md) for detailed solutions.
