# Changelog

All notable changes to Figma Console MCP will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.5.2] - 2026-12-09

Bug fixes only. No tools were added or removed. **Re-import the Desktop Bridge plugin after updating** (Plugins → Development → Import plugin from manifest): several fixes are in the plugin, and the plugin window shows "update available" until you do.

### Fixed

**Variables and tokens**

- **`figma_get_variables` reads the file live.** A read that missed the server's cache used to return the snapshot the plugin took when it opened, so a variable created or edited afterwards was missing or old. The snapshot is now only the fallback.
- **`resolveAliases` resolves in the mode being asked for.** Alias targets were read in their collection's default mode, so the "Dark" entry of a variable could carry its target's "Light" value. With `verbosity: "inventory"` it returned no values at all; it does now.
- **One answer shape from cache and from a fresh read.** An answer served from the five-minute cache dropped fields a fresh one carried (`definedInCollectionId`, `overriddenModeIds`, `extendedCollectionOverrides`).
- **The same variable name in two collections** is no longer resolved to whichever came first without saying so. `aliasTo` names the collection when the target's name isn't unique, and a bare `{a.b.c}` reference in `figma_setup_design_tokens` still takes the first match, as documented, and now says which one it took.
- **`figma_export_tokens`**: an alias chain that leaves a collection and comes back keeps the mode it left in (composed colors and library values written in place were read in the default mode).
- **`figma_get_design_system_summary`** lists every component rather than 15 categories, counts typography tokens, names the modes of multi-mode collections, and no longer counts every non-typography number (rotation angles, multipliers) as spacing. A number whose value is an alias is its resolved value, not 0. `figma_get_token_values` says what a `null` value means.

**Components, resolve and audit**

- **`figma_get_component_details`** returns the component's properties and slots (the plugin sent them; the server dropped them), and for a component set it points to a variant's key to place, not the set's, which can't be placed.
- **`figma_get_component_for_development_deep`** returns `mainComponent` on instances. The plugin read a synchronous getter that throws under `documentAccess: dynamic-page`, inside a try/catch, so the field was silently missing. Four more calls of the same kind are fixed.
- **`figma_resolve_components`** matches plain-language needs the library covers ("text area field", "caption", "statistic") instead of returning `ask-user` or a gap, no longer reports slot content as a missing part, proposes a gap note only where the audit would accept one, and gives one instruction per item when `askUser` is false.
- **`figma_audit_adherence`** looks inside placed instances, so components swapped into slots are counted and checked. `style-override` fires only for layers that were really restyled, and names them. "Looks hand-built" warns only when the library has that component.
- **`figma_lint_design`** stops several false positives (instances named after their component, frames with "/" in the name) and says what and where each finding is.
- **Library names can't break a script.** Figma's sandbox refuses a script whose text looks like an import or eval call, even inside a string, so a component named "Import (CSV)" would have stopped every audit of that file.

**Creating and editing**

- **`figma_resize_node` no longer silently breaks Hug and Fill** ([#200](https://github.com/southleft/figma-console-mcp/issues/200), [#201](https://github.com/southleft/figma-console-mcp/pull/201), thanks @cris-achiardi). In auto layout, resizing an axis set to Hug or Fill switched it to Fixed with the default `withConstraints: true`, and with `withConstraints: false` kept the sizing but ignored the new size while the message still said "Node resized to WxH". Both now refuse, change nothing, and say which axis is Hug or Fill. `allowSizingChange: true` switches it to Fixed on purpose and reports the switch in `sizingChanged`. An axis whose size doesn't change (within 0.01px) is left as it is. The message reports the node's actual size, with a `warning` when it differs from the request.
- **New nodes can be given a parent.** The Plugin API creates every node on the page open in Figma, which may not be the page you're working on. `figma_execute`, `figma_instantiate_component` and `figma_clone_node` take `parentId` and say where the nodes landed.
- **Text inside instances.** The tool descriptions and the generate-with-design-system skill said edits to text inside an instance fail silently. They work once the font is loaded, and the guidance says so.
- **`figma_capture_screenshot`**: a capture that was scaled down to the 1568 px cap says how to get more detail, and a page capture returns its bounds.

**Server, ports and plugin files**

- **Two servers can no longer share a port number.** The bridge claimed its port on one loopback address, and a second server could take the same number on the other; the plugin reached only one of them. A server now claims both. A server started with `FIGMA_WS_HOST=127.0.0.1` (or `::1`) skips a number that another server already holds on the other address.
- **One port-file folder for every server** (`~/.figma-console-mcp/ports/`). Port files followed each process's `TMPDIR`, so servers started by different clients couldn't see each other, and a server could remove another's file. A server now removes only its own.
- **`figma_get_status` and `figma_diagnose` say which server process answered** (version, pid, start time, and which build it runs), and `figma_diagnose` reports the version the process loaded, not the one on disk.
- **The shared plugin folder** (`~/.figma-console-mcp/plugin`) is written only when its files differ, and status says when the folder holds another build's plugin.

**File data**

- **`figma_get_file_data` with `enrich: true` computes its statistics** ([#199](https://github.com/southleft/figma-console-mcp/pull/199)). `average_token_coverage` and `total_hardcoded_values` were a constant 0. They are now worked out from the components in the fetched document, with `components_analyzed` saying how many that was. When the fetched depth holds no components, coverage is `null` instead of a misleading 0.

### Security

- **`ws` 8.23.2 and `cross-spawn` 7.1.2** ([#202](https://github.com/southleft/figma-console-mcp/issues/202), thanks @s-klein). `ws` 8.21.0 was affected by GHSA-37g9-w4hg-h9qr (memory exhaustion through automatic pong replies) and `cross-spawn` 7.0.6 by command-injection advisories that apply on Windows. `npm audit --omit=dev` reports 0 vulnerabilities.
- **Cloud Mode `figma_navigate` only opens Figma URLs.** It passed any URL to the hosted browser; it now refuses anything that is not `https://figma.com` or `https://www.figma.com`. Reported privately.


## [2.5.1] - 2026-11-30

### Fixed

- **The bridge stays reachable when the Mac's IPv6 loopback stops accepting connections.** The server binds `localhost`, which Node can resolve to the IPv6 address `::1` only. A Mac that has been up for a long time (past about 50 days) can run out of local ports, because closed connections get stuck and never clear. `::1` usually runs out first. The server then came up "running" while nothing could connect to it, and the plugin sat at "Looking for connections". The server now checks its own address after binding and, if `::1` can't be reached, listens on `127.0.0.1` instead. `figma_get_status` shows a `loopbackFallback` note naming the likely cause. Restarting the Mac is the real fix, and the [troubleshooting guide](https://docs.figma-console-mcp.southleft.com/troubleshooting) explains how to confirm it. An explicit `FIGMA_WS_HOST` is used as given. No plugin re-import needed.


## [2.5.0] - 2026-11-30

### Added

- **Token exports resolve variables from other libraries.** When a file's variables alias another library (a theme on top of a shared primitives library), `figma_export_tokens` and the Token Browser's downloads read those library variables through the Desktop Bridge: the ones the file's variables reference, and the ones those alias in turn. It's read-only; nothing is imported into the file. Without the Desktop Bridge, or if the read fails, the export falls back to the previous behavior and says so.
  - **DTCG** includes the library collections as their own sets, flagged in `$extensions["figma-console-mcp"].library`, and its references point into them. Each library set's name carries a short tag from its collection key (`palette/light (a1b2c3)`), so a token's name is the same on every export, whichever other collections were read (the tag is the key's first 6 characters, longer when those have no digit or when two libraries' collections share both a name and those characters), and never clashes with a local collection.
  - **DTCG split by mode or by collection** keeps the opaque `{__library:<id>}` references as before, so each file stands on its own (a theme file imported alone, or a per-mode file that can't hold a library's own modes).
  - **CSS, SCSS, Tailwind, TypeScript, JSON, Style Dictionary and Tokens Studio** write the referenced value per mode instead of skipping the token. In each library collection the value comes from the mode with the same name as the mode it's reached from (the token's own, or the previous collection's along a chain of aliases), ignoring case, or else the collection's first mode. Matching mode names is a convention (a theme's Dark reads a palette's Dark): in Figma, a layer that sets a mode for the library collection, or the collection's default where none is set, decides what's shown, which a token file can't express. Primer's CSS export went from 3,425 skipped tokens to none, Carbon's from 2,007. That also removes broken references: a token that aliased a skipped token pointed at a variable the file never defined (166 `var()`s in Carbon's CSS). A value that still can't be resolved (a library variable Figma can't return, a color whose opacity can't be read, or any library reference with `libraryTokens: "skip"`) is skipped with a comment (as is an alias to a deleted variable), and so is every token that aliases it, so no format references a token skipped this way. A color with opacity whose part can't be resolved is written as the color Figma resolved for it, where Figma could. The export's warnings count the skipped values per format.
  - **`figma_import_tokens`** (DTCG) never creates or changes library collections or variables. It compares references into libraries by the library variable they point at, so re-importing an unchanged DTCG export plans no changes, whether it was made by this version, with `splitByMode`, with `collectionIds`, with `libraryTokens: "skip"`, or by an earlier release. Alias writes into a library use the library variable's own ID. Tokens added inside a file's library sets, or whose value differs from the one recorded at export, are reported, not imported (they belong to their own library).
  - The skip rule also covers aliases to variables deleted from the file: a token that aliases one is skipped with it, where formats used to reference a variable they didn't define.
  - A `modes` filter doesn't apply to library collections' own modes, and a collection's own values are read only for the exported modes (a variable reached through an alias is followed in every mode). `libraryTokens: "skip"` keeps the previous behavior, except that tokens aliasing a skipped token are now skipped too, instead of referencing a token the output doesn't define.

### Fixed

- **The Token Browser's download message** said references to other libraries were "kept as-is"; CSS and the other formats actually skipped those tokens. It now says how many library variables were read, how many stayed unresolved, and how many values were skipped.

## [2.4.1] - 2026-11-29

### Fixed

- **The design system audit judges large systems' color tokens.** Variable naming and alias usage skip the primitive tier, which was taken to be the collection with the most raw values. In a big multi-mode system that's often the semantic theme collection: Primer's nine-mode theme holds the most raw values while being 72% aliases, so all 599 of its colors were skipped and the audit reported "No color variables to evaluate" at 100/100. The primitive tier is now a collection named as one (`Primitives`, `_Primitives`, `Core`, `Globals`, `Tier 1`, …, unless it's mostly aliases across modes), any variable named under a tier path (`primitive/color/…`), or an unnamed collection that's at least 80% raw, has one mode, and is stepped (`blue/500`, `primary/100`) or aliased into without role names. Palettes in their own library files count; hard-coded Light/Dark themes and semantic layers don't. Primer now reports 22 of 599 colors with visual names (its ANSI terminal colors). Alias usage scores change where the old rule excluded the wrong collection: Primer's moves from 98 to its actual 73%, Carbon's from 82 to 72 (its hard-coded breakpoint values now count).
- **Variable naming catches `color/blue/500`.** Only the last segment was checked, so a scale step hid the color word, including in the check's own example. Trailing scale steps are skipped (`500`, `A100`, `m`, spaced `Color / Blue / 500`), and Radix, camelCase and lowercase hues are recognized (`blueA/9`, `lightBlue/500`, `darkgray`). Intent names that mention a color (`text/onWhite`, `bg/neutralSubtle`) and scheme names earlier in a path (`label/coral/fgColor/active`) aren't flagged.
- **When every color is in a primitive collection, the audit says so** instead of "No color variables to evaluate".
- **Alias usage measures what it scores.** Its details now report aliases among values outside the primitive tier (the ratio the score uses, not all values), its examples list only those tokens rather than palette colors, and a primitives-only library is reported as not applicable instead of failing at 0.

### Docs

- The audit's category weights on the MCP Apps page now match the scoring (Naming & Semantics 20%, Accessibility 15%), and the tools reference explains how the primitive tier is recognized.

## [2.4.0] - 2026-11-29

MCP Apps catch up with the MCP Apps extension: the apps open again, follow the chat's theme, act on what they show, and work in Cloud Mode. **No plugin re-import needed.**

### Added

- **Design System Dashboard: Ask to fix and Open in Figma.** Every warning and failure says how it gets fixed (in Figma by this MCP, after a design decision, in code, or by design work). **Ask to fix** sends the finding, its examples and the suggested approach to the chat as your message; findings that need a decision ask the AI to lay out options first. **Open in Figma** selects the components and other nodes a finding names.
- **Share with the chat.** Check tokens in the Token Browser or findings in the dashboard, and the AI sees them on your next message (`ui/update-model-context`).
- **Token Browser downloads.** DTCG JSON, CSS custom properties, Tailwind v4, SCSS, a TypeScript module or flat JSON, from the same exporter as `figma_export_tokens` (new app-only tool `token_browser_export`).
- **Light and dark themes.** Both apps take on the chat's theme and style variables (colors, fonts, radii) instead of a fixed dark palette.
- **Full screen** in clients that support it.
- **MCP Apps in Cloud Mode**, with the same tools and pages, reading the paired plugin's file. `figma_audit_design_system_report` is now in Cloud Mode too.

### Changed

- **MCP Apps are on by default and listed only to clients that can render them.** The app tools appear for clients that declare the MCP Apps extension (or whose capabilities aren't known), so other clients don't carry their definitions. `ENABLE_MCP_APPS=false` turns them off; `always` lists them to every client. `true`, in many existing configs, means the default.
- Collection and category headers are buttons with `aria-expanded`; searching the Token Browser opens every collection with a match.

### Fixed

- **The MCP Apps open again.** Since 2.0.0's toolsets, `figma_browse_tokens` and `figma_audit_design_system` sat in the `inspect` and `parity` toolsets, so even with `ENABLE_MCP_APPS=true` they weren't in the tool list and the apps couldn't open. Enabling the toolset later didn't help in clients that don't refresh their tool list, and running them through `figma_call` returns no app. They're now core tools.
- **A design system audit of a file that isn't the active one counts its components.** `figma_audit_design_system`, `figma_audit_design_system_report` and the dashboard crawled only the active file, so passing another file's URL skipped components (`componentsSource: "none"`) and scored a different number. The crawl now runs in the requested file when it's connected.
- **The Token Browser's refresh stays on the file it opened.** Opened without a URL, it refreshed from whichever file was active, so switching files changed what it showed.
- **The MCP Apps pass the host's theme, style variables and fonts to the SDK correctly.** They passed the whole host context to helpers that take one part of it. These were the `tsc` errors previously listed as expected; `npx tsc --noEmit` is now clean.

### Docs

- **Figma MCP vs. Console MCP** now leads with how the two servers complement each other, adds a "How They Work Together" section, and positions Console MCP for managing design system ecosystems at scale.
- **MCP Apps** is rewritten for the features above, links the official extension spec and SDK (the old links pointed to an unrelated repository), no longer calls the extension experimental, and has a new roadmap: Code Connect Coverage, Parity Diff and Import Drift Report.

## [2.3.3] - 2026-11-29

Fixes for what live testing of 2.3.1 found, across FigJam diagrams, web page import, Code Connect, asset export and SVG import, plus a targeting bug: a pinned file's commands could run in another file. Every fix has a regression test and was verified live in Figma Desktop. **No plugin re-import needed.**

### Fixed

- **A pinned file that isn't connected no longer sends commands to another file.** When the file pinned with `figma_navigate({ lock: true })` disconnected (its plugin closed, or Figma restarted), the pin was dropped after the grace period and commands went to whichever file was still connected, so edits meant for one file could land in another. The pin is now held: commands without a `fileKey` are refused with a message naming the file, user activity elsewhere doesn't take over, and the pin comes back when that file reconnects. `figma_list_open_files` reports it as `pinnedFileNotConnected`. Switching files or unlocking clears it.
- **`figma_navigate` to a file that isn't connected is an error.** It returned a plain status, easy to miss, and tools kept targeting whichever file was active. It now sets `isError` with code `FILE_NOT_CONNECTED` and says where tools point. With `lock: true`, commands are held for that file until it connects instead of going to the current one.
- **FigJam diagrams no longer stall with the diagram left on the board.** A route-check export of freshly built connectors could stay pending forever, so the build never reached its deadline or rollback: the bridge timed out and the diagram stayed on the board, unreported. Every await that runs while the diagram's nodes exist is now bounded by the time left. A stalled route export skips the remaining checks (the diagram is kept and reported), and a stalled font load rolls the build back as `TIMEOUT`. Font loads in the measure pass are bounded too.
- **Diagrams generated in parallel no longer land on top of each other.** Each call surveys the board for free space before drawing, so parallel calls all picked the same spot. `figjam_generate_diagram` and `figjam_replace_diagram` now draw one at a time per server; later calls wait (dry runs don't).
- **`figma_import_html` no longer hangs on a font Figma won't load.** Pages using `system-ui` resolve to SF Pro on macOS, which Figma lists but never finished loading, so the build timed out. Font loads now run in parallel with an 8 s limit each; a font that times out falls back like any failed font and isn't waited for again in later chunks of the same import.
- **A font that fails to load keeps its weight.** Every failed font fell back to the fallback font's Regular, so with SF Pro failing, a `system-ui` page lost all its bold text. The import now plans a fallback per font in the same weight and italic (SF Pro Bold → Inter Bold, Semibold → Inter Semi Bold), and the substitution report names the font actually used.
- **FigJam filled arrowheads point the right way.** Sequence diagram messages and `style.arrowhead: "filled"` used FigJam's `TRIANGLE_FILLED` cap, which points back along the line, so every filled arrow looked reversed. They now use `ARROW_EQUILATERAL`, FigJam's forward filled arrowhead.
- **Mobile captures of pages without a viewport meta tag.** Phones lay such pages out 980 px wide, so a 480 px frame came out 1724 px tall, mostly blank, with a false `HORIZONTAL_OVERFLOW` warning. The page is now laid out at the requested width, with a `NO_VIEWPORT_META` warning saying a phone would show the desktop layout zoomed out.
- **A clear error when Chrome's policy blocks the capture browser.** A managed Chrome that disallows remote debugging closes the DevTools connection a few seconds after launch; the import said only "The browser closed unexpectedly." It now says why and how to point `FIGMA_HTML_IMPORT_BROWSER` at an unmanaged build (Chromium or Chrome for Testing).
- **Code Connect: `titleText` maps to `title`.** A text property named after a prop plus "Text", "Label" or "String" now matches that prop exactly. Before, the property went unmapped and a nested instance's text could take the prop through synonyms.
- **Code Connect: unconnected instance props are valid JSX.** `figma_get_code_connect_map` rendered an unconnected icon swap as `icon={{/* Unmapped: … */}}`, an empty object if copied. It's now `icon={/* Unmapped: … */ undefined}`.
- **`figma_export_assets` re-runs report success.** A re-run where every file already exists returned `success: false` while not being an error; `success` now agrees.
- **`figma_import_svg` dry run: unchanged sets say "unchanged".** An existing component set whose variants were all unchanged was listed as `"update"` in `componentSets`.
- **Confirmations that come back declined no longer claim the user declined.** Some clients answer confirmation questions automatically without showing them (seen with a client in an auto-approve mode). The result now says the confirmation was declined and tells the agent to ask whether the user saw a question, and how to proceed if they didn't.

## [2.3.2] - 2026-11-29

A small fix found during the 2.3.1 live check: run in a FigJam board, the library tools blamed the Figma Desktop version or crashed, and `figma_list_open_files` listed the board like a Design file. FigJam behavior was checked live; Slides is assumed to match, since the plugin already skips variables there. **No plugin re-import needed.**

### Fixed

- **Library tools say when a file isn't a Design file.** In a FigJam or Slides file, `figma_get_library_variables` said the Figma Desktop build was too old, `figma_import_library_variable` said an API was missing, and `figma_extend_library_collection` / `figma_reset_variable_override` returned a raw `TypeError`. Those files have no variables or team libraries, and the tools now say so and point to a Design file. `figma_list_open_files` now reports each file's `editorType` and gives FigJam boards and Slides decks their real `/board/` and `/slides/` URLs instead of a `/design/` one, and `figma_get_status` builds the active file's URL the same way, so a board can't be mistaken for a Design file.

## [2.3.1] - 2026-11-28

A fix release for the team-library hang found while testing 2.3.0. Tested live in Figma Desktop: in two library files where Figma's team library had stopped answering (Altitude and CollegeTown), the variable listing and the SVG color-variable lookup gave up after 10 s and 15 s with the new messages; in files where it answered, they returned in milliseconds as before. Not run live: reading several libraries at once (none of the test files had libraries enabled), `figma_import_library_variable`'s deadline and the HTML import's overall limit, which the test suite covers. **No plugin re-import needed.**

### Fixed

- **Team library calls no longer hang when Figma stops answering.** Figma's team library can leave a plugin's request pending forever (seen live in 2.3.0 testing, in a blank file and in a library file). `figma_get_library_variables` now gives up on the listing after 10 s with an error saying the file's own variables still work. It lists every collection that answered and names the ones that didn't. Name filters are applied before anything is read, so a filtered call reads less. `figma_import_library_variable` gives up after 15 s and says a retry is safe. `figma_import_svg` with `color.variable` or `color.variableKey` stops its library lookup after 15 s. It reports that the libraries weren't checked instead of saying the variable doesn't exist, and one stuck library no longer hides the others. Its write step's variable import also gives up after 10 s without changing anything, and the batches after it aren't sent, since each would wait just as long. `figma_import_html` keeps all of its library work within one overall time limit, so many slow libraries can't outlast the bridge timeout.

## [2.3.0] - 2026-11-28

Diagrams, Code Connect and web page import. Ten new tools close the rest of the gap with Figma's own MCP server (`generate_diagram`, `get_figjam`, the Code Connect tools, `generate_figma_design` / `html_to_figma`) and keep the design-system angle: diagrams you can redraw in place and read back, Code Connect generated from your repo's real components and checked in CI, and web pages rebuilt as layers bound to your tokens. Every feature was tested live in Figma (Local Mode) before release, against blank files and the Altitude design system (Figma library + React and Web Components repo); what that testing found is fixed in this release and listed below. Not yet run live: the Code Connect CLI preview/publish/unpublish tools and Cloud Mode, which are covered by the test suite. **No plugin re-import needed.** **158 tools** (Local) / **124 tools** (Cloud).

### Added

- **FigJam diagrams from Mermaid or JSON** (`figjam_generate_diagram`, `figjam_replace_diagram`, `figjam_read_diagram`, in the `figjam` toolset).
  - **Generate** draws `flowchart`/`graph`, `stateDiagram`, `sequenceDiagram`, `erDiagram`, `gantt` and `architecture-beta` Mermaid, or a typed JSON graph (nodes, edges, groups) for anything else, as native FigJam shapes, connectors, sections and tables the team can edit. Our own parser reports errors with the line, column and a snippet; layout runs on the server (dagre for graphs, custom sequence, gantt and architecture layouts); the diagram lands in view beside existing content, in its own section. `dryRun` checks syntax and size without drawing.
  - **Labels never get cut off.** FigJam draws shape text at 150 % line height inside a per-shape text area it doesn't expose, and cuts the rest with "…". We measured that area live for every shapeType (2,128 measurements: padding that grows with size, rounded rectangles that switch insets at 300 px, cylinder and file caps, 16 shape types with an 80 × 80 floor) and size every shape from that model, measuring each label in FigJam's own text style. ER tables use FigJam's real cell padding and minimum column width, and ER ranks leave room for the crow's-foot caps, which FigJam otherwise drops along with the whole line.
  - **Replace** redraws a diagram in place from new source, or from its stored source to restyle. It keeps the diagram's id; stickies and shapes people added inside move into the new version and their connectors are re-attached; copies are never touched. If people edited the diagram, you're asked first (in Cloud Mode, pass `discardEdits: true` after asking).
  - **Read** lists the diagrams on a page, returns a diagram's source and exactly what people changed, or turns a hand-drawn board, section or selection into Mermaid (flowchart or ER) and a JSON graph that draws again. The Mermaid always re-parses.
- **Code Connect from your repo's real components** (`figma_generate_code_connect`, `figma_get_code_connect_map`, `figma_audit_code_connect`, and in Local Mode `figma_preview_code_connect`, `figma_publish_code_connect`, `figma_unpublish_code_connect`; new `codeconnect` toolset).
  - **Generate** writes `.figma.ts` templates by reading the Figma component's properties live (any plan, published or not) and your code component's real props: TypeScript types, `cva` variants and defaults, children, or a Web Components `custom-elements.json`. React wrappers made with `@lit/react` take their props from the manifest. It maps values (`Size=Large` → `size="lg"`, `Show Text` → `hideText` inverted, `State=Disabled` → `isDisabled`) and never invents a prop the code doesn't declare.
  - **Map** returns the code component and a snippet rendered from each instance's own values for the instances in a frame, to use before writing code from a design.
  - **Audit** reports coverage per label and config, and drift the Code Connect CLI doesn't check: renamed properties, stale variant values, deleted nodes, missing layers, and files CLI 2.x would refuse (for example `figma.connect` parser files, which CLI 2 no longer publishes). Its pass/fail status can gate CI.
  - **Preview, publish and unpublish** run your repo's own Code Connect CLI, isolated from the repo. Publish is a dry run first, and the real run publishes exactly what that dry run showed, after you confirm. Cloud Mode generates, maps and audits from file contents you pass and writes nothing.
- **Import web pages and HTML as editable Figma layers** (`figma_import_html`, in the `assets` toolset). Give it a live URL, your localhost dev server (Local Mode), an HTML string or a `file://` page; it renders the page in a real Chrome at one to four viewport widths and rebuilds each as a frame: real text with styled ranges and links, images, inline SVG as vectors, gradients, borders, radii and shadows. Auto layout and grids are applied where a simulation of Figma's layout reproduces the render. Colors, spacing (including grid gaps), radii, type and shadows that match your file's variables, text styles and effect styles are bound to them; values with no matching token are reported with the nearest one instead of invented. Capture states with `actions`, parts of a page with `selectors`, dark mode, and preview with `dryRun`. Local Mode uses the Chrome, Chromium, Edge or Brave you already have; Cloud Mode imports public pages through Cloudflare Browser Rendering.
- **Skills:** `code-connect` and `import-web-page`.

### Changed

- **`figma_bind_tokens` binds grid gaps** (`gridRowGap`, `gridColumnGap`).
- **`figma_enable_toolsets`** names the new tools that must be called by name because they overwrite or delete (`figjam_replace_diagram`, `figma_generate_code_connect`, `figma_preview/publish/unpublish_code_connect`).
- **New dependency:** `@dagrejs/dagre` 3.1.4 (MIT), pinned exactly, for graph layout.

### Fixed

- **Asset imports with `import //` or `import /*` in a name or SVG text** no longer fail in Design files. Figma's sandbox refuses any script containing `import` followed by `(`, `//` or `/*`, even inside a string; v2.2.0 escaped only the first form. Payloads now break up the keyword itself, as the new diagram, Code Connect and HTML scripts do.
- **Found while testing this release live, fixed before it shipped:**
  - Diagram labels were cut off in about 20 of 30 shape types, and ER table cells wrapped mid-word ("CUSTO / MER").
  - An ER relationship line between two stacked tables could disappear entirely.
  - Code Connect mapped nothing for `@lit/react` wrappers, and mapped Figma "Info" to code `neutral` through a synonym although the code declares `info`.
  - Every web page import failed after 60 s when Figma's team-library service didn't answer; library calls now have a deadline, the import continues with local tokens, and `LIBRARY_UNAVAILABLE` says so.
  - Web page imports merged nav links into one word ("DocsPricingSign in") and wrapped one-line button labels ("Get / started").

### Security

- **The Code Connect CLI is treated as code from your repo.** Only the three Local Mode CLI tools run it, after you trust that exact CLI file. It runs in a temporary folder outside the repo (so the repo's `.env` is never loaded) with a sanitized config, an allowlisted environment, timeouts and output caps; the token is only in the environment of confirmed runs and is scrubbed from all output.
- **Web pages load in a throwaway browser.** Each Local import uses a new, empty Chrome profile controlled over a pipe, refuses downloads and popups, and deletes the profile when it ends. Typing into password and payment fields is refused. Pages can't reach the Desktop Bridge's local ports: an in-page guard refuses those sockets, and one that gets through stops the capture (`BRIDGE_ACCESS_BLOCKED`). Cloud Mode refuses localhost, private-network and cloud-metadata addresses and limits imports per sign-in per day.


## [2.2.0] - 2026-11-28

Icons, images and assets, built for design systems. Three new tools bring SVG icon sets into Figma as real components bound to your tokens, place raster images, and export renders, code-ready icon SVGs and original images back into your repo. They cover what Figma's own MCP server does with `upload_assets`, `download_assets` and `generate_vector_illustration`, and add what a design-system team needs on top: variant sets from file names, updates that keep instance overrides, token binding, and exports shaped for code. **No plugin re-import needed**: everything runs through the Desktop Bridge plugin you already have. Local Mode and Cloud Mode.

### Added

- **`figma_import_svg`: SVG icons and illustrations as editable vectors, icon components and variant sets.**
  - **Sources:** SVG markup in the call, or in Local Mode `.svg` files and whole icon folders (recursive, with paging for large libraries).
  - **Components:** `asComponent` makes each icon a component whose artwork scales with the instance. `size` (or `width`/`height`) fits the art into a box, keeping the aspect ratio and centering non-square icons in a square.
  - **Variant sets from file names:** `variants.pattern` turns paths such as `24/outline/arrow-left.svg` into a component set `arrow-left` with `Size` and `Style` properties, laid out as a matrix with Figma's own set border. A set is never split across pages of a large import.
  - **Token binding:** `color` binds the icon color to a COLOR variable, local or from a library (`variable` or `variableKey`), or sets a plain `value`. It recognizes `currentColor` and single-color icons and leaves fixed accents and multi-color artwork alone, so a duotone icon keeps its accent.
  - **Re-importing updates icons in place.** When a component with the same name already exists, its artwork is replaced so every instance follows, instead of a duplicate being made. Where the layer structure is unchanged the update swaps geometry only, so instance overrides survive (for example a color someone changed on one instance). Unchanged icons are reported as `unchanged` and not touched. Before updating icons that have instances or are published, it asks first and saves a restore version to the file's history. Components that aren't plain artwork (text, nested instances, properties wired to layers) are never replaced. `onExisting: "skip"` or `"duplicate"`, and `keepOverrides`, give finer control.
  - **Drawing new icons:** the AI can write the SVG for an icon or illustration and import it, landing straight in a component bound to the icon token. No AI credits.
  - **Large batches and recovery:** imports run in chunks that lay themselves out, so 600 icons import in about 10 seconds. If Figma doesn't answer in time, nothing more is sent and the result carries a `runId`; running the same call with `resumeRunId` finishes the batch without duplicates. Long imports run as MCP Tasks where the client supports them.
  - **`dryRun`** reports what would be created, updated, skipped or refused, without touching the file.
  - **Editors:** Design files get components and variant sets; FigJam and Slides get plain vectors (inside the focused slide in Slides). Binding variables isn't available in FigJam (Figma has no variables API there), so FigJam uses `color.value`.
- **`figma_import_image`: PNG, JPEG and GIF images.** New image layers at natural size (a `@2x` file is placed at 1x) or fitted to a size, or the fill of existing layers by id (`scaleMode` FILL, FIT, CROP or TILE). From base64 data, or in Local Mode from files and folders. Batches are laid out in a grid, chunked by size so large images travel safely. Up to 8 MB per image.
- **`figma_export_assets`: assets for code.**
  - Renders of up to 50 layers as PNG, JPG, SVG or PDF. With no `format`, each layer's own Export panel settings are used (several files with Figma's suffixes); `format` and `scale` override them.
  - **Icons inside a screen:** `vectors: "include"` finds the icons and logos in a frame and returns each as its own SVG, deduplicated by main component, skipping backgrounds, text and photos.
  - **Original images:** `images: "include"` or `"only"` returns the original files behind image fills, byte for byte.
  - **Code-ready SVG:** `svg.currentColor` makes single-color icons recolorable with CSS `color`; `svg.removeSize` drops the fixed width and height and keeps the viewBox.
  - **Where the output goes:** Local Mode writes files into a folder you name, with `fileName` templates such as `"{set}/{variant}"`. `inline` returns images the AI can see plus SVG text. `urls` returns Figma-hosted links.
  - Renders come from the live file through the Desktop Bridge, so they reflect changes made a moment ago and need no token. PDF works without a token too.
  - Re-running an export into the same folder leaves existing files alone and says how many; `overwrite: true` refreshes them (unchanged files stay byte-identical, so git shows only real changes).

### Changed

- **New `assets` toolset** for the three tools (`FIGMA_TOOLSETS=assets` preloads it). The server instructions name icons, illustrations, images and asset export, so the AI finds the toolset when asked to draw or import an icon.
- **`figma_enable_toolsets` names the tools you must call by name.** Tools that can overwrite or delete (here `figma_import_svg` and `figma_export_assets`) can't run through `figma_call`, so the reply now lists the ones it just enabled and how to reach them if your client doesn't refresh its tool list.
- **The screenshot tools point to `figma_export_assets`** when what you need is a file for code (`figma_capture_screenshot`, `figma_take_screenshot`, `figma_get_component_image`).
- **New guide:** [Import & Export](https://docs.figma-console-mcp.southleft.com/import-export). The tools reference, the comparison with Figma's MCP server, mode comparison, security, FigJam and Slides pages are updated.

### Security

- **Every SVG is sanitized before it reaches Figma.** An allowlist removes scripts, event handlers, `foreignObject`, external links and references, and CSS that could fetch anything. The work an SVG can cause is bounded before Figma sees it: references through `<use>`, symbols, markers, patterns, gradients, clip paths, masks, inherited paints and `<style>` rules are counted toward one cap, so a small file can't freeze Figma's plugin thread (which can't be interrupted). The sanitizer itself runs in linear time with memory caps, so a crafted SVG can't stall the server. It was hardened over two rounds of independent attacks.
- **Export writes only inside the folder you name**: never through a symbolic link, never replacing a file unless you pass `overwrite: true`, and replacements are atomic.
- **Every write is pinned to the file that was checked**, so switching files mid-import can't send the rest of a batch to another file.

### Fixed during testing (never released)

Live testing in real Figma files found problems no automated test could, all fixed before release:

- Figma's plugin sandbox rejects any script containing the text `import(` (even inside a string), which blocked every icon update. All text sent to Figma is now escaped so this can't happen, whatever an icon is named.
- Figma copies a shape's fill onto the shape's regions. Treating those copies as multi-color artwork sent every filled icon down the path that resets instance overrides.
- SVG imports got a white background box; import sections stayed at FigJam's default 500×500 size.
- A file still being saved while it was read could be imported cut short.

### Internal

- `scripts/update-tool-counts.mjs` follows tool registrations nested inside registered modules (it undercounted Cloud Mode).
- `tests/published-dependencies.test.ts` no longer treats plugin-script text as an import.
- `REST_TOOLS` is now `OPEN_WORLD_TOOLS` in `src/core/tool-annotations.ts`.
- 450 new tests (2,552 in total).


## [2.1.2] - 2026-11-27

Community fixes and a dependency update. **Re-import the Desktop Bridge plugin** (`manifest.json`) to get the selection fix's plugin side; everything else works without it.

### Fixed

- **Colors keep their transparency in visual specs** (#165, thanks @goranai). The design-system kit and library tools reported a 25% black shadow as solid `#000000`. Colors below full opacity now come through with their alpha (`#00000040`).
- **Aliases no longer resolve into the wrong collection when two collection names slugify alike** (#160, thanks @rahul05ranjan). "Brand/Light" and "Brand Light" both become `brand-light`. A token path that both collections define resolved to whichever was read last; it is now left unresolved with a warning to rename one. Paths only one collection defines still resolve.
- **Gradient tokens export as CSS gradients** (#161, thanks @rahul05ranjan). CSS variables, SCSS, and Tailwind v3 and v4 wrote gradients as raw JSON. They now become `linear-gradient(...)`, including DTCG's array-of-stops form and color-object stops. Tailwind v3 puts them under `backgroundImage`. A gradient with an unresolved `{alias}` stop is skipped with a warning instead of producing broken CSS.
- **`figma_get_selection` reports a selection made before the plugin connected** (#157, thanks @pnd280). It used to say "Nothing is selected" until the next selection change. The plugin now sends its selection when it connects, and older plugins get a live read.
- **`figma_set_layout` keeps a frame's size when it turns auto layout on, and `wrap` works** (#154). Figma makes a frame hug its children when auto layout is switched on, so a 560px frame could shrink or grow. Turning on wrap now also fixes a hugging main axis, which Figma requires for wrapping.
- **"All bridge ports are taken" is explained** (#155). When all 10 ports were held by other sessions, every tool said to open the plugin. Tools now say the ports are taken and list the sessions holding them (port, pid, start time, last tool call), with what to do.
- **`figma_set_text` errors no longer add an unrelated "Make sure the node is a TEXT node" hint.**

### Security

- **The npm package audits clean** (`npm audit --omit=dev`: 0 vulnerabilities): `hono` 4.13.23 and `@hono/node-server` 2.1.11.
- **Cloud Mode uses the patched MCP SDK.** Its `agents` dependency pinned `@modelcontextprotocol/sdk` 1.26.0, which has four high-severity advisories. It now shares the 1.32 copy the rest of the server uses.


## [2.1.1] - 2026-11-27

Accessibility lint accuracy. **Re-import the Desktop Bridge plugin** (`manifest.json`) to get these fixes: they run inside the plugin.

### Fixed

Linting a real design system's control components with `figma_lint_design` reported WCAG problems that weren't there. All five causes were generic:

- **Focus rings on a child layer are recognised.** Only the variant's own border and shadow were checked, so a ring drawn as a "Focus Ring" layer was missed, and only the first focus variant was looked at. Now every focus variant is checked, layers included, and a ring only counts if the matching non-focus variant doesn't already have it. Container sets ("Checkbox Group", "Tabs") are no longer asked for their own focus variant; their items are.
- **A table isn't a tab control.** Control names matched as substrings, so "tab" matched "table". That flagged a table's surface for non-text contrast and failed every checkbox inside it for target size. Names now match whole words, and camelCase names like `IconButton` still count.
- **Disabled states are exempt from contrast**, as WCAG 1.4.3 and 1.4.11 say for inactive components: text and non-text contrast skip disabled variants and instances.
- **Reading order only counts content.** Text, instances and frames holding text are compared; a focus outline or a toggle's knob is decoration.
- **"Disabled without context" is a best-practice hint, not a WCAG AA warning.** It fired once per disabled variant of a component set, but only the screen using a control knows why it's disabled, and native `disabled` conforms. It's now reported once per set, in the `best-practice` group.

On Altitude's control components this took the false findings to zero (Table 19 → 0, Checkbox 7 → 0) while the one real issue, a hover state at 4.1:1, is still reported. Each case has a regression test that fails on the previous code.


## [2.1.0] - 2026-11-27

### Added

- **`figma_reset_variable_override`** puts a variable in an extended collection back to the value it inherits, in one mode or all. Figma's API only clears every mode at once, so resetting one mode keeps the others' overrides.
- **`figma_extend_library_collection` extends the file's own collections** (`collectionId`), not only library ones. Its listing now shows both kinds.

### Fixed

- **Write tools no longer report success for changes Figma refused.** The plugin passed a refused command back as an ordinary result, so tools that didn't check it said "updated successfully" and nothing was written. For example, `figma_update_variable` with a mode id Figma rejects. The server now treats any refused command as an error, with every installed plugin version, so the tool returns Figma's reason. Affected tools that didn't check: variable update, rename, add/rename mode, create collection, and most Slides and FigJam tools.
- **Extensions of library collections are readable.** `figma_get_variables` filtered by such an extension returned nothing, because its variables belong to the library rather than the file. It now returns every variable with its value in each mode of the extension, marked overridden or inherited.
- **An extension's `defaultModeId` is its real mode id.** Figma reports it in a short form (`12:0`) that it then refuses as a mode id; it now matches the extension's modes.
- **A collection filter that matches only empty collections returns them** instead of an empty list, so an empty collection doesn't look missing.
- **`figma_get_library_analytics`:**
  - Lists unused assets. Figma only reports assets that are in use, so the tool now compares against what the library publishes. If that list can't be read, the result says unused wasn't checked.
  - Names variants with their component set (`Button / Variant=Primary, State=Default`); many variants share names like `State=Default`.
  - Explains an empty result: the file publishes nothing, or nothing uses it yet.
  - A 404 now says the token's account can't open the file. It used to blame the plan.
  - No insertions or detachments in the date range is no longer reported as "nothing uses them". Existing uses are shown by metric `usages`.
  - Unused assets are counted per asset, not per name. Variables are named with their collection, since two collections can share a name.

## [2.0.0] - 2026-11-26

The biggest update to how the server talks to AI clients since it began. It is rebuilt on the MCP SDK v2, much cheaper to run, and built around one rule for generating designs: build with what the design system has, and mark what it doesn't. **Re-import the Desktop Bridge plugin** (`manifest.json`) to get the lint fixes.

### ⚠️ Upgrading from 1.x

- **Tools now load in toolsets (Local Mode).** A core set is always listed: status, navigation, component search and resolve, building, token binding, audit, lint, screenshots and `figma_execute`. The rest are grouped into toolsets (`inspect`, `variables`, `components`, `parity`, `docs`, `debug`, `motion`, `figjam`, `slides`, `extraction`) that the AI switches on with `figma_enable_toolsets` when a task needs them. AI clients handle this on their own.
- **Scripts or automations that call a non-core tool by name** without enabling its toolset first now get the protocol error `Tool <name> disabled`. Set **`FIGMA_TOOLSETS=all`** to list every tool as before, or `FIGMA_TOOLSETS=variables,parity` to preload the toolsets you always use. (`figma_call` on a tool whose toolset is off names the toolset to enable. It runs only non-destructive tools from enabled toolsets, so per-tool permission rules in your client still apply to core and destructive tools.)
- **`figma_get_variables`** no longer lists `useConsoleFallback` and `parseFromConsole`. Both had done nothing since the CDP removal. Calls that still pass them work, because unknown arguments are ignored.
- **Cloud Mode is unchanged.** It still lists every tool and runs on SDK v1.

### Added

- **MCP SDK v2 and protocol 2026-07-28** for the local server. Clients on 2025-era protocols keep working.
  - **Skills over MCP:** seven skills are served by the server and load only when used. Covered: generating with the design system (Figma and code), grading a generation, design↔code parity, token sync, accessibility review, and connection troubleshooting.
  - **MCP Tasks:** slow tools (design-system kit, health audits) can run as tasks the client polls instead of blocking.
  - **Confirmation prompts:** destructive operations ask the person first (deleting a variable collection, a replace-mode token import, removing dev resources). Each confirmation is tied to the exact file and items, so a file switch between question and answer can't redirect it.
  - **Behavior hints on every tool** (read-only, destructive, idempotent, open-world), checked by a test.
- **Toolsets:** `figma_enable_toolsets` and `figma_call`, described under Changed.
- **Design-system adherence.** Generation builds with real components and marks gaps instead of inventing look-alikes.
  - **`figma_resolve_components`** maps each UI need to a real component: matched, possible (a person confirms) or gap. A gap comes back as an explained `GAP:` note to place where the element belongs. `parts` checks that a matched component has what the request needs, such as a card's image, and reports missing parts. It returns default-variant keys ready to instantiate, and archived or private components are never offered.
  - **`figma_audit_adherence`** checks a built frame for hand-built look-alikes, new or off-system components, hand-drawn vectors, values not bound to variables or styles, and instance overrides. It also checks the gap notes: a note that doesn't explain itself is flagged, and a note standing in for a component the system has is an error.
  - **`figma_audit_code_adherence`** runs the same check on generated code: re-implemented components, unknown tokens, hardcoded colors and lengths, Tailwind arbitrary values, and raw HTML where the system has a component.
  - **`figma_check_library_parity`** pairs a Figma library with its code library and compares props, variants and states. It reads a Custom Elements Manifest or React source (`cva` variant maps and TypeScript literal unions), and it honors recorded decisions (contracts' `omit`/`pairWith`, or inline).
  - **`figma_bind_tokens`** binds spacing, radius, size, opacity and typography to existing variables, and applies text and effect styles. It never creates a token; an unknown name comes back with the closest real ones.
- **New Figma APIs, all in optional toolsets:**
  - **`figma_manage_dev_resources`** lists, adds, edits or deletes the code, Storybook and docs links on components in bulk.
  - **`figma_find_usages`** shows where a style, variable or component is used, so you can check the impact before changing or retiring it.
  - **`figma_get_library_analytics`** reports library usage across the organization: instances, unused assets, insertions and detach rates. It needs Enterprise and a token with `library_analytics:read`.
  - **`figma_extend_library_collection`** creates an extended collection (a brand or product theme) from a library collection. It also needs Enterprise.
- **`figma_get_component_for_development_deep`** takes `css: true` to return Figma's generated CSS for the node and its layers.
- **`figma_get_design_system_summary`** lists Figma Specs documents in the file (title and page). Spec content isn't readable from plugins, so the summary points to Figma's MCP server for it.

### Changed

- **~85% fewer tokens of tool definitions per message.** Every listed tool's definition is sent to the model with every message. Listing all tools cost ~59,600 tokens; the core set costs ~9,200, and a toolset adds only its own tools. Clients refresh their list when a toolset is enabled. Verified in Claude Code, where the enabled tools appeared and ran directly.
- **Shorter tool descriptions** for the core tools, with every rule kept: about 27% less text. Haiku and Sonnet both picked the right tool and arguments on all 32 tasks of a tool-choice test, before and after.
- **Smaller results.**
  - Lint, accessibility, design-system extraction, token and Cloud tool results are compact JSON instead of indented, about half the size for nested data.
  - Component search returns a one-sentence description per hit, drops repeated fields, and hides private and archived components. On a 25-result search that is 28–41% smaller.
- **The generation skill builds a section per script, not a node per tool call.** On a full dashboard build this cut tokens from ~166k to ~125k, tool calls from 35 to 22 and time from 7.4 to 2.7 minutes, with the audit still at 100.
- **Unclear component matches are settled by checking the candidates first.** If one clearly fits, the AI uses it and says why. It asks the person only when it's a genuine toss-up. This prevents gap notes for things the system can do.

### Fixed

- **`figma_lint_design` WCAG false positives** (plugin re-import):
  - Contrast now accounts for alpha.
  - A control passes non-text contrast if either its fill or its border reaches 3:1.
  - Group containers are no longer treated as tap targets.
  - The spacing exception for target size is applied.
- **Token export:** a number variable scoped only to color opacity (`COLOR_OPACITY`) exports as a 0–1 number, like `OPACITY`, instead of as a dimension.
- **Dev-resource and library lookups** are time-bounded. Figma doesn't answer them while a file's window is in the background, so they now report "focus the file's window and retry" instead of hanging.


## [1.46.0] - 2026-10-29

Shaders, layout, wide-gamut color and text typography, built on Figma's Plugin API Updates 130–141. Server-only: no plugin re-import needed.

### Added

- **`figma_list_shaders`** lists the shaders applied in a file, page or layer: each one's id, kind (fill or effect), the layers using it, and its properties with name, type and default. It also lists shaders from your libraries.
- **`figma_apply_shader`** applies a shader to fills, strokes or effects, or changes one already applied, with properties set by name (`{turbulence: 40, cloudColor: "#E8F4FF"}`) instead of Figma's internal property keys. Colors take hex, any property can bind a variable, and an unknown name changes nothing and lists the valid ones.
- **`figma_set_layout`** sets auto layout or grid layout in one call: direction, gap, padding, alignment including `SPACE_EVENLY` and `SPACE_AROUND`, wrap, and sizing; grid tracks written CSS-style (`"240px 1fr 1fr"`, `"repeat(3, 1fr)"`, `"auto"`), gaps, auto rows, auto flow, and child placement with spans. Before this, layout needed `figma_execute`.
- **`figma_set_fills` and `figma_set_strokes` accept CSS colors**: `oklch()`, `oklab()`, `lab()`, `lch()`, `color(display-p3 …)`, `rgb()` and `hsl()`. Fully opaque OKLCH and P3 colors keep their source color space in Figma. Hex colors work exactly as before.
- **`figma_set_text` sets text wrap style and variable-font axes**: `textWrapStyle` (`BALANCE` or `PRETTY`, like CSS `text-wrap`) and `fontVariations` (`{wght: 550}`), with the font's real axes listed when one is wrong. `text` is now optional, so styling can change without retyping the text.

## [1.45.1] - 2026-10-29

Patch, server-only: no plugin re-import needed.

### Fixed

- **`figma_get_code_layers` no longer hangs on a file in a background window.** Figma never answers dev-resource and related-link lookups while a file's window isn't focused, so the tool waited out its 2-minute timeout and returned nothing. Each lookup now gets 3 seconds, and after the first one runs out the rest are skipped. The tool returns the code layers it found, with `linksUnavailable: true` and a note to bring the file to the front for links.
- **Tool docs match the tools again.** An audit of every tool's real parameters against the docs fixed examples that used parameters which don't exist: `figma_take_screenshot`, `figma_instantiate_component`, `figma_create_child`, `figma_add_component_property`, `figma_create_variable`, `figma_get_token_values` and `figma_set_text`. It also added sections for `figma_reconnect`, `figma_get_component_for_development_deep` and `figma_analyze_component_set`, and fixed the quick-reference grouping: Slots tools appeared under Code Layers, and component-property tools under Shared Library Variables. The homepage now covers Motion.

## [1.45.0] - 2026-10-28

Motion tools and motion tokens, built on Figma's Plugin API Updates 130–141. Server-only: no plugin re-import needed.

### Added

- **Motion tools.** Five new tools for Figma Motion (beta):
  - `figma_get_animations` reads a layer's animation styles, keyframe tracks and timeline, with CSS easings and token bindings.
  - `figma_apply_animation` animates a layer with a Figma preset, a custom animation style, or manual keyframes for any animatable property, paint color or effect. Easing can bind to an EASING variable and a preset's duration to a TIMING variable.
  - `figma_remove_animation` removes an animation style, a keyframe track, or everything.
  - `figma_manage_animation_styles` lists Figma's presets with their options, and creates, updates and deletes reusable custom animation styles.
  - `figma_export_animation` exports an animated frame as MP4, GIF or WebM (Local Mode writes the file and won't replace an existing one without `overwrite: true`; Cloud Mode returns base64 up to 5 MB).
- **`figma_get_code_layers`** finds Figma code layers on a page or across the file. Figma's APIs don't expose code-layer source, so the tool reports position, size and linked dev resources, and points to Figma's own MCP for creating and editing them.
- **Motion tokens can be written.** `figma_import_tokens` now creates and updates TIMING and EASING variables from DTCG `duration` and `cubicBezier` tokens, where it used to skip them. `figma_create_variable`, `figma_batch_create_variables`, `figma_batch_update_variables` and `figma_setup_design_tokens` accept TIMING (seconds, `"300ms"`, `"0.3s"`) and EASING (`cubic-bezier(...)`, a Figma easing name, or `spring(bounce)`).

### Fixed

- **Easing variables export again.** Figma changed the EASING value shape in August 2026 (`easingFunctionCubicBezier` / `easingFunctionSpring`), and `figma_export_tokens` only read the earlier shape, so new easing variables exported as plain strings. Both shapes are read now. Springs and holds keep their exact value in `$extensions["figma-console-mcp"].spring` for round-trip, and changing only a spring's bounce is detected on import.
- **No more endless motion-token diffs.** Figma stores motion numbers at 32-bit precision (0.2 reads back as 0.20000000298), so a re-import would always see a change. Exported easing curves and durations are rounded.

## [1.44.2] - 2026-10-27

Cloud Mode fix, server-only: no plugin re-import needed.

### Fixed

- **Looking up a library component by key works in Cloud Mode.** `figma_get_library_component_by_key` calls Figma's `/v1/components/:key` and `/v1/component_sets/:key`, which need the `library_assets:read` scope, and Cloud sign-in never asked for it, so those calls returned 403. Sign-in now requests it, and Figma's consent screen lists *"Read published components and styles data"*. Existing Cloud sessions keep their original scopes: sign in again to use these lookups. Personal access tokens need **Library assets** (see the setup guide).


## [1.44.1] - 2026-10-27

A Cloud Mode sign-in fix, clearer token-scope errors, and up-to-date setup guides for Codex, Gemini CLI and Antigravity. Server-only: no plugin re-import needed.

### Fixed

- **Cloud Mode no longer rejects a working personal access token that lacks the Current user scope.** Cloud Mode checks a token by calling Figma's `/v1/me`, which needs `current_user:read`. Figma answers **401** for a bad token but **403** for a real token without that scope, and both were treated as `invalid_token`. Our setup guide never listed that scope, so tokens made by following it were rejected. A 403 now counts as a genuine token.

### Changed

- **A 403 from the Figma API says what's missing.** The error now names the request and the scope it needs, for example *"GET /v1/files/…/components needs the library_content:read scope"*, and says how to fix it. For variables, it explains that Figma only grants that scope on Enterprise plans and points to the Desktop Bridge instead.

### Documentation

- **Complete token scope list.** The setup guide now lists every scope the server's REST calls use: File content, File versions, Library content, Library assets, Comments, Current user, and Variables (Enterprise, optional). Library content, Library assets and Current user were missing. A new troubleshooting entry maps each 403 to the scope it needs. (Thanks to @arevlo-flow for raising this in #42.)
- **Setup for OpenAI Codex, Gemini CLI and Google Antigravity**, written against each platform's current docs and checked with `@openai/codex` 0.165.0 and `@google/gemini-cli`. (Thanks to @abhijitchirde for #19.)
  - Codex: the CLI command, the app and IDE form, and `~/.codex/config.toml`. The guide raises Codex's default 10 s startup and 60 s tool timeouts, which are too short for a first `npx` download and for long `figma_execute` calls.
  - Gemini CLI: `gemini mcp add -s user` and `settings.json`, with a note that Antigravity CLI replaced Gemini CLI for free-tier and Google One accounts in June 2026.
  - Antigravity (IDE, CLI, app): `mcp_config.json`, with `timeoutSeconds: 300`.


## [1.44.0] - 2026-10-27

Local Mode can serve MCP over HTTP, so several local clients can share one server. It's opt-in and server-only: nothing changes unless you set the new variable, and no plugin re-import is needed.

### Added

- **Optional Streamable HTTP endpoint (#48).** Set `FIGMA_MCP_HTTP_PORT` (for example `9300`) and the server also serves MCP at `http://127.0.0.1:<port>/mcp`, alongside stdio. Any local MCP client can then connect to a running server and share its Desktop Bridge connection, instead of each client starting its own.
  - Each HTTP client gets its own session, just as each stdio client gets its own server, and all of them share the plugin connection.
  - Sessions close when the client ends them, after 30 minutes idle, or (least recently used first) past 32 open. Clients reconnect on their own.
  - The URL appears in the server's port file (`mcpHttpUrl`), in `figma_get_status` under `transport.mcpHttp`, and in `otherInstances`, so other tools can find it.
  - It only serves loopback. It binds `127.0.0.1` and refuses any request whose `Host` isn't localhost, which blocks DNS rebinding, and any request from a browser page that isn't on localhost. Set `FIGMA_MCP_HTTP_TOKEN` to also require `Authorization: Bearer <token>`.
  - If the port is taken or the value is invalid, the endpoint stays off and `figma_get_status` says why. stdio keeps working.


## [1.43.0] - 2026-10-27

Security dependency update, server-only: no plugin re-import needed, and tools behave as before.

### Security

- **Upgraded `@modelcontextprotocol/sdk` to 1.32.1 and `zod` to 4 (#141).** This clears all seven production advisories against the npm package, including GHSA-46jr-4wx8-v453, where a single request could exhaust server memory during validation, and GHSA-mrhx-c7xc-m3w5 in zod. `npm audit --omit=dev` now reports 0 vulnerabilities. The fix covers Local Mode and both Cloud endpoints (`/mcp` and `/sse`).

### Changed

- **Tool schemas are generated by zod 4.** The tools, parameters and validation rules are the same. What clients see differs slightly: the top-level `additionalProperties: false` is gone (unknown arguments were already ignored), integer parameters carry a safe-integer `maximum`, and invalid arguments are reported as *"Invalid input: expected string, received number"* instead of *"Expected string, received number"*.
- **No `propertyNames` in tool schemas.** zod 4 adds `propertyNames: {"type": "string"}` to every key/value parameter (such as `valuesByMode` or `overrides`). It adds nothing, since JSON keys are always strings, and Gemini rejects it with a 400, so the server removes it from `tools/list`.
- The Cloudflare Worker stays on `agents` 0.7. Version 0.30 and later need a newer Workers runtime and compatibility date, which will ship with the `wrangler` upgrade (#145).


## [1.42.1] - 2026-10-27

Two reliability fixes, server-only: no plugin re-import needed.

### Fixed

- **Commands no longer pile up behind a plugin that's stuck on a timed-out script (#94).** Figma can't interrupt a running plugin script, so after a timeout the plugin may still be working, and every command sent after it waited in line. Each one timed out in turn, and could still run long after the caller gave up. Now:
  - The first timeout says the script may still be running in Figma.
  - If a second request times out behind an unanswered one, the error says which request the plugin is stuck on.
  - Later commands to that file then fail immediately with *"The Desktop Bridge plugin is still busy with … sent Ns ago"* instead of being queued.
  - The busy state clears when the plugin's late reply arrives, when the plugin is closed and reopened, or after 10 minutes. Other files aren't affected. A late reply is logged instead of being dropped silently.
- **A new server no longer shuts down one that's in use (#69).** When all ten ports (9223–9232) were taken, for example by one server per Codex thread, a new server ended the *oldest* running server, even if a thread was working with it. Servers now record their last tool call in their port file. Eviction ends the *least recently used* server, so a thread that never touched Figma goes first, and it never ends a server started or used in the last two minutes.

### Changed

- **`figma_execute` accepts a `timeout` of up to 300000 ms (5 minutes)**, up from 30000, for long scripts. The default stays 5000 ms.


## [1.42.0] - 2026-10-27

`figma_get_comments` now returns comment threads in a compact form, with filters and paging. On a file with hundreds of comments the response drops from about 97K characters to under 10K. Server-only: no plugin re-import needed. Thanks to @OAPrilepa (#139).

### Changed

- **Comments come back as threads.** Each result is a root comment with its replies, newest activity first. The compact default keeps the author handle, message, timestamps, pinned node, resolved time and reaction counts. Pass `format: "full"` for the raw Figma API fields.
- **Results are paged: 30 threads by default.** Use `limit` (up to 200) and `offset`; `summary.has_more` says when more remain. Callers that relied on getting every comment in one call should pass a higher `limit` or page through.
- **Summary counts are per thread.** `summary.total`, `active` and `resolved` count threads, not comments. `summary.comments_total` counts every comment, including replies, and `summary.matched` counts threads that passed the filters.

### Added

- **`node_id`, `thread_id` and `since` filters.** `node_id` returns threads pinned to that node, and by default to anything nested inside it. A `node-id` in a pasted `fileUrl` does not filter. `thread_id` (a root or reply id) returns that thread even if it is resolved. `since` keeps threads with activity at or after an ISO date.

## [1.41.5] - 2026-10-27

A fifth round of component-set analysis fixes. They come from comparing, property by property, every variant the analyzer reported as unchanged against its default, across every component set in three more files. **Re-import the Desktop Bridge plugin** (Plugins → Development → Import plugin from manifest → `~/.figma-console-mcp/plugin/manifest.json`) to get them.

### Fixed

- **`figma_analyze_component_set` reported no change for 67 variants that do differ from their default.** Six kinds of change were never compared:
  - **Paints other than solid colors.** Gradients, image fills and paint opacity were ignored, so a badge's gradient per variant, a thumbnail's image vs loading state, and a cursor stroke faded to transparent all came back as no change. Fills and strokes now read as the token, the hex, `linear-gradient(#a, #b)` or `image`, with `@0.5` when the paint is partly transparent.
  - **Corner radius.** Round vs square chips and buttons, progress-bar shapes and toggle-group ends now report `cornerRadius`/`variantRadius` (a number or token, or `"tl tr br bl"` when the corners differ).
  - **Typography and label text.** Text layers now report changes to font size, family and style, underline, case, line height, letter spacing and the text itself (`Upload photo` → `Upload poster`).
  - **Swapped spacing and size tokens.** A variant can bind padding, gap or width to a different token while the value in the current mode stays the same. These now show up under `tokens`, e.g. `{ "paddingLeft": "space/inset-b" }`.
  - **Nested layer geometry.** Changes to a nested layer's size and rotation, and to its position when auto-layout doesn't place it (a tooltip pointer moving between corners), are reported under `layers`.
  - **Vector shapes.** Icon paths and progress arcs that change between variants are reported as `shape`.

- **Analysis gets 120 seconds instead of 30.** Comparing all of the above costs about 2–3× more time per variant (CBDS Button, 135 variants: 1.0 s → 2.8 s), so very large sets could have hit the old limit.

After the fix, across 1,800+ variants in three files (CBDS, Eventz, FDS Evals), every variant reported as unchanged is identical to its default.


## [1.41.4] - 2026-10-26

More component-set analysis fixes, found by running v1.41.3's shipped plugin against a real file. **Re-import the Desktop Bridge plugin** (Plugins → Development → Import plugin from manifest → `~/.figma-console-mcp/plugin/manifest.json`) to get them.

### Fixed

- **`figma_analyze_component_set` missed background changes on buttons.** A button's background usually sits on the variant itself, while the layer the analyzer treats as the main one is the label frame inside it. A hover that only changes the background came back as no change, and Primary vs Danger only reported the text color. Each variant's `diffFromDefault` now includes `variantFill` and `variantStroke` (e.g. `"variantFill": "semantic/color/background/primary/weak"`).
- **Variants that differ only in auto-layout diffed as identical.** On a Button Group, `Alignment=Center` only changes the variant's alignment. It now reports `layout: { "primaryAxisAlignItems": "CENTER" }`. Direction, alignment, gap and padding are compared.

On the test file, every variant in its 26 component sets now reports a difference, except four that really are identical to their default (checked property by property).


## [1.41.3] - 2026-10-26

Component-set analysis fixes found by live-testing v1.41.1 on four more design-system files. **Re-import the Desktop Bridge plugin** (Plugins → Development → Import plugin from manifest → `~/.figma-console-mcp/plugin/manifest.json`) to get them.

### Fixed

- **`figma_analyze_component_set` missed state changes below the first layer.** The diff read fill, stroke and text from one child layer, so a change anywhere deeper looked like no change. A radio button's checked and hover states swap the nested icon instance, whose vector changes fill token, and its disabled state sets opacity on the variant itself. All of these came back as `diffFromDefault: null`. Each variant's `diffFromDefault` now has a `layers` entry, keyed by layer path (`"Icons/Radio › Icon": { "fill": "color/content/weak-hover" }`, `"Icons/Radio": { "component": "state=hover" }`), plus `variantOpacity`, `layersAdded` and `layersRemoved`. On that file, 8 of 9 variants now report their differences, up from 4.
- **A layer hidden in every variant was reported as a change on all of them.** On a 135-variant button set, every non-default variant listed `visibilityChanges: { "Icon": false }`, even though the default hides it too. Visibility is now compared in both directions, and only real differences are reported: `false` means hidden in this variant, `true` means shown here but hidden in the default.
- Opacity values are rounded (`0.4`, not `0.4000000059604645`).


## [1.41.2] - 2026-10-26

Server-only: **no plugin re-import needed** beyond v1.41.1's.

### Fixed

- **`figma_get_design_system_summary` and `figma_get_token_values` reported 0 tokens on every file.** They read the variables response from the wrong field, so the token half of the design-system cache was always empty, even on a file with 15,206 variables. Those tokens now come through: 6,443 color and number tokens for that file. This was the `{}` from `figma_get_token_values` reported in #120.


## [1.41.1] - 2026-10-26

Fixes for component analysis, component loading on large files, and variable paging. **Re-import the Desktop Bridge plugin** (Plugins → Development → Import plugin from manifest → `~/.figma-console-mcp/plugin/manifest.json`) to get the component fixes. Everything else works without it.

### Fixed

- **`figma_analyze_component_set` reported no differences between variants.** The default variant was found by searching names for a lowercase `state=default`, so sets named with Figma's usual `State=Default`, or with no state axis at all, had no default and every `diffFromDefault` was null. It now starts from Figma's own default variant (preferring a resting state when there is a state axis) and reports it as `stateMachine.defaultVariant`. Diffs now include width, height and added/removed child layers, so a 44px variant and a 284px variant no longer read as identical. Plugin re-import required. Reported by @slava-lilg (#121).
- **Loading a file's components could time out after 300 seconds** (`figma_search_components`, `figma_get_design_system_summary`, `figma_get_design_system_kit`) on files that load in about a second. The plugin paused between batches of pages with `setTimeout`, and plugin timers are heavily throttled while Figma is in the background, so a few pauses could take minutes. The pauses are gone, and components are found with Figma's native search instead of a walk over every layer. On a 3,000-component library: 16.6s → 1.5s, same results. Plugin re-import required. Reported by @slava-lilg (#120).
- **`figma_get_design_system_summary` reported "0 components" when the component fetch failed.** It now returns `success: false` and leaves the component counts unknown (#120).
- **`figma_search_components` ranked results in file order**, so a component whose description mentioned "button" could come before the Button component. Results are now ranked: exact name, then name prefix, then name contains, then description-only matches.
- **`figma_get_variables` ignored `page`/`pageSize` with `format: "full"`.** It returned every variable with no `pagination` object. Passing either now pages the full dataset and reports `pagination`. Reported by @muloka (#98).
- **The `pagination` object had different field names depending on where the data came from** (`page`/`totalItems` from the REST API). It's now always `currentPage`, `pageSize`, `totalVariables`, `totalPages`, `hasNextPage` and `hasPrevPage`. Freshly fetched filtered results were also missing `pagination` entirely. Reported by @muloka (#99).
- **`figma_get_component_for_development_deep` crashed on text with mixed case or decoration** ("Cannot unwrap symbol"). Mixed values are now reported as `"MIXED"`, with per-range styles in `styledSegments`. From community PR #85 by @DarWiM. Plugin re-import required.

### Changed

- **`figma_get_component_for_development_deep` accepts `depth: 0` for unlimited depth** (the tool description already promised it; values above 20 were clamped). Unlimited requests get a 120s timeout. From community PR #86 by @DarWiM, extended to Cloud Mode.


## [1.41.0] - 2026-10-26

Security fixes for Cloud Mode sign-in, two data-loss fixes, and a sweep of the open issue tracker. Server-only: **no plugin re-import needed**. Cloud Mode users who connect through a client other than Claude.ai or a local app will see an "Authorize access" page when they sign in. Existing `/sse` connections need to reconnect once.

### Security

- **Cloud Mode `/sse` sessions could use another user's Figma token.** Every `/sse` session read its token from one storage slot shared by all users, so REST calls ran with whichever user (or personal access token) had connected most recently. Each session now uses the token its own client presented, and each session id is bound to that token: a request that names a session with different credentials is refused. The shared slot is gone. The `/mcp` endpoint was not affected. Reported in #104.
- **Cloud Mode sign-in could hand an authorization code to an attacker.** `/authorize` sent the code to any `redirect_uri`, and the "code" was the client's public `client_id`, reusable for the life of the token. Now:
  - Codes are random, single-use, expire after 10 minutes, and are bound to the client, its redirect URI and its PKCE challenge. PKCE (S256) is required.
  - A registered client's redirect URI must match its registration; loopback redirects may use any port (RFC 8252).
  - Any destination other than a loopback address or Claude's hosted callback shows a consent page naming where access will be sent. This includes clients whose registration has expired.
  - The flow must finish in the browser that started it, so a sign-in link started by someone else can't deliver your code to them.
  
  Reported in #104.
- **The OAuth error page reflected its query parameters as HTML** (`/oauth/callback?error=…`). They are now escaped. Reported in #104.
- **`figma_scan_code_accessibility` executed scripts contained in the HTML it scanned.** JSDOM ran with `runScripts: "dangerously"`, and a `<script>` could reach the Node process. Scripts and inline handlers in scanned HTML no longer run; axe-core is loaded separately. Local Mode only. Reported in #104.
- Two attribute values in the token browser app are now escaped.

### Fixed

- **`figma_import_tokens` could delete every variable in a file and report success.** With a `configPath` whose source folder held `tokens.json` (the default pattern is `*.tokens.json`), the import read no files, returned `success: true` with no warnings, and planned to delete all variables; `strategy: "replace"` would have carried that out. A source folder with no matching files is now an error that names the JSON files it found, and any import that parses no tokens is refused. Reported by @slava-lilg (#122).
- **`strategy: "replace"` deletes only inside the collections the token files contain.** A file covering one collection used to make every other collection's variables delete candidates. They are now left alone, with a warning.
- **`figma_arrange_component_set` deleted other arranged component sets.** Each run removed every "Component Container" on the page, and each container holds its component set, so arranging a second set deleted the first set and all its variants. Only the set's own previous arrangement is replaced now. Reported by @cforsyth77 (#53).
- **`figma_export_tokens` and `figma_import_tokens` used a stale copy of the variables.** Both read the snapshot the plugin takes when it opens, so renames and `codeSyntax` changes made afterwards were missing from exports, and imports compared against old names. Both now read variables live. If the live read fails, export falls back to the snapshot and says so. Reported by @marcinkwiatkowski605 and @BoTsch50 (#91).
- **On Windows, abandoned servers never exited**, holding one port each until all ten were taken. The server now exits when its client closes stdin. From community PR #140 by @RomanOdokienko (#116).
- **`figma_get_console_logs` and `figma_watch_console` claimed to capture any plugin's logs.** They only see the Desktop Bridge's own sandbox, because Figma runs one plugin at a time, each isolated. The descriptions and docs now say so (#119).
- **The README's "Recommended Connection" section pointed npx users at the npx cache.** It now gives the stable `~/.figma-console-mcp/plugin/manifest.json` path and `--print-path`. The README, `--print-path` and `figma_get_status` explain that the folder is hidden on macOS and how to open it in Figma's import dialog (⌘⇧G). Reported by @muloka (#100, #101).
- The published `dist/local.js` is marked executable (#73).

### Added

- **`figma_batch_create_variables` and `figma_setup_design_tokens` accept aliases**: pass a `VariableID:…` value, as `figma_batch_update_variables` already allowed. Reported by @muloka (#52).
- **`fileKey` targeting for the five Slots tools**, so they can act on a connected file without switching the active file. Rejected in Cloud Mode, which pairs with one file. From community PR #112 by @Wolfr.

### Changed

- Dependencies updated within their semver ranges (`npm audit fix`); production advisories dropped from 12 to 2. The remaining two (`@modelcontextprotocol/sdk` < 1.32, `zod` < 4.6.6) require a coordinated upgrade of the Cloudflare `agents` package, tracked separately.


## [1.40.9] - 2026-10-02

Support for Figma's composed colors: a color variable set to another color at an opacity ("grey/900 at 50%"). Server-only: **no plugin re-import needed**.

### Fixed

- **`figma_export_tokens` failed on color variables bound to another color with an opacity.** Figma stores these as a color plus a separate opacity, either of which can be a variable. The export knew only plain colors and plain aliases: JSON formats dropped the token with "COLOR value isn't an RGB object", and CSS wrote `--overlay: [object Object];`. Each format now keeps the link to the primitive where it can express one, and writes the color Figma renders where it can't:
  - CSS and Tailwind v4: `color-mix(in srgb, var(--grey-900) 50%, transparent)`, or `calc(var(--opacity-50) * 1%)` when the opacity is a variable.
  - SCSS: `rgba($grey-900, 0.5)`.
  - Tokens Studio: the primitive reference with an `alpha` modifier.
  - DTCG: `$value` is the resolved color, and `$extensions["figma-console-mcp"].composedColor` records each mode's color and opacity.
  - TypeScript, JSON, Tailwind v3 and Style Dictionary v3: the resolved color.
  
  Reported by Isabella Minzly.
- **`figma_import_tokens` writes the composition back.** A DTCG file's `composedColor` is applied as Figma's color + opacity value on update and on create, including references to variables created in the same import, so the token stays linked to its primitive instead of being flattened. Editing only `$value` (and not `composedColor`) imports the new color as a plain value, with a warning. An unchanged export re-imports as unchanged.
- **Composed colors were mis-read elsewhere.** `figma_get_variables` with `resolveAliases` returned the raw value as the "resolved" color, the design-system audit counted these colors as raw values instead of aliases, contrast checks skipped them, and the token browser showed them as black. All now resolve them.
- **The design-system summary turned every aliased color into `#000000`** (`figma_get_design_system_summary`, `figma_get_token_values`). Aliases are now followed.

### Changed

- **A number variable scoped only to Opacity, or used as a composed color's opacity, exports as a unitless number** (`50`), where it was a dimension (`50px`). The `px` value was wrong for an opacity and made the color expressions that reference it invalid.

Notes: Figma stores the opacity as a percent (50 = 50%). When the color part is already semi-transparent, Figma keeps that color's alpha and ignores the opacity; exports match what Figma renders and say so in a warning.

## [1.40.8] - 2026-09-30

Min/max sizing now survives every way of extracting a component as JSON, the reconstruction format returns real geometry again, and Cloud Mode's health check tells the truth. Server-only: **no plugin re-import needed**.

### Fixed

- **Min/max width and height were dropped by most extraction tools.** A container with a 320px min-width came out of `figma_get_design_system_kit`, the `reconstruction` format of `figma_get_component`, and `figma_get_file_data` (standard verbosity) with no trace of it. All three now carry `minWidth` / `maxWidth` / `minHeight` / `maxHeight` and the fixed / hug / fill sizing mode (`visualSpec.sizing` in the kit, with the CSS mapping added to its instructions), and `figma_generate_component_doc` lists min/max width and height with their bound tokens. `figma_get_component_for_development` and `figma_get_component_for_development_deep` already had them. Reported by Brett Cooper.
- **`figma_check_design_parity` now compares min/max sizing.** Its code-side input accepted `minWidth`, `maxWidth`, `minHeight` and `maxHeight` but never compared them, so a component missing its min-width in code passed. A different value is a major discrepancy (the same weight as a padding mismatch), a constraint set in Figma but missing in code is minor, and one set only in code is noted as info. Values may be numbers or CSS lengths: `"320px"` is compared, and a non-px length such as `"20rem"` is reported without guessing a conversion.
- **The `reconstruction` format returned placeholder geometry whenever the Desktop Bridge plugin was connected.** It was built from the plugin's component lookup, which carries metadata only, so every node came back 50×50 with no auto-layout, padding or sizing. It now always reads the node tree from the REST API. It also reads the whole tree (it stopped at depth 4, and deeper layers were rebuilt as empty leaves), places children relative to their parent (they were all at 0,0, and a group's children are positioned relative to the group's parent, as in Figma), and keeps what a rebuild depends on: alignment, wrap, hidden layers, absolute positioning, grow/stretch, clip content, and grid track counts and gaps. Auto-layout fields the REST API omits at their defaults are filled in, with a missing sizing mode derived from the axis's fixed / hug / fill setting. Rotation is still not carried. Without a Figma token it now says why, instead of suggesting the plugin.
- **`figma_get_file_data` and `figma_get_file_for_plugin` ignored `nodeIds`.** The file endpoint counts `depth` from the document root, so the requested nodes were cut off and the response carried an empty page list. Requested nodes now come back under `nodes`, filtered at the requested verbosity, once each (a dashed id copied from a URL no longer returns the node twice), with `depth` counted from each node. `standard` verbosity now includes auto-layout, alignment, sizing and min/max fields.
- **`figma_diagnose` on the `/mcp` endpoint (Cloud Mode).** Web AI clients in Cloud Mode had no health check. It now reports whether the Desktop Bridge plugin is paired and connected to the cloud relay, which file is active, and how to pair or reconnect.
- **`figma_diagnose` in Cloud Mode no longer reports a missing token.** It always said "No Figma access token detected", even though the endpoint only accepts requests with a valid token. It also reported its version as "cloud" and gave Local Mode advice for plugin problems.
- **`figma_scan_code_accessibility` is no longer listed in Cloud Mode.** Its HTML parser (JSDOM) cannot run in Cloudflare Workers, so on `/sse` every call failed with "JSDOM is not a constructor" and a misleading "npm install" hint. It remains available in Local Mode.

## [1.40.7] - 2026-09-27

Readability of the `figma_generate_component_doc` Color Tokens table. Server-only: **no plugin re-import needed**.

### Changed

- **A layer revealed by a boolean property is printed once, under the property, when it's the same in every variant.** A tab bar's focus ring (hidden, shown by `Is Focused`) was repeated under each parent variant. It now appears once, under `When Tab Item's Is Focused = true`. When the layer differs between variants, it stays with each variant, because then the difference is the information. A property that belongs to a nested component is named with that component (`Avatar's notification`), so it never reads as if the documented component had it. Reported by Robin Di Capua.
- **Stroke and fill rows are qualified the way text rows are.** A paint on a nested instance names the instance with its variant, so the selected tab's underline reads `Stroke (Tab 1 (Is Selected=True))`, and same-named fills or strokes in different instances are told apart by instance when their colors differ. Reported by Robin Di Capua.

## [1.40.6] - 2026-09-24

Extended variable collections, and a third round of `figma_generate_component_doc` fidelity fixes. Server-only: **no plugin re-import needed**.

### Fixed

- **Overrides in extended variable collections were invisible — tools reported "no override exists".** An extended collection stores its overrides on the collection itself (`variableOverrides`), has its own mode ids, and shares its parent's variables, which keep the parent's `variableCollectionId` and only the root collection's `valuesByMode`. Nothing read any of that, and every tool grouped variables by their home collection, so an extended collection looked empty. `figma_get_variables` now fetches the extension data (one extra plugin call, returning nothing on files without extensions): the summary names each extended collection, what it extends and how many values it overrides; filtering by an extended collection returns every variable with its value in that collection's modes, marked overridden or inherited, through any depth of chain; and each variable lists its overrides by mode name. Reported by Brett Cooper.
- **The mode filter treated `0`, `false` and `""` as "no value"**, so a spacing override of 0 or a boolean override of false was dropped from filtered results.
- **`figma_export_tokens` emitted extended collections as empty token sets** (and a scoped export of one failed with a misleading "wrong file active" message). Exporting extended collections isn't supported yet — the token formats can't express "extends X" — so they are now left out with a warning giving their override counts, and requesting one explicitly explains why and where to read its values.
- **`figma_generate_component_doc`: a radius bound to a variable was always reported as unbound.** Figma binds radius per corner and never as `cornerRadius` — as `topLeftRadius` … in the Plugin API and `rectangleCornerRadii.RECTANGLE_TOP_LEFT_CORNER_RADIUS` … in the REST API this tool reads (live-verified on a real file); bindings are now read per corner in both shapes (one token, one per corner, or "top-left, top-right only"). Per-side stroke weights had the same flaw and are fixed too, and the cross-axis gap of wrapping auto-layouts is now reported. Reported by Robin Di Capua.
- **Design-Code Parity printed an empty heading, and never compared boolean props.** A `True`/`False` variant or a Figma boolean property is now compared with a `boolean` (or `true | false`) code prop, names match with or without a leading `is`/`has`, unmatched properties are listed on each side, and when nothing is comparable the section says so or is left out.
- **"View Source" and "Storybook" links were raw relative paths, and nothing recorded which commit the code was read at.** In local mode, files git tracks are linked to their exact commit on GitHub, GitLab or Bitbucket; the frontmatter records `sourceCommit` (and `sourceDirty` when the files had uncommitted changes); commit SHAs in the history table link to their commits. Paths that can't be linked are shown as text — absolute local paths are shown relative to the repo or as a file name, never with the author's directory layout — and remote URLs have credentials stripped. The repository is taken from `history.repoPath` or from the repo containing an absolute file path, never from the server's own working directory. A stories file is labeled "Stories source"; pass the new `codeInfo.storybookUrl` to link a running Storybook.
- **A hidden layer shown by a boolean property wasn't linked to that property.** It now reads `(hidden — shown when Is Focused = true)` in the anatomy and color tables, and the boolean is described by the layer it controls ("Shows/hides **Focus Ring**") instead of an invented "is focused element".
- **Same-named layers in different nested instances couldn't be told apart.** Typography and color rows that share a name but differ are qualified by their instance: `Label in Tab (Is Selected=True)`.
- `figma_get_variables` via the REST API no longer strips extended-collection fields.

## [1.40.5] - 2026-09-23

Dependency hygiene for the npm package. Server-only: **no plugin re-import needed**.

### Security

- **`npm install figma-console-mcp` pulled in `extract-zip` (high: symlink path traversal / arbitrary file write, [GHSA-7pqw-9j4j-h8q3](https://github.com/advisories/GHSA-7pqw-9j4j-h8q3), [GHSA-jmr9-qjv8-65gv](https://github.com/advisories/GHSA-jmr9-qjv8-65gv)) via `@cloudflare/puppeteer → @puppeteer/browsers`.** The local server never loads Puppeteer — only the Cloudflare Worker does, and it uses Browser Rendering, which never extracts archives — so the vulnerable code was never executed. But it was a regular dependency, so every consumer installed it and every consumer's production audit flagged it, with no upstream fix for them to apply. `@cloudflare/puppeteer` and `agents` (also Worker-only) are now devDependencies — the Worker is built from this repository, where they remain available — and the Worker build output (`dist/cloudflare`) is no longer included in the npm package. A fresh install of the package now audits clean (`npm audit`: 0 vulnerabilities, from 4 high), and installs 64 MB instead of 173 MB. Reported by Daniel Westerlund.

### Fixed

- **The local server reported its version as `0.1.0` to MCP clients**, regardless of the release. It now reports the published package version.

### Added

- A test that fails if the npm entry point imports anything not declared in `dependencies` (moving a runtime package to devDependencies would break `npx` users), or if Worker-only packages return to `dependencies`.

## [1.40.4] - 2026-09-21

Found by live-testing v1.40.3 against hard production components (a 2-variant side navigation with 62 hidden layers, gradients, shadows and an 8-level tree) rather than tidy examples. Server-only: **no plugin re-import needed**.

### Fixed

- **Bridge reads went to the ACTIVE file, not the file named in `fileUrl`.** `figma_generate_component_doc` fetched variable names, the description and annotations from whichever file was active in Figma. Documenting a component in file A while file B was active printed `—` for every color token and raw `VariableID:118:874` for spacing — and because node and variable ids are only unique *within* a file, an id collision would silently return file B's names, description or annotations instead. The same flaw affected **`figma_get_component`** (which asks the plugin *before* REST, so it could return a different component that happened to share the node id) and **`figma_get_component_for_development`** (description and annotations). All now target the file in the URL; if that file isn't connected to the bridge they fall back to REST / hex values rather than to another file's data. Same root cause as the v1.40.2 export fix.
- **A tool result over 16 MB disconnected the server for the rest of the session.** Claude Code closes the transport when one JSON-RPC message passes 16 MB (`wrote >16MB to stdout without a JSON-RPC message boundary`); the user saw only "Connection closed" and lost every tool. Reproduced twice with `figma_execute` returning large node JSON. Every tool result is now size-checked centrally (8 MB): an oversized result is replaced by an error that says how big it was, that any Figma changes still happened, and how to ask for less.
- **Anatomy mislabeled every vertical auto-layout.** `primaryAxisSizingMode` was hard-wired to "width" and the counter axis to "height", which is only true for horizontal layouts — a fixed-width sidebar printed as `[fixed-height]`. Labels now follow the layout's real axes.
- **v1.40.3's "show every icon" produced an unreadable cell** on a component with 23 icons. Repeats are now grouped and counted (`CaretDown ×3 _(2 hidden)_`), capped at five kinds. Icons are also named by the glyph actually in the slot: many systems wrap it (`Icon (small)` holding a swappable `MagnifyingGlass`), and the wrapper's name says nothing about which icon it is.
- **v1.40.3's typography table listed one element several times with conflicting scopes** (`text-8 … all variants` *and* `… open=true`). Rows were identified by position in the tree, so ten nav items' badges became ten elements. A row is now identified by (element name, style) and appears once, with one scope.
- **Anatomy repeated identical siblings in full** — ten near-identical nav items ran to ~150 lines. Runs of siblings that print identically collapse to one entry marked `×N`; a sibling that differs in anything the tree shows stays separate.
- Shadow offsets/blur from scaled instances printed as `y 0.39000001549720764` (now rounded, hex uppercased), and an empty `## Overview` heading was left behind when a component has no description.

## [1.40.3] - 2026-09-21

Fidelity fixes for `figma_generate_component_doc` on harder components — tabs, scrollable containers, anything with hidden layers, one-sided borders, or variants that differ structurally. Server-only: **no plugin re-import needed**. Reported by Robin Di Capua, who checks every generated claim against the file; several further instances of the same defect classes were found by sweeping the tool for them.

### Fixed

- **Hidden layers were documented as if they render.** The walk checked whether a *paint* was visible but never whether the *layer* was, so a hidden `Focus Ring` sharing the selected underline's color printed as a second, identical `Stroke` row. Hidden layers (including anything under a hidden parent) are still collected — a hidden focus ring is real design intent — but are now labeled `_(hidden layer)_`, never chosen as a variant's primary color in the Variant Matrix, and shown in the anatomy tree marked `(hidden)`. Stroke and text rows now go through the same de-duplication as fills, and stroke rows name their layer.
- **Border width ignored `individualStrokeWeights`.** With a one-sided border (underlines, dividers, accent bars) the scalar `strokeWeight` is a leftover from before the per-side override and appears nowhere in the rendered component — the doc reported it anyway, e.g. `2px` for a tab whose underline is `4px`. Per-side weights now win (`4px bottom`), and border width is only reported where a stroke is actually painted (the REST API puts `strokeWeight: 1` on every node).
- **Typography was read from the first variant only.** A tab that is SemiBold when selected and Regular otherwise was documented as always SemiBold. Typography is now compared across every variant, with an *Applies to* column (`Is Selected=True`) when styles differ; a label hidden in some variants is reported as such; a text layer that mixes styles is flagged rather than presented as uniformly its base style.
- **Anatomy showed one variant's layer tree.** Variants that differ structurally (a scrollable variant that wraps its list in scroller frames and adds a fade) lost everything unique to them. The doc now emits one tree per *distinct* structure, headed by the property that decides it.
- **Trees were silently cut off.** The component was fetched at REST `depth: 4`, counted from the set — leaving each variant three levels, enough to drop nested labels and an entire scroll mechanism. The fetch is now 8 levels (falling back to 4, with a timeout, if a very large set makes the deep fetch fail), the walkers match it, and because REST returns a cut-off container as `children: []` — indistinguishable from an empty frame — the doc says so when layers sit at the limit instead of presenting an incomplete document as complete.
- **Gradient, image and other non-solid fills were dropped without a trace**, as were **shadows, blurs and layer opacity**. They are now reported (`linear gradient (2 stops: #FFFFFF00 → #FFFFFF)`, `drop shadow: x 0 · y 2 · blur 4 …`, `opacity 40%` with its bound token). Silence read as "there is nothing there".
- **A single boolean-valued variant property lost its name.** `Is scrollable=False` rendered as a variant called "False". Boolean-like values now keep their property (`Is scrollable=False`, `Hover / Is Selected=True`); ordinary values are unchanged (`Secondary / Critical`).
- **Sets with only `VARIANT` properties got no Configurable Properties table** — the guard omitted `variants` even though the table renders them — and **`SLOT` properties were never listed at all**, which for a compositional component is the whole API.
- **Only the first icon in a variant was shown.** A chip with leading and trailing icons lost the second from both the Variant Matrix and Icon Mapping.
- **Design-Code Parity compared a property *name* as if it were a variant.** With no property literally named `Variant`, a `Size × State` set produced `| Size | Yes | **No** | Figma-only — needs code variant |`. Parity now compares each Figma property with the code prop of the same name, value by value, and makes no claim about properties that have no counterpart.
- **Zero padding was omitted rather than shown as `0`** on auto-layout components, so a reader couldn't tell zero from unreported.
- **Frontmatter asserted `status: stable` and `version: 1.0.0` for every component, and empty descriptions became `The <name> component.`** These read as extracted facts. Each is now emitted only when actually known.
- **Identically named variables in different collections were ambiguous** (`Primitive/2x` in both Spacing and Radius). Those — and only those — are now qualified with their collection; every other token keeps the name already mapped to code.

### Changed

- **Generated markdown will differ** for existing components: hidden layers appear (marked) in color tables and anatomy, stroke rows read `Stroke (<layer>)`, border-width rows disappear for unstroked components, typography tables may gain an *Applies to* column, effects/opacity rows appear, and unknown frontmatter keys are omitted. If you diff or snapshot generated docs, expect a one-time change.

## [1.40.2] - 2026-09-18

Data-loss fix for `figma_export_tokens`. **If you export into token files you care about, upgrade.** Server-only: no plugin re-import needed.

### Fixed

- **`figma_export_tokens` could silently replace a real token file with an empty one and report `success: true`.** The Desktop Bridge reads variables from whichever file is *active* in Figma Desktop. With a different file/tab focused than the one owning the requested `collectionIds`, the pull matched nothing — and the tool still overwrote the target, leaving only a metadata stamp, with `collections: []` and `warnings: []` in a success response. It now refuses, writes nothing, and says why: every requested collection must exist in the file that was read (all-or-nothing — a partial match is refused too), the error names that Figma file and lists the collections it *does* contain, and an export containing zero tokens is never written to disk. This affected directory targets and config-driven exports as well, so it predates 1.40.1; 1.40.1's new ability to write straight into an existing file made it easier to hit. Reported by Isabella Minzly.
- **The same wrong-file overwrite, for every non-DTCG format.** With no `collectionIds` and a wrong-but-non-empty file focused, the export would replace `tokens.css` (or SCSS, Tailwind, TS…) with another file's variables and report success — plausible-looking output rather than an empty file, so harder to notice, and reachable through the tool's own default scaffold. Generated text files now record the Figma file they came from (a `Source: Figma file <key>` line under the existing `Generated by figma-console-mcp` header; DTCG records `figmaFileKey` in its root `$extensions`), and the default strategy refuses to overwrite a file generated from a different Figma file. Multi-format runs are all-or-nothing — one refused file means none are written. Limits, stated plainly: protection begins once a file has been exported by this version (older files carry no record); and the plain-JSON formats (`json-flat`, `json-nested`, `style-dictionary-v3`, `tokens-studio`) cannot carry a record when exported alone. Pinning `figmaFile` in `tokens.config.json` remains the hard guarantee. Found in code review of this fix.
- **Guards that fail closed.** Anything that stops the tool from *proving* an overwrite is safe now stops the overwrite: an existing DTCG target that isn't valid JSON (unresolved merge conflict, truncated write), an existing target that can't be read, a target that records its source file when the plugin can't report which file it read, and an export of a different *kind* aimed at a DTCG file (`css-vars` into `typography.tokens.json` — previously a warning, and a way to lose every token in the file since 1.40.1). A UTF-8 BOM on the existing file no longer disables the checks. `strategy: "replace"` overrides all of these.
- **`strategy: "merge"` was documented as preserving code-only tokens, but export never merged anything.** The tool description, the `strategy` parameter, and the docs all said the default mode "diffs against current contents… preserving code-only additions". On the export side `strategy` was only ever read for `dry-run`: `merge` and `replace` were the same blind overwrite, so a hand-added token was destroyed even by a perfectly correct export. The default mode is now genuinely safe: before overwriting an existing DTCG file it checks what would disappear, and refuses — leaving the file untouched — if that includes tokens the export doesn't manage (tokens with no Figma variable stamp, i.e. added by hand; or tokens stamped with a collection that isn't part of this export, e.g. a scoped export aimed at a shared file, or data read from the wrong Figma file). Variables deleted in Figma are still removed as normal. `strategy: "replace"` overwrites unconditionally, as its name says. The descriptions now state plainly that export *replaces* file contents; token-level merging is not implemented.

### Changed

- **Every `figma_export_tokens` response now includes `source: { fileName, fileKey }`** — the Figma file the variables were actually read from — so a caller can verify it before trusting the output. Pinning `figmaFile` in `tokens.config.json` continues to route the read to that specific file and fail if it isn't connected.
- **Generated text outputs gain one header line** (`Source: Figma file <key>`). Expect a one-time, one-line diff in committed CSS/SCSS/TS/Tailwind token files on the next export.
- **Behavior note for unattended pipelines:** an export that previously "succeeded" while dropping unmanaged tokens now fails with an explanatory error. That is the point of the fix, but if you relied on overwrite semantics, pass `strategy: "replace"`.

## [1.40.1] - 2026-09-18

Accuracy fixes for `figma_generate_component_doc` across variants, and file-path support for `figma_export_tokens`. Server-only: **no plugin re-import needed** (nothing in `figma-desktop-bridge/` changed).

### Fixed

- **`figma_generate_component_doc` — a descendant's fill could be documented as the variant's Background.** Every non-text solid fill in a variant's subtree landed in one flat list, and the Variant Matrix took the first entry as the background — so depth-first order decided what "Background" meant. On outline/ghost variants with a transparent container, that was the icon's vector: the doc described e.g. `Label/Critical` text on a `Label/Critical` background, a combination that doesn't exist. Background now comes only from the variant root's own fills (or a full-bleed background *layer* directly under a transparent root, labeled with its layer name); a variant with no background says so (`—` in the matrix, `none (transparent)` in Color Tokens). Inner fills are reported as `Fill (<layer>)`, icon artwork as `Icon (<layer>)`, and duplicate rows from multi-path icons are collapsed. Reported by Robin Di Capua.
- **`figma_generate_component_doc` — Color Tokens variant headings kept only the first variant property**, and only if it was literally named `Variant`. A 2×5 `Variant × Appearance` set produced ten blocks headed by just "Primary"/"Secondary"; a `Size × State` set fell through to the raw `Size=lg, State=hover`. Headings now use the same naming as the Variant Matrix (`Secondary / Critical`), for any number of properties under any names. Reported by Robin Di Capua.
- **`figma_generate_component_doc` — Spacing Tokens silently reported only the first variant.** Spacing is now compared across every variant of a component set: a shared value prints as before; variation explained by one variant property prints as `varies by **Size**: sm 8px · lg 16px`; unexplained variation lists each value and names the outliers. Zero-valued fields the REST API omits are compared as `0`, not skipped. A new **Spacing Inconsistencies** list flags any property bound to a variable on some variants and hardcoded on others *when no variant property accounts for the split* — a reliable fingerprint of an accidental edit. (A `Dot` shape that simply has no padding is a design decision, shown in the table but not flagged.) When a single variant is documented, the table says which one. Reported by Robin Di Capua.
- **`figma_generate_component_doc` — icons were only detected when the layer name contained "icon".** A slot named e.g. "Leading Modifier" never matched, so the Icon column and Icon Mapping table were absent entirely. Icons are now detected from the layer name, the **main component** name, or an icon-sized instance driven by an `INSTANCE_SWAP` property, and the reported value is the main component actually in the slot (`features / ticket-checkmark`; variants as `Set (Value)`) rather than the layer name. Swap-driven icons are marked as a swappable default, nested instances inside an icon are no longer double-counted, and `INSTANCE_SWAP` properties now appear under Configurable Properties with their default component. Resolved from component metadata already in the REST response — no extra requests. Reported by Robin Di Capua.
- **`figma_search_components` — a failed component load was reported as a successful search with zero results.** When the local components fetch failed (e.g. the load timing out on a very large file), the tool returned `success: true, results: []` with only a warning attached — which an agent reads as "no such component exists". It now returns an error stating that the search never ran, with next steps. A genuinely empty file, and any search where components did load, behave as before. (The underlying slow load on very large files is tracked separately — it needs a plugin change.)
- **`figma_export_tokens` — `outputPath` pointing at a file failed with a raw `EEXIST: mkdir`, or silently became a directory.** `outputPath` was unconditionally treated as a directory, so re-exporting into an existing `typography.tokens.json` died in `mkdir`, and a fresh `foo.tokens.json` became a *directory* containing `tokens.tokens.json`. An existing file, or a path ending in a token-file extension, is now a file target: a single-file export is written at exactly that path. Combining a file target with a multi-file export is rejected with an actionable message before anything is written; directories, extension-less paths, and paths ending in `/` behave exactly as before. Dry-runs report `wouldWriteTo`; a mismatched extension (CSS into `.json`) warns; `scope: "collection"` without `collectionIds` now warns instead of silently exporting everything. Reported by Isabella Minzly.

## [1.40.0] - 2026-08-16

Design System Extraction — turn a production codebase into a design system. Server-only: **no plugin re-import needed** (nothing in `figma-desktop-bridge/` changed).

Seven new `figma_ds_*` tools plus a supporting extraction engine (`src/core/extraction/`). The workflow runs in order: analyze the app(s) → extract tokens → scaffold the package → wire Storybook → port components one at a time → verify with deterministic evals — and, for design-led orgs, import the extracted tokens into Figma variables with `figma_import_tokens` (top-level groups become collections), a full code → design system → Figma round-trip. **Local Mode only**: these tools read a production codebase and write a design-system package on the local filesystem, which Cloudflare Workers cannot do — so they are registered only in `src/local.ts` and never appear in Cloud Mode's tool list (the `registerMultiFileTools` precedent: no silent no-op is possible).

### Added

- **`figma_ds_analyze` — scan one or more production app codebases.** Detects framework (React/Next/Angular/Web Components), styling methods (Tailwind v3/v4, CSS Modules, SCSS, Emotion, styled-components), and vendor component layers (shadcn/ui, Radix, MUI, Chakra, etc.), then builds a component inventory with per-component classification (vendored / wrapped / pure-vendor / bespoke), prop contracts, real usage counts (porting rank), observed prop values from call sites (variant inference), and duplicate detection. Iconography and typography rules are captured for the scaffold's showcase pages. Multiple targets merge into one inventory with cross-app duplicates flagged — the shared design language of a product family.
  - **Architecture classification — the "UI kit vs design system" analysis.** An app ships `FollowButton`, `ModerationMenu`, `NodeCard` — components named after *usage*. A design system ships `Button`, `Menu`, `Card`, with usage expressed as variants and recipes. The analyzer assigns each component an atomic level, detects specializations (`FollowButton` → `Button`), and derives `missingPrimitives`: the canonical generic components the specializations imply but that don't exist in the codebase — which is the design-system build list, reviewed with the user rather than decided silently.
  - Writes the full manifest to `<outDir>/.extraction/analysis.json` and returns a compressed summary, so a large inventory doesn't blow the context window.
- **`figma_ds_extract_tokens` — mine the app's de-facto styling into DTCG tokens.** Two confidence tiers. **Declared** styling intent is mined first and always becomes tokens: `:root`/`@theme` custom properties with multi-mode detection across theming conventions (`.dark`, `[data-theme=…]`, `[data-mode=…]`, theme classes, `prefers-color-scheme` — light + dark blocks become token modes), SCSS variables, `tailwind.config` theme values, and shadcn HSL triples. **Inferred** values come second: recurring raw values (hex colors, spacing/radius/font sizes) are promoted only above a frequency threshold (`minFrequency`, default 4), and everything below the threshold is listed in the report for human review instead of silently dropped. Tailwind utility classes used in markup are frequency-mined and valued from the app's **own installed theme** (`node_modules/tailwindcss/theme.css`), so mined values are version-accurate rather than guessed from a hardcoded palette.
  - Every token carries provenance — source `file:line`, confidence tier, frequency — in `$extensions`, so a reviewer can trace any token back to the code that justified it.
  - Output goes through the same formatter engine as `figma_export_tokens` (canonical DTCG always; CSS vars / Tailwind v4 / Tailwind v3 / SCSS / TS / JSON / Style Dictionary / Tokens Studio on request; both DTCG dialects). The DTCG file is **directly importable into Figma variables via `figma_import_tokens`**.
  - Names stay structural as mined (`--color-blue-500` → `color/blue/500`). Semantic naming (`color/primary`) is deliberately a review pass with the user, layered on top as aliases — a judgment call, not something to guess.
- **`figma_ds_scaffold` — generate the design-system package.** `package.json` with the app framework as peer deps, `src/components` layout, token files via the shared formatter engine, framework-neutral token/typography/iconography showcase MDX docs pages, and a README documenting the workflow. Additive by default — existing files are skipped unless `force` (token files always refresh). Storybook itself is deliberately *not* baked in: run `npm create storybook@latest` inside the package afterwards — the CLI detects the framework and installs the current version, so the scaffold never ships version-pinned Storybook templates that rot.
- **`figma_ds_setup_storybook` — wire the fresh workshop to the extraction.** A stock `npm create storybook@latest` workshop knows nothing about the source app, and every piece of glue this tool generates corresponds to a real render-fidelity failure hit during live extraction runs: `.storybook/preview.css` (Tailwind entry importing the extracted tokens plus the **source app's** `@theme` utility mapping, custom `@utility` definitions, `@layer base`, and `@font-face` rules mined from its stylesheets, with a dark variant covering both `.dark` and `[data-theme]` conventions), self-hosted font files copied into `staticDirs` with runtime-var fallbacks, a `main.js` patch (Tailwind vite plugin + automatic JSX runtime — without it, stories die with `React is not defined`), and a `preview.jsx` patch (preview.css import + a theme toolbar/decorator that sets both mode conventions, using the extracted mode names). Idempotent; anything it can't patch safely is returned as a manual step.
- **`figma_ds_extract_component` — per-component deep manifest for porting.** Source (capped at 64KB), local import closure, prop contract, observed call-site variants, vendor classification, style touchpoints (classNames, CSS-module imports, custom properties consumed — check these against `tokens.json`), and a ready-to-adapt CSF3 story scaffold with one story per real observed variant. Pure-vendor components return guidance instead of source: represent them via the token theme and document approved usage, or wrap them in the design system if the org needs a customized version.
- **`figma_ds_verify` — deterministic fidelity evals.** The governance gate before handing the package over or pushing tokens to Figma. Checks: `tokens.json` parses as DTCG and every alias resolves (import-ready); no quoted CSS functional expressions in generated token files (see Fixed — this class of bug shipped and was caught live); every `var()` consumed in component/preview CSS resolves somewhere in the workshop; every component directory carries a stories file and index barrel; every portable inventory component has a recorded porting status. Each check encodes a failure class found in real extraction runs. Also reports Figma round-trip readiness with the exact `figma_import_tokens` call for design-led orgs.
- **`figma_ds_status` — porting progress across sessions.** Read a progress summary, or record a component as `pending` / `in-progress` / `ported` / `skipped` with notes and its story file. Persisted in `<outDir>/.extraction/status.json`, so an engagement spanning dozens of components and many sessions resumes where it left off instead of re-deriving what's done.

### Fixed

- **Token formatters quoted CSS functional expressions, silently killing transitions.** The CSS-variables, SCSS, and Tailwind v4 formatters share a `needsQuoting()` heuristic for string-typed token values, and it treated functional expressions as string literals — so an easing token rendered as `--easing-standard: "cubic-bezier(0.4, 0, 0.2, 1)";`. That is *syntactically valid* CSS, which is what makes it dangerous: nothing errors, the variable simply makes every declaration that consumes it invalid, and the effect is a transition that doesn't animate. Found live during extraction validation — a quoted `cubic-bezier` easing killed a button's hover transition with no diagnostic anywhere. Functional expressions (`cubic-bezier(...)`, `calc(...)`, `clamp(...)`, `var(...)`, `color-mix(...)`, etc.) are now recognized as CSS values and emitted unquoted. **This affects `figma_export_tokens` output too**, not just the new extraction tools — if your exported tokens include easing, duration, or calc values, re-export to pick up the fix. `figma_ds_verify` includes a quoted-expression scan so a regression of this class fails an eval instead of shipping.
- **`figma_lint_design`'s AI-facing description undersold its design-system checks.** The token-misuse rule — a semantic token bound to the wrong property, e.g. a `bg/*` or `surface/*` variable used as a text fill — was live in the audit, but the tool description still listed only four design-system rules. Clients that choose rules from the description had no way to know the check existed. The description now lists all five.

### Internal

- New extraction engine under `src/core/extraction/` (walker, detectors, component inventory, architecture classifier, token extractor, scaffolder, Storybook preset, verifier) — dependency-free scanning: package.json evidence plus file evidence, no AST, no execution of user code. New Jest suite `tests/design-system-extraction.test.ts` exercises it against fixture codebases in `tests/fixtures/`.

## [1.39.1] - 2026-08-02

Server-only. **No plugin re-import needed** — and if you were being told to re-import repeatedly after upgrading to 1.39.0, this is the fix for that.

### Fixed

- **An older server told a newer plugin to re-import, and the banner could never be cleared.** After upgrading, the Desktop Bridge could keep showing *"Plugin update available — re-import it in Figma"* no matter how many times you re-imported. Re-importing was the one thing that could not help: it only ever installs the same or a newer plugin.
  - **Cause.** `computePluginUpdateAvailable()` was a bare inequality (`pluginVersion !== bundledPluginVersion`) with no direction check, so it fired when the connected plugin was *newer* than the server's bundled copy as readily as when it was older.
  - **Why it is a normal state rather than an edge case.** The server occupies a port in the 9223–9232 range and several instances run at once (one per MCP client, and clients like Claude Desktop spawn more than one). `BUNDLED_PLUGIN_VERSION` is parsed once at module load, so every server still running from before an upgrade holds the old value in memory and nags a correctly-updated plugin. Reproduced live on the v1.39.0 release: four leftover v1.38.2 servers with 19 hours of uptime, each sending `PLUGIN_UPDATE_AVAILABLE` to a freshly re-imported 1.39.0 plugin.
  - **Fix.** Compare direction with a new exported `compareSemver()` and flag only when the bundled copy is genuinely newer. An older server now stays quiet, since it has nothing to offer. Unparseable versions fall back to the previous inequality so an unusual build still prompts, and a plugin reporting no version at all is still flagged — both unchanged.
  - **Workaround if you are on 1.39.0** and don't want to upgrade yet: quit the MCP clients holding the older server processes (they outlive the client that spawned them), leaving only servers on the current version.
  - Close relative of the v1.33.1 false-banner bug, which corrected *which* version was compared but left the direction unchecked.

### Internal

- Nine new tests around the version handshake, including numeric-not-lexicographic ordering (`1.9.0` vs `1.10.0`) and the unparseable-version fallback. The three direction-specific cases were each verified to fail against the previous logic before the fix landed. 1452 tests passing.


## [1.39.0] - 2026-08-02

Multi-file work. If you keep several files of a design system open at once, you can now run the same code across them concurrently instead of switching the active file and repeating yourself. Based on community PR [#107](https://github.com/southleft/figma-console-mcp/pull/107) from [@Wolfr](https://github.com/Wolfr) (Johan Ronsse), who hit this driving nine files at once.

**Plugin re-import is recommended but not required.** The new tools work with your existing plugin. Re-importing `manifest.json` additionally restores two response fields that a relay bug has been dropping (see Fixed).

### Added

- **`figma_execute_across_files` — run one script against several connected files at once, concurrently.** For cross-file consistency work: auditing every file in a multi-file design system for the same problem, or applying one mechanical fix across a known set. Replaces "open file, run plugin, repeat per file."
  - Each file's code runs in that file's own plugin context, so failures are isolated — one file throwing or timing out doesn't affect the others. Results come back as a per-file map with `totalSucceeded` / `totalFailed`, and the call is only reported as an error if *every* targeted file failed.
  - Per-file timeouts apply independently. Verified live across four files: 4 × 2s of work completed in ~3.0s wall clock with all four dispatches starting within 5ms of each other, versus ~8s if it were serialized.
  - **You must say which files to target** — pass `fileKeys`, or `allFiles: true`. There is deliberately no "everything by default": this executes arbitrary code in files you may be actively editing, including one pinned by target lock, so hitting all of them is a decision rather than what happens when you leave a parameter out. Naming files explicitly is strongly preferred for anything that writes.
  - Requested keys that aren't connected come back in `missingFileKeys` without preventing the rest from running.
  - Local Mode only — Cloud Mode pairs with exactly one plugin instance.
- **`figma_execute` accepts an optional `fileKey`.** Runs against one specific connected file without changing the active file or releasing target lock, so an agent can work in file A while you work in file B. Get connected keys from `figma_list_open_files`. Local Mode only.

### Changed

- **The transport was already concurrent; nothing was using it.** `sendCommand` has accepted a target file key all along, pending requests are keyed by request id, and the plugin's relay hop is id-keyed too — no layer ever serialized. The gap was that no tool threaded a file key down to it. This release is additive at the tool layer; transport, target lock, and port discovery are untouched.
- **Cloud Mode now rejects `fileKey` instead of ignoring it.** The write tools are shared between Local and Cloud, so the new parameter is visible in both. Cloud pairs with a single plugin instance and cannot honor it — silently running against the paired file would have reported a successful write to the wrong file with nothing in the response to reveal it.

### Fixed

- **The Desktop Bridge relay silently dropped `resultAnalysis` and `fileContext` from every `figma_execute` response.** `handleResult()` in `ui.html` rebuilds the plugin's message field by field rather than forwarding it, and neither field was on the list. `code.js` has sent both for a long time; neither has ever reached the server in any released version.
  - **`figma_execute`'s own tool description instructs callers to "check `resultAnalysis.warning` for silent failures"** — that field never arrived, so the guidance has been unfollowable since it was written. `fileContext` reports which file the code actually ran in, which is what makes per-file targeting verifiable rather than assumed.
  - **Why it survived this long:** the server-side tests mock the connector, so they asserted a contract the transport doesn't honor and passed regardless. Same failure mode as the v1.38.1 bridge-envelope bug. It surfaced here only because live multi-file testing expected `fileContext` and found it missing.
  - **Requires re-importing `manifest.json`** to take effect — Figma caches plugin files at the app level. Everything else in this release works without it, and mixed plugin versions degrade cleanly: un-reimported files still return correct results, just without these two fields.
  - Added `tests/relay-field-passthrough.test.ts`, which reads the real plugin files and asserts every field `code.js` sends on `EXECUTE_CODE_RESULT` is relayed — so the next field added fails a test instead of vanishing. Confirmed it fails when the passthrough is removed.
- **A connected file reporting no file key could have had its script redirected to the active file.** An absent key fell through to the transport's active-file default, which would have run the code against that file a second time and reported it as a success. Unreachable in practice — a client without a file key is never registered — but it failed in the wrong direction. Such files are now skipped and listed in `skippedUnidentifiedFiles`.

### Internal

- **`scripts/release.sh` created the GitHub Release before the version bump was committed.** `gh release create` on a tag that doesn't exist yet builds one from the remote default branch head — the commit *without* the bump — and that tag push fires the publish workflow against a tree still carrying the previous version. It also captured the CHANGELOG section while it was still an empty scaffold. The step now defers with the exact command to run after tagging. Caught during this release; the mis-triggered run was cancelled before it published.
- **The npm auth precheck is advisory rather than a hard gate.** Publishing has run in CI via Trusted Publishing / OIDC since v1.38.x, so an expired local token can't block a release that never touches it. It still warns, since the token matters for the manual fallback.
- 52 suites / 1443 tests passing.


## [1.38.2] - 2026-07-29

### Fixed

- **"Server disconnected" — the MCP server's own reaper was terminating healthy servers.** If your MCP client kept dropping the Figma Console connection and reconnecting only bought you a few minutes, this was why. It affected every client equally (reproduced in both Claude Code and Claude Desktop) because the fault was server-side, and it is unrelated to the older Desktop Bridge plugin reconnect issues.
  - **Primary cause: the liveness probe could never succeed.** The reaper probes a sibling's `/health` before deciding it is dead, but it requested `http://127.0.0.1:{port}` while the WebSocket server binds `localhost` — which Node resolves to the **IPv6 loopback** on dual-stack macOS (`lsof` shows `[::1]:9223`, with nothing listening on IPv4). curl therefore returned connection-refused for perfectly healthy servers, which the caller maps to "confirmed dead". Every kill-safety gate built on that probe was inverted from a protection into a rubber stamp — including the one written specifically to spare siblings after the machine wakes from sleep. Verified live on a server actively handling a session: `127.0.0.1` gave curl exit 7, `localhost` gave exit 0.
  - **Port advertisement files were written non-atomically.** A plain truncate-then-write, re-run every 30s per instance while every sibling scans all ten files in the range. A reader landing in that window got a parse error — and both cleanup paths treated an unparseable file as "corrupt, delete it", with no liveness check. That stranded a healthy server as a port-holder with no port file.
  - **The orphan path killed without asking.** A process holding a port with no port file was terminated outright, never probed, even though the probe helper already existed and the sibling code path used it.
  - **A stranded server could never recover.** The heartbeat returned early when its own file was missing, so a server that lost its file stayed unadvertised permanently — and an unadvertised port-holder is exactly what the orphan path kills.
  - **Fixes:** probe `localhost` so curl tries every resolved address; write port files atomically via temp-file + `rename`; never delete a file on a parse failure; health-probe before the orphan kill in both the sync and async paths; and re-advertise from the heartbeat when our own file has gone missing, guarded by in-process port ownership so it can never resurrect a file after clean shutdown or claim a port we do not hold.
  - **Important:** this only protects **newly started** server processes. A server already running an older build keeps the broken probe and will still terminate healthy siblings — so after upgrading, fully restart your MCP clients rather than just reconnecting. On macOS/Linux you can confirm nothing stale is left with `pkill -f 'figma-console-mcp/dist/local.js'` before restarting.

### Internal

- Two existing tests asserted the unsafe behaviour (`should clean up corrupt files`) and now assert the file is preserved instead. Seven new regression tests cover probe addressing, atomic writes, heartbeat self-healing, and the orphan-path probe gate; each was verified to fail against the pre-fix source before the fix was applied. 1422 tests passing.


## [1.38.1] - 2026-07-29

### Fixed

- **`figma_get_library_variables` always reported 0 collections, and `figma_import_library_variable` reported failed imports as successes.** Both tools have been broken since they shipped in v1.29.0 — neither has ever returned a correct result in any released version. If you subscribed a team library and this tool told you it found nothing, that was the bug, not your file.
  - **Root cause.** `connector.executeCodeViaUI()` resolves to the Desktop Bridge envelope `{ success, result }` built by `handleResult()` in `ui.html`, never the injected script's bare return value. Both tools read the envelope directly, so `Array.isArray(envelope)` was always `false` (collections became `[]`), the `__error` sentinel landed at `.result.__error` and its guard was dead code, and `envelope.id` was always `undefined`.
  - **Why it was easy to miss.** The failure presented as a *success* — an empty result with a plausible hint attached ("subscribe a library via Figma > Assets panel"), so it read as a legitimate negative answer rather than a fault. The import half was worse: the side effect still happened plugin-side, but the report came back as a success with `id: undefined`, so anyone scripting a bulk import could not distinguish a genuine failure from a real one.
  - **Fix.** Both tools now unwrap via a shared `unwrapBridgeResult()`, which additionally maps a bridge-level `success: false` onto the `__error` path — so a plugin timeout surfaces as a real error instead of being swallowed as "0 collections". An import that yields no `id` is now an explicit error rather than a success.
  - Audited all 26 `executeCodeViaUI` call sites across `src/`; every other caller already unwrapped correctly. Only these two were affected.
  - Reported by **Isabella Minzly**, with an accurate root-cause diagnosis.

### Changed

- **`figma_import_library_variable` now returns `isError` on failure paths that previously reported success.** A failed import — bad key, unsubscribed library, plugin timeout, or any response carrying no variable `id` — is now a loud error carrying the underlying message. Callers that were checking only for the presence of `imported` should check `isError`. Successful imports are unchanged in shape, except that `imported` is now the variable itself rather than the bridge envelope that wrapped it.

### Internal

- **Bridge mocks in `tests/library-tools.test.ts` encoded a wire contract that does not exist.** They resolved `executeCodeViaUI` to the bare script value, which is why a total failure of both tools shipped green and stayed green for two months. All mocks now go through a `bridge()` helper that reproduces the real `{ success, result }` envelope, plus six regression tests asserting on the envelope shape specifically. The new tests were verified to fail against the pre-fix source (13 failures) before the fix was applied.


## [1.38.0] - 2026-07-25

### Added

- **Ongoing component changelog in generated docs** — `figma_generate_component_doc` gained an opt-in `history` parameter that pulls a *real* changelog instead of only echoing hand-written `codeInfo.changelog` entries. Previously the tool's `changelog` section was pure pass-through: if you didn't hand it version rows, the section silently disappeared. The version-diff machinery already existed (`figma_diff_versions`, `figma_generate_changelog`, `figma_blame_node`) — the doc generator just never called it.
  - `history.figma` walks Figma version history and diffs each consecutive pair **scoped to the component**, emitting one row per version that actually changed it. Reuses the same `diffNode` engine as `figma_diff_versions`, so coverage matches exactly.
  - `history.git` runs `git log` for the component's source files, derived automatically from `codeInfo.filePath` and every `codeInfo.sourceFiles[].path` (or set `history.gitPaths` explicitly). Local mode only.
  - Output is a `## History` section with **Design history**, **Code history**, and — folding in any `codeInfo.changelog` you pass — **Release notes**. Frontmatter also gains `figmaVersion` / `figmaVersionDate` design provenance, kept separate from the code-side `version` semver.
  - Both sources default to **off**, so callers that don't opt in get byte-identical output to v1.37.1, including the original `## Changelog` section.
  - New `historySummary` field on the tool result reports row counts, API calls, resolved git paths, `usedAutosaveFallback`, `latestVersionId`, and any degradation notes.

### Changed

- **Design history prefers labeled versions but falls back to auto-saves.** Labeled versions make better changelog rows, but plenty of real design-system files have none at all — this was verified against a mature system carrying 72 auto-saves and 0 labeled versions, where a labeled-only walk produces an empty section. History now retries with auto-saves when fewer than two labeled versions exist, and says so in a note that also points at Figma's *right-click a version → Add label* flow. Files that do curate labels never see the note and never pay the extra API call.
- **Auto-save rows render as `_(auto-save)_` plus their date** rather than Figma's 19-digit numeric version ID, which carries no meaning for a docs reader. The raw ID remains available programmatically as `historySummary.design.latestVersionId`.

### Fixed

- **Detailed-mode variable-binding changes are grouped by property instead of enumerated per node.** Binding a single token across a component set fans out to one entry per variant — on a real 24-variant Button that produced 44 near-identical bullets inside one markdown table cell, destroying the table. Bindings now collapse to `Variable bound: \`counterAxisSpacing\` on 28 layers`, which is both readable and *more* informative than the wall of text it replaces. A 12-bullet-per-row cap with an explicit `…and N more changes` marker backstops any other source of fan-out.

### Notes

- **No new tools** — this is an additive parameter on an existing tool, so Local/Cloud/Remote tool counts are unchanged at 113/101/9.
- **Server-only release — no plugin re-import needed.**
- History is best-effort by design and never fails doc generation: a missing `file_versions:read` scope, versions pruned by plan-tier retention, a non-git directory, or untracked paths all degrade to an explanatory note. Figma's REST version snapshots omit description and Dev Mode annotation edits, raw layout/visual properties, and variable *value* changes; the generated doc states this inline so an empty table is never misread as "nothing changed".


## [1.37.1] - 2026-07-22

### Changed

- **Design-system audit scoring calibration** — measurement corrections so the six-category audit (dashboard app + `figma_audit_design_system_report`) scores what a system's architecture actually earns. Checks previously measured targets that were unreachable for ANY healthy system:
  - **Alias usage** is now measured over non-primitive-tier values. Primitive tiers — detected by zero aliases, largest raw-value contribution, or tier naming (`primitive`/`core`/`base`/`palette`/`brand`/`foundation`) — are alias *targets*; the old all-values ratio punished systems for having a primitive tier at all, and capped multi-root architectures (e.g. a Brand tier plus a Primitive tier) well below 100 forever.
  - **Color contrast** resolves alias chains (semantic tokens are usually aliases — skipping them dropped exactly the tokens whose names drive pairing and fell back to noisy scale-vs-scale cross-products), excludes translucent colors (they composite; a 5%-alpha wash is not a 1.0:1 background), and checks only *declared* pairs: `content/on/<family>` and `<family>-strong` text against that family's surfaces, `inverse` ↔ `inverted`, family-colored and plain content against the canvas, and component-scoped tokens by path mirror. Foreground candidates whose names also match the background pattern (e.g. `body/background`) are surfaces, not text.
  - **Casing consistency** is scored per pool — components and variables legitimately follow different conventions (TitleCase components + kebab token paths) — with ambiguity-aware matching (a single lowercase word is simultaneously valid camelCase/kebab/snake) and numeric scale segments (`100`, `3.5`) skipped.
  - **Mode naming consistency** now flags the same mode *concept* spelled differently across collections (`Light` vs `light`) instead of demanding identical mode sets — a theme collection's Light/Dark and a density collection's Compact/Comfortable are architecture, not inconsistency.
  - **Variable naming** judges visual color words (`blue`, `gray`, …) only outside the primitive tier — the palette is *supposed* to describe appearance; the semantic contract ("names survive theme changes") only applies to the tokens a theme re-points.

### Fixed

- `figma_audit_design_system_report`'s `forceRefresh` now bypasses the variables cache as well as the audit cache — previously a stale `variablesCache` entry could survive a forced re-crawl and under-report alias counts until the entry's 5-minute TTL expired.


## [1.37.0] - 2026-07-22

### Added

- **`figma_audit_design_system_report`** — a plain, always-available companion to the Design System Dashboard MCP App. The dashboard's `figma_audit_design_system` tool is only visible to MCP-Apps-capable hosts (e.g. Claude Desktop) and is gated behind `ENABLE_MCP_APPS`; the new report tool runs the **same deterministic scoring engine** and returns the audit as data, so any MCP client (Claude Code, headless agents, CI) can audit a design system with no UI support and no env flag.
  - **Chunked by design:** the default `summary` output is bounded regardless of file size; per-dimension detail is fetched one category at a time via `category` (naming-semantics | token-architecture | component-metadata | accessibility | consistency | coverage); `format: "full"` clamps per-finding examples (≤5) and locations (≤10).
  - **Cached by design:** audit raw data is cached for 5 minutes (`forceRefresh` to bypass), so a summary call plus six drill-downs cost one crawl.
  - **Remediation map:** every finding now reports whether this MCP can fix it — `design` (auto-fixable via write tools), `design-assisted` (needs a design decision first), or `manual` — including the exact tools and approach (`scoring/remediation.ts`). Reports end with a "what this MCP can fix" section.

### Changed

- **Audit component data is now live-first.** The audit fetch prefers a Desktop Bridge crawl (`GET_LOCAL_COMPONENTS` — chunked in the plugin, pages processed in batches of 3 with event-loop yields) over the REST published-library endpoints, which only reflect the last publish. The bridge result is **fileKey-verified**: if the bridge is connected to a different file than requested, the audit refuses the data and falls back to REST rather than silently scoring the wrong file. The chosen source is reported in `dataAvailability.componentsSource` (`bridge-live` | `rest-published` | `none`) and surfaced as a caveat in both the dashboard app text and the report tool whenever scores come from a published snapshot or empty data. This resolves a class of confusing score differences where two people auditing "the same file" scored different data.
- Scoring engine accuracy fixes (both the dashboard app and the report tool benefit):
  - Component-naming and casing checks now score the published surface (standalone components + component sets) instead of variant components, whose Figma-mandated `prop=value` names (e.g. `State=Hover`) could never pass and structurally zeroed the check for any variant-based library.
  - The PascalCase check accepts Title Case with spaces ("Form Field", "Section Header") — same convention, different spelling.
  - Core-component coverage searches component-set names, so set-based libraries no longer report existing Input/Navigation/etc. as missing.
  - Color-contrast pairing recognizes the `color/content/*` semantic convention, and the `on-` foreground fragment is anchored to a path segment (no more false matches inside words like "annotation-gray").
  - State-variant coverage treats synonyms as equivalent: `active`≈`pressed`, `error`≈`danger`≈`invalid`, `selected`≈`checked`, `focus`≈`focused`, `hover`≈`hovered`.
  - Components and sets prefixed with `.` or `_` (Figma's own unpublished/internal convention, same prefix FigmaLint documents) are excluded from scorable units.

### Fixed

- The design-system audit tooling was unreachable for standard MCP clients: everything was registered inside the `ENABLE_MCP_APPS` block. The plain report tool and its data fetch now register unconditionally; only the visual dashboard app remains gated.


## [1.36.0] - 2026-07-16

### Added

- **Target lock for multi-file parallel work** — `figma_navigate` gains an optional `lock: true` flag that pins the active file as the command target. This makes it safe to have an AI agent working in one Figma file while you work in another: once pinned, new plugin connections, reconnects, and your own selection/page changes in *other* files can no longer move the target, so writes can't silently land in the wrong file.
  - The pin auto-releases when it's no longer valid: if the pinned file's plugin disconnects, or if that plugin navigates to a different file. Switching the target to another file (or passing `lock: false`) also releases it.
  - `figma_list_open_files` now reports a `targetLocked` flag so an agent can verify the pin before a write batch (a lightweight pre-write guard).
  - New server API on `FigmaWebSocketServer`: `setActiveFile(fileKey, lock?)`, `lockTarget()`, `unlockTarget()`, `isTargetLocked()`.

### Changed

- The active-file target still follows the most-recently-connected/interacted file by default (unchanged behavior) — the lock is strictly opt-in. Without it, nothing about routing changes from v1.35.0.

### Fixed


## [1.35.0] - 2026-07-09

### Added

- **Figma Slots write support** — 5 new Desktop Bridge tools close [#29](https://github.com/southleft/figma-console-mcp/issues/29), building on the slot *read* support (`extractSlots`) that shipped in v1.33.0. Slots went GA at Config 2026; the Plugin API surface was live-validated against Figma Desktop on 2026-07-09. Based on [PR #77](https://github.com/southleft/figma-console-mcp/pull/77) by [@simonesalvucci](https://github.com/simonesalvucci), updated to the GA API:
  - **`figma_create_slot`** — create a SlotNode inside a component via `createSlot()`; the linked SLOT component property is created automatically and renaming the slot renames the property. Works on standalone COMPONENTs *and* variant components inside a COMPONENT_SET (the beta-era restriction was lifted at GA).
  - **`figma_get_slots`** — list slots on a COMPONENT, COMPONENT_SET (aggregated across variants), or INSTANCE: ids, names, property keys, dimensions, layout, and current children.
  - **`figma_append_to_slot`** — populate an instance's slot by cloning an existing node (`sourceNodeId`) or creating new content (`nodeType` + properties). Slot content **cannot** be set via `figma_set_instance_properties` (Figma rejects it by design) — this is the population path. Clones snap to the slot origin in NONE-layout slots so they stay visible.
  - **`figma_reset_slot`** — clear a slot's content on an instance.
  - **`figma_add_slot_property`** — bind an existing frame as a slot via a manual SLOT property (alternative to `figma_create_slot` for retrofitting); supports `description` and `preferredValues`, and works with frames inside a set's variant components.
- `figma_add_component_property` now supports the `SLOT` property type, plus `description`/`preferredValues` options.

### Changed

- `figma_add_component_property` validates `defaultValue` upfront: required and non-empty for TEXT, INSTANCE_SWAP, and VARIANT (Figma rejects an empty VARIANT default — live-validated), optional for BOOLEAN, omitted for SLOT. Failures now produce actionable errors instead of opaque plugin-side ones.
- `ANALYZE_COMPONENT_SET`'s `ai_instruction` now tells agents to populate slots via `figma_append_to_slot` rather than `setProperties`.

### Fixed

- Desktop Bridge relay: `slot` response payloads are now forwarded through the ui.html result whitelist (previously dropped for `APPEND_TO_SLOT`).
- `APPEND_TO_SLOT` no longer empties the slot before validating the source node — content is prepared first, so a bad `sourceNodeId` leaves existing slot content untouched; cloning a main component is rejected *before* the clone (no more orphaned duplicates).

**Plugin re-import required** to use the new slot tools (`code.js` + `ui.html` changed): Plugins → Development → Import plugin from manifest → `~/.figma-console-mcp/plugin/manifest.json`.


## [1.34.0] - 2026-07-03

### Added

- **Full bidirectional token sync** — `figma_import_tokens` now applies the complete diff plan, not just value updates:
  - **Creates**: missing variable collections are created with their full mode lists; missing variables are created with inferred or round-trip-recorded types, values set across all modes in dependency order (variables first, alias values in a second pass so targets exist). TIMING/EASING tokens are skipped with a clear warning — the Plugin API cannot create those types.
  - **Alias re-targeting**: reference values now write real `{ type: "VARIABLE_ALIAS", id }` payloads. Resolver priority: just-created variable → live Figma snapshot → pending in this batch → recorded `$extensions` variable ID. Unresolvable references keep the previous skip-with-warning behavior.
  - **Deletes**: strictly gated behind `strategy: "replace"` and announced loudly in the response. `merge` remains reporting-only.
  - Per-item error isolation throughout — one bad token surfaces in `applyResult.errors[]` without failing the batch.
- **DTCG 2025.10 dialect support** (`dtcgDialect: "2025"` on `figma_export_tokens`) — object-form colors (`{ colorSpace: "srgb", components, alpha, hex }` built from Figma's full-precision floats, not re-derived from quantized hex) and object dimensions (`{ value, unit: "px" }`) for Style Dictionary v5+ toolchains. **The default remains `"legacy"` (hex-string colors) and is byte-identical to prior releases** — existing consumers are unaffected.
- **Import accepts both DTCG dialects unconditionally** — 2025.10 color objects (srgb components directly; non-srgb color spaces via their `hex` fallback), dimension/duration objects. Diff normalization treats `{ value: 16, unit: "px" }` as equal to `16` and object colors as equal to their hex equivalents (8-bit quantization tolerance), so mixed-dialect token files no longer report every token as changed.
- **`scopes` and `codeSyntax` round-trip** — variable scopes (omitted when default/`ALL_SCOPES`) and per-platform code syntax now stash into `$extensions["figma-console-mcp"]` on export, are compared by the import diff (order-insensitive scopes; a code-side absent field means "no opinion" and never resets Figma metadata), and are written on apply — including on newly created variables. Eliminates the export-diff false-positive class for metadata-bearing design systems.
- **Alias values in `figma_setup_design_tokens`** — values accept DTCG brace references (`"{color.blue.600}"`, set-qualified forms too), resolved plugin-side via `createVariableAlias` against both same-call and existing variables. Forward references within one call resolve (two-pass create-then-apply). Semantic collections no longer require raw `figma_execute` scripting.
- **`figma_create_component_set`** — declarative one-call component-set creation from a variant axes matrix (e.g. `{ State: ["default", "hover", "disabled"], Size: ["sm", "lg"] }`): builds all combination variants with `Prop=Value` naming, combines via `combineAsVariants`, arranges with the in-place grid, and returns variant keys ready for instantiation. Replaces the DIY `figma_execute` + `combineAsVariants` pattern.

### Changed

- `figma_import_tokens` tool description rewritten to reflect the fully wired apply phase (creates, alias writes, replace-gated deletes) — the "not yet wired / use manual tools" guidance is gone.
- `figma_export_tokens` documents the `dtcgDialect` option: legacy (default) for maximum compatibility (Style Dictionary v4, Tokens Studio); 2025 for DTCG 2025.10 object forms (Style Dictionary v5+).

### Fixed

- Importing a DTCG 2025.10 token file no longer mangles color values into `"[object Object]"` string writes.
- **Rename safety**: the import diff now matches by round-trip variable ID *before* token path, so a token-path rename routes to the update phase as a name change instead of a create+delete pair. Under `strategy: "replace"`, the old behavior would have permanently deleted the original variable and detached all its node bindings.
- **Malformed-color guards**: color strings the converter can't parse (`rgb(...)`, named colors like `salmon`, `transparent`) now become a per-value skip-invalid instead of throwing mid-apply after Figma was already mutated, and hex parsing validates digits so named colors can no longer produce NaN color channels.
- **Seconds→milliseconds write unification**: `{ value: 0.5, unit: "s" }` now writes `500` on apply, matching the diff's canonicalization — previously the raw `0.5` was written, producing a permanent 1000× diff loop.
- **Component-set timeout scaling + Mode B rollback**: the `CREATE_COMPONENT_SET` timeout scales with variant count at all three hops (server, `ui.html` relay, connector) so a timeout report can't contradict actual file state, with size guidance and a warning above ~40 variants. Mode B (`componentIds`) validates `=`/`,` in variant keys *and* values, and a unified rollback restores user components' original names on any pre-combine failure.

> **⚠️ Plugin re-import required**: `figma-desktop-bridge/code.js` and `ui.html` changed in this release (the `figma_create_component_set` handler and relay). Re-import via Figma Desktop → Plugins → Development → Import plugin from manifest. The in-plugin update banner (v1.33.2+) will remind connected users automatically.


## [1.33.2] - 2026-07-03

Fixes the false "plugin update available" banner introduced by the v1.33.0 version handshake. No new tools, and no plugin re-import required — this release exists so you *stop* being asked to re-import.

### Fixed

- **Version handshake false positive on server-only releases.** The FILE_INFO handshake compared the plugin's reported version against the server's *package* version with strict `!==`, so a deps-only release like v1.33.1 flagged every up-to-date plugin as stale and pushed the re-import banner — even though re-importing would install byte-identical files. The server now parses the `PLUGIN_VERSION` constant out of the `figma-desktop-bridge/code.js` it actually ships and compares against that (i.e., the version a re-import would install). `figma_get_status` reports the new `transport.websocket.bundledPluginVersion` field, and `figma_diagnose` attributes a mismatch to the bundled plugin files rather than the server version. If parsing ever fails, the handshake falls back to the previous behavior.
- **`PLUGIN_VERSION` semantics redefined.** The in-plugin constant now means "last release in which plugin files changed" and may intentionally lag `package.json` (it must never exceed it — enforced by tests). `scripts/release.sh` bumps it only when `figma-desktop-bridge/` actually changed since the last release tag, using `git diff -I` to ignore the constant line itself and comment-only edits so a prior bump can't masquerade as a plugin change. The constant was reverted from 1.33.1 to 1.33.0 because the only plugin diff in v1.33.1 *was* the version stamp. One-time caveat: if you already re-imported at v1.33.1, the banner shows once more; re-import once and it stays quiet. 1245 tests passing (9 new, including an end-to-end handshake regression for the exact 1.33.0-plugin/1.33.1-server pairing).


## [1.33.1] - 2026-07-02

Security-focused dependency sweep, same-day follow-up to v1.33.0. No code changes, no API changes, no plugin behavior changes. Nothing breaks on an un-updated plugin — but note the v1.33.0 version handshake will show the plugin's update banner (the version stamp moved to 1.33.1); re-import when convenient to clear it.

### Fixed

- **All runtime and critical security alerts resolved via in-range dependency bumps** (`npm audit fix`, no `--force`): `ws` 8.21.0, `hono` 4.12.27, `undici` 7.28.0, `handlebars` 4.7.9 (the lone critical, a dev-only transitive of ts-jest), plus `lodash`, `path-to-regexp`, `basic-ftp`, `fast-uri`, `vite`, and friends. Every bump is within existing semver ranges — 1236 tests pass unchanged and the Cloudflare deploy dry-run is clean. Supersedes dependabot PRs #81, #82, and #84.
- **`wrangler` deliberately pinned at 4.72.0.** Newer wrangler requires Node ≥22 and would break deploys on Node 20 toolchains. The only remaining audit findings are confined to wrangler/miniflare's bundled dev-time toolchain — they are not part of the published npm package or the deployed Worker bundle, and they clear whenever the Node 22 upgrade lands.


## [1.33.0] - 2026-07-02

Two bodies of work that shipped together because they answer the same complaint from opposite ends: a **full-codebase audit** (33 verified fixes across the token pipeline, REST/Bridge tooling, and connection lifecycle — every finding reproduced against live code paths before fixing) and a **Desktop Bridge connection UX overhaul** that makes the plugin's status display tell the truth and the connection heal itself. Plus follow-ups from an independent Copilot review of the release branch. 1236 tests passing (33 new).

**Plugin re-import required** — both `code.js` and `ui.html` changed: **Plugins → Development → Import plugin from manifest…** → `~/.figma-console-mcp/plugin/manifest.json`. The silver lining: this release ships a version handshake, so from now on the plugin banners itself when it's stale — this should be the last re-import you have to discover on your own.

### Added

- **HTTP `/health` auto-discovery.** The plugin silently polls the port range and reconnects on its own when an MCP server restarts — including the previously-fatal one-dead-among-live case. The manual "reconnect ritual" is gone.
- **Version handshake.** The server compares the plugin's reported version on connect, pushes a re-import banner into the plugin UI, and surfaces the mismatch in `figma_get_status` and `figma_diagnose`.
- **Cloud pairing persistence.** Pairing config is restored when the plugin reopens (it was previously write-only), and cloud reconnect no longer dials an invalid URL.
- **`figma_reconnect` self-heals** via `RELOAD_UI` before giving up.

### Changed

- **The status pill is now honest.** It was wired to Figma's variables loading, not the connection — it glowed green with zero MCP servers connected and through every failure mode. It now derives from live connection state, with a connection count and a "Last action: Xs ago" proof-of-life line.
- **Cloud pairing status is derived and labeled.** A stale pairing code restored on load could write a bare "Disconnected" directly under a green "Connected" pill. Cloud states now render from one derived source: every string is prefixed "Cloud", routine states hide while the panel is collapsed, and only actionable states ("Cloud pairing lost — reconnecting…") speak up uninvited. Pause renders as "Cloud: paused", not a lost pairing.
- **Designer-language copy throughout the plugin** — no MCP/port/server jargon; dead-end states say exactly what to do next. Errors filter, Info panel, and dead code removed; Activity feed and copy-log kept.
- **`figma_take_screenshot` is bridge-first** — works on any plan without a REST token and reflects live runtime state (REST remains the fallback).
- **Central expired-token UX.** 401/403 token failures are enriched once in `FigmaAPI.request()` with regeneration guidance across ~15 REST tools; 429s retry honoring `Retry-After`.
- **Leaner default payloads.** `figma_get_variables` defaults to `format: 'summary'` (as its description always recommended) and the design-system kit delta-encodes variant visualSpecs against the component baseline.
- **`figma_arrange_component_set` rearranges variants in place** — the set keeps its node ID and placed instances survive (previously clone/remove/recombine orphaned every instance).

### Fixed

- **DTCG multi-mode round-trip loss (critical).** Export silently dropped every non-primary mode on re-import — the writer and parser disagreed on the `$extensions` key. Multi-mode collections now round-trip losslessly.
- **Cross-collection alias misresolution.** Same-path tokens across collections resolved to the wrong collection; references are now set-qualified, which also fixes Style Dictionary v4 dangling references. *Upgrade note: token files exported by older versions carry unqualified alias references — the first import after upgrading reports them as `toUpdate` once (safely skipped; nothing is written incorrectly).*
- **TIMING/EASING variables (Config 2026) exported as `"[object Object]"`.** They now map to DTCG `duration`/`cubicBezier`, and import safely skips them (the Plugin API cannot write those types yet).
- **Two cache-poisoning bugs.** The REST variables path cached a truncated page in the wrong shape (filtered calls returned empty for the whole TTL), and a failed component fetch cached an empty design-system manifest — the root of the long-standing "search returns 0 components" reports.
- **CSWSH origin bypass.** The WebSocket origin allowlist used `startsWith`, spoofable via `figma.com.attacker.example`; now exact-match.
- **Post-sleep reaper killing healthy siblings.** Termination now requires a failed `/health` probe *plus* two missed heartbeats past staleness. From the Copilot review pass: the probe now runs shell-free (`execFileSync`) with port-range validation (port files live in a world-writable temp dir), and writes to `os.devNull` — the hardcoded `/dev/null` made Windows curl exit non-zero, which read as "nothing responding" and could itself have gotten a healthy sibling killed.
- **Branch URLs silently targeted the main file** in nearly all REST tools — comment writes landed on the wrong file. Branch keys now resolve correctly everywhere, including the design-system manifest cache (which cached the main file's manifest under branch URLs). FigJam and Slides URLs are accepted too.
- **Plugin write fixes:** instantiate overrides resolve `#nodeId` suffixes via a 3-tier resolver, fonts preload before TEXT property writes, `SET_IMAGE_FILL` result fields are no longer dropped at the ui.html relay, and silent no-ops now warn or error.
- **Screenshot fallback auth guidance no longer misfires.** It keyed on a bare "403" substring — which also matches node IDs like `403:12` — and told users their token was expired. It now uses the `isAuthError` tag set by `FigmaAPI.request()`.


## [1.32.1] - 2026-06-30

Fixes a bug in `figma_generate_component_doc` where **color** tokens were documented as raw hex values (and the "Figma Variable" column rendered `—`) even though the component's fills and strokes were bound to variables — while spacing tokens documented correctly. Reported by Robin Di Capua, who noticed the generated Markdown listed hardcoded color values while the same tokens surfaced by name when queried through the Company Docs MCP. It looked intermittent, which is why it went unnoticed: any component doc that had been hand-curated with a Color token section showed names, masking that the generator never produced them.

### Fixed

- **`figma_generate_component_doc` now resolves color variable names in the States, Color Tokens, and Spacing tables.** The generator extracted the correct bound-variable IDs from each paint but the id→name lookup map was built incorrectly — it read `.id`/`.name` off enrichment entries whose keys are actually `variableId`/`variableName`, so every lookup missed and colors fell back to hex. On top of that, variable *names* were only ever sourced from the Enterprise-only REST `/variables/local` endpoint (HTTP 403 on all other plans), so even a correct map would have been empty. The doc generator now resolves names through the Desktop Bridge (Plugin API `getLocalVariablesAsync`), which works on every Figma plan, and threads that map through the color and spacing sections alike. Spacing tokens that previously showed a raw `VariableID:…` now render their friendly name (e.g. `spacing/1`).
- **Token parity cross-referencing no longer silently no-ops.** The same key mismatch (`.name` vs `variableName`) left `figma_generate_component_doc`'s design-vs-code token comparison reading `undefined` for every design token; it now reads the resolved names and skips unresolved entries defensively.


## [1.32.0] - 2026-06-20

Corrects an accessibility-audit false positive reported by Isabella (a11y collaborator): `figma_lint_design` flagged any text with line height below 1.5× as an accessibility issue, firing on hundreds of components. That misreads **WCAG 1.4.12 Text Spacing**, which requires content to *support* a user overriding line/letter/word/paragraph spacing without loss of content — not that designs must *ship* at 1.5×. A sub-1.5 line height is not a conformance failure. This release scopes the readability hints to where they actually apply, separates them from genuine WCAG conformance, and adds the real 1.4.12 check on the code side where it belongs.

**Plugin re-import required to pick up the new audit behavior:** the lint rules run inside the Desktop Bridge plugin (`code.js`), which Figma caches at the application level. Re-import after updating — **Plugins → Development → Import plugin from manifest…** → `~/.figma-console-mcp/plugin/manifest.json`. Nothing breaks if you don't (the old rules keep running, no errors), but the noise reduction only lands after re-import. The bridge protocol is unchanged, so an un-updated plugin stays fully compatible.

### Added

- **`best-practice` rule group in `figma_lint_design`.** Readability hints — minimum text size, line height, letter spacing, paragraph spacing — are now their own opt-in group. Request them with `rules: ['best-practice']` (or `['all']`). This keeps `rules: ['wcag']` returning genuine WCAG conformance criteria only (10 rules), so a compliance audit is not diluted by non-normative suggestions.
- **Code-side text-spacing advisory in `figma_scan_code_accessibility`.** A new `text-spacing-support` finding flags typography locked to fixed `px` units (px line-height / px font-size) and points to unitless line-height and rem/em sizing. This is where WCAG 1.4.12 (Text Spacing) and 1.4.4 (Resize Text) are actually verifiable — from the code, not from a design's spacing value — exactly the distinction Isabella raised.

### Changed

- **Line/paragraph spacing checks are scoped to multi-line text.** `wcag-line-height` now only flags text that wraps to 2+ lines (or has explicit line breaks); `wcag-paragraph-spacing` only flags text with 2+ paragraphs. Single-line labels, buttons, inputs, and headings — where line spacing has no readability effect — are exempt. This removes the bulk of the false positives on component libraries.
- **Readability hints decoupled from the `wcag` group.** `wcag-text-size`, `wcag-line-height`, `wcag-letter-spacing`, and `wcag-paragraph-spacing` moved out of the `wcag` conformance group into `best-practice`. The default audit is now `['wcag', 'design-system', 'layout']` (was `['all']`), so best-practice hints no longer appear unless requested. No tools were removed and the `rules` argument shape is unchanged — passing `['wcag']` still works, it just returns conformance criteria only.
- **Rule descriptions reworded** to state plainly that sub-1.5 line height, sub-2× paragraph spacing, and negative letter spacing are readability best practices — not WCAG 1.4.12 failures — and that 1.4.12 is verified in code.

### Fixed

- **`figma_lint_design` no longer red-flags line height below 1.5× as an accessibility failure.** It previously fired on every text node under the threshold — including single-line text where line spacing is irrelevant — surfacing hundreds of spurious findings on a large component library. Reported by Isabella.


## [1.31.0] - 2026-06-05

Fixes the most-reported reliability problem with the Desktop Bridge: the connection between your MCP client and Figma dropping, and staying down until you close the plugin, restart Claude Code, or manually hunt and kill ports. The root cause was never a flaky network — it was **zombie MCP server processes** squatting the WebSocket port range (9223–9232) after a bad shutdown, so each fresh server was bumped to a port with no plugin attached. This release makes those zombies impossible to create and reaps any that already exist, and pairs it with a plugin that reconnects itself instead of needing a restart.

**Plugin re-import required:** this release redesigns the Desktop Bridge plugin UI (`ui.html`) and updates `code.js`. Re-import the plugin in Figma Desktop after updating — **Plugins → Development → Import plugin from manifest…** → `~/.figma-console-mcp/plugin/manifest.json`. Figma caches plugin files at the application level, so an MCP-client restart alone will not pick up the new UI.

### Added

- **Self-healing zombie reaper.** The server now force-kills stale MCP processes that ignore a graceful shutdown. The old reaper sent only `SIGTERM` and counted success the instant the signal was *sent* — but a server hung on a lingering keep-alive connection catches `SIGTERM`, never reaches `process.exit`, and keeps its port. `terminateProcess` now escalates `SIGTERM` → grace period → `SIGKILL` and counts only confirmed deaths, so a hung zombie can no longer survive a reap.
- **Periodic background reaper.** Long-lived servers now sweep the port range every 5 minutes (`startPeriodicReaper`, timer `unref`'d so it never keeps the process alive), so zombies are cleared continuously — not only at the next startup. An `ORPHAN_MIN_AGE_MS` (60s) age guard spares mid-startup sibling servers.
- **Plugin auto-reconnect watchdog.** While the Desktop Bridge holds zero connections and you haven't paused it, it re-probes the port range every 12s and attaches automatically the instant a server appears — so a plugin opened before the MCP client started (or after a drop) connects on its own, with no restart. Probing stops the moment a connection succeeds.
- **Context-aware connection button.** The plugin's primary button now reflects state: **Pause** when connected, **Resume** when you've paused it, and **Reconnect** when a connection drops unexpectedly — a one-click instant retry instead of reopening the plugin.
- **Live server-count badge** in the plugin log header (`N server(s)`), which doubles as a zombie diagnostic: more servers than you expect means stale processes are present.

### Changed

- **Shutdown can no longer hang into a zombie.** The local-mode `SIGINT`/`SIGTERM` handlers previously did `await server.shutdown()` *before* `process.exit()`; if a WebSocket/HTTP close blocked on a lingering connection, the process stayed alive with its port file already removed — an invisible orphan. A 5-second hard backstop timer (`unref`'d) now forces exit even if shutdown hangs.
- **Desktop Bridge UI redesign (v0.2.1):** clearer log intelligence, the server-count badge, and Pause/Resume rescan controls. The manual **theme toggle** was removed — the plugin now follows the Figma app theme directly. The **file/page name mask toggle** was removed (it implied a privacy guarantee it didn't provide).
- **macOS-safe process-age detection.** Orphan-age checks use the portable `ps -o etime` (the Linux-only `-o etimes` is rejected by macOS `ps`).

### Fixed

- **"Not connected until I restart the plugin / Claude Code / kill ports."** The headline fix above. Diagnosed live from a machine carrying 8 stale `dist/local.js` servers (3–9 days old) holding ports 9223–9231; the SIGKILL escalation + shutdown backstop + periodic reaper together eliminate both the creation and the persistence of these zombies. Covered by integration tests that spawn a real `SIGTERM`-ignoring process and assert the reaper still kills it.


## [1.30.0] - 2026-06-02

Closes a set of Figma Plugin API gaps that previously forced callers into raw `figma_execute` code for common design-system operations — binding color variables to fills, changing typography, and overriding text on component instances. These are the failure modes that made people reach for external "how to drive the Console MCP" cheat-sheets; the structured tools now handle them directly, on any Figma plan, via the Desktop Bridge.

**Plugin re-import required:** this release changes the Desktop Bridge plugin files (`code.js` and `ui.html`). Re-import the plugin in Figma Desktop after updating — Figma caches plugin files, so an MCP restart alone is not enough.

### Added

- **`figma_set_fills` and `figma_set_strokes` can now bind a fill/stroke to a Figma variable.** Each fill/stroke object accepts an optional `variableId` (e.g. `"VariableID:1:23"` from `figma_get_variables`). The plugin builds the solid paint and attaches the binding via `figma.variables.setBoundVariableForPaint(paint, 'color', variable)` — the paint-level binding that the Plugin API requires (you cannot bind `fills` at the node level). Works on **any Figma plan** through the bridge; no raw `figma_execute` and no Enterprise Variables REST API needed. Import library variables first via `figma_import_library_variable`. An unknown `variableId` now returns a clear, actionable error instead of silently producing a flat color.
- **`figma_set_text` can now change the font family and style**, via new optional `fontFamily` and `fontStyle` params. Figma font-style names are space-sensitive (`"Semi Bold"`, not `"SemiBold"`), which silently produced wrong typography before. The tool now normalizes common no-space variants (`"SemiBold"` → `"Semi Bold"`, `"ExtraBold"` → `"Extra Bold"`), tries the value as-is first (for families that legitimately use no-space names), and falls back to `Regular` if the requested weight genuinely doesn't exist — so typography no longer requires raw `figma_execute`.

### Changed

- **`figma_set_fills` / `figma_set_strokes`: `color` is now optional** when `variableId` is provided (the bound variable drives the color). Existing hex-only calls are unaffected.

### Fixed

- **`figma_instantiate_component` no longer fails silently when overriding text.** The handler applied text-property overrides via `setProperties()` without first loading the instance's text fonts — which throws in `documentAccess: "dynamic-page"` mode (any instance whose text uses a non-Regular weight, e.g. Semi Bold). The font load was missing, the throw was swallowed as a `console.warn`, and the call returned `success` with the override quietly not applied. The handler now pre-loads every font used by the instance's text nodes (once, up front — avoiding the per-node loop that also caused timeouts) before applying overrides, and collects any override/variant failures into a `warnings[]` array returned in the result, so a bad override key (or any other failure) is surfaced instead of hidden.
- **Mixed-font text nodes no longer crash `figma_set_text`.** The old path called `figma.loadFontAsync(node.fontName)`, which throws when `fontName` is `figma.mixed`. It now loads every font actually used across the node's character ranges.
- **Plugin bridge relay (`ui.html`) was dropping newly-added message fields.** The relay reconstructs command messages field-by-field rather than forwarding them whole, and the inbound `setTextContent` relay only copied `fontSize`/`fontWeight`/`fontFamily` (so `fontStyle` was silently lost), while the outbound `handleResult` only copied a fixed set of fields (so instantiate `warnings` never reached the caller). Both now forward the new fields. (Nested payloads like a fill's `variableId` were already forwarded because arrays pass through whole.)


## [1.29.2] - 2026-06-02

Bug-fix patch: `figma_generate_component_doc` now renders Figma component descriptions faithfully and reliably tags each component's atomic-design level.

### Fixed

- **Component descriptions render their sections instead of leaking heading markup.** Figma component descriptions that used single `#` headings (e.g. `# Usage Guidelines`, `# Accessibility Requirements`) were only parsed at the `##`/`###` levels, so those sections leaked into the output as literal `- # Heading` list items instead of becoming real document sections. The parser now recognizes single-`#` headings as well, so Usage Guidelines, Implementation Considerations, Accessibility Requirements, and Content Configuration render as proper sections.
- **Frontmatter `description` no longer truncates mid-sentence.** The generated frontmatter took its `description` by splitting on the bare word "Accessibility", which cut the summary off mid-sentence whenever that word appeared. It now takes the first sentence up to the first heading or blank line.
- **Figma URL no longer contains a doubled `?node-id=`.** When the connected file's URL already carried a `?node-id=<page>` query param, the target node id was appended without stripping the existing one, producing a malformed URL with two `node-id` params. The existing param is now stripped before the target node is appended.
- **Atomic-design `level` is detected without relying on published-library metadata.** Auto-detection of a component's atomic level (atom / molecule / organism / template) first depended on the published `containing_frame.pageId` from `/components` + `/component_sets`, but many real files — including ones whose components have publish keys — return an empty `/component_sets` list over REST, so no `level` was emitted. Detection now resolves the home page directly via a single `ids=<node>` file request (which returns every page in document order, pruned to the path reaching the node) and walks back to the nearest `ATOMS`/`MOLECULES`/`ORGANISMS`/`TEMPLATES` divider — emitting `level:` frontmatter plus a matching tag, with no dependency on library publishing.


## [1.29.1] - 2026-05-30

Bug-fix patch: design-system token extraction now works on any Figma plan.

### Fixed

- **`figma_get_design_system_kit` no longer returns a 403 on its token/variable section for non-Enterprise users.** The kit fetched variables directly through the Enterprise-only Variables REST API (`getLocalVariables`) with no Desktop Bridge fallback — and wasn't even passed a bridge connector. So Starter/Pro/Org users (the majority) hit `403 "Limited by Figma plan"` *even when the Desktop Bridge or cloud relay was connected*, and AI clients would conclude variables were inaccessible and fall back to other sources (e.g. an uploaded `styles.css`). Variable resolution is now **bridge-first** via a shared `resolveFormattedVariables` helper that mirrors `figma_get_variables`' resolution order: the Desktop Bridge / cloud relay reads variables via the Plugin API on **any** plan, and the REST Variables API is used only as a fallback when no bridge is connected. When the bridge is absent *and* REST returns 403, the error now explicitly points the caller at the bridge / Cloud Mode and tells it to retry, instead of reading as a dead end.

### Changed

- **`figma_get_design_system_kit` description** now states that tokens/variables are read through the connected Desktop Bridge or cloud relay and work on any Figma plan (no Enterprise required), and that a Variables-REST 403 means "connect the bridge and retry" — so AI clients don't treat it as "variables unavailable."


## [1.29.0] - 2026-05-22

Shared-library inspection upgrade. Three new tools fill the gap between "I see a component key from search results" and "I can actually use it" — without forcing the user to find the source library file's URL, switch to a different file, or pay for Figma Enterprise to read library variables. The MCP now answers "what properties does this library component expose?" and "what design tokens does this library publish?" in a single tool call, then lets you import those tokens into the current file so they bind to nodes alongside the file's own variables.

Combined with the existing `figma_instantiate_component`, the end-to-end workflow now is: discover (`search_design_system` / `figma_get_library_components`) → inspect (`figma_get_library_component_by_key`) → instantiate (`figma_instantiate_component`) → inspect tokens (`figma_get_library_variables`) → import + bind (`figma_import_library_variable` → existing variable-binding tools). No file-URL hunting, no Enterprise plan required.

### Added

- **`figma_get_library_component_by_key`** — given only a 40-char component key (the kind returned by `figma_search_components`, `figma_get_library_components`, or the official Figma MCP's `search_design_system`), resolves it via Figma REST API `/v1/component_sets/{key}` → on 404 falls back to `/v1/components/{key}` → returns `componentPropertyDefinitions`, every variant with its published key + node id + per-variant `visualSpec` (fills, strokes, padding, typography), and the source `fileKey` + `nodeId`. Auto-detects COMPONENT_SET vs standalone COMPONENT. For component sets, also fetches the source file's `/components` list in parallel to map each variant node to its published variant key — without that mapping, downstream `figma_instantiate_component` calls can't pick a specific variant. Adaptive compression strips per-variant `visualSpec`s when the response exceeds 500KB (e.g. a 42-variant button at full visual-spec verbosity). Works on **all Figma plans** — no Enterprise plan required.
- **`figma_get_library_variables`** — lists every variable from team libraries the current file has subscribed, via Plugin API `figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync()` + `getVariablesInLibraryCollectionAsync()` through the Desktop Bridge. Returns collections grouped by library with each variable's key, name, and resolvedType (COLOR / FLOAT / STRING / BOOLEAN). Server-side filters: `libraryName` and `collectionName` (case-insensitive substring), `resolvedType` (exact match — auto-prunes empty collections). Works on **all Figma plans** — the REST API's `/v1/files/{key}/variables/local` endpoint is Enterprise-only, but the Plugin API path this tool uses works on Pro and Org as well.
- **`figma_import_library_variable`** — imports a single variable from a subscribed library into the current file via Plugin API `figma.variables.importVariableByKeyAsync(key)`. Returns the imported variable's local `id`, which can be passed to `figma_set_fills` / `figma_update_variable` / any existing variable-binding tool to reference the library token from nodes in the current file. Idempotent — calling twice returns the same local id. Specific hint when the library isn't subscribed by the current file (the Plugin API rejects with a generic message; this tool detects the pattern and tells you to subscribe via Figma UI > Assets panel > Libraries).
- **`FigmaAPI.getComponentByKey(key)`** and **`FigmaAPI.getComponentSetByKey(key)`** — public methods on the REST client. Hit `/v1/components/{key}` and `/v1/component_sets/{key}` respectively. Return Figma's `PublishedComponent` / `PublishedComponentSet` shape wrapped in `{ status, error, meta }`. Available for use by other tools and third-party callers of the FigmaAPI class.
- **`extractVisualSpec`** is now exported from `src/core/design-system-tools.ts` — previously file-local. Other tools (including `figma_get_library_component_by_key`) can reuse the same fill/stroke/effect/padding/typography extractor that powers `figma_get_design_system_kit`, avoiding duplication.
- **`src/core/library-tools.ts`** — new module hosting the three tools above. Exports `registerLibraryTools(server, getFigmaAPI)` (REST-based inspection) and `registerLibraryVariableTools(server, getDesktopConnector)` (Plugin-API variable access). Registered in both `src/local.ts` (NPX/Local Git mode) and `src/index.ts` (Durable Object stateful path + stateless HTTP path) — so all three tools are available across local and cloud transports, unlike the older `figma_get_library_components` which is local-only.
- **27 new Jest tests** under `tests/library-tools.test.ts` covering: COMPONENT_SET resolution + variant key matching, standalone COMPONENT fallback on 404, error paths (both endpoints 404, 403/Forbidden, 429 rate-limited, non-404 errors that should NOT fall through), format=`summary` skip, `includeVisualSpecs=false` skip, adaptive >500KB compression, Plugin-API filters (libraryName / collectionName / resolvedType), `__error` sentinel parsing, connector failures, JSON-stringify escape of injected variable keys, and contract assertions (`_mcp` identity tag, `isError` propagation). Full suite: 1178 passing (was 1151 in v1.28.1).

### Changed

- **AI-facing tool descriptions** for the three new tools explicitly call out which Figma plans they work on. Library variables in particular have historically been gated behind Enterprise via the REST API; the description for `figma_get_library_variables` makes clear the Plugin API path bypasses that restriction.
- Plugin `PLUGIN_VERSION` bumped to `1.29.0`. **Re-importing the plugin manifest is _optional_** — none of the three new tools modify `figma-desktop-bridge/code.js`. The Plugin API variable tools route through the existing `executeCodeViaUI` handler that has shipped since v1.8.0.

### Deferred to a future release

- **Bind imported library variable to a node in a single tool call** — currently a two-step flow (`figma_import_library_variable` → returns local id → pass to `figma_set_fills` with `boundVariables`). A combined `figma_bind_library_variable_to_node` would be ergonomic but adds surface area without enabling anything new; revisit if real-world usage shows the two-step is friction.
- **List published variables from a specific library by `libraryKey` (lk-…)** — `figma_get_library_variables` lists everything subscribed by the current file. There's no Plugin API surface to query an arbitrary library by its `lk-` key without first subscribing it (subscription is UI-only). Documented as a limitation; users who need this should subscribe the library in Figma first.


## [1.28.1] - 2026-05-18

Patch release that surfaced from live-fire testing the v1.28.0 formatters against real multi-tier Figma libraries (Altitude Design System, lib-NEF-v5). Four bugs that produced garbage output for alias-heavy semantic-token sets, now fixed and covered by tests.

### Fixed

- **Tailwind v3 formatter — alias-only sets produced empty `module.exports`.** Sets where every token aliases a primitive (e.g. an Altitude `tier-2-theme` semantic layer pointing at `tier-1` brand colors) previously emitted a bare `{}` because the formatter skipped any token with a reference. The formatter now resolves alias chains to their literal target value at export time using a document-wide token index that spans every set, so semantic-layer sets emit the full namespaced color/spacing/etc. tree.
- **TypeScript module formatter — emitted `"{alias.path}"` strings as literal values.** Tokens with alias references were written into `tokens.ts` as `Light: "{color.brand.red.500}"` — useless at runtime since TypeScript has no resolution layer. Now resolves alias chains the same way Tailwind v3 does. Cross-library references stay as `null /* TODO: cross-library alias unresolved */` since those genuinely can't be resolved without the source library file.
- **JSON-flat and JSON-nested formatters — same alias-as-string bug.** `tier-2-theme.tokens.nested.json` would emit `{"Dark": "{color.brand.red.500}", "Light": "{color.brand.red.500}"}` instead of hex values. Now resolves to literals, with the same cross-library-skip path as the TS/Tailwind formatters.
- **Tailwind v4 formatter — namespace prefix doubled when token path already contained the namespace segment.** A token at `theme.color.header.background` (color type) produced `--color-theme-color-header-background` because the heuristic blindly prepended `color-` without checking whether the path already named the namespace. Now dedups the segment so the same path emits `--color-theme-header-background`. Affects any design system that includes the namespace word inside the variable path (common in tier-2 semantic layers).

### Added

- `resolveAliasChain` helper in `src/core/tokens/alias-resolver.ts` — the safer counterpart of `resolveReference` that returns `null` on cross-library or unresolvable references instead of throwing. Used by the four formatters above; available via the public token API for plugin authors building their own formatters.


## [1.28.0] - 2026-05-18

Full formatter coverage for `figma_export_tokens`. Seven new output formats moved from "scaffolded stub" to "fully implemented," completing the canonical-to-runtime pipeline for every popular styling method we surveyed across the user's design system portfolio. Combined with the existing DTCG JSON + CSS variables formatters, `figma_export_tokens` now ships **10 fully-implemented output formats** with zero third-party build-tool dependencies.

The MCP now replaces Style Dictionary and Tokens Studio's export pipeline end-to-end. Pull Figma variables once, emit code in any styling flavor your project uses.

### Added

- **Tailwind v4 formatter** (`format: "tailwind-v4"`) — emits `@theme inline { ... }` block with Tailwind's namespace conventions baked in. Token-path-to-Tailwind-namespace mapping (`color/*` → `--color-*` which generates `bg-*`/`text-*`/`border-*` utilities; same for `spacing`, `radius`, `font`, `text`, `font-weight`, `tracking`, `leading`, `shadow`). Mode variants emit under `.dark` (Tailwind's class-strategy convention) and `[data-theme="..."]`. Composite typography expands into primitive vars.
- **Tailwind v3 formatter** (`format: "tailwind-v3"`) — emits `module.exports = { colors: {...}, spacing: {...} }` grouped under Tailwind v3 theme keys. Designed to be spread into `tailwind.config.js`'s `theme.extend`. Heuristic type-to-namespace fallback for tokens whose path doesn't match a known Tailwind theme key.
- **SCSS formatter** (`format: "scss"`) — `$var: value;` declarations. Multi-mode tokens emit as a primary `$var` plus a `$var--modes` SCSS map keyed by mode name, so consumers can `map-get` for runtime mode access. Composite typography expands; composite shadow renders as a CSS shadow string. Cross-library aliases emit `//` line comments with the original Figma variable ID.
- **TypeScript module formatter** (`format: "ts-module"`) — `export const tokens = { ... } as const` with derived `type Tokens = typeof tokens`. Multi-mode tokens emit as `{ Light: "...", Dark: "..." }` objects. Custom identifier-prefix support produces camelCased export names (`dsTokens`, `dsTokensType`, etc.). Cross-library aliases emit `null /* TODO: cross-library alias unresolved */` so consumers see what to fill in.
- **JSON flat formatter** (`format: "json-flat"`) — flat key-value object (`{"ds-color-primary": "#4085F2"}`). Non-primary modes get `--<mode>` suffix on keys. Deterministic alphabetical key ordering. For custom build scripts that don't want the DTCG envelope.
- **JSON nested formatter** (`format: "json-nested"`) — nested object structure mirroring the token path tree. Multi-mode tokens emit as mode-keyed sub-objects. Alphabetical key ordering at every level.
- **Style Dictionary v3 formatter** (`format: "style-dictionary-v3"`) — SD v3 bare-key source format (`{value, type, comment}` instead of DTCG's `{$value, $type, $description}`). Back-compat for existing SD users (cbds-components, blocks, czi-edu, eddie-design-system). Maps DTCG type names to SD's conventions (dimension → size/spacing, fontFamily → string, etc.).
- **Tokens Studio formatter** (`format: "tokens-studio"`) — Tokens Studio for Figma's multi-file layout. Emits per-set token files (e.g. `primitives.json`, `theme/light.json`, `theme/dark.json`) plus `$metadata.json` (token-set order) and `$themes.json` (one theme entry per mode with Figma collection/mode bindings preserved). Enables round-trip with users of the Tokens Studio Figma plugin (notably Altitude).
- **22 new Jest tests** under `tests/tokens-formatters.test.ts` covering each formatter against primitive tokens, multi-mode tokens, local aliases (resolve), cross-library aliases (skip with traceable marker), and the dispatcher's smoke-test that confirms no `TokenFormatNotImplementedError` for any newly-shipped format. Full suite: 1151 passing (was 1129 in v1.27.1).

### Changed

- **AI-facing tool description** for `figma_export_tokens` now lists all 10 fully-implemented output formats with one-sentence descriptions. Previous "DTCG is the only format fully implemented" language is gone — that claim was already inaccurate at v1.27.0 when CSS variables shipped, and is now wildly out of date.
- **`docs/tools.md` Output formats table** — every previously-`⏳ Planned` row now shows `✅ Shipped`. Format-specific notes added (Tailwind v4 namespace mapping, SCSS multi-mode map, TS module derived types, Tokens Studio multi-file layout).
- **`scripts/release.sh`** — extended `MCP_VERSION` stamp updates to cover this release. Cloud Mode tool count regex unchanged (still missed bare `**93**` table cells, fixed manually as part of Phase 3.5 audit).
- **Stale `93 tools` references** in `README.md`, `docs/setup.md`, `docs/mode-comparison.md`, and `docs/introduction.md` table cells (the release script's regex doesn't catch `| **93** |` patterns) — swept manually as part of Phase 3.5 Block D.
- **`docs/index.mdx` `<Note>` banner and README banner** — refreshed with the v1.28.0 headline. Anchor links point to `CHANGELOG.md#1280---2026-05-18`.
- Plugin `PLUGIN_VERSION` bumped to `1.28.0`. **Re-importing the plugin manifest is _optional_** — the wire protocol is unchanged from v1.27.x.

### Deferred to a future release

These items remained out of scope for this release but are tracked in the roadmap:

- **Parsers** for non-DTCG input formats (Tokens Studio, CSS vars, Tailwind v4, Tailwind v3 config, SCSS, Style Dictionary v3, JSON flat/nested). `figma_import_tokens` still accepts DTCG only; convert other formats to DTCG via `figma_export_tokens` first.
- **`toCreate` apply orchestration** — diff plan returned but variable-creation mutations not yet wired. Use `figma_setup_design_tokens` / `figma_batch_create_variables` manually for now.
- **`toDelete` apply** for the `replace` strategy — destructive, needs careful UX.
- **Alias-target updates in the apply phase** — code-side `{color.primary}` references skip the update with a warning; needs target-ID resolution.
- **Cross-library variable resolution** — `{__library:VariableID:...}` references currently emit skip-comments. Needs a new plugin bridge command (`GET_VARIABLES_BY_ID`).



## [1.27.1] - 2026-05-16

Documentation patch. No code behavior changes. Catches the stale-content surface that the v1.27.0 release missed — the README's front-page banner still announced v1.23.0 (the previous user-visible release notes), and several tool descriptions / error messages / internal comments still said "Phase 1 ships with DTCG only" even though CSS variables formatter and the apply phase shipped during the v1.27.0 development cycle.

### Changed

- **README.md front-page banner** — was still announcing v1.23.0's "Version History & Time-Series Awareness" callout. Now shows the v1.27.0 token sync headline. The four releases between (v1.24–v1.27) had each shipped without updating the banner; this release sweeps every stale prose claim across README, docs, and source comments.
- **"What is this?" capability list** in README — added bidirectional token sync (the v1.27.0 headline), version history & time-series awareness, Slides presentations, and cross-MCP identity disambiguation.
- **Roadmap** — updated to v1.27.0 status, added entries for v1.27.0 / v1.26.0 / v1.25.0 / v1.24.0, trimmed pre-v1.7 entries to keep the list scannable.
- **AI-facing tool descriptions** for `figma_export_tokens` and `figma_import_tokens` — replaced "Phase 1 ships with DTCG only" with the current accurate scope: DTCG + CSS variables fully implemented, apply phase pushes value updates end-to-end with partial-success semantics, what's still deferred.
- **User-facing error messages** in the format stub classes — now correctly state that DTCG (parser + formatter) AND CSS variables (formatter only) are the fully-implemented paths.
- **Internal comments** in `src/core/tokens-tools.ts` and `src/core/tokens/transforms/` — softened "Phase 1 stub" / "Phase 2.5 will resolve" language to current-state descriptions.
- **Tool count consistency** — residual "93 tools" Cloud Mode references in `docs/mode-comparison.md` / `docs/setup.md` / `docs/tools.md` that the v1.27.0 release script's regex didn't catch are now 95.

### Fixed

- Shell-escape bug in EXPORT_TOOL_DESCRIPTION introduced during the audit pass: unescaped backticks inside the template literal (for `:root`, `.dark` selector examples) caused a TypeScript compile error. Backticks escaped.

## [1.27.0] - 2026-05-16

Bidirectional design token sync. Two new MCP tools replace Style Dictionary and Tokens Studio's export pipeline for popular styling methods. Designers can now ask their AI to push a hex value edit back to Figma — the diff-aware import produces exactly one Figma API call for that one variable, not a full collection rewrite.

The full pipeline is operational end-to-end: **Figma variables → DTCG JSON + CSS custom properties → edit hex → push to Figma**. Verified against two real design systems with different architectures (CollegeTown's 713-token TailwindCSS-derived setup with multi-mode tokens, and Altitude's 280-token 3-tier + brand-layer architecture). Both round-trip cleanly with `0 toCreate / 0 toUpdate / 0 toDelete` after export.

**Existing users (Local and Cloud Mode) are not impacted by these additions.** No existing tool changed name, schema, or behavior. No new required env vars, dependencies, or plugin protocol changes. Plugin re-import is **not required** — the wire protocol is unchanged.

### Added

- **`figma_export_tokens`** (Local + Cloud Mode) — Pull every variable across every collection and mode, normalize to canonical DTCG JSON (W3C Design Tokens Community Group spec), and fan out to one or more output formats. Phase 1 ships fully working DTCG canonical output + CSS custom properties (Tailwind v4 `@theme`, SCSS, TypeScript modules, etc. are scaffolded — DTCG canonical is the only format whose serializer is implemented; CSS variables is the second). Multi-mode tokens encoded via per-mode files with the file's mode name stamped in `$extensions["figma-console-mcp"].fileMode` for round-trip recovery. Cross-library aliases (variables pointing at published-library targets the local Plugin API doesn't return) preserve the original Figma variable ID in `{__library:VariableID:...}` references — CSS formatters emit a traceable comment instead of broken `var()` references.
- **`figma_import_tokens`** (Local + Cloud Mode) — Parse any supported source format, diff against current Figma state via ID-first / path-second / value-fingerprint match, and apply only the deltas via the Plugin API. Default `merge` strategy preserves Figma-only and code-only tokens. `dry-run` (the default for the first call after detecting changes) returns a structured diff plan without mutating Figma. Real apply phase wired through `connector.executeCodeViaUI` → `figma.variables.setValueForMode` — verified working against CollegeTown's 3-mode `base/primary` and Altitude's 4-brand `theme/color/background/primary-default`. Partial-success semantics: per-variable errors are surfaced in `applyResult.errors[]` without failing the batch.
- **`tokens.config.json`** schema — JSON Schema-validated, autodiscovered by walking up from the cwd (same convention as `tsconfig.json`). Drives both tools so subsequent calls are zero-arg. Honors `source.dir`/`source.canonical`, `generated.dir`/`generated.formats[]`, `modes.map`, `conflictResolution`, and `sync` behavior flags.
- **DTCG `$extensions["figma-console-mcp"]`** vendor metadata block on every exported token: `variableId`, `collectionId`, `lastSyncedValue` (per-mode snapshot for two-sided conflict detection), `lastSyncedAt`. Set-level: `originalName` (so slugified JSON keys round-trip to the original Figma collection name). Document-level: `figmaFileKey`, `exportedAt`, `mcpVersion`.
- **CSS variables formatter** with mode-aware selectors: `Light` / `Default` → `:root`, `Dark` → `.dark` (matches Tailwind's `darkMode: 'class'` convention), other modes → `[data-theme="<slug>"]`. Composite typography expands into multiple primitive vars. Shadow composites render as standard CSS `box-shadow` strings.
- **Order-independent diff comparison** in the import tool. Tokens that have the same mode values but different key insertion order (Figma returns collection-defined order, parsed JSON returns alphabetical) no longer surface as false-positive `toUpdate` entries.
- **Cloud Mode safety guard.** The tools are registered identically in both Local and Cloud Mode entry points but detect their runtime environment via an `isRemoteMode` flag passed at registration. In Cloud Mode (Cloudflare Workers, no local filesystem), `configPath` autodiscovery, `outputPath` disk writes, and config-source file reads throw a structured `[figma-console-mcp]` error pointing the user at the inline-payload workaround — instead of cryptic `ENOENT`/"not implemented" errors. Inline-mode export and import both work in Cloud Mode because the apply phase routes through `executeCodeViaUI` (transport-agnostic).
- **29 new Jest tests** under `tests/tokens.test.ts` covering: DTCG round-trip (single-mode, multi-mode, alias references, `$extensions` metadata, `splitByMode` recovery, deterministic key ordering, set-name slug round-trip), alias resolver (parse, resolve, cycle detection, unresolvable references), config loader (missing, valid, autodiscover, invalid JSON, schema validation), Figma converter (color, alias chains, collection/mode filtering, group `$type` inheritance), CSS variables formatter (primitives, aliases, dark mode convention, prefix, cross-library skip, multi-word font quoting, path slugification), Cloud Mode registration. Full suite: 1129 passing (was 1100).

### Changed

- **`scripts/release.sh`** extended to bump `MCP_VERSION` in `src/core/tokens-tools.ts` alongside the existing version stamps in `src/index.ts`, `figma-desktop-bridge/code.js`, and `docs/mint.json`. The auto-detected Cloud tool count now correctly includes the two new registrars (95 instead of 93).
- **`/health` response** now reports v1.27.0.
- **Plugin `PLUGIN_VERSION`** bumped to `1.27.0`. **Re-importing the plugin manifest is _optional_** — the wire protocol is unchanged from v1.26.0. Re-import only if you want the cosmetic plugin-version reporting in `figma_get_status` / `figma_diagnose` to read `1.27.0` instead of `1.26.0`.

### Deferred to Phase 2

- Remaining output formatters: `tokens-studio`, `tailwind-v4`, `tailwind-v3`, `scss`, `less`, `ts-module`, `json-flat`, `json-nested`, `style-dictionary-v3`. Each scaffolded — the dispatcher routes to the right module — but the serializers throw `TokenFormatNotImplementedError` with a clear message directing users to DTCG.
- Remaining input parsers: same list as above plus `tailwind-v3-config`. Auto-detection of payload format works end-to-end for DTCG; non-DTCG formats throw with a clear "convert to DTCG first" message.
- `toCreate` apply phase: diff plan returned but variable-creation orchestration not yet wired (`figma_setup_design_tokens` and `figma_batch_create_variables` remain the manual path for new variables).
- `toDelete` apply phase: Figma-only tokens preserved by default under `merge`. `replace` strategy + delete-apply ships in a future minor version.
- Alias updates in the apply phase: code-side `{color.primary}` references skip the update with a warning explaining the workaround. The Phase 2.5 fix needs `VARIABLE_ALIAS` target-ID resolution.
- Cross-library variable resolution: pulling values for `{__library:VariableID:...}` references via the plugin's `figma.variables.getVariableByIdAsync` (a new bridge command), so cross-library aliases render as actual `var(--target-token)` references instead of skip-comments.


## [1.26.0] - 2026-05-16

Internal cleanup and clarity release. No new tools, no removed tools, no breaking argument-shape changes. Three things are different for users running multiple Figma-related MCPs side by side and one is different for anyone who'd set up the old CDP debug path.

The headline change is that Local Mode no longer carries the Chrome DevTools Protocol / Puppeteer transport at all — the WebSocket Desktop Bridge plugin is the only Local path. Cloud Mode still uses Cloudflare's Browser Rendering API for `figma_navigate` / `figma_get_console_logs` / `figma_take_screenshot`; that path is unchanged.

The second change is that every tool response now carries an `_mcp: "figma-console-mcp"` field, and every error message is prefixed `[figma-console-mcp]`. This came from a real user case where a misleading "API token expired" message from Figma's official MCP was confused for an error from this server. The identity wrap makes the source of each response unambiguous in any agent transcript that mixes multiple MCPs.

The third change is a new tool, `figma_diagnose` — a designer-readable health check that reports mode, bridge state, PAT presence (without leaking the token), and disambiguation notes when other Figma MCPs are mounted alongside. Use it as the first call when a setup looks broken.

### Added

- **`figma_diagnose`** — single-call health check that returns structured status (mode, bridge connection, file context, transport, PAT state) plus designer-readable guidance. Registered in both Local and Cloud entry points (`src/core/diagnose-tool.ts`).
- **Plugin status pill** — the Desktop Bridge plugin UI now shows transport-specific state: `Local · ready`, `Cloud · ready`, or `Local + Cloud · ready`, instead of the previous generic `MCP ready`. Falls back to `MCP` when no connection is active. Updated in `figma-desktop-bridge/ui.html`.
- **MCP identity wrap** — every tool response carries a top-level `_mcp: "figma-console-mcp"` field; every thrown error is prefixed `[figma-console-mcp]`. Idempotent: re-tagging skips already-tagged payloads, preserves `isError`, leaves non-JSON content untouched (`src/core/identity.ts`).

### Changed

- **Local Mode is now WebSocket-only.** The `FigmaDesktopConnector` / Puppeteer / Chrome DevTools Protocol path has been removed entirely from Local Mode. All 101 Local Mode tools route through the WebSocket Desktop Bridge plugin on ports 9223–9232.
- **`puppeteer-core` and `chrome-remote-interface`** dropped from `dependencies`. Cloud Mode continues to use `@cloudflare/puppeteer` for its Browser Rendering path; that's a separate dependency and is unchanged.
- **30 write tools deduplicated** — the 30 inline write-tool registrations that were duplicated between `src/local.ts` and `src/core/write-tools.ts` are now defined in `write-tools.ts` only and consumed by both entry points via `registerWriteTools()`. Tool names, argument shapes, and return shapes are unchanged.
- **`transport` field in console-tool responses** is now always `"websocket"` in Local Mode (was `"cdp" | "websocket"`). Cloud Mode continues to report `"cdp"` for its Browser Rendering path.
- **`figma_navigate` description** rewritten to match current behavior. In Local Mode it switches the active file target among files that already have the Desktop Bridge plugin running; it does **not** launch a browser. In Cloud/Remote Mode it navigates the Cloudflare-hosted headless browser. Tool name and argument shape are unchanged.
- **REST auth error messages** rephrased to show only the relevant remediation path. Local-mode errors no longer mention OAuth / pairing codes; Cloud-mode errors no longer mention `FIGMA_ACCESS_TOKEN`.
- **`variablesCache` invalidation** — the cache now clears on plugin disconnect; previously a stale cache could survive a reconnect and shadow live data. Document-change events with no variable/style payload no longer blanket-clear the cache.
- **Bootloader scaffolding removed.** `BOOT_LOAD_UI`, `BOOT_FALLBACK`, `GET_PLUGIN_UI`, and the `/plugin/ui` HTTP endpoint were dead code (never functioned at runtime) and have been deleted. The plugin loads `ui.html` directly from disk at plugin-open time.
- **Documentation scrub** — every stale tool-count claim across `README.md`, `docs/`, `mint.json`, and `SECURITY.md` has been reconciled to the actual current counts (Local 101 / Cloud 93 / Remote 9). The release script's `auto_count_cloud` was extended to cover the four registrar files added since the script was written (`deep-component-tools.ts`, `version-tools.ts`, `accessibility-tools.ts`, `diagnose-tool.ts`), so future releases auto-detect correctly.
- Plugin `PLUGIN_VERSION` bumped to `1.26.0`. **Re-importing the plugin manifest is _optional_ in this release.** The v1.25.0 plugin remains wire-compatible with the v1.26.0 server — every tool, every command, and every protocol message still works. Re-import only if you want the cosmetic updates (new transport-aware status pill: `Local · ready` / `Cloud · ready` / `Local + Cloud · ready`, accurate `pluginVersion` in `figma_get_status` / `figma_diagnose` output). Required re-imports will continue to be called out explicitly when they apply, as they were in v1.22.4 (Plugin API method additions) and v1.10.0 (multi-port scanning).

### Removed

- **`FIGMA_DEBUG_HOST` / `FIGMA_DEBUG_PORT`** environment variables are no longer read. They only ever fed the CDP path; anyone who set them in their MCP client config will see them silently ignored. No migration is needed — the plugin auto-discovers the WebSocket server on ports 9223–9232.
- **`LocalModeConfig.debugHost` / `debugPort`** removed from `src/core/config.ts`.
- **`useCDP` flag** and `transport: "cdp"` literal removed from Local Mode source. Cloud Mode is unaffected.
- **`launch-figma-debug.sh` / `launch-figma-debug.ps1`** scripts deleted. They launched Figma with `--remote-debugging-port=9222` to expose CDP — a transport that no longer exists in Local Mode.
- **`/test-browser` HTTP endpoint** removed from the Cloudflare entry point. No docs referenced it.
- **`figma_get_variables` `parseFromConsole: true`** path removed. The cache → plugin → REST → styles resolution chain handles every case the old console-snippet workflow served; callers who passed `parseFromConsole: true` will now see an identified error.

### Fixed

- **Race condition in WebSocket grace-period timer** that could keep the Node process alive past `stop()`. Timer is now tracked and cleared in `stop()` and on new connections.
- **Plugin status pill** correctly reads `activeConnections` via the global getter rather than the IIFE-scoped variable that wasn't reachable at render time.
- **Cloud-only build** (`npm run build:local`) now succeeds without the pre-existing CDP-related TypeScript errors. The remaining pre-existing errors in `src/apps/*/ui/mcp-app.ts` (DOM types) are unchanged.


## [1.25.0] - 2026-05-13

Description and Dev Mode annotation changes are now first-class citizens in `figma_diff_versions`. v1.23.0 introduced version diffs but Figma's REST API never returns COMPONENT_SET descriptions or annotations in version snapshots — meaning every description edit and every annotation edit was silently invisible to the diff engine. For design-system teams who rely on descriptions and annotations to communicate intent, this was the most important category of change being missed.

This release closes the gap by capturing those edits via the Desktop Bridge plugin's `documentchange` listener, forwarding them over WebSocket into a per-file ring buffer on the MCP server, and merging them into the diff response by correlating the buffer's timestamps with the version time window. When the plugin is connected during an edit, descriptions and annotations now appear under `scoped_nodes[].metadata_changes[]` (when the changed node matches a `component_ids` scope) or `unscoped_metadata_changes[]` (when it doesn't). Both views carry a `source: "plugin_buffer"` marker so callers can distinguish REST-driven from plugin-captured changes.

The honesty principle from v1.24.0 still holds: `scope_coverage.metadata_buffer` reports whether the buffer is `available` at all and how many entries fell inside the time window. When the plugin wasn't connected during an edit, the buffer simply won't have those events — `notes[]` warns about this explicitly so the AI knows what it might be missing.

### Added

- **`scoped_nodes[].metadata_changes[]`** — description and annotation edits captured by the plugin, surfaced per scoped component. Each entry has `field` (`"description" | "annotations"`), `new_value`, `timestamp` (Unix ms), and `source: "plugin_buffer"`. Buffer matches contribute to the node's `change_count`, so summary stats stay consistent.
- **`unscoped_metadata_changes[]`** — same shape, for events whose `node_id` didn't match any requested `component_ids`. Prevents the buffer from silently dropping captured events when the caller's scope is narrow.
- **`scope_coverage.metadata_buffer`** — structured status object: `{ available, entries_in_window, entries_matched_to_scoped_nodes, entries_outside_scope }`. AI clients can branch on `available: false` to know they're in REST-only mode.
- **Plugin-side `METADATA_CHANGE` event** in `figma-desktop-bridge/code.js` — `figma.on('documentchange')` detects `PROPERTY_CHANGE` events touching `description`, `descriptionMarkdown`, or `annotations`, captures the new value (with annotations serialized to JSON-safe form), and posts to the UI. Forwarded over WebSocket by `ui.html`.
- **Server-side metadata buffer** in `src/core/websocket-server.ts` — new `MetadataChangeEntry` interface, per-`ClientConnection` ring buffer (size matches `documentChangeBufferSize`), `METADATA_CHANGE` message handler, and `getMetadataChanges({ fileKey, since, until, nodeIds })` reader API. Emits a `metadataChange` event for downstream subscribers.
- **6 new jest tests** under `metadata buffer (v1.25.0)` in `tests/version-tools.test.ts` — assertions for: available-false fallback when no getter wired, available-true empty-window case, scoped-match attachment, unscoped surfacing, time-window filtering, and propagation through `figma_generate_changelog`. Total suite: 1101 passing across 36 suites (up from 1095).

### Changed

- `scope_coverage.tracks[]` now lists "component descriptions via plugin session buffer" and "Dev Mode annotations via plugin session buffer" when the buffer is available; `does_not_track[]` correspondingly drops "comments, annotations" from its previous entry and adds either "description/annotation edits made while the Desktop Bridge plugin was disconnected" (buffer wired) or the full REST-omission caveats (buffer not wired).
- `scope_coverage.complementary_tools[]` adds `figma_get_component` for live description/annotation state on a single node.
- `figma_diff_versions` tool description rewritten to mention metadata buffer capability up front, so AI clients know to expect description and annotation visibility.
- `notes[]` in every diff response now includes a metadata-buffer status line — either "tracked when plugin was connected" + caveat, "buffer empty in this window," or "not tracked (no buffer wired)."
- Plugin `PLUGIN_VERSION` bumped to `1.25.0`. **Re-import the plugin manifest in Figma to pick up the new code.js / ui.html.**

### Fixed

- The silent description/annotation blind spot in `figma_diff_versions`. Empirical verification (this release's commit) confirmed Figma's REST `/v1/files/:key/nodes?version=…` endpoint returns `description: ""` for COMPONENT_SET nodes at every version, regardless of what the Plugin API reports. The new plugin-buffer pipeline is the only practical way to surface these changes without waiting for the user to publish a library.


## [1.24.0] - 2026-05-13

Honest scope coverage on version diffs. v1.23.0 already flagged variable VALUE history as a known blind spot in `notes[]`, but two other categories of change were silently invisible: **instances of components placed on the canvas** (documentation examples, hero frames, mockups) and **raw layout/visual properties** that aren't bound to variables (`layoutSizingHorizontal`, unbound paddings, `cornerRadius`, etc.). When the diff returned `change_count: 0` on a scoped node, an AI client had no way to know whether that meant "nothing changed" or "something changed in a category I don't see." That silent failure mode burned an entire investigation in our own demo. This release makes the limits loud — every response now carries always-on coverage warnings and a structured `scope_coverage` object.

### Added

- Always-on `notes[]` warnings in `figma_diff_versions`, `figma_get_changes_since_version`, and `figma_generate_changelog` responses:
  - "**Raw layout/visual properties are NOT tracked**" — fires on every response. Calls out `layoutSizingHorizontal/Vertical` (hug vs. fill), `primaryAxisSizingMode`/`counterAxisSizingMode`, raw paddings/widths/`cornerRadius` when not bound, and unbound fills/strokes/effects.
  - "**Component-scoped diff covers the canonical components only. INSTANCES of these components placed elsewhere on the canvas are NOT diffed**" — fires whenever `component_ids` are passed (explicitly or via selection fallback). Names `figma_get_design_changes` as the complementary forensic tool.
- New `scope_coverage` object in every diff response — machine-readable summary of what the diff DID and DID NOT examine:
  - `page_structure_diffed`, `component_ids_diffed`, `max_depth`
  - `tracks[]` — the 5 change categories surfaced (page structure, children, property defs, name/description, variable bindings)
  - `does_not_track[]` — the 6 known blind spots (instances, raw layout, raw visual, variable values, style content, comments/annotations)
  - `complementary_tools[]` — `figma_get_design_changes`, `figma_get_variables`, `figma_get_styles` mapped to the blind spots they cover
- Tool descriptions for `figma_diff_versions` updated with an `IMPORTANT:` callout pointing to `scope_coverage` and `notes[]` so AI clients see the limits at tool-selection time, not just in the response.

### Changed

- `figma_diff_versions` description rewritten to be explicit about what's tracked (structural + binding deltas) vs. what isn't, replacing the previous single-line variable-history caveat.

### Fixed

- Silent blind spot: a component-scoped diff that returned `change_count: 0` while a real edit existed on an instance of that component or on a raw layout property used to look identical to "no changes anywhere." It now always tells you what wasn't checked, in both prose (`notes[]`) and structured form (`scope_coverage`).


## [1.23.0] - 2026-05-09

Time-series awareness for design files. Six new tools that turn a Figma file from a static snapshot into a queryable history — list versions, snapshot any past version, diff two versions for added/removed/modified components and binding deltas, generate human-readable markdown changelogs, and trace exactly when (and by whom) a specific component property or variant was introduced via a binary-search blame walker. All composable, all cache-aware (~log₂(N) probes for blame, repeat queries on the same range nearly free), all honest about Figma REST API limits in `notes[]` responses.

Cloud Mode also unblocked: re-added `file_comments:read`, `file_comments:write`, and `file_versions:read` to the OAuth scope set so cloud users can post comments and use the new version-history tools. Local PAT users add the `Versions (Read)` checkbox alongside their existing scopes.

### Added

- `figma_get_file_versions` — list a file's version history with author/label/timestamp metadata. Auto-paginates, defaults to labeled-only (skips auto-saves), configurable cap. Cursor-style pagination with response-provided `next_cursor`.
- `figma_get_file_at_version` — snapshot a file (or specific node IDs) as it existed at a past version. Thin wrapper over `getFile`/`getNodes` with the `version` param.
- `figma_diff_versions` — structured diff between any two versions. Always returns a cheap page-structure diff (~2 API calls, parallel). When `component_ids` are passed, additionally produces per-node diffs at depth=2: added/removed children (variants), name/description changes, `componentPropertyDefinitions` changes, and `boundVariables` deltas. Mode-aware (`summary` / `standard` / `detailed`). Falls back to current Figma selection when `component_ids` omitted.
- `figma_get_changes_since_version` — convenience wrapper for `figma_diff_versions` with `to_version="current"` (HEAD). Same selection fallback.
- `figma_generate_changelog` — markdown changelog generator. Wraps the diff with author enrichment via `figma_get_file_versions` lookback (one extra cheap API call). Returns BOTH a `markdown` string (paste into release notes / PRs / Storybook MDX) and the structured diff payload. Mode-aware verbosity. HEAD renders as "Current state" without false attribution.
- `figma_blame_node` — find the version that introduced a specific component property or variant. Walks history backward via binary search (~log₂(N) probes instead of N). Default `include_autosaves: true` because most autosaves carry the real human user; system 'Figma' user is flagged via `attribution_certainty: "system_attributed"`. Falls back to current Figma selection when `node_id` omitted. Honest about the monotonic-existence assumption in `notes[]`.
- LRU snapshot cache (in-memory, 50 entries default) for past-version fetches. Past versions are immutable, so cached snapshots never go stale within a process. HEAD is intentionally never cached. Repeat blame/diff queries on the same range are nearly free.
- Cloud-mode OAuth scopes: `file_comments:read`, `file_comments:write`, `file_versions:read` re-added so cloud users can post comments AND use the new version-history tools.

### Changed

- Property-comparison helpers (`figmaRGBAToHex`, `normalizeColor`, `numericClose`) extracted from `design-code-tools.ts` into a shared `src/core/diff/property-compare.ts` module so the diff engine and parity checker can share without circular deps. Re-exported from the original location for back-compat.
- `summary.api_calls_made` on diff/changelog responses now reflects actual live calls (zero on a fully-cached repeat). New `cache_hits` field exposes how many fetches were served from cache.
- Tool descriptions for blame/diff/changelog clarify that they fall back to the current Figma selection when scope is omitted.

### Fixed

- Versions list pagination cursor direction (`figma_get_file_versions`). The Figma REST API uses `?after=ID` (not `?before=`) to walk into older history; the inverted cursor was returning the same labeled version repeatedly. Empirically verified against a 1000+ version file.
- `next_cursor` on `figma_get_file_versions` now reflects the LAST DISPLAYED item, not the last received from the API. Previous behavior would silently skip 40 versions if a caller paged forward with `max_versions=10` (since each page fetches 50 from Figma).
- Changelog markdown formatter no longer emits double blank lines between component change-count subtitle and the first sub-section when no intermediate bullets are present.


## [1.22.4] - 2026-04-28

Critical patch release. Restores compatibility with Gemini CLI / OpenCode / Codex CLI clients that broke in v1.21+, fixes silent variable-fetch failures via the Desktop Bridge, and addresses the plugin-version cache-staleness pattern that caused "Unknown method" errors after upgrades.

### Fixed
- **Schema regression broke Gemini CLI / OpenCode / Codex CLI** — `figma_check_design_parity` used `z.tuple([z.number(), z.number()])` for `codeSpec.accessibility.renderedSize`, which `zod-to-json-schema` emits as `items: [{type:'number'},{type:'number'}]`. Gemini's stricter Function Calling validator rejects this with `"is not of type 'object', 'boolean'"`, crashing the entire CLI. Replaced with `z.array(z.number()).min(2).max(2)` — same runtime validation, Gemini-safe schema (`items: {type:'number'}` plus `minItems`/`maxItems`). Added a regression test that sweeps every tool registered by `registerDesignCodeTools` and fails CI if any schema reintroduces the tuple shape. Closes #64, #66.
- **`figma_get_variables({refreshCache: true})` silently returned no variables via Desktop Bridge** — the plugin's `code.js` already wraps every `EXECUTE_CODE` payload in `(async function() { <code> })()`. The connectors at `src/core/websocket-connector.ts` and `src/core/cloud-websocket-connector.ts` were also wrapping the script body in an inner `(async () => { ... })()` IIFE; the inner `return` returned from the inner function but the outer async returned `undefined`, so the variables were silently dropped, the success guard at `figma-tools.ts:1926` failed, and the call fell through to the REST API fallback (which 403s on Pro/Org plans) — ending in "All methods failed." Both connectors now use a bare `try/catch` with top-level `return`. `figma-tools.ts` unwraps the `EXECUTE_CODE` response envelope so both transport paths produce a uniform shape downstream. Verified end-to-end: a ~700-variable file now returns the full token set instead of failing. Closes #68.
- **Plugin version drift caused "Unknown method" errors after upgrades** — `figma-desktop-bridge/code.js` had `var PLUGIN_VERSION = '1.14.0'` hardcoded while the npm package shipped 1.22.3. Figma Desktop appears to use the plugin version string as a cache key; without bumping it, Figma kept serving cached pre-update plugin code, so methods added in newer versions (`DEEP_GET_COMPONENT` from v1.19.0, `ANALYZE_COMPONENT_SET`, etc.) hit a `methodMap` miss and failed with `"Unknown method: DEEP_GET_COMPONENT"` even after users re-imported the manifest. Bumped `PLUGIN_VERSION` to match `package.json`, added step 3b to `scripts/release.sh` to keep them in sync on every release, and added a regression test that asserts the two values stay equal. Closes #62.

### Notes for users still hitting "Unknown method" after upgrading
If `figma_get_component_for_development_deep` or `figma_analyze_component_set` still fails after installing v1.22.4, fully delete the plugin from Figma (Plugins → Manage Plugins → trash icon) and re-import the manifest. Re-importing alone does not always invalidate Figma's content cache.


## [1.22.3] - 2026-04-07

### Added
- **`wcag-disabled-no-context`** rule — flags disabled variants that have no tooltip, helper text, or annotation explaining why the element is disabled. Based on accessibility consultant Isabella Minzly's guidance: use `aria-disabled` (not HTML `disabled`) to keep elements focusable for screen readers, and add a tooltip so all users understand the disabled reason.
- **`token-misuse`** rule — flags semantic token misuse: `bg/*` variables used as text fills, or `text/*` variables used as background fills. Catches misbound tokens that may or may not produce contrast failures.
- **WCAG conformance level tagging** — every finding now carries a `wcagLevel` field (`a`, `aa`, or `best-practice`). Teams targeting AA can filter out best-practice findings that don't represent legal requirements.

### Fixed
- **`wcag-focus-indicator` severity: warning → critical** — WCAG 2.4.7 (Focus Visible) is Level AA. Missing focus indicators are a blocker for keyboard users. Reviewed by Isabella Minzly.
- **`wcag-line-height` and `wcag-paragraph-spacing` severity: warning → info** — WCAG 1.4.12 (Text Spacing) requires supporting user-overridden spacing, not requiring specific default values. Flagging every heading with 1.33x line-height was a misinterpretation that created unnecessary noise.
- **`wcag-text-size` reclassified as best-practice** — WCAG 1.4.4 is about supporting 200% text-only zoom (use rem units), not about minimum pixel sizes. The 12px check remains as a readability best practice.
- **13 rule descriptions corrected** based on Isabella Minzly's accessibility review spreadsheet, including proper large text thresholds, 1.4.12 user-override clarification, 320px minimum width for reflow, and decorative image guidance.


## [1.22.0] - 2026-04-04

Comprehensive accessibility scanning — full-spectrum WCAG coverage across design and code without maintaining a rule database. Design-side checks are bounded by Figma's API surface (~15 rules); code-side checks delegate to axe-core (104 rules from Deque).

### Added
- **9 new WCAG lint rules** in `figma_lint_design` — non-text contrast (1.4.11), color-only differentiation (1.4.1), focus indicators (2.4.7), letter/paragraph spacing (1.4.12), image alt text (1.1.1), heading hierarchy (1.3.1), reflow/responsive (1.4.10), reading order (1.3.2). Expands from 4 to 13 WCAG checks.
- **`figma_audit_component_accessibility`** — deep accessibility scorecard for component sets with 6 audit categories: state coverage, focus indicator quality, non-color differentiation, target size consistency, annotation completeness, and color-blind simulation (protanopia/deuteranopia/tritanopia via Brettel/Vienot matrices). Returns weighted 0-100 score with prioritized recommendations.
- **`figma_scan_code_accessibility`** — server-side HTML scanning via axe-core 4.11.2 + JSDOM. Runs ~50 structural/semantic checks (ARIA, labels, alt text, headings, landmarks, tabindex, duplicate IDs). Visual rules disabled (handled by design-side lint). No Figma connection required.
- **`mapToCodeSpec` parameter** on `figma_scan_code_accessibility` — auto-generates a `codeSpec.accessibility` object from HTML + scan results, ready to pass directly into `figma_check_design_parity` for automated design-to-code accessibility parity checking.
- **7 new design-to-code parity checks** in `figma_check_design_parity` — focus indicator parity (design variant ↔ :focus-visible), disabled state parity, error state parity, required field parity, semantic element matching (button→`<button>`), target size parity, keyboard interaction documentation.
- **`CodeSpec.accessibility` fields** — `semanticElement`, `supportsDisabled`, `supportsError`, `renderedSize` for richer parity comparison.
- **`axe-core`** and **`jsdom`** added as dependencies for code-side accessibility scanning.

### Changed
- `figma_lint_design` WCAG rule group expanded from 4 to 13 rules. Existing rules unchanged — fully backward compatible.
- `figma_check_design_parity` accessibility comparison expanded from 2 to 9 checks. Existing CodeSpec fields remain optional.

### Fixed
- **Closed-world assumption in CodeSpec mapper** — `supportsDisabled` and `supportsError` now report `undefined` (unknown) instead of `false` when scanning a single HTML state snapshot. Prevents false positives when the scanned HTML is in default state but the component supports error/disabled states dynamically.


## [1.22.1] - 2026-04-06

### Fixed
- **Component audit false positives on presentational components** — The audit tool was applying interactive-component expectations (hover, focus, disabled states) to all components. An Alert component scored 53/100 when it actually had excellent coverage of its real variant axes (5/5 types, 2/2 styles). Components are now classified as `interactive` (button, input, checkbox, toggle) or `presentational` (alert, badge, card, avatar, tooltip, progress) based on name and variant axis analysis. Presentational components are scored on variant axis completeness instead of interaction state coverage.
- **Target size false positives on presentational components** — WCAG 2.5.8 defines minimum target size for interactive elements. Badges (16px), avatars (16x16), and other non-tap-target components were incorrectly flagged. Target size checks now only apply to interactive components; presentational components get `notApplicable` (scored 100%).
- **Focus indicator false positives on presentational components** — Focus indicators are not expected on presentational components like alerts and badges. Now marked `notApplicable` instead of "missing".


## [1.21.1] - 2026-04-01

### Fixed
- **Security: remove token metadata from production logs** — Removed `tokenPreview` (first 10 characters of access token), `tokenLength`, and `hasToken` fields from `logger.info` calls in `figma-api.ts`, `local.ts`, and `index.ts`. Development-time debugging that was never cleaned up. Reported by Samuel Klein, CISSP.


## [1.21.0] - 2026-04-01

Connection health protocol — agents no longer need custom health-check logic to detect and recover from bridge disconnections. Inspired by a connection resilience protocol shared by [Kaelig Deloumeau-Prigent](https://www.linkedin.com/in/kaelig/).

### Added
- **WebSocket heartbeat** — 30s ping/pong keepalive detects dead connections within ~60s instead of waiting for OS TCP keepalive (30-120s). Browser WebSocket auto-responds per RFC 6455 — no plugin changes needed.
- **`failureLayer`** on `figma_get_status` — Machine-readable `1 | 2 | null` field distinguishing Layer 1 (MCP server) from Layer 2 (plugin bridge) failures. Agents can programmatically route recovery without parsing error strings.
- **`probe` param** on `figma_get_status` — Optional active roundtrip verification (`probe: true`) sends a real command to the plugin and returns `probeResult: { success, latencyMs, error? }`. Replaces the need for canary calls.
- **`recoverySteps[]`** on `figma_get_status` — Structured, actionable recovery instructions for each failure layer. Agents can execute or display these directly.
- **`connectionError`** on bridge tool failures — Structured `{ layer, type, canRetry, recoverySteps }` object added to `figma_execute`, `figma_reconnect`, and bridge-dependent tool error responses. Backward compatible — existing `error`, `message`, `hint` fields unchanged.
- **`lastPongAt`** in status response — Heartbeat diagnostic timestamp exposed in `transport.websocket` for connection health monitoring.
- **`connectedClients`** on `/health` endpoint — Heartbeat-verified connected client count alongside raw `clients` count.

### Changed
- **`isClientConnected()`** now checks both socket `readyState` and heartbeat pong freshness (90s window), preventing phantom-connected state on silently dropped connections.

### Fixed
- **Plugin reconnect counter bug** — `wsReconnectAttempts` was a global counter shared across all ports, only reset during initial scan. Now resets on any successful reconnect, giving each disconnect the full retry budget.
- **Plugin permanent death after retry cap** — After 5 rapid reconnect attempts, the plugin stopped trying permanently. Now starts a 30s background retry interval, automatically reconnecting when the MCP server restarts without requiring the user to reopen the plugin.


## [1.20.1] - 2026-03-31

### Added
- **`figjam_create_section`** — New tool to create positioned, sized FigJam sections with fill color.

### Changed
- **`figjam_create_shape_with_text`** — Added `width`, `height`, `fillColor`, `strokeColor`, `fontSize`, `strokeDashPattern` parameters.
- **`figjam_create_connector`** — Added `startMagnet`, `endMagnet` parameters (AUTO, TOP, BOTTOM, LEFT, RIGHT) for directional connector routing.

### Fixed


## [1.20.0] - 2026-03-29

### Added
- **`figma_set_slide_background`** — New tool to set a slide's background color with a single call. Creates a 1920x1080 rectangle named "Background" or updates the existing one. Eliminates the need for manual rectangle creation + z-ordering via `figma_execute`.
- **`figma_get_text_styles`** — New tool to retrieve all local text styles with their IDs, font families, weights, sizes, and spacing. Works in any file type. Eliminates the need to discover text style IDs via `figma_execute`.
- **14 new slides tests** covering both new tools and enhanced `figma_add_text_to_slide` parameters (49 total slides tests).

### Changed
- **`figma_add_text_to_slide` enhanced** — 8 new optional parameters: `fontFamily`, `fontStyle`, `color`, `textAlign`, `width`, `lineHeight`, `letterSpacing`, `textCase`. Enables production-quality slide text creation without falling back to `figma_execute`. Font is loaded dynamically based on family/style parameters.

### Fixed


## [1.19.2] - 2026-03-27

### Added
- **171 new tests** across 8 core modules: config, snippet-injector, write-tools, console-monitor, design-system-manifest, figma-tools, figma-api, and figma-style-extractor. (Thanks to [@klgral](https://github.com/klgral).)
- **PAT scope documentation** — Token scopes table added to README.md, docs/setup.md, and docs/security.md with troubleshooting entries for common 403 errors. (Thanks to [@arevlo-flow](https://github.com/arevlo-flow).)

### Changed
- **AI-optimized screenshot defaults** — `figma_capture_screenshot` now defaults to PNG at 1x (was 2x) with automatic scale capping at 1568px (Claude's AI vision processing ceiling). Adds content-aware `formatAdvice` suggesting JPG for image-heavy content. 61–95% payload reduction, fully backwards compatible. (Thanks to [@klgral](https://github.com/klgral).)

### Fixed
- **Stale variables after writes** — `figma_get_variables` with `refreshCache: true` now fetches live data from the Plugin API instead of reading a stale UI snapshot. All 11 variable write operations now invalidate the cache on success. Fixed hardcoded `cached: true` flag. (Thanks to [@muloka](https://github.com/muloka) for the thorough diagnosis.)
- **ESM package root resolution** — `serverVersion` reported `"0.0.0"` in ESM runtime (`npx`) because `__dirname` is undefined. Now resolved via `import.meta.url` with a Jest CJS mock. Fixes Desktop Bridge plugin rejecting the server as "legacy." (Thanks to [@nick-inkeep](https://github.com/nick-inkeep). Closes #38, #39.)
- **Unhandled rejection crash in `withTimeout()`** — `promise.finally()` cleanup branch could cause an unhandled rejection that crashes the Node.js process. (Thanks to [@klgral](https://github.com/klgral).)


## [1.19.1] - 2026-03-27

### Fixed
- **Cloud Mode PAT authentication** — Figma Personal Access Tokens (`figd_*`) were rejected with `invalid_token` when used as Bearer tokens in Cloud Mode. The auth middleware on `/mcp` and `/sse` endpoints only validated tokens stored in the OAuth KV store, but PATs bypass OAuth entirely. Now PATs are detected by prefix and validated directly against Figma's API using the correct `X-Figma-Token` header. Affects Lovable, v0, Replit, and any MCP client using PAT-based Bearer auth with the cloud server. (Thanks to [Leesan Kwok](https://www.linkedin.com/in/leesankwok/) for reporting and diagnosing this issue.)


## [1.19.0] - 2026-03-25

### Added
- **High-fidelity design-to-code context** — Major enhancement to `figma_get_component_for_development`:
  - **Depth 2 → 4** across all design-to-code tools. Deeply nested components (data tables, nested menus, compound forms) now visible.
  - **18 new properties** in component output: `boundVariables` (design token bindings), `reactions` (prototype interactions), `layoutSizingHorizontal/Vertical` (CSS sizing), `minWidth/maxWidth/minHeight/maxHeight` (responsive constraints), `counterAxisSpacing`/`layoutWrap` (flex-wrap), `textAutoResize/textTruncation/textCase/textDecoration`, `componentPropertyReferences`, `styles` (shared style refs).
  - **Adaptive truncation** — responses >500KB auto-compress to prevent context overflow.
  - **Annotation enrichment** — fetches designer annotations via Desktop Bridge when connected.
- **`figma_get_component_for_development_deep`** — New MCP tool for unlimited-depth component extraction via Plugin API. Resolves `boundVariables` to actual token names (not just IDs), follows `mainComponent` references on INSTANCE nodes, extracts `reactions` and `annotations` at every tree level.
- **`figma_analyze_component_set`** — New MCP tool for variant state machine analysis. Maps Figma state variants to CSS pseudo-classes (hover→`:hover`, focus→`:focus-visible`, disabled→`:disabled`, error→`[aria-invalid]`). Produces cross-variant diffs showing only changed properties per state with resolved token names.
- **Codebase component scanning** — New `codebasePath` parameter on `figma_get_component_for_development`. Scans the target codebase for existing components, cross-references against Figma sub-component dependencies, marks each as IMPORT_EXISTING or BUILD_NEW. Prevents recreating existing components with inline markup. Model-agnostic — works for any AI client.
- **Composition dependency detection** — Component responses now include `compositionDependencies` listing every INSTANCE sub-component used, with explicit instructions to build sub-components as standalone before composing the parent.

### Changed
- **Enrichment service** — `hardcoded_values` detection and `variables_used` extraction now functional (previously stubbed). Token coverage calculates meaningful percentages.
- **`getComponentData()` helper** — depth parameter now configurable (default 4, was hardcoded 2).
- **`figma_check_design_parity`** — depth increased from 2 to 4.

### Fixed
- **componentProperties bloat** — Icon instances with 200KB+ instance swap catalogs now capped at 10KB summaries.
- **fillGeometry bloat** — SVG path data restricted to VECTOR/icon nodes only (was included on every frame).


## [1.18.0] - 2026-03-24

### Added
- **Design Annotations** — 3 new tools for reading, writing, and managing Figma design annotations via the Desktop Bridge plugin:
  - `figma_get_annotations` — Read annotations from nodes with optional child traversal and depth control. Returns plain text labels, markdown labels, pinned design properties, and annotation categories.
  - `figma_set_annotations` — Write or clear annotations on nodes. Supports plain text, rich markdown, pinned properties (fills, width, fontSize, etc.), annotation categories, and append mode. Pass an empty array to clear.
  - `figma_get_annotation_categories` — List available annotation categories in the current file.
- **Annotation enrichment** — `figma_get_component_for_development` now surfaces an annotation summary in its response. `figma_generate_component_doc` includes a "Design Annotations" section with full markdown rendering of designer-authored specs.

### Fixed
- **Annotation append mode** — When appending annotations, existing annotations are now correctly preserved. Figma auto-populates both `label` and `labelMarkdown` on read, but rejects writing both when they differ. The append logic now prefers `labelMarkdown` to avoid validation errors.


## [1.17.4] - 2026-03-24

### Fixed
- **Port exhaustion auto-recovery** — When all 10 WebSocket ports (9223–9232) are occupied by stale MCP server processes from old sessions, the server now automatically evicts the oldest instance to free a port. Previously, users had to manually kill processes. Safety guards: only triggers after both existing cleanup phases fail, won't evict instances younger than 2 minutes, never evicts its own PID, retries port binding exactly once.
- **PAT scope documentation** — Setup guide now specifies the three required Figma Personal Access Token scopes: File content (Read), Variables (Read), Comments (Read and write).


## [1.17.3] - 2026-03-22

### Fixed
- **Tool count accuracy** — Release script now correctly counts FigJam tools (`figjam_*`) and Slides tools in addition to `figma_*` tools. Previous releases reported 78+ tools; actual count is 84+ (75 figma + 9 figjam). Cloud mode updated from 52 to 76 tools.


## [1.17.2] - 2026-03-22

### Changed
- **Desktop Bridge priority for variable fetching** — When the Desktop Bridge plugin is connected, `figma_get_variables` now tries it FIRST instead of the REST API. Eliminates the 2-5 second 403 timeout penalty on non-Enterprise plans. REST API is preserved as a fallback for cloud mode or if the Desktop Bridge fails.


## [1.17.1] - 2026-03-22

### Added
- **Variable `codeSyntax` in Desktop Bridge** — Plugin now includes `codeSyntax` (CSS custom property mappings like `{ WEB: 'var(--color-primary)' }`) in all variable extraction paths. Previously only available via Enterprise REST API.

### Fixed
- **Variable alias resolution with summary/inventory verbosity** — `resolveAliases: true` now correctly returns resolved hex values at all verbosity levels. Previously, summary and inventory verbosity stripped `valuesByMode` before alias resolution ran, causing `resolvedValuesByMode` to always return empty objects.


## [1.17.0] - 2026-03-22

### Added
- **Figma Slides support** — 15 new MCP tools enable AI assistants to manage entire Figma Slides presentations. Covers the full lifecycle: reading, creating, editing, navigating, and presenting.
  - **`figma_list_slides`** — List all slides with IDs, names, grid positions, and skip status
  - **`figma_get_slide_content`** — Get the full content tree of a slide (text, shapes, frames, vectors)
  - **`figma_get_slide_grid`** — Get the 2D grid layout showing how slides are organized in rows and columns
  - **`figma_get_slide_transition`** — Read transition settings (style, duration, curve, timing)
  - **`figma_get_focused_slide`** — Get the currently focused slide in single-slide view
  - **`figma_create_slide`** — Create a new blank slide with optional grid position
  - **`figma_delete_slide`** — Delete a slide (undoable via Figma's undo)
  - **`figma_duplicate_slide`** — Clone an existing slide
  - **`figma_reorder_slides`** — Reorder slides via new 2D array of slide IDs
  - **`figma_set_slide_transition`** — Set transition effects with 22 styles (DISSOLVE, SMART_ANIMATE, directional slides/pushes/moves), 8 easing curves (LINEAR, EASE_IN/OUT, GENTLE, QUICK, BOUNCY, SLOW), and configurable duration
  - **`figma_skip_slide`** — Toggle whether a slide is skipped during presentation mode
  - **`figma_add_text_to_slide`** — Add text elements with configurable position and font size
  - **`figma_add_shape_to_slide`** — Add rectangles or ellipses with hex color fills
  - **`figma_set_slides_view_mode`** — Toggle between grid and single-slide view
  - **`figma_focus_slide`** — Navigate to and focus a specific slide
- **Slides documentation page** — Dedicated guide covering all 15 tools, use cases, transitions, and example prompts for designers.
- **Cloud mode support** — All Slides tools registered in both local and cloud entry points.

### Changed
- **Editor type detection extended** — Plugin now reports and handles `slides` editor type alongside `figma`, `figjam`, and `dev`. Variables bootstrap skipped in Slides mode (no variables API).
- **Manifest updated** — Added `"slides"` to `editorType` array in manifest.json.

### Fixed
- **Slides API corrections** — Four runtime API issues discovered and fixed during live testing:
  - `node.isSkippedSlide` (not `node.skipped`) for skip status
  - `figma.viewport.slidesView` (not `slidesMode`) for view mode control
  - Easing curves: `GENTLE`, `QUICK`, `BOUNCY`, `SLOW` (not `_BACK` variants which are for prototype interactions only)
  - Grid rows are array-like with numeric indices (not objects with `.children`)
  - `setSlideGrid()` expects existing SlideNode reference arrays from `getSlideGrid()`, not newly created SlideRow objects

### Contributors
- **Toni Haidamous (Tonihaydamous)** — Original Slides tool design and product vision (PR #11)

## [1.16.0] - 2026-03-22

### Added
- **FigJam board support** — 9 new MCP tools enable AI assistants to create and read FigJam collaborative boards. Opens the MCP server to an entirely new Figma product surface.
  - **`figjam_create_sticky`** — Create a sticky note with 9 color options (YELLOW, BLUE, GREEN, PINK, ORANGE, PURPLE, RED, LIGHT_GRAY, GRAY)
  - **`figjam_create_stickies`** — Batch create up to 200 sticky notes in one call. Ideal for populating boards from meeting notes, brainstorm ideas, or structured data.
  - **`figjam_create_connector`** — Connect two nodes with a labeled connector line. Build flowcharts, relationship maps, and process diagrams.
  - **`figjam_create_shape_with_text`** — Create labeled shapes (ROUNDED_RECTANGLE, DIAMOND, ELLIPSE, TRIANGLE_UP/DOWN, PARALLELOGRAM, ENG_DATABASE, ENG_QUEUE, ENG_FILE, ENG_FOLDER) for flowchart nodes and visual organization.
  - **`figjam_create_table`** — Create tables with cell data (up to 100 rows x 50 columns). Populate with 2D string arrays for comparison matrices and structured data display.
  - **`figjam_create_code_block`** — Create code blocks with language syntax highlighting (JAVASCRIPT, PYTHON, TYPESCRIPT, JSON, HTML, CSS, etc.).
  - **`figjam_auto_arrange`** — Arrange nodes in grid, horizontal, or vertical layouts with configurable spacing and column count.
  - **`figjam_get_board_contents`** — Read all content from a FigJam board with type-specific serialization (sticky text/colors, shape types, connector endpoints, table cell data, code content). Supports filtering by node type and pagination.
  - **`figjam_get_connections`** — Read the connection graph from a FigJam board. Returns all connectors as edges with start/end node references and labels, plus a lookup map of connected nodes.
- **Editor type detection** — Plugin reports `figma.editorType` (figma, figjam, dev) via WebSocket FILE_INFO. `figma_get_status` now exposes `editorType` so AI agents know which tools are available.
- **FigJam documentation page** — Dedicated guide covering all 9 tools, use cases, and example prompts.

### Changed
- **Variables bootstrap skipped in FigJam** — The plugin no longer attempts to fetch variables when running in a FigJam board (FigJam has no variables API), preventing unnecessary errors.
- **Enum-validated schemas** — Sticky colors, shape types, and board content node type filters now use `z.enum()` instead of `z.string()` for stricter validation and better LLM tool discovery. Gemini-compatible (no `z.any()`).
- **Shared color map in plugin** — Extracted duplicated sticky color map to a single module-level constant in `code.js` for DRY compliance.

### Security
- **Code injection prevention** — `figjam_auto_arrange` uses `JSON.stringify()` for proper JS string escaping instead of manual single-quote replacement, handling all control characters including Unicode line/paragraph separators.
- **Input bounds** — All FigJam tools enforce maximum sizes: 200 batch stickies, 100x50 table, 5000 char text, 50000 char code, 500 arrange nodes, 1000 read nodes.

### Contributors
- **klgral (G Klas)** — Original FigJam write tools implementation (PR #33)
- **lukemoderwell (Luke Moderwell)** — FigJam read tools, documentation, and E2E testing (PR #47)

## [1.15.5] - 2026-03-19

### Fixed
- **Library component import hangs** — `importComponentByKeyAsync` in the Desktop Bridge plugin could hang indefinitely when Figma couldn't resolve a library component. Added 15-second timeout via `Promise.race` for fast failure with a clear error message.
- **Component set keys rejected** — `figma_instantiate_component` only tried `importComponentByKeyAsync` which fails for COMPONENT_SET keys. Added `importComponentSetByKeyAsync` fallback that imports the set and uses `defaultVariant`.
- **REST API errors silently swallowed** — `figma_get_library_components` caught REST API errors (expired tokens, 403, wrong scope) and returned 0 results with no error message. API errors are now surfaced in the response with diagnostic hints.
- **Stale reconnect message** — Updated `figma_get_status` fallback port message to say "restart the plugin" instead of the outdated "re-import the manifest" instruction.

### Changed
- **Improved tool descriptions** — `figma_instantiate_component` and `figma_get_library_components` now include guidance on using variant keys (not component set keys), font pre-loading for cross-library components, and multi-file navigation tips for precise component discovery.


## [1.15.4] - 2026-03-19

### Fixed
- **Reverted bootloader UI swap** — The v1.15.0 bootloader used `figma.showUI(dynamicHtml)` to load fresh UI from the server, but Figma's Content Security Policy blocks inline scripts in dynamically loaded HTML on some environments. Reverted `ui.html` to the full plugin UI loaded via `__html__` (which gets proper CSP nonce treatment). The stable plugin directory, orphan process cleanup, HTTP endpoint, and housekeeping audit remain intact. The dynamic update approach will be revisited using external script loading.
- **Bootloader scanning hang** (v1.15.2) — Fixed timeout that caused infinite "MCP scanning" when a non-MCP server held a port in the 9223-9232 range.
- **`--print-path` starting full server** (v1.15.3) — Fixed the CLI flag to print the stable directory path and exit instead of accidentally launching the MCP server.

## [1.15.0] - 2026-03-18

### Added
- **Plugin bootloader architecture (experimental, reverted in v1.15.4)** — Attempted dynamic UI loading from MCP server via `figma.showUI()`. Worked on some environments but CSP blocked inline script execution on others. The server-side infrastructure (HTTP endpoint, `GET_PLUGIN_UI` WebSocket handler) remains for future use.
- **Stable plugin directory** — Plugin files are automatically copied to `~/.figma-console-mcp/plugin/` on server startup, providing a permanent import path that survives npx cache changes.
- **Orphaned process cleanup** — The server now detects and terminates stale MCP server processes on startup via `lsof`, freeing up ports in the 9223-9232 range that were held by zombie processes from closed Claude Desktop tabs.
- **Plugin version tracking** — `PLUGIN_VERSION` constant in `code.js` is sent in `FILE_INFO` WebSocket messages, enabling server-side version compatibility detection.
- **HTTP endpoint on WebSocket port** — The WebSocket server now also serves HTTP on the same port: `/plugin/ui` delivers the full plugin UI to the bootloader, `/health` provides server status for discovery.
- **Post-execution housekeeping audit** — `figma_execute` automatically runs a lightweight audit after code that creates pages, components, or frames. Detects duplicate page names, empty pages from failed attempts, and floating nodes not placed in Sections. Warnings are included in the tool response with `CLEANUP REQUIRED` instructions so AI assistants fix issues immediately.

### Changed
- **`figma_execute` tool description** — Added mandatory housekeeping rules: screenshot before/after creating, place inside Sections, clean up partial artifacts on failure, never create duplicate pages, remove orphaned layers.
- **`figma_create_child` tool description** — Updated to enforce Section/Frame placement and cleanup on failure.
- **Setup documentation** — Replaced re-import instructions with one-time bootloader setup. Updated stable plugin path, troubleshooting for new plugin states, architecture docs for bootloader and HTTP endpoint.

### Fixed
- **WebSocket server port conflict handling** — Fixed error handler for HTTP+WS shared server to properly catch `EADDRINUSE` from both the HTTP server and WSS (which re-emits HTTP errors). Prevents unhandled exceptions during port fallback.


## [1.14.0] - 2026-03-18

### Added
- **`figma_get_library_components` tool** — Discover published components from shared/team library files via the Figma REST API. Enables cross-file design system workflows: search a library file by URL or file key, get component keys with full variant detail, then instantiate them in your working file with `figma_instantiate_component`. Supports search filtering, pagination, and variant inclusion.
- **Cross-file library search in `figma_search_components`** — New `libraryFileKey` and `libraryFileUrl` parameters let you search for components in a published library from another file. When omitted, existing local search behavior is preserved.

### Changed
- **`figma_instantiate_component` description** — Updated to clarify support for both local and published library components. For library components, pass just the `componentKey` from library search results.

### Fixed
- **Variant-to-component-set matching** — Fixed variant grouping in REST API responses. The Figma REST API returns `containingComponentSet` as an object `{ name, nodeId }`, not a boolean. Added triple-fallback matching (object nodeId, containing_frame nodeId, component_set_id) to correctly associate variants with their parent component sets across all API response formats.


## [1.13.0] - 2026-03-14

### Added
- **`figma_lint_design` tool** — Run WCAG accessibility and design quality checks directly against Figma's node tree. 10 rules across 3 categories:
  - **WCAG Accessibility**: Color contrast (AA 4.5:1 / AAA 7:1 / large text 3:1), text minimum size (12px), interactive touch target minimum (24x24px), line height (1.5x font size with PIXELS and PERCENT support)
  - **Design System Hygiene**: Hardcoded colors (fills not bound to variables/styles), missing text styles, default/generic names, detached components (frames with component naming but no component reference)
  - **Layout Quality**: Missing auto-layout on multi-child frames, empty containers
  - Supports rule group filtering (`wcag`, `design-system`, `layout`) and individual rule IDs
  - Configurable tree depth and max findings limits
  - Opacity-aware contrast checking with `approximate` flag for semi-transparent fills
  - Works in both local and cloud relay modes

## [1.12.2] - 2026-03-13

### Fixed
- **Plugin crash when interacting with slot-based components** — Accessing `.name` on instance sublayers inside slots throws "does not exist" in Figma's Plugin API. Added try/catch guards around selection change handler, component children traversal, component set variant parsing, and recursive node walking. The plugin now silently skips unresolvable slot sublayers instead of crashing. (Thanks [@JannikSchulz](https://github.com) for reporting)

## [1.12.1] - 2026-03-13

### Added
- **`figma_set_image_fill` tool** — Set image fills on one or more Figma nodes. Accepts base64-encoded JPEG/PNG or file paths (local mode). Supports FILL, FIT, CROP, and TILE scale modes. Works in both local and cloud relay modes. (Thanks [@Gururagavendra](https://github.com/Gururagavendra) — [#31](https://github.com/southleft/figma-console-mcp/pull/31))

## [1.12.0] - 2026-03-13

### Added
- **Cloud Write Relay** — Web-based AI clients (Claude.ai, v0, Replit, Lovable) can now create and modify Figma designs through a cloud relay. Pair the Desktop Bridge plugin via a 6-character code and get full write access (43 tools) without installing Node.js locally.
  - `figma_pair_plugin` tool generates pairing codes (5-minute TTL) on the `/mcp` endpoint
  - `PluginRelayDO` Cloudflare Durable Object bridges commands via hibernation-aware WebSocket
  - `CloudWebSocketConnector` implements `IFigmaConnector` for cloud-to-plugin routing
  - `registerWriteTools()` shared function provides 27 write tools to both local and cloud paths
  - Desktop Bridge plugin gains Cloud Mode toggle with pairing code input and connect/disconnect
- **`CANONICAL_ORIGIN` environment variable** — Ensures OAuth redirect URIs use your custom domain instead of the default `workers.dev` URL. Optional with safe fallback to `url.origin`.

### Changed
- **Remote mode expanded from 22 to 43 tools** — When paired via Cloud Relay, remote mode gains all 27 write tools (design creation, variable management, node manipulation) plus the pairing tool. Read-only mode (without pairing) remains available with 15 REST API tools.
- **Desktop Bridge plugin renamed back to "Figma Desktop Bridge"** — Reverted from "MCP Bridge" to avoid confusion for existing local mode users.
- **Documentation restructured for three-tier model** — README, setup guide, mode comparison, tools reference, use cases, architecture, and Desktop Bridge docs updated to reflect Remote (read-only) / Cloud+Relay / Local setup options.

### Fixed
- **Cloud relay connection dropping between AI turns** — Durable Object now uses `ctx.getWebSockets('plugin')` and DO storage instead of in-memory class properties, surviving hibernation cycles.
- **Disconnect button not working in Desktop Bridge Cloud Mode** — `attachWsHandlers()` was overwriting the cloud-specific `onclose` handler. Fixed with chained disconnect callback and immediate UI reset.

## [1.11.6] - 2026-03-12

### Added
- **`--print-path` CLI flag** — Run `npx figma-console-mcp --print-path` to print the Desktop Bridge plugin manifest directory and exit. Useful for scripting and automation when you need to locate the plugin files without starting the server. Resolves #22.

### Fixed
- **Port exhaustion from zombie MCP processes** — Claude Desktop's known double-spawn bug and orphaned process issue could cause zombie MCP server instances to accumulate across WebSocket ports 9223-9232, eventually exhausting all available ports. Added three-layer zombie detection: heartbeat refresh (30s `lastSeen` updates), stale heartbeat detection (>5 min without refresh), and age ceiling (>4h for pre-v1.12 instances without heartbeat support). Zombie processes are terminated with SIGTERM to free their ports. Backward compatible with port files from older versions. Resolves #20.

## [1.11.5] - 2026-03-12

### Fixed
- **12 dependency vulnerabilities resolved** — `npm audit fix` clears all 12 reported vulnerabilities including 1 critical (basic-ftp path traversal), 6 high (hono XSS/prototype pollution, rollup path traversal, express-rate-limit bypass, minimatch ReDoS), and 5 moderate (undici, ajv, js-yaml, lodash). All fixes are semver-compatible transitive dependency updates. Resolves #18.

## [1.11.4] - 2026-03-12

### Added
- **SERVER_HELLO protocol** — WebSocket server sends identity message (port, PID, version, uptime) on new connections for debugging and logging
- **SERVER_HELLO test** — Test coverage for the new protocol message

### Fixed
- **Infinite WebSocket port scanning console spam** — Replaced unbounded retry loop with 3 initial scans (3s, 6s backoff) then stop. Disconnect reconnect capped at 5 attempts per port. Eliminates `ERR_CONNECTION_REFUSED` noise in Figma plugin console.
- **Manifest HTTP port entries** — Added explicit `http://localhost:9223`–`9232` entries to `allowedDomains` and `devAllowedDomains`. Figma's domain matching requires explicit ports for HTTP requests; bare `http://localhost` doesn't cover ported requests.

## [1.11.2] - 2026-02-25

### Fixed
- **`figma_take_screenshot` failing without explicit `nodeId` in WebSocket mode** — The synthesized URL from the Desktop Bridge connection lacked a `?node-id=` parameter, causing the tool to throw "No node ID found" when no `nodeId` was passed. The plugin now reports `currentPageId` alongside `currentPage`, and the server includes it in the synthesized URL so `figma_take_screenshot` (and any future URL-dependent tool) resolves the current page automatically.

## [1.11.1] - 2026-02-24

### Fixed
- **Frontmatter description overflow in `figma_generate_component_doc`** — When Figma descriptions contained multiple sections (overview, When to Use, Variants, etc.), the entire blob was dumped into the YAML `description` field. Now extracts only the overview paragraph.
- **Malformed Variant Matrix markdown tables** — Table rows were missing leading/trailing pipe characters, producing invalid markdown. Tables now render correctly in all markdown viewers.
- **Property metadata leaking into Content Guidelines and Accessibility sections** — Figma per-property documentation blocks (e.g., "Show Left Icon: True – Purpose") were being parsed into content and accessibility sections instead of being filtered out. Added pattern detection to route these to the discard bucket.

### Added
- **Storybook link in generated docs** — When `codeInfo.sourceFiles` includes a Storybook stories file, a `[View Storybook]` link is added to the doc header alongside Open in Figma and View Source.

## [1.11.0] - 2026-02-22

### Changed
- **Complete removal of CDP (Chrome DevTools Protocol) references** — Figma has blocked `--remote-debugging-port`, making CDP non-functional. All user-facing error messages, tool descriptions, status responses, and AI instructions now reference only the WebSocket Desktop Bridge plugin. Internal legacy code is retained for backwards compatibility but is no longer surfaced to users or AI models.
- **`figma_get_status` response simplified** — Removed `transport.cdp`, `browser`, and `availablePages` fields. Setup instructions no longer present CDP as an option. The response is now WebSocket-only.
- **Improved multi-file active tracking** — The most recently connected file now becomes the active file (previously the first connection held priority). When multiple files have the Desktop Bridge plugin open, switching tabs and interacting in Figma (selecting nodes, changing pages) immediately updates the active file via `SELECTION_CHANGE` and `PAGE_CHANGE` events.

### Fixed
- **Dead CDP probe on startup** — `checkFigmaDesktop()` was making a `fetch()` call to `localhost:9222/json/version` with a 3-second timeout on every server start, even though the result was never used. Removed the dead code path.
- **Incorrect transport type in `figma_reconnect`** — When the browser manager reconnected, the tool reported `transport: "cdp"` even though CDP is no longer active. Now correctly reports `transport: "websocket"`.
- **Active file not switching on new plugin open** — When opening the Desktop Bridge plugin in a new Figma tab while other tabs were already connected, the active file stayed on the first-connected file instead of switching to the newly opened one. The server now tracks which file connected most recently and uses `selectionCount` from `FILE_INFO` to identify the user's focused tab.

## [1.10.0] - 2026-02-12

### Added
- **Dynamic port fallback for multi-instance coexistence** — Multiple MCP server instances (e.g., Claude Desktop Chat tab + Code tab, or multiple CLI terminals) can now run simultaneously without port conflicts
  - Server automatically tries ports 9223–9232 in sequence when the preferred port is occupied
  - File-based port advertisement (`/tmp/figma-console-mcp-{port}.json`) with PID validation for stale detection
  - `figma_get_status` now reports actual port, preferred port, fallback flag, and discovered peer instances
  - Port files automatically cleaned up on shutdown (SIGINT/SIGTERM/exit) and stale entries pruned on startup
- **Multi-connection Desktop Bridge plugin** — The plugin now connects to ALL active MCP servers, not just the first one found
  - Parallel port scanning across 9223–9232 on startup
  - All events (selection changes, document changes, variables, console logs, page changes) broadcast to every connected server
  - Per-connection reconnect with automatic fallback to full port rescan
  - Each Claude Desktop tab or CLI session independently receives real-time events from Figma
- **Port discovery module** (`src/core/port-discovery.ts`) — Reusable module for port range management, instance discovery, and cleanup
- **`FigmaWebSocketServer.address()`** — Exposes the actual bound port after server starts (critical for OS-assigned port support)

### Changed
- Desktop Bridge manifest now allows WebSocket connections to ports 9223–9232 (was only 9223)
- `figma_get_status` transport section includes `preferredPort`, `portFallbackUsed`, and `otherInstances` fields
- Status messages updated to indicate when a fallback port is in use

### Fixed
- **EADDRINUSE crash when multiple Claude Desktop tabs spawn MCP servers** — Server now gracefully falls back to the next available port instead of failing to start. This was the primary issue reported by users of Claude Desktop's dual-tab architecture (Chat + Code tabs).

## [1.9.1] - 2026-02-11

### Added
- **`FIGMA_WS_HOST` environment variable** — Override the WebSocket server bind address (default: `localhost`). Set to `0.0.0.0` when running inside Docker so the host machine can reach the MCP server. (Thanks [@mikeziri](https://github.com/mikeziri) — [#10](https://github.com/southleft/figma-console-mcp/pull/10))

## [1.9.0] - 2026-02-10

### Added
- **Figma Comments tools** — 3 new MCP tools for managing comments on Figma files via REST API
  - `figma_get_comments` — Retrieve comment threads with author, message, timestamps, and pinned node locations. Supports `as_md` for markdown output and `include_resolved` to filter resolved threads.
  - `figma_post_comment` — Post comments pinned to specific design nodes. Use after `figma_check_design_parity` to notify designers of drift when code is the canonical source. Supports threaded replies.
  - `figma_delete_comment` — Delete comments by ID for cleanup after issues are resolved.
  - Works in both Local (NPX) and Remote (Cloudflare Workers) modes — pure REST API, no Plugin API dependency.
  - OAuth tokens require `file_comments:write` scope for posting and deleting. Personal access tokens work as-is.

### Fixed
- **Misleading "No connection" error when WebSocket port is in use** — When another MCP server instance already occupied port 9223, `figma_get_status` reported "No connection to Figma Desktop" and advised opening the Desktop Bridge plugin. Now correctly detects `EADDRINUSE` and reports: "WebSocket port 9223 is already in use by another process" with instructions to close the other shell.

## [1.8.0] - 2026-02-07

### Added
- **WebSocket Bridge transport** — Automatic fallback transport layer for when Figma removes Chrome DevTools Protocol (CDP) support
  - New `IFigmaConnector` interface abstracts transport layer (`src/core/figma-connector.ts`)
  - `FigmaDesktopConnector` (CDP) and `WebSocketConnector` implementations
  - WebSocket server on port 9223 (configurable via `FIGMA_WS_PORT` env var)
  - Auto-detection: WebSocket preferred when available, CDP fallback when not
  - Zero user action needed if CDP still works — fully backward compatible
  - Desktop Bridge plugin UI includes WebSocket client with auto-reconnect
  - Request/response correlation for reliable command execution over WebSocket
- **`figma_reconnect` tool** — Force reconnection to Figma Desktop, useful for switching transports or recovering from connection issues
- **Transport info in `figma_get_status`** — Status now reports which transport is active (CDP or WebSocket)
- **File identity tracking** — Plugin proactively reports file name and key on WebSocket connect via `FILE_INFO` message. The MCP server tracks connected file identity instantly (no roundtrip needed), and `figma_get_status` now includes `currentFileKey` and `connectedFile` details. AI instructions warn to verify file identity before destructive operations when multiple files are open.
- **Document change event forwarding** — Plugin listens to `figma.on('documentchange')` and forwards change events (node changes, style changes) through WebSocket. The MCP server uses these events to automatically invalidate the variable cache when design changes occur, preventing stale data.
- **WebSocket console monitoring** — Console tools (`figma_get_console_logs`, `figma_watch_console`, `figma_clear_console`) now work without CDP. The plugin overrides `console.log/warn/error/info/debug` in the QuickJS sandbox and forwards captured messages through WebSocket to the MCP server. Captures all plugin-context logs; for full-page monitoring (Figma app internals), CDP is still available.
- **WebSocket plugin UI reload** — `figma_reload_plugin` now works via WebSocket by re-invoking `figma.showUI()` to reload the plugin UI iframe. The `code.js` context continues running; only the UI is refreshed and the WebSocket connection auto-reconnects.
- **Graceful `figma_navigate` in WebSocket mode** — Instead of failing silently, `figma_navigate` now detects WebSocket-only mode and returns actionable guidance: the connected file identity and instructions to manually navigate in Figma Desktop.
- **`figma_get_selection` tool** — Real-time selection tracking via WebSocket. The AI knows what the user has selected in Figma without needing to ask. Returns node IDs, names, types, and dimensions. Optional `verbose` mode fetches fills, strokes, text content, and component properties for selected nodes. Selection state updates automatically as the user clicks around.
- **`figma_get_design_changes` tool** — Buffered document change event feed. The AI can ask "what changed since I last checked?" instead of re-reading the entire file. Returns change events with node IDs, style/node change flags, and timestamps. Supports `since` timestamp filtering and `clear` for polling workflows. Buffer holds up to 200 events.
- **Live page tracking** — `figma_get_status` now reports which page the user is currently viewing, updated in real-time via `figma.on('currentpagechange')`. Combined with selection tracking, the AI knows both "where" (page) and "what" (selection) without roundtrips.

### Fixed
- **`figma_get_component_image` crash** — Was using `api.getFile()` with `ids` param but accessing `fileData.nodes[nodeId]` which doesn't exist on the file endpoint response. Changed to `api.getNodes()` which returns the correct `{ nodes: { nodeId: { document } } }` structure.
- **`figma_set_instance_properties` crash with dynamic-page access** — Plugin code used synchronous `node.componentProperties` and `node.mainComponent` which fail with `documentAccess: "dynamic-page"`. Added `await node.getMainComponentAsync()` before accessing properties.
- **Rename tools showing "from undefined"** — The `handleResult` function in `ui.html` was only passing through the `dataKey` field, dropping `oldName` from rename operation responses. Fixed to pass through `oldName` and `instance` fields.
- **`figma_capture_screenshot` and `figma_set_instance_properties` bypassing WebSocket** — Both tools had a try/catch wrapper around `getDesktopConnector()` that silently swallowed errors and fell through to a legacy CDP fallback path, even when the connector factory was available. Removed the try/catch so errors propagate directly, and added a `!getDesktopConnector` guard so the legacy path only runs when no connector factory exists.
- **Transport priority reversed for reliability** — `getDesktopConnector()` now tries WebSocket first (instant connectivity check) then falls back to CDP (which involves a network timeout). Previously CDP was tried first, and its timeout delay caused race conditions during file switching.
- **Multi-file WebSocket client cycling** — When multiple Figma files had the Desktop Bridge plugin open, background plugins would aggressively reconnect (500ms backoff) after being displaced, creating an infinite replacement loop. Fixed by detecting the "Replaced by new connection" close reason in the plugin UI and stopping auto-reconnect for displaced instances, while keeping the standard reconnection backoff (up to 5 seconds) for other disconnections.
- **MCP Apps (Token Browser + Dashboard) bypassing WebSocket** — Both apps used `browserManager` (CDP-only) to construct a `FigmaDesktopConnector` directly, skipping WebSocket entirely. In WebSocket-only mode, they fell through to REST API (Enterprise plan required). Changed to use the transport-agnostic `getDesktopConnector()` which works with both WebSocket and CDP.

## [1.7.0] - 2026-02-07

### Added
- **Design-code parity checker** (`figma_check_design_parity`) — Compares a Figma component's design tokens against a code implementation to identify visual discrepancies in colors, typography, spacing, borders, and shadows
- **Component documentation generator** (`figma_generate_component_doc`) — Generates comprehensive developer documentation for Figma components including props/variants tables, design token mappings, usage examples, and accessibility guidelines

## [1.6.4] - 2026-02-04

### Fixed
- **Variables timeout for large design systems** — Increased `REFRESH_VARIABLES` timeout from 15 seconds to 5 minutes, matching the `GET_LOCAL_COMPONENTS` timeout. Fixes MCP disconnects when loading design systems with many variables.

## [1.6.3] - 2026-02-04

### Performance
- **Batched page processing for large design systems** — Component search now processes pages in batches of 3 with event loop yields between batches. This prevents UI freeze and potential crashes when loading design systems with many pages and components. Progress logging added for debugging large file loads.

### Fixed
- **Component instantiation error messages** — Removed misleading "unpublished or deleted from library" wording that caused AI assistants to incorrectly suggest publishing component libraries. New messages clarify that `componentKey` only works for published library components, and that local components require `nodeId`. Guides users to pass both identifiers together for reliable instantiation.

## [1.6.2] - 2026-02-04

### Fixed
- **Component instantiation error messages** — Same fix as above (released to address immediate user feedback).

## [1.6.1] - 2026-02-02

### Added
- **File name subheader** in Token Browser UI — Displays the Figma file name below "Design Tokens" title, matching the Design System Health dashboard style

### Fixed
- **MCP App UI caching** — Fixed issue where Claude Desktop would show stale data when reusing cached app iframes. Both Token Browser and Dashboard now refresh data via `ontoolresult` when a new tool request is made
- **Tab switching with Desktop Bridge** — Fixed plugin frame cache not being cleared when `figma_navigate` switches between Figma tabs, causing the bridge to communicate with the wrong file
- **Dashboard URL tracking** — Fixed `figma_audit_design_system` not tracking the actual file URL when called without an explicit URL parameter, causing the dashboard UI to fetch data for the wrong file

## [1.6.0] - 2026-02-02

### Added
- **Batch variable tools** for high-performance bulk operations
  - `figma_batch_create_variables` — Create up to 100 variables in one call (10-50x faster than individual calls)
  - `figma_batch_update_variables` — Update up to 100 variable values in one call
  - `figma_setup_design_tokens` — Create a complete token system (collection + modes + variables) atomically
- **Plugin frame caching** — Cached Desktop Bridge plugin frame reference eliminates redundant DOM lookups
- **Diagnostic gating** — Console log capture gated behind active monitoring to reduce idle overhead
- **Batch routing guidance** in MCP server instructions so AI models prefer batch tools automatically

### Changed
- Tool descriptions trimmed for token efficiency (`figma_execute` -75%, `figma_arrange_component_set` -78%)
- JSON responses compacted across 113 `JSON.stringify` calls (removed `null, 2` formatting)
- Individual variable tool descriptions now cross-reference batch alternatives

## [1.5.0] - 2026-01-30

### Added
- **Design System Health Dashboard** — Lighthouse-style MCP App that audits design system quality across six weighted categories
  - Scoring categories: Naming & Semantics (25%), Token Architecture (20%), Component Metadata (20%), Consistency (15%), Accessibility (10%), Coverage (10%)
  - Overall weighted score (0–100) with per-category gauge rings and severity indicators
  - Expandable category sections with individual findings, actionable details, and diagnostic locations
  - Tooltips explaining each check's purpose and scoring criteria
  - Refresh button for re-auditing without consuming AI context
  - Pure scoring engine with no external dependencies — all analysis runs locally
  - `figma_audit_design_system` tool with context-efficient summary (full data stays in UI)
  - `ds_dashboard_refresh` app-only tool for UI-initiated re-audit

### Fixed
- **Smart tab navigation** — `figma_navigate` now detects when a file is already open in a browser tab and switches to it instead of overwriting a different tab. Console monitoring automatically transfers to the switched tab.

### Documentation
- Design System Dashboard added to README and MCP Apps documentation
- Updated MCP Apps roadmap (dashboard moved from planned to shipped)
- Updated docs site banner for v1.5

## [1.4.0] - 2025-01-27

### Added
- **MCP Apps Framework** — Extensible architecture for rich interactive UI experiences powered by the [MCP Apps protocol](https://github.com/anthropics/anthropic-cookbook/tree/main/misc/model_context_protocol/ext-apps)
  - Modular multi-app build system using Vite with single-file HTML output
  - Parameterized `vite.config.ts` supporting unlimited apps via `APP_NAME` env var
  - Gated behind `ENABLE_MCP_APPS=true` — zero impact on existing tools
- **Token Browser MCP App** — Interactive design token explorer rendered inline in Claude Desktop
  - Browse all design tokens organized by collection with expandable sections
  - Filter by type (Colors, Numbers, Strings) and search by name or description
  - Per-collection mode columns (Light/Dark/Custom) matching Figma's Variables panel layout
  - Color swatches with hex/rgba values, alias reference resolution, and click-to-copy
  - Desktop Bridge priority — works without Enterprise plan via local plugin
  - Compact table layout with sticky headers and horizontal scroll for many modes
  - `figma_browse_tokens` tool with context-efficient summary (full data stays in UI)
  - `token_browser_refresh` app-only tool for UI-initiated data refresh

### Documentation
- New MCP Apps section in README with explanation, usage, and future roadmap
- New `docs/mcp-apps.md` documentation page with MCP Apps overview and architecture
- Updated Mintlify docs navigation to include MCP Apps guide

## [1.3.0] - 2025-01-23

### Added
- **Branch URL Support**: `figma_get_variables` now supports Figma branch URLs
  - Path-based format: `/design/{fileKey}/branch/{branchKey}/{fileName}`
  - Query-based format: `?branch-id={branchId}`
  - Auto-detection when using `figma_navigate` first
- `extractFigmaUrlInfo()` utility for comprehensive URL parsing
- `withTimeout()` wrapper for API stability (30s default)
- `refreshCache` parameter for forcing fresh data fetch
- Frame detachment protection in desktop connector
- GitHub Copilot setup instructions in documentation

### Changed
- Variables API now uses branch key directly for API calls when on a branch
- Improved error handling for API requests with better error messages

### Documentation
- Comprehensive Mintlify documentation site launch
- Redesigned landing page with value-focused hero and bento-box layout
- Updated tool count from 36+ to 40+
- Added Open Graph and Twitter meta tags

## [1.2.5] - 2025-01-19

### Fixed
- Documentation cleanup and error fixes

## [1.2.4] - 2025-01-19

### Fixed
- McpServer constructor type error - moved instructions to correct parameter

## [1.2.3] - 2025-01-19

### Documentation
- Comprehensive documentation update for v1.2.x features

## [1.2.2] - 2025-01-18

### Fixed
- Gemini model compatibility fix

## [1.2.1] - 2025-01-17

### Fixed
- Component set label alignment issues

## [1.1.1] - 2025-01-16

### Fixed
- Minor bug fixes and stability improvements

## [1.1.0] - 2025-01-15

### Added
- New design system tools
- Enhanced component inspection capabilities
- Improved variable extraction

## [1.0.0] - 2025-01-14

### Added
- Initial public release
- 40+ MCP tools for Figma automation
- Console monitoring and code execution
- Design system extraction (variables, styles, components)
- Component instantiation and manipulation
- Real-time Figma Desktop Bridge plugin
- Support for both local (stdio) and Cloudflare Workers deployment

[2.5.2]: https://github.com/southleft/figma-console-mcp/compare/v2.5.1...v2.5.2
[2.5.1]: https://github.com/southleft/figma-console-mcp/compare/v2.5.0...v2.5.1
[2.5.0]: https://github.com/southleft/figma-console-mcp/compare/v2.4.1...v2.5.0
[2.4.1]: https://github.com/southleft/figma-console-mcp/compare/v2.4.0...v2.4.1
[2.4.0]: https://github.com/southleft/figma-console-mcp/compare/v2.3.3...v2.4.0
[2.3.3]: https://github.com/southleft/figma-console-mcp/compare/v2.3.2...v2.3.3
[2.3.2]: https://github.com/southleft/figma-console-mcp/compare/v2.3.1...v2.3.2
[2.3.1]: https://github.com/southleft/figma-console-mcp/compare/v2.3.0...v2.3.1
[2.3.0]: https://github.com/southleft/figma-console-mcp/compare/v2.2.0...v2.3.0
[2.2.0]: https://github.com/southleft/figma-console-mcp/compare/v2.1.2...v2.2.0
[2.1.2]: https://github.com/southleft/figma-console-mcp/compare/v2.1.1...v2.1.2
[2.1.1]: https://github.com/southleft/figma-console-mcp/compare/v2.1.0...v2.1.1
[2.1.0]: https://github.com/southleft/figma-console-mcp/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/southleft/figma-console-mcp/compare/v1.46.0...v2.0.0
[1.46.0]: https://github.com/southleft/figma-console-mcp/compare/v1.45.1...v1.46.0
[1.45.1]: https://github.com/southleft/figma-console-mcp/compare/v1.45.0...v1.45.1
[1.45.0]: https://github.com/southleft/figma-console-mcp/compare/v1.44.2...v1.45.0
[1.44.2]: https://github.com/southleft/figma-console-mcp/compare/v1.44.1...v1.44.2
[1.44.1]: https://github.com/southleft/figma-console-mcp/compare/v1.44.0...v1.44.1
[1.44.0]: https://github.com/southleft/figma-console-mcp/compare/v1.43.0...v1.44.0
[1.43.0]: https://github.com/southleft/figma-console-mcp/compare/v1.42.1...v1.43.0
[1.42.1]: https://github.com/southleft/figma-console-mcp/compare/v1.42.0...v1.42.1
[1.42.0]: https://github.com/southleft/figma-console-mcp/compare/v1.41.5...v1.42.0
[1.41.5]: https://github.com/southleft/figma-console-mcp/compare/v1.41.4...v1.41.5
[1.41.4]: https://github.com/southleft/figma-console-mcp/compare/v1.41.3...v1.41.4
[1.41.3]: https://github.com/southleft/figma-console-mcp/compare/v1.41.2...v1.41.3
[1.41.2]: https://github.com/southleft/figma-console-mcp/compare/v1.41.1...v1.41.2
[1.41.1]: https://github.com/southleft/figma-console-mcp/compare/v1.41.0...v1.41.1
[1.41.0]: https://github.com/southleft/figma-console-mcp/compare/v1.40.9...v1.41.0
[1.40.9]: https://github.com/southleft/figma-console-mcp/compare/v1.40.8...v1.40.9
[1.40.8]: https://github.com/southleft/figma-console-mcp/compare/v1.40.7...v1.40.8
[1.40.7]: https://github.com/southleft/figma-console-mcp/compare/v1.40.6...v1.40.7
[1.40.6]: https://github.com/southleft/figma-console-mcp/compare/v1.40.5...v1.40.6
[1.40.5]: https://github.com/southleft/figma-console-mcp/compare/v1.40.4...v1.40.5
[1.40.4]: https://github.com/southleft/figma-console-mcp/compare/v1.40.3...v1.40.4
[1.40.3]: https://github.com/southleft/figma-console-mcp/compare/v1.40.2...v1.40.3
[1.40.2]: https://github.com/southleft/figma-console-mcp/compare/v1.40.1...v1.40.2
[1.40.1]: https://github.com/southleft/figma-console-mcp/compare/v1.40.0...v1.40.1
[1.40.0]: https://github.com/southleft/figma-console-mcp/compare/v1.39.1...v1.40.0
[1.39.1]: https://github.com/southleft/figma-console-mcp/compare/v1.39.0...v1.39.1
[1.39.0]: https://github.com/southleft/figma-console-mcp/compare/v1.38.2...v1.39.0
[1.38.2]: https://github.com/southleft/figma-console-mcp/compare/v1.38.1...v1.38.2
[1.38.1]: https://github.com/southleft/figma-console-mcp/compare/v1.38.0...v1.38.1
[1.38.0]: https://github.com/southleft/figma-console-mcp/compare/v1.37.1...v1.38.0
[1.37.1]: https://github.com/southleft/figma-console-mcp/compare/v1.37.0...v1.37.1
[1.37.0]: https://github.com/southleft/figma-console-mcp/compare/v1.36.0...v1.37.0
[1.36.0]: https://github.com/southleft/figma-console-mcp/compare/v1.35.0...v1.36.0
[1.35.0]: https://github.com/southleft/figma-console-mcp/compare/v1.34.0...v1.35.0
[1.34.0]: https://github.com/southleft/figma-console-mcp/compare/v1.33.2...v1.34.0
[1.33.2]: https://github.com/southleft/figma-console-mcp/compare/v1.33.1...v1.33.2
[1.33.1]: https://github.com/southleft/figma-console-mcp/compare/v1.33.0...v1.33.1
[1.33.0]: https://github.com/southleft/figma-console-mcp/compare/v1.32.1...v1.33.0
[1.32.1]: https://github.com/southleft/figma-console-mcp/compare/v1.32.0...v1.32.1
[1.32.0]: https://github.com/southleft/figma-console-mcp/compare/v1.31.0...v1.32.0
[1.31.0]: https://github.com/southleft/figma-console-mcp/compare/v1.30.0...v1.31.0
[1.30.0]: https://github.com/southleft/figma-console-mcp/compare/v1.29.2...v1.30.0
[1.29.2]: https://github.com/southleft/figma-console-mcp/compare/v1.29.1...v1.29.2
[1.29.1]: https://github.com/southleft/figma-console-mcp/compare/v1.29.0...v1.29.1
[1.29.0]: https://github.com/southleft/figma-console-mcp/compare/v1.28.1...v1.29.0
[1.28.1]: https://github.com/southleft/figma-console-mcp/compare/v1.28.0...v1.28.1
[1.28.0]: https://github.com/southleft/figma-console-mcp/compare/v1.27.1...v1.28.0
[1.27.1]: https://github.com/southleft/figma-console-mcp/compare/v1.27.0...v1.27.1
[1.27.0]: https://github.com/southleft/figma-console-mcp/compare/v1.26.0...v1.27.0
[1.26.0]: https://github.com/southleft/figma-console-mcp/compare/v1.25.0...v1.26.0
[1.25.0]: https://github.com/southleft/figma-console-mcp/compare/v1.24.0...v1.25.0
[1.24.0]: https://github.com/southleft/figma-console-mcp/compare/v1.23.0...v1.24.0
[1.23.0]: https://github.com/southleft/figma-console-mcp/compare/v1.22.4...v1.23.0
[1.22.4]: https://github.com/southleft/figma-console-mcp/compare/v1.22.3...v1.22.4
[1.22.3]: https://github.com/southleft/figma-console-mcp/compare/v1.22.1...v1.22.3
[1.22.1]: https://github.com/southleft/figma-console-mcp/compare/v1.22.0...v1.22.1
[1.22.0]: https://github.com/southleft/figma-console-mcp/compare/v1.21.1...v1.22.0
[1.21.1]: https://github.com/southleft/figma-console-mcp/compare/v1.21.0...v1.21.1
[1.21.0]: https://github.com/southleft/figma-console-mcp/compare/v1.20.1...v1.21.0
[1.20.1]: https://github.com/southleft/figma-console-mcp/compare/v1.20.0...v1.20.1
[1.20.0]: https://github.com/southleft/figma-console-mcp/compare/v1.19.2...v1.20.0
[1.19.2]: https://github.com/southleft/figma-console-mcp/compare/v1.19.1...v1.19.2
[1.19.1]: https://github.com/southleft/figma-console-mcp/compare/v1.19.0...v1.19.1
[1.19.0]: https://github.com/southleft/figma-console-mcp/compare/v1.18.0...v1.19.0
[1.18.0]: https://github.com/southleft/figma-console-mcp/compare/v1.17.4...v1.18.0
[1.17.4]: https://github.com/southleft/figma-console-mcp/compare/v1.17.3...v1.17.4
[1.17.3]: https://github.com/southleft/figma-console-mcp/compare/v1.17.2...v1.17.3
[1.17.2]: https://github.com/southleft/figma-console-mcp/compare/v1.17.1...v1.17.2
[1.17.1]: https://github.com/southleft/figma-console-mcp/compare/v1.17.0...v1.17.1
[1.15.5]: https://github.com/southleft/figma-console-mcp/compare/v1.15.4...v1.15.5
[1.15.0]: https://github.com/southleft/figma-console-mcp/compare/v1.14.0...v1.15.0
[1.14.0]: https://github.com/southleft/figma-console-mcp/compare/v1.13.1...v1.14.0
[1.11.5]: https://github.com/southleft/figma-console-mcp/compare/v1.11.4...v1.11.5
[1.11.4]: https://github.com/southleft/figma-console-mcp/compare/v1.11.2...v1.11.4
[1.11.2]: https://github.com/southleft/figma-console-mcp/compare/v1.11.1...v1.11.2
[1.11.1]: https://github.com/southleft/figma-console-mcp/compare/v1.11.0...v1.11.1
[1.11.0]: https://github.com/southleft/figma-console-mcp/compare/v1.10.0...v1.11.0
[1.10.0]: https://github.com/southleft/figma-console-mcp/compare/v1.9.1...v1.10.0
[1.9.1]: https://github.com/southleft/figma-console-mcp/compare/v1.9.0...v1.9.1
[1.9.0]: https://github.com/southleft/figma-console-mcp/compare/v1.8.0...v1.9.0
[1.8.0]: https://github.com/southleft/figma-console-mcp/compare/v1.7.0...v1.8.0
[1.7.0]: https://github.com/southleft/figma-console-mcp/compare/v1.6.4...v1.7.0
[1.6.4]: https://github.com/southleft/figma-console-mcp/compare/v1.6.3...v1.6.4
[1.6.3]: https://github.com/southleft/figma-console-mcp/compare/v1.6.2...v1.6.3
[1.6.2]: https://github.com/southleft/figma-console-mcp/compare/v1.6.1...v1.6.2
[1.6.1]: https://github.com/southleft/figma-console-mcp/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/southleft/figma-console-mcp/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/southleft/figma-console-mcp/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/southleft/figma-console-mcp/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/southleft/figma-console-mcp/compare/v1.2.5...v1.3.0
[1.2.5]: https://github.com/southleft/figma-console-mcp/compare/v1.2.4...v1.2.5
[1.2.4]: https://github.com/southleft/figma-console-mcp/compare/v1.2.3...v1.2.4
[1.2.3]: https://github.com/southleft/figma-console-mcp/compare/v1.2.2...v1.2.3
[1.2.2]: https://github.com/southleft/figma-console-mcp/compare/v1.2.1...v1.2.2
[1.2.1]: https://github.com/southleft/figma-console-mcp/compare/v1.1.1...v1.2.1
[1.1.1]: https://github.com/southleft/figma-console-mcp/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/southleft/figma-console-mcp/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/southleft/figma-console-mcp/releases/tag/v1.0.0
