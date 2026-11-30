---
title: "Figma MCP vs. Figma Console MCP"
sidebarTitle: "Figma MCP vs. Console MCP"
description: "Figma's official MCP server and Figma Console MCP are complementary: one works on a design at a time, the other runs a design system ecosystem. How they differ, where they overlap, and how to use them together."
---

Figma's official MCP server and Figma Console MCP are complementary, not competing. Both connect AI assistants to Figma, and both can read from and write to Figma files, but they were built for different jobs. Many teams run both in the same MCP client.

- **The official Figma MCP server** is Figma's hosted, general-purpose server. It works on one design at a time: design context for turning a screen or component into code, and creating content in Figma, including design files, FigJam diagrams, motion, and shaders.
- **Figma Console MCP** is purpose-built for managing large-scale design system ecosystems: several libraries, token collections with many modes and brands, hundreds of components, and the codebases that implement them. Its tools keep Figma and code in step and check them the same way every time: deterministic audits and design-code parity checks, token sync with round-trip IDs, Code Connect files generated from your code and checked in CI, component documentation, version-history diffs, extracting a design system from a codebase, icon import and asset export, importing web pages as token-bound layers, FigJam diagrams from Mermaid that can be redrawn in place and read back, and plugin console debugging.

In short: use the official server to build with a design, and Console MCP to build, maintain and govern the system those designs come from.

This page reflects both servers as of November 2026. Figma's server changes often, so check [Figma's documentation](https://developers.figma.com/docs/figma-mcp-server/) for its current capabilities.

---

## At a Glance

<Columns cols={2}>
  <Card title="Figma MCP (Official)" icon="figma">
    **Made by Figma.** A hosted server you sign in to with OAuth. It provides design context for code generation, Code Connect mappings, library search, and writes to Figma through `use_figma`, which runs Plugin API JavaScript. It can also create files, generate FigJam diagrams, and work with motion, shaders, and generative plugins.

    Tool surface: about 40 as of September 2026, including Weave tools for running AI models and tools.
  </Card>
  <Card title="Figma Console MCP" icon="terminal">
    **Made by Southleft.** A design-system-focused server that runs on your machine (or in Cloud Mode) and talks to Figma through the Desktop Bridge plugin and the REST API. Most operations are dedicated, schema-validated tools rather than generated scripts, and it also runs arbitrary Plugin API code through `figma_execute`.

    158 tools. Plugin API + REST API. Open source (MIT).
  </Card>
</Columns>

---

## How They Work Together

The two servers meet at the design system. Console MCP keeps the system itself healthy, and the official server uses that system to build designs and code. A typical loop:

1. **Console MCP sets up and maintains the system.** It syncs tokens between code and Figma variables, builds component sets bound to those variables, and generates and publishes Code Connect files from your real code components.
2. **The official server builds with it.** `get_design_context` includes all published Code Connect, including mappings Console MCP published, so generated code uses your real components. `generate_figma_design` binds matching library variables, so the tokens Console MCP synced are what new designs pick up.
3. **Console MCP checks the result.** Parity, adherence and accessibility audits compare what was built with the system, and Code Connect audits catch mappings that have drifted, in CI if you want them to gate a merge.
4. **Console MCP records what changed.** Component docs, changelogs and version-history diffs keep the system's documentation current for the teams that consume it.

Neither server needs the other, but each is stronger with the other alongside it: the official server's output is only as good as the system it draws on, and Console MCP's system is most useful when designs and code are actually being built from it.

---

## Shared Ground

Both servers can do the following. How they do it differs: the official server usually does it through a general tool such as `use_figma` plus a skill, and Console MCP usually has a dedicated tool for it.

| Capability | Figma MCP | Console MCP |
|---|---|---|
| Read file structure, components, and styles | `get_metadata`, `get_design_context` | `figma_get_file_data`, `figma_get_component`, `figma_get_styles`, and others |
| Screenshots | `get_screenshot` | `figma_take_screenshot`, `figma_capture_screenshot` |
| Read variables | `get_variable_defs` | `figma_get_variables`, `figma_get_token_values` |
| Search design-system assets | `search_design_system`, `get_libraries` | `figma_search_components`, library component and variable tools |
| Run Plugin API JavaScript (writes to Figma) | `use_figma` | `figma_execute` |
| Read FigJam boards | `get_figjam` (an XML outline and screenshots) | `figjam_get_board_contents`, `figjam_get_connections`, and `figjam_read_diagram`, which turns a board, section or selection into Mermaid and a JSON graph |
| Generate FigJam diagrams from Mermaid | `generate_diagram` (flowchart, sequence, state, gantt and ER, plus its own software-architecture layout option, into a new FigJam file or an existing one) | `figjam_generate_diagram` (plus `figjam_replace_diagram` and `figjam_read_diagram`): draws on the open board, also takes Mermaid's `architecture-beta` syntax and JSON graphs, keeps sequence notes, gantt colors, line breaks and emoji (which Figma's tool asks the model to leave out), redraws a diagram in place while keeping what people added, and reads it back as Mermaid |
| Import SVGs as editable vectors | `upload_assets` (SVG part: up to 10 MB per asset, placed on a page) | `figma_import_svg`: also fits to a size, makes icon components and variant sets from file names, binds color to a variable, updates existing icons in place, and reads files and folders in Local Mode. Up to 5 MB per SVG, sanitized first |
| Import raster images | `upload_assets` (PNG, JPG, GIF, WebP, as fills of existing nodes or new frames) | `figma_import_image` (PNG, JPEG, GIF as new layers or fills of existing layers; files and folders in Local Mode; WebP isn't accepted by Figma's plugin API), or `figma_set_image_fill` for one image onto existing layers |
| Export assets | `download_assets` (one node per call: a render, up to 20 original images, up to 20 icon SVGs; temporary links) | `figma_export_assets` (up to 50 nodes per call; renders that honor Export panel settings, icon SVGs found inside the nodes, original images; written to files in Local Mode, returned inline, or as links) |
| Vector icons and illustrations from a description | `generate_vector_illustration` (AI-generated; uses Figma AI credits) | The agent writes the SVG and imports it with `figma_import_svg`, optionally as a token-bound icon component in your set. No AI credits |
| Bring a web page or HTML into Figma as layers | `generate_figma_design` (captures your running app as design layers, local by default and live sites once a capture script is added; binds matching color, number and string variables when the file has a library with variables; remote server and select clients only) and `html_to_figma` (a self-contained HTML document up to 50 MB with CSS and images inlined, up to 20 elements per call, plain layers that don't use your components, libraries or variables) | `figma_import_html`: one tool for URLs (public sites, and localhost dev servers in Local Mode), HTML strings with relative assets, and `file://` pages. 1–4 viewport widths per call, states reached with actions, auto layout checked against the rendered positions, and values bound to the file's local variables, text styles and effect styles (library variables opt-in), with unmatched values and code↔Figma drift reported. Any MCP client, Local or Cloud Mode (Cloud: public URLs only) |
| Read Code Connect for the instances in a selection | `get_code_connect_map` (mappings published or made in Figma's UI) | `figma_get_code_connect_map`: from your repo's Code Connect files, with snippets rendered from each instance's own property values; reads over REST when the file isn't open |
| Context for writing a Code Connect mapping | `get_context_for_code_connect` | `figma_generate_code_connect` returns the same component context, then maps it to your code component's real props and writes the `.figma.ts` file |
| Create Code Connect mappings | `add_code_connect_map`, `send_code_connect_mappings` (stored in Figma) | `figma_generate_code_connect` writes reviewed files into your repo; `figma_publish_code_connect` publishes them with your repo's CLI after a dry run (Local Mode) |
| Find components that need Code Connect | `get_code_connect_suggestions` (one selection) | `figma_audit_code_connect`: coverage for a whole library per label and config, drift, likely code counterparts, and a pass/fail status for CI |
| Skills (markdown workflow guides for agents) | Yes (`get_figma_skill`, plus skills in Figma's plugin) | Yes |

---

## What the Official Figma MCP Is Built For

These are areas where the official server has first-party capabilities that Console MCP does not provide:

| Capability | Official tools |
|---|---|
| Design context for code generation | `get_design_context`, `get_metadata`, `get_screenshot` |
| Code Connect mappings stored in Figma: read mappings created in Figma's UI or published from another repo, and write mappings directly into Figma without repo files | `get_code_connect_map`, `add_code_connect_map`, `send_code_connect_mappings` |
| Create new Figma, FigJam, and Slides files | `create_new_file` |
| Motion context for code generation | `get_motion_context` |
| Create code layers from local code | `send_code_to_figma` |
| Create and edit shaders | `create_shader`, `update_shader`, `get_shader`, `list_shaders`, `list_file_shaders` |
| Generative plugins | `create_generative_plugin`, `update_generative_plugin`, and related tools |
| Hosted by Figma, OAuth sign-in, no local install | — |

<Note>
Code Connect tells the AI which code component corresponds to each Figma component, so generated code uses your real components instead of recreating them. Console MCP now generates, audits and publishes Code Connect files from your repo. The official server reads and writes the mappings stored in Figma, and feeds all published Code Connect into `get_design_context`, whether it was made in Figma's UI, written through its tools or published with the CLI (including from Console MCP).
</Note>

---

## What Figma Console MCP Is Built For

Console MCP concentrates on operating a design system across Figma and code, at the scale of many libraries, files, brands and teams. Each of these has dedicated tools:

### Across libraries, files and teams

- **Library-wide checks**: `figma_check_library_parity` pairs a Figma component library with its code library and lists what exists on only one side; `figma_audit_code_connect` reports Code Connect coverage and drift for a whole library.
- **Adherence**: `figma_audit_adherence` scores designs for real components versus hand-built look-alikes and tokens versus hardcoded values; `figma_audit_code_adherence` does the same for code.
- **Adoption**: `figma_get_library_analytics` shows how libraries are used across the organization: instances, unused assets and detach rates (Enterprise).
- **Brands and sub-brands**: `figma_extend_library_collection` creates extended collections from a library collection (Enterprise).
- **Many files at once**: multi-file targeting and `figma_execute_across_files` run the same code in several connected files at once (Local Mode).

### Deterministic checks

Rule-based checks that return the same result for the same input, so they can gate a merge or a release:

- **Accessibility**: `figma_lint_design` (WCAG checks on the canvas), `figma_audit_component_accessibility` (state, focus, and color-blind scorecard for a component), and `figma_scan_code_accessibility` (axe-core scan of HTML, Local Mode).
- **Design-code parity**: `figma_check_design_parity` compares a Figma component with its code implementation and reports each discrepancy.
- **Design-system health**: `figma_audit_design_system_report` scores naming, token architecture, component metadata, accessibility, consistency, and coverage, and says which findings the MCP can fix.
- **Extracted-system fidelity**: `figma_ds_verify` checks that tokens extracted from a codebase parse, resolve, and are ready to import into Figma.

### Bidirectional token sync

- `figma_export_tokens` writes Figma variables to 10 formats: DTCG JSON (legacy or 2025.10 dialect), CSS custom properties, Tailwind v4 and v3, SCSS, TypeScript, flat and nested JSON, Style Dictionary v3, and Tokens Studio.
- `figma_import_tokens` applies DTCG JSON back to Figma: value updates, new collections and variables, renames matched by the Figma variable ID stored in `$extensions`, alias writes, and deletes only under `strategy: "replace"`.
- Export refuses to overwrite a token file generated from a different Figma file, or one that would lose tokens the export doesn't manage.
- Tokens that alias another library (a theme on a shared primitives library) export with their references resolved through the Desktop Bridge, per mode: DTCG includes the library tokens as flagged sets, and CSS, Tailwind and the other formats get the values. Import never creates or changes library tokens.

### Variables on any Figma plan

Figma's Variables REST API requires an Enterprise plan. Console MCP reads and writes variables through the Plugin API in the Desktop Bridge plugin, so variable tools work on every plan, including batch creates and updates of up to 100 variables per call.

### Component documentation and history

- `figma_generate_component_doc` produces markdown documentation from Figma and your code: anatomy, per-variant color, spacing, and typography tokens, annotations, a design-code parity section, and (with the `history` option) a changelog built from Figma version history and `git log`.
- Version-history tools (`figma_get_file_versions`, `figma_diff_versions`, `figma_generate_changelog`, `figma_blame_node`) diff snapshots and find when, and by whom, a property or variant was introduced.

### Codebase → design system → Figma

Seven `figma_ds_*` tools (Local Mode) analyze a production codebase, extract its styling as DTCG tokens with per-token provenance, scaffold a design-system package with Storybook, and verify it. The extracted tokens import into Figma variables with `figma_import_tokens`.

### Code Connect from your repo

- `figma_generate_code_connect` maps a Figma component to your code component from its real props (TypeScript types, `cva` variants, defaults, `children`, or a Web Components manifest), including value mapping such as `Size=Large` → `size="lg"`. It never invents a prop the code doesn't declare, and works on any plan, published or not.
- `figma_audit_code_connect` finds drift the Code Connect CLI doesn't check: templates using properties or variant values Figma no longer has, deleted nodes, missing layers, and files CLI 2.x would refuse. Its pass/fail status can gate CI.
- `figma_preview_code_connect`, `figma_publish_code_connect` and `figma_unpublish_code_connect` (Local Mode) run your repo's own CLI isolated from the repo, after you confirm, and publish only what a dry run showed you.

See the [Code Connect guide](/code-connect).

### Icons and assets between code and Figma

- `figma_import_svg` turns an icon folder into components and variant sets (from file names such as `24/outline/arrow-left.svg`), with the icon color bound to a token. Re-running it after icons change in code updates them in place, so instances follow; it asks first when icons have instances or are published, and saves a restore version.
- `figma_export_assets` writes icons as code-ready SVGs (`currentColor`, no fixed size) and screens' icons, logos and photos into a folder in your repo, using each layer's Export panel settings unless you pass a format.
- `figma_import_html` captures a site or your localhost app in headless Chrome and rebuilds it as editable frames. Auto layout is kept only where a simulation of Figma's layout reproduces the page; colors, spacing, radii, type and shadows are bound to your file's tokens, using the page's CSS variables as hints; and the values with no matching token come back as a list of design-system gaps instead of being invented.

See the [Import & Export guide](/import-export).

### Diagrams you keep editing

- `figjam_generate_diagram` draws Mermaid (flowchart, state, sequence, ER, gantt, architecture) or a JSON graph on the open FigJam board as native shapes, connectors, sections and tables, with a server-side layout and every label measured in FigJam first.
- `figjam_replace_diagram` redraws a diagram in the same place when the source changes. It keeps the stickies people added inside it and the connectors they drew to it, leaves copies alone, and asks before discarding edits people made.
- `figjam_read_diagram` shows what people changed in a generated diagram and returns Mermaid for its current state, or turns a hand-drawn board into Mermaid and a JSON graph, so the diagram can live in the repo too.

See the [FigJam guide](/figjam#diagrams-from-mermaid-or-json).

### Plugin debugging and live file awareness (Local Mode)

Console log capture from the Desktop Bridge plugin (`figma_get_console_logs`, `figma_watch_console`), the current selection (`figma_get_selection`), buffered document changes (`figma_get_design_changes`), multi-file targeting and `figma_execute_across_files`, and a plain-language health check (`figma_diagnose`).

### Other dedicated tools

Structured tools for variables, components and component sets (`figma_create_component_set`), Slots, Motion, shaders, auto layout and grid layout (`figma_set_layout`), node editing, annotations, comments, FigJam, and Slides. See the [Tools Reference](/tools).

---

## Structured Tools and Scripted Writes

Both servers can change a Figma file by running Plugin API code: `use_figma` on the official server, `figma_execute` in Console MCP. Console MCP also provides dedicated tools for common operations. For example, `figma_batch_create_variables` takes a JSON array of variables, and `figma_create_component_set` builds a variant set from an axes matrix. Their inputs are schema-validated and their errors name the problem.

Neither approach is universally better. A script is flexible and handles one-off changes. A dedicated tool is predictable and easier to review, which matters most for repeated design-system operations such as syncing hundreds of tokens across modes.

---

## How They Connect to Figma

| | Figma MCP | Console MCP |
|---|---|---|
| **Runs where** | Hosted by Figma | Your machine (`npx` or a git clone), Southleft's hosted Cloud Mode, or your own Cloudflare deployment |
| **Connection to Figma** | Figma's service | Desktop Bridge plugin over WebSocket, plus the Figma REST API |
| **Authentication** | OAuth | Personal access token; OAuth for the hosted remote endpoints |
| **Web AI clients** | Any client that supports remote MCP servers | Cloud Mode: Yes (127 tools) after pairing the Desktop Bridge plugin |
| **Source code** | Operated by Figma | Open source (MIT), self-hostable |

For Figma's current plan requirements and usage limits, see [Figma's documentation](https://developers.figma.com/docs/figma-mcp-server/). Figma Console MCP is free. It calls the Figma REST API with your own token, so Figma's REST API rate limits apply.

---

## Who Should Use Which

<Tabs>
  <Tab title="Product Engineers">
    **The official Figma MCP** fits when:
    - You want design context for implementing a screen or component
    - You keep Code Connect mappings in Figma (made in its UI or written by its tools) rather than in repo files
    - You want a hosted server with no local install

    **Figma Console MCP** fits when:
    - You need to check whether coded components match their Figma specs
    - You want Code Connect files generated from your real components, checked for drift in CI, and published with your repo's CLI
    - You want design tokens exported to your stack's format, or code-side token edits pushed back to Figma
    - You want generated component documentation with token mappings and a design and code changelog
    - You want to self-host or read the source
  </Tab>
  <Tab title="Designers and Design System Teams">
    **The official Figma MCP** fits when:
    - You want an agent to create designs or new files, including a new FigJam file for a diagram
    - You want to create or edit shader code, or want code layers generated from your code
    - You want your running app captured into Figma from a supported client (`generate_figma_design`)

    **Figma Console MCP** fits when:
    - You maintain token collections with many modes and want batch, schema-validated variable operations
    - You want typed tools for motion: apply animations, build reusable animation styles bound to Timing and Easing tokens, and export video
    - You want typed tools for shaders already in your files (apply them and set properties by name), auto layout and grid layout, and OKLCH or Display P3 colors
    - You want repeatable accessibility and design-system health audits
    - You want to audit design-code drift
    - You want version-history diffs, changelogs, or blame for components
    - You want to read or write annotations, or post review comments on components
    - You want a page imported at several viewport widths in one call, with auto layout checked against the render, values bound to local variables, text styles and effect styles, and a report of the values your system doesn't cover, from any MCP client or Cloud Mode
    - You want diagrams from Mermaid on a board the team already uses, redrawn in place as they change and read back as Mermaid
  </Tab>
  <Tab title="Using Both">
    Both servers can be configured in the same MCP client, and most design system teams will want both: Console MCP for the system, the official server for the work built from it. One workflow:

    1. **Set up the system** with Console MCP: token collections and modes, component sets with variable bindings, Code Connect from your code, and a health audit.
    2. **Build with it** using the official server: `get_design_context` for code that uses your real components, and `generate_figma_design` for designs bound to your variables.
    3. **Check the result** with Console MCP's parity, adherence and accessibility tools, then fix discrepancies with either server.
    4. **Document** components with `figma_generate_component_doc`, with a changelog from Figma version history and `git log`.

    See [How They Work Together](#how-they-work-together).
  </Tab>
</Tabs>

---

## Quick Reference

| Question | Figma MCP | Console MCP |
|---|---|---|
| *Can it read my designs?* | Yes | Yes |
| *Can it write to my designs?* | Yes (`use_figma`) | Yes (dedicated tools and `figma_execute`) |
| *Does it have Code Connect?* | Yes | Yes, file-based: generate, map, audit, preview and publish through your repo's CLI. It can't read mappings stored only in Figma (made in Figma's UI or published from another repo) |
| *Can it create new files?* | Yes (`create_new_file`) | No |
| *Does it export tokens to code formats and import them back?* | Not as dedicated tools | Yes (10 export formats, DTCG import) |
| *Does it compare a Figma component with its code?* | Not as a dedicated tool | Yes (`figma_check_design_parity`) |
| *Can it draw FigJam diagrams from Mermaid?* | Yes (`generate_diagram`, into a new or existing file) | Yes (`figjam_generate_diagram` on the open board; `figjam_replace_diagram` redraws in place and `figjam_read_diagram` reads back as Mermaid) |
| *Can it import icons and export assets?* | Yes (`upload_assets`, `download_assets`) | Yes (`figma_import_svg`, `figma_import_image`, `figma_export_assets`), including icon components, variant sets and files written to your repo |
| *Can it import a web page as layers?* | Yes (`generate_figma_design` for your running app, local by default and live sites with an added script; `html_to_figma` for HTML documents) | Yes (`figma_import_html`), with 1–4 viewport widths per call, auto layout checked against the render, binding to local variables, text styles and effect styles (library opt-in), a report of unmatched values and drift, any MCP client, and Cloud Mode |
| *Where does it run?* | Hosted by Figma | Your machine, Cloud Mode, or your own deployment |
| *Is the source available?* | See Figma's documentation | Yes (MIT) |
| *Who makes it?* | Figma | Southleft |

---

## How This Page Has Changed

When this comparison was first written, the official Figma MCP was read-only and focused on design-to-code, and write access was the main difference between the two servers. That is no longer true. The official server now writes to Figma, creates files, and covers motion, shaders, and diagrams. Console MCP's focus has narrowed to design-system operations. This page was rewritten in September 2026 to reflect both. In November 2026 Console MCP added SVG and image import and asset export, so uploading and downloading assets moved from the official-only list to shared ground. It then added FigJam diagrams from Mermaid or JSON, with replace-in-place and read-back, so diagrams moved to shared ground too, and Code Connect from your repo (generate, map, audit and publish), so only mappings stored in Figma (reading them, or writing them without repo files) remain official-only. Web page and HTML import (`figma_import_html`) followed, the counterpart of `generate_figma_design` and `html_to_figma`. Later in November 2026 the page was reframed around how the two servers complement each other, with Console MCP positioned for managing design system ecosystems at scale.

<Note>
**Figma Console MCP** is an open-source project built by [Southleft](https://southleft.com). It is not a Figma product and is not supported by Figma. The official **Figma MCP server** is built and maintained by Figma.
</Note>

---

## Get Started

<Columns cols={2}>
  <Card title="Set Up Figma Console MCP" icon="rocket" href="/setup">
    Full 158 tool access in about 10 minutes.
  </Card>
  <Card title="Set Up Figma MCP (Official)" icon="figma" href="https://developers.figma.com/docs/figma-mcp-server/">
    Figma's documentation for its MCP server.
  </Card>
</Columns>
